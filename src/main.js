import { mkdirSync, openSync, writeFileSync, readFileSync, unlinkSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import { Bot } from './bot.js';
import { Telegram, Payments } from './api.js';
import { Worker } from './worker.js';

const c = config();
if (!c.token) throw new Error('Додайте BOT_TOKEN у .env');
mkdirSync(dirname(c.dbPath), { recursive: true });
const lockPath = `${c.dbPath}.lock`;
try {
  const oldPid = Number(readFileSync(lockPath, 'utf8'));
  let alive = true; try { process.kill(oldPid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
  if (alive) throw new Error('SmartBite вже запущено. Зупиніть попередній процес.');
  unlinkSync(lockPath);
} catch (e) { if (e.code !== 'ENOENT') throw e; }
const lock = openSync(lockPath, 'wx'); writeFileSync(lock, String(process.pid)); closeSync(lock);
process.on('exit', () => { try { if (Number(readFileSync(lockPath, 'utf8')) === process.pid) unlinkSync(lockPath); } catch {} });

const store = new Store(c.dbPath), e = new Engine(store, c), bot = new Bot(e), tg = new Telegram(c.token), worker = new Worker(e, new Payments(c), tg);
if (store.read().payments.some(p => p.mode !== c.mode)) throw new Error('При зміні платіжного режиму використайте окремий DB_PATH.');
let running = true, lastPoll = 0, lastWorker = 0, pollFailures = 0;
const log = (event, code) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...(code ? { code } : {}) }));
const health = createServer((req, res) => {
  if (req.url !== '/health') { res.writeHead(404).end(); return; }
  const healthy = running && Date.now() - lastPoll < 90000 && Date.now() - lastWorker < 120000;
  res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ status: healthy ? 'ok' : 'starting_or_degraded', mode: c.mode, lastPoll, lastWorker }));
});
health.on('error', () => log('health_port_unavailable'));
health.listen(Number(process.env.HEALTH_PORT || 8787), '127.0.0.1');
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { running = false; health.close(); log('stopping'); });

async function connectTelegram() {
  const me = await tg.call('getMe');
  const webhook = await tg.call('getWebhookInfo');
  if (webhook.url) throw new Error('Для цього бота вже налаштований webhook. Вимкніть його перед локальним запуском.');
  await tg.call('setMyCommands', { commands: [
    { command: 'start', description: 'Меню SmartBite' }, { command: 'cart', description: 'Мій кошик' },
    { command: 'orders', description: 'Мої замовлення' }, { command: 'kitchen', description: 'Панель працівника кухні' },
    { command: 'help', description: 'Умови та підтримка' }, { command: 'id', description: 'Мій Telegram ID' },
  ] });
  await tg.call('setMyDescription', { description: c.mode === 'demo' ? 'SmartBite — тест попереднього замовлення їжі без черги. Оберіть страви, час видачі та спробуйте тестову оплату. Це пілот: реальні гроші не списуються, їжа не готується.' : 'SmartBite — попереднє замовлення їжі без черги. Меню, зручний час видачі та сповіщення про готовність.' });
  return me;
}

try {
  let me;
  while (running && !me) {
    try {
      me = await connectTelegram();
    } catch (error) {
      if (error.code !== 'NETWORK' && error.code !== 429 && !(error.code >= 500)) throw error;
      log('telegram_connect_retry', error.code);
      await sleep(Math.max(5000, (error.retryAfter || 0) * 1000));
    }
  }
  if (!me) throw new Error('Зупинено під час підключення');
  worker.recover(); log('started', `@${me.username} / ${c.mode}`);
  const background = (async () => {
    while (running) {
      try { await worker.tick(); lastWorker = Date.now(); } catch { log('worker_retry'); }
      await sleep(1200);
    }
  })();
  while (running) {
    try {
      const updates = await tg.call('getUpdates', { offset: store.read().offset, timeout: c.pollSeconds, allowed_updates: ['message','callback_query'] });
      lastPoll = Date.now(); pollFailures = 0;
      for (const update of updates) {
        if (update.callback_query) tg.call('answerCallbackQuery', { callback_query_id: update.callback_query.id }, 5000).catch(() => {});
        bot.handle(update);
        store.transaction(s => { s.offset = Math.max(s.offset, update.update_id + 1); });
      }
    } catch (error) {
      log('poll_retry', error.code || 'INTERNAL');
      if ([401,409].includes(error.code)) { running = false; process.exitCode = 1; }
      else await sleep(Math.min(30000, 1000 * 2 ** Math.min(++pollFailures, 5)));
    }
  }
  await background;
} catch (error) { log('startup_failed', error.code || error.message); process.exitCode = 1; }
finally { running = false; health.close(); store.close(); }
