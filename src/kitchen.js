import { readFileSync } from 'node:fs';
import { UserError } from './engine.js';
import { categories } from './menu.js';
import { localParts } from './time.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/kitchen', ['index.html', 'text/html']],
  ['/kitchen.css', ['kitchen.css', 'text/css']],
  ['/kitchen.js', ['kitchen.js', 'text/javascript']],
].map(([url, [file, mime]]) => [url, { mime, body: readFileSync(new URL('../web/' + file, import.meta.url)) }]));
const activeStatuses = new Set(['accepted', 'cooking', 'ready']);

function stateForKitchen(engine, state) {
  const now = engine.now();
  const zone = engine.c.timezone;
  const today = localParts(now, zone).date;
  const orders = state.orders.filter(o => activeStatuses.has(o.status) ||
    (o.status === 'issued' && localParts(o.slot, zone).date === today))
    .sort((a, b) => a.slot - b.slot || a.id - b.id)
    .map(o => ({
      id: o.id, status: o.status, time: localParts(o.slot, zone).time,
      slot: o.slot, total: o.total, waitingForPayment: Boolean(o.hold),
      items: o.items.map(({ name, qty, line, missing }) => ({ name, qty, line, missing })),
    }));
  return { orders, products: state.products, categories, paused: state.paused, mode: engine.c.mode, timezone: zone };
}

function applyAction(engine, state, input) {
  const actor = engine.admins(state)[0];
  if (!actor) throw new UserError('Додайте працівника кухні до ADMIN_IDS.');
  if (input.action === 'product') {
    const product = engine.product(state, input.id);
    for (const field of ['stock', 'price', 'active']) {
      if (input[field] === undefined) continue;
      if (input.previous?.[field] !== product[field]) throw new UserError('Дані страви змінилися. Відкрийте її ще раз.');
      const value = input[field];
      const valid = field === 'active' ? typeof value === 'boolean' :
        Number.isSafeInteger(value) && (field === 'stock' ? value >= 0 && value <= 100000 : value >= 1 && value <= 10000000);
      if (!valid) throw new UserError('Перевірте ціну та кількість порцій.');
      product[field] = value;
    }
    engine.audit(state, actor, 'web:product:' + product.id);
    return;
  }
  if (input.action === 'pause' && typeof input.paused === 'boolean') {
    state.paused = input.paused;
    engine.audit(state, actor, 'web:paused:' + input.paused);
    return;
  }
  const order = engine.order(state, input.id, actor, true);
  if (!activeStatuses.has(order.status) || order.status !== input.previousStatus) throw new UserError('Статус замовлення вже змінився. Перегляньте чергу.');
  switch (input.action) {
    case 'transition': return engine.transition(state, actor, order.id, input.status);
    case 'missing': return engine.missing(state, actor, order.id, input.line);
    case 'cancel': return engine.cancel(state, actor, order.id, true);
    default: throw new UserError('Невідома дія.');
  }
}

export function kitchenHandler(engine, health) {
  return async function handle(req, res) {
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const port = req.socket.localPort;
    const host = req.headers.host;
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(host)) return json(403, { error: 'Лише локальний доступ.' });
    try {
      if (req.method === 'GET') {
        if (req.url === '/health') {
          const result = health();
          return json(result.status === 'ok' ? 200 : 503, result);
        }
        if (req.url === '/api/kitchen') return json(200, {
          ...stateForKitchen(engine, engine.store.read()), telegramOnline: health().status === 'ok',
        });
        const asset = assets.get(req.url);
        if (asset) {
          res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' });
          return res.end(asset.body);
        }
      }
      if (req.method !== 'POST' || req.url !== '/api/kitchen') return json(404, { error: 'Не знайдено.' });
      if (req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') return json(403, { error: 'Відкрийте панель на ноутбуці кухні.' });
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return json(413, { error: 'Забагато даних.' });
      }
      let input;
      try { input = JSON.parse(body); } catch { return json(400, { error: 'Некоректний запит.' }); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return json(400, { error: 'Некоректний запит.' });
      // Expiry persists even if the attempted action is rejected.
      engine.store.transaction(s => engine.expire(s));
      engine.store.transaction(s => applyAction(engine, s, input));
      return json(200, { ok: true });
    } catch (error) {
      return json(error instanceof UserError ? 409 : 500, { error: error instanceof UserError ? error.message : 'Не вдалося виконати дію.' });
    }
  };
}
