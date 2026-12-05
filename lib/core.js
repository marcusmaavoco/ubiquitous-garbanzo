// Ubiquitous Garbanzo core: everything the app does with the media folder.
//
// Transport-agnostic, so the web server (server.js) and the Windows desktop app
// (electron/main.js) share it. A request is
//   { method, pathname, searchParams, headers: { range }, readBody(limit) -> Promise<Buffer> }
// and the answer is { status, headers, body } where body is a Buffer, a string,
// a Node Readable stream or null.

'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};
const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
};
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon',
};

// What each swipe direction does: move to its folder, skip, undo, list all files, rescan, or nothing.
const ACTIONS = ['move', 'skip', 'undo', 'list', 'refresh', 'none'];
const DEFAULT_CONFIG = {
  actions: { upLeft: 'move', up: 'skip', upRight: 'move', left: 'move', right: 'move', downLeft: 'list', down: 'undo', downRight: 'refresh' },
  folders: { upLeft: 'Family', up: 'Favorites', upRight: 'Work', left: 'Trash', right: 'Keep', downLeft: '', down: '', downRight: '' },
  order: 'name',
};
const DIRECTIONS = Object.keys(DEFAULT_CONFIG.actions);
const THUMB_MAX_BYTES = 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function mediaKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_TYPES[ext]) return 'image';
  if (VIDEO_TYPES[ext]) return 'video';
  return null;
}

function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  return IMAGE_TYPES[ext] || VIDEO_TYPES[ext] || 'application/octet-stream';
}

// A single path segment: no separators, not hidden.
function safeFileName(name) {
  if (typeof name !== 'string' || !name || name !== path.basename(name) || name.startsWith('.') || /[\\/]/.test(name)) {
    throw new HttpError(400, 'Invalid file name');
  }
  return name;
}

// A folder under the root. Nested paths like "a/b" are allowed, but every
// segment must be a plain name.
function safeFolderName(name) {
  if (typeof name !== 'string') throw new HttpError(400, 'Invalid folder name');
  const parts = name.trim().split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..' || p.startsWith('.'))) {
    throw new HttpError(400, 'Invalid folder name');
  }
  return parts.join('/');
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function uniqueDest(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let i = 1; await exists(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`);
  return candidate;
}

async function moveFile(src, dest) {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    await fsp.unlink(src);
  }
}

function thumbKey(name, st) {
  return crypto.createHash('sha1').update(`${name}\0${st.size}\0${Math.floor(st.mtimeMs)}`).digest('hex');
}

const json = (status, data) => ({
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(data),
});

function createCore(rootDir, { publicDir = PUBLIC_DIR } = {}) {
  const ROOT = path.resolve(rootDir);
  const CONFIG_FILE = path.join(ROOT, '.garbanzo.json');
  // Thumbnails made by the browser, named after the file's name, size and mtime,
  // so they stay valid when a file is moved into a folder.
  const THUMB_DIR = path.join(ROOT, '.garbanzo', 'thumbs');

  // Resolve a relative path and make sure it stays inside ROOT.
  function inRoot(rel) {
    const abs = path.resolve(ROOT, rel);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw new HttpError(400, 'Path escapes media folder');
    return abs;
  }

  // A media file given as path segments relative to ROOT.
  function resolveMedia(segments) {
    segments.forEach(safeFileName);
    const name = segments[segments.length - 1];
    if (!mediaKind(name)) throw new HttpError(404, 'Not a media file');
    return { name, file: inRoot(segments.join('/')) };
  }

  async function readConfig() {
    try {
      const saved = JSON.parse(await fsp.readFile(CONFIG_FILE, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...saved,
        actions: { ...DEFAULT_CONFIG.actions, ...(saved.actions || {}) },
        folders: { ...DEFAULT_CONFIG.folders, ...(saved.folders || {}) },
      };
    } catch {
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  async function readJson(req) {
    const raw = await req.readBody(64 * 1024);
    try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); }
  }

  async function cachedThumbs() {
    try {
      return new Set((await fsp.readdir(THUMB_DIR)).filter((f) => f.endsWith('.jpg')).map((f) => f.slice(0, -4)));
    } catch {
      return new Set();
    }
  }

  // ---------- API ----------

  async function listState() {
    const entries = await fsp.readdir(ROOT, { withFileTypes: true });
    const thumbs = await cachedThumbs();
    const folders = [];
    const files = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) folders.push(e.name);
      else if (e.isFile()) {
        const kind = mediaKind(e.name);
        if (!kind) continue;
        const st = await fsp.stat(path.join(ROOT, e.name));
        const thumb = thumbKey(e.name, st);
        files.push({ name: e.name, kind, size: st.size, mtime: st.mtimeMs, thumb, thumbReady: thumbs.has(thumb) });
      }
    }
    const config = await readConfig();
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    if (config.order === 'newest') files.sort((a, b) => b.mtime - a.mtime);
    else if (config.order === 'oldest') files.sort((a, b) => a.mtime - b.mtime);
    else files.sort((a, b) => collator.compare(a.name, b.name));
    folders.sort(collator.compare);
    return { root: ROOT, folders, files, config, directions: DIRECTIONS };
  }

  async function move(body) {
    const file = safeFileName(body.file);
    const folder = safeFolderName(body.folder);
    const src = inRoot(file);
    const dir = inRoot(folder);
    if (!(await exists(src))) throw new HttpError(404, `${file} is no longer in the inbox`);
    await fsp.mkdir(dir, { recursive: true });
    const dest = await uniqueDest(dir, file);
    await moveFile(src, dest);
    return { file, from: file, to: path.relative(ROOT, dest).split(path.sep).join('/') };
  }

  async function undo(body) {
    const to = inRoot(String(body.to || ''));
    const from = safeFileName(body.from);
    if (to === ROOT || !(await exists(to))) throw new HttpError(404, 'Moved file not found');
    const dest = await uniqueDest(ROOT, from);
    await moveFile(to, dest);
    return { file: path.basename(dest) };
  }

  async function saveConfig(body) {
    const next = await readConfig();
    if (body.actions && typeof body.actions === 'object') {
      for (const dir of DIRECTIONS) {
        if (!(dir in body.actions)) continue;
        if (!ACTIONS.includes(body.actions[dir])) throw new HttpError(400, `Unknown action for ${dir}`);
        next.actions[dir] = body.actions[dir];
      }
    }
    if (body.folders && typeof body.folders === 'object') {
      for (const dir of DIRECTIONS) {
        if (!(dir in body.folders)) continue;
        const v = body.folders[dir];
        next.folders[dir] = v == null || String(v).trim() === '' ? '' : safeFolderName(v); // '' = direction unused
      }
    }
    if (['name', 'newest', 'oldest'].includes(body.order)) next.order = body.order;
    await fsp.writeFile(CONFIG_FILE, JSON.stringify(next, null, 2));
    return next;
  }

  async function putThumb(req, rel) {
    if (!rel) throw new HttpError(400, 'Missing path');
    const { name, file } = resolveMedia(rel.split('/'));
    let st;
    try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'Not found'); }
    const data = await req.readBody(THUMB_MAX_BYTES);
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) throw new HttpError(415, 'Thumbnail must be a JPEG');
    const key = thumbKey(name, st);
    await fsp.mkdir(THUMB_DIR, { recursive: true });
    const tmp = path.join(THUMB_DIR, `.${key}.${process.pid}.${Date.now()}.tmp`);
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, path.join(THUMB_DIR, `${key}.jpg`)); // atomic: readers never see half a file
    return { thumb: key };
  }

  // ---------- files ----------

  async function thumbFile(fileName) {
    if (!/^[0-9a-f]{40}\.jpg$/.test(fileName)) throw new HttpError(404, 'Not found');
    let data;
    try { data = await fsp.readFile(path.join(THUMB_DIR, fileName)); } catch { throw new HttpError(404, 'Not found'); }
    // The name is a content key, so the browser may keep it forever.
    return { status: 200, headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(data.length), 'Cache-Control': 'private, max-age=31536000, immutable' }, body: data };
  }

  // rawPath is a /-separated path relative to ROOT, each segment URL-encoded.
  async function mediaFile(req, rawPath) {
    let segments;
    try { segments = rawPath.split('/').map(decodeURIComponent); } catch { throw new HttpError(400, 'Bad file name encoding'); }
    const { name, file } = resolveMedia(segments);
    let st;
    try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'Not found'); }

    const headers = {
      'Content-Type': mimeFor(name),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=600',
      'Last-Modified': st.mtime.toUTCString(),
    };
    const head = req.method === 'HEAD';
    const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range) {
      let start = range[1] === '' ? null : Number(range[1]);
      let end = range[2] === '' ? null : Number(range[2]);
      if (start === null) { start = Math.max(0, st.size - end); end = st.size - 1; } // suffix range
      if (end === null || end >= st.size) end = st.size - 1;
      if (start > end || start >= st.size) return { status: 416, headers: { 'Content-Range': `bytes */${st.size}` }, body: null };
      return {
        status: 206,
        headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) },
        body: head ? null : fs.createReadStream(file, { start, end }),
      };
    }
    return { status: 200, headers: { ...headers, 'Content-Length': String(st.size) }, body: head ? null : fs.createReadStream(file) };
  }

  async function staticFile(urlPath) {
    let rel;
    try { rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1)); } catch { throw new HttpError(400, 'Bad path'); }
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) throw new HttpError(404, 'Not found');
    let data;
    try { data = await fsp.readFile(file); } catch { throw new HttpError(404, 'Not found'); }
    return { status: 200, headers: { 'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }, body: data };
  }

  // ---------- router ----------

  async function handle(req) {
    const { method, pathname } = req;
    try {
      if (pathname === '/healthz') return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'ok' };
      if (pathname === '/api/state' && method === 'GET') return json(200, await listState());
      if (pathname === '/api/move' && method === 'POST') return json(200, await move(await readJson(req)));
      if (pathname === '/api/undo' && method === 'POST') return json(200, await undo(await readJson(req)));
      if (pathname === '/api/config' && method === 'PUT') return json(200, await saveConfig(await readJson(req)));
      if (pathname === '/api/thumb' && method === 'PUT') return json(200, await putThumb(req, req.searchParams.get('path')));
      if (pathname.startsWith('/thumbs/') && method === 'GET') return await thumbFile(pathname.slice('/thumbs/'.length));
      if (pathname.startsWith('/media/') && (method === 'GET' || method === 'HEAD')) return await mediaFile(req, pathname.slice('/media/'.length));
      if (method === 'GET') return await staticFile(pathname);
      throw new HttpError(405, 'Method not allowed');
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      return json(status, { error: status === 500 ? 'Server error' : err.message });
    }
  }

  fs.mkdirSync(ROOT, { recursive: true });
  return { root: ROOT, handle };
}

module.exports = { createCore, HttpError };
