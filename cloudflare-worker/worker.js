const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const UPSTREAM = 'https://paktrainlive.com';

const HEADERS = {
  'user-agent': UA,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'sec-ch-ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'same-origin',
  'upgrade-insecure-requests': '1',
  referer: UPSTREAM + '/',
};

function extractRides(html) {
  const candidates = [html];
  if (html.includes('\\"initialRides\\":[')) candidates.push(html.replace(/\\"/g, '"'));

  for (const text of candidates) {
    const marker = '"initialRides":[';
    let pos = text.indexOf(marker);
    while (pos !== -1) {
      const start = pos + marker.length;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end > start) {
        try {
          const parsed = JSON.parse(text.slice(start, end));
          if (Array.isArray(parsed) && parsed.length) return parsed;
        } catch (e) {}
      }
      pos = text.indexOf(marker, pos + marker.length);
    }
  }
  return null;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (env.RELAY_SECRET && request.headers.get('x-relay-key') !== env.RELAY_SECRET) {
      return json({ error: 'unauthorized' }, 401);
    }

    if (url.pathname === '/health') return json({ ok: true, colo: request.cf?.colo });

    if (url.pathname === '/snapshot') {
      const res = await fetch(UPSTREAM + '/trains', { headers: HEADERS, cf: { cacheTtl: 3, cacheEverything: true } });
      if (!res.ok) return json({ error: 'upstream_' + res.status, cfMitigated: res.headers.get('cf-mitigated') }, 502);

      const rides = extractRides(await res.text());
      if (!rides) return json({ error: 'no_data', challenge: true }, 502);
      return json({ via: 'worker', count: rides.length, data: rides });
    }

    if (url.pathname === '/stream') {
      const res = await fetch(UPSTREAM + '/api/stream', {
        headers: { ...HEADERS, accept: 'text/event-stream, */*', 'accept-encoding': 'identity' },
      });
      if (!res.ok) return json({ error: 'upstream_' + res.status }, 502);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const started = Date.now();

      while (Date.now() - started < 12000) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const m = buf.match(/event: rides:snapshot\r?\ndata: (.+?)\r?\n/);
        if (m) {
          try { await reader.cancel(); } catch (e) {}
          try {
            return json({ via: 'worker', data: JSON.parse(m[1].trim()) });
          } catch (e) {
            return json({ error: 'bad_json' }, 502);
          }
        }
      }
      try { await reader.cancel(); } catch (e) {}
      return json({ error: 'no_event' }, 504);
    }

    return json({ routes: ['/health', '/snapshot', '/stream'] });
  },
};