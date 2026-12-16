// Cloudflare Worker: мостик между Telegram и Яндекс Облаком.
// С 7.12 облако не достаёт до workers.dev, поэтому всё общение идёт только отсюда:
//  /hook     Telegram → функция (?a=tg), функция отвечает списком вызовов → мостик шлёт их в Telegram
//  по таймеру раз в минуту забирает очередь функции (?a=outbox): новые заказы, напоминания
// Переменные мостика: TG_SECRET (та же строка, что в функции), BOT_TOKEN и OWNER_ID (для сторожа: пишет, если облако не отвечает).
const FN = 'https://functions.yandexcloud.net/d4e9o1sq0n3od7ua1bsr';

// шлём вызовы в Telegram; возвращаем ключи очереди, которые можно удалить
async function run(j) {
  const done = [];
  if (!j || !j.token || !Array.isArray(j.calls)) return done;
  for (const c of j.calls) {
    let st = 0;
    for (let i = 0; i < 2 && !(st >= 200 && st < 300); i++) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${j.token}/${c.method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.p) });
        st = r.status;
        if (st === 400 && c.p && c.p.parse_mode) { // сломалась разметка → шлём простым текстом, но всё равно шлём
          const p = { ...c.p, text: String(c.p.text || '').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') };
          delete p.parse_mode;
          st = (await fetch(`https://api.telegram.org/bot${j.token}/${c.method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) })).status;
        }
        if (st >= 400 && st < 500 && st !== 429) break; // ошибка в самом сообщении: повтор не поможет
      } catch (e) { await new Promise(z => setTimeout(z, 500)); }
    }
    // доставлено или безнадёжно (4xx) → удалить из очереди; сеть/429/5xx → оставить до следующей минуты
    if (c.key && st && (st < 500 && st !== 429)) done.push(c.key);
  }
  return done;
}

async function sendStudyDigest(req, env) {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (!env.STUDY_DIGEST_KEY || !env.OWNER_ID || !env.BOT_TOKEN) {
    return new Response(null, { status: 503 });
  }

  const encoder = new TextEncoder();
  const expected = encoder.encode(`Bearer ${env.STUDY_DIGEST_KEY}`);
  const supplied = encoder.encode(req.headers.get('Authorization') || '');
  if (expected.length !== supplied.length || !crypto.subtle.timingSafeEqual(expected, supplied)) {
    return new Response(null, { status: 403 });
  }

  let payload;
  try {
    payload = await req.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  if (typeof payload?.text !== 'string' || !payload.text.trim() || payload.text.length > 3500) {
    return new Response(null, { status: 400 });
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.OWNER_ID,
        text: payload.text,
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok && (await response.json()).ok) return Response.json({ ok: true });
  } catch {
    // Reply without including the bot token, request URL or digest content.
  }
  return Response.json({ ok: false }, { status: 502 });
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/study-digest') return sendStudyDigest(req, env);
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
    // проход к Telegram только для своего бота (репозиторий публичный, иначе мостиком мог бы пользоваться кто угодно)
    if (!env.BOT_TOKEN || !u.pathname.startsWith(`/bot${env.BOT_TOKEN}/`)) return new Response('forbidden', { status: 403 });
    return fetch('https://api.telegram.org' + u.pathname + u.search, {
      method: req.method,
      headers: { 'Content-Type': req.headers.get('Content-Type') || 'application/json' },
      body: req.method === 'GET' ? undefined : await req.arrayBuffer(),
    });
  },
  async scheduled(ev, env) {
    if (!env.TG_SECRET) { if (Math.floor(ev.scheduledTime / 60000) % 60 === 0) await alert(env, '⚠️ в мостике не задана переменная TG_SECRET: уведомления о заказах не приходят'); return; }
    let r = null, err = '';
    for (let i = 0; i < 2 && !(r && r.ok); i++) { // вторая попытка через 5 с, чтобы не тревожить из-за разового сбоя
      if (i) await new Promise(z => setTimeout(z, 5000));
      try { r = await fetch(FN + '?a=outbox', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': env.TG_SECRET }, signal: AbortSignal.timeout(25000) }); err = r.ok ? '' : 'ответ ' + r.status; }
      catch (e) { r = null; err = e.message; }
    }
    if (r && r.ok) {
      const done = await run(await r.json().catch(() => null));
      if (done.length) await fetch(FN + '?a=ack', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': env.TG_SECRET }, body: JSON.stringify(done) }).catch(() => {});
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
