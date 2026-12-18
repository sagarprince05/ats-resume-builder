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

/* ---------------- spending guards ----------------
   The relay spends the site owner's keys, and the Claude one is paid. So
   that a stranger's script cannot use it as a free API:
   1. a POST must come from a page on this site. Browsers always send
      Origin with a POST, so the app passes; a script has to forge it;
   2. each visitor (by IP) gets a few calls an hour, and the instance as a
      whole a ceiling, so even a forged Origin cannot run up a bill;
   3. a request must look like the app's own: a known Claude model, a
      bounded token budget and no tools.
   Counts live in memory, per warm instance. Many cold instances at once
   could exceed them, so also set a monthly spend limit in the Anthropic
   console. Tune with RELAY_<PROVIDER>_PER_IP / RELAY_<PROVIDER>_PER_HOUR,
   RELAY_MAX_TOKENS and RELAY_CLAUDE_MODELS. */
const HOUR = 3600 * 1000;
const LIMITS = { claude: { ip: 16, all: 150 }, groq: { ip: 60, all: 1500 }, gemini: { ip: 60, all: 1500 } };
const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const CLAUDE_FIELDS = new Set(['model', 'max_tokens', 'stream', 'thinking', 'output_config', 'fallbacks', 'system', 'messages', 'temperature']);
const CLAUDE_MAX_BODY = 200 * 1024;
const hits = new Map();

const num = (v, d) => { const n = parseInt(v, 10); return n > 0 ? n : d; };

/* Minutes to wait if this call would pass a limit, else 0 (and count it). */
function takeSlot(provider, ip, env, now = Date.now()) {
  const P = provider.toUpperCase();
  const lim = LIMITS[provider];
  const keys = [[provider + '|' + ip, num(env['RELAY_' + P + '_PER_IP'], lim.ip)], [provider + '|*', num(env['RELAY_' + P + '_PER_HOUR'], lim.all)]];
  if (hits.size > 5000) hits.clear();
  for (const [k, max] of keys) {
    const list = (hits.get(k) || []).filter(t => now - t < HOUR);
    hits.set(k, list);
    if (list.length >= max) return Math.max(1, Math.ceil((HOUR - (now - list[0])) / 60000));
  }
  for (const [k] of keys) hits.get(k).push(now);
  return 0;
}

/* Why a request body is refused, or '' when it is fine. */
function badBody(provider, text, env) {
  let j;
  try { j = JSON.parse(text); } catch (e) { return 'The request body is not JSON.'; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'The request body must be a JSON object.';
  const cap = num(env.RELAY_MAX_TOKENS, 32000);
  const inRange = t => t == null || (Number.isInteger(t) && t >= 1 && t <= cap);
  if (provider === 'claude') {
    if (text.length > CLAUDE_MAX_BODY) return 'Request too large.';
    const models = env.RELAY_CLAUDE_MODELS ? String(env.RELAY_CLAUDE_MODELS).split(',').map(s => s.trim()).filter(Boolean) : CLAUDE_MODELS;
    if (!models.includes(j.model)) return 'That Claude model is not offered by this site.';
    if (j.max_tokens == null || !inRange(j.max_tokens)) return `max_tokens must be between 1 and ${cap}.`;
    const extra = Object.keys(j).find(k => !CLAUDE_FIELDS.has(k));
    if (extra) return `The field "${extra}" is not offered by this site.`;
    if (!Array.isArray(j.messages) || j.messages.length < 1 || j.messages.length > 2) return 'Send one user message.';
  } else if (provider === 'groq') {
    if (j.tools || j.functions) return 'Tools are not offered by this site.';
    if (!inRange(j.max_completion_tokens) || !inRange(j.max_tokens)) return `The token budget must be between 1 and ${cap}.`;
  } else if (provider === 'gemini') {
    if (j.tools || j.cachedContent) return 'Tools are not offered by this site.';
    if (!inRange(j.generationConfig && j.generationConfig.maxOutputTokens)) return `maxOutputTokens must be between 1 and ${cap}.`;
  }
  return '';
}

/* The page's own origin as the browser saw it. Behind a rewrite or proxy
   the function's URL can carry an internal host, so x-forwarded-host is
   accepted too; RELAY_ALLOWED_ORIGINS adds extra sites (comma separated). */
function fromThisSite(origin, url, request, env) {
  if (!origin) return false;
  if (origin === url.origin) return true;
  const fwd = request.headers.get('x-forwarded-host');
  if (fwd && origin === 'https://' + fwd.split(',')[0].trim()) return true;
  return String(env.RELAY_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean).includes(origin);
}

/* Vercel sets x-real-ip and x-forwarded-for itself, so callers cannot spoof them. */
const clientIp = request => request.headers.get('x-real-ip') || String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';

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

  // Only this site's own pages may use the relay. A GET (model list) costs
  // nothing and same-origin GETs carry no Origin; a POST must name this site.
  const origin = request.headers.get('origin');
  if (origin && !fromThisSite(origin, url, request, env)) return json({ error: { message: 'Forbidden.' } }, 403);

  let body;
  if (route.method === 'POST') {
    if (!fromThisSite(origin, url, request, env)) return json({ error: { message: 'Forbidden: use the app on this site.' } }, 403);
    body = await request.text();
    if (body.length > MAX_BODY) return json({ error: { message: 'Request too large.' } }, 413);
    const why = badBody(parts[0], body, env);
    if (why) return json({ error: { type: 'relay_refused', message: why } }, why === 'Request too large.' ? 413 : 400);
    const wait = takeSlot(parts[0], clientIp(request), env);
    if (wait) {
      return new Response(JSON.stringify({ error: { type: 'relay_limit', message: `This site's limit for AI rewrites is used up for now. Try again in ${wait} minute${wait === 1 ? '' : 's'}.` } }),
        { status: 429, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': String(wait * 60) } });
    }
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
