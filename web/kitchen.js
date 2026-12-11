const el = id => document.getElementById(id);
const make = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
function button(label, className, onClick) {
  const node = make('button', label, className);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}
const lanes = [
  ['accepted','Прийнято','Немає нових замовлень','Почати готувати','cooking','☷'],
  ['cooking','Готується','Нічого не готується','Позначити готовим','ready','◷'],
  ['ready','Готове','Немає замовлень на видачу','Видано','issued','✓'],
];
const currency = value => new Intl.NumberFormat('uk-UA', {maximumFractionDigits:2}).format(value / 100) + ' грн';
let data, category = 'all', tab = 'queue', pending = false, loadId = 0, confirmAction;
function clock() {
  const now = new Date(), timeZone = data?.timezone || 'Europe/Kyiv';
  el('date').textContent = now.toLocaleDateString('uk-UA', {weekday:'long', day:'numeric', month:'long', timeZone});
  el('clock').textContent = now.toLocaleTimeString('uk-UA', {hour:'2-digit',minute:'2-digit',timeZone});
}
function alertUser(text) {
  el('alert').textContent = text;
  el('alert').hidden = !text;
}
async function refresh() {
  const id = ++loadId;
  try {
    const response = await fetch('/api/kitchen', {cache:'no-store'});
    if (!response.ok) throw Error('Панель тимчасово недоступна');
    const fresh = await response.json();
    if (id !== loadId) return;
    const old = data;
    data = fresh;
    el('online').textContent = data.telegramOnline ? '● Telegram онлайн' : '◌ Telegram офлайн';
    el('online').className = data.telegramOnline ? 'connected' : 'offline';
    el('mode').textContent = data.mode === 'mono' ? '' : 'Деморежим';
    el('pause').disabled = false;
    el('pause').textContent = data.paused ? 'Відновити прийом' : 'Призупинити прийом';
    if (!old || JSON.stringify(old.orders) !== JSON.stringify(data.orders) || old.paused !== data.paused) renderBoard();
    if (!old || JSON.stringify(old.products) !== JSON.stringify(data.products)) renderInventory();
    clock();
  } catch {
    if (id !== loadId) return;
    el('online').textContent = 'Немає зв’язку з панеллю';
    el('online').className = 'offline';
    el('pause').disabled = true;
  }
}
async function change(body) {
  if (pending) return false;
  pending = true;
  el('submit').disabled = true;
  alertUser('');
  try {
    const response = await fetch('/api/kitchen', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
    if (!response.ok) throw Error((await response.json()).error || 'Не вдалося зберегти.');
    return true;
  } catch (error) {
    const message = error instanceof TypeError ? 'Немає зв’язку з панеллю. Перевірте стан перед повтором.' : error.message;
    if (el('dialog').open) el('form-error').textContent = message;
    else alertUser(message);
    return false;
  } finally {
    await refresh();
    pending = false;
    el('submit').disabled = false;
  }
}
function openDialog(title, content, submitText, action) {
  el('dialog-title').textContent = title;
  el('fields').replaceChildren(...content);
  el('form-error').textContent = '';
  el('submit').textContent = submitText;
  confirmAction = action;
  el('dialog').showModal();
}
el('dismiss').onclick = () => el('dialog').close();
el('form').onsubmit = async event => {
  event.preventDefault();
  if (!pending && await confirmAction()) el('dialog').close();
};
function confirmChange(title, description, submitText, body) {
  openDialog(title, [make('p', description)], submitText, () => change(body));
}
function ticket(order, lane, expanded) {
  const box = make('article', undefined, 'ticket');
  const head = make('div', undefined, 'ticket-top');
  head.append(make('strong', '№' + order.id), make('span', 'Видача ' + order.time, 'due'));
  box.append(head);
  for (const i of order.items) {
    const row = make('div', undefined, 'item');
    row.append(make('span', (i.missing ? 'Немає · ' : '') + i.name), make('b', '× ' + i.qty));
    box.append(row);
  }
  const problem = order.items.some(i => i.missing) || order.waitingForPayment;
  const base = {id:order.id, previousStatus:order.status};
  if (problem) box.append(make('p', order.waitingForPayment ? 'Очікує доплати за заміну' : 'Студент обирає заміну або повернення', 'warning'));
  else box.append(button(lane[3], 'primary', () => change({...base, action:'transition', status:lane[4]})));
  const detail = make('details');
  detail.dataset.id = order.id;
  detail.open = expanded.has(String(order.id));
  detail.append(make('summary', 'Проблема із замовленням'));
  const options = make('div', undefined, 'options');
  for (const item of order.items.filter(i => !i.missing && !order.waitingForPayment)) {
    options.append(button('Немає · ' + item.name, 'compact', () => confirmChange('Позначити відсутню страву?', item.name + ' буде приховано в меню. Студент отримає вибір заміни або повернення.', 'Позиції немає', {...base, action:'missing', line:item.line})));
  }
  options.append(button('Скасувати замовлення', 'danger', () => confirmChange('Скасувати №' + order.id + '?', 'Кухня відмовиться від замовлення. Студенту буде оформлено повернення сплачених коштів.', 'Скасувати замовлення', {...base, action:'cancel'})));
  detail.append(options);
  box.append(detail);
  return box;
}
function renderBoard() {
  const expanded = new Set([...el('board').querySelectorAll('details[open]')].map(d => d.dataset.id));
  const active = data.orders.filter(o => o.status !== 'issued');
  el('summary').textContent = (data.paused ? 'Прийом призупинено' : 'Прийом відкрито') + ' · У роботі: ' + active.length + (active.length ? ' · Найближча видача ' + active[0].time : '');
  el('board').replaceChildren(...lanes.map(lane => {
    const orders = active.filter(o => o.status === lane[0]);
    const col = make('section', undefined, 'lane ' + lane[0]);
    const title = make('h2', lane[1], 'lane-head');
    title.append(make('span', String(orders.length), 'lane-count'));
    col.append(title, ...orders.map(o => ticket(o, lane, expanded)));
    if (!orders.length) {
      const empty = make('div', undefined, 'empty');
      const symbol = make('span', lane[5], 'empty-icon');
      symbol.setAttribute('aria-hidden','true');
      empty.append(symbol, make('span', lane[2]));
      col.append(empty);
    }
    return col;
  }));
  const issued = data.orders.filter(o => o.status === 'issued');
  el('issued-count').textContent = issued.length;
  el('issued').replaceChildren(...issued.map(o => {
    const row = make('div', undefined, 'row');
    row.append(make('b','№' + o.id), make('span', o.items.map(i => i.name + ' × ' + i.qty).join(', ')), make('span', o.time));
    return row;
  }));
  if (!issued.length) el('issued').append(make('p', 'Сьогодні ще нічого не видавали.'));
}
function numberField(label, value, max, step = '1') {
  const wrapper = make('label', label);
  const input = make('input');
  Object.assign(input, {type:'number', value:String(value), min:step === '1' ? '0' : step, max:String(max), step, required:true});
  wrapper.append(input);
  return [wrapper, input];
}
function editProduct(p) {
  const [stockLabel, stock] = numberField('Вільні порції', p.stock, 100000);
  const [priceLabel, price] = numberField('Ціна, грн', p.price / 100, 100000, '0.01');
  const active = make('input');
  active.type = 'checkbox';
  active.checked = p.active;
  const visible = make('label', undefined, 'check');
  visible.append(active, make('span','Показувати студентам'));
  openDialog(p.name, [stockLabel, priceLabel, visible], 'Зберегти', () => {
    const values = {stock:stock.valueAsNumber, price:Math.round(price.valueAsNumber * 100), active:active.checked};
    const update = {id:p.id, action:'product', previous:{}};
    for (const key of Object.keys(values)) if (values[key] !== p[key]) {
      update[key] = values[key];
      update.previous[key] = p[key];
    }
    return Object.keys(update.previous).length ? change(update) : true;
  });
}
function renderInventory() {
  const categories = [['all','Усі'], ...Object.entries(data.categories)];
  el('categories').replaceChildren(...categories.map(([key, label]) => {
    const btn = button(label, category === key ? 'selected' : '', () => { category = key; renderInventory(); });
    btn.setAttribute('aria-pressed', String(category === key));
    return btn;
  }));
  const query = el('filter').value.trim().toLocaleLowerCase('uk');
  const filtered = data.products.filter(p => (category === 'all' || p.category === category) && p.name.toLocaleLowerCase('uk').includes(query));
  el('products').replaceChildren(...filtered.map(p => {
    const tr = make('tr'), availability = make('td'), action = make('td');
    availability.append(make('span', !p.active ? 'Приховано' : p.stock ? 'Доступно' : 'Скінчилося', 'badge' + (p.active && p.stock ? '' : ' off')));
    action.append(button('Змінити', 'compact', () => editProduct(p)));
    tr.append(make('td', p.name), make('td', currency(p.price)), make('td', String(p.stock)), availability, action);
    return tr;
  }));
  if (!filtered.length) {
    const row = make('tr'), cell = make('td','Страв не знайдено.');
    cell.colSpan = 5; row.append(cell); el('products').append(row);
  }
}
el('filter').oninput = () => data && renderInventory();
el('pause').onclick = () => {
  const paused = !data.paused;
  confirmChange(paused ? 'Призупинити прийом?' : 'Відновити прийом?', paused ? 'Кухня продовжить роботу з уже створеними замовленнями.' : 'Студенти зможуть оформлювати нові замовлення.', paused ? 'Призупинити' : 'Відновити', {action:'pause',paused});
};
for (const node of document.querySelectorAll('[data-tab]')) node.onclick = () => {
  tab = node.dataset.tab;
  for (const b of document.querySelectorAll('[data-tab]')) {
    b.classList.toggle('selected', b === node); b.setAttribute('aria-pressed', String(b === node));
  }
  el('queue').hidden = tab !== 'queue'; el('stock').hidden = tab !== 'stock';
};
clock();
async function poll() {
  if (!pending) await refresh();
  setTimeout(poll, 2500);
}
poll();
