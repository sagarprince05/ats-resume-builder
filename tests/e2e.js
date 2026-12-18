/* =====================================================================
   Browser-driven test suite. Loads the real app (a built site folder or
   the source tree) in the iframe, replaces fetch inside it with a fake
   Groq, and drives the actual UI: upload, paste posting, optimise,
   replace CV, download menu, relay mode, error handling.

   Open tests/e2e.html?site=/build/site-github/index.html in a browser, or
   let tests/ci.mjs run it headlessly. Results land in window.__results
   and window.__done for the runner.
   ===================================================================== */
(function () {
  'use strict';
  const params = new URLSearchParams(location.search);
  const SITE = params.get('site') || '/index.html';
  const logEl = document.getElementById('log');
  const frame = document.getElementById('app');
  const results = [];
  window.__results = results; window.__done = false;

  const log = (cls, msg) => { const d = document.createElement('div'); d.className = cls; d.textContent = msg; logEl.appendChild(d); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(fn, ms = 8000, step = 100) {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await sleep(step); }
  }
  async function test(name, fn) {
    const t0 = Date.now();
    try { await fn(); results.push({ name, ok: true }); log('pass', `PASS  ${name}  (${Date.now() - t0} ms)`); }
    catch (e) { results.push({ name, ok: false, error: String(e && e.stack || e) }); log('fail', `FAIL  ${name}\n      ${e && e.message || e}`); console.error(name, e); }
  }
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };
  const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg || 'not equal'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

  /* ---------- the app under test ---------- */
  let W, D;   // iframe window / document
  async function loadApp(query = '') {
    await new Promise(res => {
      frame.onload = () => res();
      frame.src = SITE + (SITE.includes('?') ? '&' : '?') + 'test=1&t=' + Date.now() + query;
    });
    W = frame.contentWindow; D = frame.contentDocument;
    W.__errors = [];
    W.addEventListener('error', e => W.__errors.push(e.message));
    // A finished run folds the posting box away, so wait for the flow itself.
    await waitFor(() => W.AI && W.RB && D.querySelector('#flow .flow-step'));
    if (W.AI.ready) await W.AI.ready;
  }
  function clearStorage() {
    try { Object.keys(W.localStorage).filter(k => k.startsWith('atsResumeBuilder.')).forEach(k => W.localStorage.removeItem(k)); } catch (e) { /* ignore */ }
  }

  /* ---------- fake Groq ---------- */
  const calls = [];
  const opts = { delay: 0, mode: 'ok' };
  const reply = (model, obj) => new W.Response(JSON.stringify({ model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(obj) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  const errorReply = (status, message) => new W.Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } });
  const blank = () => ({ personal: { fullName: '', title: '', email: '', phone: '', location: '', linkedin: '', website: '', github: '' }, summary: '', experience: [], education: [], skills: [], projects: [], certifications: [], awards: [], languages: [], custom: [], sectionOrder: ['summary', 'experience', 'skills', 'education'] });
  const geminiReply = (model, obj) => new W.Response(JSON.stringify({ modelVersion: model, candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } }], usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 30 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  /* Claude answers with a server-sent-event stream. */
  const claudeStream = (model, obj) => {
    const frames = [
      { type: 'message_start', message: { model, usage: { input_tokens: 80 } } },
      { type: 'content_block_start', content_block: { type: 'thinking' } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'reasoning that must not leak' } },
      { type: 'content_block_stop' },
      { type: 'content_block_start', content_block: { type: 'text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: JSON.stringify(obj).slice(0, 20) } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: JSON.stringify(obj).slice(20) } },
      { type: 'content_block_stop' },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } },
      { type: 'message_stop' }
    ];
    // Split across chunks that do not align with frame boundaries, so the
    // reader's buffering is exercised.
    const text = frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join('');
    const body = new W.ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        for (let i = 0; i < text.length; i += 37) c.enqueue(enc.encode(text.slice(i, i + 37)));
        c.close();
      }
    });
    return new W.Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const claudeRefusal = model => {
    const frames = [
      { type: 'message_start', message: { model, usage: { input_tokens: 10 } } },
      { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 1 } }
    ];
    const text = frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('');
    return new W.Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  function installFakeGroq() {
    const realFetch = W.fetch.bind(W);
    W.fetch = async (url, init) => {
      const u = String(url);
      const isGroq = u.includes('api.groq.com') || u.includes('/api/groq');
      const isGemini = u.includes('generativelanguage.googleapis.com') || u.includes('/api/gemini');
      const isClaude = u.includes('api.anthropic.com') || u.includes('/api/claude');
      if (isClaude) {
        const h = (init && init.headers) || {};
        const rec = { url: u, provider: 'claude', auth: h['x-api-key'] || null, method: (init && init.method) || 'GET', version: h['anthropic-version'] || null, browserOptIn: h['anthropic-dangerous-direct-browser-access'] || null };
        calls.push(rec);
        if (/\/models(\?|$)/.test(u)) return new W.Response(JSON.stringify({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }, { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }, { id: 'claude-3-opus-20240229', display_name: 'Claude 3 Opus' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        const b = JSON.parse(init.body);
        rec.model = b.model; rec.stream = !!b.stream; rec.schema = !!(b.output_config && b.output_config.format); rec.effort = b.output_config && b.output_config.effort; rec.fallbacks = b.fallbacks; rec.thinking = b.thinking && b.thinking.type;
        if (opts.mode === 'claude-refusal') return claudeRefusal(b.model);
        // The real API compiles the schema into a grammar and 400s when it is
        // too big; the retry without a schema must still be answered.
        if (opts.mode === 'claude-bigschema' && rec.schema) return errorReply(400, 'The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools.');
        if (opts.mode === 'claude-nocredit') return errorReply(400, 'Your credit balance is too low to access the Anthropic API.');
        if (opts.mode === 'busy' || opts.mode === 'claude-busy') return errorReply(529, 'Overloaded');
        const user = b.messages[0].content;
        if (user.includes('<job_description>')) {
          const rj = JSON.parse(user.split('<resume_json>')[1].split('</resume_json>')[0]);
          return claudeStream(b.model, Object.assign(blank(), rj, { summary: 'CLAUDE summary for ' + rj.personal.fullName + '.', changes: [{ section: 'Summary', description: 'Rewritten by Claude' }], headlineSuggestion: '', coaching: [] }));
        }
        return claudeStream(b.model, { ok: true });
      }
      if (!isGroq && !isGemini && !u.includes('/api/health')) return realFetch(url, init);
      const headers = (init && init.headers) || {};
      const rec = { url: u, provider: isGemini ? 'gemini' : 'groq', auth: headers.authorization || headers.Authorization || headers['x-goog-api-key'] || null, method: (init && init.method) || 'GET' };
      calls.push(rec);
      if (u.endsWith('/health')) return new W.Response(JSON.stringify({ ok: true, relay: 'ai', keys: { groq: true, gemini: true, claude: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (isGemini && /\/models(\?|$)/.test(u)) return new W.Response(JSON.stringify({ models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/models')) return new W.Response(JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b' }, { id: 'llama-3.3-70b-versatile' }, { id: 'whisper-large-v3' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      const body = JSON.parse(init.body);
      if (isGemini) {
        rec.model = decodeURIComponent((u.match(/models\/([^:]+):generateContent/) || [])[1] || '');
        rec.schema = !!(body.generationConfig && body.generationConfig.responseSchema);
        if (opts.mode === 'gemini-busy' || opts.mode === 'busy') return errorReply(503, 'The model is overloaded. Please try again later.');
        const user = body.contents[0].parts[0].text;
        if (user.includes('<job_description>')) {
          const rj = JSON.parse(user.split('<resume_json>')[1].split('</resume_json>')[0]);
          return geminiReply(rec.model, Object.assign(blank(), rj, { summary: 'GEMINI summary for ' + rj.personal.fullName + '.', changes: [{ section: 'Summary', description: 'Rewritten by Gemini' }], headlineSuggestion: '', coaching: [] }));
        }
        return geminiReply(rec.model, { ok: true });
      }
      rec.model = body.model; rec.format = body.response_format && body.response_format.type;
      if (opts.mode === 'busy' || opts.mode === 'groq-busy') return errorReply(429, 'Rate limit reached');
      if (opts.mode === 'busy-first' && body.model === 'openai/gpt-oss-120b') return errorReply(429, 'Rate limit reached');
      if (opts.mode === 'bad-key') return errorReply(401, 'Invalid API Key');
      if (opts.mode === 'no-schema' && rec.format === 'json_schema') return errorReply(400, 'response_format json_schema is not supported');
      if (opts.delay) await sleep(opts.delay);
      if (init.signal && init.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      const user = body.messages[1].content;
      if (user.includes('<resume>')) {
        const name = user.split('<resume>')[1].trim().split('\n')[0].trim();
        const o = blank(); o.personal.fullName = name; o.personal.title = 'Software Engineer'; o.summary = 'Original summary of ' + name + '.';
        o.experience = [{ role: 'Software Engineer', company: name + ' Co', location: 'Austin, TX', start: 'Jan 2020', end: '', current: true, bullets: ['Built internal tools used by 40 people'] }];
        o.education = [{ school: 'State University', degree: 'BS', field: 'Computer Science', location: '', start: '2015', end: '2019', gpa: '', details: '' }];
        o.skills = [{ category: 'Technical', items: ['JavaScript', 'Python', 'AWS'] }];
        return reply(body.model, o);
      }
      if (user.includes('<job_description>')) {
        const rj = JSON.parse(user.split('<resume_json>')[1].split('</resume_json>')[0]);
        const name = rj.personal.fullName;
        return reply(body.model, Object.assign(blank(), rj, {
          summary: 'TAILORED summary for ' + name + ' with AWS, Kubernetes and TypeScript.',
          changes: [{ section: 'Summary', description: 'Rewritten for ' + name }],
          headlineSuggestion: '', coaching: []
        }));
      }
      return reply(body.model, { ok: true });
    };
  }
  const mkFile = (name, who) => new W.File([`${who}\nSoftware Engineer\n${who.toLowerCase().replace(/ /g, '.')}@example.com | (555) 010-0000 | Austin, TX\n\nEXPERIENCE\nSoftware Engineer, ${who} Co, Jan 2020 - Present\n- Built internal tools used by 40 people\n\nEDUCATION\nBS Computer Science, State University, 2019\n\nSKILLS\nJavaScript, Python, AWS`], name, { type: 'text/plain' });
  function upload(file) {
    const input = D.querySelector('input[type=file]');
    const dt = new W.DataTransfer(); dt.items.add(file); input.files = dt.files;
    input.dispatchEvent(new W.Event('change', { bubbles: true }));
  }
  function pasteJd(text) {
    const ta = D.querySelector('textarea'); ta.focus(); ta.value = text;
    ta.dispatchEvent(new W.Event('input', { bubbles: true })); ta.blur();
  }
  const pageText = () => (D.querySelector('.page') || { innerText: '' }).innerText;
  const chipText = () => ((D.querySelector('.file-chip, .upload-chip') || { innerText: '' }).innerText).replace(/\s+/g, ' ').trim();
  const step3Text = () => ((D.getElementById('step3') || { innerText: '' }).innerText).replace(/\s+/g, ' ').trim();
  /* A real paste fires a paste event before the input event; the app uses
     that to start straight away instead of waiting out the idle timer. */
  function pasteJdFast(text) {
    const ta = D.querySelector('textarea'); ta.focus();
    ta.dispatchEvent(new W.Event('paste', { bubbles: true }));
    ta.value = text;
    ta.dispatchEvent(new W.Event('input', { bubbles: true }));
  }
  const JD = 'Senior Software Engineer. Must have AWS, Kubernetes and TypeScript. Lead a small team and own the CI/CD pipeline.';
  const JD2 = 'Job Title: Platform Reliability Engineer\nCompany: Northwind Systems\nYou will own Terraform, Kubernetes and on-call for a large fleet.';

  /* ---------- tests ---------- */
  async function run() {
    log('info', `Site under test: ${SITE}`);

    await test('app boots without errors', async () => {
      await loadApp(); clearStorage(); await loadApp();
      eq(W.__errors.length, 0, 'uncaught errors: ' + W.__errors.join('; '));
      assert(D.querySelector('textarea'), 'job description box missing');
      assert(D.querySelector('input[type=file]'), 'file input missing');
      assert([...D.querySelectorAll('button')].some(b => /Download/.test(b.textContent)), 'Download button missing');
    });

    const relayConfigured = !!(W.APP_CONFIG && W.APP_CONFIG.relay);
    if (relayConfigured) {
      await test('relay configured but unreachable: still never asks for a key', async () => {
        // This static test server has no /api/health, so the probe fails.
        eq(W.AI.usingProxy(), false, 'should not be in relay mode');
        eq(W.AI.isBuiltIn(), false, 'no working key, so nothing is configured');
        eq(W.AI.managed(), true, 'a hosted copy must never fall back to per-visitor keys');
        assert(D.getElementById('btnAi').hidden, 'AI settings entry must stay hidden');
        assert(D.querySelector('.ai-card.off'), 'should say AI rewriting is off instead of offering a key field');
        assert(!D.querySelector('[data-action="ai-settings"]'), 'nothing may open key settings');
        assert(!D.querySelector('input[type=password]'), 'no key field may be in the page');
      });
    } else {
      await test('no relay configured: per-user key mode', async () => {
        eq(W.AI.usingProxy(), false); eq(W.AI.isBuiltIn(), false); eq(W.AI.managed(), false);
        assert(D.querySelector('.ai-card'), 'AI setup card should be shown');
      });
    }

    // The key dialog exists only where the visitor is the one holding the key.
    // On a managed copy there is nothing to configure, so the rest of the suite
    // gets its key through the AI layer instead of through a dialog.
    if (relayConfigured) {
      await test('managed copy: no key control anywhere in the page', async () => {
        installFakeGroq();
        assert(D.getElementById('btnAi').hidden, 'AI settings entry must stay hidden');
        assert(!D.querySelector('input[type=password]'), 'no key field may be in the page');
        assert(!D.querySelector('[data-action="ai-settings"]'), 'nothing may open key settings');
        const cfg = W.AI.load(); cfg.groq.key = 'gsk_test_key_1234567890'; W.AI.save(cfg);
        W.dispatchEvent(new W.Event('ai-config-changed'));
        eq(W.AI.isConfigured(), true, 'seeded key not picked up');
        assert(!D.querySelector('.ai-card.off'), 'the off notice should go away once a key works');
      });
    } else {
      await test('AI settings: save a Groq key and test the connection', async () => {
        installFakeGroq();
        [...D.querySelectorAll('button')].find(b => /AI settings/i.test(b.textContent)).click();
        const m = await waitFor(() => D.querySelector('.modal'));
        const tabs = [...m.querySelectorAll('#aiProv [data-prov]')].map(b => b.dataset.prov);
        eq(tabs.join(','), 'groq,gemini,claude', 'provider tabs');
        const key = m.querySelector('#aiKey'); key.value = 'gsk_test_key_1234567890'; key.dispatchEvent(new W.Event('change', { bubbles: true }));
        await sleep(400);
        m.querySelector('#aiTest').click();
        await waitFor(() => /Connected/.test(m.querySelector('#aiStatus').textContent) || /rejected|error/i.test(m.querySelector('#aiStatus').textContent));
        assert(/Connected\. Groq works with openai\/gpt-oss-120b/.test(m.querySelector('#aiStatus').textContent), 'status: ' + m.querySelector('#aiStatus').textContent);
        [...m.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save').click();
        await waitFor(() => !D.querySelector('.modal'));
        eq(W.AI.isConfigured(), true, 'key not saved');
      });
    }

    await test('upload CV -> paste posting -> optimised automatically', async () => {
      calls.length = 0;
      upload(mkFile('alice.txt', 'Alice Ahmed'));
      await waitFor(() => /Alice Ahmed/.test(chipText()));
      pasteJd(JD);
      await waitFor(() => pageText().includes('TAILORED summary for Alice Ahmed'), 15000);
      assert(/Your resume is ready/.test(step3Text()), 'step 3 should say ready: ' + step3Text());
      const kinds = calls.map(c => c.url.includes('chat/completions') ? 'chat' : 'other');
      eq(kinds.filter(k => k === 'chat').length, 2, 'expected one parse call and one rewrite call');
      eq(calls[0].auth, 'Bearer gsk_test_key_1234567890', 'key must be sent as a Bearer token in direct mode');
      eq(calls[0].format, 'json_schema', 'first attempt should use the strict schema');
      assert(/Rewritten for this posting by Groq/.test(D.body.innerText) || /Optimised automatically/.test(D.body.innerText), 'status line missing');
    });

    await test('result dashboard: score, keywords and each change can be undone and kept', async () => {
      const ins = D.querySelector('.insights');
      assert(ins, 'dashboard missing from step 3');
      assert(/Match score \d+\/100/.test(ins.innerText), 'score line missing: ' + ins.innerText.slice(0, 200));
      const card = [...D.querySelectorAll('.rv-card')].find(c => /Summary/.test(c.querySelector('.rv-sec').textContent));
      assert(card, 'no review card for the rewritten summary');
      assert(D.querySelector('.page .r-changed'), 'changed lines should be tinted in the preview');
      card.querySelector('[data-side="before"]').click();
      await waitFor(() => !pageText().includes('TAILORED summary'));
      const undone = [...D.querySelectorAll('.rv-card')].find(c => /Summary/.test(c.querySelector('.rv-sec').textContent));
      assert(undone.classList.contains('undone'), 'card should show it was undone');
      // Ctrl+Z after a card's Undo brings the rewrite back: the card must follow.
      const summaryCard = () => [...D.querySelectorAll('.rv-card')].find(c => /Summary/.test(c.querySelector('.rv-sec').textContent));
      D.getElementById('btnUndo').click();
      await waitFor(() => pageText().includes('TAILORED summary for Alice Ahmed'));
      assert(!summaryCard().classList.contains('undone'), 'after Ctrl+Z the card should say kept again');
      D.getElementById('btnRedo').click();
      await waitFor(() => !pageText().includes('TAILORED summary'));
      assert(summaryCard().classList.contains('undone'), 'after Ctrl+Y the card should say undone again');
      summaryCard().querySelector('[data-side="after"]').click();
      await waitFor(() => pageText().includes('TAILORED summary for Alice Ahmed'));
      // The choices survive a reload.
      [...D.querySelectorAll('.rv-card')].find(c => /Summary/.test(c.querySelector('.rv-sec').textContent)).querySelector('[data-side="before"]').click();
      await waitFor(() => !pageText().includes('TAILORED summary'));
      await sleep(600);
      const whyBefore = D.querySelectorAll('.ins-why .tc').length;
      await loadApp(); installFakeGroq();
      assert(!pageText().includes('TAILORED summary'), 'undo lost on reload');
      eq(D.querySelectorAll('.ins-why .tc').length, whyBefore, '"Why these changes" notes should survive a reload');
      const again = [...D.querySelectorAll('.rv-card')].find(c => /Summary/.test(c.querySelector('.rv-sec').textContent));
      assert(again && again.classList.contains('undone'), 'review lost on reload');
      D.querySelector('[data-action="review"][data-id="*"][data-side="after"]').click();
      await waitFor(() => pageText().includes('TAILORED summary for Alice Ahmed'));
    });

    await test('a finished run is kept under Saved CVs', async () => {
      eq(W.Library.count(), 1, 'the run just finished should have been saved');
      const it = W.Library.list()[0];
      assert(it.role && it.role.length > 3, 'every entry needs a label: ' + it.role);
      assert(it.jd === JD, 'the posting it was written for is kept with it');
      eq(it.state.personal.fullName, 'Alice Ahmed', 'the saved CV is the tailored one');
      eq(D.querySelector('.workspace').dataset.lib, 'on', 'the panel should appear once there is something in it');
      eq(D.querySelectorAll('.lib-card').length, 1, 'one card');
      assert(D.querySelector('.lib-card .lib-del'), 'every card needs its own delete cross');
      assert(!D.getElementById('libFoot').hidden, 'Delete all should be offered');
    });

    await test('next posting reuses the CV, and a paste starts the rewrite at once', async () => {
      [...D.querySelectorAll('button')].find(b => /Next job description/i.test(b.textContent)).click();
      await waitFor(() => !D.querySelector('textarea').value);
      assert(/Alice Ahmed/.test(chipText()), 'step 1 should still show the uploaded CV: ' + chipText());
      await waitFor(() => !W.RB.isEmpty(W.RB.load()), 3000);   // the save is debounced
      calls.length = 0;
      const t0 = Date.now();
      pasteJdFast(JD2);                     // no blur: only the paste should trigger it
      await waitFor(() => calls.some(c => c.url.includes('chat/completions')), 4000);
      assert(Date.now() - t0 < 2500, 'a pasted posting should not wait out the idle timer');
      await waitFor(() => W.Library.count() === 2, 15000);
      const it = W.Library.list()[0];
      eq(it.role, 'Platform Reliability Engineer', 'role from "Job Title:"');
      eq(it.company, 'Northwind Systems', 'company from "Company:"');
    });

    await test('saved CVs: open one, delete one, delete all', async () => {
      eq(D.querySelectorAll('.lib-card').length, 2, 'two cards');
      const first = W.Library.list()[0];
      D.querySelector(`[data-lib-open="${first.id}"]`).click();
      await waitFor(() => D.querySelector('textarea').value === first.jd, 4000);
      assert(/Alice Ahmed/.test(pageText()), 'opening a saved CV should show it in the preview');

      const second = W.Library.list()[1];
      D.querySelector(`[data-lib-del="${second.id}"]`).click();
      await waitFor(() => W.Library.count() === 1);
      eq(D.querySelectorAll('.lib-card').length, 1, 'the card goes with it');
      eq(W.Library.list()[0].id, first.id, 'the other one stays');

      D.getElementById('libClear').click();
      const m = await waitFor(() => D.querySelector('.modal'));
      assert(/Delete all 1 saved CV\?/.test(m.querySelector('h3').textContent), 'confirm first: ' + m.querySelector('h3').textContent);
      m.querySelector('[data-m="ok"]').click();
      await waitFor(() => W.Library.count() === 0);
      eq(D.querySelector('.workspace').dataset.lib, 'off', 'the panel goes away when empty');
      assert(D.getElementById('btnLibrary').hidden, 'and so does its toggle');
      assert(!W.RB.isEmpty(W.RB.load()), 'deleting saved CVs must not touch the resume being worked on');
      // Opening a card fronts the preview on a narrow screen; the later tests
      // read the step column, so hand the app back as it was found.
      const build = [...D.querySelectorAll('.mtab')].find(t => t.dataset.view === 'editor');
      if (build) build.click();
      eq(D.querySelector('.workspace').dataset.view, 'editor');
    });

    await test('download menu offers PDF, Word and text; filename from name and title', async () => {
      const btn = [...D.querySelectorAll('button')].find(b => /Download/.test(b.textContent));
      btn.click(); await sleep(300);
      const items = [...D.querySelectorAll('.menu-item, [role=menuitem]')].map(b => b.textContent.replace(/\s+/g, ' ').trim());
      assert(items.some(t => /^PDF/.test(t)), 'PDF option missing');
      assert(items.some(t => /Word/.test(t)), 'Word option missing');
      assert(items.some(t => /Plain text/.test(t)), 'Text option missing');
      D.body.click(); await sleep(100);
      const css = [...D.styleSheets].flatMap(s => { try { return [...s.cssRules]; } catch (e) { return []; } })
        .filter(r => r.media && /print/.test(r.media.mediaText)).map(r => r.cssText).join(' ');
      assert(/not\(\.workspace\)/.test(css), 'print stylesheet should hide everything except the resume');
      const name = W.Exporter && W.Exporter.baseName ? W.Exporter.baseName(W.RB.load()) : '';
      eq(name, 'Alice_Ahmed_Software_Engineer', 'download filename');
    });

    await test('replacing the CV after a finished run re-optimises the new one', async () => {
      calls.length = 0;
      upload(mkFile('bob.txt', 'Bob Brown'));
      await waitFor(() => pageText().includes('TAILORED summary for Bob Brown'), 15000);
      assert(!pageText().includes('Alice Ahmed'), 'old resume still shown');
      assert(/bob\.txt/.test(chipText()), 'chip should show the new file, got: ' + JSON.stringify(chipText()) + ' chips=' + D.querySelectorAll('.file-chip').length + ' step1=' + JSON.stringify(((D.getElementById('step1')||{}).textContent||'').replace(/\s+/g,' ').slice(0,200)));
      assert(!D.querySelector('.modal'), 'no confirmation popup expected');
    });

    await test('replacing the CV while a rewrite is in flight discards the old reply', async () => {
      calls.length = 0; opts.delay = 2500;
      upload(mkFile('carol.txt', 'Carol Cruz'));
      await waitFor(() => calls.filter(c => c.url.includes('chat/completions')).length >= 2, 6000);   // Carol's rewrite is now in flight
      opts.delay = 0;
      upload(mkFile('dave.txt', 'Dave Diaz'));
      await waitFor(() => pageText().includes('TAILORED summary for Dave Diaz'), 15000);
      await sleep(3000);   // give Carol's late reply time to arrive (it must be ignored)
      assert(pageText().includes('Dave Diaz') && !pageText().includes('Carol Cruz'), 'late reply overwrote the new resume');
    });

    await test('busy model falls through to the next Groq model and says so', async () => {
      calls.length = 0; opts.mode = 'busy-first';
      const res = await W.AI.tailorResume(W.RB.sampleState(), JD);
      opts.mode = 'ok';
      eq(res.model, 'llama-3.3-70b-versatile', 'should have moved to the second model');
      eq(res.fellBackFrom, 'openai/gpt-oss-120b model');
      const tried = [...new Set(calls.map(c => c.model))];
      assert(tried[0] === 'openai/gpt-oss-120b' && tried[1] === 'llama-3.3-70b-versatile', 'order: ' + tried.join(','));
    });

    await test('model without schema support falls back to JSON mode', async () => {
      calls.length = 0; opts.mode = 'no-schema';
      await W.AI.test('groq', 'gsk_test_key_1234567890', 'openai/gpt-oss-120b');
      opts.mode = 'ok';
      eq(calls.map(c => c.format).join(','), 'json_schema,json_object');
    });

    await test('Gemini transport: key header, generateContent URL, response schema', async () => {
      calls.length = 0;
      const ok = await W.AI.test('gemini', 'AQ.test_gemini_key_1234567890', 'gemini-3.8-flash');
      eq(ok, true);
      const c = calls.find(x => x.provider === 'gemini');
      assert(c, 'no Gemini call made');
      assert(/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.8-flash:generateContent$/.test(c.url), 'url: ' + c.url);
      eq(c.auth, 'AQ.test_gemini_key_1234567890', 'x-goog-api-key header');
      eq(c.schema, true, 'responseSchema should be sent');
      eq(W.AI.load().gemini.key, '', 'test must not persist the key until Save');
    });

    await test('Groq busy on every model -> hands over to Gemini and says so', async () => {
      // Add a Gemini key next to the Groq one (Groq stays the primary).
      const cfg = W.AI.load(); cfg.gemini.key = 'AQ.test_gemini_key_1234567890'; W.AI.save(cfg);
      eq(W.AI.alternates().map(a => a.provider).join(','), 'gemini');
      calls.length = 0; opts.mode = 'groq-busy';
      const res = await W.AI.tailorResume(W.RB.sampleState(), JD);
      opts.mode = 'ok';
      eq(res.providerName, 'Google Gemini');
      eq(res.provider, 'gemini');
      eq(res.fellBackFrom, 'Groq (openai/gpt-oss-120b)');
      assert(res.state.summary.startsWith('GEMINI summary'), 'Gemini answer not applied');
      const groqModels = [...new Set(calls.filter(c => c.provider === 'groq').map(c => c.model))];
      eq(groqModels.length, 4, 'all four Groq models should have been tried first: ' + groqModels.join(','));
      eq(calls.filter(c => c.provider === 'gemini').length, 1);
      // Gemini in the change list, visible to the user.
      const submit = [...D.querySelectorAll('button')].find(b => /^(Submit|Tailor)/i.test(b.textContent.trim()));
      opts.mode = 'groq-busy'; submit.click();
      await waitFor(() => pageText().includes('GEMINI summary'), 30000);
      opts.mode = 'ok';
      await waitFor(() => /Rewritten (for this posting )?by Google Gemini/.test(D.body.innerText), 5000);
      // Back to Groq-only for the remaining tests.
      const c2 = W.AI.load(); c2.gemini.key = ''; W.AI.save(c2);
    });

    await test('all models busy -> clear error, rule-based fallback keeps the resume', async () => {
      opts.mode = 'busy';
      const before = pageText();
      const submit = [...D.querySelectorAll('button')].find(b => /^(Submit|Tailor)/i.test(b.textContent.trim()));
      submit.click();
      await waitFor(() => /AI rewrite failed|busy/i.test(D.body.innerText), 20000);
      opts.mode = 'ok';
      assert(pageText().includes('Dave Diaz'), 'resume lost after failure');
      assert(before.length > 50, 'resume empty');
    });

    await test('rejected key gives an actionable message', async () => {
      opts.mode = 'bad-key';
      let msg = '';
      try { await W.AI.test('groq', 'gsk_wrong', 'openai/gpt-oss-120b'); } catch (e) { msg = e.message; }
      opts.mode = 'ok';
      assert(/rejected/i.test(msg), 'message: ' + msg);
    });

    await test('ATS analysis scores the resume against the posting', async () => {
      const res = W.ATS.analyze(W.RB.sampleState(), JD, { pages: 1 });
      assert(res.score >= 0 && res.score <= 100, 'score out of range: ' + res.score);
      assert(res.keywords && res.keywords.all.length > 0, 'no keywords extracted');
      assert(res.keywords.matched.some(k => /aws|kubernetes|typescript/i.test(k)), 'expected AWS/Kubernetes/TypeScript to match: ' + res.keywords.matched.join(','));
    });

    await test('Claude transport: streamed, schema-constrained, thinking text never leaks', async () => {
      calls.length = 0;
      const ok = await W.AI.test('claude', 'sk-ant-test-key-1234567890', 'claude-opus-5-5');
      eq(ok, true);
      const c = calls.find(x => x.provider === 'claude' && x.method === 'POST');
      assert(c, 'no Claude call made');
      assert(/api\.anthropic\.com\/v1\/messages$/.test(c.url), 'url: ' + c.url);
      eq(c.auth, 'sk-ant-test-key-1234567890', 'x-api-key header');
      eq(c.version, '2023-06-01', 'anthropic-version header');
      eq(c.browserOptIn, 'true', 'browser access header required for calls from a page');
      eq(c.stream, true, 'must stream so long answers cannot time out');
      eq(c.schema, true, 'structured output schema');
      eq(c.thinking, 'adaptive');
      eq(c.fallbacks, 'default', 'server-side refusal fallback');
      eq(W.AI.load().claude.key, '', 'test must not persist the key until Save');
    });

    await test('Claude model list drops retired families and ranks the current ones', async () => {
      const list = await W.AI.listModels('claude', 'sk-ant-test-key-1234567890');
      eq(list.map(m => m.id).join(','), 'claude-opus-5-5,claude-haiku-5-5', 'retired Claude 3 must be dropped');
      eq(W.AI.pickBest('claude', list), 'claude-opus-5-5');
    });

    await test('Claude rewrites when chosen, and reports a refusal and an empty balance clearly', async () => {
      const cfg = W.AI.load(); cfg.claude.key = 'sk-ant-test-key-1234567890'; cfg.provider = 'claude'; W.AI.save(cfg);
      eq(W.AI.active().provider, 'claude');
      calls.length = 0;
      const res = await W.AI.tailorResume(W.RB.sampleState(), JD);
      eq(res.providerName, 'Anthropic Claude');
      assert(res.state.summary.startsWith('CLAUDE summary'), 'Claude answer not applied');
      assert(!JSON.stringify(res.state).includes('must not leak'), 'thinking text leaked into the resume');
      let msg = '';
      opts.mode = 'claude-refusal';
      try { await W.AI.tailorResume(W.RB.sampleState(), JD); } catch (e) { msg = e.message; }
      assert(/declined/i.test(msg), 'refusal message: ' + msg);
      opts.mode = 'claude-nocredit'; msg = '';
      try { await W.AI.tailorResume(W.RB.sampleState(), JD); } catch (e) { msg = e.message; }
      opts.mode = 'ok';
      assert(/out of credit/i.test(msg), 'credit message: ' + msg);
    });

    await test('Claude rejecting the schema as too large retries without it', async () => {
      const cfg = W.AI.load(); cfg.claude.key = 'sk-ant-test-key-1234567890'; cfg.provider = 'claude'; W.AI.save(cfg);
      calls.length = 0; opts.mode = 'claude-bigschema';
      const res = await W.AI.tailorResume(W.RB.sampleState(), JD);
      opts.mode = 'ok';
      assert(res.state.summary.startsWith('CLAUDE summary'), 'the retry must still produce the rewrite');
      const posts = calls.filter(c => c.provider === 'claude' && c.method === 'POST');
      eq(posts.length, 2, 'one schema attempt, then one without: ' + posts.map(p => p.schema).join(','));
      eq(posts[0].schema, true, 'first attempt carries the schema');
      eq(posts[1].schema, false, 'the retry must drop the schema, not resend it');
      eq(posts[1].model, posts[0].model, 'the retry stays on the same model');
    });

    await test('a paid Claude key is never spent as a silent fallback', async () => {
      // Groq primary, Claude also keyed: Groq busy must NOT reach Claude.
      const cfg = W.AI.load(); cfg.provider = 'groq'; cfg.claude.key = 'sk-ant-test-key-1234567890'; cfg.gemini.key = ''; W.AI.save(cfg);
      eq(W.AI.alternates().map(a => a.provider).join(','), 'claude', 'Claude is a configured alternate');
      calls.length = 0; opts.mode = 'groq-busy';
      let msg = '';
      try { await W.AI.tailorResume(W.RB.sampleState(), JD); } catch (e) { msg = e.message; }
      opts.mode = 'ok';
      assert(/busy/i.test(msg), 'should have failed with a busy error, got: ' + msg);
      eq(calls.filter(c => c.provider === 'claude').length, 0, 'Claude must not be billed as an automatic fallback');
      const c2 = W.AI.load(); c2.claude.key = ''; W.AI.save(c2);
    });

    await test('relay mode: no key in the browser, calls go to /api/<provider>, settings hidden', async () => {
      await loadApp(); clearStorage();
      installFakeGroq(); calls.length = 0;
      W.APP_CONFIG = Object.assign({}, W.APP_CONFIG, { relay: '/api' });
      // Re-run the AI layer now that a relay "exists" (the fake answers /health).
      const src = await (await fetch(SITE.replace(/index\.html.*$/, '') + 'js/ai.js', { cache: 'no-store' })).text();
      W.eval(src); await W.AI.ready; W.dispatchEvent(new W.Event('ai-config-changed'));
      eq(W.AI.usingProxy(), true, 'relay not detected');
      eq(W.AI.isBuiltIn(), true); eq(W.AI.managed(), true);
      assert(D.getElementById('btnAi').hidden, 'AI settings should be hidden in relay mode');
      assert(!D.querySelector('.ai-card'), 'no key card in relay mode');
      upload(mkFile('erin.txt', 'Erin Evans'));
      await waitFor(() => /Erin Evans/.test(chipText()));
      pasteJd(JD);
      await waitFor(() => pageText().includes('TAILORED summary for Erin Evans'), 15000);
      const chat = calls.filter(c => c.url.includes('chat/completions'));
      assert(chat.length >= 2 && chat.every(c => c.url.startsWith('/api/groq') || c.url.includes('/api/groq/')), 'calls did not go through the relay: ' + chat.map(c => c.url).join(','));
      assert(chat.every(c => c.auth === null), 'a key was sent from the browser in relay mode');
      // Groq busy behind the relay -> Gemini through the relay, still no key.
      calls.length = 0; opts.mode = 'groq-busy';
      const res = await W.AI.tailorResume(W.RB.sampleState(), JD);
      opts.mode = 'ok';
      eq(res.provider, 'gemini');
      const g = calls.find(c => c.provider === 'gemini');
      assert(g && /^\/api\/gemini\/models\/gemini-3\.8-flash:generateContent$/.test(g.url), 'gemini relay url: ' + (g && g.url));
      eq(g.auth, null, 'no key in the browser for Gemini either');
    });

    /* The relays only take a POST that names this site as its Origin, but a
       browser refuses to set 'origin' on a Request -- so the relay tests
       hand the function a stand-in carrying the site's own origin. */
    const asSite = (req, origin) => ({ url: req.url, method: req.method, signal: req.signal,
      headers: { get: n => (n === 'origin' ? (origin === undefined ? new URL(req.url).origin : origin) : req.headers.get(n)) },
      text: () => req.text() });
    const viaSite = req => (req.method === 'POST' ? asSite(req) : req);
    const CLAUDE_OK = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] });

    await test('Cloudflare relay function: routing, key injection, guards', async () => {
      const mod = await import('/hosting/cloudflare/functions/api/' + encodeURIComponent('[[path]].js') + '?t=' + Date.now());
      const seen = []; const realFetch = window.fetch;
      window.fetch = async (url, init) => { seen.push({ url: String(url), auth: init.headers.authorization || init.headers['x-goog-api-key'] || init.headers['x-api-key'] }); return new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }); };
      const ENV = { GROQ_API_KEY: 'gsk_server', GEMINI_API_KEY: 'AQ.server', ANTHROPIC_API_KEY: 'sk-ant-server' };
      const call = async (path, o = {}, env = ENV) => { const r = await mod.onRequest({ request: viaSite(new Request('https://x.pages.dev/api/' + path, Object.assign({ method: 'GET' }, o))), env, params: { path: path.split('?')[0].split('/') } }); return { status: r.status, body: await r.json() }; };
      try {
        const h = await call('health'); eq(h.status, 200); eq(h.body.ok, true); eq(h.body.keys.groq, true); eq(h.body.keys.gemini, true); eq(h.body.keys.claude, true);
        eq((await call('health', {}, { GROQ_API_KEY: 'x' })).body.keys.gemini, false);
        eq((await call('groq/chat/completions', { method: 'POST', body: '{}' })).status, 200);
        eq(seen[0].auth, 'Bearer gsk_server', 'Groq key must be added server-side'); eq(seen[0].url, 'https://api.groq.com/openai/v1/chat/completions');
        eq((await call('gemini/models/gemini-3.8-flash:generateContent', { method: 'POST', body: '{}' })).status, 200);
        eq(seen[1].auth, 'AQ.server', 'Gemini key must be added server-side'); eq(seen[1].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
        eq((await call('claude/messages', { method: 'POST', body: CLAUDE_OK })).status, 200);
        eq(seen[2].auth, 'sk-ant-server', 'Claude key must be added server-side'); eq(seen[2].url, 'https://api.anthropic.com/v1/messages');
        eq((await call('groq/models')).status, 200);
        eq((await call('gemini/models?pageSize=200')).status, 200);
        assert(seen[4].url.endsWith('/v1beta/models?pageSize=200'), 'query string should pass through: ' + seen[4].url);
        eq((await call('claude/complete', { method: 'POST', body: '{}' })).status, 404);
        eq((await call('groq/embeddings')).status, 404);
        eq((await call('gemini/models/evil:streamGenerateContent', { method: 'POST', body: '{}' })).status, 404);
        eq((await call('openai/chat/completions', { method: 'POST', body: '{}' })).status, 404);
        eq((await call('groq/chat/completions')).status, 405);
        eq((await call('groq/chat/completions', { method: 'POST', body: '{}' }, { GEMINI_API_KEY: 'x' })).status, 500);
        eq((await call('groq/chat/completions', { method: 'POST', body: 'x'.repeat(500 * 1024) })).status, 413);
      } finally { window.fetch = realFetch; }
    });

    await test('Netlify relay function: routing, key injection, guards', async () => {
      globalThis.process = { env: { GROQ_API_KEY: 'gsk_server', GEMINI_API_KEY: 'AQ.server', ANTHROPIC_API_KEY: 'sk-ant-server' } };
      const mod = await import('/hosting/netlify/netlify/functions/relay.mjs?t=' + Date.now());
      const seen = []; const realFetch = window.fetch;
      window.fetch = async (url, init) => { seen.push({ url: String(url), auth: init.headers.authorization || init.headers['x-goog-api-key'] || init.headers['x-api-key'] }); return new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }); };
      const call = async (path, o = {}) => { const r = await mod.default(viaSite(new Request('https://x.netlify.app/api/' + path, Object.assign({ method: 'GET' }, o)))); return { status: r.status, body: await r.json() }; };
      try {
        const h = await call('health'); eq(h.status, 200); eq(h.body.ok, true); eq(h.body.keys.gemini, true);
        eq((await call('groq/chat/completions', { method: 'POST', body: '{}' })).status, 200);
        eq(seen[0].auth, 'Bearer gsk_server'); eq(seen[0].url, 'https://api.groq.com/openai/v1/chat/completions');
        eq((await call('gemini/models/gemini-3.8-flash:generateContent', { method: 'POST', body: '{}' })).status, 200);
        eq(seen[1].auth, 'AQ.server'); eq(seen[1].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
        eq((await call('claude/messages', { method: 'POST', body: CLAUDE_OK })).status, 200);
        eq(seen[2].auth, 'sk-ant-server'); eq(seen[2].url, 'https://api.anthropic.com/v1/messages');
        eq((await call('groq/embeddings')).status, 404);
        eq((await call('groq/chat/completions')).status, 405);
        globalThis.process = { env: {} };
        eq((await call('groq/chat/completions', { method: 'POST', body: '{}' })).status, 500);
      } finally { window.fetch = realFetch; delete globalThis.process; }
    });

    await test('Vercel relay function: both path forms, key injection, guards', async () => {
      globalThis.process = { env: { GROQ_API_KEY: 'gsk_server', GEMINI_API_KEY: 'AQ.server', ANTHROPIC_API_KEY: 'sk-ant-server' } };
      const mod = await import('/api/relay.js?t=' + Date.now());
      const seen = []; const realFetch = window.fetch;
      window.fetch = async (url, init) => { seen.push({ url: String(url), auth: init.headers.authorization || init.headers['x-goog-api-key'] || init.headers['x-api-key'] }); return new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }); };
      // The relay is reached two ways and must behave identically: vercel.json
      // rewrites /api/* to /api/relay?path=*, but if a deployment hands the
      // function the original URL instead, the pathname still carries the path.
      const viaRewrite = (path, o = {}) => {
        const [p, q] = path.split('?');
        return new Request('https://x.vercel.app/api/relay?path=' + p + (q ? '&' + q : ''), Object.assign({ method: 'GET' }, o));
      };
      const viaPathname = (path, o = {}) => new Request('https://x.vercel.app/api/' + path, Object.assign({ method: 'GET' }, o));
      const call = async (path, o = {}, mk = viaRewrite) => { const r = await mod.default.fetch(viaSite(mk(path, o))); return { status: r.status, body: await r.json() }; };
      try {
        assert(typeof mod.default.fetch === 'function', 'Vercel needs a default export with a fetch() handler');
        eq(mod.config.runtime, 'nodejs', 'streaming passthrough and 300s need the Node runtime');
        eq(mod.config.maxDuration, 300, 'a slow Claude reply needs the full Hobby duration');

        for (const mk of [viaRewrite, viaPathname]) {
          const label = mk === viaRewrite ? 'rewritten' : 'original';
          seen.length = 0;
          const h = await call('health', {}, mk);
          eq(h.status, 200, label + ': health status'); eq(h.body.ok, true); eq(h.body.keys.groq, true); eq(h.body.keys.claude, true);
          eq((await call('groq/chat/completions', { method: 'POST', body: '{}' }, mk)).status, 200, label + ': groq status');
          eq(seen[0].auth, 'Bearer gsk_server', label + ': Groq key must be added server-side');
          eq(seen[0].url, 'https://api.groq.com/openai/v1/chat/completions', label + ': groq url');
          eq((await call('gemini/models/gemini-3.8-flash:generateContent', { method: 'POST', body: '{}' }, mk)).status, 200, label + ': gemini status');
          eq(seen[1].auth, 'AQ.server', label + ': Gemini key must be added server-side');
          eq(seen[1].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', label + ': gemini url');
          eq((await call('claude/messages', { method: 'POST', body: CLAUDE_OK }, mk)).status, 200, label + ': claude status');
          eq(seen[2].auth, 'sk-ant-server', label + ': Claude key must be added server-side');
          eq(seen[2].url, 'https://api.anthropic.com/v1/messages', label + ': claude url');
          // The caller's own query string survives; the internal ?path= never leaks upstream.
          eq((await call('gemini/models?pageSize=200', {}, mk)).status, 200, label + ': model list status');
          eq(seen[3].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', label + ': query passthrough');
          // Everything outside the allow-list is refused.
          eq((await call('groq/embeddings', {}, mk)).status, 404, label + ': unlisted route');
          eq((await call('claude/complete', { method: 'POST', body: '{}' }, mk)).status, 404, label + ': unlisted claude route');
          eq((await call('gemini/models/evil:streamGenerateContent', { method: 'POST', body: '{}' }, mk)).status, 404, label + ': unlisted gemini route');
          eq((await call('openai/chat/completions', { method: 'POST', body: '{}' }, mk)).status, 404, label + ': unknown provider');
          eq((await call('groq/chat/completions', {}, mk)).status, 405, label + ': wrong method');
          eq((await call('groq/chat/completions', { method: 'POST', body: 'x'.repeat(500 * 1024) }, mk)).status, 413, label + ': oversized body');
        }

        // Another site may not spend the quota. 'origin' is a forbidden header,
        // so a browser refuses to set it on a Request -- stand one in instead.
        const withOrigin = o => ({
          url: 'https://x.vercel.app/api/relay?path=groq/chat/completions',
          method: 'POST', headers: { get: n => (n === 'origin' ? o : null) },
          text: async () => '{}'
        });
        eq((await mod.default.fetch(withOrigin('https://evil.example'))).status, 403, 'a cross-origin caller must be refused');
        eq((await mod.default.fetch(withOrigin('https://x.vercel.app'))).status, 200, 'the site\'s own pages must be allowed');
        eq((await mod.default.fetch(withOrigin(null))).status, 403, 'a script that sends no origin must be refused');

        // A missing key is reported as a server-side setup problem, not a browser one.
        globalThis.process = { env: {} };
        const noKey = await call('groq/chat/completions', { method: 'POST', body: '{}' });
        eq(noKey.status, 500);
        assert(/GROQ_API_KEY is not set/.test(noKey.body.error.message), 'message: ' + noKey.body.error.message);
        assert(/Environment Variables/.test(noKey.body.error.message), 'should name where to set it: ' + noKey.body.error.message);
      } finally { window.fetch = realFetch; delete globalThis.process; }
    });


    /* These two start from a clean slate, so they run last. */
    async function freshApp(seed) {
      await new Promise(res => { frame.onload = () => res(); frame.src = 'about:blank'; });   // no unload save can undo the clear
      Object.keys(localStorage).filter(k => k.startsWith('atsResumeBuilder.')).forEach(k => localStorage.removeItem(k));
      Object.entries(seed || {}).forEach(([k, v]) => localStorage.setItem(k, JSON.stringify(v)));
      await loadApp(); installFakeGroq();
    }

    await test('relay spending guards on all three hosts: no-origin scripts, odd bodies, hourly limits', async () => {
      const realFetch = window.fetch; let upstream = 0;
      window.fetch = async () => { upstream++; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); };
      const ENV = { GROQ_API_KEY: 'g', GEMINI_API_KEY: 'm', ANTHROPIC_API_KEY: 'c', RELAY_CLAUDE_PER_IP: '2', RELAY_CLAUDE_PER_HOUR: '3' };
      const fresh = p => import(p + '?g=' + Math.random());
      const hosts = [
        { name: 'vercel', site: 'https://x.vercel.app', ip: 'x-real-ip', load: async () => { const m = await fresh('/api/relay.js'); return r => m.default.fetch(r); } },
        { name: 'netlify', site: 'https://x.netlify.app', ip: 'x-nf-client-connection-ip', load: async () => { const m = await fresh('/hosting/netlify/netlify/functions/relay.mjs'); return r => m.default(r); } },
        { name: 'cloudflare', site: 'https://x.pages.dev', ip: 'cf-connecting-ip', load: async () => { const m = await fresh('/hosting/cloudflare/functions/api/' + encodeURIComponent('[[path]].js')); return r => m.onRequest({ request: r, env: ENV, params: { path: new URL(r.url).pathname.replace(/^\/api\//, '').split('/') } }); } }
      ];
      try {
        globalThis.process = { env: ENV };
        for (const h of hosts) {
          const run = await h.load();
          const req = (path, body, origin, ip) => ({ url: h.site + '/api/' + path, method: 'POST',
            headers: { get: n => (n === 'origin' ? (origin === undefined ? h.site : origin) : n === h.ip ? (ip || '1.1.1.1') : null) }, text: async () => body });
          const st = async (...a) => { const r = await run(req(...a)); return { status: r.status, retry: r.headers.get('retry-after'), body: await r.json() }; };
          const claude = o => JSON.stringify(Object.assign({ model: 'claude-opus-5-5', max_tokens: 32000, messages: [{ role: 'user', content: 'hi' }] }, o));
          const before = upstream;
          eq((await st('claude/messages', claude(), null)).status, 403, h.name + ': a script that sends no Origin must be refused');
          eq((await st('claude/messages', claude(), 'https://evil.example')).status, 403, h.name + ': another site must be refused');
          eq((await st('claude/messages', claude({ model: 'claude-opus-4-1' }))).status, 400, h.name + ': unknown model');
          eq((await st('claude/messages', claude({ max_tokens: 64000 }))).status, 400, h.name + ': token budget over the cap');
          eq((await st('claude/messages', claude({ max_tokens: undefined }))).status, 400, h.name + ': missing max_tokens');
          eq((await st('claude/messages', claude({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] }))).status, 400, h.name + ': tools');
          eq((await st('claude/messages', claude({ messages: [1, 2, 3] }))).status, 400, h.name + ': a long conversation');
          eq((await st('claude/messages', 'not json')).status, 400, h.name + ': not JSON');
          eq((await st('claude/messages', claude({ system: 'x'.repeat(210 * 1024) }))).status, 413, h.name + ': oversized Claude body');
          eq((await st('groq/chat/completions', JSON.stringify({ tools: [{}] }))).status, 400, h.name + ': Groq tools');
          eq((await st('gemini/models/gemini-3.8-flash:generateContent', JSON.stringify({ generationConfig: { maxOutputTokens: 100000 } }))).status, 400, h.name + ': Gemini budget');
          eq(upstream, before, h.name + ': nothing refused may reach a provider');
          // Two Claude calls an hour per visitor, three for everyone (from ENV).
          eq((await st('claude/messages', claude())).status, 200, h.name + ': first call');
          eq((await st('claude/messages', claude())).status, 200, h.name + ': second call');
          const third = await st('claude/messages', claude());
          eq(third.status, 429, h.name + ': third call from the same visitor');
          eq(third.body.error.type, 'relay_limit');
          assert(/Try again in \d+ minutes?\./.test(third.body.error.message), 'limit message: ' + third.body.error.message);
          assert(+third.retry >= 60, 'retry-after: ' + third.retry);
          eq((await st('claude/messages', claude(), undefined, '2.2.2.2')).status, 200, h.name + ': another visitor still gets one');
          eq((await st('claude/messages', claude(), undefined, '3.3.3.3')).status, 429, h.name + ': the site-wide ceiling holds');
          eq((await st('groq/chat/completions', '{"max_completion_tokens":32000}')).status, 200, h.name + ': free providers keep their own allowance');
          eq(upstream, before + 4, h.name + ': only allowed calls reach a provider');
        }
      } finally { window.fetch = realFetch; delete globalThis.process; }
    });

    await test('Tailor button explains what is missing instead of greying out', async () => {
      await freshApp();
      const go = D.querySelector('.go-btn');
      assert(go && !go.disabled, 'button should be enabled');
      go.click();
      await waitFor(() => D.querySelector('.go-nudge'));
      assert(/Upload your CV/.test(D.querySelector('.go-nudge').textContent), 'nudge: ' + D.querySelector('.go-nudge').textContent);
    });

    await test('a two-page resume breaks between blocks, never through a line', async () => {
      const s = W.RB.sampleState();
      const more = s.experience.map(e => Object.assign({}, e, { id: e.id + 'x', company: e.company + ' II', bullets: e.bullets.concat(e.bullets) }));
      s.experience = s.experience.concat(more, more.map(e => Object.assign({}, e, { id: e.id + 'y' })));
      await freshApp({ 'atsResumeBuilder.v1': s, 'atsResumeBuilder.prefs': { mode: 'edit' } });
      const tab = D.querySelector('.mtab[data-view="preview"]');   // a narrow test frame shows the phone layout
      if (tab && W.getComputedStyle(tab.parentElement).display !== 'none') tab.click();
      await sleep(400);
      const page = D.querySelector('.page');
      const pages = Number((D.getElementById('pageInfo').textContent.match(/\d+/) || [1])[0]);
      assert(pages >= 2, 'expected at least two pages, got ' + pages);
      const h = s.settings.paper === 'a4' ? 297 / 25.4 * 96 : 11 * 96;
      const m = s.settings.margin * 96;
      const top = el => { let y = 0; while (el && el !== page) { y += el.offsetTop; el = el.offsetParent; } return y; };
      const bad = [...page.querySelectorAll('.resume li:not(.r-break-spacer), .r-item-head, .r-section h2, .r-skill-row')].filter(el => {
        const t = top(el), b = t + el.offsetHeight, p = Math.floor(t / h);
        return b > p * h + h - m + 1;   // runs into the bottom margin of its page
      });
      eq(bad.length, 0, 'lines crossing a page edge: ' + bad.map(e => e.textContent.slice(0, 30)).join(' | '));
      assert(page.querySelector('.r-break-spacer'), 'expected a page-break spacer');
    });

    await test('re-uploading our own Word download gives back the same resume', async () => {
      const txt = await (await fetch('/samples/sample-resume.txt')).text();
      const orig = W.ResumeParser.parseText(txt).state;
      let blob = null; const oc = W.URL.createObjectURL, oa = W.HTMLAnchorElement.prototype.click;
      W.URL.createObjectURL = b => { blob = b; return 'blob:x'; }; W.HTMLAnchorElement.prototype.click = function () {};
      try { await W.Exporter.downloadDocx(orig); } finally { W.URL.createObjectURL = oc; W.HTMLAnchorElement.prototype.click = oa; }
      assert(blob, 'no Word file produced');
      const back = (await W.ResumeParser.parseFile(new W.File([blob], 'cv.docx'))).state;
      const row = e => [e.role, e.company, e.location, e.start, e.current ? 'now' : e.end, e.bullets.length].join(' / ');
      eq(back.experience.map(row).join(' || '), orig.experience.map(row).join(' || '), 'positions');
      const cert = c => [c.name, c.issuer, c.date].join(' / ');
      eq(back.certifications.map(cert).join(' || '), orig.certifications.map(cert).join(' || '), 'certifications');
      const edu = e => [e.degree, e.field, e.school, e.location, e.end].join(' / ');
      eq(back.education.map(edu).join(' || '), orig.education.map(edu).join(' || '), 'education');
      eq(back.awards.length, orig.awards.length, 'awards');
      eq(back.personal.phone, orig.personal.phone, 'phone');
    });

    await test('download names keep letters in any script', async () => {
      eq(W.Exporter.baseName({ personal: { fullName: 'आकाश शर्मा', title: 'Data Analyst' } }), 'आकाश_शर्मा_Data_Analyst');
      eq(W.Exporter.baseName({ personal: { fullName: 'José O\'Brien / Ltd', title: '' } }), 'José_OBrien_Ltd_Resume');
    });

    await test('posting keywords never pair words across a comma', async () => {
      const kws = W.ATS.extractKeywords(('We need SEO, HubSpot, Tableau and SQL. A/B testing experience. ').repeat(30));
      assert(!kws.some(k => /seo hubspot|hubspot tableau|tableau sql/.test(k)), 'phrases across commas: ' + kws.join(', '));
      ['seo', 'hubspot', 'tableau', 'a/b testing'].forEach(k => assert(kws.includes(k), k + ' missing from ' + kws.join(', ')));
    });

    const failed = results.filter(r => !r.ok).length;
    log(failed ? 'fail' : 'pass', `${results.length - failed} passed, ${failed} failed`);
    window.__done = true;
  }
  run().catch(e => { log('fail', 'Runner crashed: ' + (e && e.stack || e)); results.push({ name: 'runner', ok: false, error: String(e) }); window.__done = true; });
})();
