export function localParts(timestamp, timezone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(timestamp).map(x => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, time: `${p.hour}:${p.minute}`, day: new Date(`${date}T12:00:00Z`).getUTCDay() || 7 };
}
export function slotLabel(timestamp, c) {
  return new Intl.DateTimeFormat('uk-UA', { timeZone: c.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(timestamp);
}
export function availableSlots(state, c, now, limit = 12, after = 0) {
  if (state.paused) return [];
  const today = localParts(now, c.timezone).date;
  const start = Math.max(Math.ceil((now + (c.prepMinutes + c.paymentMinutes) * 60000) / 300000) * 300000, after);
  const slots = [];
  for (let t = start; t < now + 86400000 && slots.length < limit; t += 300000) {
    const p = localParts(t, c.timezone);
    if (p.date !== today) break;
    if (!c.days.includes(p.day) || p.time < c.open || p.time >= c.close) continue;
    const count = state.orders.filter(o => o.slot === t && !['cancelled','expired'].includes(o.status)).length;
    if (count < c.capacity) slots.push(t);
  }
  return slots;
}
