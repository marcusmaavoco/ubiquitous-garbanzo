'use strict';

// ---------- constants ----------

const R = Math.SQRT1_2;
const DIRS = {
  upLeft:   { glyph: '↖', name: 'Up-left',   vec: [-R, -R], keys: ['Q', '7'] },
  up:       { glyph: '↑', name: 'Up',        vec: [0, -1],  keys: ['↑', 'W'] },
  upRight:  { glyph: '↗', name: 'Up-right',  vec: [R, -R],  keys: ['E', '9'] },
  left:     { glyph: '←', name: 'Left',      vec: [-1, 0],  keys: ['←', 'A'] },
  right:    { glyph: '→', name: 'Right',     vec: [1, 0],   keys: ['→', 'D'] },
  downLeft: { glyph: '↙', name: 'Down-left', vec: [-R, R],  keys: ['Z', '1'] },
  down:     { glyph: '↓', name: 'Down',      vec: [0, 1],   keys: ['↓', 'S', 'X'] },
  downRight:{ glyph: '↘', name: 'Down-right', vec: [R, R],  keys: ['C', '3'] },
};
const DIR_ORDER = Object.keys(DIRS);

// What a direction can do. `label` is shown on the pad, zones and swipe stamp.
const ACTIONS = {
  move: { label: 'Move to folder', help: (f) => `Move to ${f}` },
  skip: { label: 'Skip', help: () => 'Skip (send to back)' },
  undo: { label: 'Undo', help: () => 'Undo last move' },
  list: { label: 'All files', help: () => 'Show all files' },
  refresh: { label: 'Refresh', help: () => 'Rescan the inbox' },
  none: { label: 'Nothing', help: () => 'Nothing' },
};

const KEYMAP = {
  ArrowUp: 'up', KeyW: 'up', Numpad8: 'up',
  ArrowDown: 'down', KeyS: 'down', KeyX: 'down', Numpad2: 'down',
  ArrowLeft: 'left', KeyA: 'left', Numpad4: 'left',
  ArrowRight: 'right', KeyD: 'right', Numpad6: 'right',
  KeyQ: 'upLeft', Numpad7: 'upLeft', Digit7: 'upLeft',
  KeyE: 'upRight', Numpad9: 'upRight', Digit9: 'upRight',
  KeyZ: 'downLeft', Numpad1: 'downLeft', Digit1: 'downLeft',
  KeyC: 'downRight', Numpad3: 'downRight', Digit3: 'downRight',
};

const VISIBLE_STACK = 3;      // cards drawn behind each other
const PEEK = 12;              // px each waiting card shows below the one in front (--peek in CSS)
const TAP_SLOP = 6;           // px of movement before a press counts as a drag
const FLING_SPEED = 0.6;      // px/ms

// ---------- state ----------

const state = {
  root: '',
  config: { actions: {}, folders: {}, order: 'name' },
  queue: [],                  // files still in the inbox; queue[0] is on top
  done: 0,                    // moved this session
  history: [],                // { item, to, folder, dir } for undo
  pending: 0,                 // server moves in flight
  buffer: Number(localStorage.getItem('garbanzo.buffer')) || 4,
  muted: localStorage.getItem('garbanzo.muted') !== '0',
  volume: Math.min(1, Math.max(0.01, Number(localStorage.getItem('garbanzo.volume') ?? 1) || 1)),
};

const cards = new Map();      // file name -> card element in the deck
let topEl = null;
let drag = null;

const $ = (sel) => document.querySelector(sel);
const deck = $('#deck');
const videobar = $('#videobar');
const scrub = $('#scrub');
const volume = $('#volume');

// ---------- direction actions ----------

function actionOf(dir) {
  const type = state.config.actions?.[dir] || 'none';
  return { type: ACTIONS[type] ? type : 'none', folder: state.config.folders?.[dir] || '' };
}

function actionLabel(dir) {
  const { type, folder } = actionOf(dir);
  if (type === 'move') return folder || 'No folder';
  return ACTIONS[type].label;
}

function actionHelp(dir) {
  const { type, folder } = actionOf(dir);
  return ACTIONS[type].help(folder || '(no folder set)');
}

function isUnset(dir) {
  const { type, folder } = actionOf(dir);
  return type === 'none' || (type === 'move' && !folder);
}

// Run whatever `dir` is set to. `from` is the drag offset when it came from a swipe.
function perform(dir, from) {
  const { type, folder } = actionOf(dir);
  const back = () => {
    drag = null;
    if (from && topEl) { setStamp(topEl, null, 0); springBack(topEl); }
  };
  switch (type) {
    case 'move': return commit(dir, folder, from);
    case 'skip': return skip(dir, from);
    case 'undo': back(); flash(dir); return undo();
    case 'list': back(); flash(dir); return openList();
    case 'refresh': back(); flash(dir); return refresh();
    default:
      back();
      toast(`Nothing is assigned to ${DIRS[dir].name}. Change it in settings.`, { error: true });
  }
}

// ---------- server ----------

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// File operations run one after another so undo always sees finished moves.
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

async function load() {
  try {
    const data = await api('/api/state');
    state.root = data.root;
    state.config = data.config;
    state.queue = data.files;
    renderLabels();
    syncDeck();
    updateUI();
    if (dlgList.open) renderList();
    return true;
  } catch (err) {
    toast(`Could not load inbox: ${err.message}`, { error: true });
    return false;
  }
}

// Rescan the media folder for new or removed files.
function refresh() {
  serial(async () => {
    if (await load()) toast(`Rescanned · ${state.queue.length} file${state.queue.length === 1 ? '' : 's'} in inbox`);
  });
}

// ---------- deck & preload buffer ----------

// `rel` is a path relative to the media folder, e.g. "photo.jpg" or "Keep/photo.jpg".
function mediaUrl(rel) {
  return '/media/' + rel.split('/').map(encodeURIComponent).join('/');
}

function createCard(item) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.name = item.name;
  const url = mediaUrl(item.name);

  const loader = document.createElement('div');
  loader.className = 'loader';
  const onLoad = () => el.classList.add('loaded');
  const onError = () => {
    el.classList.add('loaded');
    const b = document.createElement('div');
    b.className = 'broken';
    b.textContent = `Can't preview ${item.name} in this browser. You can still sort it.`;
    el.append(b);
  };

  if (item.kind === 'image') {
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.style.backgroundImage = `url("${url}")`;
    const img = new Image();
    img.alt = item.name;
    img.draggable = false;
    img.decoding = 'async';
    img.addEventListener('load', () => {
      onLoad();
      if (!item.thumbReady) ensureThumb(item, item.name, img).catch(() => {});
    }, { once: true });
    img.addEventListener('error', onError, { once: true });
    img.src = url;
    img.decode?.().catch(() => {}); // decode now, while still in the buffer
    el.append(backdrop, img, loader);
  } else {
    const v = document.createElement('video');
    v.preload = 'auto';
    v.muted = state.muted;
    v.volume = state.volume;
    v.loop = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.disablePictureInPicture = true;
    v.addEventListener('loadeddata', onLoad, { once: true });
    v.addEventListener('error', onError, { once: true });
    const sync = () => { if (el === topEl) updateVideoBar(); };
    for (const ev of ['play', 'pause', 'volumechange', 'loadedmetadata', 'loadeddata']) v.addEventListener(ev, sync);
    v.src = url;
    el.video = v;
    const badge = document.createElement('div');
    badge.className = 'kind-badge';
    badge.textContent = 'Video';
    const hint = document.createElement('div');
    hint.className = 'play-hint';
    hint.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
    el.append(v, loader, badge, hint);
  }

  const stamp = document.createElement('div');
  stamp.className = 'stamp';
  el.append(stamp);
  el.stamp = stamp;
  return el;
}

function destroyCard(el) {
  if (el.video) {
    el.video.pause();
    el.video.removeAttribute('src');
    el.video.load(); // releases the decoder and network buffer
  }
  el.remove();
}

// Keep the current file plus the next `buffer` files mounted and loading.
function syncDeck() {
  const wanted = state.queue.slice(0, state.buffer + 1);
  const names = new Set(wanted.map((i) => i.name));
  for (const [name, el] of cards) {
    if (!names.has(name)) { cards.delete(name); destroyCard(el); }
  }
  wanted.forEach((item, i) => {
    let el = cards.get(item.name);
    if (!el) {
      el = createCard(item);
      cards.set(item.name, el);
      deck.append(el);
    }
    el.style.setProperty('--i', Math.min(i, VISIBLE_STACK));
    el.style.zIndex = String(50 - i);
    el.classList.toggle('top', i === 0);
    el.classList.toggle('hidden-buffer', i >= VISIBLE_STACK);
  });
  activateTop();
}

function activateTop() {
  const item = state.queue[0];
  const el = item ? cards.get(item.name) : null;
  if (el !== topEl) {
    topEl?.video?.pause();
    topEl = el;
    if (el?.video) {
      el.video.muted = state.muted;
      el.video.play().catch(() => {});
    }
  }
  updateVideoBar();
}

// Take the top card out of the deck so it can animate away on its own.
function detachTop() {
  const item = state.queue[0];
  const el = item && cards.get(item.name);
  if (!el) return null;
  cards.delete(item.name);
  if (el === topEl) topEl = null;
  return el;
}

// ---------- actions ----------

function commit(dir, folder, from) {
  const item = state.queue[0];
  if (!item) return;
  if (!folder) {
    drag = null;
    if (from && topEl) springBack(topEl);
    toast(`No folder set for ${DIRS[dir].name}. Open settings to pick one.`, { error: true });
    return;
  }
  drag = null;
  clearDragUI();

  const el = detachTop();
  if (el) flyOut(el, dir, from);
  flash(dir);

  state.queue.shift();
  state.done++;
  state.pending++;
  syncDeck();
  updateUI();

  serial(async () => {
    try {
      const r = await api('/api/move', { file: item.name, folder });
      state.history.push({ item, to: r.to, folder, dir });
      actionToast(`Moved to ${folder}`, dir);
    } catch (err) {
      state.done--;
      state.queue.unshift(item);
      syncDeck();
      toast(`Couldn't move ${item.name}: ${err.message}`, { error: true });
    } finally {
      state.pending--;
      updateUI();
    }
  });
}

function undo() {
  if (!state.history.length && !state.pending) { toast('Nothing to undo'); return; }
  serial(async () => {
    const h = state.history.pop();
    if (!h) return;
    try {
      const r = await api('/api/undo', { to: h.to, from: h.item.name });
      const item = { ...h.item, name: r.file };
      state.queue.unshift(item);
      state.done--;
      syncDeck();
      const el = cards.get(item.name);
      if (el) flyIn(el, h.dir);
      actionToast(`Restored from ${h.folder}`, h.dir, false);
    } catch (err) {
      toast(`Undo failed: ${err.message}`, { error: true });
    } finally {
      updateUI();
    }
  });
}

// Send the current file to the back of the queue. With a direction, the card
// flies off that way; without one (the N key) it shrinks away.
function skip(dir, from) {
  if (state.queue.length < 2) {
    drag = null;
    if (from && topEl) { setStamp(topEl, null, 0); springBack(topEl); }
    toast(state.queue.length ? 'This is the last file' : 'Nothing to skip');
    return;
  }
  drag = null;
  clearDragUI();
  const el = detachTop();
  state.queue.push(state.queue.shift());
  if (el && dir) {
    flyOut(el, dir, from);
    flash(dir);
  } else if (el) {
    el.classList.remove('top');
    el.classList.add('dragging');
    el.style.zIndex = '70';
    el.animate(
      [{ transform: getComputedStyle(el).transform, opacity: 1 },
       { transform: 'translateY(60px) scale(.8)', opacity: 0 }],
      { duration: 260, easing: 'ease-in', fill: 'forwards' },
    ).finished.then(() => destroyCard(el));
  }
  syncDeck();
  updateUI();
}

// Bring the file at queue[index] to the top.
function jumpTo(index) {
  if (index > 0 && index < state.queue.length) {
    const [item] = state.queue.splice(index, 1);
    state.queue.unshift(item);
    syncDeck();
    topEl?.animate([{ transform: 'scale(.92)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    updateUI();
  }
  dlgList.close();
}

// ---------- animation ----------

function dragTransform(dx, dy) {
  return `translate(${dx}px, ${dy}px) rotate(${dx * 0.04}deg)`;
}

function flyOut(el, dir, from) {
  const [vx, vy] = DIRS[dir].vec;
  const dist = Math.max(innerWidth, innerHeight) * 1.1;
  const dx = from?.dx ?? 0;
  const dy = from?.dy ?? 0;
  setStamp(el, dir, 1);
  el.classList.remove('top');
  el.classList.add('dragging');
  el.style.zIndex = '70';
  el.style.transform = '';
  el.animate(
    [{ transform: dragTransform(dx, dy), opacity: 1 },
     { transform: `translate(${dx + vx * dist}px, ${dy + vy * dist}px) rotate(${vx * 28}deg)`, opacity: 0.3 }],
    { duration: from ? 300 : 380, easing: 'cubic-bezier(.45, 0, .85, .55)', fill: 'forwards' },
  ).finished.then(() => destroyCard(el));
}

function flyIn(el, dir) {
  const [vx, vy] = DIRS[dir].vec;
  const dist = Math.max(innerWidth, innerHeight) * 0.7;
  el.animate(
    [{ transform: `translate(${vx * dist}px, ${vy * dist}px) rotate(${vx * 20}deg)`, opacity: 0 },
     { transform: 'none', opacity: 1 }],
    { duration: 380, easing: 'cubic-bezier(.2, .8, .2, 1)' },
  );
}

function springBack(el) {
  el.classList.remove('dragging');
  el.style.transition = 'transform .45s cubic-bezier(.3, 1.5, .5, 1)';
  el.style.transform = '';
  el.addEventListener('transitionend', () => { el.style.transition = ''; }, { once: true });
  clearDragUI();
}

function setStamp(el, dir, progress) {
  const s = el.stamp;
  if (!dir) { s.style.opacity = 0; return; }
  if (s.dataset.dir !== dir) {
    s.dataset.dir = dir;
    s.innerHTML = '';
    const g = document.createElement('span');
    g.className = 'glyph';
    g.textContent = DIRS[dir].glyph;
    s.append(g, actionLabel(dir));
  }
  const ready = progress >= 1;
  s.style.opacity = ready ? 1 : Math.max(0, progress - 0.15) * 0.6;
  s.style.scale = ready ? 1 : 0.85 + progress * 0.05;
}

function flash(dir) {
  const zone = document.querySelector(`.zone[data-dir="${dir}"]`);
  zone.classList.add('active');
  setTimeout(() => { if (!drag) zone.classList.remove('active'); }, 320);
  flashEl(document.querySelector(`.pad-btn[data-dir="${dir}"]`));
}

function flashEl(el) {
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 160);
}

// ---------- gestures ----------

// Eight 45° sectors.
function dirFromVector(dx, dy) {
  const a = Math.atan2(-dy, dx) * 180 / Math.PI; // up = 90°, down = -90°
  if (a >= 67.5 && a < 112.5) return 'up';
  if (a >= 22.5 && a < 67.5) return 'upRight';
  if (a >= 112.5 && a < 157.5) return 'upLeft';
  if (a >= -22.5 && a < 22.5) return 'right';
  if (a >= -67.5 && a < -22.5) return 'downRight';
  if (a >= -112.5 && a < -67.5) return 'down';
  if (a >= -157.5 && a < -112.5) return 'downLeft';
  return 'left';
}

function threshold() {
  return Math.max(80, Math.min(deck.clientWidth, deck.clientHeight) * 0.28);
}

function clearDragUI() {
  document.querySelectorAll('.zone.active').forEach((z) => z.classList.remove('active'));
  const next = state.queue[1] && cards.get(state.queue[1].name);
  if (next) { next.style.transform = ''; next.classList.remove('dragging'); }
}

deck.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || drag) return;
  const el = e.target.closest('.card.top');
  if (!el) return;
  el.setPointerCapture(e.pointerId);
  const t = performance.now();
  drag = { el, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, moved: false, samples: [{ x: e.clientX, y: e.clientY, t }], raf: 0 };
  el.classList.add('dragging');
});

deck.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag.dx = e.clientX - drag.x0;
  drag.dy = e.clientY - drag.y0;
  if (!drag.moved && Math.hypot(drag.dx, drag.dy) > TAP_SLOP) drag.moved = true;
  const t = performance.now();
  drag.samples.push({ x: e.clientX, y: e.clientY, t });
  while (drag.samples.length > 2 && t - drag.samples[0].t > 100) drag.samples.shift();
  if (!drag.raf) drag.raf = requestAnimationFrame(renderDrag);
});

function renderDrag() {
  if (!drag) return;
  drag.raf = 0;
  const { el, dx, dy } = drag;
  el.style.transform = dragTransform(dx, dy);
  const dist = Math.hypot(dx, dy);
  const progress = Math.min(1, dist / threshold());
  const dir = dist > 24 ? dirFromVector(dx, dy) : null;
  setStamp(el, dir, progress);
  document.querySelectorAll('.zone').forEach((z) => z.classList.toggle('active', !!dir && progress >= 1 && z.dataset.dir === dir));
  const next = state.queue[1] && cards.get(state.queue[1].name);
  if (next) {
    next.classList.add('dragging');
    next.style.transform = `translateY(${PEEK * (1 - progress)}px) scale(${0.95 + 0.05 * progress})`;
  }
}

function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  cancelAnimationFrame(d.raf);
  if (!d.el.isConnected || !d.el.classList.contains('top')) { drag = null; return; }

  if (!d.moved) {
    drag = null;
    d.el.classList.remove('dragging');
    if (e.type === 'pointerup') togglePlay();
    return;
  }
  const first = d.samples[0];
  const last = d.samples[d.samples.length - 1];
  const dt = Math.max(1, last.t - first.t);
  const vx = (last.x - first.x) / dt;
  const vy = (last.y - first.y) / dt;
  const dist = Math.hypot(d.dx, d.dy);
  const dir = dirFromVector(d.dx, d.dy);
  const fling = Math.hypot(vx, vy) > FLING_SPEED && dist > 40 && dirFromVector(vx, vy) === dir;

  if (e.type === 'pointerup' && (dist >= threshold() || fling)) {
    perform(dir, { dx: d.dx, dy: d.dy });
  } else {
    drag = null;
    setStamp(d.el, null, 0);
    springBack(d.el);
  }
  drag = null;
}

deck.addEventListener('pointerup', endDrag);
deck.addEventListener('pointercancel', endDrag);
deck.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- video ----------

function togglePlay() {
  const v = topEl?.video;
  if (!v) return;
  if (v.paused) v.play().catch(() => {});
  else v.pause();
}

function seek(sec) {
  const v = topEl?.video;
  if (v && Number.isFinite(v.duration)) v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + sec));
}

function toggleMute() {
  state.muted = !state.muted;
  localStorage.setItem('garbanzo.muted', state.muted ? '1' : '0');
  for (const el of cards.values()) if (el.video) el.video.muted = state.muted;
  updateVideoBar();
  toast(state.muted ? 'Sound off' : 'Sound on');
}

// Dragging the volume to zero mutes; dragging it up again unmutes. The last
// non-zero level is kept, so unmuting with M restores it.
function setVolume(val) {
  if (val > 0) {
    state.volume = val;
    localStorage.setItem('garbanzo.volume', String(val));
  }
  if (state.muted !== (val === 0)) {
    state.muted = val === 0;
    localStorage.setItem('garbanzo.muted', state.muted ? '1' : '0');
  }
  for (const el of cards.values()) {
    if (!el.video) continue;
    el.video.volume = state.volume;
    el.video.muted = state.muted;
  }
  updateVideoBar();
}

volume.addEventListener('input', () => setVolume(volume.value / 100));
volume.addEventListener('pointerup', () => volume.blur());
volume.addEventListener('change', () => volume.blur());

// iOS ignores video.volume (only the hardware buttons change it), so hide the slider there.
{
  const probe = document.createElement('video');
  probe.volume = 0.5;
  if (probe.volume !== 0.5) volume.hidden = true;
}

function updateVideoBar() {
  const v = topEl?.video;
  videobar.hidden = !v;
  if (!v) return;
  videobar.classList.toggle('playing', !v.paused);
  videobar.classList.toggle('unmuted', !v.muted);
  volume.value = v.muted ? 0 : Math.round(v.volume * 100);
  topEl.classList.toggle('paused', v.paused && topEl.classList.contains('loaded'));
}

function fmtTime(s) {
  if (!Number.isFinite(s)) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

let scrubbing = false;
scrub.addEventListener('pointerdown', () => { scrubbing = true; });
scrub.addEventListener('pointerup', () => { scrubbing = false; scrub.blur(); });
scrub.addEventListener('input', () => {
  const v = topEl?.video;
  if (v && Number.isFinite(v.duration)) v.currentTime = (scrub.value / 1000) * v.duration;
});

(function tick() {
  const v = topEl?.video;
  if (v) {
    if (!scrubbing && Number.isFinite(v.duration) && v.duration > 0) scrub.value = Math.round((v.currentTime / v.duration) * 1000);
    $('#time').textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration)}`;
  }
  requestAnimationFrame(tick);
})();

// ---------- UI ----------

function renderLabels() {
  for (const dir of DIR_ORDER) {
    const text = actionLabel(dir);
    const unset = isUnset(dir);
    document.querySelectorAll(`.zone[data-dir="${dir}"], .pad-btn[data-dir="${dir}"]`).forEach((el) => {
      el.querySelector('.label').textContent = text;
      el.classList.toggle('unset', unset);
      if (el.classList.contains('pad-btn')) el.title = actionHelp(dir);
    });
  }
  // Labels changed, so cached stamps are stale.
  for (const el of cards.values()) delete el.stamp.dataset.dir;
}

function fmtSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toFixed(i && bytes < 10 ? 1 : 0)} ${units[i]}`;
}

function updateUI() {
  const left = state.queue.length;
  const total = left + state.done;
  $('#count-left').textContent = left;
  $('#count-done').textContent = state.done;
  $('#progress-fill').style.width = total ? `${(state.done / total) * 100}%` : '0%';

  // Grey out pad buttons that can't do anything right now.
  document.querySelectorAll('.pad-btn').forEach((b) => {
    const { type } = actionOf(b.dataset.dir);
    b.disabled = type === 'undo' ? !state.history.length && !state.pending
      : type === 'skip' ? left < 2
      : type === 'move' ? left === 0
      : false;
  });

  const item = state.queue[0];
  const meta = $('#meta');
  meta.textContent = '';
  if (item) {
    const b = document.createElement('b');
    b.textContent = item.name;
    meta.append(b, ` · ${item.kind} · ${fmtSize(item.size)}`);
  }

  const empty = $('#empty');
  empty.hidden = left > 0;
  if (!left) {
    $('#empty-title').textContent = state.done ? 'All sorted' : 'Inbox is empty';
    $('#empty-text').textContent = state.done
      ? `${state.done} file${state.done === 1 ? '' : 's'} sorted this session. Add more files to ${state.root} and rescan.`
      : `Put images or videos directly in ${state.root} and rescan.`;
  }
}

const toastsEl = $('#toasts');

function toast(msg, { error = false, dir = null, action = null, duration = 2600 } = {}) {
  const t = document.createElement('div');
  t.className = 'toast' + (error ? ' error' : '');
  if (dir) t.dataset.dir = dir;
  const sw = document.createElement('span');
  sw.className = 'swatch';
  const m = document.createElement('span');
  m.className = 'msg';
  m.textContent = msg;
  t.append(sw, m);
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => { action.fn(); dismiss(t); });
    t.append(b);
  }
  toastsEl.append(t);
  while (toastsEl.children.length > 3) toastsEl.firstChild.remove();
  t.timer = setTimeout(() => dismiss(t), error ? 5000 : duration);
  return t;
}

function dismiss(t) {
  clearTimeout(t.timer);
  t.classList.add('out');
  setTimeout(() => t.remove(), 200);
}

// One reusable toast for moves, so fast sorting doesn't stack messages.
let lastActionToast = null;
function actionToast(msg, dir, withUndo = true) {
  if (lastActionToast?.isConnected) dismiss(lastActionToast);
  lastActionToast = toast(msg, { dir, action: withUndo ? { label: 'Undo', fn: undo } : null });
}

// ---------- show / hide the bottom controls ----------

function setLegend(show) {
  document.body.classList.toggle('legend-hidden', !show);
  $('#btn-legend').setAttribute('aria-pressed', String(show));
  localStorage.setItem('garbanzo.legend', show ? '1' : '0');
}
const toggleLegend = () => setLegend(document.body.classList.contains('legend-hidden'));
setLegend(localStorage.getItem('garbanzo.legend') !== '0');

// ---------- thumbnail cache ----------
//
// The server can't decode images, so the browser makes each thumbnail once (a
// small JPEG drawn from the image or a video frame) and uploads it. The server
// keeps it under media/.garbanzo/thumbs/, keyed by name + size + mtime, and
// serves it with a forever cache header, so every device reuses it.

const THUMB_SHORT_SIDE = 360;  // enough for a sharp tile on 3× screens
const THUMB_LONG_MAX = 1080;
const THUMB_CONCURRENCY = 2;   // keep memory low on phones
const thumbJobs = new Map();   // thumb key -> Promise<url>
const thumbQueue = [];
let thumbActive = 0;

const thumbUrl = (item) => `/thumbs/${item.thumb}.jpg`;

// Resolves to a URL for the item's thumbnail, making and uploading it if needed.
// `source` is an already-loaded <img> to draw from instead of downloading again.
function ensureThumb(item, rel, source) {
  if (item.thumbReady) return Promise.resolve(thumbUrl(item));
  const key = item.thumb || rel;
  if (thumbJobs.has(key)) return thumbJobs.get(key);
  const job = new Promise((resolve, reject) => thumbQueue.push({ item, rel, source, resolve, reject }));
  const forget = () => thumbJobs.delete(key);
  job.then(forget, forget);
  thumbJobs.set(key, job);
  pumpThumbs();
  return job;
}

function pumpThumbs() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbActive++;
    makeThumb(job).then(job.resolve, job.reject).finally(() => { thumbActive--; pumpThumbs(); });
  }
}

function waitFor(el, ok, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const done = (fn) => (e) => { clearTimeout(t); el.removeEventListener(ok, onOk); el.removeEventListener('error', onErr); fn(e); };
    const onOk = done(resolve);
    const onErr = done(() => reject(new Error('Could not load media')));
    const t = setTimeout(onErr, timeout);
    el.addEventListener(ok, onOk);
    el.addEventListener('error', onErr);
  });
}

async function loadThumbSource(item, rel) {
  if (item.kind === 'image') {
    const img = new Image();
    img.decoding = 'async';
    img.src = mediaUrl(rel);
    await img.decode();
    return img;
  }
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = mediaUrl(rel);
  await waitFor(v, 'loadeddata');
  // A frame a little way in is more telling than the first one.
  const t = Number.isFinite(v.duration) ? Math.min(1, v.duration * 0.1) : 0;
  if (t > 0.05) {
    v.currentTime = t;
    await waitFor(v, 'seeked');
  }
  return v;
}

async function makeThumb({ item, rel, source }) {
  const el = source || await loadThumbSource(item, rel);
  try {
    const w0 = el.naturalWidth || el.videoWidth;
    const h0 = el.naturalHeight || el.videoHeight;
    if (!w0 || !h0) throw new Error('No picture');
    const scale = Math.min(1, THUMB_SHORT_SIDE / Math.min(w0, h0), THUMB_LONG_MAX / Math.max(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#151922'; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
    if (!blob) throw new Error('Could not encode thumbnail');
    try {
      const res = await fetch(`/api/thumb?path=${encodeURIComponent(rel)}`, {
        method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { thumb } = await res.json();
      item.thumb = thumb;
      item.thumbReady = true;
      return thumbUrl(item);
    } catch {
      return URL.createObjectURL(blob); // not cached, but still shown
    }
  } finally {
    if (!source && el.tagName === 'VIDEO') { el.removeAttribute('src'); el.load(); }
  }
}

// ---------- all files list ----------

const dlgList = $('#dlg-list');
const listBody = $('#list-body');
let listTab = 'inbox';

// Tiles start loading (or making) their thumbnail once scrolled near view.
const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    e.target.loadThumb?.();
  }
}, { root: listBody, rootMargin: '400px' });

function openList() {
  renderList();
  if (!dlgList.open) dlgList.showModal();
}

function clearList() {
  thumbObserver.disconnect();
  listBody.querySelectorAll('img[src^="blob:"]').forEach((img) => URL.revokeObjectURL(img.src));
  listBody.innerHTML = '';
}

function makeTile({ item, rel, badge, current, onClick }) {
  const tile = document.createElement(onClick ? 'button' : 'div');
  tile.className = 'tile' + (current ? ' current' : '');
  tile.title = item.name;
  const thumb = document.createElement('div');
  thumb.className = 'thumb pending';
  const img = document.createElement('img');
  img.decoding = 'async';
  img.alt = '';
  img.addEventListener('load', () => thumb.classList.remove('pending'));
  thumb.append(img);

  const fail = () => thumb.classList.replace('pending', 'failed');
  const generate = () => ensureThumb(item, rel).then((url) => { img.src = url; }, fail);
  tile.loadThumb = () => {
    if (!item.thumbReady) return generate();
    // A cached thumbnail can vanish (cache folder deleted): make a new one.
    img.addEventListener('error', () => { item.thumbReady = false; generate(); }, { once: true });
    img.src = thumbUrl(item);
  };
  thumbObserver.observe(tile);

  if (item.kind === 'video') {
    const mark = document.createElement('span');
    mark.className = 'vid-mark';
    mark.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
    thumb.append(mark);
  }
  if (badge) {
    const b = document.createElement('span');
    b.className = 'badge' + (badge.cls ? ` ${badge.cls}` : '');
    if (badge.dir) b.dataset.dir = badge.dir;
    b.textContent = badge.text;
    thumb.append(b);
  }
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = item.name;
  tile.append(thumb, name);
  if (onClick) tile.addEventListener('click', onClick);
  return tile;
}

function renderList() {
  clearList();
  $('#tab-inbox-count').textContent = state.queue.length;
  $('#tab-sorted-count').textContent = state.history.length;
  document.querySelectorAll('.list-tabs .tab').forEach((t) => {
    const active = t.dataset.tab === listTab;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  });

  const tiles = listTab === 'inbox'
    ? state.queue.map((item, i) => ({
        item, rel: item.name, current: i === 0,
        badge: i === 0 ? { text: 'Now', cls: 'now' } : null,
        onClick: () => jumpTo(i),
      }))
    : state.history.slice().reverse().map((h) => ({
        item: h.item, rel: h.to, badge: { text: `${DIRS[h.dir].glyph} ${h.folder}`, dir: h.dir },
      }));

  if (!tiles.length) {
    const p = document.createElement('p');
    p.className = 'list-empty';
    p.textContent = listTab === 'inbox' ? 'The inbox is empty.' : 'Nothing sorted yet this session.';
    listBody.append(p);
    return;
  }
  const grid = document.createElement('div');
  grid.className = 'tiles';
  for (const t of tiles) grid.append(makeTile(t));
  listBody.append(grid);
  listBody.scrollTop = 0;
}

document.querySelectorAll('.list-tabs .tab').forEach((t) => t.addEventListener('click', () => {
  listTab = t.dataset.tab;
  renderList();
}));
$('#btn-list-close').addEventListener('click', () => dlgList.close());
dlgList.addEventListener('close', clearList);
// Click on the backdrop closes the list.
dlgList.addEventListener('click', (e) => { if (e.target === dlgList) dlgList.close(); });

// ---------- help ----------

function openHelp() {
  const dl = $('#help-dirs');
  dl.innerHTML = '';
  for (const dir of DIR_ORDER) {
    const dt = document.createElement('dt');
    for (const k of DIRS[dir].keys) {
      const kbd = document.createElement('kbd');
      kbd.textContent = k;
      dt.append(kbd, ' ');
    }
    const dd = document.createElement('dd');
    dd.dataset.dir = dir;
    dd.textContent = `${DIRS[dir].glyph}  ${actionHelp(dir)}`;
    dl.append(dt, dd);
  }
  $('#dlg-help').showModal();
}

// ---------- settings ----------

const dlgSettings = $('#dlg-settings');
const settingsForm = $('#settings-form');
const field = (name) => settingsForm.elements.namedItem(name);

function openSettings() {
  $('#root-path').textContent = state.root;
  const grid = $('#dir-grid');
  grid.innerHTML = '';
  for (const dir of DIR_ORDER) {
    const { type, folder } = actionOf(dir);
    const box = document.createElement('div');
    box.className = 'dir-field';
    box.dataset.dir = dir;
    const cap = document.createElement('span');
    cap.textContent = `${DIRS[dir].glyph} ${DIRS[dir].name}`;
    const select = document.createElement('select');
    select.name = `action-${dir}`;
    select.setAttribute('aria-label', `${DIRS[dir].name} action`);
    for (const [value, a] of Object.entries(ACTIONS)) select.add(new Option(a.label, value, false, value === type));
    const input = document.createElement('input');
    input.type = 'text';
    input.name = `folder-${dir}`;
    input.value = folder;
    input.placeholder = 'Folder name';
    input.setAttribute('aria-label', `${DIRS[dir].name} folder`);
    input.autocomplete = 'off';
    input.hidden = type !== 'move';
    select.addEventListener('change', () => {
      input.hidden = select.value !== 'move';
      if (!input.hidden && !input.value) input.focus();
    });
    box.append(cap, select, input);
    grid.append(box);
  }
  field('order').value = state.config.order || 'name';
  field('buffer').value = String(state.buffer);
  if (field('buffer').value !== String(state.buffer)) field('buffer').value = '4';
  dlgSettings.showModal();
}

$('#btn-cancel').addEventListener('click', () => dlgSettings.close());

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const actions = {};
  const folders = {};
  for (const dir of DIR_ORDER) {
    actions[dir] = field(`action-${dir}`).value;
    folders[dir] = field(`folder-${dir}`).value.trim();
    if (actions[dir] === 'move' && !folders[dir]) {
      field(`folder-${dir}`).focus();
      toast(`Pick a folder for ${DIRS[dir].name}`, { error: true });
      return;
    }
  }
  const order = field('order').value;
  const orderChanged = order !== state.config.order;
  try {
    state.config = await api('/api/config', { actions, folders, order }, 'PUT');
  } catch (err) {
    toast(`Couldn't save: ${err.message}`, { error: true });
    return;
  }
  state.buffer = Number(field('buffer').value);
  localStorage.setItem('garbanzo.buffer', String(state.buffer));
  dlgSettings.close();
  renderLabels();
  if (orderChanged) serial(load);
  else { syncDeck(); updateUI(); }
  toast('Settings saved');
});

// ---------- wiring ----------

document.querySelectorAll('.pad-btn').forEach((b) => b.addEventListener('click', () => perform(b.dataset.dir)));
$('#btn-play').addEventListener('click', togglePlay);
$('#btn-mute').addEventListener('click', toggleMute);
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-help').addEventListener('click', openHelp);
$('#btn-list').addEventListener('click', openList);
$('#btn-legend').addEventListener('click', toggleLegend);
$('#btn-hide-pad').addEventListener('click', () => setLegend(false));
$('#btn-reload').addEventListener('click', refresh);
$('#btn-empty-reload').addEventListener('click', refresh);

// Mouse clicks shouldn't leave focus on buttons, or Space would press them again.
document.querySelectorAll('.controls button, .infobar button, .top-actions button')
  .forEach((b) => b.addEventListener('mousedown', (e) => e.preventDefault()));

document.addEventListener('keydown', (e) => {
  // The list closes with the same keys that open it.
  if (dlgList.open && !e.repeat && (e.code === 'KeyF' || actionOf(KEYMAP[e.code]).type === 'list')) {
    e.preventDefault();
    dlgList.close();
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  if (e.target.matches('input[type="text"], select, textarea')) return;
  if (e.metaKey || e.altKey) return;
  if (e.ctrlKey) {
    if (e.code === 'KeyZ') { e.preventDefault(); undo(); }
    return;
  }
  const dir = KEYMAP[e.code];
  if (dir) {
    e.preventDefault();
    if (!e.repeat) perform(dir);
    return;
  }
  if (e.key === '?') { openHelp(); return; }
  const actions = {
    Backspace: undo, KeyN: () => skip(), KeyF: openList, KeyH: toggleLegend,
    Space: togglePlay, KeyM: toggleMute,
    KeyJ: () => seek(-5), KeyL: () => seek(5), KeyR: refresh,
  };
  const fn = actions[e.code];
  if (fn) {
    e.preventDefault();
    if (!e.repeat || e.code === 'KeyJ' || e.code === 'KeyL') fn();
  }
});

load();
