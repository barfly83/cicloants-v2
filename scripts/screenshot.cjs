/**
 * Screenshot automatici dell'app per le verifiche visive (Chromium headless via DevTools Protocol).
 *
 *   npm run build && (cd apps/web && npx vite preview --port 4317 &)
 *   node scripts/screenshot.cjs "http://localhost:4317/?debug" /tmp/shot passi.js
 *
 * passi.js contiene un array di passi: [codice JS da eseguire nella pagina, attesa in ms]; dopo ogni
 * passo si salva /tmp/shot-N.png e si stampa il valore restituito. Con ?debug la mappa è window.__cicloMap.
 * Dimensioni con W e H (predefinite 412×900, telefono). Serve chromium installato.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WS = require(path.join(__dirname, '..', 'node_modules', 'ws'));

const [url, out, scriptFile] = process.argv.slice(2);
const steps = scriptFile ? eval(fs.readFileSync(scriptFile, 'utf8')) : [''];
const W = +(process.env.W || 412);
const H = +(process.env.H || 900);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cicloants-shot-'));
const ch = spawn(
  'chromium',
  ['--headless=new', '--remote-debugging-port=9333', '--no-first-run', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist', `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank'],
  { stdio: 'ignore' }
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (u) =>
  new Promise((res, rej) =>
    http.get(u, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }).on('error', rej)
  );

(async () => {
  let tabs;
  for (let i = 0; i < 40; i++) {
    try { tabs = await get('http://127.0.0.1:9333/json'); break; } catch { await sleep(250); }
  }
  const ws = new WS(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.on('open', r));
  let id = 0;
  const pend = new Map();
  ws.on('message', (m) => { const d = JSON.parse(m); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 700 });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await sleep(6000);
  for (let i = 0; i < steps.length; i++) {
    const [code, wait] = Array.isArray(steps[i]) ? steps[i] : [steps[i], 1500];
    if (code) {
      const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
      if (r.result?.result?.value !== undefined) console.log('passo', i, JSON.stringify(r.result.result.value));
      if (r.result?.exceptionDetails) console.log('errore', i, r.result.exceptionDetails.exception?.description);
    }
    await sleep(wait);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${out}-${i}.png`, Buffer.from(shot.result.data, 'base64'));
  }
  ws.close();
  ch.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium sta ancora chiudendo */ }
  process.exit(0);
})();
