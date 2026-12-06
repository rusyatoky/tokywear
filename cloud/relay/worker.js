// Cloudflare Worker: мостик между Telegram и Яндекс Облаком (напрямую они друг до друга не достают)
const FN = 'https://functions.yandexcloud.net/d4e9o1sq0n3od7ua1bsr?a=tg';
export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/hook' && req.method === 'POST') {
      const r = await fetch(FN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '' },
        body: await req.arrayBuffer(),
      });
      return new Response('', { status: r.status });
    }
    if (!u.pathname.startsWith('/bot')) return new Response('ok');
    return fetch('https://api.telegram.org' + u.pathname + u.search, {
      method: req.method,
      headers: { 'Content-Type': req.headers.get('Content-Type') || 'application/json' },
      body: req.method === 'GET' ? undefined : await req.arrayBuffer(),
    });
  },
};
