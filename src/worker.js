import { button, money } from './engine.js';

export class Worker {
  constructor(engine, payments, telegram) { this.e = engine; this.payments = payments; this.telegram = telegram; this.lastSent = new Map(); }
  mutate(fn) { return this.e.store.transaction(fn); }
  alert(s, text) { for (const id of this.e.admins(s)) this.e.emit(s, id, text, [[button('Кухня', 'kitchen')]]); }
  recover() {
    this.mutate(s => {
      // An invoice that crashed before being persisted was never delivered to a user.
      for (const p of s.payments) if (p.status === 'creating') p.status = 'new';
      for (const r of s.refunds) if (r.status === 'requested') { r.status = 'review'; this.alert(s, `№${r.orderId}: перевірте повернення ${r.id} після перезапуску. Повторний запит не надсилаємо.`); }
    });
  }
  async invoices() {
    const rows = this.e.store.read().payments.filter(p => p.status === 'new' && (!p.retryAt || p.retryAt <= this.e.now())).slice(0, 10);
    for (const row of rows) {
      if (this.e.now() >= row.expires) { this.mutate(s => { s.payments.find(p => p.id === row.id).status = 'expired'; }); continue; }
      this.mutate(s => { s.payments.find(p => p.id === row.id).status = 'creating'; });
      try {
        const result = await this.payments.create(row);
        this.mutate(s => {
          const p = s.payments.find(p => p.id === row.id); Object.assign(p, result, { status: 'pending' });
          const o = s.orders.find(o => o.id === p.orderId);
          if (this.e.now() >= p.expires || !['pending','accepted','cooking','ready'].includes(o.status)) return;
          const rows = p.mode === 'demo' ? [[button('🧪 Імітувати успішну оплату', `demo:${p.id}`)]] : [[{ text: `💳 Оплатити ${money(p.amount)}`, url: p.url }]];
          rows.push([button('Замовлення / перевірити статус', `order:${p.orderId}`)]);
          this.e.emit(s, p.user, `№${p.orderId} · ${p.purpose === 'replacement' ? 'Доплата за заміну' : 'Оплата замовлення'}\nСума: ${money(p.amount)}\n${p.mode === 'demo' ? 'Це імітація. Гроші не списуються, реальна їжа не готується.' : p.mode === 'mono_test' ? 'Тестовий платіж. Реальні гроші не списуються.' : 'Реквізити картки вводьте лише на захищеній сторінці банку.'}\nРезерв діє до ${new Intl.DateTimeFormat('uk-UA', { timeZone: this.e.c.timezone, hour: '2-digit', minute: '2-digit' }).format(p.expires)}.`, rows);
        });
      } catch {
        this.mutate(s => {
          const p = s.payments.find(p => p.id === row.id); p.status = 'new'; p.attempts = (p.attempts || 0) + 1; p.retryAt = this.e.now() + Math.min(60000, 5000 * 2 ** p.attempts);
          if (p.attempts === 2) this.e.emit(s, p.user, `№${p.orderId}: платіжний сервіс тимчасово недоступний. Повторимо автоматично; якщо час резерву спливе, порції звільняться.`);
        });
      }
    }
  }
  async paymentStatuses() {
    if (this.e.c.mode === 'demo') return;
    const rows = this.e.store.read().payments.filter(p => p.invoiceId && p.status === 'pending' && (!p.pollAt || p.pollAt <= this.e.now())).slice(0, 20);
    for (const row of rows) {
      this.mutate(s => { s.payments.find(p => p.id === row.id).pollAt = this.e.now() + 20000; });
      try {
        const result = await this.payments.status(row);
        this.mutate(s => {
          const p = s.payments.find(p => p.id === row.id);
          if (result.status === 'success') this.e.settle(s, p.id, result);
          else if (['failure','expired','reversed'].includes(result.status) && p.status !== 'success') {
            p.status = 'failed'; const o = s.orders.find(o => o.id === p.orderId);
            if (p.purpose === 'order' && o.status === 'pending') { for (const i of o.items) this.e.release(s, i); o.status = 'expired'; this.e.notify(s, o, 'Оплата не пройшла. Порції звільнено. Спробуйте нове замовлення.', false); }
            else if (o.hold?.paymentId === p.id) { this.e.clearHold(s, o); this.e.notify(s, o, 'Доплата не пройшла. Оберіть заміну або повернення повторно.'); }
          }
        });
      } catch {
        this.mutate(s => { const p = s.payments.find(p => p.id === row.id); p.pollAt = this.e.now() + 60000; p.errors = (p.errors || 0) + 1; if (p.errors === 5) this.alert(s, `№${p.orderId}: не вдалося підтвердити платіж. Перевірте кабінет банку. Кухня не отримає непідтверджене замовлення.`); });
      }
    }
  }
  refundDone(s, id) {
    const r = s.refunds.find(r => r.id === id);
    if (r.status === 'success') return;
    r.status = 'success'; r.completed = this.e.now();
    const o = s.orders.find(o => o.id === r.orderId);
    this.e.emit(s, o.user, `№${o.id}: ${this.e.c.mode === 'demo' ? '🧪 тестове повернення' : 'повернення'} ${money(r.amount)} підтверджено${this.e.c.mode === 'demo' ? '. Реальні гроші не переказувалися.' : ' платіжним сервісом. Строк зарахування залежить від банку.'}`);
  }
  async refunds() {
    for (const r of this.e.store.read().refunds.filter(r => r.status !== 'success' && (!r.pollAt || r.pollAt <= this.e.now())).slice(0, 20)) {
      if (this.e.c.mode === 'demo') { this.mutate(s => this.refundDone(s, r.id)); continue; }
      const p = this.e.store.read().payments.find(p => p.id === r.paymentId);
      if (r.status === 'new') {
        this.mutate(s => { s.refunds.find(x => x.id === r.id).status = 'requested'; });
        try { await this.payments.refund(r, p); this.mutate(s => { const x = s.refunds.find(x => x.id === r.id); x.status = 'processing'; x.pollAt = this.e.now() + 20000; }); }
        catch { this.mutate(s => { const x = s.refunds.find(x => x.id === r.id); x.status = 'review'; x.pollAt = this.e.now() + 20000; this.alert(s, `№${r.orderId}: повернення ${money(r.amount)} потребує перевірки в банку. extRef: ${r.id}. Автоматичного повторного списання немає.`); }); }
      } else {
        this.mutate(s => { s.refunds.find(x => x.id === r.id).pollAt = this.e.now() + 30000; });
        try {
          const result = await this.payments.status(p);
          const cancellation = result.cancelList?.find(x => x.extRef === r.id);
          this.mutate(s => {
            if (result.invoiceId !== p.invoiceId) return;
            const current = s.refunds.find(x => x.id === r.id);
            if (cancellation?.status === 'success' && cancellation.amount === r.amount && cancellation.ccy === 980) this.refundDone(s, r.id);
            else if ((cancellation?.status === 'failure' || this.e.now() - r.created > 15 * 60000) && current.status !== 'review') { current.status = 'review'; this.alert(s, `№${r.orderId}: повернення ${r.id} ще не підтверджено. Перевірте кабінет банку.`); }
          });
        } catch { /* The durable refund remains pending for reconciliation. */ }
      }
    }
  }
  async notifications() {
    const seen = new Set();
    const rows = this.e.store.read().outbox.filter(x => {
      if (x.sent || x.dead || seen.has(x.chat)) return false;
      seen.add(x.chat);
      return x.nextAt <= this.e.now();
    }).slice(0, 25);
    for (const row of rows) {
      if (this.e.now() - (this.lastSent.get(row.chat) || 0) < 1100) continue;
      try {
        await this.telegram.send(row); this.lastSent.set(row.chat, this.e.now());
        this.mutate(s => { s.outbox.find(x => x.id === row.id).sent = this.e.now(); });
      } catch (error) {
        this.mutate(s => {
          const x = s.outbox.find(x => x.id === row.id); x.attempts++;
          x.nextAt = this.e.now() + Math.max((error.retryAfter || 0) * 1000, Math.min(300000, 2000 * 2 ** Math.min(x.attempts, 7)));
          if ([400,403].includes(error.code)) x.dead = true;
        });
      }
    }
    this.mutate(s => { s.outbox = s.outbox.filter(x => !x.sent || x.sent > this.e.now() - 7 * 86400000); });
  }
  async tick(canNotify = true) {
    this.mutate(s => this.e.expire(s));
    await this.invoices(); await this.paymentStatuses(); await this.refunds();
    if (canNotify) await this.notifications();
  }
}
