import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

// Run the actual panel in an isolated browser. All artwork is synthetic and
// every bridge request is intercepted; no running app or user files are used.
const source = fs.readFileSync(process.env.PANEL_SOURCE_PATH || new URL('../src/panel.js', import.meta.url), 'utf8');
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, checksum]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(4, 0); header.writeUInt32BE(6, 4);
header[8] = 8; header[9] = 6;
const row = Buffer.from([0, ...Array.from({ length: 4 }, () => [80, 140, 210, 255]).flat()]);
const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.concat(Array(6).fill(row)))), chunk('IEND', Buffer.alloc(0)),
]);
const browser = await chromium.launch({ headless: true });
const results = [];

async function fixture() {
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.clock.install({ time: new Date('2026-12-01T00:00:00Z') });
  const requests = [], errors = [];
  const control = { mode: 'ok' };
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://wallpaper.local/**', async route => {
    const url = new URL(route.request().url());
    requests.push(url.pathname + url.search);
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 204 });
    if (control.mode === 'hang' || (control.mode === 'cache-hang' && url.pathname.startsWith('/mascot-derived/'))) return;
    if (control.mode === 'fail' || (control.mode === 'cache-missing' && url.pathname.startsWith('/mascot-derived/'))) return route.abort('failed');
    await route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: png });
  });
  await page.setContent('<!doctype html><html><body></body></html>');
  await page.evaluate(() => {
    window.__wePanelBuild = 'rope-recovery-test';
    window.__testPayload = { mascot: { enabled: true, form: 'whale', xPct: .88, size: 1 } };
    window.__wallpaper = { fullState: () => ({ payload: window.__testPayload }), cmd: () => {} };
  });
  return { page, requests, control, errors, mount: () => page.evaluate(source) };
}

const imageReady = page => page.waitForFunction(() => {
  const img = document.querySelector('#we-rope img');
  return img?.complete && img.naturalWidth > 0 && getComputedStyle(img).visibility !== 'hidden';
}, null, { timeout: 2500 });
const imageFailed = page => page.waitForFunction(() => {
  const img = document.querySelector('#we-rope img');
  return img?.complete && !img.naturalWidth && img.src.includes('/mascot/');
});

async function check(name, fn) {
  const f = await fixture();
  try {
    await fn(f);
    assert.deepEqual(f.errors, []);
    results.push({ name, status: 'passed' });
  } catch (e) {
    results.push({ name, status: 'failed', error: e.message });
  } finally { await f.page.close(); }
}

try {
  await check('failed art recovers without a config change or panel rebuild', async f => {
    f.control.mode = 'fail'; await f.mount(); await imageFailed(f.page);
    const count = f.requests.length;
    f.control.mode = 'ok';
    assert.equal((await f.mount()).reused, true);
    await f.page.clock.fastForward(1500); await imageReady(f.page);
    assert.ok(f.requests.length > count);
    assert.equal(await f.page.locator('#we-rope').count(), 1);
  });

  await check('cached art loads once and retains its size and position', async f => {
    await f.mount(); await imageReady(f.page);
    const before = await f.page.locator('#we-rope').boundingBox();
    await f.page.clock.fastForward(12000);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await f.page.locator('#we-rope').boundingBox(), before);
    assert.equal(before.width, 52); assert.equal(before.height, 81);
  });

  await check('missing derivative falls back to source art', async f => {
    f.control.mode = 'cache-missing'; await f.mount(); await imageReady(f.page);
    assert.ok(f.requests.some(p => p.startsWith('/mascot-derived/whale')));
    assert.ok(f.requests.some(p => p.startsWith('/mascot/whale')));
  });

  await check('failed art stays hidden and retries use increasing delays', async f => {
    f.control.mode = 'fail'; await f.mount(); await imageFailed(f.page);
    assert.equal(await f.page.locator('#we-rope img').evaluate(i => getComputedStyle(i).visibility), 'hidden');
    const placeholder = await f.page.locator('.we-rope-art').evaluate(a => getComputedStyle(a, '::after').content);
    assert.notEqual(placeholder, 'none');
    const count = f.requests.length;
    await f.page.clock.fastForward(500); assert.equal(f.requests.length, count);
    await f.page.clock.fastForward(600); await imageFailed(f.page);
    assert.equal(f.requests.length, count + 2);
    await f.page.clock.fastForward(1200); assert.equal(f.requests.length, count + 2);
    // The fallback remains the original control even when every image fails.
    await f.page.locator('#we-rope').click();
    assert.equal(await f.page.locator('.we-panel').count(), 1);
  });

  await check('stalled requests advance after the deadline', async f => {
    f.control.mode = 'hang'; await f.mount();
    const src = await f.page.locator('#we-rope img').getAttribute('src');
    f.control.mode = 'ok';
    await f.page.clock.fastForward(11000); await imageReady(f.page);
    assert.notEqual(await f.page.locator('#we-rope img').getAttribute('src'), src);
  });

  await check('a hanging cache request falls back to a working source', async f => {
    f.control.mode = 'cache-hang'; await f.mount();
    await f.page.clock.fastForward(11000); await imageReady(f.page);
    assert.ok(f.requests.some(p => p.startsWith('/mascot/whale')));
  });

  await check('both stages timing out recover after the service returns', async f => {
    f.control.mode = 'hang'; await f.mount();
    await f.page.clock.fastForward(11000);
    await f.page.clock.fastForward(11000);
    assert.equal(await f.page.locator('#we-rope img').evaluate(i => getComputedStyle(i).visibility), 'hidden');
    f.control.mode = 'ok';
    await f.page.clock.fastForward(1500); await imageReady(f.page);
  });

  await check('stale callbacks cannot overwrite a newly selected mascot', async f => {
    f.control.mode = 'hang'; await f.mount();
    await f.page.evaluate(() => {
      window.__staleError = document.querySelector('#we-rope img').onerror;
      window.__testPayload.mascot.form = 'maid';
    });
    await f.page.clock.fastForward(2000);
    const src = await f.page.locator('#we-rope img').getAttribute('src');
    assert.ok(src.includes('/maid'));
    await f.page.evaluate(() => window.__staleError());
    assert.equal(await f.page.locator('#we-rope img').getAttribute('src'), src);
    f.control.mode = 'ok';
    await f.page.clock.fastForward(11000); await imageReady(f.page);
  });

  await check('disabled or detached widgets mount again with unchanged settings', async f => {
    await f.mount(); await imageReady(f.page);
    await f.page.evaluate(() => { window.__testPayload.mascot.enabled = false; });
    await f.page.clock.fastForward(2000);
    assert.equal(await f.page.locator('#we-rope').count(), 0);
    await f.page.evaluate(() => { window.__testPayload.mascot.enabled = true; });
    await f.page.clock.fastForward(2000); await imageReady(f.page);
    await f.page.locator('#we-rope').evaluate(r => r.remove());
    await f.page.clock.fastForward(2000); await imageReady(f.page);
    assert.equal(await f.page.locator('#we-rope').count(), 1);
  });

  await check('vector art recovers through the same source-only path', async f => {
    await f.page.evaluate(() => { window.__testPayload.mascot.form = 'vector'; });
    f.control.mode = 'fail'; await f.mount(); await imageFailed(f.page);
    f.control.mode = 'ok';
    await f.page.clock.fastForward(1500); await imageReady(f.page);
    assert.ok(f.requests.every(p => p.startsWith('/mascot/vector')));
  });

  await check('keyboard toggling and pulling the rope still open the panel', async f => {
    await f.mount(); await imageReady(f.page);
    const rope = f.page.locator('#we-rope');
    await rope.press('Enter'); assert.equal(await f.page.locator('.we-panel').count(), 1);
    await rope.press('Space'); await f.page.clock.fastForward(300);
    assert.equal(await f.page.locator('.we-panel').count(), 0);
    const r = await rope.boundingBox(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    await f.page.mouse.move(x, y); await f.page.mouse.down();
    await f.page.mouse.move(x, y + 80, { steps: 8 }); await f.page.mouse.up();
    assert.equal(await f.page.locator('.we-panel').count(), 1);
    await f.page.locator('.wep-close').click(); await f.page.clock.fastForward(300);
    assert.equal(await f.page.locator('.we-panel').count(), 0);
    await imageReady(f.page);
  });
} finally { await browser.close(); }

console.log(JSON.stringify({ results }, null, 2));
process.exitCode = results.some(r => r.status === 'failed') ? 1 : 0;
