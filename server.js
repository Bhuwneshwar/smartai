const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const PORT = process.env.PORT || 3000;
const KEY_FILE = path.join(__dirname, 'keys.json');

const PROVIDERS = {
  openrouter: 'https://openrouter.ai/api/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  llm7: 'https://api.llm7.io/v1',
  kilo: 'https://api.kilo.ai/api/gateway',
  mistral: 'https://api.mistral.ai/v1',
  groq: 'https://api.groq.com/openai/v1'
};

const KEY_LINKS = {
  openrouter: 'https://openrouter.ai/workspaces/default/keys',
  gemini: 'https://aistudio.google.com/app/apikey',
  nvidia: 'https://build.nvidia.com/settings/api-keys',
  llm7: 'https://token.llm7.io',
  kilo: 'https://app.kilo.ai/profile',
  mistral: 'https://console.mistral.ai/api-keys',
  groq: 'https://console.groq.com/keys'
};

// [provider, model, context]. Add or remove lines here.
const MODELS = [
  ['openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free', 1000000],
  ['openrouter', 'nvidia/nemotron-3.5-super-vl:free', 1000000],
  ['gemini', 'gemini-3.8-flash', 1000000],
  ['nvidia', 'z-ai/glm-5.3-flash', 1000000],
  ['llm7', 'glm-5.3-flash', 1000000],
  ['llm7', 'deepseek-v4-pro', 1000000],
  ['kilo', 'recursive/flint-v1.0:free', 262000],
  ['nvidia', 'poolside/laguna-xs-2.1', 262000],
  ['mistral', 'mistral-medium-latest', 256000],
  ['groq', 'openai/gpt-oss-120b', 131000]
].sort((a, b) => b[2] - a[2]);

let keys = [];
try { keys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }
const saveKeys = () => fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });

const cooldown = new Map(); // id -> time when usable again
const rest = (id, sec) => cooldown.set(id, Date.now() + sec * 1000);
const resting = id => (cooldown.get(id) || 0) > Date.now();

const app = express();

// Only this phone may use it: blocks other websites from reaching your keys.
app.use((req, res, next) => {
  if (!['localhost', '127.0.0.1'].includes(req.hostname)) return res.sendStatus(403);
  if (req.method === 'POST' && !req.is('application/json')) return res.sendStatus(415);
  next();
});
app.use(express.json({ limit: '20mb' }));

app.get('/keys', (req, res) => res.json(keys.map(k =>
  ({ id: k.id, provider: k.provider, label: k.label, key: '…' + k.key.slice(-4) }))));

app.post('/keys', (req, res) => {
  const { provider, key, label } = req.body || {};
  if (!Object.hasOwn(PROVIDERS, provider) || typeof key !== 'string' || !key.trim())
    return res.status(400).json({ error: 'Choose a provider and enter a key' });
  if (keys.some(k => k.provider === provider && k.key === key.trim()))
    return res.status(409).json({ error: 'This key is already saved' });
  keys.push({ id: crypto.randomUUID(), provider, key: key.trim(), label: String(label || '') });
  saveKeys();
  res.json({ ok: true });
});

app.delete('/keys/:id', (req, res) => {
  keys = keys.filter(k => k.id !== req.params.id);
  saveKeys();
  res.json({ ok: true });
});

app.get('/status', (req, res) => res.json(MODELS.map(([provider, model, context]) => {
  const mine = keys.filter(k => k.provider === provider);
  const ready = mine.filter(k => !resting(k.id) && !resting(model) && !resting(k.id + model));
  return { provider, model, context, keys: mine.length, ready: ready.length };
})));

app.post('/v1/chat/completions', async (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.messages)) return res.status(400).json({ error: 'messages array required' });
  const tokens = JSON.stringify(body.messages).length / 4; // rough estimate
  const errors = [];
  let ac;
  res.on('close', () => { if (!res.writableEnded) ac?.abort(); });

  for (const [provider, model, context] of MODELS) {
    if (tokens > context) continue;
    for (const k of keys.filter(x => x.provider === provider)) {
      if (res.destroyed) return;
      if (resting(model)) break;
      if (resting(k.id) || resting(k.id + model)) continue;
      ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 90000);
      try {
        const r = await fetch(PROVIDERS[provider] + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + k.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, model }),
          signal: ac.signal
        });
        if (!r.ok) {
          errors.push(provider + ' ' + model + ': ' + r.status);
          await r.body?.cancel();
          if (r.status === 429) rest(k.id + model, Number(r.headers.get('retry-after')) || 60);
          else if ([401, 402, 403].includes(r.status)) rest(k.id, 3600);
          else if (r.status === 404) rest(model, 3600);
          else if (r.status >= 500) rest(k.id + model, 30);
          else break; // bad request for this model: try the next model
          continue;
        }
        res.set('x-used-model', provider + '/' + model);
        if (!body.stream) {
          const data = await r.json();
          if (!data.choices) throw new Error('no choices in reply');
          return res.json(data);
        }
        // Read up to the first data line so early errors can still fail over.
        const reader = r.body.getReader();
        const first = [];
        let text = '';
        while (!/^data: .*\n/m.test(text)) {
          const { value, done } = await reader.read();
          if (done) break;
          first.push(value);
          text += Buffer.from(value).toString();
        }
        if (!/^data: /m.test(text) || /^data: \{"error"/m.test(text)) throw new Error('stream error');
        clearTimeout(timer);
        res.set('Content-Type', 'text/event-stream');
        const stream = Readable.from((async function* () {
          yield* first;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return;
            yield value;
          }
        })());
        stream.on('error', () => res.end());
        return stream.pipe(res);
      } catch (e) {
        if (res.destroyed) return;
        res.removeHeader('x-used-model');
        errors.push(provider + ' ' + model + ': ' + e.message);
        rest(k.id + model, 30);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  res.status(503).json({ error: { message: 'No model available. Add keys or wait. ' + errors.join(' | ') } });
});

const PAGE = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Model relay</title>
<style>
:root{color-scheme:light dark;--bg:#eef1f8;--fg:#18214a;--card:#fff;--on:#2547d0;--off:#8a90a8}
@media(prefers-color-scheme:dark){:root{--bg:#141a33;--fg:#e6e9f7;--card:#1f2748;--on:#8ea6ff;--off:#777f9e}}
body{font:16px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg);max-width:40rem;margin:auto;padding:1rem}
input,select,button,textarea{font:inherit;color:inherit;background:var(--card);border:1px solid var(--off);border-radius:6px;padding:.6rem;width:100%;box-sizing:border-box;margin:.25rem 0}
button{border-color:var(--on);font-weight:600}
a{color:var(--on)}
ol,ul{padding-left:1.2rem}li{overflow-wrap:anywhere;margin:.4rem 0}
li.on{color:var(--on);font-weight:600}li.off{color:var(--off)}
li button{width:auto;padding:.1rem .6rem;margin-left:.5rem}
#out{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>Model relay</h1>
<textarea id="q" rows="3" placeholder="Ask something"></textarea>
<button id="send">Send</button>
<p id="out"></p>
<h2>Add a key</h2>
<select id="provider"></select>
<p><a id="getkey" target="_blank" rel="noopener"></a></p>
<input id="key" type="password" placeholder="API key">
<input id="label" placeholder="Label, for example: main">
<button id="add">Save key</button>
<ul id="list"></ul>
<h2>Try order</h2>
<ol id="models"></ol>
<script>
const $ = id => document.getElementById(id);
const api = (url, method, body) => fetch(url, { method: method || 'GET',
  headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
const item = (text, parent) => { const li = document.createElement('li'); li.textContent = text; $(parent).append(li); return li; };
const LINKS = KEY_LINKS_JSON;
PROVIDER_LIST.forEach(p => $('provider').add(new Option(p)));
const showLink = () => {
  const p = $('provider').value;
  $('getkey').href = LINKS[p];
  $('getkey').textContent = 'Get a ' + p + ' API key';
};
$('provider').onchange = showLink;
showLink();
async function load() {
  const [keys, models] = await Promise.all(['/keys', '/status'].map(u => api(u).then(r => r.json())));
  $('list').textContent = ''; $('models').textContent = '';
  if (!keys.length) item('No keys yet. Save one above to start.', 'list');
  keys.forEach(k => {
    const b = document.createElement('button');
    b.textContent = 'Delete';
    b.onclick = () => api('/keys/' + k.id, 'DELETE').then(load);
    item(k.provider + ' ' + k.key + ' ' + k.label, 'list').append(b);
  });
  models.forEach(m => item(m.model + ' (' + m.provider + ', ' + m.context / 1000 + 'K) ' +
    (m.ready ? 'ready' : m.keys ? 'resting' : 'no key'), 'models').className = m.ready ? 'on' : 'off');
}
$('add').onclick = async () => {
  const r = await api('/keys', 'POST', { provider: $('provider').value, key: $('key').value, label: $('label').value });
  if (!r.ok) return alert((await r.json()).error);
  $('key').value = ''; $('label').value = ''; load();
};
$('send').onclick = async () => {
  $('out').textContent = 'Waiting for a reply…';
  const r = await api('/v1/chat/completions', 'POST', { messages: [{ role: 'user', content: $('q').value }] });
  const d = await r.json();
  $('out').textContent = r.ok ? d.choices[0].message.content + '\\n\\nUsed: ' + r.headers.get('x-used-model') : d.error.message || d.error;
  load();
};
load();
</script>`;

app.get('/', (req, res) =>
  res.send(PAGE.replace('PROVIDER_LIST', JSON.stringify(Object.keys(PROVIDERS)))
    .replace('KEY_LINKS_JSON', JSON.stringify(KEY_LINKS))));

app.listen(PORT, '127.0.0.1', () => console.log('Open http://localhost:' + PORT));
