// Ubiquitous Garbanzo desktop app (Windows build).
//
// A single window, no web server. The UI in public/ is loaded from the private
// garbanzo://app/ scheme, and every request it makes (/api/*, /media/*,
// /thumbs/*) is answered in-process by lib/core.js, the same code the web
// server uses. Nothing listens on a network port.

'use strict';

const { app, BrowserWindow, protocol, dialog, Menu, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createCore, HttpError } = require('../lib/core');

const SCHEME = 'garbanzo';
const ORIGIN = `${SCHEME}://app`;
const APP_NAME = 'Ubiquitous Garbanzo';

// Must run before the app is ready. `stream` lets <video> make range requests.
protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

if (!app.requestSingleInstanceLock()) app.quit();

let core = null;
let win = null;

// ---------- settings (remembered folder and window size) ----------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2));
}

// ---------- media folder ----------

async function pickFolder(parent) {
  const result = await dialog.showOpenDialog(parent || undefined, {
    title: 'Choose the folder to sort',
    buttonLabel: 'Sort this folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
}

function useFolder(dir) {
  core = createCore(dir);
  saveSettings({ mediaDir: core.root });
  if (win) {
    win.setTitle(`${path.basename(core.root) || core.root} · ${APP_NAME}`);
    win.loadURL(`${ORIGIN}/`);
  }
}

async function changeFolder() {
  const dir = await pickFolder(win);
  if (dir) useFolder(dir);
}

// ---------- garbanzo:// → lib/core.js ----------

function registerProtocol() {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || !core) return new Response('Not found', { status: 404 });
    const answer = await core.handle({
      method: request.method,
      pathname: url.pathname,
      searchParams: url.searchParams,
      headers: { range: request.headers.get('range') || undefined },
      readBody: async (limit) => {
        const body = Buffer.from(await request.arrayBuffer());
        if (body.length > limit) throw new HttpError(413, 'Body too large');
        return body;
      },
    });
    const body = answer.body instanceof Readable ? Readable.toWeb(answer.body) : answer.body;
    return new Response(body, { status: answer.status, headers: answer.headers });
  });
}

// ---------- window & menu ----------

function createWindow() {
  const { bounds, maximized } = loadSettings();
  win = new BrowserWindow({
    width: bounds?.width || 1100,
    height: bounds?.height || 860,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 380,
    minHeight: 560,
    show: false,
    backgroundColor: '#0d0f14',
    icon: path.join(__dirname, '..', 'public', 'icon-512.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  if (maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (e) => e.preventDefault()); // keep the folder name in the title
  win.on('close', () => saveSettings({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }));
  win.on('closed', () => { win = null; });

  // Stay on the app: links to the web open in the default browser instead.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN)) e.preventDefault(); });

  win.setTitle(`${path.basename(core.root) || core.root} · ${APP_NAME}`);
  win.loadURL(`${ORIGIN}/`);
}

function clickInPage(selector) {
  win?.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.click()`);
}

function buildMenu() {
  return Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: changeFolder },
        { label: 'Show Folder in Explorer', accelerator: 'CmdOrCtrl+E', click: () => core && shell.openPath(core.root) },
        { type: 'separator' },
        { label: 'Swipe Actions && Settings…', accelerator: 'CmdOrCtrl+,', click: () => clickInPage('#btn-settings') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: '&View',
      submenu: [
        { label: 'All Files', click: () => clickInPage('#btn-list') },
        { label: 'Show/Hide Controls', click: () => clickInPage('#btn-legend') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: 'Keyboard Shortcuts', accelerator: 'F1', click: () => clickInPage('#btn-help') },
        {
          label: `About ${APP_NAME}`,
          click: () => dialog.showMessageBox(win, {
            title: `About ${APP_NAME}`,
            message: APP_NAME,
            detail: `Version ${app.getVersion()}\nSort images and videos into folders by swiping.\n\nSorting: ${core?.root ?? '(no folder)'}`,
            icon: path.join(__dirname, '..', 'public', 'icon-512.png'),
          }),
        },
      ],
    },
  ]);
}

// ---------- startup ----------

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  registerProtocol();
  Menu.setApplicationMenu(buildMenu());

  let dir = loadSettings().mediaDir;
  if (!dir || !fs.existsSync(dir)) dir = await pickFolder(null);
  if (!dir) { app.quit(); return; }
  useFolder(dir);
  createWindow();
});
