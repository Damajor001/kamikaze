// End-to-end UI test against the live Supabase project, using a local preview or a deployed URL.
// usage: node tests/e2e.mjs <baseUrl>
// Run with NO proxy env (env -u HTTPS_PROXY -u HTTP_PROXY) so no sandbox credential is injected into browser traffic.
import { chromium } from '/tmp/pw/node_modules/playwright/index.mjs';
const BASE = process.argv[2] || 'http://localhost:4173/';
const results = []; const errors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, detail); };

const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
async function newUser(email, password) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, permissions: ['camera'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${email}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${email}: pageerror ${e.message}`));
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#authf');
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', password);
  await page.click('#authf button[type=submit]');
  await page.waitForSelector('#lightbtn', { timeout: 20000 });
  return page;
}
const shot = (page, n) => page.screenshot({ path: `/workspace/projects/d77c93bd-6f15-4e9d-b9bf-9cfedab56ffc/kamikaze-app/tests/shots/${n}.png`, fullPage: true });

try {
  // signed-out render
  const p0 = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })).newPage();
  p0.on('console', (m) => { if (m.type() === 'error') errors.push(`anon: ${m.text()}`); });
  p0.on('pageerror', (e) => errors.push(`anon: pageerror ${e.message}`));
  await p0.goto(BASE, { waitUntil: 'networkidle' });
  check('sign-in screen renders', await p0.isVisible('.logo'));
  const manifest = await p0.evaluate(async () => (await fetch('./manifest.webmanifest')).ok);
  check('manifest served', manifest);
  await shot(p0, '01-auth');

  const A = await newUser('kmz-test-a@example.com', 'TestPass-a-9182');
  check('A signed in, home shows Nerve 100', (await A.textContent('.hero .big')).trim() === '100');
  await shot(A, '02-home');

  // light a fuse with witness B
  await A.click('#lightbtn');
  await A.waitForSelector('#lf');
  await A.fill('#lf input[name=title]', 'E2E: do 20 pushups');
  await A.click('.chips button[data-v="60"]');
  await A.fill('#lf input[name=stake]', '25');
  await A.fill('#lf input[name=forfeit]', 'E2E forfeit note');
  await A.fill('#lf input[name=witness]', 'kmz-test-b@example.com');
  await shot(A, '03-light');
  await A.click('#lf button[type=submit]');
  await A.waitForSelector('.code.xl', { timeout: 15000 });
  const code = (await A.textContent('.code.xl')).trim();
  check('fuse lit, code shown big', /^[A-Z]+-\d\d$/.test(code), code);
  check('stake held (nerve 75)', (await A.textContent('#nerve')).trim() === '75');
  await shot(A, '04-fuse');

  // proof via live (fake) camera
  await A.click('#proofbtn');
  await A.waitForSelector('#snap:not([disabled])', { timeout: 15000 });
  await A.waitForTimeout(800);
  await A.click('#snap');
  await A.waitForSelector('#use:not([hidden])');
  await shot(A, '05-camera');
  await A.click('#use');
  await A.waitForSelector('.proof', { timeout: 60000 });
  const verdictTxt = await A.textContent('.proof .pill');
  check('proof uploaded + checked by edge function', /AI (unavailable|fail|pass)/.test(verdictTxt), verdictTxt);
  await shot(A, '06-after-proof');

  // send to witness (AI unavailable/fail)
  if (await A.isVisible('#witbtn')) {
    await A.click('#witbtn');
    await A.waitForSelector('.result.meh', { timeout: 15000 });
    check('proof sent to witness, fuse in review', true);
  } else check('proof sent to witness, fuse in review', false, 'no witness button');
  const fuseUrl = A.url();

  // B approves in witness inbox
  const B = await newUser('kmz-test-b@example.com', 'TestPass-b-9182');
  await B.waitForTimeout(1000);
  check('B sees Inbox badge (witness request)', (await B.textContent('#ibadge')).trim() === '1');
  await B.click('[data-tab=inbox]');
  await B.waitForSelector('.wit', { timeout: 15000 });
  const imgOk = await B.$eval('.witimg', (i) => new Promise((r) => (i.complete ? r(i.naturalWidth > 0) : (i.onload = () => r(true), i.onerror = () => r(false)))));
  check('witness can load the private proof photo', imgOk);
  await shot(B, '07-witness');
  await B.fill('.wit .note', 'Looks done');
  await B.click('.wit [data-ok="1"]');
  await B.waitForSelector('.empty', { timeout: 15000 });
  await A.goto(fuseUrl); await A.reload(); await A.waitForSelector('.result.win', { timeout: 15000 });
  check('A survived via witness, nerve 75+25+5=105', (await A.textContent('.result')).includes('SURVIVED') && (await A.textContent('#nerve')).trim() === '105', (await A.textContent('#nerve')).trim());
  await shot(A, '08-survived');

  // second fuse, no witness -> finish unchecked
  await A.goto(BASE + '#/light'); await A.waitForSelector('#lf');
  await A.fill('#lf input[name=title]', 'E2E: read 10 pages');
  await A.fill('#lf input[name=stake]', '10');
  await A.click('#lf button[type=submit]');
  await A.waitForSelector('.code.xl', { timeout: 15000 });
  await A.click('#proofbtn');
  await A.waitForSelector('#snap:not([disabled])', { timeout: 15000 });
  await A.waitForTimeout(500); await A.click('#snap'); await A.click('#use');
  await A.waitForSelector('.proof', { timeout: 60000 });
  if (await A.isVisible('#uncbtn')) {
    A.once('dialog', (d) => d.accept());
    await A.click('#uncbtn');
    await A.waitForSelector('.result.meh', { timeout: 15000 });
    check('finish unchecked returns stake, no bonus (nerve 105)', (await A.textContent('#nerve')).trim() === '105');
  } else {
    // GROQ_API_KEY is set, so the fake-camera test pattern gets a real "AI fail" instead of "unavailable".
    // Correct behaviour then: no unchecked option, attempt used, fuse stays live, stake still held.
    const v = (await A.textContent('.proof .pill')).trim();
    check('AI fail (live model): no unchecked option, 4 tries left, stake held (95)',
      v === 'AI fail' && !(await A.isVisible('#uncbtn')) && (await A.textContent('.detail')).includes('4 / 5') && (await A.textContent('#nerve')).trim() === '95', v);
  }
  const finished = (await A.textContent('#nerve')).trim() === '105' ? 2 : 1;

  // history + profile render
  await A.click('[data-tab=home]'); await A.waitForSelector('#histlink'); await A.click('#histlink'); await A.waitForSelector('.hist');
  check('history lists finished fuses', (await A.$$('.hist')).length === finished, finished);
  await A.click('[data-tab=profile]'); await A.waitForSelector('.prof');
  await shot(A, '09-profile');
} catch (e) {
  check('e2e run completed', false, e.message.split('\n')[0]);
}
check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
const fs = await import('fs');
fs.writeFileSync('/workspace/projects/d77c93bd-6f15-4e9d-b9bf-9cfedab56ffc/kamikaze-app/tests/last_e2e_results.json', JSON.stringify({ base: BASE, results, errors }, null, 2));
