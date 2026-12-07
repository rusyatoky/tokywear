// Cloudflare Worker: мостик между Telegram и Яндекс Облаком.
// С 7.12 облако не достаёт до workers.dev, поэтому всё общение идёт только отсюда:
//  /hook     Telegram → функция (?a=tg), функция отвечает списком вызовов → мостик шлёт их в Telegram
//  по таймеру раз в минуту забирает очередь функции (?a=outbox): новые заказы, напоминания
// Переменные мостика: TG_SECRET (та же строка, что в функции), BOT_TOKEN и OWNER_ID (для сторожа: пишет, если облако не отвечает).
const FN = 'https://functions.yandexcloud.net/d4e9o1sq0n3od7ua1bsr';

async function run(j) {
  if (!j || !j.token || !Array.isArray(j.calls)) return;
  for (const c of j.calls) {
    for (let i = 0; i < 2; i++) {
      try {
        await fetch(`https://api.telegram.org/bot${j.token}/${c.method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.p) });
        break;
      } catch (e) { await new Promise(z => setTimeout(z, 500)); }
    }
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/hook' && req.method === 'POST') {
      const r = await fetch(FN + '?a=tg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '' },
        body: await req.arrayBuffer(),
      });
      if (r.ok) await run(await r.json().catch(() => null));
      return new Response('', { status: r.status });
    }
    if (!u.pathname.startsWith('/bot')) return new Response('ok');
    return fetch('https://api.telegram.org' + u.pathname + u.search, {
      method: req.method,
      headers: { 'Content-Type': req.headers.get('Content-Type') || 'application/json' },
      body: req.method === 'GET' ? undefined : await req.arrayBuffer(),
    });
  },
  async scheduled(ev, env) {
    if (!env.TG_SECRET) return;
    let r = null, err = '';
    for (let i = 0; i < 2 && !(r && r.ok); i++) { // вторая попытка через 5 с, чтобы не тревожить из-за разового сбоя
      if (i) await new Promise(z => setTimeout(z, 5000));
      try { r = await fetch(FN + '?a=outbox', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': env.TG_SECRET }, signal: AbortSignal.timeout(15000) }); err = r.ok ? '' : 'ответ ' + r.status; }
      catch (e) { r = null; err = e.message; }
    }
    if (r && r.ok) {
      await run(await r.json().catch(() => null));
      if (down) { down = 0; await alert(env, '✅ облако снова на связи'); }
      return;
    }
    // сторож: облако не отвечает → пишем владельцу сразу и потом раз в 30 минут
    const min = Math.floor(ev.scheduledTime / 60000);
    if (!down || min % 30 === 0) await alert(env, `⚠️ облако не отвечает (${err}). бот и уведомления о заказах не работают, пока оно недоступно.`);
    if (!down) down = 1;
  },
};

let down = 0;
async function alert(env, text) {
  if (!env.BOT_TOKEN || !env.OWNER_ID) return;
  try { await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.OWNER_ID, text }) }); } catch (e) {}
}
