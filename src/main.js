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
function shell(inner, active) {
  const tabs = [
    ['#/', 'Fuses', 'home'],
    ['#/witness', 'Witness', 'witness'],
    ['#/history', 'History', 'history'],
    ['#/profile', 'Profile', 'profile'],
  ];
  return `
  <header class="top">
    <a href="#/" class="brand">KAMIKAZE</a>
    <div class="stats">
      <span class="stat"><b id="nerve">${me?.nerve ?? '–'}</b><small>NERVE</small></span>
      <span class="stat"><b>${me?.streak ?? 0}</b><small>STREAK</small></span>
    </div>
  </header>
  <main class="page">${inner}</main>
  <nav class="tabs">${tabs.map(([h, l, k]) => `<a href="${h}" class="${active === k ? 'on' : ''}" data-tab="${k}">${l}${k === 'witness' ? '<i id="wbadge"></i>' : ''}</a>`).join('')}</nav>`;
}

function startTicker() {
  clearInterval(tickTimer);
  const tick = () => {
    document.querySelectorAll('[data-deadline]').forEach((el) => {
      const left = new Date(el.dataset.deadline) - Date.now();
      el.textContent = left > 0 ? fmtLeft(left) : (el.dataset.status === 'review' ? 'WITNESS REVIEW' : 'BURNING…');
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
    <h1 class="logo">KAMIKAZE</h1>
    <p class="tag">Commit. Then risk losing it.</p>
    <div class="seg"><button data-m="in" class="${mode === 'in' ? 'on' : ''}">Sign in</button><button data-m="up" class="${mode === 'up' ? 'on' : ''}">Sign up</button></div>
    <form id="authf" class="card form" autocomplete="on">
      ${mode === 'up' ? `<label>Display name<input name="name" required maxlength="40" autocomplete="nickname" placeholder="What the crowd calls you"></label>` : ''}
      <label>Email<input name="email" type="email" required autocomplete="email"></label>
      <label>Password<input name="password" type="password" required minlength="8" autocomplete="${mode === 'up' ? 'new-password' : 'current-password'}" placeholder="8+ characters"></label>
      <button class="btn fire" type="submit">${mode === 'up' ? 'Create account' : 'Sign in'}</button>
    </form>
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
    <h2 class="sec">Live fuses</h2>
    ${fuses.length ? `<div class="list">${fuses.map(fuseCard).join('')}</div>`
      : `<div class="empty card">No fuse burning. Pick a task, set a deadline, stake some Nerve.</div>`}
  `, 'home');
  startTicker();
  badge();
}

async function badge() {
  const n = await pendingWitnessCount().catch(() => 0);
  const b = document.getElementById('wbadge');
  if (b) { b.textContent = n || ''; b.className = n ? 'on' : ''; }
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

  $('#proofbtn') && ($('#proofbtn').onclick = () => openCamera(f));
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
function openCamera(f) {
  const ov = document.createElement('div');
  ov.className = 'overlay cam';
  ov.innerHTML = `
    <div class="camhead"><span>Show the task + <b class="code sm">${esc(f.code)}</b></span><button class="x" aria-label="Close">✕</button></div>
    <video playsinline autoplay muted></video>
    <canvas hidden></canvas>
    <img class="preview" hidden alt="Captured proof">
    <p class="hint camhint">Starting camera…</p>
    <div class="camctl">
      <button class="btn fire" id="snap" disabled>Capture</button>
      <button class="btn fire" id="use" hidden>Use this photo</button>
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
    hint.textContent = `Check the code ${f.code} is readable, then send.`;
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
      const path = `${session.user.id}/${f.id}/${crypto.randomUUID()}.jpg`;
      const up = await sb.storage.from('proofs').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
      if (up.error) throw up.error;
      hint.innerHTML = '<span class="spin"></span> AI is checking your proof…';
      const { data, error } = await sb.functions.invoke('check-proof', { body: { fuse_id: f.id, path } });
      if (error) {
        let m = error.message;
        try { m = (await error.context.json()).error || m; } catch (_) {}
        throw new Error(m);
      }
      close();
      if (data.verdict === 'pass') toast(`Survived! +${bonusFor(f.stake)} bonus`, 'ok');
      else if (data.verdict === 'unavailable') toast('AI check unavailable. See your options below.', 'warn');
      else toast(`Not accepted: ${data.reason}`, 'bad');
      viewFuse(f.id);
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
async function viewWitness() {
  await loadMe();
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
  app.innerHTML = shell(`
    <h2 class="sec">Witness inbox</h2>
    <p class="hint">Friends who named you as witness send proof here when the AI can't confirm it. Approve only if the photo shows the task done and the exact code.</p>
    ${items.length ? `<div class="list">${items.map((p) => `
      <div class="card wit" data-p="${p.id}">
        <div class="ptop"><b>${esc(names[p.fuses.user_id] || 'A player')}</b><span class="code sm">${esc(p.fuses.code)}</span></div>
        <h3>${esc(p.fuses.title)}</h3>
        <p class="hint">Stake ${p.fuses.stake} · deadline ${fmtDate(p.fuses.deadline)} · photo taken ${fmtDate(p.submitted_at)}</p>
        ${p.ai_reason ? `<p class="hint">AI said: ${esc(p.ai_reason)}</p>` : ''}
        ${urls[p.id] ? `<img class="witimg" src="${esc(urls[p.id])}" alt="Proof photo">` : '<p class="warn">Photo unavailable</p>'}
        <input class="note" maxlength="200" placeholder="Note (optional)">
        <div class="actions row"><button class="btn fire" data-ok="1">Approve</button><button class="btn ghost" data-ok="0">Reject</button></div>
      </div>`).join('')}</div>` : '<div class="empty card">Nothing to review.</div>'}
  `, 'witness');
  app.querySelectorAll('.wit').forEach((card) => card.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    const { error } = await sb.rpc('witness_review', { p_proof: card.dataset.p, p_approve: b.dataset.ok === '1', p_note: $('.note', card).value || null });
    if (error) { b.disabled = false; return toast(errMsg(error), 'bad'); }
    toast(b.dataset.ok === '1' ? 'Approved. They survive.' : 'Rejected.', 'ok');
    viewWitness();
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
  `, 'history');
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
      <p class="hint">${p.survived} survived · ${p.burned} burned</p>
      ${own ? `<div class="actions row"><button class="btn ghost" id="share">Copy profile link</button><button class="btn ghost" id="rename">Rename</button><button class="btn ghost" id="out">Sign out</button></div>` : ''}
    </section>
    <h2 class="sec">Wall of forfeits</h2>
    ${p.forfeits.length ? `<div class="list">${p.forfeits.map((x) => `
      <div class="card forfeit ashed"><div class="ptop"><b>BURNED</b><span>${fmtDate(x.burned_at)}</span></div>
        <h3>“${esc(x.forfeit_note)}”</h3><p class="hint">Failed: ${esc(x.title)} · lost ${x.stake} Nerve</p></div>`).join('')}</div>`
      : '<div class="empty card">Clean record. No forfeits revealed.</div>'}
  `, 'profile');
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

// ------------------------------------------------------------------ router
async function route() {
  if (!session) return viewAuth();
  const h = location.hash || '#/';
  try {
    let m;
    if ((m = h.match(/^#\/fuse\/([0-9a-f-]{36})/))) await viewFuse(m[1]);
    else if ((m = h.match(/^#\/u\/([0-9a-f-]{36})/))) await viewProfile(m[1]);
    else if (h.startsWith('#/light')) await viewLight();
    else if (h.startsWith('#/witness')) await viewWitness();
    else if (h.startsWith('#/history')) await viewHistory();
    else if (h.startsWith('#/profile')) await viewProfile();
    else await viewHome();
  } catch (e) {
    console.warn(e);
    toast(errMsg(e), 'bad');
  }
}

window.addEventListener('hashchange', route);
let booted = false;
sb.auth.onAuthStateChange((_evt, s) => {
  const was = session?.user?.id;
  session = s;
  if (!booted || (s?.user?.id) !== was) { booted = true; setTimeout(route, 0); }
});

// Re-sweep every minute while open, so burned fuses flip without a reload.
clearInterval(sweepTimer);
sweepTimer = setInterval(() => {
  if (!session || document.hidden) return;
  const h = location.hash || '#/';
  if (h === '#/' || h === '#' || h.startsWith('#/fuse/')) {
    const anyDue = [...document.querySelectorAll('[data-deadline]')].some((el) => new Date(el.dataset.deadline) < Date.now());
    if (anyDue) route();
  }
}, 30000);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
