const BASE = '/api';
const getToken = () => localStorage.getItem('dblack_chat_token');
const setToken = (t) => localStorage.setItem('dblack_chat_token', t);
const clearToken = () => localStorage.removeItem('dblack_chat_token');

async function request(path, options = {}) {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 401) { clearToken(); window.location.reload(); return; }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Erro de rede' }));
    throw new Error(err.error || 'Erro na requisição');
  }
  return res.json();
}

// Comprime a imagem NO NAVEGADOR antes do upload (máx 1280px, JPEG 85%).
// A foto crua do celular tem 3-8MB e o upload da loja é o gargalo do envio —
// o servidor recomprime com sharp de qualquer jeito, então nada se perde.
async function compressImage(file) {
  if (!file?.type?.startsWith('image/') || file.type === 'image/gif' || file.size < 300 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    const blob = await new Promise((rs) => canvas.toBlob(rs, 'image/jpeg', 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], (file.name || 'foto').replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch { return file; } // formato que o navegador não decodifica (ex.: HEIC) segue original
}

// Monta URL de mídia com token de autenticação (para <img>, <audio>, <a> que precisam acessar /media/)
function mediaUrl(url) {
  if (!url) return url;
  if (!url.startsWith('/media/')) return url;
  const token = getToken();
  return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

const api = {
  // Auth
  login: async (email, password) => {
    const data = await request('/auth/login', { method: 'POST', body: { email, password } });
    if (data?.token) setToken(data.token);
    return data;
  },
  me: async () => {
    if (!getToken()) return null;
    const res = await fetch(`${BASE}/auth/me`, { headers: { Authorization: `Bearer ${getToken()}` } });
    if (!res.ok) { clearToken(); return null; }
    return res.json();
  },
  logout: () => clearToken(),
  getToken,

  // Lives (painel do moderador da sala de live)
  getLiveSessions: () => request('/live/sessions'),
  createLiveSession: (title) => request('/live/sessions', { method: 'POST', body: { title } }),
  activateLiveSession: (id) => request(`/live/sessions/${id}/activate`, { method: 'POST' }),
  closeLiveSession: (id) => request(`/live/sessions/${id}/close`, { method: 'POST' }),
  addLiveItem: (id, item) => request(`/live/sessions/${id}/items`, { method: 'POST', body: item }),
  setLiveItemStage: (itemId, on) => request(`/live/items/${itemId}/stage`, { method: 'POST', body: { on } }),
  getLiveBoard: (id) => request(`/live/sessions/${id}/board`),
  uploadLiveItemPhoto: async (itemId, file) => {
    const fd = new FormData();
    fd.append('photo', file);
    const res = await fetch(`${BASE}/live/items/${itemId}/photo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}` },
      body: fd,
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Erro ao enviar foto');
    return res.json();
  },

  // Users
  getUsers: () => request('/users'),
  createUser: (data) => request('/users', { method: 'POST', body: data }),
  updateUser: (id, data) => request(`/users/${id}`, { method: 'PUT', body: data }),
  deleteUser: (id) => request(`/users/${id}`, { method: 'DELETE' }),

  // Conversations
  getConversations: () => request('/conversations'),
  acceptConversation: (id) => request(`/conversations/${id}/accept`, { method: 'POST' }),
  finishConversation: (id) => request(`/conversations/${id}/finish`, { method: 'POST' }),
  transferConversation: (id) => request(`/conversations/${id}/transfer`, { method: 'POST' }),
  markUnread: (id) => request(`/conversations/${id}/mark-unread`, { method: 'POST' }),
  startPaymentTimer: (id, minutes) => request(`/conversations/${id}/payment-timer`, { method: 'POST', body: { minutes } }),
  cancelPaymentTimer: (id) => request(`/conversations/${id}/payment-timer`, { method: 'DELETE' }),
  searchConversations: (q) => request('/conversations/search?q=' + encodeURIComponent(q)),

  // Messages
  getMessages: (convId) => request(`/messages/${convId}`),
  sendMessage: (data) => request('/messages/send', { method: 'POST', body: data }),
  sendReengageTemplate: (conversationId) => request('/messages/send-template', { method: 'POST', body: { conversation_id: conversationId } }),
  deleteMessage: (id) => request(`/messages/${id}`, { method: 'DELETE' }),
  sendAudio: async (conversationId, blob) => {
    const token = getToken();
    const form = new FormData();
    const ext = blob.type.includes('webm') ? 'webm' : 'ogg';
    form.append('audio', blob, `audio.${ext}`);
    form.append('conversation_id', conversationId);
    const res = await fetch(`${BASE}/messages/send-audio`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) throw new Error('Erro ao enviar áudio');
    return res.json();
  },
  sendFile: async (conversationId, file) => {
    const token = getToken();
    const form = new FormData();
    form.append('file', file);
    form.append('conversation_id', conversationId);
    const res = await fetch(`${BASE}/messages/send-file`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) throw new Error('Erro ao enviar arquivo');
    return res.json();
  },
  sendImage: async (conversationId, file, caption) => {
    const token = getToken();
    const form = new FormData();
    form.append('image', await compressImage(file));
    form.append('conversation_id', conversationId);
    if (caption) form.append('caption', caption);
    const res = await fetch(`${BASE}/messages/send-image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) throw new Error('Erro ao enviar imagem');
    return res.json();
  },
  forwardImage: (messageId, targetConversationId) => request('/messages/forward-image', { method: 'POST', body: { message_id: messageId, target_conversation_id: targetConversationId } }),
  // onProgress(pct 0-100) acompanha só o UPLOAD; depois o servidor ainda converte
  // (ffmpeg) e sobe pra Meta — por isso o painel mostra "processando" após 100%.
  sendVideo: (conversationId, file, caption, onProgress) => new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('video', file);
    form.append('conversation_id', conversationId);
    if (caption) form.append('caption', caption);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE}/messages/send-video`);
    xhr.setRequestHeader('Authorization', `Bearer ${getToken()}`);
    xhr.timeout = 10 * 60 * 1000;
    if (xhr.upload && onProgress) xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100)); };
    xhr.onload = () => {
      let j = {};
      try { j = JSON.parse(xhr.responseText || '{}'); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(j);
      else reject(new Error(j.error || `Erro ao enviar vídeo (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Erro de rede ao enviar vídeo'));
    xhr.ontimeout = () => reject(new Error('Tempo esgotado no envio do vídeo'));
    xhr.send(form);
  }),

  // WhatsApp
  getWhatsAppStatus: () => request('/whatsapp/status'),
  reconnectWhatsApp: () => request('/whatsapp/reconnect', { method: 'POST' }),
  pairWhatsApp: (phone) => request('/whatsapp/pair', { method: 'POST', body: { phone } }),

  // Quick Replies
  getQuickReplies: () => request('/quick-replies'),
  createQuickReply: async (data, imageFile) => {
    if (!imageFile) return request('/quick-replies', { method: 'POST', body: data });
    const token = getToken();
    const form = new FormData();
    form.append('label', data.label);
    form.append('text', data.text);
    form.append('category', data.category || 'geral');
    form.append('image', imageFile);
    const res = await fetch(`${BASE}/quick-replies`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return res.json();
  },
  updateQuickReply: async (id, data, imageFile) => {
    if (!imageFile && !data.remove_image) return request(`/quick-replies/${id}`, { method: 'PUT', body: data });
    const token = getToken();
    const form = new FormData();
    form.append('label', data.label);
    form.append('text', data.text);
    form.append('category', data.category || 'geral');
    if (data.remove_image) form.append('remove_image', 'true');
    if (imageFile) form.append('image', imageFile);
    const res = await fetch(`${BASE}/quick-replies/${id}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: form });
    return res.json();
  },
  deleteQuickReply: (id) => request(`/quick-replies/${id}`, { method: 'DELETE' }),

  // Settings
  getSettings: () => request('/settings'),
  updateSettings: (data) => request('/settings', { method: 'PUT', body: data }),

  // AI Agents
  getAIAgents: () => request('/ai-agents'),
  createAIAgent: (data) => request('/ai-agents', { method: 'POST', body: data }),
  updateAIAgent: (id, data) => request(`/ai-agents/${id}`, { method: 'PUT', body: data }),
  deleteAIAgent: (id) => request(`/ai-agents/${id}`, { method: 'DELETE' }),

  // Dashboard & Reports
  getDashboard: () => request('/dashboard'),
  getReports: (from, to) => request(`/reports?from=${from}&to=${to}`),

  // Contacts (do Chat)
  getContacts: () => request('/contacts'),
  // Customers (do ERP)
  getCustomers: (q) => request(`/erp/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`),

  // Phone
  updateRealPhone: (convId, realPhone) => request(`/conversations/${convId}/real-phone`, { method: 'PUT', body: { real_phone: realPhone } }),

  // Tags
  getConvTags: (convId) => request(`/conversations/${convId}/tags`),
  addConvTag: (convId, data) => request(`/conversations/${convId}/tags`, { method: 'POST', body: data }),
  removeConvTag: (convId, tagId) => request(`/conversations/${convId}/tags/${tagId}`, { method: 'DELETE' }),

  // Histórico e busca
  getConvHistory: (phone) => request(`/conversations/history/${phone}`),
  searchMessages: (q) => request(`/messages/search?q=${encodeURIComponent(q)}`),

  // Fila inteligente
  autoAssign: (convId) => request(`/conversations/${convId}/auto-assign`, { method: 'POST' }),

  // Métricas IA
  getAIMetrics: () => request('/ai-metrics'),

  // Promoção
  getPromoItems: () => request('/promo-items'),
  addPromoItem: (data) => request('/promo-items', { method: 'POST', body: data }),
  updatePromoItem: (id, data) => request(`/promo-items/${id}`, { method: 'PUT', body: data }),
  deletePromoItem: (id) => request(`/promo-items/${id}`, { method: 'DELETE' }),
  getPromoPhotos: (promoItemId) => request(`/promo-items/${promoItemId}/photos`),
  addPromoPhoto: (promoItemId, data) => request(`/promo-items/${promoItemId}/photos`, { method: 'POST', body: data }),
  updatePromoPhoto: (photoId, data) => request(`/promo-photos/${photoId}`, { method: 'PUT', body: data }),
  deletePromoPhoto: (photoId) => request(`/promo-photos/${photoId}`, { method: 'DELETE' }),
  getPromoStock: (promoItemId) => request(`/promo-items/${promoItemId}/stock`),
  addPromoStock: (promoItemId, data) => request(`/promo-items/${promoItemId}/stock`, { method: 'POST', body: data }),
  updatePromoStock: (stockId, data) => request(`/promo-stock/${stockId}`, { method: 'PUT', body: data }),
  deletePromoStock: (stockId) => request(`/promo-stock/${stockId}`, { method: 'DELETE' }),

  // ERP — Vendas
  searchProducts: (q) => request(`/erp/products?q=${encodeURIComponent(q)}`),
  getProductStock: (id) => request(`/erp/products/${id}/stock`),
  getStores: () => request('/erp/stores'),
  findCustomer: (phone) => request(`/erp/customer/${phone}`),
  getCustomerDetails: (phone) => request(`/erp/customer-details/${phone}`),
  createSale: (data) => request('/erp/sales', { method: 'POST', body: data }),
  checkCoupon: (data) => request('/erp/coupon-check', { method: 'POST', body: data }),
  getSiteLink: (sku) => request('/erp/site-link/' + encodeURIComponent(sku)),
  getPromoLeve4: () => request('/erp/promo-leve4'),
  getDiscountLimit: () => request('/erp/discount-limit'),
  requestDiscountAuth: (data) => request('/erp/discount-auth', { method: 'POST', body: data }),
  getDiscountAuth: (id) => request(`/erp/discount-auth/${id}`),
  cancelDiscountAuth: (id) => request(`/erp/discount-auth/${id}/cancel`, { method: 'POST' }),
  cbStart: (convId) => request(`/cb/start/${convId}`, { method: 'POST' }),
};

export { mediaUrl };
export default api;
