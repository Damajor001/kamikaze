// Stage 2 Dare end-to-end UI test with 3 real users (A, B, C) against the live Supabase project.
// usage: env -u HTTPS_PROXY -u HTTP_PROXY node tests/dare_e2e.mjs <baseUrl>   (reset test users first)
import { chromium } from '/tmp/pw/node_modules/playwright/index.mjs';
import fs from 'fs';
const BASE = process.argv[2] || 'http://localhost:4173/';
const DIR = '/workspace/projects/d77c93bd-6f15-4e9d-b9bf-9cfedab56ffc/kamikaze-app/tests';
const results = []; const errors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail) }); console.log(ok ? 'PASS' : 'FAIL', name, detail); };
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const shot = (page, n) => page.screenshot({ path: `${DIR}/shots/dare-${n}.png`, fullPage: true });
async function login(tag) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, permissions: ['camera'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${tag}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${tag}: pageerror ${e.message}`));
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.fill('input[name=email]', `kmz-test-${tag}@example.com`);
  await page.fill('input[name=password]', `TestPass-${tag}-9182`);
  await page.click('#authf button[type=submit]');
  await page.waitForSelector('#lightbtn', { timeout: 20000 });
  return page;
}
const nerve = async (p) => (await p.textContent('#nerve')).trim();
const go = async (p, hash, sel) => { await p.goto(BASE + hash); await p.waitForSelector(sel, { timeout: 20000 }); };
async function sendDare(p, query, task, stake, tstake) {
  await go(p, '#/dare/send', '#df');
  await p.fill('#dq', query);
  await p.waitForSelector('#dres .res', { timeout: 15000 });
  await p.click('#dres .res');
  await p.fill('#df input[name=task]', task);
  await p.click('#df .chips button[data-v="60"]');
  await p.fill('#df input[name=stake]', String(stake));
  await p.fill('#df input[name=tstake]', String(tstake));
  await p.click('#dsend');
  await p.waitForSelector('.detail.dare .code.xl', { timeout: 15000 });
  return p.url();
}
async function oneShot(p) {
  await p.click('#shotbtn');
  await p.waitForSelector('.oneshot-warn', { timeout: 5000 });
  const warn = (await p.textContent('.oneshot-warn')).includes('ONE SHOT');
  await p.click('#osgo');
  await p.waitForSelector('#snap:not([disabled])', { timeout: 15000 });
  await p.waitForTimeout(800);
  await p.click('#snap');
  await p.waitForSelector('#use:not([hidden])');
  await shot(p, '05-oneshot-camera');
  await p.click('#use');
  await p.waitForSelector('.result.meh:has-text("PROOF SENT")', { timeout: 60000 }); // the detail box, not the toast
  return warn;
}

try {
  const A = await login('a'), B = await login('b'), C = await login('c');
  check('3 users signed in at 100 Nerve', (await nerve(A)) === '100' && (await nerve(B)) === '100' && (await nerve(C)) === '100');
  check('Dare tab present, leaderboard linked from it', await A.isVisible('[data-tab=dare]') && !(await A.$('[data-tab=ranks]')));

  // ---- dare 1: A -> B (found by display name), accepted, one shot, approved
  const d1 = await sendDare(A, 'Tester b', 'E2E: 20 squats', 10, 15);
  const code1 = (await A.textContent('.code.xl')).trim();
  check('A sent dare by name search, stake held (90)', /^[A-Z]+-\d\d$/.test(code1) && (await nerve(A)) === '90', code1);
  await shot(A, '01-sent');
  await B.reload(); await B.waitForSelector('#lightbtn'); await B.waitForTimeout(1500);
  check('B sees Dare inbox badge 1', (await B.textContent('#dbadge')).trim() === '1', await B.textContent('#dbadge'));
  await B.click('[data-tab=dare]');
  await B.waitForSelector('.darecard', { timeout: 15000 });
  await shot(B, '02-incoming');
  await B.click('.darecard');
  await B.waitForSelector('#accbtn');
  await B.click('#accbtn');
  await B.waitForSelector('#shotbtn', { timeout: 15000 });
  check('B accepted, stake held (85), ONE SHOT warning shown', (await nerve(B)) === '85' && (await B.textContent('.oneshot-box')).includes('ONE SHOT'));
  await shot(B, '03-accepted');
  const warned = await oneShot(B);
  check('ONE SHOT confirm before capture', warned);
  check('proof sent -> waiting on challenger, no second shot button', !(await B.isVisible('#shotbtn')));
  await B.waitForSelector('.ai .pill', { timeout: 30000 });
  const aiB = (await B.textContent('.ai .pill')).trim();
  check('AI advisory shown (does not decide)', /AI/.test(aiB), aiB);
  await shot(B, '04-proof-sent');
  const errBefore = errors.length;
  const second = await B.evaluate(async (url) => {
    const sb = window.__kmz.sb; const uid = (await sb.auth.getUser()).data.user.id;
    const id = url.split('/dare/')[1];
    const r = await sb.storage.from('dare-proofs').upload(`${uid}/${id}/second.jpg`, new Blob([new Uint8Array([255, 216, 255])], { type: 'image/jpeg' }));
    return r.error ? r.error.message : 'uploaded';
  }, B.url());
  check('second proof upload blocked by storage policy', second !== 'uploaded', second);
  await B.waitForTimeout(300);
  const expected = errors.splice(errBefore).filter((e) => !/status of 40[03]/.test(e)); errors.push(...expected); // the deliberate refused upload logs one 400

  await A.reload(); await A.waitForSelector('.detail.dare'); await A.waitForTimeout(800);
  check('A sees review badge', +(await A.textContent('#dbadge')).trim() >= 1, await A.textContent('#dbadge'));
  await go(A, '#/dare/review', '.darecard');
  check('To review tab lists 1 proof', (await A.$$('.darecard')).length === 1);
  await A.click('.darecard');
  await A.waitForSelector('#appbtn');
  const img = await A.$eval('#dimg', (i) => new Promise((r) => (i.complete ? r(i.naturalWidth > 0) : (i.onload = () => r(true), i.onerror = () => r(false)))));
  check('challenger loads the private proof photo', img);
  check('AI advisory visible to challenger', await A.isVisible('.ai .pill'), await A.textContent('.ai'));
  check('reject disabled without a reason', await A.$eval('#rejbtn', (b) => b.disabled));
  await shot(A, '06-review');
  await A.click('#appbtn');
  await A.waitForSelector('.result.win', { timeout: 15000 });
  await B.reload(); await B.waitForSelector('.result.win', { timeout: 15000 });
  check('approved: B takes pot (85+25=110), streak 1', (await nerve(B)) === '110' && (await B.textContent('.stats .stat:nth-child(2) b')).trim() === '1', await nerve(B));
  await shot(B, '07-survived');

  // ---- dare 2: A -> B, B declines; A's open page updates live (realtime)
  const d2 = await sendDare(A, 'Tester b', 'E2E: eat a lemon', 20, 10);
  check('A stake held for dare 2 (70)', (await nerve(A)) === '70', await nerve(A));
  await go(B, '#/dare/' + d2.split('/dare/')[1], '#decbtn');
  const t0 = Date.now();
  await B.click('#decbtn');
  await B.waitForSelector('text=DECLINED', { timeout: 15000 });
  let live = true;
  try { await A.waitForSelector('text=DECLINED', { timeout: 40000 }); } catch { live = false; }
  check('A sees DECLINED without reload (realtime/polling)', live, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await A.reload(); await A.waitForSelector('.detail.dare');
  check('decline refunded A (90)', (await nerve(A)) === '90', await nerve(A));

  // ---- dare 3: C -> B by exact email, B accepts + shot, C rejects with reason -> KIA
  const d3 = await sendDare(C, 'kmz-test-b@example.com', 'E2E: handstand 10s', 10, 10);
  await go(B, '#/dare/' + d3.split('/dare/')[1], '#accbtn');
  await B.click('#accbtn'); await B.waitForSelector('#shotbtn', { timeout: 15000 });
  await oneShot(B);
  await go(C, '#/dare/' + d3.split('/dare/')[1], '#appbtn');
  await C.fill('#rnote', 'Code not in frame');
  check('reject enabled once a reason is typed', !(await C.$eval('#rejbtn', (b) => b.disabled)));
  await C.click('#rejbtn');
  await C.waitForSelector('.result.dead', { timeout: 15000 });
  check('rejected: C gets pot back (110)', (await nerve(C)) === '110', await nerve(C));
  await B.reload(); await B.waitForSelector('.result.dead', { timeout: 15000 });
  check('B shown KIA with the reason', (await B.textContent('.result.dead')).includes('Code not in frame'));
  check('B Nerve after KIA (100)', (await nerve(B)) === '100', await nerve(B));
  await shot(B, '08-kia');

  // ---- privacy: C cannot open the A<->B dare
  await go(C, '#/dare/' + d1.split('/dare/')[1], '#darenf');
  check('third party (C) cannot open A-B dare', true);
  const leak = await C.evaluate(async () => (await window.__kmz.sb.from('dares').select('id,task')).data);
  check('C can only read its own dare via REST', leak.length === 1, JSON.stringify(leak));

  // ---- leaderboard + wall of KIA
  await C.click('[data-tab=dare]'); await C.waitForSelector('#ranksbtn'); await C.click('#ranksbtn');
  await C.waitForSelector('.board .brow[data-uid]');
  const top = await C.$eval('.board .brow[data-uid]', (r) => [...r.querySelectorAll('span')].map((s) => s.textContent.trim()));
  check('leaderboard: B ranked 1 with 1 survived, 1 KIA', top[1].startsWith('Tester b') && top[2] === '1' && top[3] === '1', top.join('|'));
  await shot(C, '09-ranks');
  await C.click('.board .brow[data-uid]');
  await C.waitForSelector('.prof');
  await C.waitForSelector('#kiawall .kiacard');
  const wall = await C.textContent('#kiawall');
  check('Wall of KIA shows task + challenger, no photos', wall.includes('E2E: handstand 10s') && wall.includes('Tester c') && (await C.$$('#kiawall img')).length === 0, wall.replace(/\s+/g, ' ').trim());
  check('public profile shows Dare me button for others', await C.isVisible('#darethem'));
  await shot(C, '10-wall');
} catch (e) {
  check('dare e2e run completed', false, e.message.split('\n')[0]);
}
check('no console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
fs.writeFileSync(`${DIR}/last_dare_e2e_results.json`, JSON.stringify({ base: BASE, at: new Date().toISOString(), results, errors }, null, 2));
console.log(results.filter((r) => r.ok).length, '/', results.length);
