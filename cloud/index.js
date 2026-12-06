// toky: функция Яндекс Облака (Node.js 18+).
// 1) GET  ?a=pochta&to=<индекс>            → цена Почты России до отделения покупателя
// 2) POST ?a=pay  {id,size,ship,reg|index} → сумма считается ЗДЕСЬ, подпись Robokassa
// Пароль Robokassa: переменная окружения ROBO_PASS1 (в консоли, не в коде).
const crypto = require('crypto');

const LOGIN = 'toky';
const FROM_INDEX = process.env.FROM_INDEX || '115211';   // индекс отделения, откуда отправляем
const PRICES = { nino: 2490, miku: 2490, itsuki: 2490 };   // цены = как на сайте
const SIZES = ['S', 'M', 'L', 'XL'];
const ZONE = { msk: 290, mo: 350, spb: 350, c: 420, s: 490, k: 550, u: 550, n: 550, kr: 550, kg: 750, sib: 750, dv: 1300 };
const REG = require('./regions.json');                     // [["Москва","msk"], ...] как на сайте
const POCHTA_MARGIN = 1.10;                                // запас 10% к тарифу Почты
const POCHTA_MIN = 300;

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json' };
const ok = (b) => ({ statusCode: 200, headers: cors, body: JSON.stringify(b) });
const bad = (m, c = 400) => ({ statusCode: c, headers: cors, body: JSON.stringify({ error: m }) });

async function pochta(to) {
  if (!/^\d{6}$/.test(to)) throw new Error('индекс должен быть из 6 цифр');
  // 4030 = посылка обыкновенная, 500 г, упаковка своя
  const u = `https://tariff.pochta.ru/v2/calculate/tariff?json&object=4030&from=${FROM_INDEX}&to=${to}&weight=500`;
  const r = await fetch(u); const j = await r.json();
  if (!j || !j.paynds) throw new Error((j && j.errors && j.errors[0] && j.errors[0].msg) || 'почта не посчитала');
  const raw = j.paynds / 100;                              // копейки → рубли, с НДС
  return { raw, price: Math.max(POCHTA_MIN, Math.ceil(raw * POCHTA_MARGIN / 10) * 10) };
}

exports.handler = async (ev) => {
  try {
    if (ev.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors, body: '' };
    const q = ev.queryStringParameters || {};
    if (q.a === 'pochta') { const p = await pochta(String(q.to || '')); return ok({ price: p.price }); }
    if (q.a === 'pay') {
      const b = JSON.parse(ev.isBase64Encoded ? Buffer.from(ev.body, 'base64').toString() : ev.body || '{}');
      const price = PRICES[b.id]; if (!price || !SIZES.includes(b.size)) return bad('нет такого товара');
      let ship;
      if (b.ship === 'cdek') { const x = REG.find(r => r[0] === b.reg); if (!x) return bad('нет региона'); ship = ZONE[x[1]]; }
      else if (b.ship === 'pochta') ship = (await pochta(String(b.index || ''))).price;
      else return bad('нет доставки');
      const sum = price + ship;
      const pass = process.env.ROBO_PASS1; if (!pass) return bad('оплата ещё не настроена', 503);
      const sig = crypto.createHash('md5').update(`${LOGIN}:${sum}::${pass}`).digest('hex');
      return ok({ login: LOGIN, sum, ship, sig });
    }
    return bad('?');
  } catch (e) { return bad(e.message); }
};
