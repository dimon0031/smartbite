import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Engine, UserError } from '../src/engine.js';
import { Bot } from '../src/bot.js';
import { config } from '../src/config.js';
import { availableSlots, localParts } from '../src/time.js';
import { Payments, Telegram, ApiError } from '../src/api.js';
import { Worker } from '../src/worker.js';

function fixture(t, overrides = {}, path = ':memory:') {
  const c = { ...config({ ADMIN_IDS: '999', WORK_DAYS: '1,2,3,4,5,6,7', OPEN_TIME: '08:00', CLOSE_TIME: '18:00' }), ...overrides };
  let now = Date.parse('2026-12-11T08:00:00Z');
  const store = new Store(path), e = new Engine(store, c, () => now), bot = new Bot(e);
  const sent = [], tg = { send: async item => { sent.push(structuredClone(item)); } };
  const worker = new Worker(e, new Payments(c), tg);
  let update = 1;
  t.after(() => store.close());
  const f = { c, store, e, bot, worker, sent,
    read: () => store.read(), tx: fn => store.transaction(fn),
    advance: ms => { now += ms; }, setTime: value => { now = Date.parse(value); },
    slot: () => availableSlots(store.read(), c, now)[0],
    action: (data, user = 123, uid = update++) => bot.handle({ update_id: uid, callback_query: { id: String(uid), from: { id: user }, message: { chat: { id: user, type: 'private' } }, data } }),
    command: (text, user = 123) => bot.handle({ update_id: update++, message: { from: { id: user }, chat: { id: user, type: 'private' }, text } }),
    create: (ids = [1], user = 123, slot) => store.transaction(s => { for (const id of ids) e.cart(s, user, id, 1); return e.checkout(s, user, slot || f.slot()); }),
    pay: async id => { await worker.invoices(); store.transaction(s => { const p = s.payments.find(p => p.orderId === id && p.status !== 'success'); e.settle(s, p.id, { invoiceId: p.invoiceId, amount: p.amount, ccy: 980, status: 'success' }); }); },
  };
  return f;
}

test('44 inexpensive menu positions across six categories', t => {
  const f = fixture(t), p = f.read().products;
  assert.equal(p.length, 44); assert.equal(new Set(p.map(p => p.category)).size, 6);
  assert.ok(p.every(p => Number.isInteger(p.price) && p.price > 0 && p.price <= 6500 && p.stock > 0));
  assert.equal(p.filter(p => p.name.includes('Компот')).length, 2);
});
test('checkout reserves stock and does not expose unpaid order to kitchen', t => {
  const f = fixture(t), before = f.read().products[0].stock, o = f.create();
  assert.equal(f.read().products[0].stock, before - 1); assert.equal(o.status, 'pending');
  f.action('kitchen', 999);
  assert.ok(!f.read().outbox.at(-1).rows.flat().some(b => b.callback_data === `korder:${o.id}`));
  f.action(`korder:${o.id}`, 999); assert.match(f.read().outbox.at(-1).text, /Неоплачене/);
});
test('payment success admits order once, duplicate payment is idempotent', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  const state = f.read(), p = state.payments[0], count = state.outbox.length;
  f.tx(s => f.e.settle(s, p.id, { invoiceId: p.invoiceId, amount: p.amount, ccy: 980, status: 'success' }));
  assert.equal(f.read().orders[0].status, 'accepted'); assert.equal(f.read().outbox.length, count);
  assert.ok(state.outbox.some(x => x.chat === 999 && x.text.includes('Оплату підтверджено')));
});
test('wrong payment amount, currency or invoice never admits order', async t => {
  const f = fixture(t); f.create(); await f.worker.invoices(); const p = f.read().payments[0];
  for (const bad of [{ amount: p.amount + 1 }, { ccy: 840 }, { invoiceId: 'forged' }]) assert.throws(() => f.tx(s => f.e.settle(s, p.id, { invoiceId: p.invoiceId, amount: p.amount, ccy: 980, status: 'success', ...bad })), UserError);
  assert.equal(f.read().orders[0].status, 'pending');
});
test('last portion cannot be oversold and failed transaction rolls back', t => {
  const f = fixture(t); f.tx(s => { s.products[0].stock = 1; s.carts[123] = { 1: 1 }; s.carts[124] = { 1: 1 }; });
  f.tx(s => f.e.checkout(s, 123, f.slot()));
  assert.throws(() => f.tx(s => f.e.checkout(s, 124, f.slot())), UserError);
  assert.equal(f.read().orders.length, 1); assert.equal(f.read().products[0].stock, 0);
});
test('multi-item reservation rolls back all stock when one dish unavailable', t => {
  const f = fixture(t), before = f.read().products[0].stock;
  f.tx(s => { s.carts[123] = { 1: 1, 2: 1 }; s.products[1].stock = 0; });
  assert.throws(() => f.tx(s => f.e.checkout(s, 123, f.slot())), UserError);
  assert.equal(f.read().products[0].stock, before); assert.equal(f.read().orders.length, 0);
});
test('full five-minute window offers next slot, including pending reservations', t => {
  const f = fixture(t, { capacity: 1 }), slot = f.slot(); f.create([1], 123, slot);
  assert.equal(f.slot(), slot + 300000);
  assert.throws(() => f.create([1], 124, slot), UserError);
});
test('expired reservation releases stock and slot exactly once', t => {
  const f = fixture(t), before = f.read().products[0].stock; f.create();
  f.advance(301000); f.tx(s => f.e.expire(s)); f.tx(s => f.e.expire(s));
  assert.equal(f.read().products[0].stock, before); assert.equal(f.read().orders[0].status, 'expired');
});
test('late successful payment is refunded and never sent to kitchen', async t => {
  const f = fixture(t), o = f.create(); await f.worker.invoices(); f.advance(301000); await f.pay(o.id);
  assert.equal(f.read().orders[0].status, 'expired'); assert.equal(f.read().refunds[0].amount, o.total);
  assert.ok(!f.read().outbox.some(x => x.chat === 999));
});
test('student cancellation before cooking restores portions and refunds once', async t => {
  const f = fixture(t), before = f.read().products[0].stock, o = f.create(); await f.pay(o.id);
  f.tx(s => f.e.cancel(s, 123, o.id)); f.tx(s => f.e.cancel(s, 123, o.id));
  assert.equal(f.read().products[0].stock, before); assert.equal(f.read().refunds.length, 1);
  await f.worker.refunds(); assert.equal(f.read().refunds[0].status, 'success');
});
test('student cannot cancel cooking order; kitchen can fully refund it', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => f.e.transition(s, 999, o.id, 'cooking'));
  assert.throws(() => f.tx(s => f.e.cancel(s, 123, o.id)), UserError);
  f.tx(s => f.e.cancel(s, 999, o.id, true)); assert.equal(f.read().refunds[0].amount, o.total);
  assert.equal(f.read().products[0].stock, 29); // already being cooked, not returned to stock
});
test('status transitions enforced and ready notification contains pickup number', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  assert.throws(() => f.tx(s => f.e.transition(s, 999, o.id, 'ready')), UserError);
  for (const next of ['cooking','ready','issued']) f.tx(s => f.e.transition(s, 999, o.id, next));
  assert.equal(f.read().orders[0].status, 'issued'); assert.ok(f.read().outbox.some(x => x.text.includes('Назвіть №1')));
  assert.throws(() => f.tx(s => f.e.cancel(s, 999, o.id, true)), UserError);
});
test('non-admin cannot change kitchen state, stock or inspect another order', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  for (const action of [`status:${o.id}:cooking`, `korder:${o.id}`, 'visibility:1', 'pause', 'stock', 'refunds']) f.action(action, 124);
  f.command('/stock 1 999', 124); f.action(`order:${o.id}`, 124); f.action(`cancel:${o.id}:u`, 124);
  assert.equal(f.read().products[0].stock, 29); assert.equal(f.read().orders[0].status, 'accepted'); assert.equal(f.read().paused, false);
});
test('missing item hides dish and blocks status changes', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); const line = o.items[0].line;
  f.tx(s => f.e.missing(s, 999, o.id, line));
  assert.equal(f.read().products[0].active, false); assert.equal(f.read().products[0].stock, 0);
  assert.throws(() => f.tx(s => f.e.transition(s, 999, o.id, 'cooking')), UserError);
});
test('partial item refund removes only missing item', async t => {
  const f = fixture(t), o = f.create([1, 14]); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.removeItem(s, 123, o.id, o.items[0].line); });
  assert.equal(f.read().orders[0].total, 4500); assert.equal(f.read().orders[0].items.length, 1); assert.equal(f.read().refunds[0].amount, 4000);
});
test('refund for sole missing item cancels order', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.removeItem(s, 123, o.id, o.items[0].line); });
  assert.equal(f.read().orders[0].status, 'cancelled'); assert.equal(f.read().orders[0].total, 0);
});
test('cheaper replacement refunds difference and reserves new portions', async t => {
  const f = fixture(t), o = f.create([14]); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 1); });
  assert.equal(f.read().orders[0].total, 4000); assert.equal(f.read().refunds[0].amount, 500); assert.equal(f.read().products[0].stock, 29);
});
test('equal-price replacement does not create a payment or refund', async t => {
  const f = fixture(t), o = f.create([14]); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 5); });
  assert.equal(f.read().orders[0].total, 4500); assert.equal(f.read().payments.length, 1); assert.equal(f.read().refunds.length, 0);
});
test('more expensive replacement is not applied until top-up succeeds', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 14); });
  assert.equal(f.read().orders[0].items[0].productId, 1); assert.equal(f.read().payments[1].amount, 500);
  await f.pay(o.id); assert.equal(f.read().orders[0].items[0].productId, 14); assert.equal(f.read().orders[0].total, 4500);
});
test('top-up expiry releases replacement; late top-up refunded', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 14); });
  await f.worker.invoices(); f.advance(301000); f.tx(s => f.e.expire(s)); await f.pay(o.id);
  assert.equal(f.read().orders[0].hold, null); assert.equal(f.read().products[13].stock, 30); assert.equal(f.read().refunds[0].amount, 500);
});
test('full cancel after top-up refunds both captured payments without double refund', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 14); });
  await f.pay(o.id); f.tx(s => f.e.cancel(s, 123, o.id));
  assert.equal(f.read().refunds.reduce((v, r) => v + r.amount, 0), 4500);
});
test('full cancel after cheaper replacement refunds net balance only', async t => {
  const f = fixture(t), o = f.create([14]); await f.pay(o.id);
  f.tx(s => { f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 1); f.e.cancel(s, 123, o.id); });
  assert.equal(f.read().refunds.reduce((v, r) => v + r.amount, 0), 4500);
});
test('ready order replacement returns to cooking', async t => {
  const f = fixture(t), o = f.create([14]); await f.pay(o.id);
  f.tx(s => { f.e.transition(s, 999, o.id, 'cooking'); f.e.transition(s, 999, o.id, 'ready'); f.e.missing(s, 999, o.id, o.items[0].line); f.e.replace(s, 123, o.id, o.items[0].line, 1); });
  assert.equal(f.read().orders[0].status, 'cooking');
});
test('missing dish allows student full cancellation even during cooking', async t => {
  const f = fixture(t), o = f.create([1, 14]); await f.pay(o.id);
  f.tx(s => { f.e.transition(s, 999, o.id, 'cooking'); f.e.missing(s, 999, o.id, o.items[0].line); f.e.cancel(s, 123, o.id); });
  assert.equal(f.read().refunds[0].amount, o.total);
});
test('ready uncollected order at closing does not refund', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.tx(s => { f.e.transition(s, 999, o.id, 'cooking'); f.e.transition(s, 999, o.id, 'ready'); });
  f.setTime('2026-12-11T16:00:00Z'); f.tx(s => f.e.expire(s));
  assert.equal(f.read().orders[0].status, 'uncollected'); assert.equal(f.read().refunds.length, 0);
});
test('unfinished order at closing is fully refunded', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); f.setTime('2026-12-11T16:00:00Z'); f.tx(s => f.e.expire(s));
  assert.equal(f.read().orders[0].status, 'cancelled'); assert.equal(f.read().refunds[0].amount, o.total);
});
test('business hours, weekends and timezone are respected', t => {
  const f = fixture(t, { days: [1,2,3,4,5] });
  f.setTime('2026-12-11T05:00:00Z'); assert.equal(localParts(f.slot(), f.c.timezone).time, '08:00');
  f.setTime('2026-12-11T15:50:00Z'); assert.equal(f.slot(), undefined);
  f.setTime('2026-12-12T08:00:00Z'); assert.equal(f.slot(), undefined);
  assert.equal(localParts(Date.parse('2026-07-01T05:00:00Z'), 'Europe/Kyiv').time, '08:00');
});
test('duplicate Telegram update cannot increment cart twice', t => {
  const f = fixture(t); f.action('add:1', 123, 20); f.action('add:1', 123, 20);
  assert.equal(f.read().carts[123][1], 1);
});
test('full Telegram student flow, quote, payment and kitchen workflow', async t => {
  const f = fixture(t); f.command('/start'); f.action('menu:drink:0'); f.action('add:27'); f.action('add:14'); f.action('cart'); f.action('slots:0'); f.action(`preview:${f.slot()}`);
  const id = f.read().quotes[123].id;
  f.action(`checkout:${id}`); f.action(`checkout:${id}`); assert.equal(f.read().orders.length, 1);
  await f.worker.invoices(); f.action(`demo:${f.read().payments[0].id}`);
  f.action('kitchen', 999); f.action('korder:1', 999); f.action('status:1:cooking', 999); f.action('status:1:ready', 999); f.action('status:1:issued', 999);
  assert.equal(f.read().orders[0].status, 'issued'); assert.equal(f.read().products[26].stock, 49); assert.equal(f.read().products[13].stock, 29);
});
test('quote rejects changed price and changed basket before charging', t => {
  const f = fixture(t); f.action('add:1'); f.action(`preview:${f.slot()}`); const quote = f.read().quotes[123].id;
  f.command('/price 1 55', 999); f.action(`checkout:${quote}`);
  assert.equal(f.read().orders.length, 0); assert.match(f.read().outbox.at(-1).text, /ціни змінилися/);
  f.action(`preview:${f.slot()}`); const q2 = f.read().quotes[123].id; f.action('add:2'); f.action(`checkout:${q2}`); assert.equal(f.read().orders.length, 0);
});
test('all menu pages, kitchen pages and callbacks fit Telegram limits', t => {
  const f = fixture(t);
  for (let i = 0; i < 8; i++) { f.action(`menu:all:${i}`); f.action(`stock:${i}`, 999); }
  for (const category of ['soup','side','meat','salad','drink','bread']) f.action(`menu:${category}:0`);
  for (const m of f.read().outbox) { assert.ok(m.text.length < 4096); assert.ok(m.rows.flat().length <= 100); for (const b of m.rows.flat()) if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64); }
});
test('kitchen controls update stock, prices and availability; snapshot prices stay fixed', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id);
  f.command('/stock 1 50', 999); f.command('/price 1 49,50', 999); f.command('/hide 1', 999);
  assert.equal(f.read().products[0].stock, 50); assert.equal(f.read().products[0].price, 4950); assert.equal(f.read().products[0].active, false); assert.equal(f.read().orders[0].total, 4000);
  f.command('/show 1', 999); f.command('/dish Какао · 250 мл | 25 | 30', 999); assert.equal(f.read().products.length, 45);
  f.command('/stock 1 -1', 999); assert.equal(f.read().products[0].stock, 50);
});
test('paused kitchen prevents new reservations while existing orders can finish', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); f.action('pause', 999);
  assert.equal(f.slot(), undefined); assert.throws(() => f.create([2], 124), UserError);
  f.tx(s => f.e.transition(s, 999, o.id, 'cooking')); assert.equal(f.read().orders[0].status, 'cooking');
});
test('private chat identity is required and forwarded group callbacks are ignored', t => {
  const f = fixture(t); f.bot.handle({ update_id: 1, message: { chat: { id: -1, type: 'group' }, from: { id: 999 }, text: '/stock 1 999' } });
  assert.equal(f.read().products[0].stock, 30); assert.equal(f.read().outbox.length, 0);
});
test('customer cannot simulate a payment belonging to another user', async t => {
  const f = fixture(t); f.create(); await f.worker.invoices(); f.action(`demo:${f.read().payments[0].id}`, 124);
  assert.equal(f.read().orders[0].status, 'pending');
});
test('demo settlement callback is forbidden in real provider modes', async t => {
  const f = fixture(t); f.create(); await f.worker.invoices(); f.c.mode = 'mono_test'; f.action(`demo:${f.read().payments[0].id}`);
  assert.equal(f.read().orders[0].status, 'pending');
});
test('config fails closed for missing credentials and accidental live mode', () => {
  assert.throws(() => config({ PAYMENT_MODE: 'mono' }));
  assert.throws(() => config({ PAYMENT_MODE: 'mono', MONO_TOKEN: 'test' }));
  assert.throws(() => config({ SLOT_CAPACITY: '-1' })); assert.throws(() => config({ OPEN_TIME: '18:00', CLOSE_TIME: '08:00' }));
  assert.throws(() => config({ ADMIN_IDS: 'abc' }));
});
test('Telegram transport redacts token on network and API errors', async () => {
  const tg = new Telegram('secret-token', async () => { throw new Error('secret-token'); });
  await assert.rejects(tg.call('getMe'), error => !error.message.includes('secret-token'));
  const limited = new Telegram('secret-token', async () => ({ status: 429, json: async () => ({ ok: false, error_code: 429, parameters: { retry_after: 5 } }) }));
  await assert.rejects(limited.call('sendMessage'), error => error.code === 429 && error.retryAfter === 5);
});
test('monobank adapter uses kopiykas, UAH and stable refund extRef', async () => {
  const requests = [], c = { mode: 'mono_test', monoToken: 'test-only' };
  const p = new Payments(c, async (url, req) => { requests.push({ url, ...req }); return { ok: true, json: async () => ({ invoiceId: 'inv', pageUrl: 'https://pay.example/123' }) }; });
  await p.create({ id: 'payment', orderId: 1, amount: 4500, expires: Date.now() + 300000 });
  assert.equal(JSON.parse(requests[0].body).ccy, 980); assert.equal(JSON.parse(requests[0].body).amount, 4500);
  await p.refund({ id: 'stable-refund', amount: 500 }, { invoiceId: 'inv' }); assert.equal(JSON.parse(requests[1].body).extRef, 'stable-refund');
  await p.status({ invoiceId: 'inv' }); assert.equal(requests[2].method, 'GET');
});
test('payment provider failure releases reservation', async t => {
  const f = fixture(t); f.create(); await f.worker.invoices(); f.c.mode = 'mono_test';
  f.worker.payments = { status: async p => ({ invoiceId: p.invoiceId, status: 'failure' }) };
  await f.worker.paymentStatuses(); assert.equal(f.read().products[0].stock, 30); assert.equal(f.read().orders[0].status, 'expired');
});
test('ambiguous refund timeout is never blindly retried', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); f.tx(s => f.e.cancel(s, 123, o.id)); f.c.mode = 'mono_test';
  let calls = 0; f.worker.payments = { refund: async () => { calls++; throw new Error('timeout'); }, status: async () => ({ invoiceId: 'unknown', cancelList: [] }) };
  await f.worker.refunds(); f.advance(31000); await f.worker.refunds();
  assert.equal(calls, 1); assert.equal(f.read().refunds[0].status, 'review');
});
test('provider refund completes only on matching extRef, currency and amount', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); f.tx(s => f.e.cancel(s, 123, o.id)); f.c.mode = 'mono_test';
  const r = f.read().refunds[0], p = f.read().payments[0]; let amount = r.amount + 1;
  f.worker.payments = { refund: async () => ({ status: 'processing' }), status: async () => ({ invoiceId: p.invoiceId, cancelList: [{ extRef: r.id, status: 'success', amount, ccy: 980 }] }) };
  await f.worker.refunds(); f.advance(31000); await f.worker.refunds(); assert.notEqual(f.read().refunds[0].status, 'success');
  amount = r.amount; f.advance(31000); await f.worker.refunds(); assert.equal(f.read().refunds[0].status, 'success');
});
test('notification failure is durably retried, blocked recipient does not stop others', async t => {
  const f = fixture(t); f.command('/start'); f.command('/start', 999);
  f.worker.telegram = { send: async x => { if (x.chat === 123) throw new ApiError('Telegram', 403); f.sent.push(x); } };
  await f.worker.notifications(); assert.equal(f.read().outbox[0].dead, true); assert.equal(f.sent.length, 1);
});
test('restart recovery distinguishes safe invoice retry from uncertain refund', t => {
  const f = fixture(t); f.create(); f.tx(s => { s.payments[0].status = 'creating'; s.refunds.push({ id: 'r', orderId: 1, status: 'requested' }); });
  f.worker.recover(); assert.equal(f.read().payments[0].status, 'new'); assert.equal(f.read().refunds[0].status, 'review');
});
test('SQLite persists menu, carts, stock, orders and update dedup across connections', t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartbite-test-')), path = join(dir, 'test.sqlite');
  const f = fixture(t, {}, path); f.action('add:1', 123, 100); f.create([2], 124);
  const second = new Store(path);
  assert.equal(second.read().carts[123][1], 1); assert.equal(second.read().orders.length, 1); assert.equal(second.read().products[1].stock, 24); assert.ok(second.read().updates.includes(100)); second.close();
  // after() callbacks run in registration order, so the fixture closes first.
  t.after(() => { for (const name of readdirSync(dir)) unlinkSync(join(dir, name)); rmdirSync(dir); });
});

test('replacement buttons confirm price; changed replacement price requires new consent', async t => {
  const f = fixture(t), o = f.create(); await f.pay(o.id); const line = o.items[0].line;
  f.action(`missingconfirm:1:${line}`, 999); f.action(`missing:1:${line}`, 999);
  f.action(`replacements:1:${line}`); f.action(`replaceconfirm:1:${line}:14`);
  const callback = f.read().outbox.at(-1).rows[0][0].callback_data;
  f.command('/price 14 50', 999); f.action(callback);
  assert.equal(f.read().payments.length, 1); assert.match(f.read().outbox.at(-1).text, /Ціна заміни змінилася/);
  f.action(`replaceconfirm:1:${line}:14`); f.action(f.read().outbox.at(-1).rows[0][0].callback_data);
  await f.worker.invoices(); f.action(`demo:${f.read().payments[1].id}`);
  assert.equal(f.read().orders[0].total, 5000); assert.equal(f.read().orders[0].items[0].productId, 14);
});
test('invalid or occupied slot callbacks recover by offering available slots', t => {
  const f = fixture(t, { capacity: 1 }); f.action('add:1'); f.action('preview:NaN');
  assert.match(f.read().outbox.at(-1).text, /Час отримання/);
  const slot = f.slot(); f.action(`preview:${slot}`); const quote = f.read().quotes[123].id;
  f.create([2], 124, slot); f.action(`checkout:${quote}`);
  assert.equal(f.read().orders.length, 1); assert.match(f.read().outbox.at(-1).text, /Час отримання/);
  assert.ok(f.read().outbox.at(-1).rows.flat().some(b => b.callback_data === `preview:${slot + 300000}`));
});
test('notification retries preserve per-chat ordering', async t => {
  const f = fixture(t); f.command('/start'); f.command('/id'); let failed = false;
  f.worker.telegram = { send: async x => { if (!failed) { failed = true; throw new ApiError('Telegram', 429, 10); } f.sent.push(x); } };
  await f.worker.notifications(); await f.worker.notifications(); assert.equal(f.sent.length, 0);
  f.advance(11000); await f.worker.notifications(); assert.match(f.sent[0].text, /SmartBite/);
  f.advance(1200); await f.worker.notifications(); assert.match(f.sent[1].text, /Telegram ID/);
});

test('refreshing a cancelled order edits the same Telegram message before and after refund confirmation', async t => {
  const f = fixture(t);
  const order = f.create([7, 14]);
  await f.pay(order.id);
  f.tx(s => f.e.cancel(s, 123, order.id));
  f.tx(s => { s.outbox = []; });

  const calls = [];
  f.worker.telegram = new Telegram('test', async (url, request) => {
    const method = url.split('/').at(-1);
    const payload = JSON.parse(request.body);
    calls.push({ method, payload });
    const unchanged = method === 'editMessageText' && calls.slice(0, -1)
      .some(call => call.method === method && call.payload.text === payload.text);
    return Response.json(unchanged
      ? { ok: false, error_code: 400, description: 'Bad Request: message is not modified' }
      : { ok: true, result: { message_id: payload.message_id || 101 } });
  });
  function refresh(updateId) {
    f.bot.handle({
      update_id: updateId,
      callback_query: {
        from: { id: 123 }, data: 'order:1',
        message: { message_id: 42, text: 'Замовлення №1', chat: { id: 123, type: 'private' } },
      },
    });
  }
  refresh(70);
  await f.worker.notifications();
  await f.worker.refunds();
  refresh(71);
  refresh(72);
  for (let i = 0; i < 3; i++) {
    f.advance(1200);
    await f.worker.notifications();
  }
  assert.deepEqual(calls.map(c => c.method), ['editMessageText', 'sendMessage', 'editMessageText', 'editMessageText']);
  const edits = calls.filter(c => c.method === 'editMessageText');
  assert.ok(edits.every(c => c.payload.message_id === 42 && c.payload.chat_id === 123));
  assert.match(edits[0].payload.text, /73.00 грн — обробляється/);
  assert.match(edits[1].payload.text, /73.00 грн — підтверджено/);
  assert.deepEqual(edits[1].payload, edits[2].payload);
  assert.ok(f.read().outbox.every(m => m.sent && !m.dead));
  assert.equal(f.read().refunds.length, 1);
});

test('a student who also works in the kitchen gets one status notice with both actions', async t => {
  const f = fixture(t, { adminIds: [999, 456] });
  const order = f.create([1], 999);
  await f.pay(order.id);
  const notices = f.read().outbox.filter(m => m.text.includes('Оплату підтверджено'));
  assert.deepEqual(notices.map(m => m.chat), [999, 456]);
  assert.deepEqual(notices[0].rows.flat().map(b => b.callback_data), ['order:1', 'korder:1']);
  assert.deepEqual(notices[1].rows.flat().map(b => b.callback_data), ['korder:1']);
});
