/* Vercel Function: relays the app's AI calls and adds the API keys on the
   server, so no key ever reaches the browser.

   Vercel only discovers functions in an `api/` folder at the project root,
   which is why this file lives here rather than under hosting/vercel/.
   `bash hosting/build-site.sh vercel` copies it into the site folder.

   Set GROQ_API_KEY, GEMINI_API_KEY and/or ANTHROPIC_API_KEY under
   Project -> Settings -> Environment Variables, then redeploy.

   Routes (vercel.json rewrites /api/* here):
     GET  /api/health                                -> which keys are set
     POST /api/groq/chat/completions                 -> Groq
     GET  /api/groq/models
     POST /api/gemini/models/<model>:generateContent -> Google Gemini
     GET  /api/gemini/models
     POST /api/claude/messages                       -> Anthropic Claude
     GET  /api/claude/models

   Free tier (Hobby): 1,000,000 invocations and 100 GB of transfer a month,
   and a function may run for 300 s -- long enough for a slow Claude reply.
   Hobby pauses the project when a limit is reached instead of billing, so
   this layer cannot run up a surprise cost. */

const MAX_BODY = 400 * 1024;   // a resume plus a posting is well under this

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

/* provider -> { key env var, upstream base, allowed routes } */
const PROVIDERS = {
  groq: {
    env: 'GROQ_API_KEY', base: 'https://api.groq.com/openai/v1/',
    routes: [{ method: 'POST', test: p => p === 'chat/completions' }, { method: 'GET', test: p => p === 'models' }],
    headers: key => ({ 'authorization': 'Bearer ' + key })
  },
  gemini: {
    env: 'GEMINI_API_KEY', base: 'https://generativelanguage.googleapis.com/v1beta/',
    routes: [{ method: 'POST', test: p => /^models\/[\w.-]+:generateContent$/.test(p) }, { method: 'GET', test: p => p === 'models' }],
    headers: key => ({ 'x-goog-api-key': key })
  },
  claude: {
    env: 'ANTHROPIC_API_KEY', base: 'https://api.anthropic.com/v1/',
    routes: [{ method: 'POST', test: p => p === 'messages' }, { method: 'GET', test: p => p === 'models' }],
    headers: key => ({
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    })
  }
};

/* The relayed path, e.g. 'groq/chat/completions'.

   Vercel's docs do not promise whether a rewritten request shows the
   function the original path or the rewritten one, so take it from
   whichever of the two is present: vercel.json passes it as ?path=, and if
   a deployment ever delivers the original URL instead, the pathname still
   has it. Either way the function sees the same string. */
function relayPath(url) {
  const q = (url.searchParams.get('path') || '').replace(/^\/+/, '');
  if (q) return q;
  return url.pathname.replace(/^\/api\/relay\/?/, '').replace(/^\/api\/?/, '');
}

/* What to forward upstream: the caller's own query string (Gemini's model
   list uses ?pageSize=200), minus the internal ?path= above. */
function upstreamSearch(url) {
  const p = new URLSearchParams(url.search);
  p.delete('path');
  const s = p.toString();
  return s ? '?' + s : '';
}

async function handler(request) {
  const url = new URL(request.url);
  const parts = relayPath(url).split('/').filter(Boolean);
  const env = process.env;

  if (parts.join('/') === 'health') {
    return json({ ok: true, relay: 'ai', keys: { groq: !!env.GROQ_API_KEY, gemini: !!env.GEMINI_API_KEY, claude: !!env.ANTHROPIC_API_KEY } });
  }

  const spec = PROVIDERS[parts[0]];
  const path = parts.slice(1).join('/');
  if (!spec) return json({ error: { message: 'Not found.' } }, 404);
  const route = spec.routes.find(r => r.test(path));
  if (!route) return json({ error: { message: 'Not found.' } }, 404);
  if (request.method !== route.method) return json({ error: { message: 'Method not allowed.' } }, 405);
  const key = env[spec.env];
  if (!key) return json({ error: { message: `${spec.env} is not set on the server. Add it under Settings -> Environment Variables, then redeploy.` } }, 500);

  // Only this site's own pages may use the relay (blocks other websites
  // from spending the quota; direct scripts are limited by the providers'
  // own rate limits).
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return json({ error: { message: 'Forbidden.' } }, 403);

  let body;
  if (route.method === 'POST') {
    body = await request.text();
    if (body.length > MAX_BODY) return json({ error: { message: 'Request too large.' } }, 413);
  }

  const upstream = await fetch(spec.base + path + upstreamSearch(url), {
    method: route.method,
    headers: Object.assign({ 'content-type': 'application/json' }, spec.headers(key)),
    body,
    // Stop paying for the rewrite once the visitor closes the tab.
    signal: request.signal
  });

  // Pass the body straight through so Claude's server-sent-event stream
  // reaches the browser as it arrives, and keep the upstream type.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'cache-control': 'no-store'
    }
  });
}

export const config = { runtime: 'nodejs', maxDuration: 300 };

// Vercel's Web handler: one fetch() for every method, routed by pathname.
export default { fetch: handler };
