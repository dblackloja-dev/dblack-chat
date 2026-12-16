// Carrega variáveis de ambiente ANTES de qualquer outro módulo
require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const http = require('http');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { queryAll, queryOne, queryRun, initDB } = require('./database');
// const WhatsAppClient = require('./whatsapp'); // Baileys (desativado)
const WhatsAppEvolution = require('./whatsapp-evolution');
const { createCanvas } = require('@napi-rs/canvas');
const multer = require('multer');
const sharp = require('sharp');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });
const uploadVideo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024 } });
// ffmpeg removido — PTT não funciona no Baileys v7
const bcrypt = require('bcryptjs');
const erp = require('./erp');
const aiAgent = require('./ai-agent');
const { generateReceiptImage, generateReceiptText } = require('./receipt');
const { handleInstagramWebhook } = require('./instagram/webhook');
const igApi = require('./instagram/api');
const igDm = require('./instagram/dm');
const igContent = require('./instagram/content');
const leIg = require('./instagram/le-ig');
const liveReservations = require('./live/reservations');
const checkoutSync = require('./checkout-sync');

// Valida que JWT_SECRET foi definido no .env (nunca usar fallback hardcoded)
if (!process.env.JWT_SECRET) {
  console.error('❌ ERRO FATAL: JWT_SECRET não definido no .env! O servidor não vai iniciar sem isso.');
  process.exit(1);
}

const compression = require('compression');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3002;
const JWT_SECRET = process.env.JWT_SECRET;

// Confia no proxy reverso do Railway/Vercel (necessário para rate limit funcionar corretamente)
app.set('trust proxy', 1);

// Compressão gzip — reduz tamanho das respostas JSON em ~70%
app.use(compression());

// Headers de segurança (CSP, X-Frame-Options, etc.)
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// CORS restrito — só aceita do frontend e do Railway
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:3002').split(',').map(o => o.trim());
app.use(cors({
  origin: (origin, cb) => {
    // Permite requests sem origin (mobile, curl, servidor-a-servidor)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    console.log('⛔ CORS bloqueou origem:', origin);
    cb(new Error('Origem não permitida'));
  },
  credentials: true,
}));

// Rate limit global — máximo 100 requests por minuto por IP
// Webhooks da Meta ficam de fora: numa live com comentários em ritmo alto o limite estouraria,
// os 429 fariam a Meta desativar a assinatura do webhook (WhatsApp e Instagram juntos)
const globalLimiter = rateLimit({
  windowMs: 60 * 1000, max: 100,
  message: { error: 'Muitas requisições. Aguarde um momento.' },
  skip: (req) => req.path.startsWith('/api/webhook/'),
});
app.use(globalLimiter);

// Rate limit específico para login — máximo 5 tentativas por minuto por IP
const loginLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, message: { error: 'Muitas tentativas de login. Aguarde 1 minuto.' } });

app.use(express.json({ limit: '50mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Política de privacidade — exigida pela Meta para publicar o app (webhooks IG/WhatsApp)
app.get('/privacidade', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Política de Privacidade — D'Black Store</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222}h1{font-size:1.5rem}h2{font-size:1.1rem;margin-top:1.5em}</style>
</head><body>
<h1>Política de Privacidade — D'BLACK STORE LTDA</h1>
<p>CNPJ 45.708.026/0001-27 · Contato: dblackloja@gmail.com</p>
<h2>Quais dados coletamos</h2>
<p>Ao falar com a D'Black Store pelo WhatsApp ou Instagram (mensagens, comentários em publicações e lives), recebemos seu nome/usuário, número ou identificador da conta e o conteúdo das mensagens, para realizar o atendimento, registrar pedidos e reservas de produtos.</p>
<h2>Como usamos</h2>
<p>Os dados são usados exclusivamente para atendimento ao cliente, processamento de pedidos, reservas de peças em lives e comunicação sobre suas compras. Não vendemos nem compartilhamos seus dados com terceiros, exceto processadores de pagamento quando você realiza uma compra.</p>
<h2>Armazenamento</h2>
<p>As conversas ficam armazenadas em servidores seguros pelo tempo necessário ao atendimento e a obrigações legais. Mídias recebidas são apagadas automaticamente após 90 dias.</p>
<h2>Seus direitos (LGPD)</h2>
<p>Você pode solicitar acesso, correção ou exclusão dos seus dados a qualquer momento pelo e-mail dblackloja@gmail.com ou pelo próprio WhatsApp da loja.</p>
<h2>Exclusão de dados</h2>
<p>Para excluir seus dados, envie um pedido para dblackloja@gmail.com com o número de telefone ou usuário do Instagram utilizado no contato.</p>
</body></html>`);
});

// Serve mídia salva no banco — protegido por IDs longos e aleatórios (ex: evo_AC71BC721C...)
// Não exige token JWT para evitar problemas de expiração em <img src> e <audio src>
// Cache de mídia em memória (evita query no banco pra cada imagem que aparece no chat)
const mediaCache = new Map();
const MEDIA_CACHE_MAX = 100; // máx 100 itens
const MEDIA_CACHE_TTL = 600000; // 10 min
const MEDIA_CACHE_ITEM_MAX = 2 * 1024 * 1024; // só cacheia até 2MB — vídeo de story tem 10-25MB e estourava a RAM

// Responde com suporte a Range (206): o <video> baixa só o pedaço que precisa em vez do arquivo
// inteiro — sem isso, abrir uma conversa do IG cheia de stories disparava dezenas de downloads de 10-25MB
function sendMedia(req, res, buffer, mime) {
  res.set('Content-Type', mime);
  res.set('Cache-Control', 'public, max-age=604800, immutable');
  res.set('Accept-Ranges', 'bytes');
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), buffer.length - 1) : buffer.length - 1;
      if (start >= buffer.length || start > end) {
        res.set('Content-Range', `bytes */${buffer.length}`);
        return res.status(416).end();
      }
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${buffer.length}`);
      res.set('Content-Length', end - start + 1);
      return res.end(buffer.subarray(start, end + 1));
    }
  }
  res.set('Content-Length', buffer.length);
  res.end(buffer);
}

app.get('/media/:id', async (req, res) => {
  try {
    const id = req.params.id;

    // Verifica cache em memória
    const cached = mediaCache.get(id);
    if (cached && Date.now() < cached.expires) {
      return sendMedia(req, res, cached.buffer, cached.mime);
    }

    const file = await queryOne("SELECT mime_type, data FROM media_files WHERE id = $1", [id]);
    if (!file) return res.status(404).send('Not found');
    const buffer = Buffer.from(file.data, 'base64');

    // Salva no cache (só mídia pequena; limpa se muito grande)
    if (buffer.length <= MEDIA_CACHE_ITEM_MAX) {
      if (mediaCache.size >= MEDIA_CACHE_MAX) {
        const oldest = mediaCache.keys().next().value;
        mediaCache.delete(oldest);
      }
      mediaCache.set(id, { buffer, mime: file.mime_type, expires: Date.now() + MEDIA_CACHE_TTL });
    }

    sendMedia(req, res, buffer, file.mime_type);
  } catch (e) { res.status(500).send('Error'); }
});

// ─── Helpers ───
const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const today = () => new Date().toISOString().split('T')[0];

// ─── Saudação automática (carregada do banco) ───
async function getGreeting() {
  try {
    const enabled = await queryOne("SELECT value FROM chat_settings WHERE key = 'greeting_enabled'");
    if (!enabled || enabled.value !== 'true') return null;
    const text = await queryOne("SELECT value FROM chat_settings WHERE key = 'greeting_text'");
    return text?.value || null;
  } catch { return null; }
}

// ─── Fila de mensagens (até N clientes em paralelo; mensagens do MESMO cliente
// continuam em ordem, uma por vez — evita conversa duplicada e resposta fora de ordem) ───
class MessageQueue {
  constructor(concurrency = 4) {
    this.concurrency = concurrency;
    this.active = 0;
    this.waiting = [];
    this.tails = new Map(); // chave (telefone) -> última promise da cadeia daquele cliente
    this.pendingCount = 0;
  }
  _acquire() {
    if (this.active < this.concurrency) { this.active++; return Promise.resolve(); }
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  _release() {
    const next = this.waiting.shift();
    if (next) next(); else this.active--;
  }
  add(handler, key = '') {
    this.pendingCount++;
    const prev = this.tails.get(key) || Promise.resolve();
    const run = prev.then(async () => {
      await this._acquire();
      try {
        await handler();
      } catch (e) {
        console.error('❌ Erro na fila de mensagens:', e.message);
      } finally {
        this._release();
        this.pendingCount--;
      }
    });
    this.tails.set(key, run);
    run.then(() => { if (this.tails.get(key) === run) this.tails.delete(key); });
  }
  get size() { return this.pendingCount; }
}
const msgQueue = new MessageQueue(4);

// ─── Auth Middleware ───
const auth = (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Token necessário' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido' });
  }
};

// Rotas de live aceitam também o token de serviço do checkout (painel Lives de lá)
const liveAuth = (req, res, next) => {
  const svc = req.headers['x-live-token'];
  if (svc && process.env.ASAAS_WEBHOOK_TOKEN && svc === process.env.ASAAS_WEBHOOK_TOKEN) {
    req.user = { id: 0, name: 'checkout' };
    return next();
  }
  return auth(req, res, next);
};

// ─── WebSocket ───
const wss = new WebSocketServer({ server, path: '/ws' });
const clients = new Map(); // userId -> ws

wss.on('connection', (ws, req) => {
  // Autentica via query string: /ws?token=xxx
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');
  let user = null;
  try {
    user = jwt.verify(token, JWT_SECRET);
  } catch {
    ws.close(1008, 'Token inválido');
    return;
  }

  clients.set(user.id, ws);
  console.log(`🔌 WS conectado: ${user.name} (${user.id})`);

  ws.on('close', () => {
    clients.delete(user.id);
    console.log(`🔌 WS desconectado: ${user.name}`);
  });

  ws.on('error', () => clients.delete(user.id));
});

// Envia evento para todos os atendentes conectados (resiliente a erros)
function broadcast(event, data) {
  const msg = JSON.stringify({ event, data });
  clients.forEach((ws, userId) => {
    try {
      if (ws.readyState === 1) ws.send(msg);
      else clients.delete(userId);
    } catch (e) {
      console.error(`⚠️ Erro ao enviar WS para ${userId}:`, e.message);
      clients.delete(userId);
    }
  });
}

// ═══════════════════════════════════
// ═══  WHATSAPP                   ═══
// ═══════════════════════════════════
// Provedor de WhatsApp: 'evolution' (não-oficial) ou 'meta' (API oficial Cloud)
const WA_PROVIDER = (process.env.WA_PROVIDER || 'evolution').toLowerCase();
const WhatsAppMeta = require('./whatsapp-meta');
const wa = WA_PROVIDER === 'meta' ? new WhatsAppMeta() : new WhatsAppEvolution();
console.log(`📡 Provedor WhatsApp: ${WA_PROVIDER}`);
let currentQR = null;
let currentPairingCode = null;

// Inicializa agente IA com dependências
aiAgent.init({ wa, broadcast: (...args) => broadcast(...args), genId });

// Lista VIP (Agosto Imbatível) — captura por palavra-chave + broadcast via template
const vip = require('./vip');
vip.init({ wa, broadcast: (...args) => broadcast(...args), genId });

// Cliente Black — adesão com CPF pelo chat + worker que envia as mensagens do programa
// (lê o outbox loyalty_events do banco do ERP; níveis/cashback rodam em trigger lá)
const clienteBlack = require('./cliente-black');
clienteBlack.init({ wa, broadcast: (...args) => broadcast(...args), genId });
require('./raffle-notify').init({ wa });

// ─── Confirmação de pagamento da Lê (webhook Asaas + poller de fallback) ───
// Regra do dono (23/09): a venda da Lê NÃO registra no ERP nem baixa estoque lá —
// baixa só o estoque da vitrine do chat; a baixa no ERP é manual, guiada pelo
// relatório diário das 19h. Chamada pelo webhook e pelo poller (idempotente).
const asaas = require('./asaas');

// Trava/debounce da Lê Vendedora — uma resposta por rajada de mensagens (ver gatilho no webhook)
const aiInFlight = new Map(); // conversationId → { dirty, last: { content, mediaType } }

async function confirmPendingPayment(chargeId) {
  const pending = await queryOne("SELECT * FROM pending_payments WHERE asaas_charge_id = $1 AND status = 'PENDING'", [chargeId]);
  if (!pending) return false;
  await queryRun("UPDATE pending_payments SET status = 'CONFIRMED', confirmed_at = NOW() WHERE id = $1", [pending.id]);
  // Venda fechada — nunca mais mandar "Ainda por aqui?" nesta conversa
  aiAgent.cancelFollowup(pending.conversation_id, { forGood: true });

  const cartItems = typeof pending.cart_data === 'string' ? JSON.parse(pending.cart_data) : pending.cart_data;

  // Baixa o estoque da VITRINE (grade cor+tamanho; senão, foto por cor).
  // Itens novos vêm com promo_item_id; os antigos só com ref.
  for (const item of cartItems) {
    const key = item.promo_item_id || item.ref;
    if (!key) continue;
    const whereItem = item.promo_item_id
      ? "promo_item_id = $2"
      : "promo_item_id IN (SELECT id FROM promo_items WHERE LOWER(ref) = LOWER($2))";
    // "Único" no carrinho corresponde a size vazio (ou "único") na grade
    const sizes = (!item.size || item.size === 'Único') ? ['', 'único'] : [String(item.size).toLowerCase()];
    const gridResult = await queryRun(
      `UPDATE promo_stock SET stock_sold = stock_sold + $1
        WHERE ${whereItem} AND LOWER(TRIM(color)) = LOWER(TRIM($3)) AND LOWER(TRIM(size)) = ANY($4) AND stock_limit > 0`,
      [item.quantity || 1, key, item.color || '', sizes]);
    if (gridResult.rowCount === 0) {
      await queryRun(
        `UPDATE promo_photos SET stock_sold = stock_sold + $1
          WHERE ${whereItem} AND LOWER(TRIM(color)) = LOWER(TRIM($3)) AND stock_limit > 0`,
        [item.quantity || 1, key, item.color || '']);
    }
  }

  // Peças espelhadas do checkout (ck_*): devolve a baixa pro estoque de lá,
  // que é a fonte de verdade compartilhada com a lojinha e o atendimento humano
  checkoutSync.reportSale(pending.id, cartItems)
    .then(ok => { if (ok) checkoutSync.syncNow(); })
    .catch(e => console.error('⚠️ Baixa no checkout falhou de vez:', e.message));

  const total = parseFloat(pending.amount);
  console.log(`✅ Venda da Lê confirmada — R$ ${total.toFixed(2)} (${pending.customer_name || pending.customer_phone})`);

  // Cupom na Elgin i8 da loja, igual pedido do checkout (fire-and-forget)
  try {
    const taxaImpr = parseFloat(pending.taxa_entrega) || 0;
    const tipoImpr = pending.tipo_entrega || 'retirada';
    const cidadeImpr = cartItems.find(i => i.cidade)?.cidade || '';
    checkoutSync.sendPrintJob(`le_${pending.id}`, {
      code: 'LE-' + String(pending.id).slice(-6).toUpperCase(),
      paid_at: new Date().toISOString(),
      items: cartItems.map(i => ({
        qty: i.quantity || 1,
        name: i.name || 'Peça',
        color: i.color || '',
        size: i.size && i.size !== 'Único' ? i.size : '',
        price: parseFloat(i.price ?? i.price_pix ?? 0),
      })),
      delivery_fee: taxaImpr,
      total,
      payment_method: pending.payment_method,
      delivery_type: tipoImpr === 'retirada' ? 'retirada' : 'entrega',
      pickup_store: cartItems.find(i => i.loja)?.loja || '',
      address: tipoImpr === 'retirada' ? null : {
        street: tipoImpr === 'correios' ? 'CORREIOS — endereco vem pelo formulario' : 'MOTOBOY — endereco vem pelo formulario',
        city: cidadeImpr,
      },
      customer_name: pending.customer_name || 'Cliente WhatsApp',
      customer_phone: pending.customer_phone || '',
    }).catch(() => {});
  } catch (e) { console.error('🖨️ Falha ao montar cupom de impressão da Lê:', e.message); }

  // Cupom de campanha Cliente Black: marca o resgate no ERP (1 uso) só com pagamento confirmado.
  // Compartilhado (max_uses>0, ex.: VIP5): resgate por cliente em coupon_redemptions —
  // NUNCA marcar redeemed_at (queimaria o código p/ todo mundo).
  if (pending.coupon_code) {
    (async () => {
      const cp = await erp.erpQueryOne(`SELECT * FROM coupons WHERE upper(code) = upper($1)`, [pending.coupon_code]);
      if (cp && Number(cp.max_uses) > 0) {
        const cust = pending.customer_phone ? await erp.findCustomerByPhone(pending.customer_phone) : null;
        if (!cust) return console.error(`🎟️ Cupom ${pending.coupon_code} (Lê ${pending.id}): cliente não identificado p/ resgate compartilhado`);
        const rows = await erp.erpQuery(
          `INSERT INTO coupon_redemptions (id, coupon_id, customer_id, sale_id)
           SELECT $1, $2, $3, $4
           WHERE (SELECT COUNT(*) FROM coupon_redemptions WHERE coupon_id = $2) < $5
           ON CONFLICT DO NOTHING RETURNING id`,
          ['cr-le:' + pending.id, cp.id, cust.id, 'le:' + pending.id, Number(cp.max_uses)]);
        return console.log(`🎟️ Cupom ${pending.coupon_code} (venda da Lê ${pending.id}): ${rows.length > 0 ? 'brinde resgatado' : 'já resgatado/esgotado (verificar)'}`);
      }
      const rows = await erp.erpQuery(
        `UPDATE coupons SET redeemed_at = NOW(), redeemed_sale_id = $2 WHERE upper(code) = upper($1) AND redeemed_at IS NULL AND COALESCE(max_uses,0) = 0 RETURNING code`,
        [pending.coupon_code, 'le:' + pending.id]);
      console.log(`🎟️ Cupom ${pending.coupon_code} (venda da Lê ${pending.id}): ${rows.length > 0 ? 'resgatado' : 'JÁ USADO (verificar)'}`);
    })().catch(e => console.error(`🎟️ Falha ao resgatar cupom ${pending.coupon_code}:`, e.message));
  }

  // Confirmação + resumo + próximo passo pra cliente
  if (wa.connected && pending.customer_phone) {
    try {
      const resumo = cartItems
        .map(i => [i.name, i.color, i.size && i.size !== 'Único' ? `tam ${i.size}` : '', `x${i.quantity || 1}`].filter(Boolean).join(' '))
        .join('\n');
      const metodo = pending.payment_method === 'pix' ? 'Pix' : 'cartão';
      const tipoEntrega = pending.tipo_entrega || 'retirada';
      let proximoPasso;
      if (tipoEntrega === 'retirada') {
        const loja = cartItems.find(i => i.loja)?.loja;
        proximoPasso = `Sua compra já vai ser separada! É só retirar na loja${loja ? ` de ${loja}` : ''} apresentando o seu nome. 🥰`;
      } else {
        proximoPasso = `Para organizarmos o envio, preencha o formulário com seu endereço:\n\nhttps://dblack-entregas.vercel.app/formulario\n\nAssim que preencher, sua encomenda entra na fila de envio! 🚚`;
      }
      const confirmMsg = `🎉 Pagamento via ${metodo} confirmado — R$ ${total.toFixed(2).replace('.', ',')}\n\n${resumo}\n\n${proximoPasso}`;
      await wa.sendMessage(pending.customer_phone, confirmMsg, { isBot: true });
      const confirmMsgId = genId();
      await queryRun(
        "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1,$2,true,$3,$4,1,NOW())",
        [confirmMsgId, pending.conversation_id, 'Lê (IA)', confirmMsg]);

      // Cupom não fiscal (gerado dos dados da venda da Lê — sem ERP)
      try {
        const taxaEntrega = parseFloat(pending.taxa_entrega) || 0;
        const items = cartItems.map(i => ({
          quantity: i.quantity || 1,
          name: [i.name, i.color, i.size && i.size !== 'Único' ? `tam ${i.size}` : ''].filter(Boolean).join(' '),
          price: parseFloat(i.price ?? i.price_pix ?? 0),
          sku: i.ref || '-',
        }));
        const subtotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
        // Desconto Cliente Black aparece no cupom (diferença entre preço de vitrine e cobrado)
        const descontoBlack = Math.max(0, Math.round(cartItems.reduce((s, i) =>
          s + ((parseFloat(i.price_pix) || parseFloat(i.price) || 0) - (parseFloat(i.price) || 0)) * (i.quantity || 1), 0) * 100) / 100);
        const sale = {
          cupom: 'LE-' + String(pending.id).slice(-6).toUpperCase(),
          items,
          subtotal: subtotal + descontoBlack,
          discount: descontoBlack + (parseFloat(pending.coupon_value) || 0),
          taxa_entrega: taxaEntrega,
          tipo_entrega: pending.tipo_entrega || 'retirada',
          total,
          payment_method: pending.payment_method,
        };
        const receiptBuffer = generateReceiptImage(sale, 'Lê (IA)', pending.customer_name || 'Cliente');
        const caption = `🧾 Cupom D'Black Store — ${sale.cupom}\nObrigado pela compra! ✨`;
        const cupomResult = await wa.sendImage(pending.customer_phone, receiptBuffer, caption, { isBot: true });
        const cupomMsgId = cupomResult?._waId || genId();
        const cupomMediaId = 'img_' + cupomMsgId;
        await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING",
          [cupomMediaId, 'image/png', receiptBuffer.toString('base64')]);
        await queryRun(
          "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1,$2,true,$3,$4,'image',$5,1,NOW())",
          [cupomMsgId, pending.conversation_id, 'Lê (IA)', `/media/${cupomMediaId}|${caption}`, `/media/${cupomMediaId}`]);
        if (broadcast) {
          broadcast('new_message', {
            conversation: { id: pending.conversation_id, last_message: '🧾 Cupom enviado', last_message_from_me: true },
            message: { id: cupomMsgId, conversation_id: pending.conversation_id, from_me: true, sender: 'Lê (IA)', content: `/media/${cupomMediaId}|${caption}`, media_type: 'image', media_url: `/media/${cupomMediaId}`, timestamp: new Date().toISOString() },
          });
        }
      } catch (e) {
        console.error('⚠️ Erro ao gerar/enviar cupom:', e.message);
      }

      // Agradecimento de despedida depois do comprovante (pedido do dono 29/09)
      try {
        const primeiroNome = (pending.customer_name || '').trim().split(/\s+/)[0] || '';
        const despedida = `${primeiroNome ? `${primeiroNome}, obrigada` : 'Obrigada'} demais pela sua compra! Foi um prazer atender você. Qualquer coisa que precisar, é só me chamar por aqui — estou à disposição 💕`;
        await wa.sendMessage(pending.customer_phone, despedida, { isBot: true });
        const despedidaMsgId = genId();
        await queryRun(
          "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1,$2,true,$3,$4,1,NOW())",
          [despedidaMsgId, pending.conversation_id, 'Lê (IA)', despedida]);
        if (broadcast) {
          broadcast('new_message', {
            conversation: { id: pending.conversation_id, last_message: despedida, last_message_from_me: true },
            message: { id: despedidaMsgId, conversation_id: pending.conversation_id, from_me: true, sender: 'Lê (IA)', content: despedida, timestamp: new Date().toISOString() },
          });
        }
      } catch (e) {
        console.error('⚠️ Erro no agradecimento final:', e.message);
      }
      const displayText = `🎉 Pagamento confirmado — R$ ${total.toFixed(2)}`;
      await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
        [displayText, pending.conversation_id]);
      if (broadcast) {
        broadcast('new_message', {
          conversation: { id: pending.conversation_id, last_message: displayText, last_message_from_me: true },
          message: { id: confirmMsgId, conversation_id: pending.conversation_id, from_me: true, sender: 'Lê (IA)', content: confirmMsg, timestamp: new Date().toISOString() },
        });
      }
    } catch (e) {
      console.error('⚠️ Erro ao enviar confirmação:', e.message);
    }
  }
  return true;
}

// Poller de fallback: se o webhook do Asaas não chegar, confirma pela consulta direta
setInterval(async () => {
  try {
    const rows = await queryAll("SELECT asaas_charge_id FROM pending_payments WHERE status = 'PENDING' AND created_at > NOW() - interval '48 hours'");
    for (const r of rows) {
      const st = await asaas.getChargeStatus(r.asaas_charge_id).catch(() => null);
      if (st && ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(st.status)) {
        console.log(`⏱️ Poller: cobrança ${r.asaas_charge_id} paga (webhook não chegou)`);
        await confirmPendingPayment(r.asaas_charge_id);
      }
    }
  } catch (e) { console.error('⚠️ Poller de pagamentos:', e.message); }
}, 90 * 1000);

// ─── Relatório diário das vendas da Lê (19h05 BRT) ───
// Tudo que foi PAGO no dia, agrupado por peça/cor/tamanho, no WhatsApp do número
// em chat_settings 'daily_report_phone' (padrão: Denilson) — pra baixa MANUAL no ERP.
setInterval(async () => {
  try {
    const sp = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    if (sp.getHours() !== 19 || sp.getMinutes() < 5 || sp.getMinutes() >= 15) return;
    const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const last = await queryOne("SELECT value FROM chat_settings WHERE key = 'daily_report_last'");
    if (last?.value === hoje) return;
    await queryRun("INSERT INTO chat_settings (key, value) VALUES ('daily_report_last', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [hoje]);

    const vendas = await queryAll(
      `SELECT customer_name, payment_method, amount, cart_data, tipo_entrega
         FROM pending_payments
        WHERE status = 'CONFIRMED'
          AND (confirmed_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
        ORDER BY confirmed_at`);

    const phoneRow = await queryOne("SELECT value FROM chat_settings WHERE key = 'daily_report_phone'");
    const reportPhone = (phoneRow?.value || '553195545210').replace(/\D/g, '');

    if (vendas.length === 0) {
      await wa.sendMessage(reportPhone, `📊 Vendas da Lê — ${hoje}\n\nNenhuma venda paga hoje.`, { isBot: true });
      return;
    }

    // Agrupa por peça + cor + tamanho pra facilitar a baixa no ERP
    const grupos = new Map();
    let totalDia = 0;
    for (const v of vendas) {
      totalDia += parseFloat(v.amount);
      const items = typeof v.cart_data === 'string' ? JSON.parse(v.cart_data) : v.cart_data;
      for (const i of items) {
        const key = [i.ref, i.name, i.color, i.size].join('|');
        const g = grupos.get(key) || { ref: i.ref || '', name: i.name, color: i.color || '', size: i.size || '', qty: 0 };
        g.qty += i.quantity || 1;
        grupos.set(key, g);
      }
    }
    const linhas = [...grupos.values()]
      .map(g => `• ${g.qty}x ${g.name}${g.color ? ` ${g.color}` : ''}${g.size && g.size !== 'Único' ? ` tam ${g.size}` : ''}${g.ref ? ` (ref ${g.ref})` : ''}`)
      .join('\n');
    const msg = `📊 Vendas da Lê — ${hoje}\n\n${vendas.length} pedido(s) pago(s) — total R$ ${totalDia.toFixed(2)}\n\nPARA BAIXAR NO ERP:\n${linhas}`;
    await wa.sendMessage(reportPhone, msg, { isBot: true });
    console.log(`📊 Relatório diário da Lê enviado (${vendas.length} pedidos)`);
  } catch (e) { console.error('⚠️ Relatório diário da Lê:', e.message); }
}, 60 * 1000);

app.post('/api/webhook/asaas', async (req, res) => {
  // Valida token de autenticação do Asaas
  const webhookToken = process.env.ASAAS_WEBHOOK_TOKEN;
  if (webhookToken) {
    const received = req.headers['asaas-access-token'] || req.query.token;
    if (received !== webhookToken) {
      console.log('⛔ Webhook Asaas rejeitado — token inválido');
      return res.status(403).json({ error: 'Não autorizado' });
    }
  }
  res.json({ ok: true }); // responde rápido
  try {
    const { event, payment } = req.body;
    if (!payment?.id) return;

    // Só processa confirmações de pagamento
    const confirmed = ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'];
    if (!confirmed.includes(event)) {
      if (event === 'PAYMENT_OVERDUE' || event === 'PAYMENT_DELETED' || event === 'PAYMENT_REFUNDED') {
        await queryRun("UPDATE pending_payments SET status = $1 WHERE asaas_charge_id = $2", [event.replace('PAYMENT_', ''), payment.id]);
      }
      return;
    }

    console.log("💰 Asaas: pagamento " + payment.id + " confirmado!");
    const ok = await confirmPendingPayment(payment.id);
    if (!ok) console.log("⚠️ Pagamento não encontrado ou já processado:", payment.id);
  } catch (e) { console.error('❌ Erro webhook Asaas:', e.message); }
});

// Webhook da Evolution API — protegido com chave secreta (opcional)
// Configure WEBHOOK_SECRET no .env para ativar. Na URL do webhook da Evolution, adicione ?secret=SUA_CHAVE
app.post('/api/webhook/evolution', async (req, res) => {
  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (webhookSecret) {
    const received = req.headers['x-webhook-secret'] || req.query.secret;
    if (received !== webhookSecret) {
      console.log('⛔ Webhook rejeitado — chave inválida. IP:', req.ip);
      return res.status(403).json({ error: 'Não autorizado' });
    }
  }
  res.json({ ok: true }); // responde rápido pra Evolution não dar timeout
  try {
    await wa.processWebhook(req.body);
  } catch (e) { console.error('Webhook erro:', e.message); }
});

// Webhook da API oficial do Meta (Cloud API)
// GET = verificação do endpoint (handshake exigido pelo Meta ao cadastrar o webhook)
app.get('/api/webhook/meta', (req, res) => {
  const verifyToken = process.env.META_WA_VERIFY_TOKEN;
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === verifyToken) {
    console.log('✅ Webhook do Meta verificado!');
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

// ─── Renovação do token do Instagram (login unificado / SUAT, não expira) ───
// Fluxo: abrir https://www.facebook.com/v23.0/dialog/oauth?client_id=<FB_APP_ID>&redirect_uri=<esta rota>&config_id=<CONFIG_ID>&response_type=code
// logado como o dono → Meta redireciona pra cá com ?code= → trocamos pelo token e gravamos
// em chat_settings.meta_ig_token (api.js lê de lá com fallback pro env META_IG_TOKEN).
app.get('/api/ig/oauth/callback', async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) return res.status(400).send('Faltou o ?code= da Meta.');
    const appId = process.env.META_FB_APP_ID || '2133094180871187';
    const secret = process.env.META_FB_APP_SECRET;
    if (!secret) return res.status(500).send('META_FB_APP_SECRET não configurado no Railway.');
    const redirectUri = `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/api/ig/oauth/callback`;
    const params = new URLSearchParams({ client_id: appId, client_secret: secret, redirect_uri: redirectUri, code });
    const r = await fetch(`https://graph.facebook.com/v23.0/oauth/access_token?${params}`);
    const json = await r.json().catch(() => ({}));
    if (!json.access_token) {
      console.error('[ig-oauth] troca falhou:', JSON.stringify(json?.error || json));
      return res.status(502).send('Meta recusou a troca do código: ' + (json?.error?.message || 'erro desconhecido') + ' — gere um código novo abrindo o diálogo de login de novo.');
    }
    await queryRun(
      "INSERT INTO chat_settings (key, value) VALUES ('meta_ig_token', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [json.access_token]
    );
    igApi.invalidateTokenCache();
    const tipo = json.expires_in ? `expira em ${Math.round(json.expires_in / 86400)} dias` : 'não expira';
    console.log(`✅ [ig-oauth] token do Instagram renovado e salvo no banco (${tipo})`);
    res.send(`✅ Token do Instagram renovado e salvo (${tipo})! As respostas do painel já devem funcionar. Pode fechar esta aba.`);
  } catch (e) {
    console.error('[ig-oauth]', e);
    res.status(500).send('Erro: ' + e.message);
  }
});

// ─── Black (assistente pessoal do dono) ───
// Mensagens vindas dos números do dono NÃO entram no painel/fluxo de clientes:
// o payload da Meta é repassado inteiro pro serviço da Black, que responde
// direto pela mesma Cloud API. BLACK_NUMBERS vazio desativa o desvio.
const BLACK_WEBHOOK_URL = process.env.BLACK_WEBHOOK_URL || '';
const BLACK_WEBHOOK_TOKEN = process.env.BLACK_WEBHOOK_TOKEN || '';
// Número canônico: só dígitos e sem o nono dígito (wa_id da Meta costuma vir sem o 9)
const blackCanon = (n) => {
  n = String(n || '').replace(/\D/g, '');
  return n.startsWith('55') && n.length === 13 && n[4] === '9' ? n.slice(0, 4) + n.slice(5) : n;
};
const BLACK_NUMBERS = (process.env.BLACK_NUMBERS || '').split(',').map(blackCanon).filter(Boolean);

function metaWaMessages(body) {
  const msgs = [];
  for (const entry of body?.entry || [])
    for (const change of entry.changes || [])
      msgs.push(...(change.value?.messages || []));
  return msgs;
}

// Só desvia se TODAS as mensagens do payload forem do dono (na prática a Meta manda 1 por chamada)
function isBlackPayload(body) {
  if (!BLACK_WEBHOOK_URL || !BLACK_NUMBERS.length || body?.object === 'instagram') return false;
  const msgs = metaWaMessages(body);
  return msgs.length > 0 && msgs.every(m => BLACK_NUMBERS.includes(blackCanon(m.from)));
}

async function forwardToBlack(body) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(BLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-token': BLACK_WEBHOOK_TOKEN },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) return;
      console.error(`[black] repasse falhou (${r.status}): ${(await r.text()).slice(0, 200)}`);
    } catch (e) { console.error(`[black] repasse erro (tentativa ${i + 1}/3):`, e.message); }
    await new Promise(r => setTimeout(r, 2000 * (i + 1)));
  }
}

app.post('/api/webhook/meta', async (req, res) => {
  // Eventos do Instagram (live commerce) chegam no mesmo endpoint, com object === 'instagram'
  if (req.body?.object === 'instagram') {
    res.sendStatus(200); // responder já — a Meta desativa a assinatura se demorar/falhar
    handleInstagramWebhook(req.body).catch(err => console.error('[ig-webhook]', err));
    return;
  }
  res.sendStatus(200); // responde rápido — Meta reenvia se demorar
  if (isBlackPayload(req.body)) {
    forwardToBlack(req.body).catch(err => console.error('[black]', err));
    return; // mensagem do dono: não cria conversa nem aparece pras atendentes
  }
  try {
    await wa.processWebhook(req.body);
  } catch (e) { console.error('Webhook Meta erro:', e.message); }
});

wa.on('qr', async (qr) => {
  currentQR = await QRCode.toDataURL(qr);
  broadcast('qr', { qr: currentQR });
});

wa.on('pairing_code', (code) => {
  currentPairingCode = code;
  broadcast('pairing_code', { code });
  console.log('🔢 Código de pareamento enviado aos clientes:', code);
});

// ─── Alertas de queda do WhatsApp (via ntfy — fora do WhatsApp) ───
// Espera 2 min antes do primeiro alerta (evita falso alarme em queda transitória),
// depois re-alerta a cada 15 min enquanto estiver fora do ar.
const { sendAlert } = require('./alert');
let waDownSince = null;
let waDownAlerted = false;
let waAlertTimer = null;

function scheduleDownAlert(delay = 120000) {
  if (waAlertTimer) return;
  waAlertTimer = setTimeout(async () => {
    waAlertTimer = null;
    if (wa.connected) { waDownSince = null; waDownAlerted = false; return; }
    waDownAlerted = true;
    const mins = Math.max(1, Math.round((Date.now() - (waDownSince || Date.now())) / 60000));
    await sendAlert(
      '🚨 WhatsApp do D\'Black Chat CAIU',
      `Desconectado há ${mins} min. Clientes sem resposta!\n\nAbra o painel → Configurações → Parear, e digite o código no celular em Aparelhos conectados → Conectar com número de telefone.`
    );
    scheduleDownAlert(900000); // re-alerta em 15 min se continuar fora
  }, delay);
}

wa.on('connected', () => {
  currentQR = null;
  currentPairingCode = null;
  broadcast('wa_status', { connected: true });
  if (waAlertTimer) { clearTimeout(waAlertTimer); waAlertTimer = null; }
  if (waDownAlerted) {
    const mins = Math.max(1, Math.round((Date.now() - (waDownSince || Date.now())) / 60000));
    sendAlert('✅ WhatsApp reconectado', `O WhatsApp do D'Black Chat voltou após ${mins} min fora do ar.`, { tags: ['white_check_mark'], priority: 3 });
  }
  waDownSince = null;
  waDownAlerted = false;
});

wa.on('disconnected', () => {
  currentQR = null;
  currentPairingCode = null;
  broadcast('wa_status', { connected: false, message: 'WhatsApp desconectou. Tentando reconectar...' });
  console.log('⚠️ WhatsApp desconectou — tentando reconexão automática...');
  if (!waDownSince) waDownSince = Date.now();
  scheduleDownAlert();
});

// Reconexão automática esgotada — só o pairing code resolve (ação manual no celular)
wa.on('recovery_needed', () => {
  sendAlert(
    '🚨 WhatsApp precisa de reconexão MANUAL',
    'A reconexão automática falhou (provável device_removed). NÃO insista no QR code.\n\n1. Abra o painel → Configurações → Parear\n2. No celular: Aparelhos conectados → Conectar com número de telefone\n3. Digite o código IMEDIATAMENTE (expira rápido)'
  );
});

// Atualiza status de entrega das mensagens (enviado/entregue/lido)
wa.on('message_ack', async ({ id, ack }) => {
  try {
    // ack = -1 (falha) é terminal — status atrasado não pode voltar a marcar como enviado
    await queryRun("UPDATE messages SET ack = $1 WHERE id = $2 AND ack < $1 AND ack != -1", [ack, id]);
    broadcast('message_ack', { id, ack });
  } catch (e) { console.error('Erro ao atualizar ack:', e.message); }
});

// Meta recusou a entrega (ex.: "Re-engagement message" = janela de 24h expirada)
wa.on('message_failed', async ({ id, code, reason }) => {
  try {
    await queryRun("UPDATE messages SET ack = -1 WHERE id = $1", [id]);
    broadcast('message_ack', { id, ack: -1, reason });
  } catch (e) { console.error('Erro ao marcar falha de entrega:', e.message); }
  // Aviso do Cliente Black recusado fora da janela de 24h → reenvia via template aprovado
  try { await clienteBlack.handleDeliveryFailure({ id, code, reason }); }
  catch (e) { console.error('CB handleDeliveryFailure:', e.message); }
});

// Quando recebe mensagem do WhatsApp — entra na fila pra processar sequencialmente
wa.on('message', (msg) => {
  msgQueue.add(async () => {
    try {
      // Marca como lido (simula comportamento humano) — sem await: é só cosmético
      // (✓✓ azul) e o round-trip à Meta não pode segurar a fila em pico
      if (msg.id) wa.markAsRead(msg.id, msg.phone);

      // Busca ou cria conversa para este telefone
      let conv = await queryOne("SELECT * FROM conversations WHERE phone = $1 AND status != 'finalizado' ORDER BY started_at DESC LIMIT 1", [msg.phone]);

      if (!conv) {
        // Nova conversa — vai pra fila "aguardando"
        const convId = genId();
        await queryRun(
          `INSERT INTO conversations (id, phone, customer_name, customer_push_name, status, unread_count, last_message, last_message_at, last_message_from_me, real_phone)
           VALUES ($1, $2, $3, $4, 'aguardando', 1, $5, NOW(), false, $6)`,
          [convId, msg.phone, msg.pushName || msg.phone, msg.pushName || '', msg.content, msg.realPhone || null]
        );
        conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [convId]);

        // Envia saudação automática para cliente novo (só se IA estiver desativada)
        const aiEnabled = await aiAgent.isAgentEnabled();
        const greetingText = !aiEnabled ? await getGreeting() : null;
        if (wa.connected && greetingText) {
          try {
            const greeting = greetingText.replace('{nome}', msg.pushName || 'cliente');
            const greetResult = await wa.sendMessage(msg.phone, greeting, { isBot: true });
            // Salva a saudação no histórico
            const greetId = greetResult?._waId || genId();
            await queryRun(
              "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1, $2, true, $3, $4, 1, NOW())",
              [greetId, convId, 'D\'Black Bot', greeting]
            );
            console.log(`👋 Saudação enviada para ${msg.pushName || msg.phone}`);
          } catch (e) { console.error('Erro ao enviar saudação:', e.message); }
        }
      } else {
        // Atualiza conversa existente — se finalizada, reabre como aguardando
        // (ai_muted volta a false: atendimento novo, a Lê tenta de novo)
        const reopen = conv.status === 'finalizado' ? ", status = 'aguardando', assigned_to = NULL, ai_muted = false" : '';
        await queryRun(
          `UPDATE conversations SET unread_count = unread_count + 1, last_message = $1, last_message_at = NOW(), last_message_from_me = false, customer_push_name = COALESCE(NULLIF($2, ''), customer_push_name), real_phone = COALESCE(NULLIF($4, ''), real_phone)${reopen} WHERE id = $3`,
          [msg.content, msg.pushName || '', conv.id, msg.realPhone || '']
        );
        if (conv.status === 'finalizado') console.log(`🔄 Conversa ${conv.phone} reaberta (era finalizada)`);
        conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conv.id]);
      }

      // Salva mensagem (com media_url se tiver)
      const msgId = msg.id || genId();
      await queryRun(
        "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, reply_to, timestamp) VALUES ($1, $2, false, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING",
        [msgId, conv.id, msg.pushName || msg.phone, msg.content, msg.mediaType || null, msg.mediaUrl || null, msg.replyTo || null, msg.timestamp]
      );

      // Cliente veio do funil da Lê no Instagram (link wa.me com pedido pré-escrito
      // gerado pelo le-ig.js) → etiqueta a conversa pra medir o funil IG → WhatsApp
      if (/vim do instagram/i.test(msg.content || '')) {
        try {
          const hasTag = await queryOne("SELECT id FROM conversation_tags WHERE conversation_id = $1 AND tag = 'Instagram'", [conv.id]);
          if (!hasTag) {
            await queryRun("INSERT INTO conversation_tags (id, conversation_id, tag, color) VALUES ($1, $2, 'Instagram', '#E1306C')", [genId(), conv.id]);
            const tags = await queryAll("SELECT tag FROM conversation_tags WHERE conversation_id = $1", [conv.id]);
            await queryRun("UPDATE conversations SET tags = $1 WHERE id = $2", [tags.map(t => t.tag).join(','), conv.id]);
            conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conv.id]);
            console.log(`🛍 ${conv.phone} chegou pelo funil do Instagram — conversa etiquetada`);
          }
        } catch (e) { console.error('Erro ao etiquetar origem Instagram:', e.message); }
      }

      // Notifica todos os atendentes em tempo real
      broadcast('new_message', {
        conversation: conv,
        message: { id: msgId, conversation_id: conv.id, from_me: false, sender: msg.pushName || msg.phone, content: msg.content, media_type: msg.mediaType, media_url: msg.mediaUrl, reply_to: msg.replyTo || null, timestamp: msg.timestamp },
      });

      // Comprovante (imagem/documento) cancela o cronômetro de pagamento pendente
      if ((msg.mediaType === 'image' || msg.mediaType === 'document') && cancelPaymentTimer(conv.id)) {
        console.log(`⏰ Cronômetro cancelado — ${conv.phone} enviou comprovante`);
      }

      // ─── CLIENTE BLACK + LISTA VIP ───
      // Roda APÓS a mensagem estar salva (fica registrada mesmo se o bot falhar).
      // Bot em paralelo, como a saudação: não muda status da conversa nem a fila.
      let vipHandled = false;
      try {
        vipHandled = await clienteBlack.handleIncoming(conv, msg);
      } catch (e) { console.error('❌ Erro no fluxo Cliente Black:', e.message); }
      if (!vipHandled) {
        try {
          vipHandled = await vip.handleIncoming(conv, msg);
        } catch (e) { console.error('❌ Erro no fluxo VIP:', e.message); }
      }

      // ─── AGENTE DE IA "Lê" ───
      // Responde automaticamente se: IA ativa + conversa aguardando (sem atendente humano)
      // IMPORTANTE: roda FORA da fila para não bloquear mensagens de outros clientes
      // (se o VIP já respondeu esta mensagem, a Lê não responde junto)
      if (conv.status === 'aguardando' && !vipHandled && !conv.ai_muted) {
        // Botão "Atendimento humano" (follow-up da Lê): transfere direto, sem passar pela IA
        if (msg.interactiveId === 'atendimento_humano') {
          setImmediate(async () => {
            try {
              const texto = 'Perfeito! Já avisei as meninas da nossa equipe — uma delas continua o atendimento com você por aqui mesmo, tá bom? 😉';
              await wa.sendMessage(msg.phone, texto, { isBot: true });
              const hMsgId = genId();
              await queryRun(
                "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1,$2,true,$3,$4,1,NOW())",
                [hMsgId, conv.id, 'Lê (IA)', texto]);
              await queryRun("UPDATE conversations SET ai_muted = true, last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
                ['🙋 Cliente pediu atendimento humano', conv.id]);
              const freshConv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conv.id]);
              broadcast('new_message', {
                conversation: freshConv || { id: conv.id },
                message: { id: hMsgId, conversation_id: conv.id, from_me: true, sender: 'Lê (IA)', content: texto, timestamp: new Date().toISOString() },
              });
              broadcast('conversation_updated', freshConv);
              console.log(`🙋 ${msg.pushName || msg.phone} pediu atendimento humano (botão do follow-up)`);
            } catch (e) { console.error('❌ Erro ao transferir por botão:', e.message); }
          });
          return;
        }

        const aiEnabled = await aiAgent.isAgentEnabled();

        // Modo teste: se ai_test_phones estiver configurado, só responde esses números
        let aiAllowed = aiEnabled;
        if (aiEnabled) {
          try {
            const testRow = await queryOne("SELECT value FROM chat_settings WHERE key = 'ai_test_phones'");
            if (testRow && testRow.value && testRow.value.trim()) {
              const testPhones = testRow.value.split(',').map(p => p.trim().replace(/\D/g, ''));
              const cleanPhone = (msg.phone || '').replace(/\D/g, '');
              aiAllowed = testPhones.some(tp => cleanPhone.includes(tp) || tp.includes(cleanPhone.slice(-11)));
              if (!aiAllowed) console.log(`🧪 Lê em modo teste — ignorando ${msg.phone} (não está na lista)`);
            }
          } catch (e) { /* sem config de teste = responde todos */ }
        }

        if (aiAllowed) {
          const aiConvId = conv.id;
          const aiPhone = msg.phone;
          const aiPushName = msg.pushName;
          // Clique em botão/menu chega com o id junto: a Lê identifica a escolha
          // de forma determinística (o painel/histórico não mostra o marcador)
          const aiContent = msg.interactiveId ? `${msg.content}\n[clique: ${msg.interactiveId}]` : msg.content;
          const aiMediaType = msg.mediaType;

          // Trava + debounce por conversa (padrão da Lê do IG): rajada de mensagens
          // ("Oi" / "Oi" / "Bom dia") gera UMA resposta só; se chegar mensagem nova
          // durante a geração, roda mais uma rodada com a última (máx 3).
          const aiLock = aiInFlight.get(aiConvId);
          if (aiLock) {
            aiLock.dirty = true;
            aiLock.last = { content: aiContent, mediaType: aiMediaType };
            return;
          }
          aiInFlight.set(aiConvId, { dirty: false, last: { content: aiContent, mediaType: aiMediaType } });

          // Processa IA em background (não bloqueia a fila)
          setImmediate(async () => {
            try {
              let aiRounds = 0;
              do {
                await new Promise(r => setTimeout(r, 6000)); // agrupa a rajada
                const aiState = aiInFlight.get(aiConvId);
                aiState.dirty = false;
                // A conversa pode ter sido aceita por uma atendente durante a espera
                const aiFresh = await queryOne("SELECT status FROM conversations WHERE id = $1", [aiConvId]);
                if (!aiFresh || aiFresh.status !== 'aguardando') break;
                await respondWithAI(aiConvId, aiState.last.content, aiPushName, aiState.last.mediaType, aiPhone);
                aiRounds++;
              } while (aiInFlight.get(aiConvId)?.dirty && aiRounds < 3);
            } catch (e) {
              console.error('❌ Erro IA ao responder:', e.message);
            } finally {
              aiInFlight.delete(aiConvId);
            }
          });

          async function respondWithAI(aiConvId, aiContent, aiPushName, aiMediaType, aiPhone) {
            try {
              const aiResponse = await aiAgent.generateResponse(aiConvId, aiContent, aiPushName, aiMediaType, aiPhone);
              if (aiResponse.text) {
                let aiWaResult = await wa.sendMessage(aiPhone, aiResponse.text, { isBot: true });
                // Retry se falhou (timeout, erro 500, etc)
                if (!aiWaResult?.key?.id && (aiWaResult?.status >= 400 || aiWaResult?.error)) {
                  console.log('⚠️ Retry envio da Lê para', aiPhone);
                  await new Promise(r => setTimeout(r, 2000));
                  aiWaResult = await wa.sendMessage(aiPhone, aiResponse.text, { isBot: false });
                }
                if (!aiWaResult?.key?.id && (aiWaResult?.status >= 400 || aiWaResult?.error)) {
                  console.error('❌ Erro ao enviar resposta da Lê:', JSON.stringify(aiWaResult).slice(0, 300));
                }
                const aiMsgId = aiWaResult?._waId || genId();
                await queryRun(
                  "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1, $2, true, $3, $4, 1, NOW())",
                  [aiMsgId, aiConvId, 'Lê (IA)', aiResponse.text]
                );
                await queryRun(
                  "UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
                  [aiResponse.text, aiConvId]
                );
                const freshConv = await queryOne("SELECT * FROM conversations WHERE id = $1", [aiConvId]);
                broadcast('new_message', {
                  conversation: freshConv || { id: aiConvId, last_message: aiResponse.text, last_message_from_me: true },
                  message: { id: aiMsgId, conversation_id: aiConvId, from_me: true, sender: 'Lê (IA)', content: aiResponse.text, timestamp: new Date().toISOString() },
                });
                console.log(`🤖 Lê respondeu para ${aiPushName || aiPhone}`);

                if (aiResponse.shouldTransfer) {
                  console.log(`🔀 Lê transferindo ${aiPushName || aiPhone} para atendente humano`);
                  // ai_muted: a Lê para de responder nesta conversa (conversa nova reseta)
                  await queryRun(
                    "UPDATE conversations SET ai_muted = true, last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
                    ['🔀 IA transferiu para atendente', aiConvId]
                  );
                  broadcast('conversation_updated', { ...freshConv, last_message: '🔀 IA transferiu para atendente' });
                }
              }
            } catch (e) {
              console.error('❌ Erro IA ao responder:', e.message);
            }
          }
        }
      }

      if (msgQueue.size > 0) console.log(`📬 Fila: ${msgQueue.size} mensagens pendentes`);
    } catch (e) {
      console.error('❌ Erro ao processar mensagem:', e.message);
    }
  }, msg.phone || '');
});

// ═══════════════════════════════════
// ═══  AUTH ROUTES                ═══
// ═══════════════════════════════════
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email e senha são obrigatórios' });
    // Autentica no banco do ERP
    const user = await erp.findUser(email);
    if (!user) return res.status(401).json({ error: 'Usuário não encontrado' });

    const validPass = await bcrypt.compare(password, user.password);
    if (!validPass) return res.status(401).json({ error: 'Senha inválida' });

    const avatar = user.avatar || user.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
    // No chat: admin do ERP = admin, demais = atendente
    const chatRole = user.role === 'admin' ? 'admin' : 'atendente';
    const token = jwt.sign({ id: user.id, name: user.name, role: chatRole, erpRole: user.role, avatar }, JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, id: user.id, name: user.name, role: chatRole, avatar });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/auth/me', auth, async (req, res) => {
  // Busca no ERP pra garantir que ainda está ativo
  const user = await erp.findUser(req.user.name);
  if (!user || !user.active) return res.status(401).json({ error: 'Usuário não encontrado' });
  const avatar = user.avatar || user.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  const chatRole = user.role === 'admin' ? 'admin' : 'atendente';
  res.json({ id: user.id, name: user.name, email: user.email, role: chatRole, avatar, active: user.active });
});

// ═══════════════════════════════════
// ═══  USERS (admin only)         ═══
// ═══════════════════════════════════
// Lista usuários do ERP (somente leitura — gerenciar pelo ERP)
app.get('/api/users', auth, async (req, res) => {
  try {
    const users = await erp.listUsers();
    // Mapeia role do ERP para o chat
    res.json(users.map(u => ({
      ...u,
      role: u.role === 'admin' ? 'admin' : 'atendente',
      avatar: u.avatar || u.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2),
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  CONVERSATIONS              ═══
// ═══════════════════════════════════
app.get('/api/conversations', auth, async (req, res) => {
  try {
    // Todas as ativas (aguardando + atendendo) + finalizadas dos últimos 2 dias
    const convs = await queryAll(
      `SELECT * FROM conversations
       WHERE status IN ('aguardando', 'atendendo')
       UNION ALL
       SELECT * FROM conversations
       WHERE status = 'finalizado' AND finished_at > NOW() - INTERVAL '2 days'
       ORDER BY last_message_at DESC`
    );
    res.json(convs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Busca conversas por nome ou telefone — INCLUI finalizadas antigas (que não aparecem na lista padrão).
// Resolve o "sumiço" das conversas: os dados continuam no banco, aqui a equipe reencontra qualquer cliente.
app.get('/api/conversations/search', auth, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const like = '%' + q + '%';
    const digits = q.replace(/\D/g, '');
    const params = [like];
    let phoneClause = '';
    if (digits.length >= 3) {
      params.push('%' + digits + '%');
      phoneClause = ` OR phone ILIKE $${params.length} OR real_phone ILIKE $${params.length}`;
    }
    const convs = await queryAll(
      `SELECT * FROM conversations
       WHERE customer_name ILIKE $1 OR customer_push_name ILIKE $1 OR phone ILIKE $1${phoneClause}
       ORDER BY last_message_at DESC LIMIT 50`,
      params
    );
    res.json(convs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Aceitar conversa (mover de aguardando → atendendo)
app.post('/api/conversations/:id/accept', auth, async (req, res) => {
  try {
    await queryRun(
      "UPDATE conversations SET status = 'atendendo', agent_id = $1, agent_name = $2, accepted_at = NOW() WHERE id = $3",
      [req.user.id, req.user.name, req.params.id]
    );
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
    broadcast('conversation_updated', conv);
    res.json(conv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Finalizar conversa
app.post('/api/conversations/:id/finish', auth, async (req, res) => {
  try {
    await queryRun(
      "UPDATE conversations SET status = 'finalizado', finished_at = NOW(), finished_by = $1 WHERE id = $2",
      [req.user.name, req.params.id]
    );
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
    broadcast('conversation_updated', conv);
    res.json(conv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Transferir conversa (devolve pra fila)
app.post('/api/conversations/:id/transfer', auth, async (req, res) => {
  try {
    await queryRun(
      "UPDATE conversations SET status = 'aguardando', agent_id = NULL, agent_name = NULL WHERE id = $1",
      [req.params.id]
    );
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
    broadcast('conversation_updated', conv);
    res.json(conv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Cronômetro de pagamento Pix ───
// A atendente manda a chave Pix + valor e dispara o cronômetro: o cliente recebe
// o prazo na hora, um lembrete faltando 5 min e o aviso de prazo encerrado.
// Comprovante (imagem/documento) do cliente cancela os avisos pendentes.
const paymentTimers = new Map(); // conversation_id → { timeouts, expiresAt }

function cancelPaymentTimer(convId) {
  const t = paymentTimers.get(convId);
  if (!t) return false;
  t.timeouts.forEach(clearTimeout);
  paymentTimers.delete(convId);
  return true;
}

// Mensagem de bot no meio do atendimento (não muda status nem fila)
async function sendTimerMessage(convId, text) {
  const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [convId]);
  if (!conv || conv.status === 'finalizado') return; // atendimento já fechou — não incomoda
  let msgId = genId();
  try {
    const r = await wa.sendMessage(conv.phone, text);
    msgId = r?._waId || msgId;
  } catch (e) { console.error('⏰ Cronômetro: envio falhou para', conv.phone, ':', e.message); }
  await queryRun(
    "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1, $2, true, $3, $4, 1, NOW()) ON CONFLICT (id) DO NOTHING",
    [msgId, convId, "D'Black Bot", text]);
  await queryRun(
    "UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
    [text, convId]);
  const updated = await queryOne("SELECT * FROM conversations WHERE id = $1", [convId]);
  broadcast('new_message', { conversation: updated, message: { id: msgId, conversation_id: convId, from_me: true, sender: "D'Black Bot", content: text, ack: 1, timestamp: new Date().toISOString() } });
}

app.post('/api/conversations/:id/payment-timer', auth, async (req, res) => {
  try {
    const minutes = Math.min(120, Math.max(1, parseInt(req.body?.minutes, 10) || 15));
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (conv.channel === 'instagram') return res.status(400).json({ error: 'Prazo Pix disponível só no WhatsApp por enquanto.' });
    cancelPaymentTimer(conv.id); // disparar de novo reinicia o prazo
    const deadline = new Date(Date.now() + minutes * 60000);
    const hhmm = deadline.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
    await sendTimerMessage(conv.id,
      `⏰ *Cronômetro de reserva: ${minutes} minutos!*\n\nSuas peças ficam reservadas até *${hhmm}*. É só fazer o Pix dentro desse prazo e mandar o comprovante aqui, combinado? 😉🖤`);
    const timeouts = [];
    if (minutes > 7) {
      timeouts.push(setTimeout(() => {
        sendTimerMessage(conv.id, '⏳ *Faltam 5 minutinhos* pra garantir a sua reserva! Consegue fazer o Pix aí? Qualquer dúvida me chama 🖤').catch(console.error);
      }, (minutes - 5) * 60000));
    }
    timeouts.push(setTimeout(() => {
      paymentTimers.delete(conv.id);
      sendTimerMessage(conv.id, `⏰ O prazo da reserva (${minutes} min) terminou!\n\nSe você já fez o Pix, é só mandar o comprovante aqui. Se precisar de mais um tempinho, fala com a gente que dá um jeito 😉🖤`).catch(console.error);
      console.log(`⏰ Prazo de pagamento expirou sem comprovante: conversa ${conv.id} (${conv.phone})`);
    }, minutes * 60000));
    paymentTimers.set(conv.id, { timeouts, expiresAt: deadline.getTime() });
    console.log(`⏰ ${req.user.name} disparou cronômetro de ${minutes} min para ${conv.phone}`);
    res.json({ success: true, expires_at: deadline.toISOString() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/conversations/:id/payment-timer', auth, (req, res) => {
  res.json({ canceled: cancelPaymentTimer(req.params.id) });
});

// Atualizar telefone real de conversa LID
app.put('/api/conversations/:id/real-phone', auth, async (req, res) => {
  try {
    const { real_phone } = req.body;
    await queryRun("UPDATE conversations SET real_phone = $1 WHERE id = $2", [real_phone || null, req.params.id]);
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
    broadcast('conversation_updated', conv);
    res.json(conv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  MESSAGES                   ═══
// ═══════════════════════════════════
app.get('/api/messages/:conversationId', auth, async (req, res) => {
  try {
    // Carrega últimas 100 mensagens (conversas longas não precisam carregar tudo)
    const msgs = await queryAll(
      `SELECT * FROM (
        SELECT * FROM messages WHERE conversation_id = $1 ORDER BY timestamp DESC LIMIT 100
      ) sub ORDER BY timestamp ASC`,
      [req.params.conversationId]
    );
    // Marca como lido — mas NÃO se for admin (admin só monitora)
    if (req.user.role !== 'admin') {
      await queryRun("UPDATE conversations SET unread_count = 0 WHERE id = $1", [req.params.conversationId]);
    }
    res.json(msgs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Marcar conversa como não lida
app.post('/api/conversations/:conversationId/mark-unread', auth, async (req, res) => {
  try {
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.conversationId]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    const count = conv.unread_count > 0 ? conv.unread_count : 1;
    await queryRun("UPDATE conversations SET unread_count = $1 WHERE id = $2", [count, conv.id]);
    const updated = { ...conv, unread_count: count };
    broadcast('conversation_updated', updated);
    res.json(updated);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Enviar mensagem (atendente → cliente via WhatsApp)
app.post('/api/messages/send', auth, async (req, res) => {
  try {
    const { conversation_id, content, reply_to } = req.body;
    if (!conversation_id || !content || !content.trim()) return res.status(400).json({ error: 'Conversa e conteúdo são obrigatórios' });
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });

    let msgId;
    if (conv.channel === 'instagram') {
      // DM do Instagram — sem negrito/citação; janela de 24h após a última msg do cliente
      try {
        const igResult = await igApi.sendDirectMessage(conv.phone, `${req.user.name}: ${content}`);
        msgId = igResult?.message_id || genId();
      } catch (e) {
        const reason = e.details?.error_subcode === 2534022 || /window/i.test(e.message)
          ? 'Janela de 24h expirada — o cliente precisa mandar uma nova mensagem no Instagram.'
          : e.message;
        return res.status(400).json({ error: `Instagram recusou o envio: ${reason}` });
      }
    } else {
      // Envia via WhatsApp com nome do atendente (reply_to = wamid da msg citada)
      const waText = `*${req.user.name}:*\n${content}`;
      const waResult = await wa.sendMessage(conv.phone, waText, { replyTo: reply_to || null });
      // Usa o ID do WhatsApp para rastrear entrega/leitura (se disponível)
      msgId = waResult?._waId || genId();
    }
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, reply_to, ack, timestamp) VALUES ($1, $2, true, $3, $4, $5, 1, NOW()) ON CONFLICT (id) DO NOTHING",
      [msgId, conversation_id, req.user.name, content, reply_to || null]
    );

    // Atualiza última mensagem
    await queryRun(
      "UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
      [content, conversation_id]
    );

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content, reply_to: reply_to || null, ack: 1, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: content, last_message_from_me: true }, message });
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reengajamento: fora da janela de 24h só template aprovado chega no cliente
const REENGAGE_TEMPLATE = process.env.REENGAGE_TEMPLATE || 'reengajamento_atendimento';
const REENGAGE_TEXT = "Olá! Tentamos te responder aqui na D'Black Store, mas a conversa expirou. Toque no botão abaixo ou responda esta mensagem para continuarmos o seu atendimento.";
const reengageLastSent = new Map(); // conversation_id → timestamp, evita clique repetido

app.post('/api/messages/send-template', auth, async (req, res) => {
  try {
    const { conversation_id } = req.body;
    if (!conversation_id) return res.status(400).json({ error: 'Conversa é obrigatória' });
    if (typeof wa.sendTemplate !== 'function') return res.status(400).json({ error: 'O provedor atual não suporta templates' });
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });

    if (conv.channel === 'instagram') return res.status(400).json({ error: 'Template de reengajamento não existe no Instagram — o cliente precisa mandar uma nova mensagem.' });

    const last = reengageLastSent.get(conversation_id) || 0;
    if (Date.now() - last < 10 * 60 * 1000) {
      return res.status(429).json({ error: 'Template já enviado para este cliente há poucos minutos. Aguarde a resposta.' });
    }

    const waResult = await wa.sendTemplate(conv.phone, REENGAGE_TEMPLATE);
    reengageLastSent.set(conversation_id, Date.now());

    const msgId = waResult?._waId || genId();
    const displayText = `📩 ${REENGAGE_TEXT}`;
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1, $2, true, $3, $4, 1, NOW()) ON CONFLICT (id) DO NOTHING",
      [msgId, conversation_id, req.user.name, displayText]
    );
    await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2", ['📩 Template de reengajamento', conversation_id]);

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content: displayText, ack: 1, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: '📩 Template de reengajamento', last_message_from_me: true }, message });
    console.log(`📩 Template de reengajamento enviado por ${req.user.name} para ${conv.phone}`);
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Enviar imagem (atendente → cliente via WhatsApp) — com compressão automática
app.post('/api/messages/send-image', auth, upload.single('image'), async (req, res) => {
  try {
    const { conversation_id, caption } = req.body;
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (!req.file) return res.status(400).json({ error: 'Imagem não enviada' });

    // Comprime a imagem: reduz para max 1280px e qualidade 80% (JPEG)
    let imageBuffer = req.file.buffer;
    try {
      imageBuffer = await sharp(req.file.buffer)
        .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
      console.log(`📷 Imagem comprimida: ${Math.round(req.file.buffer.length/1024)}KB → ${Math.round(imageBuffer.length/1024)}KB`);
    } catch (e) {
      console.log('⚠️ Compressão falhou, usando original:', e.message);
    }

    let msgId, mediaId;
    if (conv.channel === 'instagram') {
      // Instagram: salva a imagem primeiro e manda a URL pública pra Meta baixar
      mediaId = 'img_' + genId();
      await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [mediaId, 'image/jpeg', imageBuffer.toString('base64')]);
      const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
      if (!base) return res.status(400).json({ error: 'URL pública não configurada para mídia no Instagram' });
      try {
        const igResult = await igApi.sendMediaMessage(conv.phone, 'image', `${base}/media/${mediaId}`);
        msgId = igResult?.message_id || genId();
        // Instagram não tem legenda junto da imagem — vai como mensagem separada
        if (caption) await igApi.sendDirectMessage(conv.phone, caption).catch(() => {});
      } catch (e) {
        return res.status(400).json({ error: `Instagram recusou a imagem: ${e.message}` });
      }
    } else {
      // Envia pra Meta e grava no banco EM PARALELO (eram sequenciais — o id da mídia
      // não precisa do wamid, então a gravação não atrasa mais a resposta ao painel)
      mediaId = 'img_' + genId();
      const [waResult] = await Promise.all([
        wa.sendImage(conv.phone, imageBuffer, caption || ''),
        queryRun(
          "INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
          [mediaId, 'image/jpeg', imageBuffer.toString('base64')]
        ),
      ]);
      msgId = waResult?._waId || genId();
    }

    const mediaUrl = `/media/${mediaId}`;
    const displayText = caption ? `📷 ${caption}` : '📷 Imagem';
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'image', $5, 1, NOW())",
      [msgId, conversation_id, req.user.name, mediaUrl + (caption ? `|${caption}` : ''), mediaUrl]
    );
    await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2", [displayText, conversation_id]);

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content: mediaUrl + (caption ? `|${caption}` : ''), media_type: 'image', media_url: mediaUrl, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: displayText, last_message_from_me: true }, message });
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Encaminhar imagem de uma conversa para outra (reusa a mídia já salva no banco)
app.post('/api/messages/forward-image', auth, async (req, res) => {
  try {
    const { message_id, target_conversation_id } = req.body;
    const srcMsg = await queryOne("SELECT * FROM messages WHERE id = $1", [message_id]);
    if (!srcMsg) return res.status(404).json({ error: 'Mensagem não encontrada' });
    if (srcMsg.media_type !== 'image' || !srcMsg.media_url?.startsWith('/media/')) {
      return res.status(400).json({ error: 'Só é possível encaminhar imagens' });
    }
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [target_conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa de destino não encontrada' });

    const mediaId = srcMsg.media_url.replace('/media/', '');
    const media = await queryOne("SELECT mime_type, data FROM media_files WHERE id = $1", [mediaId]);
    if (!media) return res.status(404).json({ error: 'Imagem não está mais disponível (mídia expirada)' });
    const imageBuffer = Buffer.from(media.data, 'base64');

    let msgId;
    if (conv.channel === 'instagram') {
      const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
      if (!base) return res.status(400).json({ error: 'URL pública não configurada para mídia no Instagram' });
      try {
        const igResult = await igApi.sendMediaMessage(conv.phone, 'image', `${base}${srcMsg.media_url}`);
        msgId = igResult?.message_id || genId();
      } catch (e) {
        return res.status(400).json({ error: `Instagram recusou a imagem: ${e.message}` });
      }
    } else {
      const waResult = await wa.sendImage(conv.phone, imageBuffer, '');
      msgId = waResult?._waId || genId();
    }
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'image', $5, 1, NOW()) ON CONFLICT (id) DO NOTHING",
      [msgId, target_conversation_id, req.user.name, srcMsg.media_url, srcMsg.media_url]
    );
    await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2", ['📷 Imagem', target_conversation_id]);

    const message = { id: msgId, conversation_id: target_conversation_id, from_me: true, sender: req.user.name, content: srcMsg.media_url, media_type: 'image', media_url: srcMsg.media_url, ack: 1, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: '📷 Imagem', last_message_from_me: true }, message });
    console.log(`↪️ Imagem encaminhada por ${req.user.name} para ${conv.phone}`);
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Enviar arquivo (atendente → cliente via WhatsApp)
app.post('/api/messages/send-file', auth, upload.single('file'), async (req, res) => {
  try {
    const { conversation_id } = req.body;
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (!req.file) return res.status(400).json({ error: 'Arquivo não enviado' });
    if (conv.channel === 'instagram') return res.status(400).json({ error: 'Envio de arquivo ainda não é suportado no Instagram — use imagem ou texto.' });

    const jid = conv.phone.includes('@') ? conv.phone : conv.phone + '@s.whatsapp.net';
    const fileName = req.file.originalname || 'arquivo';
    const mime = req.file.mimetype || 'application/octet-stream';

    // Salva no banco
    const mediaId = 'file_' + genId();
    await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3)", [mediaId, mime, req.file.buffer.toString('base64')]);

    // Envia via WhatsApp (Evolution API)
    const waResultDoc = await wa.sendDocument(conv.phone, req.file.buffer, fileName, mime);

    const msgId = waResultDoc?._waId || genId();
    const displayText = `📎 ${fileName}`;
    const fileUrl = `/media/${mediaId}`;
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'document', $5, 1, NOW())",
      [msgId, conversation_id, req.user.name, displayText, fileUrl]
    );
    await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2", [displayText, conversation_id]);

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content: displayText, media_type: 'document', media_url: fileUrl, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: displayText, last_message_from_me: true }, message });
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Enviar vídeo (atendente → cliente via WhatsApp)
app.post('/api/messages/send-video', auth, uploadVideo.single('video'), async (req, res) => {
  try {
    const { conversation_id, caption } = req.body;
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (!req.file) return res.status(400).json({ error: 'Vídeo não enviado' });

    console.log(`🎥 Enviando vídeo: ${Math.round(req.file.buffer.length/1024/1024)}MB | ${req.file.mimetype}`);

    let msgId, mediaId;
    const mime = req.file.mimetype || 'video/mp4';
    if (conv.channel === 'instagram') {
      if (req.file.buffer.length > 25 * 1024 * 1024) return res.status(400).json({ error: 'Instagram aceita vídeos de até 25MB' });
      mediaId = 'vid_' + genId();
      await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [mediaId, mime, req.file.buffer.toString('base64')]);
      const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
      if (!base) return res.status(400).json({ error: 'URL pública não configurada para mídia no Instagram' });
      try {
        const igResult = await igApi.sendMediaMessage(conv.phone, 'video', `${base}/media/${mediaId}`);
        msgId = igResult?.message_id || genId();
        if (caption) await igApi.sendDirectMessage(conv.phone, caption).catch(() => {});
      } catch (e) {
        return res.status(400).json({ error: `Instagram recusou o vídeo: ${e.message}` });
      }
    } else {
      // Envia via WhatsApp
      const waResult = await wa.sendVideo(conv.phone, req.file.buffer, caption || '');
      // Salva no banco o vídeo JÁ convertido pelo ffmpeg (3-8MB) em vez do original
      // (até 64MB): INSERT de base64 gigante demorava segundos e inchava o Postgres
      msgId = waResult?._waId || genId();
      mediaId = 'vid_' + msgId;
      const saveBuffer = waResult?._mp4Buffer || req.file.buffer;
      await queryRun(
        "INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
        [mediaId, waResult?._mp4Buffer ? 'video/mp4' : mime, saveBuffer.toString('base64')]
      );
    }

    const mediaUrl = `/media/${mediaId}`;
    const displayText = caption ? `🎥 ${caption}` : '🎥 Vídeo';
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'video', $5, 1, NOW())",
      [msgId, conversation_id, req.user.name, mediaUrl + (caption ? `|${caption}` : ''), mediaUrl]
    );
    await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2", [displayText, conversation_id]);

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content: mediaUrl + (caption ? `|${caption}` : ''), media_type: 'video', media_url: mediaUrl, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: displayText, last_message_from_me: true }, message });
    res.json(message);
  } catch (e) {
    console.error('❌ Erro ao enviar vídeo:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Enviar áudio PTT (via Evolution API — converte automaticamente)
app.post('/api/messages/send-audio', auth, upload.single('audio'), async (req, res) => {
  try {
    const { conversation_id } = req.body;
    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (!req.file) return res.status(400).json({ error: 'Áudio não enviado' });
    if (conv.channel === 'instagram') return res.status(400).json({ error: 'Áudio ainda não é suportado no Instagram — envie texto ou imagem.' });

    // Salva no banco
    const mediaId = 'aud_' + genId();
    const audioMime = req.file.mimetype || 'audio/ogg';
    await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3)", [mediaId, audioMime, req.file.buffer.toString('base64')]);

    // Envia via Evolution (sendWhatsAppAudio converte pra OGG Opus automaticamente)
    const waResultAud = await wa.sendAudio(conv.phone, req.file.buffer);

    const msgId = waResultAud?._waId || genId();
    const audioUrl = `/media/${mediaId}`;
    await queryRun(
      "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'audio', $5, 1, NOW())",
      [msgId, conversation_id, req.user.name, audioUrl, audioUrl]
    );
    await queryRun("UPDATE conversations SET last_message = '🎵 Áudio', last_message_at = NOW(), last_message_from_me = true WHERE id = $1", [conversation_id]);

    const message = { id: msgId, conversation_id, from_me: true, sender: req.user.name, content: audioUrl, media_type: 'audio', media_url: audioUrl, timestamp: new Date().toISOString() };
    broadcast('new_message', { conversation: { ...conv, last_message: '🎵 Áudio', last_message_from_me: true }, message });
    res.json(message);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Foto de perfil (WhatsApp; fallback Instagram quando :phone é um IGSID)
app.get('/api/profile-pic/:phone', auth, async (req, res) => {
  try {
    const url = await wa.getProfilePic(req.params.phone);
    if (url) return res.json({ url });
  } catch {}
  try {
    const p = await igApi.getUserProfile(req.params.phone);
    return res.json({ url: p.profile_pic || null });
  } catch {}
  res.json({ url: null });
});

// Apagar mensagem enviada (para todos)
app.delete('/api/messages/:id', auth, async (req, res) => {
  try {
    const msg = await queryOne("SELECT * FROM messages WHERE id = $1", [req.params.id]);
    if (!msg) return res.status(404).json({ error: 'Mensagem não encontrada' });
    // Admin pode apagar qualquer mensagem, demais só as enviadas
    if (!msg.from_me && req.user.role !== 'admin') return res.status(403).json({ error: 'Só pode apagar mensagens enviadas' });

    const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [msg.conversation_id]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });

    // Apaga no WhatsApp — só a Evolution suporta (API oficial do Meta não permite apagar pra todos)
    if (typeof wa.api === 'function') {
      try {
        await wa.api('DELETE', 'chat/deleteMessageForEveryone', {
          id: req.params.id,
          fromMe: true,
          remoteJid: conv.phone.includes('@') ? conv.phone : conv.phone + '@s.whatsapp.net',
        });
      } catch (e) { console.log('Erro ao apagar no WhatsApp:', e.message); }
    }

    // Marca como apagada no banco
    await queryRun("UPDATE messages SET content = '🚫 Mensagem apagada', media_type = NULL, media_url = NULL WHERE id = $1", [req.params.id]);

    broadcast('message_deleted', { id: req.params.id, conversation_id: msg.conversation_id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Buscar dados do cliente no ERP pelo telefone
app.get('/api/erp/customer-details/:phone', auth, async (req, res) => {
  try {
    const customer = await erp.findCustomerByPhone(req.params.phone);
    if (!customer) return res.json({ not_found: true });

    // Busca últimas compras do cliente (últimos 8 dígitos: estáveis com ou sem o nono dígito)
    const last8 = String(req.params.phone).replace(/\D/g, '').slice(-8);
    const sales = await erp.erpQuery(
      "SELECT id, total, payment, status, date, items FROM sales WHERE customer_id = $1 OR customer_whatsapp LIKE $2 ORDER BY created_at DESC LIMIT 10",
      [customer.id, `%${last8}`]
    );
    const loyalty = await erp.loyaltySummary(customer).catch(() => null);

    res.json({ ...customer, loyalty, recent_sales: sales });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  WHATSAPP STATUS            ═══
// ═══════════════════════════════════
app.get('/api/whatsapp/status', auth, async (req, res) => {
  // Se acha que está offline, consulta o provedor pra confirmar
  if (!wa.connected) {
    try {
      if (await wa.checkHealth()) {
        wa.connected = true;
        console.log('✅ WhatsApp reconectado (verificação de status)');
      }
    } catch {}
  }
  res.json({ ...wa.getStatus(), qr: currentQR, pairingCode: currentPairingCode, number: process.env.WHATSAPP_NUMBER || '' });
});

app.post('/api/whatsapp/reconnect', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    await wa.connect();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/whatsapp/pair', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'Informe o número do WhatsApp' });

    // Evolution API — solicita conexão
    await wa.startPairing(phone);
    // Retorna QR code ou pairing code
    if (wa.pairingCode) {
      res.json({ success: true, pairingCode: wa.pairingCode });
    } else if (wa.qrCode) {
      currentQR = wa.qrCode;
      res.json({ success: true, qr: wa.qrCode, message: 'Escaneie o QR Code no WhatsApp' });
    } else {
      res.json({ success: true, message: 'Aguardando... verifique o status.' });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  TAGS DE CONVERSAS          ═══
// ═══════════════════════════════════
app.post('/api/conversations/:id/tags', auth, async (req, res) => {
  try {
    const { tag, color } = req.body;
    const id = genId();
    await queryRun("INSERT INTO conversation_tags (id, conversation_id, tag, color) VALUES ($1,$2,$3,$4)", [id, req.params.id, tag, color || '#00a884']);
    // Atualiza campo tags na conversa
    const tags = await queryAll("SELECT tag, color FROM conversation_tags WHERE conversation_id = $1", [req.params.id]);
    await queryRun("UPDATE conversations SET tags = $1 WHERE id = $2", [tags.map(t => t.tag).join(','), req.params.id]);
    res.json({ id, tag, color });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/conversations/:id/tags/:tagId', auth, async (req, res) => {
  try {
    await queryRun("DELETE FROM conversation_tags WHERE id = $1", [req.params.tagId]);
    const tags = await queryAll("SELECT tag FROM conversation_tags WHERE conversation_id = $1", [req.params.id]);
    await queryRun("UPDATE conversations SET tags = $1 WHERE id = $2", [tags.map(t => t.tag).join(','), req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/conversations/:id/tags', auth, async (req, res) => {
  try { res.json(await queryAll("SELECT * FROM conversation_tags WHERE conversation_id = $1", [req.params.id])); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  HISTÓRICO POR CLIENTE      ═══
// ═══════════════════════════════════
app.get('/api/conversations/history/:phone', auth, async (req, res) => {
  try {
    const convs = await queryAll(
      "SELECT * FROM conversations WHERE phone = $1 ORDER BY started_at DESC LIMIT 50",
      [req.params.phone]
    );
    res.json(convs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  BUSCA DE MENSAGENS         ═══
// ═══════════════════════════════════
app.get('/api/messages/search', auth, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 3) return res.json([]); // Mínimo 3 chars (reduz queries pesadas)
    const msgs = await queryAll(
      `SELECT m.*, c.customer_push_name, c.phone FROM messages m
       JOIN conversations c ON m.conversation_id = c.id
       WHERE m.content ILIKE $1
       ORDER BY m.timestamp DESC LIMIT 30`,
      [`%${q}%`]
    );
    res.json(msgs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  FILA INTELIGENTE           ═══
// ═══════════════════════════════════
app.post('/api/conversations/:id/auto-assign', auth, async (req, res) => {
  try {
    // Fila inteligente desativada por enquanto (estrutura pronta)
    return res.json({ disabled: true, message: 'Fila inteligente desativada. Ative nas configurações.' });
    // Pega o atendente com menos conversas ativas
    const agents = await queryAll(
      "SELECT agent_id, agent_name, COUNT(*) as active_count FROM conversations WHERE status = 'atendendo' AND agent_id IS NOT NULL GROUP BY agent_id, agent_name ORDER BY active_count ASC"
    );
    const allUsers = await erp.listUsers();
    const atendentes = allUsers.filter(u => u.role !== 'admin' && u.active);

    let assigned = null;
    if (agents.length > 0) {
      // Atendente com menos carga
      assigned = agents[0];
    } else if (atendentes.length > 0) {
      // Nenhum tem conversa, pega o primeiro
      assigned = { agent_id: atendentes[0].id, agent_name: atendentes[0].name };
    }

    if (assigned) {
      await queryRun(
        "UPDATE conversations SET status = 'atendendo', agent_id = $1, agent_name = $2, accepted_at = NOW() WHERE id = $3",
        [assigned.agent_id, assigned.agent_name, req.params.id]
      );
      const conv = await queryOne("SELECT * FROM conversations WHERE id = $1", [req.params.id]);
      broadcast('conversation_updated', conv);
      res.json(conv);
    } else {
      res.json({ error: 'Nenhum atendente disponível' });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  MÉTRICAS DA IA             ═══
// ═══════════════════════════════════
app.get('/api/ai-metrics', auth, async (req, res) => {
  try {
    const total = await queryOne("SELECT COUNT(*) as c FROM ai_metrics");
    const resolved = await queryOne("SELECT COUNT(*) as c FROM ai_metrics WHERE resolved_by_ai = true");
    const transferred = await queryOne("SELECT COUNT(*) as c FROM ai_metrics WHERE transferred = true");
    const avgTime = await queryOne("SELECT AVG(response_time_ms) as avg FROM ai_metrics WHERE response_time_ms > 0");
    const daily = await queryAll(
      "SELECT created_at::date as day, COUNT(*) as total, SUM(CASE WHEN resolved_by_ai THEN 1 ELSE 0 END) as resolved, SUM(CASE WHEN transferred THEN 1 ELSE 0 END) as transferred FROM ai_metrics GROUP BY day ORDER BY day DESC LIMIT 30"
    );
    res.json({
      total: parseInt(total.c),
      resolved: parseInt(resolved.c),
      transferred: parseInt(transferred.c),
      avg_response_ms: Math.round(parseFloat(avgTime.avg) || 0),
      resolution_rate: parseInt(total.c) > 0 ? Math.round(parseInt(resolved.c) / parseInt(total.c) * 100) : 0,
      daily,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  RESPOSTAS RÁPIDAS          ═══
// ═══════════════════════════════════
app.get('/api/quick-replies', auth, async (req, res) => {
  try {
    const replies = await queryAll("SELECT id, label, text, category, sort_order, active, image_mime, CASE WHEN image_data IS NOT NULL THEN true ELSE false END as has_image FROM quick_replies WHERE active = true ORDER BY sort_order ASC");
    res.json(replies);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Imagem da resposta rápida
app.get('/api/quick-replies/:id/image', auth, async (req, res) => {
  try {
    const qr = await queryOne("SELECT image_data, image_mime FROM quick_replies WHERE id = $1", [req.params.id]);
    if (!qr?.image_data) return res.status(404).send('Sem imagem');
    const buffer = Buffer.from(qr.image_data, 'base64');
    res.set('Content-Type', qr.image_mime || 'image/jpeg');
    res.set('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) { res.status(500).send('Erro'); }
});
app.post('/api/quick-replies', auth, upload.single('image'), async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { label, text, category } = req.body;
    const id = genId();
    const imageData = req.file ? req.file.buffer.toString('base64') : null;
    const imageMime = req.file ? req.file.mimetype : null;
    await queryRun("INSERT INTO quick_replies (id, label, text, category, image_data, image_mime) VALUES ($1,$2,$3,$4,$5,$6)", [id, label, text, category || 'geral', imageData, imageMime]);
    res.json({ id, label, text, category: category || 'geral', has_image: !!imageData, active: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/quick-replies/:id', auth, upload.single('image'), async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { label, text, category, remove_image } = req.body;
    if (req.file) {
      await queryRun("UPDATE quick_replies SET label=$1, text=$2, category=$3, image_data=$4, image_mime=$5 WHERE id=$6", [label, text, category, req.file.buffer.toString('base64'), req.file.mimetype, req.params.id]);
    } else if (remove_image === 'true') {
      await queryRun("UPDATE quick_replies SET label=$1, text=$2, category=$3, image_data=NULL, image_mime=NULL WHERE id=$4", [label, text, category, req.params.id]);
    } else {
      await queryRun("UPDATE quick_replies SET label=$1, text=$2, category=$3 WHERE id=$4", [label, text, category, req.params.id]);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/quick-replies/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    await queryRun("DELETE FROM quick_replies WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  CONFIGURAÇÕES              ═══
// ═══════════════════════════════════
app.get('/api/settings', auth, async (req, res) => {
  try {
    const rows = await queryAll("SELECT * FROM chat_settings");
    const settings = {};
    rows.forEach(r => { settings[r.key] = r.value; });
    res.json(settings);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/settings', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    for (const [key, value] of Object.entries(req.body)) {
      await queryRun("INSERT INTO chat_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2", [key, String(value)]);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  AGENTES DE IA              ═══
// ═══════════════════════════════════
app.get('/api/ai-agents', auth, async (req, res) => {
  try { res.json(await queryAll("SELECT * FROM ai_agents ORDER BY created_at")); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/ai-agents', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { name, personality, instructions, knowledge_base, auto_reply, max_wait_seconds } = req.body;
    const id = genId();
    await queryRun(
      "INSERT INTO ai_agents (id, name, personality, instructions, knowledge_base, auto_reply, max_wait_seconds) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, name, personality || '', instructions || '', knowledge_base || '', auto_reply || false, max_wait_seconds || 60]
    );
    res.json({ id, name, enabled: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/ai-agents/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { name, enabled, personality, instructions, knowledge_base, auto_reply, max_wait_seconds } = req.body;
    await queryRun(
      "UPDATE ai_agents SET name=$1, enabled=$2, personality=$3, instructions=$4, knowledge_base=$5, auto_reply=$6, max_wait_seconds=$7 WHERE id=$8",
      [name, enabled, personality, instructions, knowledge_base, auto_reply, max_wait_seconds || 60, req.params.id]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/ai-agents/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    await queryRun("DELETE FROM ai_agents WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  PROMOÇÃO (Semana de Oportunidade) ═══
// ═══════════════════════════════════
app.get('/api/promo-items', auth, async (req, res) => {
  try { res.json(await queryAll("SELECT * FROM promo_items ORDER BY category, display_name")); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/promo-items', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { ref, category, display_name, promo_price, promo_price_card, obs } = req.body;
    // ref é opcional: cadastro manual (sem ERP) usa só nome + preços
    if (!category || !display_name) return res.status(400).json({ error: 'category e display_name são obrigatórios' });
    const id = genId();
    const price = promo_price ? parseFloat(promo_price) : null;
    const priceCard = promo_price_card ? parseFloat(promo_price_card) : null;
    await queryRun("INSERT INTO promo_items (id, ref, category, display_name, promo_price, promo_price_card, obs) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, ref || '', category, display_name, price, priceCard, obs || null]);
    res.json({ id, ref: ref || '', category, display_name, promo_price: price, promo_price_card: priceCard, obs: obs || null, active: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Peças espelhadas do checkout (id ck_*): o cadastro é no admin da lojinha;
// editar aqui seria desfeito pelo sync em 2 minutos — melhor barrar com aviso
function blockMirrored(id, res) {
  if (checkoutSync.isMirroredId(id)) {
    res.status(400).json({ error: 'Peça do Checkout — edite no admin da lojinha (o sync atualiza aqui sozinho)' });
    return true;
  }
  return false;
}

app.put('/api/promo-items/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    const { category, display_name, active, promo_price, promo_price_card, obs } = req.body;
    const sets = [];
    const params = [];
    const add = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (category !== undefined) add('category', category);
    if (display_name !== undefined) add('display_name', display_name);
    if (active !== undefined) add('active', active);
    if (promo_price !== undefined) add('promo_price', promo_price ? parseFloat(promo_price) : null);
    if (promo_price_card !== undefined) add('promo_price_card', promo_price_card ? parseFloat(promo_price_card) : null);
    if (obs !== undefined) add('obs', obs || null);
    if (sets.length === 0) return res.json({ success: true });
    params.push(req.params.id);
    await queryRun(`UPDATE promo_items SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/promo-items/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    await queryRun("DELETE FROM promo_items WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fotos da promoção (múltiplas por produto/cor)
app.get('/api/promo-items/:id/photos', auth, async (req, res) => {
  try {
    const photos = await queryAll("SELECT id, promo_item_id, color, mime_type, stock_limit, stock_sold, created_at FROM promo_photos WHERE promo_item_id = $1 ORDER BY color", [req.params.id]);
    res.json(photos);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/promo-items/:id/photos', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    const { color, image } = req.body; // image = base64 string
    if (!image) return res.status(400).json({ error: 'image (base64) é obrigatório' });
    const id = genId();
    const mime = image.startsWith('/9j/') ? 'image/jpeg' : image.startsWith('iVBOR') ? 'image/png' : 'image/jpeg';
    await queryRun("INSERT INTO promo_photos (id, promo_item_id, color, mime_type, data) VALUES ($1,$2,$3,$4,$5)",
      [id, req.params.id, color || '', mime, image]);
    res.json({ id, promo_item_id: req.params.id, color: color || '', mime_type: mime, stock_limit: 0, stock_sold: 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/promo-photos/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    const { stock_limit } = req.body;
    if (stock_limit !== undefined) {
      await queryRun("UPDATE promo_photos SET stock_limit = $1 WHERE id = $2", [parseInt(stock_limit) || 0, req.params.id]);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/promo-photos/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    await queryRun("DELETE FROM promo_photos WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Estoque promo por cor+tamanho
app.get('/api/promo-items/:id/stock', auth, async (req, res) => {
  try {
    const rows = await queryAll("SELECT * FROM promo_stock WHERE promo_item_id = $1 ORDER BY color, size", [req.params.id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/promo-items/:id/stock', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    const { color, size, stock_limit } = req.body;
    if (!color && !size) return res.status(400).json({ error: 'cor ou tamanho obrigatório' });
    const id = genId();
    await queryRun(
      "INSERT INTO promo_stock (id, promo_item_id, color, size, stock_limit) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (promo_item_id, color, size) DO UPDATE SET stock_limit = $5",
      [id, req.params.id, color || '', size || '', parseInt(stock_limit) || 0]
    );
    const row = await queryOne("SELECT * FROM promo_stock WHERE promo_item_id = $1 AND color = $2 AND size = $3", [req.params.id, color || '', size || '']);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/promo-stock/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    const { stock_limit } = req.body;
    await queryRun("UPDATE promo_stock SET stock_limit = $1 WHERE id = $2", [parseInt(stock_limit) || 0, req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/promo-stock/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    if (blockMirrored(req.params.id, res)) return;
    await queryRun("DELETE FROM promo_stock WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Serve foto da promo (público, pra IA enviar)
app.get('/api/promo-photos/:id/image', async (req, res) => {
  try {
    const photo = await queryOne("SELECT mime_type, data FROM promo_photos WHERE id = $1", [req.params.id]);
    if (!photo) return res.status(404).json({ error: 'Foto não encontrada' });
    const buffer = Buffer.from(photo.data, 'base64');
    res.set('Content-Type', photo.mime_type);
    res.set('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  DASHBOARD / RELATÓRIOS     ═══
// ═══════════════════════════════════
// Cache simples do dashboard (evita 5+ queries pesadas a cada request)
let dashboardCache = { data: null, expires: 0 };

app.get('/api/dashboard', auth, async (req, res) => {
  try {
    // Cache de 10 segundos — evita múltiplos atendentes disparando a mesma query
    if (dashboardCache.data && Date.now() < dashboardCache.expires) {
      return res.json(dashboardCache.data);
    }

    const todayStr = today();
    const [totalConvs, todayConvs, waitingConvs, activeConvs, totalMsgsToday] = await Promise.all([
      queryOne("SELECT COUNT(*) as c FROM conversations"),
      queryOne("SELECT COUNT(*) as c FROM conversations WHERE started_at::date = $1", [todayStr]),
      queryOne("SELECT COUNT(*) as c FROM conversations WHERE status = 'aguardando'"),
      queryOne("SELECT COUNT(*) as c FROM conversations WHERE status = 'atendendo'"),
      queryOne("SELECT COUNT(*) as c FROM messages WHERE timestamp >= $1::date", [todayStr]),
    ]);
    // Vendas do dia no ERP
    let todaySales = { count: 0, total: 0 };
    try {
      const sales = await erp.erpQuery("SELECT COUNT(*) as c, COALESCE(SUM(total),0) as t FROM sales WHERE date = $1 AND store_id = 'loja4' AND status = 'Concluída'", [todayStr]);
      if (sales[0]) todaySales = { count: parseInt(sales[0].c), total: parseFloat(sales[0].t) };
    } catch {}
    // Top atendentes
    const topAgents = await queryAll(
      "SELECT agent_name, COUNT(*) as total FROM conversations WHERE status = 'finalizado' AND finished_at::date = $1 AND agent_name IS NOT NULL GROUP BY agent_name ORDER BY total DESC LIMIT 5",
      [todayStr]
    );
    const result = {
      total_conversations: parseInt(totalConvs.c),
      today_conversations: parseInt(todayConvs.c),
      waiting: parseInt(waitingConvs.c),
      active: parseInt(activeConvs.c),
      today_messages: parseInt(totalMsgsToday.c),
      today_sales: todaySales,
      top_agents: topAgents,
    };
    dashboardCache = { data: result, expires: Date.now() + 10000 };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports', auth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const fromDate = from || new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0];
    const toDate = to || today();
    const [convsByDay, salesByDay, agentStats] = await Promise.all([
      queryAll("SELECT started_at::date as day, COUNT(*) as total FROM conversations WHERE started_at::date BETWEEN $1 AND $2 GROUP BY day ORDER BY day", [fromDate, toDate]),
      erp.erpQuery("SELECT date as day, COUNT(*) as count, SUM(total) as total FROM sales WHERE date BETWEEN $1 AND $2 AND store_id = 'loja4' AND status = 'Concluída' GROUP BY date ORDER BY date", [fromDate, toDate]).catch(() => []),
      queryAll("SELECT agent_name, COUNT(*) as total, AVG(EXTRACT(EPOCH FROM (finished_at - accepted_at))) as avg_time FROM conversations WHERE status = 'finalizado' AND finished_at::date BETWEEN $1 AND $2 AND agent_name IS NOT NULL GROUP BY agent_name ORDER BY total DESC", [fromDate, toDate]),
    ]);
    res.json({ conversations_by_day: convsByDay, sales_by_day: salesByDay, agent_stats: agentStats, from: fromDate, to: toDate });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Contatos do Chat (clientes que mandaram mensagem)
app.get('/api/contacts', auth, async (req, res) => {
  try {
    // Removida subquery correlacionada (N+1) — agora usa só agregação simples
    const contacts = await queryAll(`
      SELECT phone, MAX(customer_push_name) as customer_push_name,
             COUNT(DISTINCT id) as total_conversations,
             MIN(started_at) as first_contact,
             MAX(last_message_at) as last_contact
      FROM conversations
      GROUP BY phone
      ORDER BY MAX(last_message_at) DESC
      LIMIT 500
    `);
    res.json(contacts);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lista de contatos do ERP
app.get('/api/erp/customers', auth, async (req, res) => {
  try {
    const { q } = req.query;
    let customers;
    if (q && q.length >= 2) {
      const like = `%${q}%`;
      customers = await erp.erpQuery("SELECT * FROM customers WHERE name ILIKE $1 OR whatsapp ILIKE $1 OR cpf ILIKE $1 OR email ILIKE $1 ORDER BY name LIMIT 50", [like]);
    } else {
      customers = await erp.erpQuery("SELECT * FROM customers ORDER BY name LIMIT 100");
    }
    res.json(customers);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════
// ═══  ERP — VENDAS               ═══
// ═══════════════════════════════════

// Buscar produtos por SKU ou descrição
app.get('/api/erp/products', auth, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 2) return res.json([]);
    // Sem foto: base64 de MBs por produto deixava a busca lenta demais no celular
    const products = await erp.searchProducts(q);
    res.json(products);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Estoque de um produto por loja
app.get('/api/erp/products/:id/stock', auth, async (req, res) => {
  try {
    const stock = await erp.getProductStock(req.params.id);
    res.json(stock);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lojas do ERP
app.get('/api/erp/stores', auth, async (req, res) => {
  try {
    const stores = await erp.getStores();
    res.json(stores);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Buscar cliente por telefone (com resumo Cliente Black p/ o painel Vender)
app.get('/api/erp/customer/:phone', auth, async (req, res) => {
  try {
    const customer = await erp.findCustomerByPhone(req.params.phone);
    if (!customer) return res.json({ not_found: true });
    const loyalty = await erp.loyaltySummary(customer).catch(() => null);
    res.json({ ...customer, loyalty });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Botão 🖤 do painel: aciona o bot de cadastro do Cliente Black na conversa
app.post('/api/cb/start/:convId', auth, async (req, res) => {
  try {
    const conv = await queryOne('SELECT * FROM conversations WHERE id = $1', [req.params.convId]);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (conv.channel === 'instagram') return res.status(400).json({ error: 'O cadastro Cliente Black é pelo WhatsApp' });
    const r = await clienteBlack.startSignup(conv, conv.phone, conv.customer_push_name || conv.customer_name);
    if (r?.error) return res.status(400).json(r);
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Promoção Leve 4 Pague 3 — mesma config do ERP (⚙️ Configurações, setting promo_leve4)
app.get('/api/erp/promo-leve4', auth, async (req, res) => {
  try {
    const row = await erp.erpQueryOne("SELECT value FROM settings WHERE key = 'promo_leve4'");
    res.json(row?.value ? JSON.parse(row.value) : { active: false });
  } catch (e) { res.json({ active: false }); }
});

// ─── LIMITE DE DESCONTO + LIBERAÇÃO REMOTA (mesma config/tabela do ERP) ───
// Desconto manual acima do limite bloqueia o Vender; a atendente pede a liberação
// e o pedido cai no sino 🔓 do ERP, onde o admin aprova de qualquer computador.
app.get('/api/erp/discount-limit', auth, async (req, res) => {
  try {
    const row = await erp.erpQueryOne("SELECT value FROM settings WHERE key = 'discount_limit'");
    let percent = 0;
    if (row?.value) { try { percent = Number(JSON.parse(row.value)?.percent) || 0; } catch { percent = Number(row.value) || 0; } }
    res.json({ percent });
  } catch (e) { res.json({ percent: 0 }); }
});

app.post('/api/erp/discount-auth', auth, async (req, res) => {
  try {
    const { subtotal, discount_value, discount_pct, customer_name } = req.body;
    if (!(Number(discount_value) > 0)) return res.status(400).json({ error: 'Desconto inválido' });
    // Um pedido ativo por atendente — pedir de novo cancela o anterior
    await erp.erpQuery("UPDATE discount_auth_requests SET status = 'canceled' WHERE status = 'pending' AND requested_by_id = $1", [req.user.id]);
    const id = require('crypto').randomUUID();
    await erp.erpQuery(
      `INSERT INTO discount_auth_requests (id, store_id, requested_by_id, requested_by_name, subtotal, discount_value, discount_pct, customer_name, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',NOW())`,
      [id, 'loja4', req.user.id, `${req.user.name || 'Atendente'} (chat)`, Number(subtotal) || 0, Number(discount_value), Number(discount_pct) || 0, customer_name || '']
    );
    res.json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/erp/discount-auth/:id', auth, async (req, res) => {
  try {
    const r = await erp.erpQueryOne('SELECT * FROM discount_auth_requests WHERE id = $1', [req.params.id]);
    if (!r) return res.status(404).json({ error: 'Pedido não encontrado' });
    if (r.status === 'pending' && new Date(r.created_at).getTime() < Date.now() - 15 * 60 * 1000) r.status = 'expired';
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/erp/discount-auth/:id/cancel', auth, async (req, res) => {
  try {
    await erp.erpQuery("UPDATE discount_auth_requests SET status = 'canceled' WHERE id = $1 AND status = 'pending' AND requested_by_id = $2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Peça está no site? O painel usa pra abrir o popup "qual variação saiu?"
app.get('/api/erp/site-link/:sku', auth, async (req, res) => {
  try {
    const link = await erp.getSiteLink(req.params.sku);
    res.json(link ? { linked: true, ...link } : { linked: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Valida cupom de campanha Cliente Black enquanto a atendente digita
app.post('/api/erp/coupon-check', auth, async (req, res) => {
  try { res.json(await erp.checkCampaignCoupon(req.body || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Finalizar venda e enviar cupom via WhatsApp
app.post('/api/erp/sales', auth, async (req, res) => {
  try {
    const { store_id, customer_id, customer_phone, customer_name, items, payment_method, discount, discount_type, discount_label, discount_auth_by, coupon_code } = req.body;
    if (!items?.length) return res.status(400).json({ error: 'Carrinho vazio' });

    // Usa o nome que veio do frontend (pushName do WhatsApp) ou busca no ERP
    let customerDisplayName = customer_name || 'Cliente WhatsApp';
    if (!customer_name && customer_phone) {
      const cust = await erp.findCustomerByPhone(customer_phone);
      if (cust) customerDisplayName = cust.name;
    }

    // Cria venda no ERP
    const sale = await erp.createSale({
      store_id: store_id || 'loja4',
      customer_id,
      customer_name: customerDisplayName,
      customer_phone,
      seller_name: req.user.name,
      seller_id: req.user.id,
      items,
      payment_method: payment_method || 'pix',
      discount: discount || 0,
      discount_type: discount_type || 'fixed',
      discount_label: discount_label || '',
      discount_auth_by: discount_auth_by || '',
      coupon_code: coupon_code || '',
    });

    // Baixa no estoque do site das peças DBK (pedido do dono 18/11) —
    // fire-and-forget: falha aqui nunca derruba a venda
    checkoutSync.reportErpSale(sale.id, items).catch(() => {});

    // Sorteio Número da Sorte (regras/numeração no ERP, settings.raffle) —
    // sai no cupom da Elgin (linha de item R$0, contrato do agente antigo) e no WhatsApp
    let luckyStr = null;
    try {
      const luckies = await erp.raffleNumber({ id: sale.id, store_id: store_id || 'loja4', customer: customerDisplayName, cupom: sale.cupom, total: sale.total, phone: customer_phone });
      if (luckies?.length) luckyStr = luckies.map(n => String(n).padStart(4, '0')).join(', ');
    } catch (e) { console.error('🎟️ Sorteio:', e.message); }

    // Registra no dblack-entregas conforme o tipo escolhido pelo vendedor.
    // Retirada: cria o pedido de retirada direto (gera o código, sem formulário
    // do cliente) — precisa aguardar a resposta para enviar o código no WhatsApp.
    // Entrega: fila de embalagem como antes (fire-and-forget: falha aqui não
    // pode derrubar a venda). Sem tipo (app antigo em cache): cai na embalagem.
    const entregasUrl = process.env.ENTREGAS_URL || 'https://dblack-entregas-production.up.railway.app';
    const tipoEntrega = req.body.tipo_entrega === 'retirada' ? 'retirada' : 'entrega';
    const lojaRetirada = req.body.loja_retirada || null;
    const itensEntregas = items.map(i => ({
      nome: i.name || i.product_name || i.description || 'Peça',
      quantidade: i.quantity || 1,
      tamanho: i.size || null,
      cor: i.color || null,
    }));

    let codigoRetirada = null;
    if (tipoEntrega === 'retirada' && lojaRetirada) {
      try {
        const r = await fetch(`${entregasUrl}/api/retirada/venda`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            numero_pedido: sale.cupom,
            cliente_nome: customerDisplayName,
            cliente_telefone: customer_phone || null,
            loja: lojaRetirada,
            itens: itensEntregas,
            valor_total: sale.total,
            vendedora: req.user.name,
          }),
        });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.codigo) codigoRetirada = j.codigo;
        else console.error(`[Retirada] dblack-entregas respondeu ${r.status} para venda ${sale.cupom}:`, j.erro || '');
      } catch (err) {
        console.error('[Retirada] Falha ao criar retirada da venda', sale.cupom, '-', err.message);
      }
    } else {
      fetch(`${entregasUrl}/api/embalagem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          numero_pedido: sale.cupom,
          cliente_nome: customerDisplayName,
          cliente_telefone: customer_phone || null,
          itens: itensEntregas,
          valor_total: sale.total,
          vendedora: req.user.name,
          origem: 'chat',
        }),
      }).then(r => {
        if (!r.ok) console.error(`[Embalagem] dblack-entregas respondeu ${r.status} para venda ${sale.cupom}`);
      }).catch(err => console.error('[Embalagem] Falha ao registrar venda', sale.cupom, '-', err.message));
    }

    // Cupom na Elgin i8 da loja, igual pedido do checkout (fire-and-forget)
    try {
      checkoutSync.sendPrintJob(`chat_${sale.id}`, {
        code: sale.cupom,
        paid_at: new Date().toISOString(),
        items: [
          ...items.map(i => ({
            qty: i.quantity || 1,
            name: i.name || i.product_name || i.description || 'Peça',
            color: i.color || '',
            size: i.size && i.size !== 'Único' ? i.size : '',
            price: parseFloat(i.price) || 0,
          })),
          // Número da sorte como item R$0 — o agente da Elgin imprime sem mudar o contrato
          ...(luckyStr ? [{ qty: 1, name: `*** NUMERO(S) DA SORTE: ${luckyStr} ***`, color: 'SORTEIO SABADO A NOITE', size: '', price: 0 }] : []),
        ],
        delivery_fee: 0,
        total: sale.total,
        payment_method: payment_method === 'pix' ? 'pix' : (payment_method || 'pix'),
        delivery_type: tipoEntrega,
        pickup_store: lojaRetirada || '',
        pickup_code: codigoRetirada || '',
        address: tipoEntrega === 'retirada' ? null : { street: 'Venda do chat — endereco na embalagem', city: '' },
        customer_name: customerDisplayName,
        customer_phone: customer_phone || '',
      }).catch(() => {});
    } catch (e) { console.error('🖨️ Falha ao montar cupom de impressão da venda:', e.message); }

    // Gera cupom como imagem e texto
    const receiptBuffer = generateReceiptImage(sale, req.user.name, customerDisplayName);
    const receiptText = generateReceiptText(sale, req.user.name, customerDisplayName);

    // Busca a conversa ativa deste telefone
    const conv = customer_phone ? await queryOne(
      "SELECT * FROM conversations WHERE phone = $1 AND status != 'finalizado' ORDER BY last_message_at DESC LIMIT 1",
      [customer_phone]
    ) : null;

    // Envia cupom via WhatsApp e registra no chat
    if (customer_phone && wa.connected) {
      try {
        const caption = `🧾 Cupom D'Black Store\n💰 Total: R$ ${sale.total.toFixed(2)}${luckyStr ? `\n🍀 SEU NÚMERO DA SORTE: *${luckyStr}* — sorteio sábado à noite!` : ''}\nObrigado pela compra! 🖤`;
        const cupomResult = await wa.sendImage(customer_phone, receiptBuffer, caption);
        // Cliente já recebeu o número na legenda (janela aberta) — worker não precisa mandar template
        if (luckyStr) erp.erpQuery('UPDATE raffle_entries SET notified_at = NOW() WHERE sale_id = $1', [sale.id]).catch(() => {});

        // Registra no chat (salva imagem no banco para exibição no painel)
        if (conv) {
          const msgId = cupomResult?._waId || genId();
          const mediaId = 'img_' + msgId;
          const base64 = receiptBuffer.toString('base64');
          await queryRun(
            "INSERT INTO media_files (id, mime_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
            [mediaId, 'image/png', base64]
          );
          const mediaUrl = `/media/${mediaId}`;
          const displayText = `🧾 Cupom enviado — R$ ${sale.total.toFixed(2)}`;
          await queryRun(
            "INSERT INTO messages (id, conversation_id, from_me, sender, content, media_type, media_url, ack, timestamp) VALUES ($1, $2, true, $3, $4, 'image', $5, 1, NOW())",
            [msgId, conv.id, req.user.name, mediaUrl, mediaUrl]
          );
          await queryRun(
            "UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
            [displayText, conv.id]
          );
          broadcast('new_message', {
            conversation: { ...conv, last_message: displayText, last_message_from_me: true },
            message: { id: msgId, conversation_id: conv.id, from_me: true, sender: req.user.name, content: mediaUrl, media_type: 'image', media_url: mediaUrl, timestamp: new Date().toISOString() },
          });
        }
      } catch (waErr) {
        console.error('Erro ao enviar cupom via WhatsApp:', waErr.message);
      }

      // Retirada: envia o código pela própria conversa (a API oficial funciona;
      // o WhatsApp do dblack-entregas está morto). Cliente não preenche nada.
      if (codigoRetirada) {
        try {
          const primeiroNome = (customerDisplayName || 'Cliente').split(' ')[0];
          const msgRetirada = `🏪 ${primeiroNome}, sua retirada está confirmada!\n\n📍 Loja: *${lojaRetirada}*\n🔑 Código de retirada: *${codigoRetirada}*\n\nApresente esse código no caixa quando for buscar. Avisaremos assim que estiver pronto! 🖤`;
          await wa.sendMessage(customer_phone, msgRetirada);
          if (conv) {
            const rMsgId = genId();
            await queryRun(
              "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1, $2, true, $3, $4, 1, NOW())",
              [rMsgId, conv.id, req.user.name, msgRetirada]
            );
            const displayRet = `🏪 Código de retirada ${codigoRetirada} — loja ${lojaRetirada}`;
            await queryRun(
              "UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
              [displayRet, conv.id]
            );
            broadcast('new_message', {
              conversation: { ...conv, last_message: displayRet, last_message_from_me: true },
              message: { id: rMsgId, conversation_id: conv.id, from_me: true, sender: req.user.name, content: msgRetirada, timestamp: new Date().toISOString() },
            });
          }
        } catch (retErr) {
          console.error('Erro ao enviar código de retirada via WhatsApp:', retErr.message);
        }
      }
    }

    res.json({ success: true, sale, tipo_entrega: tipoEntrega, loja_retirada: lojaRetirada, codigo_retirada: codigoRetirada });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Notificações do dblack-entregas (pacote chegou na loja, saiu pra entrega,
// retirada confirmada etc.) saem daqui pela API oficial da Meta — o WhatsApp
// próprio do entregas (Evolution) está morto. Autenticado por segredo
// compartilhado (NOTIFY_SECRET nos dois serviços Railway). Fora da janela de
// 24h a Meta recusa a mensagem; o painel marca "Não entregue" via webhook.
app.post('/api/notify/send', async (req, res) => {
  try {
    const { telefone, mensagem, secret } = req.body || {};
    if (!process.env.NOTIFY_SECRET || secret !== process.env.NOTIFY_SECRET) {
      return res.status(401).json({ ok: false, erro: 'Não autorizado' });
    }
    if (!telefone || !mensagem) {
      return res.status(400).json({ ok: false, erro: 'telefone e mensagem são obrigatórios' });
    }
    const digits = String(telefone).replace(/\D/g, '');
    const phone = digits.startsWith('55') ? digits : '55' + digits;

    const result = await wa.sendMessage(phone, mensagem, { isBot: true });

    // Registra na conversa ativa, se houver, para as atendentes verem
    const conv = await queryOne(
      "SELECT * FROM conversations WHERE phone = $1 AND status != 'finalizado' ORDER BY last_message_at DESC LIMIT 1",
      [phone]
    );
    if (conv) {
      const msgId = result?._waId || genId();
      await queryRun(
        "INSERT INTO messages (id, conversation_id, from_me, sender, content, ack, timestamp) VALUES ($1,$2,true,$3,$4,1,NOW())",
        [msgId, conv.id, 'Entregas (auto)', mensagem]
      );
      const display = '📦 ' + mensagem.split('\n')[0].slice(0, 70);
      await queryRun("UPDATE conversations SET last_message = $1, last_message_at = NOW(), last_message_from_me = true WHERE id = $2",
        [display, conv.id]);
      broadcast('new_message', {
        conversation: { ...conv, last_message: display, last_message_from_me: true },
        message: { id: msgId, conversation_id: conv.id, from_me: true, sender: 'Entregas (auto)', content: mensagem, timestamp: new Date().toISOString() },
      });
    }

    console.log(`[Notify] Notificação do entregas enviada para ${phone}`);
    res.json({ ok: true });
  } catch (e) {
    console.error('[Notify] Erro ao enviar notificação do entregas:', e.message);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Receipt functions moved to receipt.js (shared with ai-agent.js)

// ═══════════════════════════════════
// ═══  START                      ═══
// ═══════════════════════════════════
// ═══════════════════════════════════
// ═══  LISTA VIP (Agosto Imbatível)═══
// ═══════════════════════════════════
// Leitura/cadastro: admin ou gestor do ERP. Broadcast: só admin.
const vipCanManage = (u) => u.role === 'admin' || u.erpRole === 'gestor';

app.get('/api/vip', auth, async (req, res) => {
  try {
    if (!vipCanManage(req.user)) return res.status(403).json({ error: 'Sem permissão' });
    const subs = await queryAll("SELECT * FROM vip_subscribers ORDER BY created_at DESC");
    res.json({
      total: subs.length,
      active: subs.filter(s => !s.opted_out).length,
      opted_out: subs.filter(s => s.opted_out).length,
      subscribers: subs,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cadastro manual (cliente da loja física, Instagram etc.)
app.post('/api/vip', auth, async (req, res) => {
  try {
    if (!vipCanManage(req.user)) return res.status(403).json({ error: 'Sem permissão' });
    const { phone, name, source } = req.body || {};
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10) return res.status(400).json({ error: 'Telefone inválido — use DDD + número' });
    const full = digits.length <= 11 ? '55' + digits : digits; // aceita sem o DDI 55
    const existing = await queryOne("SELECT opted_out FROM vip_subscribers WHERE phone = $1", [full]);
    if (existing) {
      return res.status(409).json({
        error: existing.opted_out
          ? 'Este número pediu para SAIR da lista — não recadastrar sem o cliente pedir'
          : 'Este número já está na lista',
      });
    }
    await queryRun(
      "INSERT INTO vip_subscribers (id, phone, name, source) VALUES ($1,$2,$3,$4)",
      [genId(), full, name || '', source || 'manual']);
    res.json({ success: true, phone: full });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// "Remover" = marcar opted_out (nunca deleta, pra não recadastrar sem querer)
app.delete('/api/vip/:phone', auth, async (req, res) => {
  try {
    if (!vipCanManage(req.user)) return res.status(403).json({ error: 'Sem permissão' });
    const digits = String(req.params.phone || '').replace(/\D/g, '');
    const r = await queryRun("UPDATE vip_subscribers SET opted_out = true WHERE phone = $1", [digits]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Número não está na lista' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Disparo em massa via template aprovado da Meta. dryRun=true (padrão) só conta.
app.post('/api/vip/broadcast', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const {
      templateName, languageCode = 'pt_BR', components = [],
      batchSize = 200, intervalMs = 1200, dryRun = true, testOnly = false,
    } = req.body || {};
    if (!templateName) return res.status(400).json({ error: 'templateName é obrigatório' });

    const targets = await vip.getTargets(templateName, batchSize, testOnly);
    if (dryRun) {
      return res.json({ dryRun: true, total: targets.length, sample: targets.slice(0, 5).map(t => t.phone) });
    }
    if (!targets.length) return res.json({ broadcastId: null, total: 0, message: 'Nenhum destinatário pendente' });

    const broadcastId = vip.startBroadcast(targets, { templateName, languageCode, components, intervalMs });
    res.json({ broadcastId, total: targets.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/vip/broadcast/:id', auth, async (req, res) => {
  try {
    if (!vipCanManage(req.user)) return res.status(403).json({ error: 'Sem permissão' });
    res.json(await vip.getBroadcastStatus(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reenvia apenas as falhas de um broadcast
app.post('/api/vip/broadcast/:id/retry', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const result = await vip.retryBroadcast(req.params.id, req.body || {});
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Broadcast de CUPOM de campanha Cliente Black (cupons gerados no ERP) ───
// dryRun por padrão: mostra alvos e a mensagem de exemplo. Só envia com send:true.
// Idempotente (sent_at no ERP) — rodar de novo só pega quem ainda não recebeu.
app.post('/api/cb/coupons/broadcast', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { campaign, send = false, limit = 0, message = '', template = '' } = req.body || {};
    if (!send) return res.json(await clienteBlack.couponBroadcast({ campaign, send: false, limit, message }));
    const dry = await clienteBlack.couponBroadcast({ campaign, send: false, limit, message });
    // dispara em background (1,2s por envio — centenas de alvos levam minutos)
    clienteBlack.couponBroadcast({ campaign, send: true, limit, message, template })
      .then((r) => console.log('🎟️ Broadcast cupom finalizado:', JSON.stringify(r)))
      .catch((e) => console.error('🎟️ Broadcast cupom falhou:', e.message));
    res.json({ started: true, targets: dry.targets, note: 'Acompanhe pelo relatório de cupons no ERP (sent_at) e pelos logs.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 2ª passada: template aprovado pra quem ficou fora da janela de 24h na 1ª passada
app.post('/api/cb/coupons/template-sweep', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Apenas admin' });
    const { campaign, template, send = false, limit = 0 } = req.body || {};
    if (!send) return res.json(await clienteBlack.couponTemplateSweep({ campaign, template, send: false, limit }));
    clienteBlack.couponTemplateSweep({ campaign, template, send: true, limit })
      .then((r) => console.log('🎟️ Template sweep finalizado:', JSON.stringify(r)))
      .catch((e) => console.error('🎟️ Template sweep falhou:', e.message));
    res.json({ started: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  LIVE COMMERCE (Instagram @d_blackloja)  ═══
// ═══════════════════════════════════════════

// Lista as lives (painel do moderador)
app.get('/api/live/sessions', liveAuth, async (req, res) => {
  try {
    res.json(await queryAll("SELECT * FROM live_sessions ORDER BY id DESC LIMIT 50"));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cria live
app.post('/api/live/sessions', liveAuth, async (req, res) => {
  try {
    const { title, starts_at } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title é obrigatório' });
    const row = await queryOne(
      "INSERT INTO live_sessions (title, starts_at) VALUES ($1, $2) RETURNING *",
      [title, starts_at || null]
    );
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ativa a live (só pode haver uma ativa — desativa qualquer outra)
app.post('/api/live/sessions/:id/activate', liveAuth, async (req, res) => {
  try {
    await queryRun("UPDATE live_sessions SET status = 'closed' WHERE status = 'active' AND id != $1", [req.params.id]);
    const row = await queryOne("UPDATE live_sessions SET status = 'active' WHERE id = $1 RETURNING *", [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Live não encontrada' });
    broadcast('live:update', { sessionId: row.id, event: 'activated' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Encerra a live
app.post('/api/live/sessions/:id/close', liveAuth, async (req, res) => {
  try {
    const row = await queryOne("UPDATE live_sessions SET status = 'closed' WHERE id = $1 RETURNING *", [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Live não encontrada' });
    broadcast('live:update', { sessionId: row.id, event: 'closed' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Adiciona peça ao catálogo da live
app.post('/api/live/sessions/:id/items', liveAuth, async (req, res) => {
  try {
    const { code, erp_product_id, name, live_price_cents, sizes } = req.body || {};
    if (!code || !name || !Number.isInteger(live_price_cents)) {
      return res.status(400).json({ error: 'code, name e live_price_cents (int) são obrigatórios' });
    }
    const row = await queryOne(
      `INSERT INTO live_items (session_id, code, erp_product_id, name, live_price_cents, sizes)
       VALUES ($1, UPPER($2), $3, $4, $5, $6)
       ON CONFLICT (session_id, code) DO UPDATE
         SET erp_product_id = EXCLUDED.erp_product_id, name = EXCLUDED.name,
             live_price_cents = EXCLUDED.live_price_cents, sizes = EXCLUDED.sizes
       RETURNING *`,
      [req.params.id, code, erp_product_id || null, name, live_price_cents, JSON.stringify(sizes || {})]
    );
    broadcast('live:update', { sessionId: parseInt(req.params.id), event: 'item' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Banner PNG das peças em cena (o dblack-live carimba no vídeo do Instagram)
app.get('/api/live/banner.png', async (req, res) => {
  try {
    const buf = await require('./live/banner').bannerPng();
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) {
    console.error('[live] banner.png:', e.message);
    res.status(500).end();
  }
});

// "Em cena": moderador escolhe quais peças aparecem nos cards da sala durante a live
app.post('/api/live/items/:id/stage', liveAuth, async (req, res) => {
  try {
    const row = await liveReservations.setStage(req.params.id, req.body?.on);
    if (!row) return res.status(404).json({ error: 'Peça não encontrada' });
    vitrineCache.at = 0; // sala reflete na hora
    broadcast('live:update', { sessionId: row.session_id, event: 'stage' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Painel do moderador: peças com reservado/pago/expirado/fila
app.get('/api/live/sessions/:id/board', liveAuth, async (req, res) => {
  try {
    const data = await liveReservations.board(req.params.id);
    if (!data) return res.status(404).json({ error: 'Live não encontrada' });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Vitrine pública da sala de live (consumida pelo dblack-checkout; cache de 3s pro poll da plateia)
let vitrineCache = { data: null, at: 0 };
app.get('/api/live/vitrine', async (req, res) => {
  try {
    if (Date.now() - vitrineCache.at > 3000) {
      vitrineCache = { data: await liveReservations.vitrine(), at: Date.now() };
    }
    const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
    const data = vitrineCache.data;
    if (!data) return res.json({ active: false });
    res.json({
      active: true,
      session: data.session,
      items: data.items.map(i => ({ ...i, photoUrl: i.photoUrl ? base + i.photoUrl : null })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Peça avulsa por código (página /peca/:code do checkout — link peça a peça no IG)
app.get('/api/live/peca/:code', async (req, res) => {
  try {
    const data = await liveReservations.pecaByCode(req.params.code);
    if (!data) return res.status(404).json({ error: 'Peça não encontrada' });
    const base = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
    if (data.item.photoUrl) data.item.photoUrl = base + data.item.photoUrl;
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// QUERO da sala de live: cria a reserva e devolve o token do checkout (público, com rate limit)
const queroLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, message: { error: 'Calma! Muitas tentativas — espera um minutinho.' } });
app.post('/api/live/quero', queroLimiter, async (req, res) => {
  try {
    const { code, size } = req.body || {};
    if (!code) return res.status(400).json({ error: 'Informe o código da peça' });
    const result = await liveReservations.reserve({
      code: String(code).toUpperCase().trim(),
      size: size ? String(size).toUpperCase().trim() : null,
      igUserId: null, igUsername: 'sala', commentId: null, mediaId: null, source: 'sala',
    });
    vitrineCache.at = 0; // vitrine muda na hora
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Foto da peça da live (painel do moderador)
app.post('/api/live/items/:id/photo', liveAuth, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Foto não enviada' });
    const buffer = await sharp(req.file.buffer).rotate().resize({ width: 800, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    const mediaId = 'lvph_' + genId();
    await queryRun("INSERT INTO media_files (id, mime_type, data) VALUES ($1, 'image/jpeg', $2)", [mediaId, buffer.toString('base64')]);
    const row = await queryOne("UPDATE live_items SET photo_media_id = $1 WHERE id = $2 RETURNING *", [mediaId, req.params.id]);
    if (!row) return res.status(404).json({ error: 'Peça não encontrada' });
    vitrineCache.at = 0;
    broadcast('live:update', { sessionId: row.session_id, event: 'item' });
    res.json({ ok: true, photoUrl: `/media/${mediaId}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Dados da reserva para a página do checkout (pública, só leitura)
app.get('/api/live/r/:token', async (req, res) => {
  try {
    const r = await liveReservations.getByToken(req.params.token);
    if (!r) return res.status(404).json({ error: 'Reserva não encontrada' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Venda nova paga no CHECKOUT → WhatsApp — OPT-IN (dono pediu pra tirar do telefone dele,
// 22/10): só manda se chat_settings 'checkout_sale_alert_phone' tiver um número.
// Autentica com o mesmo token do webhook Asaas, igual ao /api/live/r/:token/paid.
// Fora da janela 24h a Meta pode recusar depois (best-effort).
app.post('/api/integration/checkout-sale', async (req, res) => {
  try {
    const webhookToken = process.env.ASAAS_WEBHOOK_TOKEN;
    if (webhookToken) {
      const received = req.headers['asaas-access-token'] || req.query.token;
      if (received !== webhookToken) return res.status(403).json({ error: 'Não autorizado' });
    }
    const { code, customer, total, payment, delivery, items, coupon } = req.body || {};
    const phoneRow = await queryOne("SELECT value FROM chat_settings WHERE key = 'checkout_sale_alert_phone'");
    const phone = (phoneRow?.value || '').replace(/\D/g, '');
    if (!phone) return res.json({ ok: true, skipped: 'sem checkout_sale_alert_phone configurado' });
    const lista = (Array.isArray(items) ? items : []).map(i => `• ${i.qty || 1}x ${i.name}`).join('\n');
    const valor = (Number(total) || 0).toFixed(2).replace('.', ',');
    // Template aprovado entrega SEMPRE (sem janela de 24h) — fallback pro texto livre
    // se o template falhar (ex.: ainda não aprovado). Params de template NÃO podem ter \n.
    const umaLinha = (s) => String(s || '').replace(/\n+/g, ' · ').slice(0, 500);
    try {
      await wa.sendTemplate(phone, 'venda_aprovada_checkout', 'pt_BR', [
        { type: 'body', parameters: [
          { type: 'text', text: String(code || '—') },
          { type: 'text', text: umaLinha(customer || 'Cliente') },
          { type: 'text', text: umaLinha(`${payment || ''} de R$ ${valor}${coupon ? ` (cupom ${coupon})` : ''}`) },
          { type: 'text', text: umaLinha(delivery || '—') },
          { type: 'text', text: umaLinha(lista) || '—' },
        ] },
      ]);
    } catch (e) {
      console.log('📣 checkout-sale: template falhou (' + e.message + '), tentando texto livre');
      const msg = `🛒 *VENDA NOVA NO CHECKOUT* — ${code}\n\n👤 ${customer || 'Cliente'}\n💳 ${payment || ''} — *R$ ${valor}*\n${delivery || ''}${coupon ? `\n🎟️ Cupom ${coupon}` : ''}\n\n${lista}`;
      await wa.sendMessage(phone, msg, { isBot: true });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('📣 checkout-sale:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Marca reserva como paga — chamado pelo webhook do gateway (mesmo token do webhook Asaas)
app.post('/api/live/r/:token/paid', async (req, res) => {
  try {
    const webhookToken = process.env.ASAAS_WEBHOOK_TOKEN;
    if (webhookToken) {
      const received = req.headers['asaas-access-token'] || req.query.token;
      if (received !== webhookToken) {
        console.log('⛔ live/paid rejeitado — token inválido');
        return res.status(403).json({ error: 'Não autorizado' });
      }
    }
    const row = await liveReservations.markPaid(req.params.token, req.body?.order_id);
    if (!row) return res.status(404).json({ error: 'Reserva não encontrada ou já paga/cancelada' });
    res.json({ ok: true, reservation: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function start() {
  await initDB();
  await liveReservations.initTables();
  liveReservations.init({ onUpdate: (payload) => broadcast('live:update', payload) });
  igDm.init({ broadcast });
  await igContent.initTables();
  igContent.start();
  checkoutSync.start();
  leIg.init({ broadcast, sendWhatsApp: (phone, msg) => wa.sendMessage(phone, msg, { isBot: true }) });
  // Verifica conexão da Evolution API
  await wa.connect();
  server.listen(PORT, () => {
    console.log(`🚀 D'Black Chat rodando na porta ${PORT}`);
  });
}

// ═══════════════════════════════════
// ═══  PROTEÇÕES DE ESTABILIDADE  ═══
// ═══════════════════════════════════

// Evita que o servidor caia por erros não tratados
process.on('uncaughtException', (err) => {
  console.error('🔴 Erro não tratado:', err.message);
  console.error(err.stack);
});

process.on('unhandledRejection', (reason) => {
  console.error('🔴 Promise rejeitada:', reason?.message || reason);
});

// WebSocket heartbeat — detecta conexões mortas
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      console.log('🔌 WS morto, removendo...');
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// Marca conexão como viva quando recebe pong
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
});

// Health check da Evolution a cada 60s (detecção rápida de queda) + log de status a cada 5 min
let healthTick = 0;
setInterval(async () => {
  healthTick++;
  if (healthTick % 5 === 0) {
    const memMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    const wsCount = clients.size;
    console.log(`📊 Status: ${memMB}MB RAM | ${wsCount} WS conectados | Fila: ${msgQueue.size} | WhatsApp: ${wa.connected ? '✅' : '❌'}`);
  }

  // Verifica se o provedor está respondendo corretamente
  try {
    const healthy = await wa.checkHealth();
    if (!healthy && wa.connected) {
      console.log('⚠️ WhatsApp desconectou (health check) — reconectando...');
      wa.connected = false;
      broadcast('wa_status', { connected: false, message: 'WhatsApp desconectou. Tentando reconectar...' });
      if (!waDownSince) waDownSince = Date.now();
      scheduleDownAlert();
      await wa.connect();
    }
  } catch (e) {
    console.log('⚠️ Health check falhou:', e.message, '— tentando reconectar...');
    try { await wa.connect(); } catch {}
  }
}, 60000);

// ─── Jobs diários de manutenção (pré-campanha Agosto Imbatível) ───
// Rodam 5 min após o boot e depois a cada 24h.
async function dailyMaintenance() {
  // A) Finaliza conversas presas em "atendendo" sem mensagem há 3+ dias.
  // Sem isso o cliente antigo não volta pra fila "aguardando" quando escreve de novo.
  try {
    const r = await queryRun(
      `UPDATE conversations SET status = 'finalizado', finished_at = NOW(), finished_by = 'auto-job'
       WHERE status = 'atendendo' AND last_message_at < NOW() - INTERVAL '3 days'`);
    if (r.rowCount > 0) console.log(`🧹 Job: ${r.rowCount} conversas presas em "atendendo" finalizadas automaticamente`);
  } catch (e) { console.error('🧹 Job de conversas presas falhou:', e.message); }

  // B) Expurgo de mídia com mais de 90 dias (98% do banco é mídia base64).
  // Em lotes de 500 pra não estourar o statement_timeout de 15s do pool.
  try {
    let totalRows = 0, totalBytes = 0;
    for (let i = 0; i < 40; i++) {
      const r = await queryOne(
        `WITH del AS (
           DELETE FROM media_files
           WHERE id IN (SELECT id FROM media_files WHERE created_at < NOW() - INTERVAL '90 days' ORDER BY created_at LIMIT 500)
           RETURNING LENGTH(data) AS l
         ) SELECT COUNT(*) AS c, COALESCE(SUM(l), 0) AS bytes FROM del`);
      const c = parseInt(r.c);
      totalRows += c;
      totalBytes += parseInt(r.bytes);
      if (c < 500) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (totalRows > 0) {
      const mb = Math.round(totalBytes / 1024 / 1024);
      console.log(`🧹 Job: ${totalRows} mídias com +90 dias apagadas — ~${mb}MB (base64) liberados no banco`);
    }
  } catch (e) { console.error('🧹 Job de expurgo de mídia falhou:', e.message); }
}
setTimeout(() => dailyMaintenance().catch(console.error), 5 * 60 * 1000);
setInterval(() => dailyMaintenance().catch(console.error), 24 * 60 * 60 * 1000);

start().catch(console.error);
