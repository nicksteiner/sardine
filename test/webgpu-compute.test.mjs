/**
 * webgpu-compute.test.mjs — the WebGPU compute paths (histogram, speckle
 * filters) in a real browser with WebGPU on: they must agree with the CPU
 * implementations, survive a lost device, and turn GPU validation errors
 * into a CPU fallback instead of a blank result.
 *
 * Node has no WebGPU, so test/unit only covers the CPU fallback.
 *
 * Runs on Chrome's software WebGPU adapter (SwiftShader) by default, so it
 * needs no GPU; pass --hardware to use the machine's Vulkan adapter.
 *
 * Run: node test/webgpu-compute.test.mjs [--hardware]
 */
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';

const PORT = 5179;
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist',
  ...(process.argv.includes('--hardware')
    ? ['--use-angle=vulkan']
    : ['--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'])];
const URL = `http://localhost:${PORT}/test/browser/webgpu-compute.html`;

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
  await page.waitForFunction('window.__done !== undefined', { timeout: 120000 });
  const d = await page.evaluate('window.__done');
  await browser.close();
  if (d.ok) { console.log('\n✓ PASS  WebGPU compute matches CPU and survives device loss'); code = 0; }
  else { console.error('\n✗ FAIL  ' + JSON.stringify(d, null, 2)); }
} catch (e) {
  console.error('\n✗ FAIL  ' + e.message);
} finally {
  vite.kill('SIGTERM');
}
process.exit(code);
