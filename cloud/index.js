// toky: функция Яндекс Облака (Node.js 18+). Секреты только в переменных окружения функции:
//   ROBO_PASS1, ROBO_PASS2  пароли Robokassa (#1 подпись оплаты, #2 проверка уведомления об оплате)
//   BOT_TOKEN               токен Telegram-бота
//   OWNER_ID                твой id в Telegram (бот подскажет его на /start)
//   TG_SECRET               любая строка, защищает вебхук бота
//   BUCKET                  имя бакета Object Storage для заказов
//   ROBO_TEST=1             тестовый режим Robokassa (по желанию)
// Функции назначен сервисный аккаунт с ролью storage.editor.
//
// Маршруты (?a=...):
//   pochta  GET  ?to=<индекс>         цена Почты до покупателя
//   pay     POST {id,size,ship,reg,index,name,phone,email,addr,comment} → заказ (ждёт оплаты) + подпись
//   result  POST от Robokassa (ResultURL) → заказ оплачен → сообщение в бот
//   tg      POST вебхук Telegram
//   cron    по таймеру раз в день → напоминание о заказах, которые долго не отправлены
const crypto = require('crypto');

const LOGIN = 'toky';
const FROM_INDEX = process.env.FROM_INDEX || '115211';
const PRICES = { nino: ['Нино Накано', 2490], miku: ['Мику Накано', 2490], itsuki: ['Ицуки Накано', 2490] };
const SIZES = ['S', 'M', 'L', 'XL'];
const ZONE = {msk:  290,  mo:  350,  spb:  350,  c:  420,  s:  490,  k:  550,  u:  550,  n:  550,  kr:  690,  kg:  890,  sib:  750,  irk:  990,  dv:  1100,  far:  0};
const REG = require('./regions.json');
const POCHTA_MARGIN = 1.10, POCHTA_MIN = 300;
const SEND_DAYS = 7, REMIND_DAYS = 5;
const EXCHANGE_FEE = 1000;

const env = process.env;
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json; charset=utf-8' };
const ok = (b) => ({ statusCode: 200, headers: cors, body: JSON.stringify(b) });
const bad = (m, c = 400) => ({ statusCode: c, headers: cors, body: JSON.stringify({ error: m }) });
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const rub = (n) => Math.round(n).toLocaleString('ru-RU') + ' ₽';
const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const day = (t) => new Date(t).toLocaleDateString('ru-RU', { day: 'numeric', month: 'numeric', timeZone: 'Europe/Moscow' });

// ---------- доставка ----------
async function pochtaRaw(from, to) {
  if (!/^\d{6}$/.test(to)) throw new Error('индекс должен быть из 6 цифр');
  const r = await fetch(`https://tariff.pochta.ru/v2/calculate/tariff?json&object=4030&from=${from}&to=${to}&weight=500`, { signal: AbortSignal.timeout(6000) });
  const j = await r.json();
  if (!j || !j.paynds) throw new Error((j && j.errors && j.errors[0] && j.errors[0].msg) || 'почта не посчитала');
  return j.paynds / 100;
}
async function pochta(to) {
  const raw = await pochtaRaw(FROM_INDEX, to);
  return { raw, price: Math.max(POCHTA_MIN, Math.ceil(raw * POCHTA_MARGIN / 10) * 10) };
}
const zoneOf = (reg) => { const x = REG.find(r => r[0] === reg); return x ? ZONE[x[1]] : 0; };

// ---------- хранилище заказов (Object Storage, токен сервисного аккаунта функции) ----------
let TOKEN = '';
const S3 = () => `https://storage.yandexcloud.net/${env.BUCKET}`;
const sh = () => ({ 'X-YaCloud-SubjectToken': TOKEN });
async function sGet(key) { const r = await fetch(`${S3()}/${key}`, { headers: sh() }); if (r.status === 404) return null; if (!r.ok) throw new Error('storage ' + r.status); return r.json(); }
async function sPut(key, v, condition = {}) {
  const r = await fetch(`${S3()}/${key}`, {
    method: 'PUT', headers: { ...sh(), 'Content-Type': 'application/json', ...condition }, body: JSON.stringify(v),
  });
  if (r.status === 412 && Object.keys(condition).length) return false;
  if (!r.ok) throw new Error('storage put ' + r.status);
  return true;
}
async function sDel(key) { await fetch(`${S3()}/${key}`, { method: 'DELETE', headers: sh() }); }
async function sList(prefix) {
  const keys = []; let token = '';
  do {
    const r = await fetch(`${S3()}?list-type=2&prefix=${encodeURIComponent(prefix)}${token ? '&continuation-token=' + encodeURIComponent(token) : ''}`, { headers: sh() });
    if (!r.ok) throw new Error('storage list ' + r.status); // иначе сбой хранилища выглядел бы как «заказов нет»
    const x = await r.text();
    for (const m of x.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
    const t = x.match(/<NextContinuationToken>([^<]+)</); token = t ? t[1] : '';
  } while (token);
  return keys;
}
// ник телеграма из «@nick», «t.me/nick», «nick» → «nick»
const nick = (v) => String(v || '').trim().replace(/^(https?:\/\/)?(t\.me|telegram\.me)\//i, '').replace(/^@/, '').replace(/[^\w]/g, '').slice(0, 40);
const oKey = (inv) => `orders/${inv}.json`;
// неоплаченные заказы старше ~1,5 суток уезжают в pending-old/, чтобы списки не тормозили; если по такому всё же придёт оплата, найдём там
const getOrder = async (inv) => (await sGet(oKey(inv))) || (/^\d+$/.test(String(inv)) ? await sGet(`pending-old/${inv}.json`) : null);
const putOrder = (o) => sPut(oKey(o.inv), o);
async function allOrders() { const ks = await sList('orders/'); return (await Promise.all(ks.map(k => sGet(k)))).filter(Boolean); }

// ---------- сверка с Robokassa ----------
// Если уведомление об оплате (ResultURL) не дошло (облако лежало и т.п.), заказ остался бы «ждёт оплаты».
// Поэтому раз в 10 минут спрашиваем Robokassa (OpStateExt) про свежие неоплаченные заказы (до 3 суток).
async function roboState(inv) {
  const u = `https://auth.robokassa.ru/Merchant/WebService/Service.asmx/OpStateExt?MerchantLogin=${LOGIN}&InvoiceID=${inv}&Signature=${md5(`${LOGIN}:${inv}:${env.ROBO_PASS2}`)}`;
  const x = await (await fetch(u, { signal: AbortSignal.timeout(4000) })).text();
  const res = (x.match(/<Result>[\s\S]*?<Code>(\d+)<\/Code>/) || [])[1];
  const st = (x.match(/<State>[\s\S]*?<Code>(\d+)<\/Code>/) || [])[1];
  const sum = (x.match(/<OutSum>([\d.,]+)<\/OutSum>/) || [])[1];
  return { res: Number(res), state: Number(st), sum: sum ? Number(sum.replace(',', '.')) : null };
}
async function reconcile() {
  const nowInv = Math.floor(Date.now() / 1000) % 1e9;
  const keys = (await sList('orders/')).filter(k => { const n = Number(k.slice(7, -5)); const age = (nowInv - n + 1e9) % 1e9; return age > 180 && age < 3 * 86400; });
  const os = (await Promise.all(keys.map(k => sGet(k).catch(() => null)))).filter(Boolean);
  for (const o of os.filter(o => o.status === 'paid' && o.notified === false)) { // оплачен, а сообщение не ушло
    try { await say(short(o), { reply_markup: more(o) }); o.notified = true; await putOrder(o); } catch (e) {}
  }
  if (!env.ROBO_PASS2 || env.ROBO_TEST === '1') return; // в тестовом режиме Robokassa про заказы не отвечает
  // каждый неоплаченный заказ проверяем не чаще расписания (10 мин, 30 мин, 2 ч, 12 ч, сутки), чтобы спам-заказы не вытеснили настоящие
  const GAP = [10, 30, 120, 720, 1440].map(m => m * 6e4);
  const pend = os.filter(o => o.status === 'pending' && (o.checks || 0) < GAP.length && Date.now() > (o.nextCheck || 0)).slice(0, 15);
  await Promise.all(pend.map(async o => {
    let r; try { r = await roboState(o.inv); } catch (e) { return; }
    if (!(r.res === 0 && r.state === 100)) {
      o.checks = (o.checks || 0) + 1; o.nextCheck = Date.now() + (GAP[o.checks] || 0);
      if (o.checks >= GAP.length) { await sPut(`pending-old/${o.inv}.json`, o).then(() => sDel(oKey(o.inv))).catch(() => {}); return; } // так и не оплатили → в архив
      await putOrder(o).catch(() => {}); return;
    }
    await markPaid(o, r.sum ?? o.sum, '⚠️ уведомление от Robokassa не дошло, оплату нашла сверка. проверь в кабинете.');
  }));
}
async function markPaid(o, sum, note) {
  o.status = 'paid'; o.paidAt = Date.now(); o.paid = Number(sum);
  if (Math.abs(o.paid - o.sum) > 0.5) o.note = `⚠️ оплачено ${sum}, а ждали ${o.sum}`;
  if (note) o.note = (o.note ? o.note + '\n' : '') + note;
  o.notified = false; await putOrder(o); // сначала сохраняем заказ, потом сообщение
  sDel(`pending-old/${o.inv}.json`).catch(() => {});
  try { await say(short(o), { reply_markup: more(o) }); o.notified = true; await putOrder(o); }
  catch (e) { console.error('notify', e); } // не вышло — сверка повторит
}

// ---------- Telegram ----------
// С 7.12 облако не достаёт до мостика (workers.dev), а мостик до облака достаёт.
// Поэтому бот ничего не шлёт в Telegram сам: в вебхуке отдаёт вызовы мостику в ответе,
// а остальное (оплата, таймер) кладёт в outbox.json, мостик забирает его раз в минуту (?a=outbox).
// TG_DIRECT=1 вернёт старую схему (функция шлёт сама через TG_API).
let OUT = null;
async function tg(method, p, queueKey) {
  if (env.TG_DIRECT === '1') return tgDirect(method, p);
  if (OUT && !queueKey) { OUT.push({ method, p }); return { ok: true }; }
  // каждое сообщение отдельным файлом (два одновременных не затрут друг друга) + флажок «есть почта»
  const key = queueKey || `outbox/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`;
  await sPut(key, { method, p }, queueKey ? { 'If-None-Match': '*' } : {});
  await sPut('outbox.flag', 1);
  return { ok: true, queued: true };
}
// мостик забирает очередь; удаляем только после того, как мостик подтвердил отправку (?a=ack)
async function outboxTake(full) {
  if (!full && !(await sGet('outbox.flag'))) return [];
  await sDel('outbox.flag'); // новое сообщение после этого снова поставит флажок
  const keys = (await sList('outbox/')).sort().slice(0, 30);
  const items = await Promise.all(keys.map(async k => { const m = await sGet(k).catch(() => null); return m && { ...m, key: k }; }));
  if (keys.length) await sPut('outbox.flag', 1); // через минуту проверим ещё раз: вдруг мостик не смог отправить
  const old = await sGet('outbox.json').catch(() => null); // очередь от v21
  if (old && old.length) { await sDel('outbox.json'); items.push(...old); }
  return items.filter(Boolean);
}
async function tgDirect(method, p) {
  const base = (env.TG_API || 'https://api.telegram.org').replace(/\/$/, '');
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p), signal: AbortSignal.timeout(8000) });
      return r.json();
    } catch (e) { last = e; await new Promise(z => setTimeout(z, 700)); }
  }
  const c = last && last.cause; throw new Error('telegram: ' + (last && last.message) + (c ? ' / ' + (c.code || c.message) : ''));
}
const say = (text, extra = {}) => tg('sendMessage', { chat_id: env.OWNER_ID, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

const ST = { pending: '⚪ ждёт оплаты', paid: '🆕 новый заказ', tee: '🟡 футболка заказана', printing: '🖨 в печати', sent: '📦 отправлен', exchange: '🔁 обмен', defect: '⚠️ брак', cancel: '✖️ отменён' };
const OPEN = ['paid', 'tee', 'printing', 'exchange', 'defect'];
const STEP = { paid: 0, exchange: 0, defect: 0, tee: 1, printing: 2 }; // при одинаковом сроке выше тот, где меньше сделано

const dayW = (t) => new Date(t).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'Europe/Moscow' }).replace('.', '');
function card(o) {
  const paid = o.paidAt || o.created, dl = paid + SEND_DAYS * 864e5;
  const left = Math.ceil((dl - Date.now()) / 864e5);
  const c = (v) => `<code>${esc(v)}</code>`; // нажал — скопировалось
  const L = [
    `${(ST[o.status] || o.status).replace(/^(\S+) (.*)$/, (m, e, w) => `${e} <b>${w[0].toUpperCase() + w.slice(1)}</b>`)} · ${rub(o.sum)}`,
    `заказ №${o.inv} · ${dayW(paid)}`,
    '',
    `👕 <b>${esc(o.title)} · ${esc(o.size)}</b>`,
    '',
    `📦 <b>${o.way === 'pochta' ? 'Почта России' : 'СДЭК'}</b>`,
    o.way === 'pochta' ? `${c(o.index)}, ${c(o.addr)}` : `${esc(o.reg)}\n${c(o.addr)}`,
    '',
    `👤 <b>Покупатель</b>`,
    c(o.name), c(o.phone), esc(o.email),
    o.tg ? `<a href="https://t.me/${o.tg}">@${esc(o.tg)}</a> (нажми, чтобы написать)` : '',
    '',
    `💰 футболка ${rub(o.price || o.sum - o.ship)} + доставка ${rub(o.ship)}`,
    o.shipRaw ? `   ${o.way === 'pochta' ? 'Почта' : 'СДЭК'} возьмёт с тебя ~${rub(o.shipRaw)}` : '',
  ];
  if (o.comment) L.push('', `💬 ${esc(o.comment)}`);
  if (o.src) L.push('', `📈 пришёл из: ${esc(o.src)}`);
  if (o.track) L.push('', `трек: ${c(o.track)}`);
  else if (OPEN.includes(o.status)) L.push('', `⏳ отправить до ${dayW(dl)}` + (left > 0 ? ` (ещё ${left} дн.)` : ' — срок вышел!'));
  if (o.note) L.push('', `📝 ${esc(o.note)}`);
  return L.filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n').replace(/\n\n+$/,'');
}
// короткое уведомление о новом заказе; подробности и действия по кнопке
function short(o) {
  const dl = (o.paidAt || o.created) + SEND_DAYS * 864e5;
  return `🆕 <b>${esc(o.title.split(' ')[0])} ${esc(o.size)}</b> · ${rub(o.sum)} · ${o.way === 'pochta' ? 'почта' : 'сдэк'}\nотправить до ${dayW(dl)}` + (o.note ? `\n📝 ${esc(o.note)}` : '');
}
const more = (o) => ({ inline_keyboard: [[{ text: 'подробнее', callback_data: `open:${o.inv}` }]] });
// постоянные кнопки внизу вместо команд
const MENU = { '📋 заказы': '/orders', '📦 отправленные': '/sent', '📊 месяц': '/month', '➕ расход': '/spend', '🌍 предзаказы': '/preorders' };
const menu = { keyboard: [[{ text: '📋 заказы' }, { text: '📦 отправленные' }], [{ text: '📊 месяц' }, { text: '➕ расход' }], [{ text: '🌍 предзаказы' }]], resize_keyboard: true, is_persistent: true };

// ---------- учёт: расходы и продажи вне сайта (money.json) ----------
const KIND = { tee: '👕 футболки', print: '🖨 печать', pack: '📦 упаковка', other: '🔹 другое', sale: '💰 продажа с Авито', loss: '♻️ ушла без продажи' };
const stockLine = (B) => `\n\nдома: чистых ${Math.max(B.clean, 0)}, с принтом ${B.ready}` + (B.clean < 0 ? '\n⚠️ футболок продано и напечатано больше, чем записано закупок' : '');
const itemText = (i) => `${KIND[i.kind]}${QTY(i) ? ' ' + QTY(i) + ' шт' : ''}${i.sum ? ' · ' + rub(i.sum) : ''}`;
const FEE = Number(env.ROBO_FEE || 0.03), TAX = 0.04;
const REPORT_URL = env.REPORT_URL || 'https://tokywear.ru/report.html';
async function money() { return (await sGet('money.json')) || { items: [] }; }
const sumNum = (t) => { const x = String(t).replace(/\s|₽|р\.?$|руб\.?$/gi, '').replace(',', '.'); return /^\d+(\.\d{1,2})?$/.test(x) ? Math.round(Number(x)) : 0; };
const QTY = (i) => (i.kind === 'tee' || i.kind === 'print' || i.kind === 'loss') ? (i.qty || 1) : 0;
const mkey = (t) => { const d = new Date(t + 3 * 36e5); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
// прибыль по себестоимости: в расход месяца идут только проданные (и списанные) футболки по средней цене закупки,
// непроданные лежат на складе. Средняя = все траты на футболки / все купленные штуки (так же печать).
function books(orders, items) {
  const os = orders.filter(o => o.paidAt && o.status !== 'cancel' && o.status !== 'pending');
  const sum = (k) => items.filter(i => i.kind === k).reduce((a, i) => a + i.sum, 0), qty = (k) => items.filter(i => i.kind === k).reduce((a, i) => a + QTY(i), 0);
  const avgT = qty('tee') ? sum('tee') / qty('tee') : 0, avgP = qty('print') ? sum('print') / qty('print') : 0, unit = avgT + avgP;
  const sales = items.filter(i => i.kind === 'sale');
  const used = os.length + sales.length + qty('loss');
  // каждая печать = футболка с принтом; продажа без записанной печати тоже значит, что принт был
  const printed = Math.max(qty('print'), used);
  const B = { avgT, avgP, unit, clean: qty('tee') - printed, ready: Math.max(qty('print') - used, 0), m: {} };
  B.stockVal = Math.max(B.clean, 0) * avgT + B.ready * unit;
  const M = (k) => B.m[k] || (B.m[k] = { n: 0, in: 0, ship: 0, fee: 0, tax: 0, cogs: 0, loss: 0, pack: 0, other: 0 });
  for (const o of os) { const r = M(mkey(o.paidAt)), v = o.paid || o.sum || 0; r.n++; r.in += v; r.ship += o.shipRaw || o.ship || 0; r.fee += v * FEE; r.tax += v * TAX; r.cogs += unit; }
  for (const i of sales) { const r = M(mkey(i.at)); r.n++; r.in += i.sum; r.tax += i.sum * TAX; r.cogs += unit; }
  for (const i of items) { const r = M(mkey(i.at)); if (i.kind === 'loss') r.loss += QTY(i) * unit; if (i.kind === 'pack') r.pack += i.sum; if (i.kind === 'other') r.other += i.sum; }
  for (const k in B.m) { const r = B.m[k]; for (const f in r) if (f !== 'n') r[f] = Math.round(r[f]); r.net = r.in - r.ship - r.fee - r.tax - r.cogs - r.loss - r.pack - r.other; }
  return B;
}
function checkInit(init) { // подпись Telegram Mini App: открыл именно владелец
  const p = new URLSearchParams(String(init || '')), hash = p.get('hash'); if (!hash || !env.BOT_TOKEN) return false;
  p.delete('hash'); const dcs = [...p.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(env.BOT_TOKEN).digest();
  const h = crypto.createHmac('sha256', key).update(dcs).digest('hex');
  if (h.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash))) return false;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 7 * 86400) return false;
  try { return String(JSON.parse(p.get('user')).id) === String(env.OWNER_ID); } catch (e) { return false; }
}
function kb(o) {
  const b = [];
  if (o.status === 'paid') b.push([{ text: '🟡 Футболка заказана', callback_data: `tee:${o.inv}` }, { text: '🖨 В печать', callback_data: `print:${o.inv}` }]);
  if (['paid', 'exchange', 'defect'].includes(o.status)) b.push([{ text: '📦 Отправлен', callback_data: `sent:${o.inv}` }]);
  else if (o.status === 'tee') b.push([{ text: '🖨 В печать', callback_data: `print:${o.inv}` }, { text: '📦 Отправлен', callback_data: `sent:${o.inv}` }]);
  else if (o.status === 'printing') b.push([{ text: '📦 Отправлен', callback_data: `sent:${o.inv}` }]);
  if (o.status !== 'cancel') b.push([{ text: '⚠️ Проблема', callback_data: `prob:${o.inv}` }]);
  if (!['pending', 'paid'].includes(o.status)) b.push([{ text: '↩️ Изменить статус', callback_data: `chg:${o.inv}` }]);
  return { inline_keyboard: b };
}

async function returnCost(o) {
  try {
    if (o.way === 'pochta') return `обратная пересылка Почтой из ${o.index}: ~${rub(await pochtaRaw(o.index, FROM_INDEX))} (при обмене платит покупатель, при браке мы)`;
    return `обратная пересылка СДЭК из региона «${o.reg}»: ~${rub(zoneOf(o.reg) / 1.12)} (при обмене платит покупатель, при браке мы)`;
  } catch (e) { return 'обратную пересылку посчитать не вышло: ' + e.message; }
}

const RULES = {
  exchange: `обмен: покупатель шлёт футболку обратно за свой счёт (без следов носки и стирки), после получения печатаем новый размер за ${rub(EXCHANGE_FEE)}, отправка новой за наш счёт. сверь пришедшую с видео: не та, ношеная или стираная — обмена нет, отправляем обратно за его счёт. срок обращения 14 дней.`,
  defect: 'брак: попроси фото и видео брака и чтобы прислал футболку (пересылка за наш счёт). сверь с видео перед отправкой. брак подтвердился: переделай или верни деньги (не позже 10 дней с обращения). не подтвердился или вещь не та: отправь обратно за его счёт (п. 5.5 оферты).',
  cancel: 'отмена: до печати вернуть всё, после печати за вычетом расходов. деньги возвращаются в кабинете Robokassa.',
};

// списки по страницам: 10 заказов на странице, ◀ ▶ листают (сообщение меняется на месте)
const PAGE = 10;
function pager(kind, page, total, pageSize = PAGE) {
  const last = Math.max(0, Math.ceil(total / pageSize) - 1);
  if (!last) return [];
  return [[
    { text: page > 0 ? '◀' : '·', callback_data: page > 0 ? `pg:${kind}:${page - 1}` : 'noop' },
    { text: `${page + 1} / ${last + 1}`, callback_data: 'noop' },
    { text: page < last ? '▶' : '·', callback_data: page < last ? `pg:${kind}:${page + 1}` : 'noop' },
  ]];
}
async function ordersView(page) {
  const dl = (o) => (o.paidAt || o.created) + SEND_DAYS * 864e5;
  const os = (await allOrders()).filter(o => OPEN.includes(o.status)).sort((a, b) => dl(a) - dl(b) || (STEP[a.status] || 0) - (STEP[b.status] || 0) || a.inv - b.inv);
  if (!os.length) return { text: 'актуальных заказов нет 👌', kb: menu };
  page = Math.min(Math.max(0, page), Math.ceil(os.length / PAGE) - 1);
  const btn = (o, i) => `${i + 1}. ${ST[o.status].split(' ')[0]} ${o.title.split(' ')[0]} ${o.size} · ${o.way === 'pochta' ? 'почта' : 'сдэк'} · до ${dayW(dl(o))}${dl(o) < Date.now() ? ' ❗' : ''}`;
  return { text: `<b>актуально: ${os.length}</b>\n\n🆕 новый · 🟡 футболка заказана · 🖨 в печати`, kb: { inline_keyboard:
    os.slice(page * PAGE, page * PAGE + PAGE).map((o, i) => [{ text: btn(o, page * PAGE + i), callback_data: `open:${o.inv}` }]).concat(pager('o', page, os.length)) } };
}
async function sentView(page) {
  const os = (await allOrders()).filter(o => o.status === 'sent').sort((a, b) => (b.sentAt || 0) - (a.sentAt || 0));
  if (!os.length) return { text: 'отправленных пока нет', kb: menu };
  page = Math.min(Math.max(0, page), Math.ceil(os.length / PAGE) - 1);
  const ps = os.slice(page * PAGE, page * PAGE + PAGE);
  return { text: `<b>отправлены: ${os.length}</b>\n\n` + ps.map(o => `📦 ${esc(o.title.split(' ')[0])} ${o.size} · ${esc(o.name)} · ${dayW(o.sentAt || o.paidAt)}` + (o.track ? ` · <code>${esc(o.track)}</code>` : '')).join('\n'),
    kb: { inline_keyboard: ps.map(o => [{ text: `${o.title.split(' ')[0]} ${o.size} · ${String(o.name || '').split(' ')[0]} №${o.inv}`.slice(0, 60), callback_data: `open:${o.inv}` }]).concat(pager('s', page, os.length)) } };
}

// ---------- международные предзаказы без оплаты ----------
const LEAD_TTL = 90 * 864e5;
const LEAD_PAGE = 8, COUNTRY_PAGE = 20;
const leadKeys = async () => (await sList('interest/')).filter(key => /^interest\/[a-f0-9]{64}\.json$/.test(key));
const cleanLead = (value, limit) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, limit) : '';
const countryAliases = new Map([
  ['us', 'United States'], ['usa', 'United States'], ['united states of america', 'United States'], ['united states', 'United States'], ['сша', 'United States'],
  ['uk', 'United Kingdom'], ['gb', 'United Kingdom'], ['great britain', 'United Kingdom'], ['united kingdom', 'United Kingdom'],
  ['de', 'Germany'], ['deutschland', 'Germany'], ['германия', 'Germany'], ['germany', 'Germany'],
  ['fr', 'France'], ['франция', 'France'], ['france', 'France'],
]);
function leadCountry(value) {
  const country = cleanLead(value, 80);
  return countryAliases.get(country.toLowerCase()) || country;
}
function leadText(lead, showEmail = true) {
  const item = Object.hasOwn(PRICES, lead.id) ? PRICES[lead.id][0] : cleanLead(lead.id, 80);
  return `<b>${esc(item)} · ${esc(cleanLead(lead.size, 8))}</b> · ${day(lead.created)}\n${esc(leadCountry(lead.country) || 'Страна не указана')}`
    + (showEmail ? ' · <code>' + esc(cleanLead(lead.email, 254)) + '</code>' : '')
    + (lead.postal ? '\nИндекс: ' + esc(cleanLead(lead.postal, 20)) : '')
    + (lead.src ? ' · ' + esc(cleanLead(lead.src, 20)) : '')
    + (lead.launchEmail ? '' : '\nСогласие на письмо с предложением не отмечено');
}
async function leadsView(kind, page) {
  const keys = await leadKeys();
  const leads = [];
  for (let offset = 0; offset < keys.length; offset += 25) {
    const records = await Promise.all(keys.slice(offset, offset + 25).map(sGet));
    leads.push(...records.filter(lead => lead && Date.now() - lead.created < LEAD_TTL));
  }
  const byCountry = new Map();
  for (const lead of leads) {
    const country = leadCountry(lead.country) || 'Страна не указана';
    const key = country.toLowerCase();
    const entry = byCountry.get(key) || { country, count: 0 };
    entry.count++;
    byCountry.set(key, entry);
  }
  const countries = kind === 'countries';
  const rows = countries
    ? [...byCountry.values()].sort((a, b) => b.count - a.count || a.country.localeCompare(b.country))
    : leads.sort((a, b) => b.created - a.created);
  const pageSize = countries ? COUNTRY_PAGE : LEAD_PAGE;
  page = Math.max(0, Math.min(Math.trunc(page), Math.ceil(rows.length / pageSize) - 1));
  const render = countries ? row => `${esc(row.country)} · <b>${row.count}</b>` : row => leadText(row);
  const body = rows.slice(page * pageSize, (page + 1) * pageSize).map(render).join(countries ? '\n' : '\n\n');
  const title = countries ? 'Предзаказы по странам' : 'Международные предзаказы';
  const text = `🌍 <b>${title}</b>\nВсего заявок: <b>${leads.length}</b> · стран: <b>${byCountry.size}</b>\n\n${body || 'Заявок пока нет.'}`;
  const other = countries ? { text: '📋 К списку заявок', callback_data: 'pg:leads:0' } : { text: '🌍 По странам', callback_data: 'pg:countries:0' };
  return { text, kb: { inline_keyboard: [...pager(kind, page, rows.length, pageSize), [other]] } };
}
async function notifyLead(path, lead) {
  const key = path.slice('interest/'.length, -'.json'.length);
  const response = await tg('sendMessage', {
    chat_id: env.OWNER_ID, text: `🌍 <b>Новый предзаказ ORZUE</b>\n\n${leadText(lead, lead.launchEmail === true)}`,
    parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: 'Список предзаказов', callback_data: 'pg:leads:0' }]] },
  }, `outbox/${lead.created}-lead-${key}.json`);
  if (!response.ok) throw new Error('lead notification rejected');
  await updateLead(path, { notificationPending: false });
}
async function updateLead(path, fields) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`${S3()}/${path}`, { headers: sh() });
    if (r.status === 404) return false;
    if (!r.ok) throw new Error('storage read ' + r.status);
    const lead = await r.json();
    if (Object.entries(fields).every(([key, value]) => lead[key] === value)) return true;
    const etag = r.headers.get('etag');
    if (!etag) throw new Error('lead version missing');
    if (await sPut(path, { ...lead, ...fields }, { 'If-Match': etag })) return true;
  }
  return false;
}

async function onUpdate(u) {
  const msg = u.message, cq = u.callback_query;
  const from = (msg && msg.from) || (cq && cq.from);
  if (!from) return;
  if (!env.OWNER_ID) { if (msg) await tg('sendMessage', { chat_id: msg.chat.id, text: `твой id: ${from.id}\nвставь его в переменную OWNER_ID функции` }); return; }
  if (String(from.id) !== String(env.OWNER_ID)) return; // чужим не отвечаем

  if (cq) {
    const [act, inv, arg] = String(cq.data || '').split(':');
    if (act === 'noop') { await tg('answerCallbackQuery', { callback_query_id: cq.id }); return; }
    if (act === 'pg') { // листаем список в том же сообщении
      const isLead = inv === 'leads' || inv === 'countries';
      if (isLead && (cq.message?.chat?.type !== 'private' || String(cq.message.chat.id) !== String(env.OWNER_ID))) return;
      const views = { s: sentView, o: ordersView };
      const page = Number(arg) || 0;
      if (!isLead && !Object.hasOwn(views, inv)) return;
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      const v = isLead ? await leadsView(inv, page) : await views[inv](page);
      if (cq.message && v.kb.inline_keyboard) await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: v.text, parse_mode: 'HTML', reply_markup: v.kb });
      else await say(v.text, { reply_markup: v.kb });
      return;
    }
    if (act === 'exp' && (inv === 'tee' || inv === 'print') && !arg) {
      await sPut('state.json', { waitQty: inv, at: Date.now() });
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      await say(`${KIND[inv]}: сколько штук?`, { reply_markup: { inline_keyboard: [[1, 2, 3, 5, 10, 16].map(n => ({ text: String(n), callback_data: `exp:${inv}:${n}` }))] } });
      return;
    }
    if (act === 'exp' && inv === 'loss') {
      const mo = await money(), it = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: Date.now(), kind: 'loss', qty: 1, sum: 0 };
      mo.items.push(it); await sPut('money.json', mo); await sPut('state.json', {});
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      await say(`записал: ♻️ 1 футболка с принтом ушла без продажи`, { reply_markup: { inline_keyboard: [[{ text: '❌ удалить', callback_data: `del:${it.id}` }]] } });
      return;
    }
    if (act === 'exp' && KIND[inv]) {
      await sPut('state.json', { waitSum: inv, qty: Number(arg) || 0, at: Date.now() });
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      await say(`${KIND[inv]}${Number(arg) ? ' ' + Number(arg) + ' шт' : ''}: ${inv === 'sale' ? 'сколько пришло тебе (смотри в заказе Авито)' : 'сколько потратил всего'}? напиши число`);
      return;
    }
    if (act === 'del' || act === 'nn') {
      const mo = await money(), i = mo.items.find(x => x.id === inv);
      if (act === 'del') { mo.items = mo.items.filter(x => x.id !== inv); await sPut('money.json', mo); }
      if (act === 'nn') await sPut('state.json', {});
      await tg('answerCallbackQuery', { callback_query_id: cq.id, text: act === 'del' ? 'удалено' : 'ок' });
      if (cq.message) await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: (act === 'del' ? 'удалено: ' : 'записал: ') + (i ? itemText(i) : ''), reply_markup: act === 'del' ? undefined : { inline_keyboard: [[{ text: '❌ удалить', callback_data: `del:${inv}` }]] } });
      return;
    }
    const o = await getOrder(inv);
    if (!o) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'заказ не найден' }); return; }
    if (act === 'open') { await tg('answerCallbackQuery', { callback_query_id: cq.id }); await say(card(o), { reply_markup: kb(o) }); return; }
    if (act === 'prob') {
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      await say(`заказ ${inv}: что случилось?\n${await returnCost(o)}`, { reply_markup: { inline_keyboard: [
        [{ text: '🔁 Обмен размера', callback_data: `set:${inv}:exchange` }],
        [{ text: '⚠️ Брак', callback_data: `set:${inv}:defect` }],
        [{ text: '✖️ Отмена / возврат денег', callback_data: `set:${inv}:cancel` }],
      ] } });
      return;
    }
    if (act === 'chg') { // ошибся кнопкой → выбрать любой статус вручную
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      await say(`заказ ${inv} сейчас: ${ST[o.status]}\nкакой поставить?`, { reply_markup: { inline_keyboard:
        ['paid', 'tee', 'printing', 'sent'].filter(k => k !== o.status).map(k => [{ text: ST[k], callback_data: k === 'sent' ? `sent:${inv}` : `st:${inv}:${k}` }]) } });
      return;
    }
    if (act === 'notrack') { await sPut('state.json', {}); await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'ок, не отправлен' }); return; }
    let answer = '';
    if (act === 'st' && ST[arg] && arg !== 'pending' && arg !== 'sent') {
      o.status = arg; answer = 'статус изменён';
      if (OPEN.includes(arg)) { delete o.sentAt; delete o.track; }
      if (!RULES[arg]) delete o.note; else o.note = RULES[arg];
      await putOrder(o); await tg('answerCallbackQuery', { callback_query_id: cq.id, text: answer });
      await say(card(o), { reply_markup: kb(o) });
      return;
    }
    // кнопка со старой карточки: заказ уже ушёл дальше → не откатываем статус
    const can = { print: ['paid', 'tee'], tee: ['paid'], sent: ['paid', 'tee', 'printing', 'exchange', 'defect'] };
    if (can[act] && !can[act].includes(o.status)) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: `уже: ${ST[o.status]}` }); await say(card(o), { reply_markup: kb(o) }); return; }
    if (act === 'print') { o.status = 'printing'; answer = 'в печати'; }
    if (act === 'tee') { o.status = 'tee'; answer = 'футболка заказана'; }
    if (act === 'sent') {
      await sPut('state.json', { waitTrack: inv, at: Date.now() });
      await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'жду трек' });
      await say(`📹 видео футболки и упаковки снял?\nпришли трек-номер для заказа ${inv} одним сообщением (или «-», если без трека)`, { reply_markup: { inline_keyboard: [[{ text: '✖️ Нет, ещё не отправлен', callback_data: `notrack:${inv}` }]] } });
      return;
    }
    if (act === 'set' && RULES[arg]) { o.status = arg; o.note = RULES[arg]; answer = 'записал'; await say(`заказ ${inv}\n${RULES[arg]}`, { reply_markup: kb(o) }); }
    await putOrder(o);
    if (cq.message && (act === 'print' || act === 'tee')) await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: card(o), parse_mode: 'HTML', reply_markup: kb(o) });
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: answer });
    return;
  }

  let t = (msg.text || '').trim();
  if (MENU[t.toLowerCase()]) t = MENU[t.toLowerCase()];
  if (t === '/preorders' || t === '/leads') {
    if (msg.chat.type !== 'private' || String(msg.chat.id) !== String(env.OWNER_ID)) return;
    const v = await leadsView('leads', 0);
    return void say(v.text, { reply_markup: v.kb });
  }
  const state = (await sGet('state.json')) || {};
  if (state.waitQty && Date.now() - (state.at || 0) < 30 * 6e4 && /^\d{1,3}$/.test(t) && Number(t) > 0) { // количество ввели числом
    await sPut('state.json', { waitSum: state.waitQty, qty: Number(t), at: Date.now() });
    return void say(`${KIND[state.waitQty]} ${Number(t)} шт: сколько потратил всего? напиши число`);
  }
  if (state.waitQty) { await sPut('state.json', {}); state.waitQty = null; }
  if (state.waitSum || state.waitNote) { // учёт: ждём сумму или подпись
    const fresh = Date.now() - (state.at || 0) < 30 * 6e4;
    if (state.waitSum && fresh && sumNum(t)) {
      const mo = await money(), it = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: Date.now(), kind: state.waitSum, sum: sumNum(t) }; if (state.qty) it.qty = state.qty;
      mo.items.push(it); await sPut('money.json', mo);
      if (it.kind === 'other') {
        await sPut('state.json', { waitNote: it.id, at: Date.now() });
        return void say(`${KIND[it.kind]} ${rub(it.sum)}
${it.kind === 'sale' ? 'что продал?' : 'на что?'} (одной строкой)`, { reply_markup: { inline_keyboard: [[{ text: 'пропустить', callback_data: `nn:${it.id}` }], [{ text: '❌ удалить', callback_data: `del:${it.id}` }]] } });
      }
      await sPut('state.json', {});
      return void say(`записал: ${itemText(it)}`, { reply_markup: { inline_keyboard: [[{ text: '❌ удалить', callback_data: `del:${it.id}` }]] } });
    }
    if (state.waitSum && fresh && t && !t.startsWith('/') && !MENU[(msg.text || '').trim().toLowerCase()]) return void say('нужно просто число, например 2400');
    if (state.waitNote && fresh && t && !t.startsWith('/')) {
      const mo = await money(), it = mo.items.find(x => x.id === state.waitNote); await sPut('state.json', {});
      if (it) { it.note = t.slice(0, 80); await sPut('money.json', mo); return void say(`записал: ${itemText(it)} · ${esc(it.note)}`, { reply_markup: { inline_keyboard: [[{ text: '❌ удалить', callback_data: `del:${it.id}` }]] } }); }
      return;
    }
    await sPut('state.json', {}); state.waitSum = state.waitNote = null;
  }
  if (t === '/spend') return void say('что записать?', { reply_markup: { inline_keyboard: [[{ text: KIND.tee, callback_data: 'exp:tee' }, { text: KIND.print, callback_data: 'exp:print' }], [{ text: KIND.pack, callback_data: 'exp:pack' }, { text: KIND.other, callback_data: 'exp:other' }], [{ text: '💰 продал на Авито', callback_data: 'exp:sale' }], [{ text: '♻️ ушла без продажи (брак, обмен)', callback_data: 'exp:loss' }]] } });
  if (state.waitTrack && t.startsWith('/')) await sPut('state.json', {}); // ушёл в команду → трек больше не ждём
  const tt = t.replace(/[\s-]/g, ''), isTrack = t === '-' || /^\d{6,20}$/.test(tt) || /^[A-Z]{2}\d{9}[A-Z]{2}$/i.test(tt); // сдэк: цифры, почта: 14 цифр или RA123456789RU
  if (state.waitTrack && (!isTrack || Date.now() - (state.at || 0) > 30 * 6e4)) { await sPut('state.json', {}); state.waitTrack = null; } // не трек или прошло 30 мин → это обычное сообщение
  if (state.waitTrack && t && !t.startsWith('/')) {
    const o = await getOrder(state.waitTrack); await sPut('state.json', {});
    if (o) { o.status = 'sent'; o.sentAt = Date.now(); o.track = t === '-' ? '' : t.replace(/\s/g, '').toUpperCase(); delete o.note; await putOrder(o); await say(card(o)); await say('закрыто ✅', { reply_markup: menu }); }
    return;
  }
  if (t === '/start' || t === '/help') return void say('кнопки внизу:\n📋 заказы — что надо сделать\n📦 отправленные\n📊 месяц — итоги и отчёт\n➕ расход — закупка, трата или продажа на Авито\n🌍 предзаказы — международные заявки и страны\n\nчтобы найти заказ, пришли ник телеграма, телефон, почту, индекс, номер заказа или трек', { reply_markup: menu });
  if (t === '/orders') { const v = await ordersView(0); return void say(v.text, { reply_markup: v.kb }); }
  if (t === '/sent') { const v = await sentView(0); return void say(v.text, { reply_markup: v.kb }); }
  if (t && !t.startsWith('/')) { // поиск: ник, телефон, почта, номер заказа, трек
    const q = t.toLowerCase().replace(/^@/, '').replace(/^(https?:\/\/)?t\.me\//, ''), dg = q.replace(/\D/g, '');
    const hit = (o) => (o.tg && o.tg.toLowerCase() === q) || String(o.inv) === q || (/^\d{6}$/.test(q) && o.index === q) || (o.track && o.track.toLowerCase() === q)
      || (dg.length >= 7 && String(o.phone || '').replace(/\D/g, '').slice(-10).endsWith(dg.slice(-10)))
      || (q.length >= 3 && [o.email, o.tg].some(v => String(v || '').toLowerCase().includes(q)));
    const os = (await allOrders()).filter(o => o.status !== 'pending' && hit(o)).sort((a, b) => b.paidAt - a.paidAt).slice(0, 10);
    if (!os.length) return void say('ничего не нашёл. ищу по нику телеграма, телефону, почте, индексу, номеру заказа или треку', { reply_markup: menu });
    if (os.length === 1) return void say(card(os[0]), { reply_markup: kb(os[0]) });
    return void say(`нашёл ${os.length}:\n\n` + os.map(o => `${ST[o.status].split(' ')[0]} ${esc(o.title.split(' ')[0])} ${o.size} · ${esc(o.name)} · ${dayW(o.paidAt)}`).join('\n'),
      { reply_markup: { inline_keyboard: os.map(o => [{ text: `${o.title.split(' ')[0]} ${o.size} · ${o.name.split(' ')[0]} №${o.inv}`.slice(0, 60), callback_data: `open:${o.inv}` }]) } });
  }
  if (t === '/all') {
    const os = (await allOrders()).filter(o => o.status !== 'pending').sort((a, b) => b.paidAt - a.paidAt).slice(0, 10);
    return void say(os.length ? os.map(o => `${ST[o.status]} ${o.inv} · ${esc(o.title)} ${o.size} · ${day(o.paidAt)}`).join('\n') : 'заказов пока нет');
  }
  if (t === '/month') {
    const B = books(await allOrders(), (await money()).items), r = B.m[mkey(Date.now())] || { n: 0, in: 0, ship: 0, fee: 0, tax: 0, cogs: 0, loss: 0, pack: 0, other: 0, net: 0 };
    const L = (a, v) => v ? `\n${a}: −${rub(v)}` : '';
    return void say(`<b>этот месяц</b>\nпродано: ${r.n}\nпришло: ${rub(r.in)}` + L('футболки с печатью', r.cogs) + L('ушли без продажи', r.loss) + L('доставка', r.ship) + L('комиссия', r.fee) + L('налог', r.tax) + L('упаковка', r.pack) + L('другое', r.other)
      + `\n<b>заработал: ${r.net < 0 ? '−' : ''}${rub(Math.abs(r.net))}</b>` + stockLine(B) + (B.unit ? '' : '\n⚠️ закупок пока нет, футболки и печать не вычтены'),
      { reply_markup: { inline_keyboard: [[{ text: '📊 подробный отчёт', web_app: { url: REPORT_URL } }]] } });
  }
}

// ---------- обработчик ----------
exports.handler = async (ev, ctx) => {
  try {
    TOKEN = (ctx && ctx.token && ctx.token.access_token) || '';
    if (ev.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors, body: '' };
    const q = ev.queryStringParameters || {};
    const raw = ev.isBase64Encoded ? Buffer.from(ev.body || '', 'base64').toString() : (ev.body || '');
    const isTimer = ev.messages && ev.messages[0] && String((ev.messages[0].event_metadata || {}).event_type || '').toLowerCase().includes('timer');

    if (q.a === 'pochta') { const p = await pochta(String(q.to || '')); return ok({ price: p.price }); }


    if (q.a === 'interest') {
      if (ev.httpMethod === 'GET') return ok({ready:!!(env.BUCKET && env.OWNER_ID && TOKEN)});
      if (ev.httpMethod !== 'POST' || raw.length > 4096) return bad('Invalid request');
      if (!env.BUCKET || !env.OWNER_ID) return bad('Service unavailable',503);
      let b; try { b=JSON.parse(raw); } catch (_) { return bad('Invalid request'); }
      if (!b || b.website || b.consent !== true || !Object.prototype.hasOwnProperty.call(PRICES,b.id) || !SIZES.includes(b.size)) return bad('Invalid request');
      const email = cleanLead(b.email, 255).toLowerCase(), country = leadCountry(b.country);
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !country) return bad('Check your details');
      const key = crypto.createHash('sha256').update(email+'|'+b.id+'|'+b.size).digest('hex');
      const path = 'interest/' + key + '.json';
      const lead = {
        created: Date.now(), id: b.id, size: b.size, email, country,
        postal: cleanLead(b.postal, 20), src: cleanLead(b.src, 20),
        launchEmail: b.launchEmail === true, notificationPending: true,
      };
      if (await sPut(path, lead, { 'If-None-Match': '*' })) {
        try { await notifyLead(path, lead); } catch (e) { console.error('interest notification pending'); }
      } else if (lead.launchEmail && !await updateLead(path, { launchEmail: true })) return bad('Try again', 409);
      return ok({accepted:true});
    }

    if (q.a === 'pay') {
      const b = JSON.parse(raw || '{}');
      const pr = PRICES[b.id]; if (!pr || !SIZES.includes(b.size)) return bad('нет такого товара');
      let ship, shipRaw;
      if (b.ship === 'cdek') { ship = zoneOf(b.reg); if (!ship) return bad('в этот регион только почтой россии'); shipRaw = Math.round(ship / 1.12); }
      else if (b.ship === 'pochta') { const p = await pochta(String(b.index || '')); ship = p.price; shipRaw = p.raw; }
      else return bad('нет доставки');
      if (!env.ROBO_PASS1 || !env.BUCKET) return bad('оплата ещё не настроена', 503);
      const sum = pr[1] + ship;
      let inv = Math.floor(Date.now() / 1000) % 1e9; // номер заказа = InvId Robokassa
      while (await getOrder(inv)) inv++; // два заказа в одну секунду
      const s = (v, n) => String(v || '').slice(0, n);
      const o = { inv, status: 'pending', created: Date.now(), id: b.id, title: pr[0], size: b.size, price: pr[1], way: b.ship, reg: s(b.reg, 60), index: s(b.index, 6),
        addr: s(b.addr, 300), name: s(b.name, 100), phone: s(b.phone, 40), email: s(b.email, 100), tg: nick(b.tg), src: s(b.src, 20) || 'напрямую', comment: s(b.comment, 300), ship, shipRaw, sum };
      await putOrder(o);
      // чек самозанятого: что именно продано (название попадает в чек «Мой налог»). ROBO_RECEIPT=0 отключает
      const item = (name, s) => ({ name, quantity: 1, sum: s, payment_method: 'full_payment', payment_object: 'service', tax: 'none' });
      const receipt = env.ROBO_RECEIPT === '0' ? '' : JSON.stringify({ items: [item(`Изготовление футболки с принтом по индивидуальному заказу (${pr[0]}, ${b.size})`, pr[1]), item('Доставка', ship)] });
      const sig = md5(`${LOGIN}:${sum}:${inv}${receipt ? ':' + receipt : ''}:${env.ROBO_PASS1}`);
      return ok({ login: LOGIN, sum, ship, inv, sig, receipt, test: env.ROBO_TEST === '1' ? 1 : 0 });
    }

    if (q.a === 'result') { // Robokassa ResultURL (метод POST)
      const p = Object.fromEntries(new URLSearchParams(raw || '').entries());
      const good = env.ROBO_PASS2 && md5(`${p.OutSum}:${p.InvId}:${env.ROBO_PASS2}`).toUpperCase() === String(p.SignatureValue || '').toUpperCase();
      if (!good) return { statusCode: 400, body: 'bad sign' };
      const o = await getOrder(p.InvId);
      if (o && o.status === 'pending') {
        await markPaid(o, p.OutSum);
      } else if (!o) await say(`⚠️ пришла оплата ${esc(p.OutSum)} ₽ по заказу ${esc(p.InvId)}, но заказа нет в базе. проверь в кабинете Robokassa.`);
      return { statusCode: 200, headers: { 'Content-Type': 'text/plain' }, body: `OK${p.InvId}` };
    }

    if (q.a === 'report') { // страница отчёта (Telegram Mini App): только владелец, без личных данных покупателей
      const b = JSON.parse(raw || '{}');
      if (!checkInit(b.init)) return bad('нет доступа', 403);
      const mo = await money();
      if (b.del) { mo.items = mo.items.filter(x => x.id !== String(b.del)); await sPut('money.json', mo); }
      const B = books(await allOrders(), mo.items);
      return ok({ ...B, now: mkey(Date.now()), items: mo.items.map(i => ({ ...i, qty: QTY(i) })) });
    }

    if (q.a === 'tg') {
      const hs = ev.headers || {};
      const got = hs['X-Telegram-Bot-Api-Secret-Token'] || hs['x-telegram-bot-api-secret-token'];
      if (!env.TG_SECRET || got !== env.TG_SECRET) return { statusCode: 403, body: '' };
      OUT = [];
      try { await onUpdate(JSON.parse(raw || '{}')); } catch (e) { console.error('tg', e); if (env.OWNER_ID) OUT.push({ method: 'sendMessage', p: { chat_id: env.OWNER_ID, text: '⚠️ не получилось: ' + String(e.message || e).slice(0, 300) + '\nпопробуй ещё раз через минуту' } }); } // всегда 200, иначе Telegram будет слать то же сообщение снова
      const calls = OUT; OUT = null;
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: env.BOT_TOKEN, calls }) };
    }

    if (q.a === 'ack') { // мостик отправил эти сообщения → удаляем
      const hs = ev.headers || {};
      const got = hs['X-Telegram-Bot-Api-Secret-Token'] || hs['x-telegram-bot-api-secret-token'];
      if (!env.TG_SECRET || got !== env.TG_SECRET) return { statusCode: 403, body: '' };
      const keys = (JSON.parse(raw || '[]') || []).filter(k => /^outbox\/[\w-]+\.json$/.test(k));
      await Promise.all(keys.map(sDel));
      return { statusCode: 200, body: 'ok' };
    }

    if (q.a === 'outbox') { // мостик забирает накопившиеся сообщения
      const hs = ev.headers || {};
      const got = hs['X-Telegram-Bot-Api-Secret-Token'] || hs['x-telegram-bot-api-secret-token'];
      if (!env.TG_SECRET || got !== env.TG_SECRET) return { statusCode: 403, body: '' };
      const full = new Date().getUTCMinutes() % 10 === 0; // раз в 10 минут: сверка и полный просмотр очереди
      if (full) { try { await reconcile(); } catch (e) { console.error('reconcile', e); } }
      const calls = await outboxTake(full);
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: env.BOT_TOKEN, calls }) };
    }

    // репозиторий публичный: служебные адреса только с секретом (заголовок или ?k=)
    const hs0 = ev.headers || {};
    const secretOk = !!env.TG_SECRET && [hs0['X-Telegram-Bot-Api-Secret-Token'], hs0['x-telegram-bot-api-secret-token'], q.k].includes(env.TG_SECRET);
    if ((q.a === 'cron' || q.a === 'setup') && !isTimer && !secretOk) return { statusCode: 403, body: '' };

    if (q.a === 'cron' || isTimer) {
      try {
        for (const key of await leadKeys()) {
          const lead = await sGet(key);
          if (!lead) continue;
          if (Date.now() - lead.created >= LEAD_TTL) await sDel(key);
          else if (lead.notificationPending) {
            try { await notifyLead(key, lead); } catch (e) { console.error('interest notification pending'); }
          }
        }
      } catch (e) { console.error('interest maintenance failed'); }
      const late = (await allOrders()).filter(o => OPEN.includes(o.status) && o.paidAt && Date.now() - o.paidAt > REMIND_DAYS * 864e5);
      if (late.length) await say(`⏰ давно не отправлены (${late.length}):\n` + late.slice(0, 30).map(o => `${o.inv} · ${esc(o.title)} ${o.size} · оплачен ${day(o.paidAt)}, отправить до ${day(o.paidAt + SEND_DAYS * 864e5)}`).join('\n') + (late.length > 30 ? '\n…все в 📋 заказы' : ''));
      return { statusCode: 200, body: 'ok' };
    }

    if (q.a === 'probe') { // проверка, какие сервисы видны из облака
      const hosts = ['https://api.telegram.org', 'https://cloudflare.com', 'https://workers.dev', 'https://deno.com', 'https://vercel.com', 'https://api.vk.com/method/utils.getServerTime', 'https://platform-api.max.ru', 'https://ya.ru'];
      const res = {};
      await Promise.all(hosts.map(async h => { const t = Date.now(); try { const r = await fetch(h, { signal: AbortSignal.timeout(6000) }); res[h] = r.status + ' за ' + (Date.now() - t) + ' мс'; } catch (e) { res[h] = 'нет: ' + (e.cause ? (e.cause.code || e.cause.message) : e.message); } }));
      return ok(res);
    }
    if (q.a === 'setup') { // один раз: привязать вебхук бота к этой функции
      const url = env.TG_API ? env.TG_API.replace(/\/$/, '') + '/hook' : `https://functions.yandexcloud.net/${ctx.functionName}?a=tg`; // Telegram не достаёт до облака напрямую → через мостик
      const r = await tgDirect('setWebhook', { url, secret_token: env.TG_SECRET, allowed_updates: ['message', 'callback_query'] });
      await tgDirect('setMyCommands', { commands: [{ command: 'orders', description: 'актуальные заказы' }, { command: 'sent', description: 'отправленные' }, { command: 'month', description: 'итоги месяца' }, { command: 'spend', description: 'записать расход' }, { command: 'all', description: 'последние заказы' }] });
      return ok({ webhook: r.ok ? 'ок' : r.description });
    }
    return bad('?');
  } catch (e) { const c = e.cause; return bad(e.message + (c ? ' / ' + (c.code || c.message) : ''), 500); }
};
