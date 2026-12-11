import { UserError, button as b, money, statuses } from './engine.js';
import { availableSlots, slotLabel } from './time.js';
import { categories } from './menu.js';
import { randomUUID } from 'node:crypto';

export class Bot {
  constructor(engine) { this.e = engine; }
  send(s, user, text, rows = []) { return this.e.emit(s, user, text, rows); }
  home(s, user, category = 'all') {
    const c = this.e.c;
    if (Object.hasOwn(categories, category)) return this.dishes(s, user, category);
    const slots = availableSlots(s, c, this.e.now(), 1);
    const rows = [];
    for (const [key, name] of Object.entries(categories)) {
      if (!rows.length || rows.at(-1).length === 2) rows.push([]);
      rows.at(-1).push(b(name, 'menu:' + key));
    }
    rows.push([b('🔎 Знайти страву', 'search'), this.cartButton(s, user)], [b('Мої замовлення', 'orders'), b('Допомога', 'help')]);
    if (this.e.admins(s).includes(user)) rows.push([b('Кухня', 'kitchen')]);
    const pickup = slots.length ? 'Найближча видача ' + slotLabel(slots[0], c) + ' · приблизно ' + Math.ceil((slots[0] - this.e.now()) / 60000) + ' хв.' : 'Сьогодні вільних вікон немає.';
    const mode = c.mode === 'mono' ? '' : '🧪 Тестове меню · без списання коштів\n';
    return this.send(s, user, mode + '🍽 SmartBite\n' + (s.paused ? 'Прийом замовлень призупинено.' : pickup) + '\n\nОбери категорію або напиши назву страви.', rows);
  }
  cartButton(s, user) {
    const entries = Object.entries(s.carts[user] || {});
    const count = entries.reduce((sum, [, qty]) => sum + qty, 0);
    const total = entries.reduce((sum, [id, qty]) => sum + this.e.product(s, id).price * qty, 0);
    return b(count ? '🛒 ' + count + ' порц. · ' + money(total) : '🛒 Кошик', 'cart');
  }
  dishes(s, user, section, page = 0) {
    const searching = section === 'find';
    const query = searching ? s.searchTerms?.[user] || '' : '';
    const normalize = text => text.toLocaleLowerCase('uk').replace(/[’ʼ'`]/g, '');
    const words = normalize(query).split(/\s+/);
    const dishes = s.products.filter(p => p.active && p.stock > 0 && (searching
      ? query && words.every(word => normalize(p.name).includes(word)) : p.category === section));
    // All pilot categories fit on one screen. Keep larger custom menus within Telegram's keyboard limit.
    const size = 15;
    page = Math.min(Math.max(0, Number(page) || 0), Math.max(0, Math.ceil(dishes.length / size) - 1));
    const rows = dishes.slice(page * size, (page + 1) * size).map(p => {
      const qty = s.carts[user]?.[p.id] || 0;
      const args = [p.id, section, page].join(':');
      const label = p.name.split(' · ')[0] + ' · ' + (p.price / 100) + ' грн';
      return [b((qty ? qty + ' × ' : '＋ ') + label, 'pick:' + args), ...(qty ? [b('−1', 'less:' + args)] : [])];
    });
    if (dishes.length > size) {
      const navigation = [];
      if (page) navigation.push(b('←', 'browse:' + section + ':' + (page - 1)));
      if ((page + 1) * size < dishes.length) navigation.push(b('Далі →', 'browse:' + section + ':' + (page + 1)));
      rows.push(navigation);
    }
    rows.push([b('← Категорії', 'menu'), this.cartButton(s, user)]);
    const title = searching ? '🔎 «' + query + '»' : categories[section];
    return this.send(s, user, title + '\n' + (dishes.length ? 'Натисни на страву, щоб додати порцію.' : 'Доступних страв не знайдено. Спробуй іншу назву або категорію.'), rows);
  }
  cart(s, user) {
    const cart = Object.entries(s.carts[user] || {}).map(([id, qty]) => ({ ...this.e.product(s, id), qty }));
    const total = cart.reduce((v, p) => v + p.qty * p.price, 0);
    return this.send(s, user, `🛒 Кошик\n\n${cart.map(p => `${p.name} × ${p.qty} = ${money(p.qty * p.price)}${!p.active || p.stock < p.qty ? ' ⚠️ недостатньо порцій' : ''}`).join('\n') || 'Поки порожньо.'}\n\nРазом: ${money(total)}\nЦіну та наявність перевіримо перед оплатою.`,
      [...cart.map(p => [b(`− ${p.name.slice(0, 24)}`, `sub:${p.id}`), b(`＋ (${p.qty})`, `add:${p.id}`)]), ...(cart.length ? [[b('Обрати час видачі', 'slots:0')], [b('Очистити кошик', 'clear')]] : []), [b('← Меню', 'menu')]]);
  }
  slots(s, user, after = 0) {
    const slots = availableSlots(s, this.e.c, this.e.now(), 12, Number(after));
    return this.send(s, user, '🕒 Час отримання\n«Зараз» — найближче вільне вікно з урахуванням оплати та приготування. Якщо вікно заповнене, показуємо наступне. Час орієнтовний.\n' + (slots.length ? '' : 'Сьогодні немає доступних вікон.'),
      [...(slots.length ? [[b(`Зараз · ${slotLabel(slots[0], this.e.c)}`, `preview:${slots[0]}`)]] : []), ...slots.map(t => [b(slotLabel(t, this.e.c), `preview:${t}`)]), ...(slots.length === 12 ? [[b('Пізніший час →', `slots:${slots.at(-1) + 300000}`)]] : []), [b('← Кошик', 'cart')]]);
  }
  preview(s, user, slot) {
    if (!availableSlots(s, this.e.c, this.e.now(), 300).includes(Number(slot))) return this.slots(s, user);
    const cart = Object.entries(s.carts[user] || {}).map(([id, qty]) => ({ ...this.e.product(s, id), qty }));
    if (!cart.length) throw new UserError('Кошик порожній.');
    const total = cart.reduce((v, p) => v + p.qty * p.price, 0);
    const quote = { id: randomUUID().slice(0, 12), slot: Number(slot), signature: JSON.stringify(cart.map(p => [p.id, p.qty, p.price])), expires: this.e.now() + 10 * 60000 };
    (s.quotes ||= {})[user] = quote;
    return this.send(s, user, `Підтвердження замовлення\n${cart.map(p => `${p.name} × ${p.qty} · ${money(p.price * p.qty)}`).join('\n')}\nРазом: ${money(total)}\nВидача: ${slotLabel(Number(slot), this.e.c)}\n\n${this.terms()}\n\nНатискаючи кнопку нижче, ви погоджуєтесь з умовами. На оплату — ${this.e.c.paymentMinutes} хв.`, [[b(this.e.c.mode === 'demo' ? 'Погоджуюсь · тестове замовлення' : `Погоджуюсь · оплатити ${money(total)}`, `checkout:${quote.id}`)], [b('← Змінити час', 'slots:0')]]);
  }
  terms() {
    return `Скасування з поверненням — до початку приготування. Якщо страва закінчиться: заміна з доплатою/поверненням різниці, повернення за позицію або скасування всього замовлення. Якщо їдальня не виконає замовлення — повне повернення. Готове замовлення, не забране до ${this.e.c.close}, не відшкодовується. Повернення підтверджує банк; зарахування може бути не миттєвим.`;
  }
  orders(s, user, page = 0, kitchen = false) {
    if (kitchen) this.e.admin(s, user);
    const all = s.orders.filter(o => kitchen ? ['accepted','cooking','ready'].includes(o.status) : o.user === user).sort((a, z) => kitchen ? a.slot - z.slot : z.id - a.id);
    const list = all.slice(page * 8, (page + 1) * 8);
    return this.send(s, user, `${kitchen ? '👩‍🍳 Замовлення кухні' : '🧾 Мої замовлення'}\n${all.length ? `Усього: ${all.length}` : 'Поки немає замовлень.'}`, [
      ...list.map(o => [b(`№${o.id} · ${statuses[o.status]} · ${slotLabel(o.slot, this.e.c)}${o.items.some(i => i.missing) ? ' ⚠️' : ''}`, `${kitchen ? 'korder' : 'order'}:${o.id}`)]),
      ...(page > 0 ? [[b('← Попередні', `${kitchen ? 'kitchen' : 'orders'}:${page - 1}`)]] : []),
      ...(all.length > (page + 1) * 8 ? [[b('Наступні →', `${kitchen ? 'kitchen' : 'orders'}:${page + 1}`)]] : []),
      ...(kitchen ? [[b('Страви / залишки', 'stock')], [b(s.paused ? 'Відновити замовлення' : 'Призупинити замовлення', 'pause')], [b('Повернення', 'refunds')]] : []), [b('Оновити', kitchen ? 'kitchen' : 'orders'), b('Меню', 'menu')],
    ]);
  }
  order(s, user, id, kitchen = false) {
    const o = this.e.order(s, id, user, kitchen);
    if (kitchen && ['pending','expired'].includes(o.status)) throw new UserError('Неоплачене замовлення недоступне кухні.');
    const rows = [];
    const missing = o.items.filter(i => i.missing);
    const p = s.payments.find(p => p.id === (o.hold?.paymentId || o.paymentId));
    if (kitchen) {
      const next = { accepted: ['🔥 Готується', 'cooking'], cooking: ['✅ Готове', 'ready'], ready: ['📦 Видано', 'issued'] }[o.status];
      if (next && !missing.length && !o.hold) rows.push([b(next[0], `status:${id}:${next[1]}`)]);
      if (['accepted','cooking','ready'].includes(o.status)) {
        if (!o.hold) rows.push(...o.items.filter(i => !i.missing).map(i => [b(`Немає: ${i.name}`, `missingconfirm:${id}:${i.line}`)]));
        rows.push([b('Їдальня не може виконати → повернення', `cancelconfirm:${id}:k`)]);
      }
    } else {
      if (p && p.status !== 'success' && (o.status === 'pending' || o.hold)) {
        if (p.url) rows.push([{ text: `💳 ${p.purpose === 'replacement' ? 'Доплатити' : 'Оплатити'} ${money(p.amount)}`, url: p.url }]);
        if (p.mode === 'demo' && p.invoiceId) rows.push([b('🧪 Імітувати успішну оплату', `demo:${p.id}`)]);
        rows.push([b('Перевірити оплату', `check:${p.id}`)]);
      }
      if (!o.hold && ['accepted','cooking','ready'].includes(o.status)) for (const i of missing) rows.push([b(`Замінити: ${i.name}`, `replacements:${id}:${i.line}`)], [b(`Повернути ${money(i.price * i.qty)} за позицію`, `removeconfirm:${id}:${i.line}`)]);
      if (['pending','accepted'].includes(o.status) || (missing.length && ['cooking','ready'].includes(o.status))) rows.push([b('Скасувати все замовлення', `cancelconfirm:${id}:u`)]);
    }
    rows.push([b('Оновити', `${kitchen ? 'korder' : 'order'}:${id}`), b('До списку', kitchen ? 'kitchen' : 'orders')]);
    const refunds = s.refunds.filter(r => r.orderId === o.id);
    return this.send(s, user, `${o.mode !== 'mono' ? '🧪 ТЕСТОВЕ ЗАМОВЛЕННЯ\n' : ''}№${o.id} · ${statuses[o.status]}\nВидача: ${slotLabel(o.slot, this.e.c)}\n\n${o.items.map(i => `${i.missing ? '⚠️ НЕМАЄ: ' : ''}${i.name} × ${i.qty} · ${money(i.price * i.qty)}`).join('\n')}\n\nРазом: ${money(o.total)}${o.hold ? '\n⏳ Очікуємо доплату за заміну.' : ''}${o.status === 'pending' ? '\nРахунок готується або очікує оплати. Кухня отримає замовлення після підтвердження.' : ''}${refunds.length ? '\nПовернення: ' + refunds.map(r => `${money(r.amount)} — ${r.status === 'success' ? 'підтверджено' : r.status === 'review' ? 'потребує перевірки кухнею' : 'обробляється'}`).join('; ') : ''}`, rows);
  }
  stock(s, user, page = 0) {
    this.e.admin(s, user);
    const products = s.products.slice(page * 8, (page + 1) * 8);
    return this.send(s, user, `Меню кухні · сторінка ${page + 1}\n${products.map(p => `ID ${p.id}: ${p.name} · ${money(p.price)} · ${p.stock} порцій · ${p.active ? 'видно' : 'приховано'}`).join('\n')}\n\nКоманди:\n/stock ID КІЛЬКІСТЬ — встановити вільний залишок\n/price ID ЦІНА_ГРН\n/dish Назва | Ціна_грн | Порції\n/hide ID та /show ID\nЗалишок — додаткові порції для нових замовлень, без уже зарезервованих.`, [...products.map(p => [b(`${p.active ? 'Приховати' : 'Показати'} ${p.name}`, `visibility:${p.id}`)]), ...(page > 0 ? [[b('← Попередні', `stock:${page - 1}`)]] : []), ...(s.products.length > (page + 1) * 8 ? [[b('Наступні →', `stock:${page + 1}`)]] : []), [b('Кухня', 'kitchen')]]);
  }
  refunds(s, user) {
    this.e.admin(s, user);
    const rows = s.refunds.filter(r => r.status !== 'success');
    return this.send(s, user, `Повернення, що очікують підтвердження: ${rows.length}\n${rows.slice(-20).map(r => `№${r.orderId} · ${money(r.amount)} · ${r.status}\nКод: ${r.id}`).join('\n')}\nСтатус review: перевірте операцію в кабінеті банку. Бот продовжує звіряти її за кодом extRef; повторно гроші автоматично не списує.\n/support — контакт підтримки`, [[b('Оновити', 'refunds'), b('Кухня', 'kitchen')]]);
  }
  route(s, user, data) {
    const [action, id, value, extra, expectedPrice] = data.split(':');
    switch (action) {
      case 'menu': return this.home(s, user, id || 'all');
      case 'search': return this.send(s, user, '🔎 Напиши назву страви або її частину, наприклад «компот».', [[b('← Категорії', 'menu')]]);
      case 'pick':
      case 'less':
        this.e.cart(s, user, id, action === 'pick' ? 1 : -1);
        return this.dishes(s, user, value, extra);
      case 'browse': return this.dishes(s, user, id, value);
      case 'help': return this.send(s, user, `${this.terms()}\n\nПідтримка: ${this.e.c.support}\n/id — ваш Telegram ID\n/privacy — дані та приватність`, [[b('Меню', 'menu')]]);
      case 'add': this.e.cart(s, user, id, 1); return this.cart(s, user);
      case 'sub': this.e.cart(s, user, id, -1); return this.cart(s, user);
      case 'clear': s.carts[user] = {}; return this.cart(s, user);
      case 'cart': return this.cart(s, user);
      case 'slots': return this.slots(s, user, id || 0);
      case 'preview': return this.preview(s, user, id);
      case 'checkout': {
        const existing = s.orders.find(o => o.user === user && o.quoteId === id);
        if (existing) return this.order(s, user, existing.id);
        const quote = s.quotes?.[user];
        const cart = Object.entries(s.carts[user] || {}).map(([key, qty]) => [Number(key), qty, this.e.product(s, key).price]);
        if (!quote || quote.id !== id || quote.expires < this.e.now() || quote.signature !== JSON.stringify(cart)) throw new UserError('Кошик або ціни змінилися. Перегляньте кошик та підтвердьте суму повторно.');
        if (!availableSlots(s, this.e.c, this.e.now(), 300).includes(quote.slot)) return this.slots(s, user);
        const o = this.e.checkout(s, user, quote.slot); o.quoteId = id; delete s.quotes[user]; return this.order(s, user, o.id);
      }
      case 'orders': return this.orders(s, user, Number(id) || 0);
      case 'order': return this.order(s, user, id);
      case 'kitchen': return this.orders(s, user, Number(id) || 0, true);
      case 'korder': return this.order(s, user, id, true);
      case 'status': this.e.transition(s, user, id, value); return this.order(s, user, id, true);
      case 'missingconfirm': this.e.order(s, id, user, true); return this.send(s, user, 'Позначити позицію відсутньою? Її буде приховано в меню, студент отримає вибір заміни або повернення.', [[b('Так, позиції немає', `missing:${id}:${value}`)], [b('Назад', `korder:${id}`)]]);
      case 'missing': this.e.missing(s, user, id, value); return this.order(s, user, id, true);
      case 'cancelconfirm': this.e.order(s, id, user, value === 'k'); return this.send(s, user, 'Скасувати все замовлення та створити повернення всіх сплачених коштів?', [[b('Так, скасувати', `cancel:${id}:${value}`)], [b('Залишити', `${value === 'k' ? 'korder' : 'order'}:${id}`)]]);
      case 'cancel': this.e.cancel(s, user, id, value === 'k'); return this.order(s, user, id, value === 'k');
      case 'removeconfirm': this.e.order(s, id, user); return this.send(s, user, 'Видалити відсутню позицію і повернути її вартість?', [[b('Так, повернути', `remove:${id}:${value}`)], [b('Назад', `order:${id}`)]]);
      case 'remove': this.e.removeItem(s, user, id, value); return this.order(s, user, id);
      case 'replacements': {
        const o = this.e.order(s, id, user); const item = this.e.missingItem(o, value);
        return this.send(s, user, `Заміна ${item.qty} порцій «${item.name}». Зміна суми показана на кнопці.`, [...s.products.filter(p => p.active && p.stock >= item.qty && p.id !== item.productId).map(p => { const d = (p.price - item.price) * item.qty; return [b(`${p.name} · ${d > 0 ? 'доплата ' : d < 0 ? 'повернення ' : ''}${money(Math.abs(d))}`, `replaceconfirm:${id}:${value}:${p.id}`)]; }), [b('Назад', `order:${id}`)]]);
      }
      case 'replaceconfirm': {
        const o = this.e.order(s, id, user); const old = this.e.missingItem(o, value); const p = this.e.product(s, extra);
        const d = (p.price - old.price) * old.qty;
        return this.send(s, user, `Замінити на «${p.name}» × ${old.qty}?\n${d > 0 ? 'Доплата' : d < 0 ? 'Повернення різниці' : 'Без зміни суми'}: ${money(Math.abs(d))}`, [[b('Підтвердити заміну', `replace:${id}:${value}:${extra}:${p.price}`)], [b('Назад', `order:${id}`)]]);
      }
      case 'replace':
        if (this.e.product(s, extra).price !== Number(expectedPrice)) throw new UserError('Ціна заміни змінилася. Оберіть заміну й підтвердьте суму повторно.');
        this.e.replace(s, user, id, value, extra); return this.order(s, user, id);
      case 'demo': {
        const p = s.payments.find(p => p.id === id && p.user === user);
        if (this.e.c.mode !== 'demo' || p?.mode !== 'demo' || !p.invoiceId) throw new UserError('Тестова оплата недоступна.');
        this.e.settle(s, p.id, { invoiceId: p.invoiceId, amount: p.amount, ccy: 980, status: 'success' }); return this.order(s, user, p.orderId);
      }
      case 'check': {
        const p = s.payments.find(p => p.id === id && p.user === user);
        if (!p) throw new UserError('Платіж не знайдено.');
        if (!p.lastManualCheck || this.e.now() - p.lastManualCheck > 15000) { p.pollAt = 0; p.lastManualCheck = this.e.now(); }
        this.send(s, user, 'Перевіряємо стан у платіжному сервісі. Після підтвердження бот надішле повідомлення.'); return this.order(s, user, p.orderId);
      }
      case 'stock': return this.stock(s, user, Math.max(0, Number(id) || 0));
      case 'visibility': { this.e.admin(s, user); const p = this.e.product(s, id); p.active = !p.active; this.e.audit(s, user, `visibility:${id}:${p.active}`); return this.stock(s, user); }
      case 'pause': this.e.admin(s, user); s.paused = !s.paused; this.e.audit(s, user, `paused:${s.paused}`); return this.orders(s, user, 0, true);
      case 'refunds': return this.refunds(s, user);
      default: throw new UserError('Кнопка застаріла. Відкрийте /start.');
    }
  }
  command(s, user, text) {
    const [raw, ...args] = text.trim().split(/\s+/); const command = raw.split('@')[0].toLowerCase();
    const routes = { '/start': 'menu', '/menu': 'menu', '/cart': 'cart', '/orders': 'orders', '/kitchen': 'kitchen', '/help': 'help', '/support': 'help', '/refunds': 'refunds' };
    if (routes[command]) return this.route(s, user, routes[command]);
    if (command === '/id') return this.send(s, user, `Ваш Telegram ID: ${user}`);
    if (command === '/privacy') return this.send(s, user, `Зберігаємо Telegram ID, кошик, склад і статуси замовлень та ідентифікатори платежів. Дані картки вводяться лише на сторінці банку й не зберігаються ботом. Дані доступні оператору їдальні. Питання щодо даних: ${this.e.c.support}`);
    if (command === '/claim') { this.e.claim(s, user, args[0]); return this.send(s, user, 'Доступ кухні підключено. Відкрийте /kitchen.'); }
    if (['/stock','/price','/dish','/hide','/show'].includes(command)) {
      this.e.admin(s, user);
      if (command === '/stock' && !args.length) return this.stock(s, user);
      if (command === '/dish') {
        const [name, priceText, qtyText] = text.slice(raw.length).split('|').map(x => x.trim());
        const price = Math.round(Number(priceText?.replace(',', '.')) * 100), stock = Number(qtyText);
        if (!name || name.length > 70 || !Number.isSafeInteger(price) || price <= 0 || price > 10000000 || !Number.isInteger(stock) || stock < 0 || stock > 100000 || s.products.length >= 100) throw new UserError('Формат: /dish Борщ · 300 г | 45.00 | 30. Максимум 100 страв.');
        s.products.push({ id: s.nextProduct++, category: 'side', name, price, stock, active: true });
      } else {
        const p = this.e.product(s, args[0]);
        if (command === '/hide' || command === '/show') p.active = command === '/show';
        else {
          const v = Number(args[1]?.replace(',', '.'));
          if (!Number.isFinite(v) || v < 0 || v > 100000 || (command === '/stock' && !Number.isInteger(v)) || (command === '/price' && Math.round(v * 100) <= 0)) throw new UserError('Вкажіть ID та коректну кількість або ціну.');
          p[command === '/stock' ? 'stock' : 'price'] = command === '/stock' ? v : Math.round(v * 100);
        }
      }
      this.e.audit(s, user, text.slice(0, 160)); return this.stock(s, user);
    }
    if (raw && !raw.startsWith('/')) {
      (s.searchTerms ||= {})[user] = text.trim().slice(0, 80);
      return this.dishes(s, user, 'find');
    }
    return this.send(s, user, 'Скористайтеся меню /start. Ваші замовлення: /orders. Допомога: /help.', [[b('Відкрити меню', 'menu')]]);
  }
  handle(update) {
    const msg = update.callback_query?.message || update.message;
    const from = update.callback_query?.from || update.message?.from;
    if (!msg || !from || from.is_bot || msg.chat.type !== 'private' || msg.chat.id !== from.id) return;
    const apply = s => {
      if (s.updates.includes(update.update_id)) return false;
      s.updates.push(update.update_id); s.updates = s.updates.slice(-10000);
      return true;
    };
    try {
      this.e.store.transaction(s => {
        if (!apply(s)) return;
        this.e.expire(s);
        if (update.callback_query) {
          const view = this.route(s, from.id, update.callback_query.data || '');
          if (view && msg.message_id > 0 && msg.text) view.editMessageId = msg.message_id;
        } else this.command(s, from.id, msg.text || '');
      });
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      this.e.store.transaction(s => { if (apply(s)) this.send(s, from.id, error.message, [[b('Меню', 'menu'), b('Мої замовлення', 'orders')]]); });
    }
  }
}
