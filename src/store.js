import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { seedProducts } from './menu.js';

export function initialState() {
  return { version: 1, nextOrder: 1, nextProduct: seedProducts().length + 1, products: seedProducts(), carts: {}, orders: [], payments: [], refunds: [], outbox: [], updates: [], admins: [], audit: [], offset: 0, paused: false };
}

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);');
    this.db.prepare('INSERT OR IGNORE INTO app_state VALUES (1, ?)').run(JSON.stringify(initialState()));
  }
  read() { return JSON.parse(this.db.prepare('SELECT value FROM app_state WHERE id=1').get().value); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.read();
      const result = fn(state);
      if (result?.then) throw new Error('Transaction must be synchronous');
      this.db.prepare('UPDATE app_state SET value=? WHERE id=1').run(JSON.stringify(state));
      this.db.exec('COMMIT');
      return result;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { this.db.close(); }
}
