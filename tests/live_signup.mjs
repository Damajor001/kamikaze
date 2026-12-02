// Live smoke test on the deployed site: render, sign-up through the UI, console errors.
// usage: node tests/live_signup.mjs <baseUrl> <email> <password>   (run with no proxy env)
import { chromium } from '/tmp/pw/node_modules/playwright/index.mjs';
const [BASE, EMAIL, PW] = process.argv.slice(2);
const results = []; const errors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, detail); };
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('pageerror', (e) => errors.push('pageerror ' + e.message));
  p.on('requestfailed', (r) => errors.push('requestfailed ' + r.url() + ' ' + (r.failure()?.errorText || '')));
  const resp = await p.goto(BASE, { waitUntil: 'networkidle' });
  check('page 200', resp.status() === 200, resp.status());
  await p.waitForSelector('#authf', { timeout: 20000 });
  check('sign-in screen renders (logo)', await p.isVisible('.logo'));
  check('manifest served', await p.evaluate(async () => (await fetch('./manifest.webmanifest')).ok));
  await p.screenshot({ path: 'tests/shots/live-01-auth.png', fullPage: true });
  await p.click('.seg button[data-m="up"]');
  await p.waitForSelector('#authf input[name=name]');
  await p.fill('#authf input[name=name]', 'Live Smoke');
  await p.fill('#authf input[name=email]', EMAIL);
  await p.fill('#authf input[name=password]', PW);
  await p.click('#authf button[type=submit]');
  await p.waitForSelector('#lightbtn', { timeout: 25000 });
  const nerve = (await p.textContent('.hero .big')).trim();
  check('sign-up lands on home with Nerve 100', nerve === '100', nerve);
  await p.screenshot({ path: 'tests/shots/live-02-home.png', fullPage: true });
  await p.waitForTimeout(3000);
  const sw = await p.evaluate(async () => !!(await navigator.serviceWorker?.getRegistration()));
  check('service worker registered', sw);
} catch (e) { check('run', false, e.message); }
check('no console errors', errors.length === 0, errors.join(' | '));
await browser.close();
const fs = await import('fs');
fs.writeFileSync('tests/last_live_results.json', JSON.stringify({ base: BASE, at: new Date().toISOString(), results, errors }, null, 2));
