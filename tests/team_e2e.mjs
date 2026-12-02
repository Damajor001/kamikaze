// Stage 3 Team Tasks end-to-end UI test: A = admin, B = task manager, C = member, D = non-member.
// usage: KMZ_HP=$HTTPS_PROXY env -u HTTPS_PROXY -u HTTP_PROXY node tests/team_e2e.mjs <baseUrl>
// (KMZ_HP lets the SQL helper reach the Management API; the browser itself runs without a proxy.)
import { chromium } from '/tmp/pw/node_modules/playwright/index.mjs';
import { execSync } from 'child_process';
import fs from 'fs';
const BASE = process.argv[2] || 'http://localhost:4173/';
const DIR = '/workspace/projects/d77c93bd-6f15-4e9d-b9bf-9cfedab56ffc/kamikaze-app';
const results = []; const errors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) }); console.log(ok ? 'PASS' : 'FAIL', name, detail); };
const sql = (q) => JSON.parse(execSync(`${DIR}/scripts/sql.sh -`, { input: q, cwd: DIR,
  env: { ...process.env, HTTPS_PROXY: process.env.KMZ_HP || '', HTTP_PROXY: process.env.KMZ_HP || '' } }).toString() || '[]');
sql(fs.readFileSync(`${DIR}/tests/reset_test_users.sql`, 'utf8'));
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const shot = (page, n) => page.screenshot({ path: `${DIR}/tests/shots/team-${n}.png`, fullPage: true });
async function login(tag) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, permissions: ['camera'], acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${tag}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${tag}: pageerror ${e.message}`));
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.fill('input[name=email]', `kmz-test-${tag}@example.com`);
  await page.fill('input[name=password]', `TestPass-${tag}-9182`);
  await page.click('#authf button[type=submit]');
  await page.waitForSelector('#lightbtn', { timeout: 20000 });
  page.uid = await page.evaluate(async () => (await window.__kmz.sb.auth.getUser()).data.user.id);
  return page;
}
const nerve = async (p) => (await p.textContent('#nerve')).trim();
const go = async (p, hash, sel) => { if (p.url() === BASE + hash) await p.reload(); else await p.goto(BASE + hash); await p.waitForSelector(sel, { timeout: 20000 }); };
async function proofPhoto(p, note) {
  if (note) await p.fill('#tnote', note);
  await p.click('#tproofbtn');
  await p.waitForSelector('#snap:not([disabled])', { timeout: 15000 });
  await p.waitForTimeout(700);
  await p.click('#snap');
  await p.waitForSelector('#use:not([hidden])');
  await p.click('#use');
  await p.waitForSelector('text=IN REVIEW', { timeout: 60000 });
}

try {
  const A = await login('a'), B = await login('b'), C = await login('c'), D = await login('d');
  const tabs = await A.$$eval('.tabs a', (as) => as.map((a) => a.dataset.tab).join(','));
  check('5 tabs: Fuses, Dare, Teams, Inbox, Profile', tabs === 'home,dare,teams,inbox,profile', tabs);

  // ---- A creates the team
  await A.click('[data-tab=teams]'); await A.waitForSelector('#ctf');
  await A.fill('#tname', 'E2E Crew');
  await A.click('#ctf button[type=submit]');
  await A.waitForSelector('#bigcode', { timeout: 15000 });
  const code = (await A.textContent('#bigcode')).trim();
  const teamId = A.url().match(/team\/([0-9a-f-]{36})/)[1];
  check('A created a team, is admin, sees an 8-char invite code', /^[A-Z2-9]{8}$/.test(code) && (await A.textContent('#myrole')).includes('Admin'), code);
  await shot(A, '01-settings');

  // ---- B joins by link, C by code; D stays out
  await go(B, `#/join/${code}`, '#joincard');
  check('invite link shows the team name before joining', (await B.textContent('#joincard')).includes('E2E Crew'));
  await shot(B, '02-join');
  await B.click('#joinbtn'); await B.waitForSelector('.teamhead', { timeout: 15000 });
  await go(C, '#/teams', '#jtf');
  await C.fill('#jcode', code.toLowerCase()); await C.click('#jtf button[type=submit]');
  await C.waitForSelector('.teamhead', { timeout: 15000 });
  check('B joined by link and C by code, both as members', (await B.textContent('#myrole')).includes('Member') && (await C.textContent('#myrole')).includes('Member'));
  await go(D, `#/team/${teamId}`, '#teamnf');
  const leak = await D.evaluate(async (id) => {
    const sb = window.__kmz.sb;
    const r = await Promise.all([sb.from('teams').select('id').eq('id', id), sb.from('team_members').select('user_id').eq('team_id', id),
      sb.from('team_tasks').select('id').eq('team_id', id), sb.from('task_assignments').select('id').eq('team_id', id)]);
    return r.map((x) => (x.data || []).length).join('/');
  }, teamId);
  check('non-member D sees "not found" and reads 0 rows of the team', leak === '0/0/0/0', leak);

  // ---- roles
  await go(A, `#/team/${teamId}/members`, '.members');
  await A.click(`[data-act=promote][data-u="${B.uid}"]`);
  await A.waitForSelector(`[data-act=demote][data-u="${B.uid}"]`, { timeout: 15000 });
  check('admin promoted B to task manager', (await A.textContent(`.mrow[data-uid="${B.uid}"]`)).includes('Task manager'));
  await shot(A, '03-members');
  await go(C, `#/team/${teamId}`, '#tasklist');
  check('member C: no New task / CSV buttons, no Review segment', !(await C.$('#newtask')) && !(await C.$('#csvbtn')) && !(await C.$('[data-seg=review]')));
  await go(C, `#/team/${teamId}/members`, '.members');
  check('member C: no role or remove buttons', (await C.$$('[data-act]')).length === 0);
  const cPromote = await C.evaluate(async ([t, u]) => (await window.__kmz.sb.rpc('set_member_role', { p_team: t, p_user: u, p_role: 'manager' })).error?.message, [teamId, C.uid]);
  check('member C cannot promote self via the API', /Only the team admin/.test(cPromote || ''), cPromote);

  // ---- B (task manager) assigns a staked task with resubmits to C
  await go(B, `#/team/${teamId}`, '#newtask');
  await B.click('#newtask'); await B.waitForSelector('#ntf');
  await B.fill('#ntf input[name=title]', 'E2E: stack the chairs');
  await B.fill('#ntf textarea[name=details]', 'All chairs in hall B stacked');
  await B.click('#ntf .chips button[data-v="60"]');
  await B.fill('#ntf input[name=stake]', '10');
  await B.check(`#ntf input[name=who][value="${C.uid}"]`);
  await B.check('#resub'); await B.fill('#ntf input[name=max]', '2');
  await shot(B, '04-newtask');
  await B.click('#ntsend');
  await B.waitForSelector('.arow', { timeout: 15000 });
  const t1 = B.url().match(/task\/([0-9a-f-]{36})/)[1];
  check('task manager assigned the task; C shows "not accepted yet"', (await B.textContent(`.arow[data-uid="${C.uid}"]`)).includes('not accepted yet'));

  // ---- C: badge, inbox, accept, proof
  await go(C, '#/', '#lightbtn'); await C.waitForTimeout(1200);
  check('C sees Teams + Inbox badges', +(await C.textContent('#tbadge')).trim() >= 1 && +(await C.textContent('#ibadge')).trim() >= 1,
    `${await C.textContent('#tbadge')}/${await C.textContent('#ibadge')}`);
  await C.click('[data-tab=inbox]'); await C.waitForSelector('.inrow[data-a]');
  await shot(C, '05-inbox');
  await C.click('.inrow[data-a]'); await C.waitForSelector('#taccbtn');
  check('C sees the stake to hold before accepting, Nerve untouched (100)', (await nerve(C)) === '100' && (await C.textContent('.detail')).includes('holds'));
  await C.click('#taccbtn'); await C.waitForSelector('#tproofbtn', { timeout: 15000 });
  check('accept holds the stake (C 90)', (await nerve(C)) === '90', await nerve(C));
  const myCode = (await C.textContent('.detail .code.xl')).trim();
  await proofPhoto(C, 'All 40 chairs stacked');
  check('proof sent -> IN REVIEW, no proof button, note kept', !(await C.$('#tproofbtn')) && (await C.textContent('.proof')).includes('All 40 chairs stacked'));
  check('member does not see the AI advisory', !(await C.$('.ai')) && !/AI:/.test(await C.textContent('main')));
  await shot(C, '06-in-review');
  const cApprove = await C.evaluate(async (t) => {
    const sb = window.__kmz.sb;
    const { data: p } = await sb.from('task_proofs').select('id').eq('task_id', t).limit(1);
    return (await sb.rpc('review_team_proof', { p_proof: p[0].id, p_approve: true })).error?.message;
  }, t1);
  check('member C cannot approve own proof via the API', /Only the admin or a task manager/.test(cApprove || ''), cApprove);

  // ---- B reviews: reject with reason (resubmit allowed)
  await go(B, '#/', '#lightbtn'); await B.waitForTimeout(1200);
  check('B sees Inbox badge for the proof', +(await B.textContent('#ibadge')).trim() >= 1, await B.textContent('#ibadge'));
  await go(B, `#/team/${teamId}/review`, '.qcard');
  const img = await B.$eval('.qcard .witimg', (i) => new Promise((r) => (i.complete ? r(i.naturalWidth > 0) : (i.onload = () => r(true), i.onerror = () => r(false)))));
  check('reviewer loads the private photo, sees age + note + code + AI advisory', img && /waiting \d+m/.test(await B.textContent('.qcard .age'))
    && (await B.textContent('.qcard')).includes('All 40 chairs stacked') && (await B.textContent('.qcard')).includes(myCode) && await B.isVisible('.qcard .ai .pill'),
    (await B.textContent('.qcard .age')).trim());
  check('reject disabled until a reason is typed', await B.$eval('.qcard [data-ok="0"]', (b) => b.disabled));
  await shot(B, '07-review');
  await B.fill('.qcard .rnote', 'Code not visible');
  await B.click('.qcard [data-ok="0"]');
  await B.waitForSelector('#queueempty', { timeout: 15000 });
  await go(C, `#/task/${t1}`, '#tproofbtn');
  check('C sees the rejection reason and 1 attempt left', (await C.textContent('.detail')).includes('Code not visible') && (await C.textContent('.detail')).includes('1 attempt left'));
  await shot(C, '08-rejected');
  await proofPhoto(C, 'Second try, code on paper');

  // ---- B approves the resubmission
  await go(B, `#/team/${teamId}/review`, '.qcard');
  await B.click('.qcard [data-ok="1"]');
  await B.waitForSelector('#queueempty', { timeout: 15000 });
  await go(C, `#/task/${t1}`, '.result.win');
  check('approved: C gets stake + 20% back (90 + 12 = 102)', (await nerve(C)) === '102' && (await C.textContent('.result.win')).includes('+12'), await nerve(C));
  await shot(C, '09-approved');

  // ---- missed deadline through the live pg_cron job
  await go(B, `#/team/${teamId}/new`, '#ntf');
  await B.fill('#ntf input[name=title]', 'E2E: lock the gate');
  await B.click('#ntf .chips button[data-v="60"]');
  await B.fill('#ntf input[name=stake]', '5');
  await B.check(`#ntf input[name=who][value="${C.uid}"]`);
  await B.click('#ntsend'); await B.waitForSelector('.arow', { timeout: 15000 });
  const t2 = B.url().match(/task\/([0-9a-f-]{36})/)[1];
  await go(C, `#/task/${t2}`, '#taccbtn');
  await C.click('#taccbtn'); await C.waitForSelector('#tproofbtn', { timeout: 15000 });
  check('C holds 5 on the second task (97)', (await nerve(C)) === '97', await nerve(C));
  sql(`update public.team_tasks set deadline = now() - interval '5 seconds' where id = '${t2}';`);
  let failed = false; const t0 = Date.now();
  while (Date.now() - t0 < 100000) {
    const r = sql(`select status, resolved_by from public.task_assignments where task_id = '${t2}';`);
    if (r[0]?.status === 'failed') { failed = r[0].resolved_by === 'missed'; break; }
    await C.waitForTimeout(5000);
  }
  check('pg_cron failed the missed task (resolved_by missed)', failed, `${((Date.now() - t0) / 1000).toFixed(0)} s`);
  await go(C, `#/task/${t2}`, '.result.dead');
  check('C sees FAILED, stake lost (97)', (await C.textContent('.result.dead')).includes('Deadline passed') && (await nerve(C)) === '97', await nerve(C));

  // ---- dashboard, filters, CSV
  await go(A, `#/team/${teamId}/members`, '.members');
  const crow = await A.$$eval(`.mrow[data-uid="${C.uid}"] span`, (s) => s.map((x) => x.textContent.trim()));
  check('dashboard: C score 1, 1 completed, 1 failed, 0 pending', crow[1] === '1' && crow[2] === '1' && crow[3] === '1' && crow[4] === '0', crow.slice(1, 5).join('|'));
  await go(A, `#/team/${teamId}`, '#tasklist .taskcard');
  await A.click('#tfilters [data-f=approved]');
  const appr = await A.$$eval('#tasklist .taskcard h3', (h) => h.map((x) => x.textContent));
  await A.click('#tfilters [data-f=failed]');
  const fail = await A.$$eval('#tasklist .taskcard h3', (h) => h.map((x) => x.textContent));
  check('task filters: Approved = chairs, Failed = gate', appr.join() === 'E2E: stack the chairs' && fail.join() === 'E2E: lock the gate', `${appr} | ${fail}`);
  await A.click('#tfilters [data-f=all]');
  await shot(A, '10-dashboard');
  const [dl] = await Promise.all([A.waitForEvent('download', { timeout: 15000 }), A.click('#csvbtn')]);
  const csv = fs.readFileSync(await dl.path(), 'utf8').replace(/^\ufeff/, '');
  fs.writeFileSync(`${DIR}/tests/last_team_export.csv`, csv);
  const lines = csv.trim().split(/\r\n/);
  check('CSV download: header + 2 rows with the right outcomes', lines.length === 3 && lines[0].startsWith('task_title,task_details,member,status')
    && lines.some((l) => l.startsWith('E2E: stack the chairs,All chairs in hall B stacked,Tester c,approved,10,20,12,2,2'))
    && lines.some((l) => l.startsWith('E2E: lock the gate,,Tester c,failed,5,20,0,0,1') && l.includes(',missed,')), lines.join(' || '));
  check('CSV file name', /^kamikaze-e2e-crew-tasks-\d{4}-\d\d-\d\d\.csv$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  const cCsv = await C.evaluate(async (t) => (await window.__kmz.sb.rpc('team_export_rows', { p_team: t })).error?.message, teamId);
  check('member cannot pull the export rows', /Only the admin or a task manager/.test(cCsv || ''), cCsv);

  // ---- C leaves; then sees nothing
  await go(C, `#/team/${teamId}/settings`, '#leavebtn');
  await C.click('#leavebtn'); await C.waitForSelector('#jtf', { timeout: 15000 });
  await go(C, `#/task/${t1}`, '#tasknf');
  check('after leaving, C cannot open the team task', true);
} catch (e) {
  check('team e2e run completed', false, e.message.split('\n')[0]);
}
const real = errors.filter((e) => !/status of 40[03]/.test(e)); // deliberate refused API calls log 400/403
check('no console errors', real.length === 0, real.slice(0, 5).join(' | '));
await browser.close();
fs.writeFileSync(`${DIR}/tests/last_team_e2e_results.json`, JSON.stringify({ base: BASE, at: new Date().toISOString(), results, errors }, null, 2));
console.log(results.filter((r) => r.ok).length, '/', results.length);
