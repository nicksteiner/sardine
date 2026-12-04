/**
 * sar-sr.test.mjs — the exported ×2 super-resolution net must run on real
 * NISAR tiles in a real browser through the real ml/registry path: lazy ORT,
 * EP negotiation, the dB transform, scaled (2×) tiled output.
 *
 * Asserts the pipeline (output is 2× the input, finite, and closer to the
 * native tile than a nearest-neighbour upsample). The held-out-site numbers
 * live in the manifest provenance; tools/train_sar_sr.py produces them.
 */
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';

const PORT = 5178;
// Run twice: plain (ORT falls back to wasm) and with WebGPU enabled. The two
// providers disagree on NaN-testing ops, and a wasm-only run hid exactly that.
const GPU_ARGS = process.argv.includes('--webgpu')
  ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=vulkan', '--ignore-gpu-blocklist'] : [];
const URL = `http://localhost:${PORT}/test/browser/sar-sr.html`;

const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'vite.test.config.js', '--port', String(PORT), '--strictPort'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('vite did not start in 60s')), 60000);
  const scan = (b) => { if (/Local:\s+http/.test(String(b))) { clearTimeout(t); resolve(); } };
  vite.stdout.on('data', scan); vite.stderr.on('data', scan);
});

let code = 1;
try {
  await ready;
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', ...GPU_ARGS] });
  const page = await browser.newPage();
  page.on('console', (m) => { const t = m.text(); if (t.startsWith('[chk]')) console.log('  ' + t.slice(6)); });
  page.on('pageerror', (e) => console.log('  PAGEERROR: ' + String(e).slice(0, 300)));
  await page.goto(URL, { waitUntil: 'load', timeout: 60000 });
  // First run pays the ORT wasm fetch + session create; be generous.
  await page.waitForFunction('window.__done !== undefined', { timeout: 300000 });
  const d = await page.evaluate('window.__done');
  await browser.close();
  if (d.ok) { console.log('\n✓ PASS  SAR super-resolution ×2 runs on real NISAR tiles in-browser'); code = 0; }
  else { console.error('\n✗ FAIL  ' + JSON.stringify(d, null, 2)); }
} catch (e) {
  console.error('\n✗ FAIL  ' + e.message);
} finally {
  vite.kill('SIGTERM');
}
process.exit(code);
