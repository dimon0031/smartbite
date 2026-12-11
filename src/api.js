export class ApiError extends Error {
  constructor(service, code, retryAfter = 0) { super(`${service}: ${code}`); this.code = code; this.retryAfter = retryAfter; }
}
export class Telegram {
  constructor(token, fetcher = fetch) { this.token = token; this.fetch = fetcher; }
  async call(method, payload = {}, timeout = 60000) {
    let response;
    try {
      response = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeout) });
    } catch { throw new ApiError('Telegram', 'NETWORK'); }
    let body; try { body = await response.json(); } catch { throw new ApiError('Telegram', response.status); }
    if (method === 'editMessageText' && body.error_code === 400 && /message is not modified/i.test(body.description)) return true;
    if (!body.ok) throw new ApiError('Telegram', body.error_code || response.status, body.parameters?.retry_after || 0);
    return body.result;
  }
  send(item) {
    const payload = { chat_id: item.chat, text: item.text };
    if (item.rows.length || item.editMessageId) payload.reply_markup = { inline_keyboard: item.rows };
    if (item.editMessageId) return this.call('editMessageText', { ...payload, message_id: item.editMessageId });
    return this.call('sendMessage', payload);
  }
}

export class Payments {
  constructor(c, fetcher = fetch) { this.c = c; this.fetch = fetcher; }
  async request(path, body) {
    let response;
    try { response = await this.fetch(`https://api.monobank.ua/api/merchant/${path}`, { method: body ? 'POST' : 'GET', headers: { 'X-Token': this.c.monoToken, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) }); }
    catch { throw new ApiError('Monobank', 'NETWORK'); }
    if (!response.ok) throw new ApiError('Monobank', response.status);
    try { return await response.json(); } catch { throw new ApiError('Monobank', 'INVALID_RESPONSE'); }
  }
  async create(p) {
    if (this.c.mode === 'demo') return { invoiceId: `demo-${p.id}` };
    const result = await this.request('invoice/create', { amount: p.amount, ccy: 980, validity: Math.max(60, Math.floor((p.expires - Date.now()) / 1000)), paymentType: 'debit', merchantPaymInfo: { reference: p.id, destination: `SmartBite №${p.orderId}${p.purpose === 'replacement' ? ' — доплата за заміну' : ''}` } });
    if (!result.invoiceId || !result.pageUrl || !/^https:\/\//.test(result.pageUrl)) throw new ApiError('Monobank', 'INVALID_RESPONSE');
    return { invoiceId: result.invoiceId, url: result.pageUrl };
  }
  status(p) { return this.request(`invoice/status?invoiceId=${encodeURIComponent(p.invoiceId)}`); }
  refund(r, p) { return this.request('invoice/cancel', { invoiceId: p.invoiceId, amount: r.amount, extRef: r.id }); }
}
