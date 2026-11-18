// Conexão direta com o banco do ERP D'Black
const { Pool } = require('pg');
require('dotenv').config();

const erpPool = new Pool({
  connectionString: process.env.ERP_DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 300000, // 5 min — evita reconectar (handshake TLS ~1-3s) a cada busca
  connectionTimeoutMillis: 10000,
  keepAlive: true,
});

// Mantém uma conexão quente — sem isso toda busca de produto pagava o custo de reconectar
setInterval(() => { erpPool.query('SELECT 1').catch(() => {}); }, 60000).unref();

async function erpQueryWithRetry(text, params = [], retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      return await erpPool.query(text, params);
    } catch (e) {
      if (i === retries || !e.message.includes('Connection terminated')) throw e;
      console.log(`⚠️ ERP query retry ${i + 1}/${retries}:`, e.message);
      await new Promise(r => setTimeout(r, 500 * (i + 1)));
    }
  }
}

const erpQuery = async (text, params = []) => (await erpQueryWithRetry(text, params)).rows;
const erpQueryOne = async (text, params = []) => ((await erpQueryWithRetry(text, params)).rows)[0] || null;
const erpRun = async (text, params = []) => erpQueryWithRetry(text, params);

// Busca produtos por SKU, nome ou EAN
// SEM p.photo: as fotos são base64 de ~4-5MB cada no banco — 20 resultados
// viravam ~60MB de resposta e travavam a busca no celular das vendedoras
async function searchProducts(term) {
  const like = `%${term}%`;
  return erpQuery(
    `SELECT p.id, p.sku, p.name, p.brand, p.category, p.size, p.color,
            p.price, p.price_avista, p.cost, p.ean, p.ref,
            COALESCE(SUM(s.quantity), 0) AS total_stock
     FROM products p
     LEFT JOIN stock s ON s.product_id = p.id
     WHERE p.active = true
       AND (p.sku ILIKE $1 OR p.name ILIKE $1 OR p.ean ILIKE $1 OR p.ref ILIKE $1)
     GROUP BY p.id
     ORDER BY p.name
     LIMIT 20`,
    [like]
  );
}

// Busca estoque por loja
async function getProductStock(productId) {
  return erpQuery(
    `SELECT s.stock_id, st.name AS store_name, s.quantity
     FROM stock s
     JOIN stores st ON st.id = s.stock_id
     WHERE s.product_id = $1`,
    [productId]
  );
}

// Busca lojas
async function getStores() {
  return erpQuery("SELECT id, name FROM stores ORDER BY name");
}

// Variações de um número BR: com/sem prefixo 55 e com/sem o NONO dígito.
// O wa_id da Meta muitas vezes vem SEM o 9 (55 + DDD + 8 dígitos) enquanto o
// cadastro do ERP tem o 9 — por isso o LIKE antigo nunca casava.
function phoneVariants(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  let local = clean.length >= 12 && clean.startsWith('55') ? clean.slice(2) : clean;
  const locals = new Set();
  if (local.length >= 8) locals.add(local);
  if (local.length === 11 && local[2] === '9') locals.add(local.slice(0, 2) + local.slice(3)); // tira o 9
  if (local.length === 10) locals.add(local.slice(0, 2) + '9' + local.slice(2)); // põe o 9
  const all = [];
  for (const v of locals) all.push(v, '55' + v);
  return all;
}

// Busca cliente por telefone (compara whatsapp E phone, normalizados).
// Com duplicados no mesmo telefone, prefere o cadastro COM CPF (inscrito no
// Cliente Black) — senão o painel pegava o registro antigo sem CPF e o
// desconto do programa não aparecia.
async function findCustomerByPhone(phone) {
  const variants = phoneVariants(phone);
  if (!variants.length) return null;
  return erpQueryOne(
    `SELECT * FROM customers
     WHERE regexp_replace(COALESCE(whatsapp,''), '[^0-9]', '', 'g') = ANY($1)
        OR regexp_replace(COALESCE(phone,''), '[^0-9]', '', 'g') = ANY($1)
     ORDER BY (LENGTH(regexp_replace(COALESCE(cpf,''), '[^0-9]', '', 'g')) = 11) DESC, created_at
     LIMIT 1`,
    [variants]
  );
}

// Resumo Cliente Black do cliente (nível, desconto à vista, cashback, saldo).
// Usa as funções SQL que já existem no banco do ERP (loyalty_balance) — as
// regras de acúmulo continuam 100% nos triggers de lá.
async function loyaltySummary(customer) {
  if (!customer) return null;
  const cpfDigits = String(customer.cpf || '').replace(/\D/g, '');
  const enrolled = cpfDigits.length === 11 && !String(customer.tags || '').includes('Interno');
  if (!enrolled) return { enrolled: false };
  const tier = customer.tier || 'BLACK';
  const rows = await erpQuery(
    'SELECT key, value FROM loyalty_config WHERE key = ANY($1)',
    [[`discount_${tier}`, `cashback_${tier}`, 'promo_active', 'promo_from', 'promo_to']]
  );
  const cfg = {};
  for (const r of rows) cfg[r.key] = r.value;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const promo_active = Number(cfg.promo_active) === 1 ||
    !!(cfg.promo_from && cfg.promo_to && today >= cfg.promo_from && today <= cfg.promo_to);
  let balance = 0;
  try {
    const b = await erpQueryOne('SELECT loyalty_balance($1) AS b', [customer.id]);
    balance = Math.round((Number(b?.b) || 0) * 100) / 100;
  } catch (e) { console.error('loyaltySummary balance:', e.message); }
  return {
    enrolled: true,
    tier,
    discount_pct: Number(cfg[`discount_${tier}`]) || 0,
    cashback_pct: Number(cfg[`cashback_${tier}`]) || 0,
    balance,
    promo_active, // promoção ativa suspende o desconto de nível
  };
}

// Garante que o caixa da loja está aberto (abre com R$ 0 se estiver fechado)
async function ensureCashOpen(storeId) {
  const state = await erpQueryOne("SELECT * FROM cash_state WHERE store_id = $1", [storeId]);
  if (!state) {
    // Cria registro de caixa e abre
    await erpRun(
      "INSERT INTO cash_state (store_id, is_open, initial_value, opened_at) VALUES ($1, true, 0, NOW())",
      [storeId]
    );
    console.log(`💰 Caixa ${storeId} criado e aberto automaticamente (R$ 0)`);
  } else if (!state.is_open) {
    await erpRun(
      "UPDATE cash_state SET is_open = true, initial_value = 0, opened_at = NOW() WHERE store_id = $1",
      [storeId]
    );
    console.log(`💰 Caixa ${storeId} aberto automaticamente (R$ 0)`);
  }
}

// Gera número de cupom no formato do ERP
function generateCupom() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `CNF-${h}${m}${s}`;
}

// Cupom de campanha Cliente Black (tabela coupons do ERP) — mesma régua do PDV:
// desconto: só à vista, 1 uso, dono do cupom tem que ser o cliente da venda.
// BRINDE (gift_label, ex.: VIP5=lenço): não é desconto — vale em qualquer pagamento,
// acumula com desconto manual/nível e vira item R$0 na venda.
// Compartilhado (max_uses>0): um código p/ todos, 1 resgate por cliente, limite global.
async function checkCampaignCoupon({ code, customer_id, customer_phone, subtotal, payment_method, manual_discount }) {
  const cp = await erpQueryOne('SELECT * FROM coupons WHERE upper(code) = upper($1)', [String(code || '').trim()]);
  if (!cp) return { valid: false, error: 'Cupom não encontrado — confira o código.' };
  const gift = String(cp.gift_label || '').trim();
  const shared = Number(cp.max_uses) > 0;
  if (!gift) {
    if (Number(manual_discount) > 0) return { valid: false, error: 'Cupom não acumula com desconto manual — remova o desconto para aplicar.' };
    if (!['pix', 'dinheiro'].includes(String(payment_method || '').toLowerCase()))
      return { valid: false, error: 'Cupom só vale à vista (PIX/Dinheiro).' };
  }
  if (!shared && cp.redeemed_at) return { valid: false, error: 'Cupom já utilizado.' };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  if (today < cp.valid_from) return { valid: false, error: `Cupom válido a partir de ${cp.valid_from.split('-').reverse().join('/')}.` };
  if (today > cp.valid_to) return { valid: false, error: `Cupom venceu em ${cp.valid_to.split('-').reverse().join('/')}.` };
  const sub = Math.round((Number(subtotal) || 0) * 100) / 100;
  if (sub < Number(cp.min_subtotal))
    return { valid: false, error: `Cupom vale para compras a partir de R$ ${Number(cp.min_subtotal).toFixed(2).replace('.', ',')}.` };
  let cust = customer_id ? await erpQueryOne('SELECT * FROM customers WHERE id = $1', [customer_id]) : null;
  if (!cust && customer_phone) cust = await findCustomerByPhone(customer_phone);
  if (shared) {
    // exige cliente inscrito (CPF) e controla 1 por cliente + limite global
    const cpf = String(cust?.cpf || '').replace(/\D/g, '');
    if (!cust || cpf.length !== 11 || String(cust.tags || '').includes('Interno'))
      return { valid: false, error: 'Cupom exclusivo Cliente Black — cadastre o CPF do cliente.' };
    const r = await erpQueryOne(
      `SELECT COUNT(*)::int uses, COUNT(*) FILTER (WHERE customer_id = $2)::int mine
       FROM coupon_redemptions WHERE coupon_id = $1`, [cp.id, cust.id]);
    if (r.mine > 0) return { valid: false, error: 'Cupom já resgatado por este cliente (1 por CPF).' };
    if (r.uses >= Number(cp.max_uses)) return { valid: false, error: 'Cupom esgotado — todos os brindes já foram resgatados.' };
  } else if (!cust || cust.id !== cp.customer_id) {
    return { valid: false, error: 'Cupom pertence a outro cliente — confira o WhatsApp da conversa.' };
  }
  const pct = gift ? 0 : (Number(cp.pct) || 0);
  return { valid: true, code: cp.code, pct, value: Math.round(sub * pct) / 100, gift: gift || undefined };
}

// Cria venda no ERP
async function createSale({ store_id, customer_id, customer_name, customer_phone, seller_name, seller_id, items, payment_method, discount, discount_type, discount_label, discount_auth_by, coupon_code }) {
  const saleId = require('crypto').randomUUID();
  const subtotal = items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  // Desconto já vem calculado do frontend (mesma lógica do ERP)
  let discountValue = parseFloat(discount) || 0;
  let discountLabelFinal = discount_label || (discountValue > 0 ? `R$ ${discountValue.toFixed(2)}` : '');

  // Cupom de campanha: revalida aqui (fonte da verdade) — o trigger do ERP marca o resgate.
  // Não acumula com desconto manual (manual_discount bloqueia a validação).
  let couponPct = 0, couponValue = 0, couponFinal = '';
  if (String(coupon_code || '').trim()) {
    // Ofertas (products.price_avista > 0) têm preço fixo — ficam FORA da base do cupom
    let couponBase = subtotal;
    const ids = items.map(i => i.product_id).filter(Boolean);
    if (ids.length) {
      const offers = await erpQuery('SELECT id FROM products WHERE id = ANY($1) AND price_avista > 0', [ids]);
      const offSet = new Set(offers.map(r => r.id));
      couponBase = items.reduce((s, i) => s + (offSet.has(i.product_id) ? 0 : i.price * i.quantity), 0);
    }
    const chk = await checkCampaignCoupon({ code: coupon_code, customer_id, customer_phone, subtotal: couponBase, payment_method, manual_discount: discountValue });
    if (!chk.valid) { const e = new Error(chk.error); e.status = 409; throw e; }
    couponFinal = chk.code;
    if (chk.gift) {
      // brinde: item R$0 na venda (sem product_id real → não baixa estoque; o limite
      // global de resgates é controlado pelo cupom no ERP via trigger/coupon_redemptions)
      // sem emoji no nome: o cupom-imagem do WhatsApp (canvas) não tem fonte de emoji e viraria □
      items.push({ product_id: 'brinde-' + chk.code.toLowerCase(), name: `${chk.gift} DE BRINDE (${chk.code})`, price: 0, quantity: 1 });
      discountLabelFinal = [discountLabelFinal, `Brinde ${chk.gift} (cupom ${chk.code})`].filter(Boolean).join(' + ');
    } else {
      couponPct = chk.pct; couponValue = chk.value;
      discountValue = Math.round((discountValue + couponValue) * 100) / 100;
      discountLabelFinal = [discountLabelFinal, `Cupom ${couponFinal} ${couponPct}%`].filter(Boolean).join(' + ');
    }
  }
  const total = Math.max(0, subtotal - discountValue);

  // Abre o caixa automaticamente se estiver fechado
  await ensureCashOpen(store_id);

  // Formata data como o ERP espera (YYYY-MM-DD)
  const today = new Date().toISOString().split('T')[0];

  // Monta payments no formato do ERP
  const payLabels = { pix: 'PIX', dinheiro: 'Dinheiro', credito: 'Crédito', debito: 'Débito', crediario: 'Crediário' };
  const payments = JSON.stringify([{ method: payLabels[payment_method] || payment_method, value: total }]);

  const cupom = generateCupom();

  // Cria a venda (usando colunas reais do ERP) — coupon_code aciona o resgate no trigger
  await erpRun(
    `INSERT INTO sales (id, store_id, date, customer, customer_id, customer_whatsapp, seller, seller_id, items, subtotal, discount, discount_label, discount_auth_by, total, payment, payments, status, cupom, coupon_code, coupon_discount_pct, coupon_discount_value, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'Concluída', $17, $18, $19, $20, NOW())`,
    [saleId, store_id, today, customer_name || 'Cliente WhatsApp', customer_id || '', customer_phone || '', seller_name, seller_id || '', JSON.stringify(items), subtotal, discountValue, discountLabelFinal, discount_auth_by || '', total, payLabels[payment_method] || payment_method, payments, cupom, couponFinal, couponPct, couponValue]
  );

  // Deduz estoque
  for (const item of items) {
    await erpRun(
      "UPDATE stock SET quantity = quantity - $1 WHERE stock_id = $2 AND product_id = $3",
      [item.quantity, store_id, item.product_id]
    );
  }

  return { id: saleId, cupom, subtotal, discount: discountValue, total, items, payment_method, created_at: new Date() };
}

// Busca usuário do ERP para login
async function findUser(login) {
  return erpQueryOne(
    "SELECT * FROM users WHERE (LOWER(name) = LOWER($1) OR LOWER(email) = LOWER($1)) AND active = true",
    [login]
  );
}

// Lista usuários ativos do ERP
async function listUsers() {
  return erpQuery("SELECT id, name, email, role, store_id, active, avatar FROM users WHERE active = true ORDER BY name");
}

// Busca produtos do ERP por lista de refs OU SKUs (para promoção)
// Não filtra por estoque — o estoque promo é controlado separadamente
async function getProductsByRefs(refs, storeId = 'loja4') {
  if (!refs.length) return [];
  const placeholders = refs.map((_, i) => `$${i + 1}`).join(',');
  const storeParam = `$${refs.length + 1}`;
  return erpQuery(
    `SELECT p.id, p.sku, p.name, p.brand, p.category, p.size, p.color,
            p.price, COALESCE(NULLIF(p.ref, ''), p.sku) AS ref, p.photo,
            COALESCE(SUM(CASE WHEN s.stock_id = ${storeParam} THEN s.quantity ELSE 0 END), 0) AS stock
     FROM products p
     LEFT JOIN stock s ON s.product_id = p.id
     WHERE p.active = true AND (p.ref IN (${placeholders}) OR p.sku IN (${placeholders}))
     GROUP BY p.id
     ORDER BY p.ref, p.name`,
    [...refs, storeId]
  );
}

// Todas as variantes (tamanho/cor) de um ref OU SKU
async function getProductVariants(ref, storeId = 'loja4') {
  return erpQuery(
    `SELECT p.id, p.sku, p.name, p.size, p.color, p.price, p.photo,
            COALESCE(SUM(CASE WHEN s.stock_id = $2 THEN s.quantity ELSE 0 END), 0) AS stock
     FROM products p
     LEFT JOIN stock s ON s.product_id = p.id
     WHERE p.active = true AND (p.ref = $1 OR p.sku = $1)
     GROUP BY p.id
     ORDER BY p.size, p.color`,
    [ref, storeId]
  );
}

// Sorteio "Número da Sorte" do ERP: venda >= mínimo (settings.raffle) ganha número
// sequencial na mesma numeração do PDV. Idempotente por sale_id.
async function raffleNumber(sale) {
  let cfg = null;
  try {
    const r = await erpQueryOne(`SELECT value FROM settings WHERE key = 'raffle'`);
    cfg = JSON.parse(r?.value || 'null');
  } catch {}
  if (!cfg?.active) return null;
  const min = +cfg.min > 0 ? +cfg.min : 99.9;
  // 1 número a cada R$ min (ex.: 199,80 = 2 números); teto 50; idempotente por (sale_id, seq)
  const qty = Math.min(Math.floor((+sale.total || 0) / min), 50);
  if (qty < 1) return null;
  for (let seq = 1; seq <= qty; seq++) {
    await erpRun(
      `INSERT INTO raffle_entries (sale_id, seq, store_id, customer, customer_id, total, phone)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (sale_id, seq) DO NOTHING`,
      [sale.id, seq, sale.store_id || 'loja4', sale.customer || 'Cliente WhatsApp', sale.cupom || '', +sale.total || 0,
       String(sale.phone || '').replace(/\D/g, '')]);
  }
  const rows = await erpQuery('SELECT n FROM raffle_entries WHERE sale_id = $1 ORDER BY seq', [sale.id]);
  return rows.length ? rows.map(r => r.n) : null;
}

// Peça está no site? Grade cor/tamanho + foto por variação (popup "qual variação saiu?")
async function getSiteLink(sku) {
  const r = await erpQueryOne('SELECT sku, site_product, variants, photo FROM site_links WHERE sku = $1',
    [String(sku || '').trim().toUpperCase()]);
  if (!r) return null;
  let variants = [];
  try { variants = JSON.parse(r.variants || '[]'); } catch {}
  return { sku: r.sku, site_product: r.site_product, photo: r.photo, variants };
}

module.exports = { searchProducts, getProductStock, getStores, findCustomerByPhone, loyaltySummary, createSale, checkCampaignCoupon, ensureCashOpen, findUser, listUsers, erpQuery, erpQueryOne, getProductsByRefs, getProductVariants, raffleNumber, getSiteLink };
