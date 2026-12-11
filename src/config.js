import { resolve } from 'node:path';

export function config(env = process.env) {
  const integer = (key, fallback, min, max) => {
    const value = Number(env[key] || fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Некоректний ${key}`);
    return value;
  };
  const time = (key, fallback) => {
    const value = env[key] || fallback;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error(`Некоректний ${key}`);
    return value;
  };
  const c = {
    token: env.BOT_TOKEN || '', mode: env.PAYMENT_MODE || 'demo', monoToken: env.MONO_TOKEN || '',
    adminIds: (env.ADMIN_IDS || '').split(',').filter(Boolean).map(Number), setupCode: env.ADMIN_SETUP_CODE || '',
    dbPath: resolve(env.DB_PATH || './data/smartbite.sqlite'), timezone: env.TIMEZONE || 'Europe/Kyiv',
    open: time('OPEN_TIME', '08:00'), close: time('CLOSE_TIME', '18:00'),
    days: (env.WORK_DAYS || '1,2,3,4,5').split(',').map(Number),
    capacity: integer('SLOT_CAPACITY', 5, 1, 100), prepMinutes: integer('PREP_MINUTES', 10, 1, 120),
    paymentMinutes: integer('PAYMENT_MINUTES', 5, 1, 30), pollSeconds: integer('POLL_SECONDS', 20, 1, 50),
    support: env.SUPPORT_CONTACT || 'Зверніться до працівника їдальні',
  };
  new Intl.DateTimeFormat('uk-UA', { timeZone: c.timezone });
  if (!['demo', 'mono_test', 'mono'].includes(c.mode) || c.open >= c.close || c.days.some(d => !Number.isInteger(d) || d < 1 || d > 7) || c.adminIds.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Некоректні налаштування');
  if (c.mode !== 'demo' && !c.monoToken) throw new Error('Потрібен MONO_TOKEN');
  if (c.mode === 'mono' && (env.LIVE_PAYMENTS_CONFIRMED !== 'true' || env.REAL_MENU_CONFIRMED !== 'true' || !c.adminIds.length)) throw new Error('Для бойового режиму підтвердьте меню, оплати та ADMIN_IDS');
  return c;
}
