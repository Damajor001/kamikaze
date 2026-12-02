import './style.css';
import { createClient } from '@supabase/supabase-js';

// ------------------------------------------------------------------ setup
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_KEY; // publishable key: safe in the browser, RLS protects data
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
window.__kmz = { sb }; // handy for debugging / e2e tests

const app = document.getElementById('app');
const MIN_MS = 15 * 60 * 1000;
const MAX_MS = 7 * 24 * 3600 * 1000;
const MAX_ATTEMPTS = 5;

let session = null;
let me = null; // profile row
let tickTimer = null;
let sweepTimer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root = document) => root.querySelector(sel);

function toast(msg, kind = '') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show ' + kind;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = ''), 3800);
}
function errMsg(e) {
  const m = e?.message || e?.error_description || String(e);
  return m.replace(/^.*?ERROR:\s*/i, '');
}

function fmtLeft(ms) {
  if (ms <= 0) return '00:00';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  if (d > 0) return `${d}d ${p(h)}:${p(m)}:${p(sec)}`;
  return h > 0 ? `${p(h)}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}
const fmtDate = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const bonusFor = (stake) => Math.max(2, Math.round(stake * 0.2));

// Heat: fraction of the fuse that has burned (0..1)
function heat(f) {
  const total = new Date(f.deadline) - new Date(f.created_at);
  const left = new Date(f.deadline) - Date.now();
  return Math.min(1, Math.max(0, 1 - left / total));
}
function heatClass(f) {
  if (!['active', 'review'].includes(f.status)) return '';
  const left = new Date(f.deadline) - Date.now();
  if (left <= 0) return 'h-dead';
  if (left < 5 * 60 * 1000 || heat(f) > 0.9) return 'h-crit';
  if (heat(f) > 0.66) return 'h-hot';
  return '';
}

// ------------------------------------------------------------------ data
async function loadMe() {
  const { data, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (error) throw error;
  me = data;
  return me;
}
async function sweep() {
  // Lazy burn: server-side function burns only *my* expired fuses.
  try { await sb.rpc('sweep_my_fuses'); } catch (_) { /* cron covers it */ }
}
async function myFuses(statuses) {
  let q = sb.from('fuses').select('*').eq('user_id', session.user.id);
  if (statuses) q = q.in('status', statuses);
  const { data, error } = await q.order('deadline', { ascending: true });
  if (error) throw error;
  return data;
}
async function pendingWitnessCount() {
  const { count } = await sb.from('proofs').select('id, fuses!inner(witness_id)', { count: 'exact', head: true })
    .eq('witness_status', 'pending').eq('fuses.witness_id', session.user.id);
  return count || 0;
}

// ------------------------------------------------------------------ layout
// A view that finishes loading after the user (or a realtime refresh) has moved to another screen must not
// paint over it: shell() refuses to build a stale screen, which aborts that view quietly.
const STALE = new Error('stale view');
let routeHash = '#/';
window.addEventListener('unhandledrejection', (e) => { if (e.reason === STALE) e.preventDefault(); });
// Re-rendering the same screen (a realtime or polling refresh) keeps whatever the user had typed: shell() snapshots
// text fields of the screen being replaced and puts the text back into the matching empty fields of the new one.
let paintedHash = null;
const fieldKey = (el) => el.id || `${el.closest('[data-p]')?.dataset.p || ''}|${el.name || el.className}`;
function shell(inner, active) {
  if ((location.hash || '#/') !== routeHash) throw STALE;
  if (paintedHash === routeHash) {
    const keep = [...app.querySelectorAll('textarea, input:not([type]), input[type=text], input[type=email], input[type=number]')]
      .filter((el) => el.value && el.value !== el.defaultValue).map((el) => [fieldKey(el), el.value, document.activeElement === el]);
    if (keep.length) queueMicrotask(() => keep.forEach(([k, v, focus]) => {
      const el = [...app.querySelectorAll('textarea, input')].find((x) => fieldKey(x) === k);
      if (el && (!el.value || el.value === el.defaultValue)) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); if (focus) el.focus(); }
    }));
  }
  paintedHash = routeHash;
  // Five tabs: Witness moved into Inbox; History lives on Fuses + Profile; Ranks on Dare + Profile.
  const tabs = [
    ['#/', 'Fuses', 'home'],
    ['#/dare', 'Dare', 'dare'],
    ['#/teams', 'Teams', 'teams'],
    ['#/inbox', 'Inbox', 'inbox'],
    ['#/profile', 'Profile', 'profile'],
  ];
  const badgeId = { inbox: 'ibadge', dare: 'dbadge', teams: 'tbadge' };
  return `
  <header class="top">
    <a href="#/" class="brand"><img class="bmark" src="./icons/mark.svg" alt="">KAMIKAZE</a>
    <div class="stats">
      <span class="stat"><b id="nerve">${me?.nerve ?? '–'}</b><small>NERVE</small></span>
      <span class="stat"><b>${me?.streak ?? 0}</b><small>STREAK</small></span>
    </div>
  </header>
  <main class="page">${inner}</main>
  <nav class="tabs">${tabs.map(([h, l, k]) => `<a href="${h}" class="${active === k ? 'on' : ''}" data-tab="${k}">${l}${badgeId[k] ? `<i id="${badgeId[k]}" class="badge"></i>` : ''}</a>`).join('')}</nav>`;
}

function startTicker() {
  clearInterval(tickTimer);
  const tick = () => {
    document.querySelectorAll('[data-deadline]').forEach((el) => {
      const left = new Date(el.dataset.deadline) - Date.now();
      el.textContent = left > 0 ? fmtLeft(left) : (el.dataset.endtext || (el.dataset.status === 'review' ? 'WITNESS REVIEW' : 'BURNING…'));
      const card = el.closest('[data-fuse]');
      if (card) {
        const f = { deadline: el.dataset.deadline, created_at: card.dataset.created, status: el.dataset.status };
        card.classList.remove('h-hot', 'h-crit', 'h-dead');
        const c = heatClass(f); if (c) card.classList.add(c);
        const bar = card.querySelector('.fusebar i');
        if (bar) bar.style.width = `${(1 - heat(f)) * 100}%`;
      }
    });
  };
  tick();
  tickTimer = setInterval(tick, 1000);
}

// ------------------------------------------------------------------ screens
function viewAuth(mode = 'in') {
  clearInterval(tickTimer);
  app.innerHTML = `
  <section class="auth">
    <div class="ember-bg" aria-hidden="true"></div>
    <img class="mark" src="./icons/mark.svg" alt="" width="120" height="120">
    <h1 class="logo">KAMIKAZE</h1>
    <p class="tag">Commit. Then risk losing it.</p>
    <div class="seg"><button data-m="in" class="${mode === 'in' ? 'on' : ''}">Sign in</button><button data-m="up" class="${mode === 'up' ? 'on' : ''}">Sign up</button></div>
    <form id="authf" class="card form" autocomplete="on">
      ${mode === 'up' ? `<label>Display name<input name="name" required maxlength="40" autocomplete="nickname" placeholder="What the crowd calls you"></label>` : ''}
      <label>Email<input name="email" type="email" required autocomplete="email"></label>
      <label>Password<input name="password" type="password" required minlength="8" autocomplete="${mode === 'up' ? 'new-password' : 'current-password'}" placeholder="8+ characters"></label>
      <button class="btn fire" type="submit">${mode === 'up' ? 'Create account' : 'Sign in'}</button>
    </form>
    ${/^#\/join\//.test(location.hash) ? '<p class="hint center" id="joinhint">Sign in or create an account to join the team.</p>' : ''}
    <p class="fine">Pilot build. Nerve points only, no real money.</p>
  </section>`;
  app.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => viewAuth(b.dataset.m)));
  $('#authf').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = e.target.querySelector('button'); btn.disabled = true;
    try {
      if (mode === 'up') {
        const { error } = await sb.auth.signUp({ email: fd.get('email'), password: fd.get('password'), options: { data: { display_name: fd.get('name') } } });
        if (error) throw error;
        toast('Welcome. 100 Nerve to start.', 'ok');
      } else {
        const { error } = await sb.auth.signInWithPassword({ email: fd.get('email'), password: fd.get('password') });
        if (error) throw error;
      }
    } catch (err) { toast(errMsg(err), 'bad'); btn.disabled = false; }
  };
}

function fuseCard(f) {
  const left = new Date(f.deadline) - Date.now();
  return `
  <a class="fuse card ${heatClass(f)}" href="#/fuse/${f.id}" data-fuse="${f.id}" data-created="${f.created_at}">
    <div class="fuse-top"><span class="code sm">${esc(f.code)}</span><span class="stake">${f.stake} <small>NERVE</small></span></div>
    <h3>${esc(f.title)}</h3>
    <div class="fusebar"><i style="width:${(1 - heat(f)) * 100}%"></i><b class="spark"></b></div>
    <div class="fuse-bot"><span class="count" data-deadline="${f.deadline}" data-status="${f.status}">${fmtLeft(left)}</span>
      <span class="pill ${f.status}">${f.status === 'review' ? 'with witness' : f.attempts ? `${MAX_ATTEMPTS - f.attempts} tries left` : 'live'}</span></div>
  </a>`;
}

async function viewHome() {
  await sweep();
  await loadMe();
  const fuses = await myFuses(['active', 'review']);
  app.innerHTML = shell(`
    <section class="hero">
      <div><div class="big">${me.nerve}</div><div class="lbl">Nerve</div></div>
      <div><div class="big">${me.streak}</div><div class="lbl">Streak${me.best_streak ? ` · best ${me.best_streak}` : ''}</div></div>
    </section>
    <a href="#/light" class="btn fire xl" id="lightbtn">Light a fuse</a>
    <div class="linkrow"><h2 class="sec">Live fuses</h2><a href="#/history" class="link" id="histlink">History →</a></div>
    ${fuses.length ? `<div class="list">${fuses.map(fuseCard).join('')}</div>`
      : `<div class="empty card">No fuse burning. Pick a task, set a deadline, stake some Nerve.</div>`}
  `, 'home');
  startTicker();
  badge();
}

async function badge() {
  const [n, inbox, ti] = await Promise.all([pendingWitnessCount().catch(() => 0), dareInbox(), teamInbox()]);
  const setB = (id, v) => { const b = document.getElementById(id); if (b) { b.textContent = v || ''; b.className = 'badge' + (v ? ' on' : ''); } };
  setB('dbadge', inbox.badge);
  setB('tbadge', (ti.to_review || 0) + (ti.to_answer || 0) + (ti.unseen || 0));
  // Inbox = everything waiting on you: witness requests, dares to answer/judge, team proofs to review, team tasks to answer.
  setB('ibadge', n + (inbox.incoming || 0) + (inbox.to_review || 0) + (ti.to_review || 0) + (ti.to_answer || 0));
  return inbox;
}

async function viewLight() {
  await loadMe();
  const presets = [['15m', 15], ['1h', 60], ['3h', 180], ['Tonight 23:59', 'tonight'], ['24h', 1440], ['3d', 4320], ['7d', 10080]];
  app.innerHTML = shell(`
    <h2 class="sec">Light a fuse</h2>
    <form id="lf" class="card form">
      <label>Task<input name="title" required maxlength="120" placeholder="e.g. Finish chapter 4 notes"></label>
      <label>Deadline</label>
      <div class="chips">${presets.map(([l, v]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}</div>
      <input name="deadline" type="datetime-local" required>
      <small class="hint" id="dlhint">15 minutes to 7 days from now.</small>
      <label>Stake <span class="hint">(5 – ${me.nerve} Nerve)</span>
        <div class="stakerow"><input name="stake" type="range" min="5" max="${Math.max(5, me.nerve)}" value="${Math.min(20, Math.max(5, me.nerve))}" ${me.nerve < 5 ? 'disabled' : ''}><output id="stakeo"></output></div>
      </label>
      <small class="hint" id="bonushint"></small>
      <label>Forfeit note <span class="hint">(optional, shown publicly on your profile if it burns)</span>
        <input name="forfeit" maxlength="200" placeholder="e.g. I owe the group chat a pizza"></label>
      <label>Witness email <span class="hint">(optional, a KAMIKAZE player who can approve your proof if the AI can't)</span>
        <input name="witness" type="email" placeholder="friend@example.com"></label>
      <button class="btn fire" type="submit" ${me.nerve < 5 ? 'disabled' : ''}>Light it</button>
      ${me.nerve < 5 ? '<p class="warn">You need at least 5 Nerve to stake.</p>' : ''}
    </form>`, 'home');

  const form = $('#lf');
  const dl = form.deadline, stake = form.stake;
  const toLocal = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 16); };
  dl.min = toLocal(new Date(Date.now() + MIN_MS));
  dl.max = toLocal(new Date(Date.now() + MAX_MS));
  dl.value = toLocal(new Date(Date.now() + 60 * 60000));
  const upd = () => {
    $('#stakeo').textContent = stake.value;
    $('#bonushint').textContent = `Survive: +${bonusFor(+stake.value)} bonus. Burn: lose ${stake.value}.`;
  };
  stake.oninput = upd; upd();
  form.querySelectorAll('.chips button').forEach((b) => (b.onclick = () => {
    let d;
    if (b.dataset.v === 'tonight') { d = new Date(); d.setHours(23, 59, 0, 0); if (d - Date.now() < MIN_MS) d = new Date(d.getTime() + 86400000); }
    else d = new Date(Date.now() + (+b.dataset.v) * 60000 + 30000);
    dl.value = toLocal(d);
    form.querySelectorAll('.chips button').forEach((x) => x.classList.toggle('on', x === b));
  }));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const deadline = new Date(dl.value);
    const diff = deadline - Date.now();
    if (isNaN(diff) || diff < MIN_MS - 30000) return toast('Deadline must be at least 15 minutes away', 'bad');
    if (diff > MAX_MS) return toast('Deadline can be at most 7 days away', 'bad');
    const btn = form.querySelector('[type=submit]'); btn.disabled = true;
    const { data, error } = await sb.rpc('light_fuse', {
      p_title: form.title.value, p_deadline: deadline.toISOString(), p_stake: +stake.value,
      p_forfeit: form.forfeit.value || null, p_witness_email: form.witness.value || null,
    });
    if (error) { btn.disabled = false; return toast(errMsg(error), 'bad'); }
    toast(`Fuse lit: ${data.code}`, 'ok');
    location.hash = `#/fuse/${data.id}`;
  };
}

async function viewFuse(id) {
  await sweep();
  await loadMe();
  const { data: f, error } = await sb.from('fuses').select('*').eq('id', id).maybeSingle();
  if (error || !f) { app.innerHTML = shell('<div class="empty card">Fuse not found.</div>', 'home'); return; }
  const mine = f.user_id === session.user.id;
  const { data: proofs } = await sb.from('proofs').select('*').eq('fuse_id', id).order('created_at', { ascending: false });
  let witnessName = '';
  if (f.witness_id) {
    const { data: w } = await sb.from('profiles').select('display_name').eq('id', f.witness_id).maybeSingle();
    witnessName = w?.display_name || 'your witness';
  }
  const last = proofs?.[0];
  const live = f.status === 'active';
  const left = new Date(f.deadline) - Date.now();
  const attemptsLeft = MAX_ATTEMPTS - f.attempts;
  const canProof = mine && live && left > 0 && attemptsLeft > 0;
  const canWitness = mine && live && f.witness_id && last && ['fail', 'unavailable'].includes(last.ai_verdict)
    && last.witness_status === 'none' && new Date(last.submitted_at) <= new Date(f.deadline);
  const canUnchecked = mine && live && !f.witness_id && last && last.ai_verdict === 'unavailable';

  const outcome = {
    survived: `<div class="result win">SURVIVED<small>+${f.reward} Nerve back (${f.stake} stake + ${f.reward - f.stake} bonus) · ${f.resolved_by === 'witness' ? 'witness approved' : 'AI verified'}</small></div>`,
    unchecked: `<div class="result meh">FINISHED UNCHECKED<small>${f.stake} Nerve back, no bonus, streak unchanged</small></div>`,
    burned: `<div class="result dead">BURNED<small>${f.stake} Nerve lost · streak reset${f.forfeit_note ? ` · forfeit now public: “${esc(f.forfeit_note)}”` : ''}</small></div>`,
  }[f.status] || '';

  app.innerHTML = shell(`
    <article class="detail card ${heatClass(f)} ${f.status === 'burned' ? 'ashed' : ''}" data-fuse="${f.id}" data-created="${f.created_at}">
      <div class="lbl">Fuse code · write it on paper or a screen in your proof photo</div>
      <div class="code xl">${esc(f.code)}</div>
      <h2>${esc(f.title)}</h2>
      ${['active', 'review'].includes(f.status) ? `
        <div class="fusebar big"><i style="width:${(1 - heat(f)) * 100}%"></i><b class="spark"></b></div>
        <div class="countrow"><span class="count xl" data-deadline="${f.deadline}" data-status="${f.status}">${fmtLeft(left)}</span></div>` : ''}
      <dl class="meta">
        <div><dt>Deadline</dt><dd>${fmtDate(f.deadline)}</dd></div>
        <div><dt>Stake</dt><dd>${f.stake} Nerve</dd></div>
        <div><dt>Attempts left</dt><dd>${Math.max(0, attemptsLeft)} / ${MAX_ATTEMPTS}</dd></div>
        <div><dt>Witness</dt><dd>${f.witness_id ? esc(witnessName) : 'none'}</dd></div>
        ${f.forfeit_note ? `<div class="wide"><dt>Forfeit if it burns</dt><dd>${esc(f.forfeit_note)}</dd></div>` : ''}
      </dl>
      ${outcome}
      ${f.status === 'review' ? `<div class="result meh">WITH ${esc(witnessName).toUpperCase()}<small>Waiting for your witness to approve or reject. They have until 24h after the deadline.</small></div>` : ''}
      ${mine && live ? `<div class="actions">
        ${canProof ? `<button class="btn fire" id="proofbtn">Take proof photo</button>` : ''}
        ${!canProof && live && attemptsLeft <= 0 ? `<p class="warn">No attempts left.${f.witness_id ? '' : ' The fuse burns at the deadline.'}</p>` : ''}
        ${canWitness ? `<button class="btn ghost" id="witbtn">Send proof to ${esc(witnessName)}</button>` : ''}
        ${canUnchecked ? `<button class="btn ghost" id="uncbtn">Finish unchecked (stake back, no bonus)</button>` : ''}
      </div>` : ''}
      <p class="hint how">Proof = one live photo showing the task done <b>and</b> the code <b>${esc(f.code)}</b>. The server stamps the time. Max ${MAX_ATTEMPTS} attempts.</p>
    </article>
    ${proofs?.length ? `<h2 class="sec">Proof attempts</h2><div class="list">${proofs.map((p, i) => `
      <div class="card proof">
        <div class="ptop"><b>#${proofs.length - i}</b><span>${fmtDate(p.submitted_at)}</span>
          <span class="pill v-${p.ai_verdict}">${{ pass: 'AI pass', fail: 'AI fail', unavailable: 'AI unavailable', pending: 'checking' }[p.ai_verdict]}</span>
          ${p.witness_status !== 'none' ? `<span class="pill w-${p.witness_status}">witness ${p.witness_status}</span>` : ''}</div>
        ${p.ai_reason ? `<p>${esc(p.ai_reason)}</p>` : ''}
        ${p.witness_note ? `<p class="hint">Witness: ${esc(p.witness_note)}</p>` : ''}
        <button class="link" data-img="${esc(p.storage_path)}">View photo</button>
      </div>`).join('')}</div>` : ''}
  `, 'home');
  startTicker();

  $('#proofbtn') && ($('#proofbtn').onclick = () => openCamera({
    code: f.code,
    submit: async (blob, hint) => {
      const path = `${session.user.id}/${f.id}/${crypto.randomUUID()}.jpg`;
      const up = await sb.storage.from('proofs').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
      if (up.error) throw up.error;
      hint('AI is checking your proof…');
      const data = await invokeFn('check-proof', { fuse_id: f.id, path });
      if (data.verdict === 'pass') toast(`Survived! +${bonusFor(f.stake)} bonus`, 'ok');
      else if (data.verdict === 'unavailable') toast('AI check unavailable. See your options below.', 'warn');
      else toast(`Not accepted: ${data.reason}`, 'bad');
      viewFuse(f.id);
    },
  }));
  $('#witbtn') && ($('#witbtn').onclick = async () => {
    const { error } = await sb.rpc('send_to_witness', { p_proof: last.id });
    if (error) return toast(errMsg(error), 'bad');
    toast(`Sent to ${witnessName}`, 'ok'); viewFuse(id);
  });
  $('#uncbtn') && ($('#uncbtn').onclick = async () => {
    if (!confirm('Finish without a check? You get your stake back, no bonus, streak unchanged.')) return;
    const { error } = await sb.rpc('finish_unchecked', { p_fuse: id });
    if (error) return toast(errMsg(error), 'bad');
    toast('Finished unchecked. Stake returned.', 'ok'); viewFuse(id);
  });
  app.querySelectorAll('[data-img]').forEach((b) => (b.onclick = () => showPhoto(b.dataset.img)));
}

async function showPhoto(path) {
  const { data, error } = await sb.storage.from('proofs').createSignedUrl(path, 300);
  if (error) return toast(errMsg(error), 'bad');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<img alt="Proof photo" src="${esc(data.signedUrl)}"><button class="btn ghost">Close</button>`;
  ov.onclick = () => ov.remove();
  document.body.appendChild(ov);
}

// ------------------------------------------------------------------ camera
// Shared live-camera capture (Burn + Dare). opts: { code, oneShot, submit(blob, hint) }
async function invokeFn(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (error) {
    let m = error.message;
    try { m = (await error.context.json()).error || m; } catch (_) {}
    throw new Error(m);
  }
  return data;
}

function openCamera(f) {
  const ov = document.createElement('div');
  ov.className = 'overlay cam' + (f.oneShot ? ' oneshot' : '');
  ov.innerHTML = `
    <div class="camhead"><span>${f.oneShot ? '<b class="oneshot-tag">ONE SHOT</b> ' : ''}Show the task + <b class="code sm">${esc(f.code)}</b></span><button class="x" aria-label="Close">✕</button></div>
    <video playsinline autoplay muted></video>
    <canvas hidden></canvas>
    <img class="preview" hidden alt="Captured proof">
    <p class="hint camhint">Starting camera…</p>
    <div class="camctl">
      <button class="btn fire" id="snap" disabled>Capture</button>
      <button class="btn fire" id="use" hidden>${f.oneShot ? 'Send. This is final' : 'Use this photo'}</button>
      <button class="btn ghost" id="retake" hidden>Retake</button>
      <label class="btn ghost" id="fallback" hidden>Open camera app<input type="file" accept="image/*" capture="environment" hidden></label>
    </div>`;
  document.body.appendChild(ov);
  const video = $('video', ov), canvas = $('canvas', ov), img = $('.preview', ov), hint = $('.camhint', ov);
  let stream = null, blob = null;
  const stop = () => stream?.getTracks().forEach((t) => t.stop());
  const close = () => { stop(); ov.remove(); };
  $('.x', ov).onclick = close;

  const showCaptured = (b) => {
    blob = b;
    img.src = URL.createObjectURL(b); img.hidden = false; video.hidden = true;
    $('#snap', ov).hidden = true; $('#use', ov).hidden = false; $('#retake', ov).hidden = !stream;
    $('#fallback', ov).hidden = !!stream;
    hint.textContent = f.oneShot ? `Nothing is sent yet. Check the code ${f.code} is readable: once you send, there is no second try.` : `Check the code ${f.code} is readable, then send.`;
  };

  const useFallback = (why) => {
    hint.textContent = why + ' Use your camera app instead (live photo, no gallery).';
    $('#fallback', ov).hidden = false; $('#snap', ov).hidden = true; video.hidden = true;
  };
  $('#fallback input', ov).onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Reject old gallery files where the browser exposes lastModified.
    if (file.lastModified && Date.now() - file.lastModified > 10 * 60 * 1000) {
      hint.textContent = 'That photo is not fresh. Take a new one.'; return;
    }
    showCaptured(await downscale(file));
  };

  if (navigator.mediaDevices?.getUserMedia) {
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false })
      .then((s) => { stream = s; video.srcObject = s; $('#snap', ov).disabled = false; hint.textContent = 'Frame the task and the code, then capture.'; })
      .catch(() => useFallback('Camera blocked or unavailable.'));
  } else useFallback('Live camera not supported here.');

  $('#snap', ov).onclick = () => {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w) return;
    const scale = Math.min(1, 1600 / Math.max(w, h));
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((b) => showCaptured(b), 'image/jpeg', 0.85);
  };
  $('#retake', ov).onclick = () => {
    img.hidden = true; video.hidden = false; blob = null;
    $('#snap', ov).hidden = false; $('#use', ov).hidden = true; $('#retake', ov).hidden = true;
  };
  $('#use', ov).onclick = async () => {
    if (!blob) return;
    $('#use', ov).disabled = true; $('#retake', ov).disabled = true;
    hint.innerHTML = '<span class="spin"></span> Uploading proof…';
    try {
      await f.submit(blob, (t) => { hint.innerHTML = `<span class="spin"></span> ${esc(t)}`; });
      close();
    } catch (err) {
      hint.textContent = errMsg(err);
      $('#use', ov).disabled = false; $('#retake', ov).disabled = false;
    }
  };
}

function downscale(file) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(im.width, im.height));
      const c = document.createElement('canvas');
      c.width = Math.round(im.width * scale); c.height = Math.round(im.height * scale);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      c.toBlob((b) => resolve(b), 'image/jpeg', 0.85);
    };
    im.onerror = reject;
    im.src = URL.createObjectURL(file);
  });
}

// ------------------------------------------------------------------ witness
async function viewInbox() {
  await loadMe();
  currentDare = null;
  const { data: items, error } = await sb.from('proofs')
    .select('*, fuses!inner(id,title,code,deadline,stake,user_id,witness_id,status)')
    .eq('witness_status', 'pending').eq('fuses.witness_id', session.user.id)
    .order('created_at', { ascending: true });
  if (error) throw error;
  const owners = [...new Set(items.map((p) => p.fuses.user_id))];
  const names = {};
  if (owners.length) {
    const { data } = await sb.from('profiles').select('id,display_name').in('id', owners);
    data?.forEach((r) => (names[r.id] = r.display_name));
  }
  const urls = {};
  await Promise.all(items.map(async (p) => {
    const { data } = await sb.storage.from('proofs').createSignedUrl(p.storage_path, 600);
    urls[p.id] = data?.signedUrl;
  }));
  const uid = session.user.id;
  const [dare, ti, todoRes, revTeams] = await Promise.all([
    dareInbox(), teamInbox(),
    sb.from('task_assignments').select('id,status,task_id,team_id,team_tasks(title,deadline,stake),teams(name)')
      .eq('user_id', uid).in('status', ['offered', 'active']).limit(50),
    sb.from('team_members').select('team_id,teams(name)').eq('user_id', uid).in('role', ['admin', 'manager']),
  ]);
  const todo = (todoRes.data || []).sort((a, b) => new Date(a.team_tasks?.deadline) - new Date(b.team_tasks?.deadline));
  const queues = (await Promise.all((revTeams.data || []).map(async (m) => {
    const { data } = await sb.rpc('team_review_queue', { p_team: m.team_id });
    return (data || []).map((q) => ({ ...q, team_id: m.team_id, team: m.teams?.name }));
  }))).flat().sort((a, b) => b.age_seconds - a.age_seconds);
  const dareN = (dare.incoming || 0) + (dare.to_review || 0);
  const nothing = !items.length && !dareN && !todo.length && !queues.length;
  app.innerHTML = shell(`
    <h2 class="sec">Inbox</h2>
    ${nothing ? '<div class="empty card" id="inboxempty">All clear. Nothing is waiting on you.</div>' : ''}
    ${queues.length ? `<h3 class="sec sm">Team proofs to review</h3><div class="list">${queues.map((q) => `
      <a class="card inrow" href="#/team/${q.team_id}/review" data-q="${q.proof_id}">
        <div class="ptop"><b>${esc(q.member)}</b><span class="pill hot">waiting ${fmtAge(q.age_seconds)}</span></div>
        <h3>${esc(q.task_title)}</h3><p class="hint">${esc(q.team)} · attempt ${q.attempt_no}/${q.max_attempts}</p></a>`).join('')}</div>` : ''}
    ${todo.length ? `<h3 class="sec sm">Your team tasks</h3><div class="list">${todo.map((a) => `
      <a class="card inrow" href="#/task/${a.task_id}" data-a="${a.id}">
        <div class="ptop"><b>${esc(a.teams?.name || 'Team')}</b><span class="pill ${a.status === 'offered' ? 'hot' : 'review'}">${a.status === 'offered' ? 'accept or decline' : 'send proof'}</span></div>
        <h3>${esc(a.team_tasks?.title)}</h3>
        <div class="fuse-bot"><span class="stake">${a.team_tasks?.stake || 0} <small>NERVE</small></span><span class="count sm" data-deadline="${a.team_tasks?.deadline}" data-endtext="DEADLINE PASSED">${fmtLeft(new Date(a.team_tasks?.deadline) - Date.now())}</span></div></a>`).join('')}</div>` : ''}
    ${dareN ? `<h3 class="sec sm">Dares</h3><div class="list">
      ${dare.incoming ? `<a class="card inrow" href="#/dare/in"><div class="ptop"><b>${dare.incoming} dare${dare.incoming > 1 ? 's' : ''} to answer</b><span class="pill hot">answer</span></div></a>` : ''}
      ${dare.to_review ? `<a class="card inrow" href="#/dare/review"><div class="ptop"><b>${dare.to_review} dare proof${dare.to_review > 1 ? 's' : ''} to judge</b><span class="pill hot">judge</span></div></a>` : ''}</div>` : ''}
    ${items.length ? `<h3 class="sec sm">Witness requests</h3>
    <p class="hint">Friends who named you as witness send proof here when the AI can't confirm it. Approve only if the photo shows the task done and the exact code.</p>
    <div class="list">${items.map((p) => `
      <div class="card wit" data-p="${p.id}">
        <div class="ptop"><b>${esc(names[p.fuses.user_id] || 'A player')}</b><span class="code sm">${esc(p.fuses.code)}</span></div>
        <h3>${esc(p.fuses.title)}</h3>
        <p class="hint">Stake ${p.fuses.stake} · deadline ${fmtDate(p.fuses.deadline)} · photo taken ${fmtDate(p.submitted_at)}</p>
        ${p.ai_reason ? `<p class="hint">AI said: ${esc(p.ai_reason)}</p>` : ''}
        ${urls[p.id] ? `<img class="witimg" src="${esc(urls[p.id])}" alt="Proof photo">` : '<p class="warn">Photo unavailable</p>'}
        <input class="note" maxlength="200" placeholder="Note (optional)">
        <div class="actions row"><button class="btn fire" data-ok="1">Approve</button><button class="btn ghost" data-ok="0">Reject</button></div>
      </div>`).join('')}</div>` : ''}
  `, 'inbox');
  startTicker();
  app.querySelectorAll('.wit').forEach((card) => card.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    const { error } = await sb.rpc('witness_review', { p_proof: card.dataset.p, p_approve: b.dataset.ok === '1', p_note: $('.note', card).value || null });
    if (error) { b.disabled = false; return toast(errMsg(error), 'bad'); }
    toast(b.dataset.ok === '1' ? 'Approved. They survive.' : 'Rejected.', 'ok');
    viewInbox();
  })));
  badge();
}

// ------------------------------------------------------------------ history + profile
async function viewHistory() {
  await sweep();
  await loadMe();
  const fuses = (await myFuses(['survived', 'unchecked', 'burned'])).sort((a, b) => new Date(b.resolved_at) - new Date(a.resolved_at));
  const won = fuses.filter((f) => f.status !== 'burned').length;
  app.innerHTML = shell(`
    <h2 class="sec">History</h2>
    <div class="hero sm"><div><div class="big">${won}</div><div class="lbl">Survived</div></div><div><div class="big">${fuses.length - won}</div><div class="lbl">Burned</div></div></div>
    ${fuses.length ? `<div class="list">${fuses.map((f) => `
      <a class="card hist ${f.status}" href="#/fuse/${f.id}">
        <div class="ptop"><span class="code sm">${esc(f.code)}</span><span class="pill ${f.status}">${f.status}</span></div>
        <h3>${esc(f.title)}</h3>
        <p class="hint">${fmtDate(f.resolved_at)} · ${f.status === 'burned' ? `−${f.stake}` : f.status === 'survived' ? `+${f.reward - f.stake} bonus` : 'stake back'}</p>
      </a>`).join('')}</div>` : '<div class="empty card">No finished fuses yet.</div>'}
  `, 'home');
}

async function viewProfile(uid) {
  await loadMe();
  const target = uid || session.user.id;
  const { data: p, error } = await sb.rpc('get_public_profile', { p_user: target });
  if (error || !p) { app.innerHTML = shell('<div class="empty card">Profile not found.</div>', 'profile'); return; }
  const own = target === session.user.id;
  app.innerHTML = shell(`
    <section class="card prof">
      <div class="avatar">${esc((p.display_name || '?')[0].toUpperCase())}</div>
      <h2>${esc(p.display_name)}</h2>
      <p class="hint">${own ? esc(session.user.email) : 'KAMIKAZE player'}</p>
      <div class="hero sm"><div><div class="big">${p.nerve}</div><div class="lbl">Nerve</div></div><div><div class="big">${p.streak}</div><div class="lbl">Streak</div></div><div><div class="big">${p.best_streak}</div><div class="lbl">Best</div></div></div>
      <p class="hint">Fuses: ${p.survived} survived · ${p.burned} burned</p>
      <p class="hint">Dares: <b>${p.dares_survived ?? 0}</b> survived · <b class="kiat">${p.kia ?? 0}</b> KIA</p>
      ${!own ? `<a class="btn fire" id="darethem" href="#/dare/send/${p.id}">Dare ${esc(p.display_name)}</a>` : ''}
      ${own ? `<div class="linkrow center"><a class="link" href="#/history" id="profhist">Fuse history</a><a class="link" href="#/ranks" id="profranks">KIA leaderboard</a><a class="link" href="#/teams">My teams</a></div>` : ''}
      ${own ? `<div class="actions row"><button class="btn ghost" id="share">Copy profile link</button><button class="btn ghost" id="rename">Rename</button><button class="btn ghost" id="out">Sign out</button></div>` : ''}
    </section>
    <h2 class="sec">Wall of forfeits</h2>
    ${p.forfeits.length ? `<div class="list">${p.forfeits.map((x) => `
      <div class="card forfeit ashed"><div class="ptop"><b>BURNED</b><span>${fmtDate(x.burned_at)}</span></div>
        <h3>“${esc(x.forfeit_note)}”</h3><p class="hint">Failed: ${esc(x.title)} · lost ${x.stake} Nerve</p></div>`).join('')}</div>`
      : '<div class="empty card">Clean record. No forfeits revealed.</div>'}
    <h2 class="sec">Wall of KIA</h2>
    ${(p.kia_wall || []).length ? `<div class="list" id="kiawall">${p.kia_wall.map((x) => `
      <div class="card kiacard ashed"><div class="ptop"><b class="kiat">KIA</b><span>${fmtDate(x.at)}</span></div>
        <h3>${esc(x.task)}</h3><p class="hint">Dared by ${esc(x.challenger)}</p></div>`).join('')}</div>`
      : '<div class="empty card">No dares lost. Yet.</div>'}
  `, own ? 'profile' : 'dare');
  if (own) {
    $('#out').onclick = () => sb.auth.signOut();
    $('#share').onclick = async () => {
      const link = `${location.origin}${location.pathname}#/u/${target}`;
      try { await navigator.clipboard.writeText(link); toast('Profile link copied', 'ok'); } catch { prompt('Profile link', link); }
    };
    $('#rename').onclick = async () => {
      const n = prompt('Display name', p.display_name);
      if (!n) return;
      const { error } = await sb.rpc('update_display_name', { p_name: n });
      if (error) return toast(errMsg(error), 'bad');
      viewProfile();
    };
  }
}

// ------------------------------------------------------------------ dare (Stage 2)
const AUTO_APPROVE_MS = 24 * 3600 * 1000;
let currentDare = null; // { id, status, ai_verdict } of the open detail screen (for realtime refresh)
let rtChannel = null;
let rtTimer = null;
let rtTeamTimer = null;

async function dareInbox() {
  let data = null;
  try { ({ data } = await sb.rpc('dare_inbox')); } catch (_) { /* offline */ }
  return data || { incoming: 0, to_review: 0, my_shot: 0, unseen: 0, badge: 0 };
}
async function sweepDares() { try { await sb.rpc('sweep_my_dares'); } catch (_) { /* cron covers it */ } }
async function namesFor(ids) {
  const names = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length) {
    const { data } = await sb.from('profiles').select('id,display_name,nerve').in('id', uniq);
    data?.forEach((r) => (names[r.id] = r));
  }
  return names;
}

function startRealtime() {
  if (rtChannel) { sb.removeChannel(rtChannel); rtChannel = null; }
  if (!session) return;
  try {
    rtChannel = sb.channel(`dares-${session.user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'dares' }, (payload) => {
        clearTimeout(rtTimer);
        rtTimer = setTimeout(() => {
          badge();
          const h = location.hash || '#/';
          const row = payload.new || {};
          if (currentDare && h.startsWith(`#/dare/${currentDare.id}`)) {
            if (row.id === currentDare.id && (row.status !== currentDare.status || row.ai_verdict !== currentDare.ai_verdict)) route();
          } else if (/^#\/dare(\/(in|out|review))?$/.test(h)) route();
        }, 400);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'task_assignments' }, () => {
        clearTimeout(rtTeamTimer);
        rtTeamTimer = setTimeout(() => {
          badge();
          const h = location.hash || '#/';
          const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.querySelector('.overlay');
          if (!typing && /^#\/(teams|team\/|task\/|inbox)/.test(h) && !/\/new$/.test(h)) route();
        }, 600);
      })
      .subscribe();
  } catch (_) { /* polling every 30 s covers it */ }
}

function dareLabel(d, iAmCh) {
  return ({
    pending: iAmCh ? ['waiting for answer', 'review'] : ['answer it', 'hot'],
    accepted: iAmCh ? ["they're on it", 'review'] : ['your one shot', 'hot'],
    review: iAmCh ? ['judge the proof', 'hot'] : ['being judged', 'review'],
    survived: ['survived', 'survived'],
    kia: ['KIA', 'burned'],
    declined: ['declined', 'unchecked'],
    expired: ['expired', 'unchecked'],
  })[d.status] || [d.status, ''];
}
function dareClock(d) {
  if (['pending', 'accepted'].includes(d.status)) return { at: d.deadline, end: d.status === 'pending' ? 'EXPIRING…' : 'TIME UP…', lbl: d.status === 'pending' ? 'to answer' : 'to send proof' };
  if (d.status === 'review' && d.submitted_at) return { at: new Date(new Date(d.submitted_at).getTime() + AUTO_APPROVE_MS).toISOString(), end: 'AUTO-APPROVING…', lbl: 'until auto-approve' };
  return null;
}

function dareCard(d, names) {
  const uid = session.user.id;
  const iAmCh = d.challenger_id === uid;
  const other = names[iAmCh ? d.target_id : d.challenger_id]?.display_name || 'A player';
  const [lbl, cls] = dareLabel(d, iAmCh);
  const unseen = iAmCh ? !d.seen_challenger : !d.seen_target;
  const clk = dareClock(d);
  return `
  <a class="card darecard ${['kia'].includes(d.status) ? 'ashed' : ''}" href="#/dare/${d.id}" data-dare="${d.id}">
    <div class="ptop"><span class="who">${iAmCh ? `You → <b>${esc(other)}</b>` : `<b>${esc(other)}</b> → you`}</span>
      <span class="pill ${cls}">${esc(lbl)}</span>${unseen ? '<i class="dot" title="New"></i>' : ''}</div>
    <h3>${esc(d.task)}</h3>
    <div class="fuse-bot"><span class="stake">${d.challenger_stake + d.target_stake} <small>NERVE POT</small></span>
      ${clk ? `<span class="count sm" data-deadline="${clk.at}" data-endtext="${clk.end}">${fmtLeft(new Date(clk.at) - Date.now())}</span>` : `<span class="hint">${d.resolved_at ? fmtDate(d.resolved_at) : ''}</span>`}</div>
  </a>`;
}

function dareSeg(active, inbox) {
  const segs = [['send', 'Send dare', 0], ['in', 'Incoming', (inbox.incoming || 0) + (inbox.my_shot || 0)], ['out', 'Outgoing', 0], ['review', 'To review', inbox.to_review || 0]];
  return `<div class="seg four">${segs.map(([k, l, n]) => `<a href="#/dare/${k}" class="${active === k ? 'on' : ''}" data-seg="${k}">${l}${n ? `<i class="badge on">${n}</i>` : ''}</a>`).join('')}</div>`;
}

async function viewDareList(which) {
  await sweepDares();
  await loadMe();
  const uid = session.user.id;
  const inbox = await dareInbox();
  if (!which) which = inbox.to_review ? 'review' : 'in';
  currentDare = null;
  let q = sb.from('dares').select('*');
  if (which === 'in') q = q.eq('target_id', uid);
  else if (which === 'out') q = q.eq('challenger_id', uid);
  else q = q.eq('challenger_id', uid).eq('status', 'review');
  const { data: rows, error } = await q.order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  const order = { pending: 0, accepted: 1, review: 2 };
  rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  const names = await namesFor(rows.flatMap((d) => [d.challenger_id, d.target_id]));
  const open = rows.filter((d) => ['pending', 'accepted', 'review'].includes(d.status));
  const done = rows.filter((d) => !['pending', 'accepted', 'review'].includes(d.status));
  const empty = { in: 'No dares sent your way yet.', out: 'You have not dared anyone yet.', review: 'No proof waiting for your verdict.' }[which];
  app.innerHTML = shell(`
    <div class="linkrow"><h2 class="sec">Dare</h2><a href="#/ranks" class="link" id="ranksbtn">Leaderboard →</a></div>
    ${dareSeg(which, inbox)}
    ${which === 'out' ? '<a href="#/dare/send" class="btn fire xl" id="newdare">Dare someone</a>' : ''}
    ${open.length ? `<div class="list">${open.map((d) => dareCard(d, names)).join('')}</div>` : (done.length ? '' : `<div class="empty card">${empty}</div>`)}
    ${done.length ? `<h2 class="sec">Finished</h2><div class="list">${done.map((d) => dareCard(d, names)).join('')}</div>` : ''}
  `, 'dare');
  startTicker();
  badge();
}

function wireDeadline(form, presets) {
  const dl = form.deadline;
  const toLocal = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 16); };
  dl.min = toLocal(new Date(Date.now() + MIN_MS));
  dl.max = toLocal(new Date(Date.now() + MAX_MS));
  dl.value = toLocal(new Date(Date.now() + 24 * 60 * 60000));
  form.querySelectorAll('.chips button[data-v]').forEach((b) => (b.onclick = () => {
    let d;
    if (b.dataset.v === 'tonight') { d = new Date(); d.setHours(23, 59, 0, 0); if (d - Date.now() < MIN_MS) d = new Date(d.getTime() + 86400000); }
    else d = new Date(Date.now() + (+b.dataset.v) * 60000 + 30000);
    dl.value = toLocal(d);
    form.querySelectorAll('.chips button[data-v]').forEach((x) => x.classList.toggle('on', x === b));
  }));
}

async function viewDareSend(preTarget) {
  await loadMe();
  currentDare = null;
  const inbox = await dareInbox();
  const presets = [['15m', 15], ['1h', 60], ['3h', 180], ['Tonight 23:59', 'tonight'], ['24h', 1440], ['3d', 4320], ['7d', 10080]];
  app.innerHTML = shell(`
    <h2 class="sec">Dare</h2>
    ${dareSeg('send', inbox)}
    <form id="df" class="card form" autocomplete="off">
      <label>Who are you daring? <span class="hint">(display name or exact email)</span>
        <input name="q" id="dq" placeholder="Search players" maxlength="80"></label>
      <div id="dres" class="results"></div>
      <div id="dpick" class="pick" hidden></div>
      <label>The dare<input name="task" required maxlength="120" placeholder="e.g. Do 50 pushups in one go"></label>
      <label>Deadline <span class="hint">(they must accept and send proof before it)</span></label>
      <div class="chips">${presets.map(([l, v]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}</div>
      <input name="deadline" type="datetime-local" required>
      <label>Your stake <span class="hint">(5 – ${me.nerve} Nerve, held now)</span>
        <div class="stakerow"><input name="stake" type="range" min="5" max="${Math.max(5, me.nerve)}" value="${Math.min(10, Math.max(5, me.nerve))}" ${me.nerve < 5 ? 'disabled' : ''}><output id="dso"></output></div></label>
      <label>Their stake <span class="hint" id="tshint">(pick a player first)</span>
        <div class="stakerow"><input name="tstake" type="range" min="5" max="5" value="5" disabled><output id="dto"></output></div></label>
      <p class="hint" id="pothint"></p>
      <button class="btn fire" type="submit" id="dsend" disabled>Send dare</button>
      ${me.nerve < 5 ? '<p class="warn">You need at least 5 Nerve to stake.</p>' : ''}
      <p class="hint">One attempt only. They prove it with one live photo showing the dare code; you judge it. You have 24 h to judge, then it counts as approved.</p>
    </form>`, 'dare');
  badge();
  const form = $('#df');
  wireDeadline(form, presets);
  let target = null;
  const stake = form.stake, tstake = form.tstake;
  const upd = () => {
    $('#dso').textContent = stake.value;
    $('#dto').textContent = target ? tstake.value : '–';
    $('#pothint').textContent = target ? `Pot ${+stake.value + +tstake.value} Nerve. They survive: they take it all. They fail: it all comes back to you.` : '';
    $('#dsend').disabled = !target || me.nerve < 5 || (target && target.nerve < 5);
  };
  stake.oninput = upd; tstake.oninput = upd;
  const pick = (p) => {
    target = p;
    $('#dres').innerHTML = '';
    const pk = $('#dpick');
    pk.hidden = false;
    pk.innerHTML = `<span>Daring <b>${esc(p.display_name)}</b> · ${p.nerve} Nerve</span><button type="button" class="link" id="unpick">change</button>`;
    $('#unpick').onclick = () => { target = null; pk.hidden = true; tstake.disabled = true; $('#tshint').textContent = '(pick a player first)'; $('#dq').focus(); upd(); };
    tstake.max = Math.max(5, p.nerve); tstake.value = Math.min(+tstake.max, Math.max(5, +stake.value));
    tstake.disabled = p.nerve < 5;
    $('#tshint').textContent = p.nerve < 5 ? '(they have under 5 Nerve, so they cannot stake)' : `(5 – ${p.nerve} Nerve, held when they accept)`;
    upd();
  };
  let qt = null;
  $('#dq').oninput = (e) => {
    clearTimeout(qt);
    const v = e.target.value.trim();
    if (v.length < 2) { $('#dres').innerHTML = ''; return; }
    qt = setTimeout(async () => {
      const { data, error } = await sb.rpc('find_players', { p_query: v });
      if (error) return toast(errMsg(error), 'bad');
      if (e.target.value.trim() !== v) return;
      $('#dres').innerHTML = data.length ? data.map((p, i) => `<button type="button" class="res" data-i="${i}"><b>${esc(p.display_name)}</b><span>${p.nerve} Nerve</span></button>`).join('')
        : `<p class="hint">No player found${v.includes('@') ? ' with that exact email' : ''}.</p>`;
      $('#dres').querySelectorAll('.res').forEach((b) => (b.onclick = () => pick(data[+b.dataset.i])));
    }, 250);
  };
  upd();
  if (preTarget && preTarget !== session.user.id) {
    const { data } = await sb.from('profiles').select('id,display_name,nerve').eq('id', preTarget).maybeSingle();
    if (data) pick(data);
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!target) return toast('Pick a player to dare', 'bad');
    const deadline = new Date(form.deadline.value);
    const diff = deadline - Date.now();
    if (isNaN(diff) || diff < MIN_MS - 30000) return toast('Deadline must be at least 15 minutes away', 'bad');
    if (diff > MAX_MS) return toast('Deadline can be at most 7 days away', 'bad');
    const btn = $('#dsend'); btn.disabled = true;
    const { data, error } = await sb.rpc('send_dare', {
      p_target: target.id, p_task: form.task.value, p_deadline: deadline.toISOString(),
      p_stake: +stake.value, p_target_stake: +tstake.value,
    });
    if (error) { btn.disabled = false; return toast(errMsg(error), 'bad'); }
    toast(`Dare sent to ${target.display_name}`, 'ok');
    location.hash = `#/dare/${data.id}`;
  };
}

async function viewDare(id) {
  await sweepDares();
  await loadMe();
  const uid = session.user.id;
  const { data: d, error } = await sb.from('dares').select('*').eq('id', id).maybeSingle();
  if (error || !d) { currentDare = null; app.innerHTML = shell('<div class="empty card" id="darenf">Dare not found.</div>', 'dare'); return; }
  currentDare = { id: d.id, status: d.status, ai_verdict: d.ai_verdict };
  if ((d.challenger_id === uid && !d.seen_challenger) || (d.target_id === uid && !d.seen_target)) await sb.rpc('mark_dare_seen', { p_dare: id });
  const names = await namesFor([d.challenger_id, d.target_id]);
  const iAmCh = d.challenger_id === uid;
  const chName = esc(iAmCh ? 'You' : names[d.challenger_id]?.display_name || 'Challenger');
  const tgName = esc(!iAmCh ? 'you' : names[d.target_id]?.display_name || 'Target');
  const pot = d.challenger_stake + d.target_stake;
  const clk = dareClock(d);
  const left = new Date(d.deadline) - Date.now();

  // An upload that never got recorded (app closed mid-send): let the target finish it.
  let pendingUpload = null;
  if (!iAmCh && d.status === 'accepted') {
    const { data: objs } = await sb.storage.from('dare-proofs').list(`${uid}/${d.id}`, { limit: 5, sortBy: { column: 'created_at', order: 'asc' } });
    if (objs?.length) pendingUpload = `${uid}/${d.id}/${objs[0].name}`;
  }
  let photoUrl = null;
  if (d.proof_path) {
    const { data: su } = await sb.storage.from('dare-proofs').createSignedUrl(d.proof_path, 600);
    photoUrl = su?.signedUrl || null;
  }
  const aiTxt = { pass: 'AI: looks good', fail: 'AI: doubts it', unavailable: 'AI unavailable', pending: 'AI checking…', none: 'not AI-checked' }[d.ai_verdict];
  const aiBox = d.proof_path ? `<div class="ai ${d.ai_verdict}"><span class="pill v-${d.ai_verdict}">${aiTxt}</span>
      ${d.ai_reason ? `<p>${esc(d.ai_reason)}</p>` : ''}<p class="hint">Advisory only. The challenger decides.</p></div>` : '';

  const outcome = {
    survived: `<div class="result win">SURVIVED<small>${iAmCh ? `${tgName} took` : 'You took'} the ${pot} Nerve pot · streak +1 · ${d.resolved_by === 'auto_approved' ? 'auto-approved after 24 h' : 'approved by the challenger'}${d.review_note ? ` · “${esc(d.review_note)}”` : ''}</small></div>`,
    kia: `<div class="result dead">KIA<small>${d.resolved_by === 'no_proof' ? 'No proof before the deadline' : `Rejected: “${esc(d.review_note || '')}”`} · ${iAmCh ? `you got the ${pot} Nerve pot` : `${chName} took the ${pot} Nerve pot`}</small></div>`,
    declined: `<div class="result meh">DECLINED<small>${d.challenger_stake} Nerve went back to ${iAmCh ? 'you' : chName}</small></div>`,
    expired: `<div class="result meh">EXPIRED<small>Nobody answered in time · ${d.challenger_stake} Nerve went back to ${iAmCh ? 'you' : chName}</small></div>`,
  }[d.status] || '';

  let actions = '';
  if (!iAmCh && d.status === 'pending') {
    actions = `<p class="hint">Accepting holds <b>${d.target_stake}</b> of your ${me.nerve} Nerve. You get one attempt before the deadline.</p>
      <div class="actions row"><button class="btn fire" id="accbtn" ${d.target_stake > me.nerve ? 'disabled' : ''}>Accept (${d.target_stake})</button><button class="btn ghost" id="decbtn">Decline</button></div>
      ${d.target_stake > me.nerve ? '<p class="warn">Not enough Nerve to accept.</p>' : ''}`;
  } else if (!iAmCh && d.status === 'accepted' && pendingUpload) {
    actions = `<p class="warn">Your photo was uploaded but not handed in yet.</p><button class="btn fire" id="finishbtn">Finish sending my proof</button>`;
  } else if (!iAmCh && d.status === 'accepted' && left > 0) {
    actions = `<div class="oneshot-box"><div class="oneshot-big">ONE SHOT</div>
        <p>You get exactly <b>one</b> photo. It must show the dare done <b>and</b> the code <b>${esc(d.code)}</b>. No retries after you send.</p></div>
      <button class="btn fire xl" id="shotbtn">Take my one shot</button>`;
  } else if (iAmCh && d.status === 'review') {
    actions = `<h3 class="sec">Your verdict</h3>
      <textarea id="rnote" maxlength="200" rows="2" placeholder="Reason (required to reject)"></textarea>
      <div class="actions row"><button class="btn fire" id="appbtn">Approve</button><button class="btn ghost danger" id="rejbtn" disabled>Reject · KIA</button></div>
      <p class="hint">Approve: they take the ${pot} Nerve pot. Reject: they are KIA and the pot is yours. No answer in 24 h counts as approved.</p>`;
  }

  app.innerHTML = shell(`
    <article class="detail card dare ${d.status === 'kia' ? 'ashed' : ''}">
      <div class="lbl">Dare code · must be visible in the proof photo</div>
      <div class="code xl">${esc(d.code)}</div>
      <h2>${esc(d.task)}</h2>
      <p class="hint">${chName} dared ${tgName}</p>
      ${clk ? `<div class="countrow"><span class="count xl" data-deadline="${clk.at}" data-endtext="${clk.end}">${fmtLeft(new Date(clk.at) - Date.now())}</span><div class="lbl">${clk.lbl}</div></div>` : ''}
      <dl class="meta">
        <div><dt>Deadline</dt><dd>${fmtDate(d.deadline)}</dd></div>
        <div><dt>Pot</dt><dd>${pot} Nerve</dd></div>
        <div><dt>${iAmCh ? 'Your' : 'Their'} stake</dt><dd>${d.challenger_stake}</dd></div>
        <div><dt>${iAmCh ? 'Their' : 'Your'} stake</dt><dd>${d.target_stake}${d.status === 'pending' ? ' (on accept)' : ''}</dd></div>
        ${d.proof_taken_at ? `<div class="wide"><dt>Photo taken (server time)</dt><dd>${fmtDate(d.proof_taken_at)}</dd></div>` : ''}
      </dl>
      ${outcome}
      ${d.status === 'review' && !iAmCh ? `<div class="result meh">PROOF SENT<small>Waiting for ${chName}'s verdict. No answer in 24 h counts as approved.</small></div>` : ''}
      ${d.status === 'accepted' && iAmCh ? `<div class="result meh">ACCEPTED<small>${tgName} has until the deadline to send one photo.</small></div>` : ''}
      ${d.status === 'pending' && iAmCh ? `<div class="result meh">SENT<small>Waiting for ${tgName} to accept. Unanswered at the deadline: your ${d.challenger_stake} comes back.</small></div>` : ''}
      ${photoUrl ? `<img class="witimg" id="dimg" src="${esc(photoUrl)}" alt="Proof photo">` : ''}
      ${aiBox}
      ${actions}
    </article>`, 'dare');
  startTicker();
  badge();

  $('#accbtn') && ($('#accbtn').onclick = async () => {
    $('#accbtn').disabled = true;
    const { error: e } = await sb.rpc('respond_dare', { p_dare: id, p_accept: true });
    if (e) { $('#accbtn').disabled = false; return toast(errMsg(e), 'bad'); }
    toast('Accepted. One shot. Make it count.', 'ok'); viewDare(id);
  });
  $('#decbtn') && ($('#decbtn').onclick = async () => {
    if (!confirm('Decline this dare? Their stake goes back to them.')) return;
    const { error: e } = await sb.rpc('respond_dare', { p_dare: id, p_accept: false });
    if (e) return toast(errMsg(e), 'bad');
    toast('Declined.', 'ok'); viewDare(id);
  });
  const handIn = async (path, hint) => {
    hint && hint('Handing in your proof…');
    const res = await invokeFn('dare-proof', { dare_id: id, path });
    toast(`Proof sent. ${res.ai_verdict === 'pass' ? 'AI: looks good.' : res.ai_verdict === 'fail' ? 'AI has doubts (advisory).' : ''} The challenger decides.`, 'ok');
    viewDare(id);
  };
  $('#finishbtn') && ($('#finishbtn').onclick = async () => {
    $('#finishbtn').disabled = true;
    try { await handIn(pendingUpload); } catch (err) { $('#finishbtn').disabled = false; toast(errMsg(err), 'bad'); }
  });
  $('#shotbtn') && ($('#shotbtn').onclick = () => confirmOneShot(d, () => {
    let uploaded = null;
    openCamera({
      code: d.code, oneShot: true,
      submit: async (blob, hint) => {
        if (!uploaded) {
          const path = `${uid}/${d.id}/${crypto.randomUUID()}.jpg`;
          const up = await sb.storage.from('dare-proofs').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
          if (up.error) throw new Error(/row-level|policy|security/i.test(up.error.message) ? 'Upload refused: the dare is closed or a photo was already sent.' : up.error.message);
          uploaded = path;
        }
        await handIn(uploaded, hint);
      },
    });
  }));
  const rnote = $('#rnote');
  rnote && (rnote.oninput = () => { $('#rejbtn').disabled = rnote.value.trim().length < 3; });
  const review = async (approve) => {
    const note = rnote.value.trim();
    if (!approve && note.length < 3) return toast('A rejection needs a reason', 'bad');
    if (!approve && !confirm('Reject this proof? They will be KIA.')) return;
    $('#appbtn').disabled = true; $('#rejbtn').disabled = true;
    const { error: e } = await sb.rpc('review_dare', { p_dare: id, p_approve: approve, p_reason: note || null });
    if (e) { $('#appbtn').disabled = false; $('#rejbtn').disabled = note.length < 3; return toast(errMsg(e), 'bad'); }
    toast(approve ? 'Approved. They survive.' : 'Rejected. KIA.', 'ok'); viewDare(id);
  };
  $('#appbtn') && ($('#appbtn').onclick = () => review(true));
  $('#rejbtn') && ($('#rejbtn').onclick = () => review(false));
  $('#dimg') && ($('#dimg').onclick = () => { const ov = document.createElement('div'); ov.className = 'overlay'; ov.innerHTML = `<img alt="Proof photo" src="${esc(photoUrl)}"><button class="btn ghost">Close</button>`; ov.onclick = () => ov.remove(); document.body.appendChild(ov); });
}

function confirmOneShot(d, go) {
  const ov = document.createElement('div');
  ov.className = 'overlay oneshot-warn';
  ov.innerHTML = `
    <div class="oneshot-big xl">ONE SHOT</div>
    <p>This dare allows exactly <b>one</b> proof photo.</p>
    <ul><li>Have the dare done, in frame.</li><li>Write <b class="code sm">${esc(d.code)}</b> on paper or a screen and get it in the shot.</li><li>Once you send it, there is no retry. A rejected or missing proof is KIA.</li></ul>
    <div class="actions row"><button class="btn fire" id="osgo">I'm ready</button><button class="btn ghost" id="osno">Not yet</button></div>`;
  document.body.appendChild(ov);
  $('#osno', ov).onclick = () => ov.remove();
  $('#osgo', ov).onclick = () => { ov.remove(); go(); };
}

async function viewRanks() {
  await loadMe();
  currentDare = null;
  const { data: rows, error } = await sb.rpc('get_leaderboard', { p_limit: 100 });
  if (error) throw error;
  const uid = session.user.id;
  const mine = rows.find((r) => r.id === uid);
  app.innerHTML = shell(`
    <h2 class="sec">KIA leaderboard</h2>
    <p class="hint">Ranked by dares survived. Tap a player for their Wall of KIA.</p>
    ${mine ? `<div class="hero sm"><div><div class="big">#${mine.rank}</div><div class="lbl">Your rank</div></div><div><div class="big">${mine.dares_survived}</div><div class="lbl">Survived</div></div><div><div class="big kiat">${mine.kia}</div><div class="lbl">KIA</div></div></div>` : ''}
    <div class="card board">
      <div class="brow head"><span>#</span><span>Player</span><span>Survived</span><span>KIA</span><span>Nerve</span></div>
      ${rows.map((r) => `<a class="brow ${r.id === uid ? 'me' : ''}" href="#/u/${r.id}" data-uid="${r.id}">
        <span class="rk">${r.rank}</span><span class="nm">${esc(r.display_name)}${r.id === uid ? ' <small>(you)</small>' : ''}</span>
        <span class="sv">${r.dares_survived}</span><span class="kia ${r.kia ? 'kiat' : ''}">${r.kia}</span><span>${r.nerve}</span></a>`).join('')}
    </div>
    ${!mine ? '<p class="hint">You are outside the top 100.</p>' : ''}
  `, 'dare');
  badge();
}

// ------------------------------------------------------------------ teams (Stage 3)
const TEAM_MAX_MS = 30 * 24 * 3600 * 1000;
const ROLE_LBL = { admin: 'Admin', manager: 'Task manager', member: 'Member' };
const PROOF_COLS = 'id,assignment_id,task_id,team_id,user_id,attempt_no,storage_path,note,taken_at,submitted_at,review_status,review_reason,reviewed_by,reviewed_at';
const OPEN_TA = ['offered', 'active', 'review'];
let teamFilter = 'all';

async function teamInbox() {
  let data = null;
  try { ({ data } = await sb.rpc('team_inbox')); } catch (_) { /* offline */ }
  return data || { to_review: 0, to_answer: 0, to_prove: 0, unseen: 0 };
}
async function sweepTeams() { try { await sb.rpc('sweep_my_team_tasks'); } catch (_) { /* cron covers it */ } }
function fmtAge(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}
function taLabel(a, mine) {
  return ({
    offered: mine ? ['accept or decline', 'hot'] : ['not accepted yet', 'review'],
    active: mine ? ['send proof', 'hot'] : ['working on it', 'review'],
    review: ['in review', 'review'],
    approved: ['approved', 'survived'],
    failed: ['failed', 'burned'],
    declined: ['declined', 'unchecked'],
    cancelled: ['cancelled', 'unchecked'],
  })[a.status] || [a.status, ''];
}
const failWhy = (a) => ({ missed: 'Deadline passed with no proof', rejected: 'Proof rejected (no attempts left)', not_accepted: 'Not accepted before the deadline', left: 'Left the team' })[a.resolved_by] || 'Failed';
const teamLink = (t) => `${location.origin}${location.pathname}#/join/${t.invite_code}`;

async function viewTeams() {
  await sweepTeams();
  await loadMe();
  currentDare = null;
  const uid = session.user.id;
  const [{ data: rows, error }, { data: open }] = await Promise.all([
    sb.from('team_members').select('role,score,joined_at,team_id,teams(id,name)').eq('user_id', uid).order('joined_at'),
    sb.from('task_assignments').select('team_id,status').eq('user_id', uid).in('status', OPEN_TA),
  ]);
  if (error) throw error;
  const openBy = {};
  (open || []).forEach((a) => { openBy[a.team_id] = (openBy[a.team_id] || 0) + 1; });
  app.innerHTML = shell(`
    <h2 class="sec">Teams</h2>
    ${rows.length ? `<div class="list">${rows.map((r) => `
      <a class="card teamcard" href="#/team/${r.team_id}" data-team="${r.team_id}">
        <div class="ptop"><h3>${esc(r.teams?.name)}</h3><span class="pill ${r.role === 'member' ? '' : 'review'}">${ROLE_LBL[r.role]}</span></div>
        <div class="fuse-bot"><span class="stake">${r.score} <small>TEAM SCORE</small></span>
          <span class="hint">${openBy[r.team_id] ? `${openBy[r.team_id]} open task${openBy[r.team_id] > 1 ? 's' : ''} for you` : 'nothing open for you'}</span></div>
      </a>`).join('')}</div>` : '<div class="empty card">No team yet. Create one for your crew, or join with an invite code.</div>'}
    <h2 class="sec">Join a team</h2>
    <form id="jtf" class="card form row2" autocomplete="off">
      <input name="code" id="jcode" required minlength="8" maxlength="12" placeholder="Invite code, e.g. K7M2QX9P" style="text-transform:uppercase">
      <button class="btn ghost" type="submit">Join</button>
    </form>
    <h2 class="sec">Create a team</h2>
    <form id="ctf" class="card form" autocomplete="off">
      <label>Team name<input name="name" id="tname" required minlength="2" maxlength="60" placeholder="e.g. Night Shift Crew"></label>
      <button class="btn fire" type="submit">Create team</button>
      <p class="hint">You become the team admin. Share the invite code or link, assign tasks with deadlines and optional Nerve stakes, and review the proof.</p>
    </form>`, 'teams');
  badge();
  $('#jtf').onsubmit = async (e) => {
    e.preventDefault();
    const code = $('#jcode').value.trim().toUpperCase();
    const { data, error: er } = await sb.rpc('join_team', { p_code: code });
    if (er) return toast(errMsg(er), 'bad');
    toast(`Joined ${data.name}`, 'ok'); location.hash = `#/team/${data.id}`;
  };
  $('#ctf').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button'); btn.disabled = true;
    const { data, error: er } = await sb.rpc('create_team', { p_name: $('#tname').value });
    if (er) { btn.disabled = false; return toast(errMsg(er), 'bad'); }
    toast(`Team created. Invite code ${data.invite_code}`, 'ok'); location.hash = `#/team/${data.id}/settings`;
  };
}

async function viewJoin(code) {
  await loadMe();
  code = code.toUpperCase();
  const { data: p } = await sb.rpc('peek_invite', { p_code: code });
  app.innerHTML = shell(`
    <h2 class="sec">Join a team</h2>
    ${!p ? `<div class="empty card" id="joinbad">This invite code is not valid, or the team is not taking new members.</div>`
      : p.already_member ? `<div class="card center"><h3>${esc(p.name)}</h3><p class="hint">You are already in this team.</p><a class="btn fire" href="#/team/${p.team_id}">Open team</a></div>`
      : `<div class="card center" id="joincard"><div class="lbl">Invite</div><h3>${esc(p.name)}</h3><p class="hint">${p.members} member${p.members > 1 ? 's' : ''} · code <b class="code sm">${esc(code)}</b></p>
          <p class="hint">Team admins and task managers can assign you tasks and review your proof photos. Staked tasks only take Nerve if you accept them.</p>
          <button class="btn fire" id="joinbtn">Join ${esc(p.name)}</button></div>`}`, 'teams');
  $('#joinbtn') && ($('#joinbtn').onclick = async () => {
    $('#joinbtn').disabled = true;
    const { data, error } = await sb.rpc('join_team', { p_code: code });
    if (error) { $('#joinbtn').disabled = false; return toast(errMsg(error), 'bad'); }
    toast(`Joined ${data.name}`, 'ok'); location.hash = `#/team/${data.id}`;
  });
}

async function teamContext(id) {
  const uid = session.user.id;
  const [{ data: team }, { data: mem }] = await Promise.all([
    sb.from('teams').select('*').eq('id', id).maybeSingle(),
    sb.from('team_members').select('role,score').eq('team_id', id).eq('user_id', uid).maybeSingle(),
  ]);
  if (!team || !mem) return null;
  return { team, role: mem.role, score: mem.score, isRev: mem.role !== 'member', isAdmin: mem.role === 'admin' };
}

async function viewTeam(id, seg) {
  await sweepTeams();
  await loadMe();
  currentDare = null;
  const ctx = await teamContext(id);
  if (!ctx) { app.innerHTML = shell('<div class="empty card" id="teamnf">Team not found, or you are not a member.</div>', 'teams'); return; }
  const { team, isRev, isAdmin } = ctx;
  seg = seg || 'tasks';
  if (seg === 'review' && !isRev) seg = 'tasks';
  const uid = session.user.id;
  const queue = isRev ? ((await sb.rpc('team_review_queue', { p_team: id })).data || []) : [];
  const segs = [['tasks', 'Tasks', 0], ['members', 'Members', 0], ...(isRev ? [['review', 'Review', queue.length]] : []), ['settings', isAdmin ? 'Settings' : 'Team', 0]];
  const head = `
    <section class="card teamhead">
      <div class="ptop"><h2>${esc(team.name)}</h2><span class="pill ${isRev ? 'review' : ''}" id="myrole">${ROLE_LBL[ctx.role]}</span></div>
      <p class="hint">Your team score <b>${ctx.score}</b> · approved tasks pay the stake back + ${team.bonus_pct}% bonus</p>
      ${isRev ? `<div class="invite"><span class="lbl">Invite code</span> <b class="code sm" id="invcode">${esc(team.invite_code)}</b>${team.invites_open ? '' : ' <span class="pill">closed</span>'}
        <button class="link" id="copyinv">Copy invite link</button></div>` : ''}
    </section>
    <div class="seg ${segs.length === 4 ? 'four' : 'three'}">${segs.map(([k, l, n]) => `<a href="#/team/${id}/${k}" class="${seg === k ? 'on' : ''}" data-seg="${k}">${l}${n ? `<i class="badge on">${n}</i>` : ''}</a>`).join('')}</div>`;
  let body = '';
  let after = () => {};

  if (seg === 'tasks') {
    const [{ data: tasks }, { data: asg }] = await Promise.all([
      sb.from('team_tasks').select('*').eq('team_id', id).order('created_at', { ascending: false }).limit(300),
      sb.from('task_assignments').select('id,task_id,user_id,status,attempts').eq('team_id', id),
    ]);
    const byTask = {};
    (asg || []).forEach((a) => (byTask[a.task_id] ||= []).push(a));
    const filters = [['all', 'All'], ['mine', 'Mine'], ['open', 'Open'], ['review', 'In review'], ['approved', 'Approved'], ['failed', 'Failed']];
    const match = (t, f) => {
      const as = byTask[t.id] || [];
      const pick = f === 'mine' ? as.filter((a) => a.user_id === uid) : as;
      if (f === 'all') return true;
      if (f === 'mine') return pick.length > 0;
      if (f === 'open') return !t.cancelled_at && pick.some((a) => ['offered', 'active'].includes(a.status));
      return pick.some((a) => a.status === f);
    };
    const card = (t) => {
      const as = byTask[t.id] || [];
      const my = as.find((a) => a.user_id === uid);
      const c = (st) => as.filter((a) => st.includes(a.status)).length;
      const open = !t.cancelled_at && as.some((a) => OPEN_TA.includes(a.status));
      const [lbl, cls] = my ? taLabel(my, true) : t.cancelled_at ? ['cancelled', 'unchecked'] : open ? ['open', 'review'] : ['done', 'survived'];
      return `<a class="card taskcard" href="#/task/${t.id}" data-task="${t.id}">
        <div class="ptop"><span class="hint">${as.length} assigned${my ? ' · incl. you' : ''}</span><span class="pill ${cls}">${esc(lbl)}</span></div>
        <h3>${esc(t.title)}</h3>
        <p class="hint tally"><span class="ok">✓ ${c(['approved'])}</span> <span class="rv">⧗ ${c(['review'])}</span> <span class="bad">✗ ${c(['failed'])}</span> <span>· ${c(['offered', 'active'])} open</span></p>
        <div class="fuse-bot"><span class="stake">${t.stake} <small>NERVE STAKE</small></span>
          ${open && new Date(t.deadline) > Date.now() ? `<span class="count sm" data-deadline="${t.deadline}" data-endtext="DEADLINE PASSED">${fmtLeft(new Date(t.deadline) - Date.now())}</span>` : `<span class="hint">${fmtDate(t.deadline)}</span>`}</div></a>`;
    };
    const renderList = () => {
      const shown = (tasks || []).filter((t) => match(t, teamFilter));
      $('#tasklist').innerHTML = shown.length ? shown.map(card).join('') : `<div class="empty card">${(tasks || []).length ? 'No task matches this filter.' : isRev ? 'No tasks yet. Assign the first one.' : 'No tasks yet.'}</div>`;
      document.querySelectorAll('#tfilters button').forEach((b) => b.classList.toggle('on', b.dataset.f === teamFilter));
      startTicker();
    };
    body = `
      ${isRev ? `<div class="actions row"><a class="btn fire" id="newtask" href="#/team/${id}/new">New task</a><button class="btn ghost" id="csvbtn">Export CSV</button></div>` : ''}
      <div class="chips filters" id="tfilters">${filters.map(([k, l]) => `<button type="button" data-f="${k}">${l}</button>`).join('')}</div>
      <div class="list" id="tasklist"></div>`;
    after = () => {
      renderList();
      document.querySelectorAll('#tfilters button').forEach((b) => (b.onclick = () => { teamFilter = b.dataset.f; renderList(); }));
      $('#csvbtn') && ($('#csvbtn').onclick = () => exportTeamCsv(team));
    };
  } else if (seg === 'members') {
    const { data: stats, error } = await sb.rpc('team_member_stats', { p_team: id });
    if (error) throw error;
    body = `<div class="card board members">
      <div class="mrow head"><span>Member</span><span title="Team score">Score</span><span title="Completed">✓</span><span title="Failed">✗</span><span title="Pending">⧗</span></div>
      ${stats.map((m) => `<div class="mrow" data-uid="${m.user_id}">
        <span class="nm"><a href="#/u/${m.user_id}">${esc(m.display_name)}</a>${m.user_id === uid ? ' <small>(you)</small>' : ''}<br><small class="pill ${m.role === 'member' ? '' : 'review'}">${ROLE_LBL[m.role]}</small></span>
        <span class="sv">${m.score}</span><span class="ok">${m.completed}</span><span class="bad">${m.failed}</span><span>${m.pending}</span>
        ${isAdmin && m.role !== 'admin' ? `<span class="macts">
          <button class="btn ghost sm" data-act="${m.role === 'manager' ? 'demote' : 'promote'}" data-u="${m.user_id}">${m.role === 'manager' ? 'Make member' : 'Make task manager'}</button>
          <button class="btn ghost sm danger" data-act="remove" data-u="${m.user_id}" data-n="${esc(m.display_name)}">Remove</button></span>` : ''}
      </div>`).join('')}
    </div>
    <p class="hint">✓ completed · ✗ failed · ⧗ pending. ${isAdmin ? 'Removing a member cancels their open tasks and refunds any stake they hold.' : 'Only the admin can change roles or remove members.'}</p>`;
    after = () => document.querySelectorAll('[data-act]').forEach((b) => (b.onclick = async () => {
      const act = b.dataset.act;
      if (act === 'remove' && !confirm(`Remove ${b.dataset.n}? Their open tasks are cancelled and held stakes refunded.`)) return;
      b.disabled = true;
      const { error: er } = act === 'remove' ? await sb.rpc('remove_member', { p_team: id, p_user: b.dataset.u })
        : await sb.rpc('set_member_role', { p_team: id, p_user: b.dataset.u, p_role: act === 'promote' ? 'manager' : 'member' });
      if (er) { b.disabled = false; return toast(errMsg(er), 'bad'); }
      toast(act === 'remove' ? 'Member removed' : act === 'promote' ? 'Now a task manager' : 'Now a member', 'ok');
      viewTeam(id, 'members');
    }));
  } else if (seg === 'review') {
    const urls = {};
    await Promise.all(queue.map(async (q) => {
      const { data } = await sb.storage.from('team-proofs').createSignedUrl(q.storage_path, 900);
      urls[q.proof_id] = data?.signedUrl;
    }));
    const aiTxt = { pass: 'AI: looks good', fail: 'AI: doubts it', unavailable: 'AI unavailable', pending: 'AI checking…', none: 'not AI-checked' };
    body = queue.length ? `<p class="hint">Oldest first. Proofs never auto-approve: each one waits here until an admin or task manager decides.</p>
      <div class="list">${queue.map((q) => {
        const left = q.max_attempts - q.attempt_no;
        const canRetry = q.allow_resubmit && left > 0 && new Date(q.deadline) > Date.now();
        return `<div class="card qcard" data-p="${q.proof_id}">
          <div class="ptop"><b>${esc(q.member)}</b><span class="pill ${q.age_seconds > 86400 ? 'burned' : 'hot'} age">waiting ${fmtAge(q.age_seconds)}</span></div>
          <h3>${esc(q.task_title)}</h3>
          <p class="hint">Code <b class="code sm">${esc(q.code)}</b> · attempt ${q.attempt_no}/${q.max_attempts} · stake ${q.stake} · photo ${fmtDate(q.taken_at)}</p>
          ${q.note ? `<p class="qnote">“${esc(q.note)}”</p>` : ''}
          ${urls[q.proof_id] ? `<img class="witimg" src="${esc(urls[q.proof_id])}" alt="Proof photo">` : '<p class="warn">Photo unavailable</p>'}
          <div class="ai ${q.ai_verdict}"><span class="pill v-${q.ai_verdict}">${aiTxt[q.ai_verdict] || q.ai_verdict}</span>${q.ai_reason ? `<p>${esc(q.ai_reason)}</p>` : ''}<p class="hint">Advisory only. You decide.</p></div>
          <textarea class="rnote" maxlength="200" rows="2" placeholder="Reason (required to reject)"></textarea>
          <div class="actions row"><button class="btn fire" data-ok="1">Approve</button><button class="btn ghost danger" data-ok="0" disabled>Reject</button></div>
          <p class="hint">Approve: ${q.stake} + ${Math.round(q.stake * q.bonus_pct / 100)} bonus back, team score +1. Reject: ${canRetry ? `they can retry (${left} attempt${left > 1 ? 's' : ''} left before the deadline).` : `final, the task fails${q.stake ? ` and the ${q.stake} stake is lost` : ''}.`}</p>
        </div>`;
      }).join('')}</div>` : '<div class="empty card" id="queueempty">No proofs waiting for review.</div>';
    after = () => document.querySelectorAll('.qcard').forEach((c) => {
      const note = $('.rnote', c), rej = c.querySelector('[data-ok="0"]');
      note.oninput = () => { rej.disabled = note.value.trim().length < 3; };
      c.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = async () => {
        const approve = b.dataset.ok === '1';
        const reason = note.value.trim();
        if (!approve && reason.length < 3) return toast('A rejection needs a reason', 'bad');
        c.querySelectorAll('button').forEach((x) => (x.disabled = true));
        const { data, error: er } = await sb.rpc('review_team_proof', { p_proof: c.dataset.p, p_approve: approve, p_reason: reason || null });
        if (er) { c.querySelectorAll('button').forEach((x) => (x.disabled = false)); rej.disabled = reason.length < 3; return toast(errMsg(er), 'bad'); }
        toast(approve ? 'Approved' : data.status === 'active' ? 'Rejected. They can resubmit.' : 'Rejected. The task failed.', 'ok');
        viewTeam(id, 'review');
      }));
    });
  } else {
    body = isAdmin ? `
      <form id="tsf" class="card form">
        <label>Team name<input name="name" required minlength="2" maxlength="60" value="${esc(team.name)}"></label>
        <label>Approval bonus <span class="hint">(% of the stake paid on top when a task is approved; applies to new tasks)</span>
          <div class="stakerow"><input name="bonus" type="range" min="0" max="100" step="5" value="${team.bonus_pct}"><output id="bonuso">${team.bonus_pct}%</output></div></label>
        <label class="check"><input type="checkbox" name="open" ${team.invites_open ? 'checked' : ''}> Accept new members with the invite code</label>
        <button class="btn fire" type="submit">Save settings</button>
      </form>
      <div class="card form">
        <div class="lbl">Invite code</div><div class="code xl" id="bigcode">${esc(team.invite_code)}</div>
        <div class="actions row"><button class="btn ghost" id="copyinv2">Copy invite link</button><button class="btn ghost" id="rotate">New code</button></div>
        <p class="hint">A new code stops the old code and link from working. Members already in stay in.</p>
      </div>` : `
      <div class="card form"><p>You are a <b>${ROLE_LBL[ctx.role].toLowerCase()}</b> of ${esc(team.name)}.</p>
        <p class="hint">Leaving forfeits the stake on any task you accepted and have not finished. Tasks you have not accepted yet just close.</p>
        <button class="btn ghost danger" id="leavebtn">Leave team</button></div>`;
    after = () => {
      const f = $('#tsf');
      if (f) {
        f.bonus.oninput = () => { $('#bonuso').textContent = `${f.bonus.value}%`; };
        f.onsubmit = async (e) => {
          e.preventDefault();
          const { error: er } = await sb.rpc('update_team_settings', { p_team: id, p_name: f.name.value, p_bonus_pct: +f.bonus.value, p_invites_open: f.open.checked });
          if (er) return toast(errMsg(er), 'bad');
          toast('Settings saved', 'ok'); viewTeam(id, 'settings');
        };
      }
      $('#copyinv2') && ($('#copyinv2').onclick = () => copyInvite(team));
      $('#rotate') && ($('#rotate').onclick = async () => {
        if (!confirm('Make a new invite code? The old code and link stop working.')) return;
        const { error: er } = await sb.rpc('rotate_invite_code', { p_team: id });
        if (er) return toast(errMsg(er), 'bad');
        toast('New invite code', 'ok'); viewTeam(id, 'settings');
      });
      $('#leavebtn') && ($('#leavebtn').onclick = async () => {
        if (!confirm(`Leave ${team.name}? Stakes on unfinished accepted tasks are lost.`)) return;
        const { error: er } = await sb.rpc('leave_team', { p_team: id });
        if (er) return toast(errMsg(er), 'bad');
        toast('You left the team', 'ok'); location.hash = '#/teams';
      });
    };
  }
  app.innerHTML = shell(head + body, 'teams');
  $('#copyinv') && ($('#copyinv').onclick = () => copyInvite(team));
  after();
  startTicker();
  badge();
}

async function copyInvite(team) {
  const link = teamLink(team);
  try { await navigator.clipboard.writeText(link); toast('Invite link copied', 'ok'); } catch { prompt('Invite link', link); }
}

// Client-side CSV of every task x member outcome (server checks the caller is an admin or task manager).
const CSV_COLS = ['task_title', 'task_details', 'member', 'status', 'stake', 'bonus_pct', 'payout', 'attempts', 'max_attempts',
  'deadline', 'resolved_by', 'resolved_at', 'last_review_reason', 'last_reviewed_by', 'task_cancelled', 'created_at', 'task_id', 'member_id'];
function toCsv(rows) {
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [CSV_COLS.join(','), ...rows.map((r) => CSV_COLS.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
async function exportTeamCsv(team) {
  const { data, error } = await sb.rpc('team_export_rows', { p_team: team.id });
  if (error) return toast(errMsg(error), 'bad');
  const csv = toCsv(data || []);
  window.__kmz.lastCsv = csv;
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `kamikaze-${team.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'team'}-tasks-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`Exported ${data.length} row${data.length === 1 ? '' : 's'}`, 'ok');
}

async function viewTeamTaskNew(id) {
  await loadMe();
  const ctx = await teamContext(id);
  if (!ctx || !ctx.isRev) { app.innerHTML = shell('<div class="empty card" id="teamnf">Only the admin or a task manager can assign tasks.</div>', 'teams'); return; }
  const { data: stats } = await sb.rpc('team_member_stats', { p_team: id });
  const nerve = await namesFor(stats.map((m) => m.user_id));
  const presets = [['1h', 60], ['3h', 180], ['Tonight 23:59', 'tonight'], ['24h', 1440], ['3d', 4320], ['7d', 10080], ['14d', 20160], ['30d', 43170]];
  app.innerHTML = shell(`
    <h2 class="sec">New task · ${esc(ctx.team.name)}</h2>
    <form id="ntf" class="card form" autocomplete="off">
      <label>Title<input name="title" required maxlength="120" placeholder="e.g. Restock shelf 4"></label>
      <label>Details <span class="hint">(optional: what the photo must show)</span><textarea name="details" maxlength="1000" rows="3"></textarea></label>
      <label>Deadline</label>
      <div class="chips">${presets.map(([l, v]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}</div>
      <input name="deadline" type="datetime-local" required>
      <small class="hint">15 minutes to 30 days from now.</small>
      <label>Nerve stake <span class="hint">(0 = no stake. If above 0, each member accepts first and the stake is held then)</span>
        <input name="stake" type="number" min="0" max="1000" value="0" inputmode="numeric"></label>
      <p class="hint" id="stakehint"></p>
      <label>Assign to</label>
      <div class="assignees">${stats.map((m) => `<label class="check"><input type="checkbox" name="who" value="${m.user_id}" data-nerve="${nerve[m.user_id]?.nerve ?? 0}">
        <span>${esc(m.display_name)}${m.user_id === session.user.id ? ' (you)' : ''} <small class="hint">${ROLE_LBL[m.role]} · ${nerve[m.user_id]?.nerve ?? 0} Nerve</small></span></label>`).join('')}</div>
      <button type="button" class="link" id="allbtn">Select everyone</button>
      <label class="check"><input type="checkbox" name="resub" id="resub"> Allow resubmits after a rejection</label>
      <label id="maxrow" hidden>Max attempts per member<input name="max" type="number" min="2" max="10" value="3"></label>
      <button class="btn fire" type="submit" id="ntsend">Assign task</button>
      <p class="hint">Each member gets their own task code to show in a live photo. You or another reviewer approve or reject it; reviewers can't judge their own proof.</p>
    </form>`, 'teams');
  const f = $('#ntf');
  wireDeadline(f, presets);
  const toLocal = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 16); };
  f.deadline.max = toLocal(new Date(Date.now() + TEAM_MAX_MS));
  const upd = () => {
    const st = +f.stake.value || 0;
    const poor = [...f.querySelectorAll('[name=who]:checked')].filter((c) => +c.dataset.nerve < st).length;
    $('#stakehint').textContent = st > 0 ? `Approved: ${st} + ${Math.round(st * ctx.team.bonus_pct / 100)} bonus back. Missed or finally rejected: ${st} lost.${poor ? ` ${poor} selected member${poor > 1 ? 's have' : ' has'} less than ${st} Nerve.` : ''}` : 'No stake: approval still adds +1 to their team score.';
  };
  f.stake.oninput = upd; f.querySelectorAll('[name=who]').forEach((c) => (c.onchange = upd)); upd();
  $('#allbtn').onclick = () => { f.querySelectorAll('[name=who]').forEach((c) => (c.checked = true)); upd(); };
  $('#resub').onchange = () => { $('#maxrow').hidden = !$('#resub').checked; };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const who = [...f.querySelectorAll('[name=who]:checked')].map((c) => c.value);
    if (!who.length) return toast('Pick at least one member', 'bad');
    const deadline = new Date(f.deadline.value);
    const diff = deadline - Date.now();
    if (isNaN(diff) || diff < MIN_MS - 30000) return toast('Deadline must be at least 15 minutes away', 'bad');
    if (diff > TEAM_MAX_MS) return toast('Deadline can be at most 30 days away', 'bad');
    const btn = $('#ntsend'); btn.disabled = true;
    const resub = $('#resub').checked;
    const { data, error } = await sb.rpc('create_team_task', {
      p_team: id, p_title: f.title.value, p_details: f.details.value || null, p_deadline: deadline.toISOString(),
      p_stake: +f.stake.value || 0, p_assignees: who, p_allow_resubmit: resub, p_max_attempts: resub ? +f.max.value : 1,
    });
    if (error) { btn.disabled = false; return toast(errMsg(error), 'bad'); }
    toast(`Task assigned to ${who.length} member${who.length > 1 ? 's' : ''}`, 'ok');
    location.hash = `#/task/${data.id}`;
  };
}

async function viewTeamTask(taskId) {
  await sweepTeams();
  await loadMe();
  currentDare = null;
  const uid = session.user.id;
  const { data: t } = await sb.from('team_tasks').select('*').eq('id', taskId).maybeSingle();
  if (!t) { app.innerHTML = shell('<div class="empty card" id="tasknf">Task not found, or you are not in this team.</div>', 'teams'); return; }
  const ctx = await teamContext(t.team_id);
  if (!ctx) { app.innerHTML = shell('<div class="empty card" id="tasknf">Task not found, or you are not in this team.</div>', 'teams'); return; }
  const { data: asg } = await sb.from('task_assignments').select('*').eq('task_id', taskId);
  const names = await namesFor([...asg.map((a) => a.user_id), t.created_by]);
  const my = asg.find((a) => a.user_id === uid);
  let proofs = [], pendingUpload = null;
  if (my) {
    if (!my.seen_member) await sb.rpc('mark_assignment_seen', { p_assignment: my.id });
    ({ data: proofs } = await sb.from('task_proofs').select(PROOF_COLS).eq('assignment_id', my.id).order('attempt_no', { ascending: false }));
    proofs = proofs || [];
    if (my.status === 'active') {
      const { data: objs } = await sb.storage.from('team-proofs').list(`${uid}/${my.id}`, { limit: 20, sortBy: { column: 'created_at', order: 'desc' } });
      const used = new Set(proofs.map((p) => p.storage_path));
      const o = (objs || []).find((x) => !used.has(`${uid}/${my.id}/${x.name}`));
      if (o && new Date(o.created_at) <= new Date(t.deadline)) pendingUpload = `${uid}/${my.id}/${o.name}`;
    }
  }
  const left = new Date(t.deadline) - Date.now();
  const open = !t.cancelled_at && asg.some((a) => OPEN_TA.includes(a.status));
  const lastRej = proofs.find((p) => p.review_status === 'rejected');
  let mine = '';
  if (my) {
    const attemptsLeft = t.max_attempts - my.attempts;
    const bonus = Math.round(my.stake_held * t.bonus_pct / 100);
    const res = {
      approved: `<div class="result win">APPROVED<small>${my.payout ? `+${my.payout} Nerve back (${my.stake_held} stake + ${my.payout - my.stake_held} bonus) · ` : ''}team score +1</small></div>`,
      failed: `<div class="result dead">FAILED<small>${esc(failWhy(my))}${my.stake_held ? ` · ${my.stake_held} Nerve lost` : ''}${my.resolved_by === 'rejected' && lastRej ? ` · “${esc(lastRej.review_reason)}”` : ''}</small></div>`,
      declined: `<div class="result meh">DECLINED<small>No Nerve was taken.</small></div>`,
      cancelled: `<div class="result meh">CANCELLED<small>${my.stake_held ? `Your ${my.stake_held} Nerve stake was refunded.` : 'Nothing was lost.'}</small></div>`,
      review: `<div class="result meh">IN REVIEW<small>Attempt ${my.attempts}/${t.max_attempts} is waiting for an admin or task manager. It is never auto-approved, and the deadline can't fail it now.</small></div>`,
    }[my.status] || '';
    let act = '';
    if (my.status === 'offered') {
      act = `<p class="hint">Accepting holds <b>${t.stake}</b> of your ${me.nerve} Nerve until the task is approved (stake + ${Math.round(t.stake * t.bonus_pct / 100)} bonus back) or fails (stake lost).</p>
        <div class="actions row"><button class="btn fire" id="taccbtn" ${t.stake > me.nerve ? 'disabled' : ''}>Accept (${t.stake})</button><button class="btn ghost" id="tdecbtn">Decline</button></div>
        ${t.stake > me.nerve ? '<p class="warn">Not enough Nerve to accept.</p>' : ''}`;
    } else if (my.status === 'active' && pendingUpload) {
      act = `<p class="warn">Your photo was uploaded but not handed in yet.</p><button class="btn fire" id="tfinishbtn">Finish sending my proof</button>`;
    } else if (my.status === 'active' && left > 0 && attemptsLeft > 0) {
      act = `${lastRej ? `<div class="result meh">REJECTED<small>“${esc(lastRej.review_reason)}” · ${attemptsLeft} attempt${attemptsLeft > 1 ? 's' : ''} left</small></div>` : ''}
        <label class="notelbl">Note for the reviewer <span class="hint">(optional)</span><textarea id="tnote" maxlength="300" rows="2" placeholder="e.g. Shelf 4, left side done"></textarea></label>
        <button class="btn fire xl" id="tproofbtn">Take proof photo</button>
        <p class="hint">${attemptsLeft} of ${t.max_attempts} attempt${t.max_attempts > 1 ? 's' : ''} left. One live photo showing the task done <b>and</b> your code <b>${esc(my.code)}</b>.</p>`;
    }
    mine = `
      <div class="lbl">Your task code · write it on paper or a screen in the photo</div>
      <div class="code xl">${esc(my.code)}</div>
      ${res}${act}`;
  }
  const crew = ctx.isRev ? `<h2 class="sec">Assigned (${asg.length})</h2><div class="card board">
      ${asg.sort((a, b) => (names[a.user_id]?.display_name || '').localeCompare(names[b.user_id]?.display_name || '')).map((a) => {
        const [lbl, cls] = taLabel(a, false);
        return `<div class="arow" data-uid="${a.user_id}"><span class="nm">${esc(names[a.user_id]?.display_name || 'Player')}</span>
          <span class="hint">${a.attempts}/${t.max_attempts}</span><span class="pill ${cls}">${esc(lbl)}</span></div>`;
      }).join('')}</div>
      ${asg.some((a) => a.status === 'review') ? `<a class="btn ghost" id="toqueue" href="#/team/${t.team_id}/review">Open review queue</a>` : ''}
      ${open ? '<button class="btn ghost danger" id="tcancelbtn">Cancel task (refund held stakes)</button>' : ''}` : '';
  app.innerHTML = shell(`
    <article class="detail card ${my?.status === 'failed' ? 'ashed' : ''}">
      <a class="hint back" href="#/team/${t.team_id}">← ${esc(ctx.team.name)}</a>
      <h2>${esc(t.title)}</h2>
      ${t.details ? `<p class="details">${esc(t.details)}</p>` : ''}
      ${t.cancelled_at ? '<div class="result meh">TASK CANCELLED<small>Held stakes were refunded.</small></div>' : ''}
      ${open && left > 0 ? `<div class="countrow"><span class="count xl" data-deadline="${t.deadline}" data-endtext="DEADLINE PASSED">${fmtLeft(left)}</span><div class="lbl">to deadline</div></div>` : ''}
      <dl class="meta">
        <div><dt>Deadline</dt><dd>${fmtDate(t.deadline)}</dd></div>
        <div><dt>Stake</dt><dd>${t.stake ? `${t.stake} Nerve` : 'none'}</dd></div>
        <div><dt>Bonus</dt><dd>${t.bonus_pct}%${t.stake ? ` (+${Math.round(t.stake * t.bonus_pct / 100)})` : ''}</dd></div>
        <div><dt>Attempts</dt><dd>${t.allow_resubmit ? `up to ${t.max_attempts}` : '1 (no resubmits)'}</dd></div>
        <div class="wide"><dt>Assigned by</dt><dd>${esc(names[t.created_by]?.display_name || 'a coordinator')} · ${fmtDate(t.created_at)}</dd></div>
      </dl>
      ${mine}
    </article>
    ${crew}
    ${proofs.length ? `<h2 class="sec">Your proof attempts</h2><div class="list">${proofs.map((p) => `
      <div class="card proof">
        <div class="ptop"><b>#${p.attempt_no}</b><span>${fmtDate(p.taken_at)}</span>
          <span class="pill ${{ approved: 'survived', rejected: 'burned', pending: 'review', void: 'unchecked' }[p.review_status]}">${{ approved: 'approved', rejected: 'rejected', pending: 'waiting for review', void: 'closed' }[p.review_status]}</span></div>
        ${p.note ? `<p class="hint">Your note: “${esc(p.note)}”</p>` : ''}
        ${p.review_reason ? `<p>${p.review_status === 'rejected' ? 'Reason' : 'Reviewer'}: ${esc(p.review_reason)}</p>` : ''}
        <button class="link" data-timg="${esc(p.storage_path)}">View photo</button>
      </div>`).join('')}</div>` : ''}
  `, 'teams');
  startTicker();
  badge();

  $('#taccbtn') && ($('#taccbtn').onclick = async () => {
    $('#taccbtn').disabled = true;
    const { error } = await sb.rpc('respond_team_task', { p_assignment: my.id, p_accept: true });
    if (error) { $('#taccbtn').disabled = false; return toast(errMsg(error), 'bad'); }
    toast(`Accepted. ${t.stake} Nerve held.`, 'ok'); viewTeamTask(taskId);
  });
  $('#tdecbtn') && ($('#tdecbtn').onclick = async () => {
    if (!confirm('Decline this task? No Nerve is taken; your reviewers will see it as declined.')) return;
    const { error } = await sb.rpc('respond_team_task', { p_assignment: my.id, p_accept: false });
    if (error) return toast(errMsg(error), 'bad');
    toast('Declined.', 'ok'); viewTeamTask(taskId);
  });
  const handIn = async (path, note, hint) => {
    hint && hint('Handing in your proof…');
    await invokeFn('team-proof', { assignment_id: my.id, path, note: note || null });
    toast('Proof sent. An admin or task manager will review it.', 'ok');
    viewTeamTask(taskId);
  };
  $('#tfinishbtn') && ($('#tfinishbtn').onclick = async () => {
    $('#tfinishbtn').disabled = true;
    try { await handIn(pendingUpload, null); } catch (err) { $('#tfinishbtn').disabled = false; toast(errMsg(err), 'bad'); }
  });
  $('#tproofbtn') && ($('#tproofbtn').onclick = () => {
    const note = $('#tnote')?.value.trim() || '';
    let uploaded = null;
    openCamera({
      code: my.code,
      submit: async (blob, hint) => {
        if (!uploaded) {
          const path = `${uid}/${my.id}/${crypto.randomUUID()}.jpg`;
          const up = await sb.storage.from('team-proofs').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
          if (up.error) throw new Error(/row-level|policy|security/i.test(up.error.message) ? 'Upload refused: the task is closed, past its deadline, or out of attempts.' : up.error.message);
          uploaded = path;
        }
        await handIn(uploaded, note, hint);
      },
    });
  });
  $('#tcancelbtn') && ($('#tcancelbtn').onclick = async () => {
    if (!confirm('Cancel this task for everyone? Held stakes are refunded and waiting proofs are closed.')) return;
    const { error } = await sb.rpc('cancel_team_task', { p_task: taskId });
    if (error) return toast(errMsg(error), 'bad');
    toast('Task cancelled. Stakes refunded.', 'ok'); viewTeamTask(taskId);
  });
  app.querySelectorAll('[data-timg]').forEach((b) => (b.onclick = async () => {
    const { data, error } = await sb.storage.from('team-proofs').createSignedUrl(b.dataset.timg, 300);
    if (error) return toast(errMsg(error), 'bad');
    const ov = document.createElement('div'); ov.className = 'overlay';
    ov.innerHTML = `<img alt="Proof photo" src="${esc(data.signedUrl)}"><button class="btn ghost">Close</button>`;
    ov.onclick = () => ov.remove(); document.body.appendChild(ov);
  }));
}

// ------------------------------------------------------------------ router
async function route() {
  if (!session) return viewAuth();
  const h = location.hash || '#/';
  routeHash = h;
  try {
    let m;
    if ((m = h.match(/^#\/fuse\/([0-9a-f-]{36})/))) await viewFuse(m[1]);
    else if ((m = h.match(/^#\/dare\/send(?:\/([0-9a-f-]{36}))?/))) await viewDareSend(m[1]);
    else if ((m = h.match(/^#\/dare\/([0-9a-f-]{36})/))) await viewDare(m[1]);
    else if ((m = h.match(/^#\/dare(?:\/(in|out|review))?/))) await viewDareList(m[1]);
    else if (h.startsWith('#/ranks')) await viewRanks();
    else if (h.startsWith('#/teams')) await viewTeams();
    else if ((m = h.match(/^#\/team\/([0-9a-f-]{36})\/new/))) await viewTeamTaskNew(m[1]);
    else if ((m = h.match(/^#\/team\/([0-9a-f-]{36})(?:\/(tasks|members|review|settings))?/))) await viewTeam(m[1], m[2]);
    else if ((m = h.match(/^#\/task\/([0-9a-f-]{36})/))) await viewTeamTask(m[1]);
    else if ((m = h.match(/^#\/join\/([A-Za-z0-9]{4,12})/))) await viewJoin(m[1]);
    else if (h.startsWith('#/inbox')) await viewInbox();
    else if ((m = h.match(/^#\/u\/([0-9a-f-]{36})/))) await viewProfile(m[1]);
    else if (h.startsWith('#/light')) await viewLight();
    else if (h.startsWith('#/witness')) await viewInbox();
    else if (h.startsWith('#/history')) await viewHistory();
    else if (h.startsWith('#/profile')) await viewProfile();
    else await viewHome();
  } catch (e) {
    if (e === STALE) return;
    console.warn(e);
    toast(errMsg(e), 'bad');
  }
}

window.addEventListener('hashchange', route);
let booted = false;
sb.auth.onAuthStateChange((_evt, s) => {
  const was = session?.user?.id;
  session = s;
  if (!booted || (s?.user?.id) !== was) { booted = true; setTimeout(route, 0); startRealtime(); }
});

// Re-sweep every minute while open, so burned fuses flip without a reload.
clearInterval(sweepTimer);
sweepTimer = setInterval(() => {
  if (!session || document.hidden) return;
  const h = location.hash || '#/';
  if (h.startsWith('#/dare') && !h.startsWith('#/dare/send')) {
    const anyDue = [...document.querySelectorAll('[data-deadline]')].some((el) => new Date(el.dataset.deadline) < Date.now());
    if (anyDue) route(); else badge();
    return;
  }
  badge();
  if (/^#\/(team\/|task\/|inbox)/.test(h) && !/\/new$/.test(h)) {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.querySelector('.overlay');
    const anyDue = [...document.querySelectorAll('[data-deadline]')].some((el) => new Date(el.dataset.deadline) < Date.now());
    if (anyDue && !typing) route();
    return;
  }
  if (h === '#/' || h === '#' || h.startsWith('#/fuse/')) {
    const anyDue = [...document.querySelectorAll('[data-deadline]')].some((el) => new Date(el.dataset.deadline) < Date.now());
    if (anyDue) route();
  }
}, 30000);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
