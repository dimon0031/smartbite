import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../src/config.js';
import { Store } from '../src/store.js';
const folder = resolve('data/backups'); mkdirSync(folder, { recursive: true });
const file = resolve(folder, `smartbite-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
const store = new Store(config().dbPath); store.db.prepare('VACUUM INTO ?').run(file); store.close();
console.log(`Резервну копію створено: ${file}`);
