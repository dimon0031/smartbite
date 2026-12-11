import { config } from '../src/config.js';
import { Store } from '../src/store.js';
const id = Number(process.argv[2]);
if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Використання: npm run admin -- TELEGRAM_ID');
const store = new Store(config().dbPath);
store.transaction(s => { if (!s.admins.includes(id)) s.admins.push(id); });
store.close(); console.log(`Доступ кухні надано ID ${id}.`);
