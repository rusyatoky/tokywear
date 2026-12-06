// Cloudflare Worker: мостик Яндекс Облако → Telegram (api.telegram.org недоступен из РФ-облаков)
export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/bot')) return new Response('ok');
    return fetch('https://api.telegram.org' + u.pathname + u.search, {
      method: req.method,
      headers: { 'Content-Type': req.headers.get('Content-Type') || 'application/json' },
      body: req.method === 'GET' ? undefined : await req.arrayBuffer(),
    });
  },
};
