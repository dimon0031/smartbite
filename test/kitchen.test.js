import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Store } from '../src/store.js';
import { Bot } from '../src/bot.js';
import { Engine } from '../src/engine.js';
import { config } from '../src/config.js';
import { kitchenHandler } from '../src/kitchen.js';
import { availableSlots } from '../src/time.js';

function setup(t) {
  const c = config({ ADMIN_IDS:'999' }), s = new Store(':memory:');
  t.after(() => s.close());
  const e = new Engine(s, c, () => Date.parse('2026-12-11T08:00:00Z'));
  const bot = new Bot(e);
  let updateId = 0;
  function student(value, callback = false) {
    const message = { chat:{ id:12,type:'private' }, from:{id:12}, text:value, message_id:77 };
    bot.handle(callback ? {update_id:++updateId, callback_query:{ from:message.from, message, data:value }} :
      {update_id:++updateId, message});
    return s.read().outbox.at(-1);
  }
  function order(user, paid) {
    return s.transaction(state => {
      e.cart(state, user, 1, 1);
      const placed = e.checkout(state, user, availableSlots(state, c, e.now(), 1)[0]);
      if (paid) {
        const payment = state.payments.at(-1);
        payment.invoiceId = 'demo-' + placed.id;
        e.settle(state, payment.id, {invoiceId:payment.invoiceId, amount:payment.amount, ccy:980, status:'success'});
      }
      return placed;
    });
  }
  return { e, s, student, order };
}
async function server(t, engine) {
  const http = createServer(kitchenHandler(engine, () => ({status:'starting_or_degraded'})));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => new Promise(resolve => http.close(resolve)));
  const origin = 'http://127.0.0.1:' + http.address().port, url = origin + '/api/kitchen';
  return {
    origin, view:async () => (await fetch(url)).json(),
    post:body => fetch(url, {method:'POST', headers:{Origin:origin,'Content-Type':'application/json'}, body:JSON.stringify(body)}),
  };
}

test('student reaches every available pilot dish from its category and adds without leaving the list', t => {
  const {student, s} = setup(t);
  const menus = student('/start').rows.flat().filter(b => b.callback_data.startsWith('menu:'));
  assert.equal(menus.length, 6);
  const offered = menus.flatMap(b => student(b.callback_data, true).rows.flat().map(b => b.callback_data))
    .filter(x => x.startsWith('pick:'));
  assert.equal(new Set(offered).size, 44);
  const result = student('Компот');
  assert.equal(result.rows.flat().filter(b => b.callback_data.startsWith('pick:')).length, 2);
  const picked = student(result.rows[0][0].callback_data, true);
  assert.equal(picked.editMessageId, 77);
  assert.match(picked.text, /Компот/);
  assert.match(picked.rows.flat().find(b => b.callback_data === 'cart').text, /15.00 грн/);
  student(picked.rows[0][1].callback_data, true);
  assert.deepEqual(s.read().carts[12], {});
  s.transaction(state => { state.products.find(p => p.id === 27).stock = 0; });
  assert.equal(student('КОМПОТ').rows.flat().filter(b => b.callback_data.startsWith('pick:')).length, 1);
});

test('web kitchen sees paid orders offline, can fulfil exactly once and notifies student', async t => {
  const {s, e, order} = setup(t), api = await server(t, e);
  order(12, false); const paid = order(13, true);
  const initial = await api.view();
  assert.equal(initial.telegramOnline, false);
  assert.deepEqual(initial.orders.map(o => o.id), [paid.id]);
  assert.ok(!Object.hasOwn(initial.orders[0], 'user'));
  assert.equal(initial.products.length, 44);
  for (const [previousStatus,status] of [['accepted','cooking'], ['cooking','ready'], ['ready','issued']]) {
    const cmd = {action:'transition', id:paid.id, previousStatus, status};
    assert.equal((await api.post(cmd)).status, 200);
    assert.equal((await api.post(cmd)).status, 409);
  }
  assert.equal((await api.view()).orders[0].status, 'issued');
  assert.equal(s.read().outbox.filter(m => m.chat === 13 && m.text.includes('Назвіть №')).length, 1);
});
test('web and Telegram share missing dishes, refunds and available stock', async t => {
  const {e,s,order,student} = setup(t), api = await server(t,e), o = order(12, true);
  assert.equal((await api.post({action:'missing', id:o.id, previousStatus:'accepted', line:o.items[0].line})).status, 200);
  assert.match(student('борщ').text, /не знайдено/);
  assert.equal((await api.post({action:'transition',id:o.id,previousStatus:'accepted',status:'cooking'})).status,409);
  const details = student('order:' + o.id, true);
  assert.ok(details.rows.flat().some(b => b.callback_data.startsWith('replacements:')));
  assert.equal((await api.post({action:'cancel',id:o.id,previousStatus:'accepted'})).status,200);
  assert.equal(s.read().refunds.length,1);
  assert.equal((await api.view()).orders.length,0);
});
test('stock editor rejects a stale count after a student reserves and leaves unrelated fields intact', async t => {
  const {e,order} = setup(t), api = await server(t,e);
  const before = (await api.view()).products[0];
  order(12, false);
  assert.equal((await api.post({action:'product',id:before.id, stock:51, previous:{stock:before.stock}})).status,409);
  assert.equal((await api.post({action:'product',id:before.id, price:3550,previous:{price:before.price}})).status,200);
  const after = (await api.view()).products[0];
  assert.equal(after.stock, before.stock - 1);
  assert.equal(after.price, 3550);
  assert.equal((await api.post({action:'product',id:after.id,stock:0,previous:{stock:after.stock}})).status,200);
});
