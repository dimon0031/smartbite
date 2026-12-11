import { config } from '../src/config.js';
import { Store } from '../src/store.js';
import { Telegram } from '../src/api.js';
const c = config();
const db = new Store(c.dbPath); const s = db.read(); db.close();
console.log(JSON.stringify({ mode: c.mode, products: s.products.length, orders: s.orders.length, adminConfigured: !!(c.adminIds.length || s.admins.length), database: 'ok' }));
try {
  const tg = new Telegram(c.token), me = await tg.call('getMe'), webhook = await tg.call('getWebhookInfo');
  console.log(JSON.stringify({ telegram: 'ok', username: me.username, webhook: !!webhook.url }));
} catch (error) { console.log(JSON.stringify({ telegram: 'unavailable', code: error.code })); process.exitCode = 1; }
