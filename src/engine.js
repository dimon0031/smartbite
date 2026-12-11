import { randomUUID, timingSafeEqual } from 'node:crypto';
import { availableSlots, localParts, slotLabel } from './time.js';

export class UserError extends Error {}
export const money = n => `${(n / 100).toFixed(2)} грн`;
export const statuses = { pending: 'очікує оплати', accepted: 'прийнято', cooking: 'готується', ready: 'готове', issued: 'видано', cancelled: 'скасовано', expired: 'час оплати минув', uncollected: 'не забрано' };
export const button = (text, data) => ({ text, callback_data: data });
const requireThat = (ok, message) => { if (!ok) throw new UserError(message); };

export class Engine {
  constructor(store, config, clock = Date.now) { this.store = store; this.c = config; this.now = clock; }
  admins(s) { return [...new Set([...this.c.adminIds, ...s.admins])]; }
  admin(s, user) { requireThat(this.admins(s).includes(user), 'Ця дія доступна лише кухні. Ваш ID: ' + user); }
  order(s, id, user, kitchen = false) {
    const o = s.orders.find(o => o.id === Number(id));
    requireThat(o, 'Замовлення не знайдено.');
    if (kitchen) this.admin(s, user); else requireThat(o.user === user, 'Це замовлення іншого користувача.');
    return o;
  }
  emit(s, chat, text, rows = []) {
    const message = { id: randomUUID(), chat, text, rows, attempts: 0, nextAt: 0 };
    s.outbox.push(message);
    return message;
  }
  audit(s, user, action, orderId) { s.audit.push({ at: this.now(), user, action, orderId }); }
  notify(s, o, text, kitchen = true) {
    const staff = kitchen ? this.admins(s) : [];
    const kitchenButton = button('Відкрити на кухні', `korder:${o.id}`);
    const actions = [button('Переглянути', `order:${o.id}`)];
    if (staff.includes(o.user)) actions.push(kitchenButton);
    this.emit(s, o.user, `Замовлення №${o.id}\n${text}`, [actions]);
    for (const id of staff) {
      if (id !== o.user) this.emit(s, id, `№${o.id} · ${slotLabel(o.slot, this.c)}\n${text}`, [[kitchenButton]]);
    }
  }
  product(s, id) { const p = s.products.find(p => p.id === Number(id)); requireThat(p, 'Страву не знайдено.'); return p; }
  reserve(s, id, qty) {
    const p = this.product(s, id);
    requireThat(p.active && p.stock >= qty, `Недостатньо порцій: ${p.name}. Оновіть кошик.`);
    p.stock -= qty;
    return { line: randomUUID().slice(0, 8), productId: p.id, name: p.name, price: p.price, qty, missing: false };
  }
  release(s, item) { if (!item.missing) this.product(s, item.productId).stock += item.qty; }
  cart(s, user, productId, delta) {
    requireThat(!s.paused, 'Онлайн-замовлення тимчасово призупинено.');
    const p = this.product(s, productId);
    const cart = s.carts[user] ||= {};
    requireThat(delta < 0 || cart[p.id] || Object.keys(cart).length < 15, 'В одному кошику можна обрати до 15 різних страв.');
    const qty = (cart[p.id] || 0) + delta;
    requireThat(qty <= 20 && (delta < 0 || (p.active && p.stock >= qty)), 'Цієї кількості зараз немає в меню (максимум 20 порцій).');
    if (qty <= 0) delete cart[p.id]; else cart[p.id] = qty;
  }
  newPayment(s, o, amount, purpose) {
    requireThat(Number.isSafeInteger(amount) && amount > 0, 'Некоректна сума.');
    const p = { id: randomUUID(), orderId: o.id, user: o.user, amount, purpose, status: 'new', created: this.now(), expires: this.now() + this.c.paymentMinutes * 60000, mode: this.c.mode };
    s.payments.push(p);
    return p;
  }
  checkout(s, user, slot) {
    const existing = s.orders.find(o => o.user === user && o.status === 'pending');
    if (existing) return existing;
    requireThat(!s.paused, 'Онлайн-замовлення призупинено.');
    requireThat(availableSlots(s, this.c, this.now(), 300).includes(Number(slot)), 'Це вікно вже зайняте або час минув. Оберіть інше.');
    const cart = Object.entries(s.carts[user] || {});
    requireThat(cart.length, 'Кошик порожній.');
    const items = cart.map(([id, qty]) => this.reserve(s, id, qty));
    const o = { id: s.nextOrder++, user, slot: Number(slot), status: 'pending', items, total: items.reduce((v, i) => v + i.price * i.qty, 0), created: this.now(), expires: this.now() + this.c.paymentMinutes * 60000, mode: this.c.mode };
    s.orders.push(o);
    o.paymentId = this.newPayment(s, o, o.total, 'order').id;
    s.carts[user] = {};
    this.audit(s, user, 'checkout', o.id);
    return o;
  }
  queueRefund(s, o, amount, reason) {
    let left = amount;
    for (const p of s.payments.filter(p => p.orderId === o.id && p.status === 'success')) {
      const allocated = s.refunds.filter(r => r.paymentId === p.id).reduce((n, r) => n + r.amount, 0);
      const value = Math.min(left, p.amount - allocated);
      if (value > 0) {
        s.refunds.push({ id: randomUUID(), orderId: o.id, paymentId: p.id, amount: value, reason, status: 'new', created: this.now() });
        left -= value;
      }
    }
    requireThat(left === 0, 'Недостатній оплачений залишок для повернення.');
    if (amount) this.emit(s, o.user, `№${o.id}: запит на повернення ${money(amount)} створено. Повідомимо після підтвердження платіжним сервісом.`);
  }
  refundable(s, o) {
    return s.payments.filter(p => p.orderId === o.id && p.status === 'success').reduce((n, p) => n + p.amount, 0) - s.refunds.filter(r => r.orderId === o.id).reduce((n, r) => n + r.amount, 0);
  }
  clearHold(s, o) {
    if (o.hold) { this.release(s, o.hold.item); o.hold = null; }
  }
  cancel(s, user, id, kitchen = false) {
    const o = this.order(s, id, user, kitchen);
    if (['cancelled','expired'].includes(o.status)) return;
    requireThat(!['issued','uncollected'].includes(o.status), 'Замовлення вже завершено.');
    requireThat(kitchen || ['pending','accepted'].includes(o.status) || o.items.some(i => i.missing), 'Скасування можливе лише до початку приготування.');
    if (['pending','accepted'].includes(o.status)) for (const item of o.items) this.release(s, item);
    this.clearHold(s, o);
    this.queueRefund(s, o, this.refundable(s, o), kitchen ? 'Їдальня не може виконати замовлення' : 'Скасовано студентом');
    const wasPaid = o.status !== 'pending';
    o.status = 'cancelled';
    this.audit(s, user, 'cancel', o.id);
    this.notify(s, o, 'Замовлення скасовано.', wasPaid);
  }
  transition(s, user, id, next) {
    const o = this.order(s, id, user, true);
    const allowed = { accepted: 'cooking', cooking: 'ready', ready: 'issued' };
    requireThat(allowed[o.status] === next, 'Цей перехід статусу вже недоступний. Оновіть замовлення.');
    requireThat(!o.items.some(i => i.missing) && !o.hold, 'Спочатку вирішіть питання відсутньої позиції.');
    o.status = next;
    this.audit(s, user, next, o.id);
    this.notify(s, o, next === 'ready' ? `✅ Готове! Назвіть №${o.id} на видачі.` : `Статус: ${statuses[next]}.`);
  }
  missing(s, user, id, line) {
    const o = this.order(s, id, user, true);
    requireThat(['accepted','cooking','ready'].includes(o.status) && !o.hold, 'Зараз цю дію виконати не можна.');
    const item = o.items.find(i => i.line === line);
    requireThat(item && !item.missing, 'Позицію вже позначено або видалено.');
    item.missing = true;
    const p = this.product(s, item.productId); p.active = false; p.stock = 0;
    this.audit(s, user, 'missing:' + line, o.id);
    this.notify(s, o, `Закінчилася позиція «${item.name}». Оберіть заміну, повернення за позицію або скасування всього замовлення.`);
  }
  missingItem(o, line) {
    requireThat(['accepted','cooking','ready'].includes(o.status) && !o.hold, 'Ця дія зараз недоступна.');
    const item = o.items.find(i => i.line === line);
    requireThat(item?.missing, 'Позиція вже вирішена.');
    return item;
  }
  removeItem(s, user, id, line) {
    const o = this.order(s, id, user); const item = this.missingItem(o, line);
    this.queueRefund(s, o, item.price * item.qty, 'Відсутня позиція');
    o.total -= item.price * item.qty;
    o.items = o.items.filter(i => i !== item);
    if (!o.items.length) o.status = 'cancelled';
    this.audit(s, user, 'item_refund:' + line, o.id);
    this.notify(s, o, `Позицію «${item.name}» видалено. Сума замовлення: ${money(o.total)}.`);
  }
  replace(s, user, id, line, productId) {
    const o = this.order(s, id, user); const old = this.missingItem(o, line);
    requireThat(old.productId !== Number(productId), 'Оберіть іншу страву.');
    const item = this.reserve(s, productId, old.qty);
    const difference = (item.price - old.price) * old.qty;
    o.hold = { line, item, difference };
    if (difference > 0) {
      const p = this.newPayment(s, o, difference, 'replacement'); o.hold.paymentId = p.id;
      this.emit(s, user, `Заміна: ${item.name} × ${item.qty}. Доплата ${money(difference)}. Після оплати кухня отримає оновлення.`);
    } else this.finishReplacement(s, o);
    this.audit(s, user, 'replace:' + line, o.id);
    return o;
  }
  finishReplacement(s, o) {
    const hold = o.hold;
    requireThat(hold, 'Немає активної заміни.');
    if (hold.difference < 0) this.queueRefund(s, o, -hold.difference, 'Різниця вартості заміни');
    o.items = o.items.map(i => i.line === hold.line ? hold.item : i);
    o.total += hold.difference;
    o.hold = null;
    // A newly substituted dish must be prepared even if the original order was ready.
    if (o.status === 'ready') o.status = 'cooking';
    this.notify(s, o, `Заміну підтверджено: ${hold.item.name}. Сума: ${money(o.total)}.`);
  }
  settle(s, paymentId, result) {
    const p = s.payments.find(p => p.id === paymentId);
    requireThat(p, 'Платіж не знайдено.');
    if (p.status === 'success') return;
    requireThat(result.invoiceId === p.invoiceId && result.amount === p.amount && result.ccy === 980, 'Сума або реквізити платежу не збігаються.');
    if (result.status !== 'success') return;
    p.status = 'success'; p.paidAt = this.now();
    const o = s.orders.find(o => o.id === p.orderId);
    if (p.purpose === 'order') {
      if (o.status !== 'pending' || this.now() > p.expires || this.now() > o.slot - this.c.prepMinutes * 60000) {
        if (o.status === 'pending') { for (const i of o.items) this.release(s, i); o.status = 'expired'; }
        this.queueRefund(s, o, p.amount, 'Оплата після завершення резерву');
      } else { o.status = 'accepted'; this.notify(s, o, `✅ Оплату підтверджено. Прийнято!\nВидача: ${slotLabel(o.slot, this.c)}\n${o.items.map(i => `${i.name} × ${i.qty}`).join('\n')}`); }
    } else if (o.hold?.paymentId === p.id && ['accepted','cooking','ready'].includes(o.status) && this.now() <= p.expires) this.finishReplacement(s, o);
    else {
      if (o.hold?.paymentId === p.id) this.clearHold(s, o);
      this.queueRefund(s, o, p.amount, 'Заміна вже неактуальна');
    }
  }
  expire(s) {
    const now = this.now(); const local = localParts(now, this.c.timezone);
    for (const o of s.orders) {
      if (o.status === 'pending' && now > o.expires) {
        for (const item of o.items) this.release(s, item);
        o.status = 'expired'; this.notify(s, o, 'Час оплати минув. Порції звільнено. Створіть нове замовлення.', false);
      }
      if (o.hold) {
        const p = s.payments.find(p => p.id === o.hold.paymentId);
        if (p && now > p.expires) { this.clearHold(s, o); this.notify(s, o, 'Час доплати минув. Оберіть заміну повторно або повернення за позицію.'); }
      }
      const day = localParts(o.slot, this.c.timezone).date;
      if (['accepted','cooking','ready'].includes(o.status) && (day < local.date || (day === local.date && local.time >= this.c.close))) {
        if (o.status !== 'ready' || o.items.some(i => i.missing) || o.hold) {
          this.clearHold(s, o);
          this.queueRefund(s, o, this.refundable(s, o), 'Їдальня не виконала до закриття');
          o.status = 'cancelled'; this.notify(s, o, 'Їдальня не виконала замовлення до закриття. Створено повне повернення.');
        } else { o.status = 'uncollected'; this.notify(s, o, 'Робочий день завершено. Готове замовлення не забрали; згідно з умовами гроші не повертаються.'); }
      }
    }
  }
  claim(s, user, value) {
    requireThat(!this.admins(s).length && this.c.setupCode.length >= 20, 'Початкове налаштування адміністратора недоступне.');
    const a = Buffer.from(value || ''); const b = Buffer.from(this.c.setupCode);
    requireThat(a.length === b.length && timingSafeEqual(a, b), 'Неправильний код.');
    s.admins.push(user); this.audit(s, user, 'admin_claim');
  }
}
