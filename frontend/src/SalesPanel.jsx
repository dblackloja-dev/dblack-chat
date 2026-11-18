import { useState, useEffect, useRef } from 'react';
import api from './api';

// Cores (mesmas do App.jsx)
const C = { bg:"#0A0A0C", s1:"#111114", s2:"#18181C", s3:"#1F1F24", brd:"rgba(255,215,64,0.08)", brdH:"rgba(255,215,64,0.2)", gold:"#FFD740", goldD:"#FF8F00", txt:"#EEEEF0", dim:"rgba(255,255,255,0.75)", grn:"#00E676", red:"#FF5252", blu:"#40C4FF", wa:"#25D366" };

// Débito e Crediário retirados a pedido do dono (02/10) — chat vende só PIX, Dinheiro e Crédito
const payMethods = [
  { id: 'pix', label: 'PIX' },
  { id: 'dinheiro', label: 'Dinheiro' },
  { id: 'credito', label: 'Crédito' },
];

const lojasRetirada = ['Divino', 'São João', 'São Domingos'];

export default function SalesPanel({ customerPhone, customerName, onClose }) {
  const [search, setSearch] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  // Carrinho salvo por cliente no aparelho: sair da conversa (ou recarregar a
  // página) não perde as peças. Expira em 24h pra não ressuscitar carrinho velho.
  const cartKey = 'dblack_cart_' + String(customerPhone || 'sem_telefone').replace(/\D/g, '');
  const [cart, setCart] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(cartKey));
      if (saved?.items?.length && Date.now() - (saved.t || 0) < 24 * 60 * 60 * 1000) return saved.items;
    } catch {}
    return [];
  });
  useEffect(() => {
    try {
      if (cart.length) localStorage.setItem(cartKey, JSON.stringify({ t: Date.now(), items: cart }));
      else localStorage.removeItem(cartKey);
    } catch {}
  }, [cart, cartKey]);
  useEffect(() => { // limpa carrinhos de outros clientes já vencidos (24h+)
    try {
      Object.keys(localStorage).filter(k => k.startsWith('dblack_cart_')).forEach(k => {
        try {
          const saved = JSON.parse(localStorage.getItem(k));
          if (!saved?.items?.length || Date.now() - (saved.t || 0) >= 24 * 60 * 60 * 1000) localStorage.removeItem(k);
        } catch { localStorage.removeItem(k); }
      });
    } catch {}
  }, []);
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const [mobileTab, setMobileTab] = useState('produtos'); // 'produtos' | 'carrinho'
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const selectedStore = 'loja4'; // E-commerce fixo
  const [payment, setPayment] = useState('pix');
  const [discount, setDiscount] = useState('');
  const [discountType, setDiscountType] = useState('fixed');
  const [discountScope, setDiscountScope] = useState('sale'); // 'sale' ou 'item'
  const [itemDiscounts, setItemDiscounts] = useState({}); // { product_id: valor }
  const [showDiscountPanel, setShowDiscountPanel] = useState(false);
  // Cupom de campanha Cliente Black (ex: BLK20-X7K4) — validado no servidor
  const [coupon, setCoupon] = useState('');
  const [couponChk, setCouponChk] = useState(null); // {valid, pct, value} ou {valid:false, error}
  const [customer, setCustomer] = useState(null);
  // Ajuste do desconto BLACK (igual ao PDV): só nível BLACK, valor em R$, teto 30%
  const [tierOverride, setTierOverride] = useState(null);
  const [tierEditing, setTierEditing] = useState(false);
  const [tierEditVal, setTierEditVal] = useState('');
  // Limite de desconto (mesma config do ERP) + liberação remota pelo sino 🔓 do admin
  const [discountLimit, setDiscountLimit] = useState(0);
  const [discountAuth, setDiscountAuth] = useState(null); // {by, value} — liberação concedida
  const [remoteReq, setRemoteReq] = useState(null); // {id, value} — pedido aguardando decisão
  useEffect(() => { api.getDiscountLimit().then(r => setDiscountLimit(Number(r?.percent) || 0)).catch(() => {}); }, []);
  const [tipoEntrega, setTipoEntrega] = useState(null); // 'entrega' | 'retirada' — obrigatório
  const [lojaRetirada, setLojaRetirada] = useState(null);
  const [finishing, setFinishing] = useState(false);
  const [saleResult, setSaleResult] = useState(null);
  const searchTimeout = useRef(null);

  // Busca cliente pelo telefone
  useEffect(() => {
    if (customerPhone) {
      api.findCustomer(customerPhone).then(c => {
        if (c && !c.not_found) setCustomer(c);
      }).catch(() => {});
    }
  }, [customerPhone]);

  // O ajuste do desconto BLACK fica amarrado ao cliente — trocou, volta ao padrão
  useEffect(() => { setTierOverride(null); setTierEditing(false); }, [customer?.id]);

  // Promoção Leve 4 Pague 3 (mesma config do ERP) — a cada 4 peças do MESMO valor, 1 de brinde
  const [promo43Cfg, setPromo43Cfg] = useState(null);
  useEffect(() => { api.getPromoLeve4().then(setPromo43Cfg).catch(() => {}); }, []);

  // Busca com debounce; searchSeq descarta respostas atrasadas de buscas antigas
  const searchSeq = useRef(0);
  const doSearch = (term) => {
    setSearch(term);
    clearTimeout(searchTimeout.current);
    if (term.length < 2) { setResults([]); setSearching(false); return; }
    setSearching(true);
    searchTimeout.current = setTimeout(async () => {
      const seq = ++searchSeq.current;
      try {
        const prods = await api.searchProducts(term);
        if (seq !== searchSeq.current) return;
        setResults(prods);
      } catch { if (seq === searchSeq.current) setResults([]); }
      if (seq === searchSeq.current) setSearching(false);
    }, 250);
  };

  // Adicionar ao carrinho
  const pushToCart = (product, variant) => {
    setCart(prev => {
      const exists = prev.find(i => i.product_id === product.id);
      if (exists) {
        return prev.map(i => i.product_id === product.id
          ? { ...i, quantity: i.quantity + 1, site_variants: variant ? [...(i.site_variants || []), { color: variant.color || '', size: variant.size || '' }] : i.site_variants }
          : i);
      }
      return [...prev, {
        product_id: product.id,
        name: product.name,
        sku: product.sku,
        price: parseFloat(product.price),
        price_avista: parseFloat(product.price_avista) || 0,
        quantity: 1,
        total_stock: parseInt(product.total_stock),
        site_variants: variant ? [{ color: variant.color || '', size: variant.size || '' }] : undefined,
      }];
    });
  };
  // Peça vinculada ao site com grade: a vendedora marca a variação que está saindo
  // (com a foto) → o site baixa a variação certa. Sem vínculo/grade, segue direto.
  const siteLinkCache = useRef({});
  const [variantPick, setVariantPick] = useState(null); // {product, link}
  const addToCart = async (product) => {
    const sku = String(product.sku || '').trim().toUpperCase();
    let link = null;
    if (/^DBK-/.test(sku)) {
      if (sku in siteLinkCache.current) link = siteLinkCache.current[sku];
      else {
        try { const r = await api.getSiteLink(sku); link = r?.linked ? r : null; } catch { link = null; }
        siteLinkCache.current[sku] = link;
      }
    }
    if (link && (link.variants?.length || 0) > 1) { setVariantPick({ product, link }); return; }
    pushToCart(product, link && link.variants?.length === 1 ? link.variants[0] : null);
  };

  const updateQty = (productId, qty) => {
    if (qty < 1) return removeFromCart(productId);
    setCart(prev => prev.map(i => i.product_id === productId ? { ...i, quantity: qty } : i));
  };

  const removeFromCart = (productId) => {
    setCart(prev => prev.filter(i => i.product_id !== productId));
  };

  // Cálculos (mesma lógica do ERP)
  // Ofertas (2 preços): pix/dinheiro cobra price_avista; cartão cobra price.
  // Preço FIXO — oferta fica fora de QUALQUER desconto (manual, nível, cupom, Leve4).
  const payAvista = payment === 'pix' || payment === 'dinheiro';
  const cartEff = cart.map(i => (i.price_avista > 0 ? { ...i, offer: true, price: payAvista ? i.price_avista : i.price } : i));
  const subtotal = cartEff.reduce((sum, i) => sum + (i.price * i.quantity), 0);

  // Leve 4 Pague 3: o brinde NÃO é desconto — sai da conta da venda (vira item de R$0
  // no registro, baixando estoque) e qualquer desconto % incide só sobre o valor pago.
  const p43Today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const promo43On = !!(promo43Cfg?.active && (!promo43Cfg.from || p43Today >= promo43Cfg.from) && (!promo43Cfg.to || p43Today <= promo43Cfg.to));
  let promo43Val = 0, promo43Free = 0, promo43Hint = 0;
  if (promo43On && cart.length > 0) {
    const byPrice = {};
    cartEff.forEach(i => { if (i.offer) return; const k = (Math.round(i.price * 100) / 100).toFixed(2); byPrice[k] = (byPrice[k] || 0) + i.quantity; });
    Object.entries(byPrice).forEach(([price, qty]) => {
      const free = Math.floor(qty / 4);
      if (free > 0) { promo43Free += free; promo43Val += free * (+price); }
      if (qty % 4 === 3 && !promo43Hint) promo43Hint = +price; // falta 1 peça pra fechar o brinde
    });
    promo43Val = Math.round(Math.min(promo43Val, subtotal) * 100) / 100;
  }
  const subPagavel = Math.max(0, Math.round((subtotal - promo43Val) * 100) / 100);
  // Base de desconto: tudo MENOS as ofertas (elas têm preço fixo)
  const offerSub = cartEff.reduce((s, i) => s + (i.offer ? i.price * i.quantity : 0), 0);
  const subDesc = Math.max(0, Math.round((subPagavel - offerSub) * 100) / 100);

  let discountVal = 0;
  let discountLabel = '';

  if (discountScope === 'sale' && parseFloat(discount || 0) > 0) {
    if (discountType === 'percent') {
      discountVal = subDesc * parseFloat(discount) / 100;
      discountLabel = `${discount}% na venda toda`;
    } else {
      discountVal = parseFloat(discount);
      discountLabel = `R$ ${parseFloat(discount).toFixed(2)} na venda toda`;
    }
  } else if (discountScope === 'item') {
    const activeItems = cartEff.filter(i => (itemDiscounts[i.product_id] || 0) > 0 && !i.offer);
    activeItems.forEach(i => {
      const val = itemDiscounts[i.product_id] || 0;
      if (discountType === 'percent') {
        discountVal += Math.round(i.price * i.quantity * val / 100 * 100) / 100;
      } else {
        discountVal += Math.min(val, i.price * i.quantity);
      }
    });
    if (activeItems.length > 0) {
      discountLabel = `desconto em ${activeItems.length === 1 ? activeItems[0].name : activeItems.length + ' produtos'}`;
    }
  }
  discountVal = Math.min(discountVal, subDesc);

  // Cliente Black: desconto de nível automático à vista (PIX/Dinheiro), mesma
  // regra do PDV — desconto manual conta como promo e ZERA o desconto de nível,
  // assim como promoção ativa na config do programa.
  const loyal = customer?.loyalty;
  const cashPayment = payment === 'pix' || payment === 'dinheiro';

  // Cupom de campanha: valida no servidor enquanto digita; substitui o desconto de nível
  useEffect(() => {
    const code = coupon.trim();
    if (!code || subDesc <= 0) { setCouponChk(null); return; }
    const t = setTimeout(() => {
      api.checkCoupon({ code, customer_id: customer?.id || null, customer_phone: customerPhone, subtotal: subDesc, payment_method: payment, manual_discount: discountVal })
        .then(setCouponChk).catch(() => setCouponChk(null));
    }, 350);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coupon, subDesc, payment, customer?.id, customerPhone, discountVal]);
  const couponOn = !!(couponChk?.valid && coupon.trim());
  // Cupom de BRINDE (ex.: VIP5 = lenço): não é desconto — o servidor injeta o item R$0
  // na venda e ele acumula com desconto manual/nível (só cupom de DESCONTO bloqueia)
  const couponGift = couponOn ? String(couponChk.gift || '').trim() : '';
  const couponIsDiscount = couponOn && !couponGift;
  const couponVal = couponIsDiscount ? Math.round(subDesc * couponChk.pct) / 100 : 0;

  const tierActive = !!(loyal?.enrolled && cashPayment && !loyal.promo_active && discountVal === 0 && !couponIsDiscount && (loyal.discount_pct || 0) > 0);
  const tierAutoVal = tierActive ? Math.round(subDesc * loyal.discount_pct) / 100 : 0;
  // Só o nível BLACK permite ajustar o desconto (peça anunciada com preço arredondado);
  // GOLD/DIAMOND ficam travados nos 12/14%. Teto de 30% contra erro de digitação.
  const tierEditable = tierActive && loyal.tier === 'BLACK';
  const tierMaxEdit = Math.round(subDesc * 30) / 100;
  const tierOverrideOn = tierEditable && tierOverride > 0;
  const tierVal = tierOverrideOn ? Math.min(tierOverride, tierMaxEdit, subDesc) : tierAutoVal;
  const tierPctShown = subDesc > 0 && tierVal > 0 ? Math.round(tierVal / subDesc * 1000) / 10 : 0;

  const applyTierEdit = () => {
    const v = Math.round((parseFloat(String(tierEditVal).replace(',', '.')) || 0) * 100) / 100;
    if (v <= 0) { setTierOverride(null); setTierEditing(false); return; }
    if (v > tierMaxEdit) return alert(`Ajuste máximo de 30% do subtotal (R$ ${tierMaxEdit.toFixed(2)})`);
    setTierOverride(v); setTierEditing(false);
  };

  const total = Math.max(0, subPagavel - discountVal - tierVal - couponVal);

  // Bloqueio por limite (só desconto MANUAL conta — o de nível é do programa e tem regra própria)
  const discountPct = subDesc > 0 ? (discountVal / subDesc) * 100 : 0;
  const discountAuthValid = discountAuth && discountVal <= discountAuth.value + 0.001;
  const discountBlocked = discountLimit > 0 && discountPct > discountLimit + 0.001 && !discountAuthValid;

  const requestRemoteAuth = async () => {
    try {
      const r = await api.requestDiscountAuth({ subtotal: subPagavel, discount_value: discountVal, discount_pct: Math.round(discountPct * 10) / 10, customer_name: customerName || customer?.name || '' });
      setRemoteReq({ id: r.id, value: discountVal });
    } catch (e) { alert('Erro ao pedir liberação: ' + e.message); }
  };
  const cancelRemoteAuth = () => {
    if (remoteReq?.id) api.cancelDiscountAuth(remoteReq.id).catch(() => {});
    setRemoteReq(null);
  };
  // Polla o pedido a cada 3s enquanto aguarda a decisão do admin
  useEffect(() => {
    if (!remoteReq?.id) return;
    const t = setInterval(async () => {
      try {
        const r = await api.getDiscountAuth(remoteReq.id);
        if (!r || r.status === 'pending') return;
        setRemoteReq(null);
        if (r.status === 'approved') {
          setDiscountAuth({ by: (r.decided_by_name || 'Gerente') + ' (remoto)', value: Number(remoteReq.value) });
        } else if (r.status === 'denied') {
          alert('Liberação NEGADA por ' + (r.decided_by_name || 'gerente') + '.');
        } else {
          alert('Pedido de liberação expirou — peça de novo.');
        }
      } catch {}
    }, 3000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteReq?.id]);

  // Entrega/retirada é obrigatório — venda só finaliza classificada
  const deliveryOk = tipoEntrega === 'entrega' || (tipoEntrega === 'retirada' && lojaRetirada);

  // Finalizar venda
  const finishSale = async () => {
    if (cart.length === 0 || finishing || !deliveryOk || discountBlocked) return;
    setFinishing(true);
    try {
      // Leve 4 Pague 3: brinde vira item de R$0 (baixa estoque, fora da conta e do desconto)
      let saleItems = cartEff.map(i => ({ product_id: i.product_id, name: i.name, sku: i.sku, price: i.price, quantity: i.quantity, ...(i.site_variants && i.site_variants.length ? { site_variants: i.site_variants } : {}) }));
      if (promo43Free > 0) {
        const freeLeft = {};
        const byPrice = {};
        cartEff.forEach(i => { if (i.offer) return; const k = (Math.round(i.price * 100) / 100).toFixed(2); byPrice[k] = (byPrice[k] || 0) + i.quantity; });
        Object.entries(byPrice).forEach(([p, q]) => { const f = Math.floor(q / 4); if (f > 0) freeLeft[p] = f; });
        const out = [];
        for (const it of saleItems) {
          const k = (Math.round(it.price * 100) / 100).toFixed(2);
          const take = Math.min(freeLeft[k] || 0, it.quantity);
          if (take > 0) {
            freeLeft[k] -= take;
            const sv = it.site_variants || [];
            if (it.quantity - take > 0) out.push({ ...it, quantity: it.quantity - take, ...(sv.length ? { site_variants: sv.slice(0, it.quantity - take) } : {}) });
            out.push({ ...it, quantity: take, price: 0, name: it.name + ' 🎁 BRINDE', site_variants: sv.length > it.quantity - take ? sv.slice(it.quantity - take) : undefined });
          } else out.push(it);
        }
        saleItems = out;
      }
      const result = await api.createSale({
        store_id: selectedStore,
        customer_id: customer?.id || null,
        customer_phone: customerPhone,
        customer_name: customerName || customer?.name || null,
        items: saleItems,
        payment_method: payment,
        discount: Math.round((discountVal + tierVal) * 100) / 100,
        discount_type: 'fixed',
        discount_label: tierVal > 0 ? `Cliente Black ${loyal.tier} ${tierPctShown}% à vista${tierOverrideOn ? ' (ajustado)' : ''}` : discountLabel,
        discount_auth_by: (discountVal > 0 && discountAuthValid) ? discountAuth.by : '',
        coupon_code: couponOn ? coupon.trim() : '',
        tipo_entrega: tipoEntrega,
        loja_retirada: tipoEntrega === 'retirada' ? lojaRetirada : null,
      });
      setSaleResult({ ...result.sale, tipo_entrega: result.tipo_entrega, loja_retirada: result.loja_retirada, codigo_retirada: result.codigo_retirada });
      setCart([]);
      setDiscount('');
      setItemDiscounts({});
      setCoupon('');
      setCouponChk(null);
      setDiscountScope('sale');
      setShowDiscountPanel(false);
      setTierOverride(null);
      setTierEditing(false);
      setDiscountAuth(null);
      setRemoteReq(null);
      setTipoEntrega(null);
      setLojaRetirada(null);
    } catch (e) {
      alert('Erro ao finalizar venda: ' + (e.message || 'Erro desconhecido'));
    }
    setFinishing(false);
  };

  // Se a venda foi finalizada com sucesso
  if (saleResult) {
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 30, paddingBottom: 'calc(30px + env(safe-area-inset-bottom))', color: C.txt }}>
        <div style={{ fontSize: 48 }}>✅</div>
        <div style={{ fontSize: 20, fontWeight: 800, color: C.grn }}>Venda Finalizada!</div>
        <div style={{ fontSize: 14, color: C.dim }}>Total: <strong style={{ color: C.txt }}>R$ {saleResult.total.toFixed(2)}</strong></div>
        <div style={{ fontSize: 12, color: C.wa }}>
          {customerPhone ? '📱 Cupom enviado via WhatsApp!' : 'Sem WhatsApp — cupom não enviado'}
        </div>
        {saleResult.tipo_entrega === 'retirada' && (
          saleResult.codigo_retirada ? (
            <div style={{ textAlign: 'center', background: 'rgba(255,215,64,.08)', border: `1px solid ${C.brdH}`, borderRadius: 10, padding: '12px 20px' }}>
              <div style={{ fontSize: 11, color: C.dim }}>🏪 Retirada — loja {saleResult.loja_retirada}</div>
              <div style={{ fontSize: 26, fontWeight: 900, color: C.gold, letterSpacing: 4 }}>{saleResult.codigo_retirada}</div>
              <div style={{ fontSize: 11, color: C.wa }}>Código enviado ao cliente pelo WhatsApp</div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: C.red, textAlign: 'center', maxWidth: 280 }}>
              ⚠️ Não consegui gerar o código de retirada agora. A venda está OK — gere a retirada de novo finalizando pelo suporte ou avise o admin.
            </div>
          )
        )}
        <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: 10, marginTop: 10, width: '100%', maxWidth: 300 }}>
          <button style={btnGold} onClick={() => setSaleResult(null)}>Nova Venda</button>
          <button style={{ ...btnOutline, padding: '12px 20px', fontSize: 13, textAlign: 'center', width: '100%' }} onClick={onClose}>Voltar ao Chat</button>
        </div>
      </div>
    );
  }

  // ─── SEÇÕES (compartilhadas entre desktop e mobile) ───
  const searchSection = (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, borderRight: isMobile ? 'none' : `1px solid ${C.brd}` }}>
      {/* Campo de busca */}
      <div style={{ padding: '10px 14px', borderBottom: `1px solid ${C.brd}` }}>
        <input
          style={{ ...inputStyle, marginBottom: 4, fontSize: isMobile ? 16 : 13 }}
          placeholder="🔍 Buscar produto, SKU ou código..."
          value={search}
          onChange={e => doSearch(e.target.value)}
          autoFocus={!isMobile}
        />
        <div style={{ fontSize: 10, color: C.dim }}>📍 D'Black E-commerce</div>
      </div>

      {/* Resultados */}
      <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: 8 }}>
        {searching && <div style={{ padding: 20, textAlign: 'center', color: C.dim, fontSize: 12 }}>Buscando...</div>}

        {!searching && results.length === 0 && search.length >= 2 && (
          <div style={{ padding: 20, textAlign: 'center', color: C.dim, fontSize: 12 }}>Nenhum produto encontrado</div>
        )}

        {!searching && search.length < 2 && (
          <div style={{ padding: 30, textAlign: 'center', color: C.dim, fontSize: 12 }}>Digite pelo menos 2 caracteres para buscar</div>
        )}

        {results.map(p => (
          <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px', borderRadius: 8, border: `1px solid ${C.brd}`, marginBottom: 6, background: C.s2, cursor: 'pointer', transition: 'border-color .15s' }}
            onClick={() => addToCart(p)}
            onMouseOver={e => e.currentTarget.style.borderColor = C.gold}
            onMouseOut={e => e.currentTarget.style.borderColor = 'rgba(255,215,64,0.08)'}
          >
            {/* Info (sem foto — busca leve e rápida) */}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</div>
              <div style={{ fontSize: 10, color: C.dim }}>
                SKU: {p.sku || '-'} {p.size ? `| Tam: ${p.size}` : ''} {p.color ? `| Cor: ${p.color}` : ''}
              </div>
            </div>
            {/* Preço e estoque */}
            <div style={{ textAlign: 'right', flexShrink: 0 }}>
              {parseFloat(p.price_avista) > 0
                ? <div style={{ fontWeight: 800, fontSize: 13, color: C.grn }}>🔥 R$ {parseFloat(p.price_avista).toFixed(2)}<div style={{ fontSize: 9, color: C.dim, fontWeight: 600 }}>à vista / R$ {parseFloat(p.price).toFixed(2)} cartão</div></div>
                : <div style={{ fontWeight: 800, fontSize: 14, color: C.grn }}>R$ {parseFloat(p.price).toFixed(2)}</div>}
              <div style={{ fontSize: 10, color: parseInt(p.total_stock) > 0 ? C.dim : C.red }}>
                Est: {p.total_stock}
              </div>
            </div>
            {/* Botão adicionar */}
            <button style={{ ...btnOutline, padding: '10px 14px', fontSize: 18, border: `1px solid ${C.wa}`, color: C.wa, flexShrink: 0 }} onClick={(e) => { e.stopPropagation(); addToCart(p); }}>+</button>
          </div>
        ))}
      </div>
    </div>
  );

  const cartItemsList = (
    <div style={{ padding: 8 }}>
      {cart.length === 0 && (
        <div style={{ padding: 30, textAlign: 'center', color: C.dim, fontSize: 12 }}>Carrinho vazio — {isMobile ? 'busque um produto na aba Produtos' : 'clique em um produto para adicionar'}</div>
      )}

      {cartEff.map(item => (
        <div key={item.product_id} style={{ padding: '10px', borderRadius: 8, border: `1px solid ${C.brd}`, marginBottom: 6, background: C.s2 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</div>
              <div style={{ fontSize: 10, color: C.dim }}>R$ {item.price.toFixed(2)} cada</div>
              {item.offer && <div style={{ fontSize: 9, color: '#FF8A65', fontWeight: 700 }}>🔥 OFERTA — preço fixo {payAvista ? 'à vista' : 'cartão'} (sem desconto)</div>}
            </div>
            <button style={{ ...btnMini, padding: isMobile ? '9px 14px' : '6px 12px' }} onClick={() => removeFromCart(item.product_id)}>🗑</button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
            <button style={{ ...btnMini, padding: isMobile ? '9px 18px' : '6px 14px', fontSize: 16 }} onClick={() => updateQty(item.product_id, item.quantity - 1)}>−</button>
            <span style={{ fontSize: 15, fontWeight: 800, minWidth: 24, textAlign: 'center' }}>{item.quantity}</span>
            <button style={{ ...btnMini, padding: isMobile ? '9px 18px' : '6px 14px', fontSize: 16 }} onClick={() => updateQty(item.product_id, item.quantity + 1)}>+</button>
            <div style={{ flex: 1 }} />
            <span style={{ fontWeight: 800, fontSize: 13, color: C.grn }}>R$ {(item.price * item.quantity).toFixed(2)}</span>
          </div>
        </div>
      ))}
    </div>
  );

  // Estilo dos botões de opção (escopo/tipo de desconto) — maiores no celular
  const optBtn = (active) => ({ flex: 1, padding: isMobile ? '10px 5px' : '5px', borderRadius: 6, border: `1px solid ${active ? C.gold : C.brd}`, background: active ? 'rgba(255,215,64,.1)' : C.s1, color: active ? C.gold : C.dim, cursor: 'pointer', fontSize: isMobile ? 12 : 11, fontWeight: 600, fontFamily: 'inherit' });

  // Entrega ou Retirada (+ loja) — obrigatório antes de finalizar
  const deliverySection = (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontSize: 10, fontWeight: 700, color: deliveryOk ? C.dim : C.gold, marginBottom: 5 }}>
        {deliveryOk ? '📦 Tipo de venda' : '📦 Entrega ou retirada? (obrigatório)'}
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <button onClick={() => { setTipoEntrega('entrega'); setLojaRetirada(null); }} style={optBtn(tipoEntrega === 'entrega')}>🚚 Entrega</button>
        <button onClick={() => setTipoEntrega('retirada')} style={optBtn(tipoEntrega === 'retirada')}>🏪 Retirada</button>
      </div>
      {tipoEntrega === 'retirada' && (
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {lojasRetirada.map(l => (
            <button key={l} onClick={() => setLojaRetirada(l)} style={optBtn(lojaRetirada === l)}>{l}</button>
          ))}
        </div>
      )}
    </div>
  );

  const discountSection = (
    <div style={{ marginBottom: 8 }}>
      <button disabled={couponIsDiscount} onClick={() => { if (!couponIsDiscount) setShowDiscountPanel(!showDiscountPanel); }}
        title={couponIsDiscount ? 'Cupom aplicado — não acumula com desconto manual' : undefined}
        style={{ ...btnOutline, width: '100%', textAlign: 'center', padding: isMobile ? '11px 6px' : '6px', fontSize: isMobile ? 13 : 11, color: discountVal > 0 ? C.red : C.dim, borderColor: discountVal > 0 ? 'rgba(255,82,82,.3)' : C.brd, opacity: couponIsDiscount ? 0.5 : 1, cursor: couponIsDiscount ? 'not-allowed' : 'pointer' }}>
        {couponIsDiscount ? '🏷️ Desconto bloqueado (cupom aplicado)' : discountVal > 0 ? `🏷️ Desconto: -R$ ${discountVal.toFixed(2)}` : '🏷️ Adicionar desconto'}
      </button>

      {showDiscountPanel && !couponIsDiscount && (
        <div style={{ marginTop: 6, background: C.s3, borderRadius: 8, padding: 10, border: `1px solid ${C.brd}` }}>
          {/* Escopo: venda toda ou por produto */}
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button onClick={() => { setDiscountScope('sale'); setItemDiscounts({}); }} style={optBtn(discountScope === 'sale')}>Venda toda</button>
            <button onClick={() => { setDiscountScope('item'); setDiscount(''); }} style={optBtn(discountScope === 'item')}>Por produto</button>
          </div>

          {/* Tipo: R$ ou % */}
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button onClick={() => setDiscountType('fixed')} style={optBtn(discountType === 'fixed')}>R$ Fixo</button>
            <button onClick={() => setDiscountType('percent')} style={optBtn(discountType === 'percent')}>% Percentual</button>
          </div>

          {/* Campo de desconto por escopo — fonte 16px no celular evita o zoom automático do iPhone */}
          {discountScope === 'sale' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input style={{ ...inputStyle, marginBottom: 0, flex: 1, padding: isMobile ? '10px 12px' : '6px 8px', fontSize: isMobile ? 16 : 12 }}
                placeholder={discountType === 'percent' ? 'Ex: 10' : 'Ex: 25.00'} type="number" inputMode="decimal" value={discount}
                onChange={e => setDiscount(e.target.value)} />
              <span style={{ fontSize: 12, color: C.dim }}>{discountType === 'percent' ? '%' : 'R$'}</span>
            </div>
          )}

          {discountScope === 'item' && cart.length > 0 && (
            <div style={{ background: C.s2, borderRadius: 8, padding: '6px 8px' }}>
              {cartEff.map(i => (
                <div key={i.product_id} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <span style={{ flex: 1, fontSize: isMobile ? 12 : 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{i.offer ? '🔥 ' : ''}{i.name}</span>
                  {i.offer
                    ? <span style={{ fontSize: 9, color: '#FF8A65', fontWeight: 700 }}>preço fixo</span>
                    : <><input style={{ ...inputStyle, marginBottom: 0, width: isMobile ? 84 : 60, padding: isMobile ? '8px' : '4px 6px', fontSize: isMobile ? 16 : 11, textAlign: 'right' }}
                    type="number" inputMode="decimal" placeholder="0" value={itemDiscounts[i.product_id] || ''}
                    onChange={e => setItemDiscounts(prev => ({ ...prev, [i.product_id]: parseFloat(e.target.value) || 0 }))} />
                  <span style={{ fontSize: 10, color: C.dim }}>{discountType === 'percent' ? '%' : 'R$'}</span></>}
                </div>
              ))}
            </div>
          )}

          {/* Botão remover desconto */}
          {(discountVal > 0) && (
            <button style={{ width: '100%', marginTop: 6, padding: isMobile ? '10px 4px' : '4px', borderRadius: 5, border: 'none', background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: isMobile ? 12 : 10, fontFamily: 'inherit' }}
              onClick={() => { setDiscount(''); setItemDiscounts({}); setShowDiscountPanel(false); }}>
              Remover desconto
            </button>
          )}
        </div>
      )}
    </div>
  );

  // Cupom de campanha (ex: BLK20-X7K4) — o código chegou no WhatsApp do cliente
  const couponSection = (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: isMobile ? 12 : 10, color: C.dim, fontWeight: 700, letterSpacing: .5 }}>🎟️</span>
        <input style={{ ...inputStyle, marginBottom: 0, flex: 1, padding: isMobile ? '10px 12px' : '6px 8px', fontSize: isMobile ? 16 : 12, letterSpacing: 1, textTransform: 'uppercase',
          borderColor: couponOn ? 'rgba(0,230,118,.5)' : (coupon.trim() && couponChk && !couponChk.valid) ? 'rgba(255,183,77,.5)' : undefined }}
          placeholder="Cupom (ex: BLK20-X7K4)" value={coupon} onChange={e => setCoupon(e.target.value.toUpperCase())} />
        {coupon.trim() && (
          <button onClick={() => { setCoupon(''); setCouponChk(null); }}
            style={{ padding: isMobile ? '8px 10px' : '4px 8px', borderRadius: 6, border: `1px solid ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: isMobile ? 12 : 10, fontFamily: 'inherit' }}>✕</button>
        )}
      </div>
      {couponOn && (
        <div style={{ marginTop: 4, fontSize: isMobile ? 12 : 11, color: C.grn, fontWeight: 700 }}>
          {couponGift
            ? <>✓ Cupom {couponChk.code}: 🎁 {couponGift} de BRINDE — entra na venda como item R$ 0</>
            : <>✓ Cupom {couponChk.code}: −{couponChk.pct}% (−R$ {couponVal.toFixed(2)}) — substitui o desconto de nível</>}
        </div>
      )}
      {coupon.trim() && couponChk && !couponChk.valid && (
        <div style={{ marginTop: 4, fontSize: isMobile ? 11 : 10, color: '#ffb74d' }}>{couponChk.error || 'Cupom inválido'}</div>
      )}
    </div>
  );

  const paymentSection = (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: isMobile ? 6 : 4, marginBottom: 10 }}>
      {payMethods.map(pm => (
        <button key={pm.id} onClick={() => setPayment(pm.id)}
          style={{ padding: isMobile ? '11px 4px' : '4px 10px', flex: isMobile ? '1 1 30%' : '0 0 auto', borderRadius: isMobile ? 8 : 6, fontSize: isMobile ? 12 : 10, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
            background: payment === pm.id ? 'rgba(255,215,64,.15)' : 'transparent',
            border: `1px solid ${payment === pm.id ? C.gold : C.brd}`,
            color: payment === pm.id ? C.gold : C.dim,
          }}>
          {pm.label}
        </button>
      ))}
    </div>
  );

  const totalsSection = (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: C.dim, marginBottom: 4 }}>
        <span>Subtotal:</span><span>R$ {subtotal.toFixed(2)}</span>
      </div>
      {discountVal > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: C.red, marginBottom: 4 }}>
          <span style={{ fontSize: 10 }}>{discountLabel || 'Desconto'}:</span><span>- R$ {discountVal.toFixed(2)}</span>
        </div>
      )}
      {couponVal > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
          <span style={{ fontSize: 10, color: C.grn, fontWeight: 700 }}>🎟️ Cupom {couponChk.code} ({couponChk.pct}%):</span>
          <span style={{ color: C.grn, fontWeight: 700 }}>- R$ {couponVal.toFixed(2)}</span>
        </div>
      )}
      {promo43Val > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
          <span style={{ fontSize: 10, color: C.gold, fontWeight: 700 }}>🎁 Leve 4 Pague 3 ({promo43Free} brinde{promo43Free > 1 ? 's' : ''}):</span>
          <span style={{ color: C.grn, fontWeight: 700 }}>- R$ {promo43Val.toFixed(2)}</span>
        </div>
      )}
      {promo43On && promo43Hint > 0 && (
        <div style={{ fontSize: 11, color: C.gold, fontWeight: 600, marginBottom: 4 }}>🎁 Falta 1 peça de R$ {promo43Hint.toFixed(2)} pra levar 1 de brinde!</div>
      )}
      {tierVal > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, marginBottom: 4 }}>
          <span style={{ fontSize: 10, color: C.gold, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            🖤 Cliente Black {loyal.tier} ({tierPctShown}% à vista){tierOverrideOn ? ' ✎' : ''}
            {tierEditable && !tierEditing && (
              <button onClick={() => { setTierEditVal(String(tierVal.toFixed(2)).replace('.', ',')); setTierEditing(true); }}
                title="Ajustar desconto BLACK (peça com preço arredondado na postagem)"
                style={{ padding: '2px 8px', borderRadius: 6, border: `1px solid ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: 10, fontFamily: 'inherit' }}>✏️ ajustar</button>
            )}
            {tierOverrideOn && !tierEditing && (
              <button onClick={() => setTierOverride(null)} title={`Voltar ao desconto padrão de ${loyal.discount_pct}%`}
                style={{ padding: '2px 8px', borderRadius: 6, border: `1px solid ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: 10, fontFamily: 'inherit' }}>↩ {loyal.discount_pct}%</button>
            )}
            {tierEditable && tierEditing && (
              <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                <span style={{ fontSize: 10, color: C.dim }}>R$</span>
                <input autoFocus value={tierEditVal} inputMode="decimal"
                  onChange={e => setTierEditVal(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') applyTierEdit(); if (e.key === 'Escape') setTierEditing(false); }}
                  style={{ width: 64, padding: '3px 6px', borderRadius: 6, border: `1px solid ${C.gold}`, background: 'transparent', color: '#fff', fontSize: 11, fontFamily: 'inherit' }} />
                <button onClick={applyTierEdit} style={{ padding: '3px 8px', borderRadius: 6, border: 'none', background: C.gold, color: '#000', cursor: 'pointer', fontSize: 10, fontWeight: 800, fontFamily: 'inherit' }}>OK</button>
                <button onClick={() => setTierEditing(false)} style={{ padding: '3px 6px', borderRadius: 6, border: `1px solid ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: 10, fontFamily: 'inherit' }}>✕</button>
              </span>
            )}
          </span>
          <span style={{ color: C.grn, fontWeight: 700 }}>- R$ {tierVal.toFixed(2)}</span>
        </div>
      )}
      {loyal?.enrolled && !cashPayment && !loyal.promo_active && (loyal.discount_pct || 0) > 0 && cart.length > 0 && (
        <div style={{ fontSize: 10, color: C.dim, marginBottom: 4 }}>🖤 {loyal.tier}: {loyal.discount_pct}% de desconto só à vista (PIX/Dinheiro)</div>
      )}
      {loyal?.enrolled && Number(loyal.balance || 0) > 0 && (
        <div style={{ fontSize: 10, color: C.dim, marginBottom: 4 }}>🪙 Saldo cashback do cliente: R$ {Number(loyal.balance).toFixed(2)}</div>
      )}
      {discountBlocked && (
        <div style={{ marginBottom: 8, padding: '8px 10px', background: 'rgba(255,143,0,.08)', border: '1px solid rgba(255,143,0,.35)', borderRadius: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#FF8F00', marginBottom: 4 }}>🔒 Desconto acima do limite de {discountLimit}%</div>
          <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>Este desconto é de {discountPct.toFixed(1)}%. Peça a liberação — o gerente aprova do computador dele.</div>
          {remoteReq
            ? <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 11, color: C.gold, fontWeight: 600, flex: 1 }}>⏳ Aguardando liberação do gerente...</span>
                <button style={{ padding: '5px 10px', borderRadius: 7, border: `1px solid ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontSize: 10, fontFamily: 'inherit' }} onClick={cancelRemoteAuth}>✕ Cancelar</button>
              </div>
            : <button style={{ width: '100%', padding: '8px', borderRadius: 7, border: '1px solid #FF8F00', background: 'transparent', color: '#FF8F00', cursor: 'pointer', fontSize: 11, fontWeight: 700, fontFamily: 'inherit' }} onClick={requestRemoteAuth}>📡 Pedir liberação remota</button>}
        </div>
      )}
      {discountVal > 0 && discountAuthValid && (
        <div style={{ marginBottom: 8, padding: '6px 8px', background: 'rgba(0,230,118,.08)', border: '1px solid rgba(0,230,118,.3)', borderRadius: 6, fontSize: 11, color: C.grn, fontWeight: 600 }}>✓ Desconto liberado por {discountAuth.by}</div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 18, fontWeight: 900, color: C.grn, marginBottom: 10 }}>
        <span>TOTAL:</span><span>R$ {total.toFixed(2)}</span>
      </div>
      <button style={{ ...btnGold, opacity: cart.length === 0 || finishing || !deliveryOk || discountBlocked ? 0.5 : 1 }}
        onClick={finishSale} disabled={cart.length === 0 || finishing || !deliveryOk || discountBlocked}>
        {finishing ? '⏳ Finalizando...'
          : discountBlocked ? '🔒 Aguardando liberação do desconto'
          : cart.length > 0 && !deliveryOk ? (tipoEntrega === 'retirada' ? '🏪 Escolha a loja da retirada' : '📦 Marque entrega ou retirada')
          : '✅ Finalizar Venda'}
      </button>
    </>
  );

  // ─── LAYOUT ───
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0, color: C.txt }}>

      {/* Peça do site: qual variação está saindo? (baixa certa no estoque online) */}
      {variantPick && (() => { const vp = variantPick; return (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.72)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={() => setVariantPick(null)}>
          <div style={{ background: C.s1, border: `1px solid ${C.brdH}`, borderRadius: 14, padding: 18, maxWidth: 560, width: '100%', maxHeight: '85vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 2 }}>🛒 Peça do SITE — qual variação está saindo?</div>
            <div style={{ fontSize: 12, color: C.dim, marginBottom: 12 }}>{vp.product.sku} · no site como <em>{vp.link.site_product || vp.product.name}</em> — marque a certa pra baixar o estoque online sem erro.</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(140px,1fr))', gap: 8 }}>
              {vp.link.variants.map((v, i) => (
                <button key={i} onClick={() => { pushToCart(vp.product, v); setVariantPick(null); }}
                  style={{ background: C.s2, border: `1px solid ${C.brd}`, borderRadius: 10, padding: 8, cursor: 'pointer', color: 'inherit', fontFamily: 'inherit', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
                  {(v.photo || vp.link.photo)
                    ? <img src={v.photo || vp.link.photo} alt="" style={{ width: 110, height: 110, objectFit: 'cover', borderRadius: 8 }} />
                    : <div style={{ fontSize: 38 }}>🖤</div>}
                  <div style={{ fontSize: 12, fontWeight: 700, lineHeight: 1.2, textAlign: 'center' }}>{v.color || '—'}</div>
                  {v.size ? <div style={{ fontSize: 11, color: C.gold, fontWeight: 800 }}>Tam {v.size}</div> : null}
                </button>
              ))}
            </div>
            <button onClick={() => { pushToCart(vp.product, null); setVariantPick(null); }}
              style={{ marginTop: 12, width: '100%', padding: '10px 12px', borderRadius: 10, border: `1px dashed ${C.brd}`, background: 'transparent', color: C.dim, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12 }}>
              Não sei — pular (o site baixa da variação com mais estoque)
            </button>
          </div>
        </div>
      ); })()}

      {/* Header */}
      <div style={{ padding: 'calc(10px + env(safe-area-inset-top)) 12px 10px', borderBottom: `1px solid ${C.brd}`, background: C.s1, display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <div style={{ fontSize: 16, fontWeight: 800, color: C.gold, whiteSpace: 'nowrap', flexShrink: 0 }}>🛒 Nova Venda</div>
        <div style={{ flex: 1, minWidth: 0, textAlign: 'right', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
          {customer
            ? <span style={{ fontSize: 11, color: C.grn, background: 'rgba(0,230,118,.1)', padding: '4px 10px', borderRadius: 6 }}>👤 {customer.name}</span>
            : (!isMobile && customerPhone && <span style={{ fontSize: 11, color: C.dim }}>📱 {customerPhone.replace(/(\d{2})(\d{2})(\d{5})(\d{4})/, '+$1 ($2) $3-$4')}</span>)}
        </div>
        <button style={{ ...btnOutline, padding: '8px 14px', fontSize: 12, flexShrink: 0 }} onClick={onClose}>✕ Fechar</button>
      </div>

      {isMobile ? (
        <>
          {/* Abas Produtos | Carrinho */}
          <div style={{ display: 'flex', background: C.s1, borderBottom: `1px solid ${C.brd}`, flexShrink: 0 }}>
            {[
              { id: 'produtos', label: '🔍 Produtos' },
              { id: 'carrinho', label: `🛒 Carrinho${cart.length ? ` (${cart.length})` : ''} — R$ ${total.toFixed(2)}` },
            ].map(t => (
              <button key={t.id} onClick={() => setMobileTab(t.id)}
                style={{ flex: 1, padding: '13px 6px', background: 'transparent', border: 'none',
                  borderBottom: mobileTab === t.id ? `2px solid ${C.gold}` : '2px solid transparent',
                  color: mobileTab === t.id ? C.gold : C.dim, fontSize: 13, fontWeight: 700, cursor: 'pointer',
                  fontFamily: 'inherit', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {t.label}
              </button>
            ))}
          </div>
          {mobileTab === 'produtos' ? searchSection : (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, background: C.s1 }}>
              {/* Itens + desconto + pagamento rolam juntos; só o total fica fixo embaixo */}
              <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', minHeight: 0 }}>
                {cartItemsList}
                {cart.length > 0 && (
                  <div style={{ padding: '0 8px 12px' }}>
                    {deliverySection}
                    {discountSection}
                    {couponSection}
                    {paymentSection}
                  </div>
                )}
              </div>
              <div style={{ padding: '10px 14px', paddingBottom: 'calc(10px + env(safe-area-inset-bottom))', borderTop: `1px solid ${C.brd}`, background: C.s2, flexShrink: 0 }}>
                {totalsSection}
              </div>
            </div>
          )}
        </>
      ) : (
        <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
          {searchSection}
          <div style={{ width: 320, display: 'flex', flexDirection: 'column', background: C.s1, flexShrink: 0 }}>
            <div style={{ padding: '10px 14px', borderBottom: `1px solid ${C.brd}`, fontWeight: 700, fontSize: 13, color: C.gold }}>
              🛒 Carrinho ({cart.length} {cart.length === 1 ? 'item' : 'itens'})
            </div>
            <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', minHeight: 0 }}>
              {cartItemsList}
            </div>
            <div style={{ padding: '10px 14px', borderTop: `1px solid ${C.brd}`, background: C.s2, flexShrink: 0 }}>
              {deliverySection}
              {discountSection}
              {couponSection}
              {paymentSection}
              {totalsSection}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Estilos
const inputStyle = { padding: '10px 14px', borderRadius: 8, border: '1px solid rgba(255,215,64,0.08)', background: '#18181C', color: '#EEEEF0', fontSize: 13, fontFamily: 'inherit', outline: 'none', width: '100%', marginBottom: 10, boxSizing: 'border-box' };
const btnGold = { padding: '12px 20px', borderRadius: 10, border: 'none', background: 'linear-gradient(135deg,#FFD740,#FF8F00)', color: '#0A0A0C', fontSize: 14, fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', width: '100%' };
const btnOutline = { padding: '6px 12px', borderRadius: 6, border: '1px solid rgba(255,215,64,0.15)', background: '#18181C', color: '#EEEEF0', cursor: 'pointer', fontSize: 11, fontFamily: 'inherit', fontWeight: 600 };
const btnMini = { padding: '2px 8px', borderRadius: 4, border: '1px solid rgba(255,215,64,0.15)', background: '#18181C', color: '#EEEEF0', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit', fontWeight: 700 };
