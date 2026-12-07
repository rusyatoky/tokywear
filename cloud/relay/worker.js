// Cloudflare Worker: мостик между Telegram и Яндекс Облаком.
// С 7.12 облако не достаёт до workers.dev, поэтому всё общение идёт только отсюда:
//  /hook     Telegram → функция (?a=tg), функция отвечает списком вызовов → мостик шлёт их в Telegram
//  по таймеру раз в минуту забирает очередь функции (?a=outbox): новые заказы, напоминания
// Переменная мостика: TG_SECRET (та же строка, что в функции).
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
    const r = await fetch(FN + '?a=outbox', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': env.TG_SECRET } });
    if (r.ok) await run(await r.json().catch(() => null));
  },
};
