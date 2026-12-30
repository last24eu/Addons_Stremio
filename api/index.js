// Stremio Addon - Български субтитри с AI превод
// Намира английски субтитри от OpenSubtitles и ги превежда на български

const fetch = require('node-fetch');

// ====== Helpers ======

const MANIFEST = {
  id: 'org.bgsubs.aitranslate',
  version: '1.0.0',
  name: 'Български субтитри (AI превод)',
  description: 'Автоматично намиране на субтитри и превод на български чрез AI',
  resources: ['subtitles'],
  types: ['movie', 'series'],
  catalogs: [],
  idPrefixes: ['tt'],
  behaviorHints: { configurable: true, configurationRequired: false }
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}

function send(res, status, body, contentType = 'application/json') {
  Object.entries(corsHeaders()).forEach(([k, v]) => res.setHeader(k, v));
  res.setHeader('Content-Type', contentType);
  res.status(status).send(typeof body === 'string' ? body : JSON.stringify(body));
}

// Декодира base64url config от URL
function parseConfig(configStr) {
  if (!configStr) return {};
  try {
    const padded = configStr.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(padded, 'base64').toString('utf-8');
    return JSON.parse(json);
  } catch (e) {
    return {};
  }
}

function encodeConfig(cfg) {
  return Buffer.from(JSON.stringify(cfg))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// ====== OpenSubtitles ======
// Използваме OpenSubtitles REST API (без ключ, за публични SRT сваляния)
// За по-надеждна работа е добре потребителят да си направи безплатен ключ

async function fetchSubtitles(imdbId, season, episode, apiKey) {
  // Махаме "tt" префикса
  const cleanId = imdbId.replace(/^tt/, '');

  const params = new URLSearchParams({
    imdb_id: cleanId,
    languages: 'en'
  });
  if (season) params.append('season_number', String(season));
  if (episode) params.append('episode_number', String(episode));

  const headers = {
    'Api-Key': apiKey || 'jKNBvP3rfqGOPzwNHKEbQ4L2dFhBsKZS', // публичен demo ключ
    'User-Agent': 'StremioBGSubs v1.0'
  };

  try {
    const r = await fetch(
      `https://api.opensubtitles.com/api/v1/subtitles?${params}`,
      { headers, timeout: 10000 }
    );
    if (!r.ok) throw new Error(`OpenSubtitles ${r.status}`);
    const data = await r.json();
    return (data.data || []).slice(0, 3).map(item => ({
      id: item.id,
      fileId: item.attributes.files?.[0]?.file_id,
      release: item.attributes.release || 'Unknown',
      ratings: item.attributes.ratings || 0
    })).filter(s => s.fileId);
  } catch (e) {
    console.error('OpenSubtitles error:', e.message);
    return [];
  }
}

async function downloadSubtitle(fileId, apiKey) {
  const headers = {
    'Api-Key': apiKey || 'jKNBvP3rfqGOPzwNHKEbQ4L2dFhBsKZS',
    'Content-Type': 'application/json',
    'User-Agent': 'StremioBGSubs v1.0'
  };
  try {
    // Стъпка 1: получаваме линк за сваляне
    const r1 = await fetch('https://api.opensubtitles.com/api/v1/download', {
      method: 'POST',
      headers,
      body: JSON.stringify({ file_id: fileId }),
      timeout: 10000
    });
    if (!r1.ok) throw new Error(`Download request ${r1.status}`);
    const { link } = await r1.json();
    if (!link) throw new Error('No download link');

    // Стъпка 2: тегли SRT
    const r2 = await fetch(link, { timeout: 15000 });
    if (!r2.ok) throw new Error(`Subtitle file ${r2.status}`);
    return await r2.text();
  } catch (e) {
    console.error('Download error:', e.message);
    return null;
  }
}

// ====== SRT парсинг ======

function parseSRT(srtText) {
  const blocks = srtText.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
  const entries = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length < 3) continue;
    const idx = lines[0].trim();
    const time = lines[1].trim();
    const text = lines.slice(2).join('\n');
    if (!/^\d+$/.test(idx) || !time.includes('-->')) continue;
    entries.push({ idx, time, text });
  }
  return entries;
}

function buildSRT(entries) {
  return entries.map(e => `${e.idx}\n${e.time}\n${e.text}`).join('\n\n') + '\n';
}

// ====== AI превод ======

// Превежда масив от текстове в един API call (батч за ефективност)
async function translateBatch(texts, mode, claudeKey, deeplKey) {
  if (mode === 'claude' && claudeKey) {
    return translateWithClaude(texts, claudeKey);
  }
  if (mode === 'deepl' && deeplKey) {
    return translateWithDeepL(texts, deeplKey);
  }
  // fallback - публичен MyMemory (rate limited, само за тест)
  return translateWithMyMemory(texts);
}

async function translateWithClaude(texts, apiKey) {
  const numbered = texts.map((t, i) => `[${i + 1}] ${t.replace(/\n/g, ' ')}`).join('\n');
  const prompt = `Преведи следните филмови субтитри на български. Запази номерата [1], [2] и т.н. на всеки ред. Превеждай естествено - както биха звучали в български филм, не буквално. Запази тона и емоцията. Не добавяй обяснения, само превода.

${numbered}`;

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 4000,
      messages: [{ role: 'user', content: prompt }]
    }),
    timeout: 30000
  });

  if (!r.ok) {
    const err = await r.text();
    throw new Error(`Claude API: ${r.status} ${err.slice(0, 200)}`);
  }
  const data = await r.json();
  const content = data.content[0].text;

  // Парсваме обратно [1] [2] [3]...
  const lines = content.split('\n').filter(l => l.trim());
  const result = new Array(texts.length).fill('');
  for (const line of lines) {
    const m = line.match(/^\[(\d+)\]\s*(.+)$/);
    if (m) {
      const idx = parseInt(m[1]) - 1;
      if (idx >= 0 && idx < texts.length) result[idx] = m[2].trim();
    }
  }
  // Ако някой превод липсва, оставяме оригинала
  return result.map((t, i) => t || texts[i]);
}

async function translateWithDeepL(texts, apiKey) {
  // DeepL поддържа множество text параметри в един request
  const params = new URLSearchParams();
  texts.forEach(t => params.append('text', t));
  params.append('source_lang', 'EN');
  params.append('target_lang', 'BG');

  // Free ключове работят на api-free, paid на api
  const isFree = apiKey.endsWith(':fx');
  const url = isFree
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';

  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `DeepL-Auth-Key ${apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params,
    timeout: 30000
  });
  if (!r.ok) throw new Error(`DeepL: ${r.status}`);
  const data = await r.json();
  return data.translations.map(t => t.text);
}

async function translateWithMyMemory(texts) {
  // Прост безплатен fallback - НЕ за продукция, просто за тест
  const results = [];
  for (const text of texts) {
    try {
      const r = await fetch(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|bg`,
        { timeout: 5000 }
      );
      const d = await r.json();
      results.push(d.responseData?.translatedText || text);
    } catch {
      results.push(text);
    }
  }
  return results;
}

// Превежда цял SRT файл, на батчове
async function translateSRT(srtText, mode, claudeKey, deeplKey) {
  const entries = parseSRT(srtText);
  if (entries.length === 0) return srtText;

  const BATCH_SIZE = mode === 'claude' ? 50 : 30;
  const translated = [];

  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const batch = entries.slice(i, i + BATCH_SIZE);
    const texts = batch.map(e => e.text);
    try {
      const out = await translateBatch(texts, mode, claudeKey, deeplKey);
      batch.forEach((e, j) => translated.push({ ...e, text: out[j] || e.text }));
    } catch (err) {
      console.error('Batch translation failed:', err.message);
      // оставяме оригинала ако батчът се провали
      batch.forEach(e => translated.push(e));
    }
  }
  return buildSRT(translated);
}

// ====== In-memory cache (за един serverless instance) ======
const subtitleCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 часа

function cacheGet(key) {
  const entry = subtitleCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.t > CACHE_TTL) {
    subtitleCache.delete(key);
    return null;
  }
  return entry.data;
}

function cacheSet(key, data) {
  // прост LRU - изхвърляме най-старите ако имаме твърде много
  if (subtitleCache.size > 50) {
    const oldestKey = subtitleCache.keys().next().value;
    subtitleCache.delete(oldestKey);
  }
  subtitleCache.set(key, { data, t: Date.now() });
}

// ====== Configure Page (HTML) ======

function configurePage(host, currentConfig = {}) {
  const cfg = JSON.stringify(currentConfig);
  return `<!DOCTYPE html>
<html lang="bg">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Български субтитри – Настройки</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
    background: linear-gradient(135deg, #0f1419 0%, #1a1f2b 100%);
    color: #e6e6e6;
    min-height: 100vh;
    padding: 30px 20px;
  }
  .container { max-width: 600px; margin: 0 auto; }
  h1 { font-size: 24px; color: #8ab4f8; margin-bottom: 8px; font-weight: 500; }
  .subtitle { color: #8a95a8; font-size: 14px; margin-bottom: 28px; }
  .card {
    background: #1a1f2b;
    border: 1px solid #2a3142;
    border-radius: 10px;
    padding: 20px;
    margin-bottom: 16px;
  }
  .card h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 1px;
             color: #8a95a8; margin-bottom: 14px; font-weight: 600; }
  label { display: block; font-size: 13px; color: #c0c8d4; margin-bottom: 6px; margin-top: 14px; }
  label:first-of-type { margin-top: 0; }
  input[type=text], input[type=password], select {
    width: 100%; background: #0f1419; border: 1px solid #2a3142; color: #e6e6e6;
    padding: 10px 12px; border-radius: 6px; font-size: 14px; font-family: inherit;
  }
  input:focus, select:focus { outline: none; border-color: #8ab4f8; }
  .help { font-size: 12px; color: #8a95a8; margin-top: 6px; line-height: 1.4; }
  .help a { color: #8ab4f8; }
  .radio-group { display: flex; gap: 10px; flex-wrap: wrap; }
  .radio-opt {
    flex: 1; min-width: 150px; padding: 12px; background: #0f1419;
    border: 1px solid #2a3142; border-radius: 6px; cursor: pointer; text-align: center;
    transition: all 0.15s;
  }
  .radio-opt:hover { border-color: #4a5568; }
  .radio-opt.active { background: #1e3a5f; border-color: #8ab4f8; color: #fff; }
  .radio-opt strong { display: block; margin-bottom: 4px; }
  .radio-opt small { color: #8a95a8; font-size: 11px; }
  .radio-opt.active small { color: #c0d0e0; }
  .conditional { display: none; }
  .conditional.show { display: block; animation: fadeIn 0.2s; }
  @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
  button {
    width: 100%; background: #8ab4f8; color: #000; border: none;
    padding: 14px; border-radius: 8px; font-size: 15px; font-weight: 600;
    cursor: pointer; margin-top: 8px; font-family: inherit;
    transition: background 0.15s;
  }
  button:hover { background: #a8c5fa; }
  .install-link {
    display: none; margin-top: 16px; padding: 14px; background: #0f2d1a;
    border: 1px solid #2d5a3d; border-radius: 8px; word-break: break-all;
    font-family: monospace; font-size: 13px; color: #80ff80;
  }
  .install-link.show { display: block; }
  .install-btn {
    display: inline-block; margin-top: 10px; padding: 10px 18px;
    background: #4caf50; color: #fff; text-decoration: none; border-radius: 6px;
    font-weight: 600; font-family: inherit;
  }
  .install-btn:hover { background: #5cb860; }
</style>
</head>
<body>
<div class="container">
  <h1>🇧🇬 Български субтитри</h1>
  <div class="subtitle">Автоматично намиране и AI превод на субтитри</div>

  <div class="card">
    <h2>🤖 AI Преводач</h2>
    <div class="radio-group">
      <div class="radio-opt" data-mode="deepl">
        <strong>DeepL</strong>
        <small>Безплатно (500K знака/мес)</small>
      </div>
      <div class="radio-opt" data-mode="claude">
        <strong>Claude AI</strong>
        <small>Платено, най-добро качество</small>
      </div>
      <div class="radio-opt" data-mode="free">
        <strong>Безплатно</strong>
        <small>Базово качество</small>
      </div>
    </div>
  </div>

  <div class="card conditional" id="deeplCard">
    <h2>🔑 DeepL API ключ</h2>
    <label>Ключът ти (формат завършва на :fx за безплатния план)</label>
    <input type="password" id="deeplKey" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx">
    <div class="help">
      Безплатен ключ от
      <a href="https://www.deepl.com/pro-api" target="_blank">deepl.com/pro-api</a>
      — 500 000 знака на месец, без кредитна карта за регистрация.
    </div>
  </div>

  <div class="card conditional" id="claudeCard">
    <h2>🔑 Anthropic API ключ</h2>
    <label>API ключ от console.anthropic.com</label>
    <input type="password" id="claudeKey" placeholder="sk-ant-...">
    <div class="help">
      Регистрация на
      <a href="https://console.anthropic.com" target="_blank">console.anthropic.com</a>
      — превод на филм струва около $0.01-0.02 (1-2 цента) с Claude Haiku 4.5.
    </div>
  </div>

  <div class="card">
    <h2>📁 OpenSubtitles (опционално)</h2>
    <label>API ключ за OpenSubtitles (за по-надеждно сваляне)</label>
    <input type="password" id="osKey" placeholder="оставете празно за demo достъп">
    <div class="help">
      Безплатен ключ от
      <a href="https://www.opensubtitles.com/en/consumers" target="_blank">opensubtitles.com/en/consumers</a>.
      Ако оставиш празно, ще се използва demo ключ — работи, но има лимити.
    </div>
  </div>

  <button id="generate">Генерирай линк за инсталиране</button>

  <div class="install-link" id="installLink"></div>
</div>

<script>
const currentConfig = ${cfg};
const host = ${JSON.stringify(host)};
let mode = currentConfig.mode || 'deepl';

function selectMode(m) {
  mode = m;
  document.querySelectorAll('.radio-opt').forEach(el => {
    el.classList.toggle('active', el.dataset.mode === m);
  });
  document.getElementById('deeplCard').classList.toggle('show', m === 'deepl');
  document.getElementById('claudeCard').classList.toggle('show', m === 'claude');
}

document.querySelectorAll('.radio-opt').forEach(el => {
  el.addEventListener('click', () => selectMode(el.dataset.mode));
});

if (currentConfig.deeplKey) document.getElementById('deeplKey').value = currentConfig.deeplKey;
if (currentConfig.claudeKey) document.getElementById('claudeKey').value = currentConfig.claudeKey;
if (currentConfig.osKey) document.getElementById('osKey').value = currentConfig.osKey;
selectMode(mode);

document.getElementById('generate').addEventListener('click', () => {
  const cfg = {
    mode,
    deeplKey: document.getElementById('deeplKey').value.trim(),
    claudeKey: document.getElementById('claudeKey').value.trim(),
    osKey: document.getElementById('osKey').value.trim()
  };
  if (mode === 'deepl' && !cfg.deeplKey) {
    alert('Моля въведи DeepL API ключ или избери друг режим.');
    return;
  }
  if (mode === 'claude' && !cfg.claudeKey) {
    alert('Моля въведи Claude API ключ или избери друг режим.');
    return;
  }
  const encoded = btoa(JSON.stringify(cfg))
    .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const manifestUrl = host + '/' + encoded + '/manifest.json';
  const stremioUrl = 'stremio://' + manifestUrl.replace(/^https?:\\/\\//, '');

  document.getElementById('installLink').innerHTML =
    '<strong style="color:#fff;">Линк за инсталиране в Stremio:</strong><br>' +
    manifestUrl +
    '<br><a class="install-btn" href="' + stremioUrl + '">📥 Инсталирай в Stremio</a>';
  document.getElementById('installLink').classList.add('show');
});
</script>
</body>
</html>`;
}

// ====== Главен handler ======

module.exports = async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    Object.entries(corsHeaders()).forEach(([k, v]) => res.setHeader(k, v));
    return res.status(204).end();
  }

  const url = req.url || '/';
  const host = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;

  // Корен или /configure -> Configure page (без config)
  if (url === '/' || url === '/configure') {
    return send(res, 200, configurePage(host, {}), 'text/html');
  }

  // /<config>/configure -> Configure page (с предварително заредени настройки)
  let m = url.match(/^\/([^\/]+)\/configure$/);
  if (m) {
    const cfg = parseConfig(m[1]);
    return send(res, 200, configurePage(host, cfg), 'text/html');
  }

  // /<config>/manifest.json или /manifest.json
  if (url === '/manifest.json' || /^\/[^\/]+\/manifest\.json$/.test(url)) {
    return send(res, 200, MANIFEST);
  }

  // /<config>/subtitles/<type>/<id>.json
  m = url.match(/^\/([^\/]+)\/subtitles\/(movie|series)\/([^\/]+)\.json/);
  if (!m) {
    m = url.match(/^\/subtitles\/(movie|series)\/([^\/]+)\.json/);
    if (m) m = [null, '', m[1], m[2]];
  }

  if (m) {
    const [, configStr, type, idRaw] = m;
    const config = parseConfig(configStr);
    const mode = config.mode || 'free';

    // ID формат: tt1234567 (movie) или tt1234567:1:5 (series S01E05)
    const parts = idRaw.split(':');
    const imdbId = parts[0];
    const season = parts[1] ? parseInt(parts[1]) : null;
    const episode = parts[2] ? parseInt(parts[2]) : null;

    const cacheKey = `${imdbId}-${season || 0}-${episode || 0}-${mode}`;
    const cached = cacheGet(cacheKey);
    if (cached) return send(res, 200, { subtitles: cached });

    try {
      // 1. Намираме английски субтитри
      const candidates = await fetchSubtitles(imdbId, season, episode, config.osKey);
      if (candidates.length === 0) return send(res, 200, { subtitles: [] });

      // 2. Сваляме най-добрия (най-висок rating)
      candidates.sort((a, b) => b.ratings - a.ratings);
      const srtText = await downloadSubtitle(candidates[0].fileId, config.osKey);
      if (!srtText) return send(res, 200, { subtitles: [] });

      // 3. Превеждаме
      let translated = srtText;
      try {
        translated = await translateSRT(srtText, mode, config.claudeKey, config.deeplKey);
      } catch (e) {
        console.error('Translation failed, returning original:', e.message);
      }

      // 4. Връщаме като data URL (Stremio чете директно)
      const dataUrl = 'data:application/x-subrip;base64,' +
        Buffer.from(translated, 'utf-8').toString('base64');

      const subs = [{
        id: `bg-ai-${candidates[0].id}`,
        url: dataUrl,
        lang: 'bul'
      }];
      cacheSet(cacheKey, subs);
      return send(res, 200, { subtitles: subs });
    } catch (e) {
      console.error('Subtitle handler error:', e);
      return send(res, 200, { subtitles: [] });
    }
  }

  // Default
  return send(res, 404, { error: 'Not found' });
};

// За локално стартиране (node api/index.js)
if (require.main === module) {
  const http = require('http');
  const PORT = process.env.PORT || 7000;
  http.createServer(module.exports).listen(PORT, () => {
    console.log(`Addon running on http://localhost:${PORT}`);
    console.log(`Configure: http://localhost:${PORT}/configure`);
  });
}
