// =====================================================================
//  Volt Studio - main process
//  Handles windows, files, compiling, uploading and the serial port.
//  The page itself (editor, buttons) lives in renderer/.
// =====================================================================

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const volt = require('./compiler/volt.js');
const { MicroPythonUploader } = require('./lib/micropython.js');
const pluginsLib = require('./lib/plugins.js');
const projectFiles = require('./lib/project-files.js');
const aiAssistant = require('./ai/assistant.js');
const webAccess = require('./lib/web-access.js');
const toVolt = require('./lib/to-volt.js');

let SerialPort = null;
try { ({ SerialPort } = require('serialport')); } catch (e) { console.error('serialport not available:', e.message); }

let win = null;
let dirty = false;           // does the editor have unsaved changes?
let monitor = null;          // open serial monitor port
let monitorInfo = null;      // { port, baud }
let busy = false;            // an upload is running

// ---------------------------------------------------------------------
//  Settings (saved in the app's data folder)
// ---------------------------------------------------------------------
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
let settings = { arduinoCli: '', board: 'arduino:avr:uno', port: '', lastFile: '', fontSize: 15, baud: 9600, pixabayApiKey: '', joltWebSearchEnabled: true, arcUserName: '', arcOnboarded: false };
try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile, 'utf8'))); } catch { /* first run */ }
// The AI tab and its Gemini/Anthropic keys were removed; an old
// settings.json may still carry those fields, but they're dead weight now.
delete settings.geminiApiKey;
delete settings.geminiModel;
delete settings.anthropicApiKey;
delete settings.anthropicModel;
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  } catch (e) { console.error('Could not save settings', e); }
}

const send = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };
const log = (text, kind = 'info') => send('console', { text, kind });

// ---------------------------------------------------------------------
//  Plugins / addons
// ---------------------------------------------------------------------
const bundledPluginsDir = path.join(__dirname, 'plugins');
const userPluginsDir = path.join(app.getPath('userData'), 'plugins');
let plugins = [];

function rescanPlugins() {
  fs.mkdirSync(userPluginsDir, { recursive: true });
  plugins = pluginsLib.scanPlugins(bundledPluginsDir, userPluginsDir);
  pluginsLib.loadTargetPlugins(plugins, volt, log);
  return plugins;
}

// ---------------------------------------------------------------------
//  Window and menu
// ---------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1340,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#14161c',
    title: 'Volt Studio',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Wait until the page has its console listener attached, so any
  // "loaded addon" / "addon failed" messages actually reach it instead of
  // being sent into a page that isn't listening yet.
  win.webContents.once('did-finish-load', () => rescanPlugins());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Links in the reference docs open in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  // Ask before closing with unsaved changes
  win.on('close', (e) => {
    if (!dirty) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Close without saving', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Unsaved changes',
      message: 'Your Volt file has unsaved changes. Close anyway?',
    });
    if (choice === 1) e.preventDefault();
  });

  buildMenu();
}

function buildMenu() {
  const cmd = (name) => () => send('menu', name);
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New', accelerator: 'CmdOrCtrl+N', click: cmd('new') },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: cmd('open') },
        { label: 'Open Project Folder…', click: cmd('openProject') },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: cmd('save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: cmd('saveAs') },
        { type: 'separator' },
        { label: 'Open Output Folder', click: cmd('openOutput') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find', accelerator: 'CmdOrCtrl+F', click: cmd('find') },
        { label: 'Find in Project…', accelerator: 'CmdOrCtrl+Shift+F', click: cmd('findInProject') },
        { label: 'Go to File…', accelerator: 'CmdOrCtrl+P', click: cmd('quickOpen') },
        { label: 'Go to Symbol…', accelerator: 'CmdOrCtrl+Shift+O', click: cmd('gotoSymbol') },
        { label: 'Go to Definition', accelerator: 'F12', click: cmd('gotoDefinition') },
        { label: 'Toggle Comment', accelerator: 'CmdOrCtrl+/', click: cmd('comment') },
      ],
    },
    {
      label: 'Sketch',
      submenu: [
        { label: 'Compile', accelerator: 'CmdOrCtrl+R', click: cmd('compile') },
        { label: 'Upload / Run / Preview', accelerator: 'CmdOrCtrl+U', click: cmd('upload') },
        { label: 'Run', accelerator: 'F5', click: cmd('upload') },
        { type: 'separator' },
        { label: 'Debug', accelerator: 'F6', click: cmd('debug') },
        { label: 'Continue', accelerator: 'F8', click: cmd('debugContinue') },
        { label: 'Step Over', accelerator: 'F10', click: cmd('debugOver') },
        { label: 'Step Into', accelerator: 'F11', click: cmd('debugInto') },
        { label: 'Step Out', accelerator: 'Shift+F11', click: cmd('debugOut') },
        { label: 'Toggle Breakpoint', accelerator: 'F9', click: cmd('toggleBreakpoint') },
        { type: 'separator' },
        { label: 'Stop', accelerator: 'Shift+F5', click: cmd('stop') },
        { label: 'Open Page in Browser', click: cmd('openInBrowser') },
        { type: 'separator' },
        {
          label: 'Language',
          submenu: [
            { label: 'Arduino C++', click: cmd('target:cpp') },
            { label: 'MicroPython (ESP32 / Pico)', click: cmd('target:micropython') },
            { type: 'separator' },
            { label: 'Python', click: cmd('target:python') },
            { label: 'Ruby', click: cmd('target:ruby') },
            { label: 'JavaScript', click: cmd('target:js') },
            { label: 'HTML page', click: cmd('target:html') },
          ],
        },
      ],
    },
    {
      label: 'Tools',
      submenu: [
        { label: 'Volt Reference', accelerator: 'F1', click: cmd('reference') },
        { label: 'Examples', click: cmd('examples') },
        { label: 'Library (Addons)', click: cmd('library') },
        { type: 'separator' },
        { label: 'Serial Monitor', accelerator: 'CmdOrCtrl+Shift+M', click: cmd('monitor') },
        { label: 'Refresh Ports', click: cmd('refreshPorts') },
        { type: 'separator' },
        { label: 'Install Board Support for Selected Board', click: cmd('installCore') },
        { label: 'Install Servo Library', click: cmd('installServo') },
        { label: 'Upload Setup Check…', click: cmd('toolsCheck') },
        { label: 'Choose arduino-cli Location…', click: cmd('chooseCli') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Bigger Text', accelerator: 'CmdOrCtrl+=', click: cmd('zoomIn') },
        { label: 'Smaller Text', accelerator: 'CmdOrCtrl+-', click: cmd('zoomOut') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { role: 'togglefullscreen', accelerator: 'CmdOrCtrl+Shift+F11' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'About Volt Studio', click: cmd('about') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Opening a .volt file by double-clicking it passes the path on the command line
const voltFileFromArgs = (argv) => argv.slice(1).find((a) => /\.volt$/i.test(a) && fs.existsSync(a)) || null;
let startupFile = voltFileFromArgs(process.argv);

// Only one Volt Studio window; double-clicking another file sends it to the open one
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    const file = voltFileFromArgs(argv);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (file) send('open-path', file);
    }
  });
  app.whenReady().then(createWindow);
}
app.on('window-all-closed', () => {
  closeMonitor();
  app.quit();
});

// ---------------------------------------------------------------------
//  Files
// ---------------------------------------------------------------------
const VOLT_FILTER = [{ name: 'Volt programs', extensions: ['volt'] }, { name: 'All files', extensions: ['*'] }];
const approvedProjectRoots = new Set();
function approveProjectRoot(root) { const real = projectFiles.rootPath(root); approvedProjectRoots.add(real); return real; }
function requireProjectRoot(root) {
  const real = projectFiles.rootPath(root);
  if (!approvedProjectRoots.has(real)) throw new Error('Open this project folder in Volt Studio first.');
  return real;
}

function readVolt(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const projectRoot = approveProjectRoot(path.dirname(filePath));
  settings.lastFile = filePath;
  saveSettings();
  return { path: filePath, content, projectRoot };
}

ipcMain.handle('file:open', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: VOLT_FILTER });
  if (r.canceled || !r.filePaths[0]) return null;
  return readVolt(r.filePaths[0]);
});

ipcMain.handle('file:openPath', (e, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return readVolt(filePath);
});

ipcMain.handle('file:lastFile', () => {
  if (startupFile) { const f = startupFile; startupFile = null; return readVolt(f); }
  if (settings.lastFile && fs.existsSync(settings.lastFile)) return readVolt(settings.lastFile);
  return null;
});

ipcMain.handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  try { const project = projectFiles.openProject(r.filePaths[0]); project.root = approveProjectRoot(project.root); return project; }
  catch (err) { return { error: err.message }; }
});
ipcMain.handle('project:list', (e, { root }) => projectFiles.listVoltFiles(requireProjectRoot(root)));
ipcMain.handle('project:readScript', (e, { root, file }) => projectFiles.readVoltFile(requireProjectRoot(root), file));
ipcMain.handle('project:writeScript', (e, { root, file, content }) => projectFiles.writeVoltFile(requireProjectRoot(root), file, content));
ipcMain.handle('project:renameScript', (e, { root, from, to }) => {
  try { return { ok: true, ...projectFiles.renameVoltFile(requireProjectRoot(root), from, to) }; } catch (err) { return { ok: false, error: err.message }; }
});
// Deleting from the project tree moves the file to the OS trash / Recycle
// Bin, never a permanent delete.
ipcMain.handle('project:trashScript', async (e, { root, file }) => {
  try { await shell.trashItem(projectFiles.voltFullPath(requireProjectRoot(root), file)); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('project:revealScript', (e, { root, file }) => {
  try { shell.showItemInFolder(projectFiles.voltFullPath(requireProjectRoot(root), file)); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('project:search', (e, { root, query, opts }) => {
  try { return { ok: true, ...projectFiles.searchVoltFiles(requireProjectRoot(root), query, opts) }; } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('project:createScript', (e, { root, file, content }) => projectFiles.writeVoltFile(requireProjectRoot(root), file, content, true));
 
// One shared, versioned database for every visual game-authoring panel.
// It lives beside the game's .volt entry file and is autosaved by panels.
const GAME_DATA_FILE = 'volt-game-data.json';
const EMPTY_GAME_DATA = Object.freeze({
  schema: 'volt-game-project', version: 1,
  abilities: [], items: [], equipment: [], npcs: [], quests: [], skills: [],
  aiGraphs: [], lootTables: [],
  stats: { health: 100, mana: 100, stamina: 100, attack: 10, defence: 5, speed: 100 },
  effects: [], saveFields: [], checkpoints: [], triggers: [], hud: []
});
ipcMain.handle('project:readGameData', (e, { root }) => {
  const dir = requireProjectRoot(root), file = path.join(dir, GAME_DATA_FILE);
  if (!fs.existsSync(file)) return JSON.parse(JSON.stringify(EMPTY_GAME_DATA));
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored || stored.schema !== 'volt-game-project') throw new Error('Invalid game data schema.');
    // Forward-compatible defaults: projects created by older editor builds
    // gain new collections without losing any records they already contain.
    const data = Object.assign({}, EMPTY_GAME_DATA, stored);
    for (const key of ['abilities','items','equipment','npcs','quests','skills','aiGraphs','lootTables','effects','saveFields','checkpoints','triggers','hud']) {
      if (!Array.isArray(data[key])) data[key] = [];
    }
    data.stats = Object.assign({}, EMPTY_GAME_DATA.stats, stored.stats || {});
    if (!data.npcs.length && Array.isArray(stored.enemies)) data.npcs = stored.enemies;
    return data;
  } catch (err) { throw new Error('Could not read game data: ' + err.message); }
});
ipcMain.handle('project:writeGameData', (e, { root, data }) => {
  const dir = requireProjectRoot(root);
  if (!data || data.schema !== 'volt-game-project' || !Number.isInteger(data.version) || data.version < 1) throw new Error('Invalid game project data.');
  const json = JSON.stringify(data, null, 2);
  if (json.length > 8 * 1024 * 1024) throw new Error('Game data is too large (8 MB limit).');
  const target = path.join(dir, GAME_DATA_FILE), temp = target + '.tmp';
  fs.writeFileSync(temp, json, 'utf8');
  fs.renameSync(temp, target);
  return { saved: true, file: GAME_DATA_FILE, bytes: Buffer.byteLength(json, 'utf8') };
});
ipcMain.handle('project:listAssets', (e, { root }) => projectFiles.listProjectAssets(requireProjectRoot(root)));
ipcMain.handle('project:readAsset', (e, { root, file }) => projectFiles.readProjectAsset(requireProjectRoot(root), file));
ipcMain.handle('project:importAssets', async (e, { root }) => {
  const selected = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Volt assets', extensions: ['glb', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'wav', 'mp3', 'ogg', 'm4a', 'mp4', 'webm', 'ogv'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (selected.canceled) return null;
  try { return projectFiles.importProjectAssets(requireProjectRoot(root), selected.filePaths); }
  catch (err) { return { error: err.message }; }
});
// A sandboxed panel (World Studio's model import, a UI editor's image
// import) already has the file's bytes in memory via its own file picker -
// it has no filesystem access to hand importProjectAssets a real path, so
// this takes the bytes directly instead.
ipcMain.handle('project:importAssetBytes', (e, { root, name, base64 }) => {
  try { return { ok: true, ...projectFiles.importAssetBytes(requireProjectRoot(root), name, base64) }; }
  catch (err) { return { ok: false, error: err.message }; }
});

// UI Maker's "Save & open .html": write the page into the project and,
// if asked, open that exact file (and only that file) in the default browser.
ipcMain.handle('project:savePage', async (e, { root, name, content, open }) => {
  try {
    const res = projectFiles.writeProjectPage(requireProjectRoot(root), name, content);
    if (open) { const err = await shell.openPath(res.full); if (err) return { ok: true, file: res.file, openError: err }; }
    return { ok: true, file: res.file };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('file:save', async (e, { filePath, content, saveAs, suggestedName }) => {
  let target = filePath;
  if (!target || saveAs) {
    const r = await dialog.showSaveDialog(win, {
      defaultPath: target || path.join(app.getPath('documents'), suggestedName || 'my_program.volt'),
      filters: VOLT_FILTER,
    });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
    // Make sure it ends in .volt (no more myled.volt.txt!)
    if (!target.toLowerCase().endsWith('.volt')) target += '.volt';
  }
  fs.writeFileSync(target, content, 'utf8');
  const projectRoot = approveProjectRoot(path.dirname(target));
  settings.lastFile = target;
  saveSettings();
  return { path: target, projectRoot };
});

ipcMain.on('app:dirty', (e, value) => { dirty = !!value; });

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  voltVersion: volt.VERSION,
  platform: process.platform,
  settings,
}));

ipcMain.handle('settings:set', (e, patch) => {
  Object.assign(settings, patch);
  saveSettings();
  return settings;
});

ipcMain.handle('examples:list', () => {
  const dir = path.join(__dirname, 'examples');
  // single-file examples, plus folders (like dungeon/) whose .volt uses pictures kept beside it
  const files = [];
  for (const f of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, f);
    if (f.endsWith('.volt')) files.push({ file: full, assetDir: null });
    else if (fs.statSync(full).isDirectory()) {
      let project = null;
      try { project = projectFiles.readProjectManifest(full); } catch (err) { console.error(`Invalid example project ${full}:`, err.message); }
      if (project) { approveProjectRoot(full); files.push({ file: path.join(full, project.entry), assetDir: full, projectRoot: full, projectFiles: projectFiles.listVoltFiles(full), projectName: project.name }); }
      else for (const g of fs.readdirSync(full).filter((x) => x.endsWith('.volt')).sort()) files.push({ file: path.join(full, g), assetDir: full, projectRoot: full });
    }
  }
  return files.map(({ file, assetDir, projectRoot: suppliedRoot, projectFiles: suppliedFiles }) => {
    const content = fs.readFileSync(file, 'utf8');
    const firstComment = (content.match(/^\s*\/\/\s*(.+)$/m) || [])[1] || '';
    const projectRoot = suppliedRoot || assetDir || path.dirname(file);
    const entryFile = path.relative(projectRoot, file).split(path.sep).join('/');
    let name = path.basename(file, '.volt');
    try { const manifest = projectFiles.readProjectManifest(projectRoot); if (manifest) name = manifest.name; } catch { /* malformed examples are omitted above */ }
    return { name, description: firstComment, content, assetDir, projectRoot, entryFile, files: suppliedFiles || null };
  });
});

ipcMain.handle('docs:reference', () => fs.readFileSync(path.join(__dirname, 'docs', 'REFERENCE.md'), 'utf8'));

// ---------------------------------------------------------------------
//  AI assistant - a small local model (downloaded once, never an external
//  API call) that writes simple Volt websites. See ai/assistant.js.
// ---------------------------------------------------------------------
let aiDownloading = false;
ipcMain.handle('ai:status', () => ({
  downloaded: aiAssistant.isModelDownloaded(app.getPath('userData')),
  downloading: aiDownloading,
}));
ipcMain.handle('ai:download', async () => {
  if (aiDownloading) return { ok: false, error: 'A download is already in progress.' };
  if (aiAssistant.isModelDownloaded(app.getPath('userData'))) return { ok: true };
  aiDownloading = true;
  try {
    await aiAssistant.downloadModel(app.getPath('userData'), (pct) => send('ai:downloadProgress', { pct }));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    aiDownloading = false;
  }
});
ipcMain.handle('ai:generate', async (e, { name, description }) => {
  try {
    const code = await aiAssistant.generateSite({ userDataPath: app.getPath('userData'), name, description });
    return { ok: true, code };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
// "allow it to use my assets" - lets Arc reference a real picture file
// already sitting in the project instead of only ever describing a shop
// with no pictures. Scoped hard, the same way applyAiUiPiece is: only a
// folder that was already approved through the real file-open flow (never
// an arbitrary path the renderer could claim), listed non-recursively
// (pictures resolve against "the same folder as your .volt file" - see
// the compiler's own error message), and capped so the grammar enumeration
// this feeds stays small. A folder that was never opened, or isn't a
// folder, or doesn't exist, just yields no assets rather than failing the
// whole chat reply.
const AI_ASSET_EXTENSIONS = new Set(['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp']);
function listAiAssets(dir) {
  if (!dir) return [];
  try {
    const real = requireProjectRoot(dir);
    const topLevel = fs.readdirSync(real)
      .filter((f) => AI_ASSET_EXTENSIONS.has(path.extname(f).toLowerCase()));
    // Pixabay downloads (see images:savePixabayPhoto below) land in
    // Assets/, same as every other asset import, so the top-level-only
    // scan above would never surface them to the picture-grammar feature.
    let inAssetsFolder = [];
    try {
      const assetsDir = path.join(real, 'Assets');
      inAssetsFolder = fs.readdirSync(assetsDir)
        .filter((f) => AI_ASSET_EXTENSIONS.has(path.extname(f).toLowerCase()))
        .map((f) => `Assets/${f}`);
    } catch { /* no Assets subfolder yet */ }
    return topLevel.concat(inAssetsFolder).sort().slice(0, 12);
  } catch {
    return [];
  }
}

// "when it gets an uploaded file it rewrites it in volt syntax" - the text of a
// file the user attached to Arc is converted by lib/to-volt.js (a plain,
// deterministic translator, not the model) and only COMPILED to check it. The
// uploaded program is never executed here.
ipcMain.handle('ai:convertFile', (e, { name, content }) => {
  try {
    return toVolt.convert(String(content == null ? '' : content), String(name || ''));
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('ai:chat', async (e, { history, message, projectSource, assetDir }) => {
  try {
    const result = await aiAssistant.chat({
      userDataPath: app.getPath('userData'),
      history,
      message,
      projectSource,
      assetFiles: listAiAssets(assetDir),
      webSearchEnabled: settings.joltWebSearchEnabled !== false,
    });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// "give it access to pixabay" - the actual network call and project-root
// write happen here (never in ai/assistant.js - see the module's own
// comment on this), gated the same way every other privileged action in
// this file is: a key the user set in Settings, and a root that was
// already approved through the real file-open flow.
ipcMain.handle('images:searchPixabay', async (e, { query }) => {
  try {
    const hits = await webAccess.searchPixabay(settings.pixabayApiKey, query);
    return { ok: true, hits };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('images:savePixabayPhoto', async (e, { root, photo }) => {
  try {
    const dir = requireProjectRoot(root);
    const bytes = await webAccess.fetchPixabayImage(photo && photo.downloadURL);
    const base64 = bytes.toString('base64');
    const tag = String((photo && photo.tags) || 'photo').split(',')[0].trim().replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'photo';
    const name = `pixabay-${tag}-${(photo && photo.id) || Date.now()}.jpg`;
    const saved = projectFiles.importAssetBytes(dir, name, base64);
    return { ok: true, ...saved };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------
//  Plugins / addons
// ---------------------------------------------------------------------
// What the renderer is allowed to see about each plugin - never the raw
// filesystem dir (no reason to expose that), file contents are fetched
// on demand via plugins:readFile instead.
function publicPlugin(p) {
  return p.broken
    ? { id: p.id, source: p.source, broken: true, error: p.error }
    : { id: p.id, source: p.source, manifest: p.manifest };
}

ipcMain.handle('plugins:list', () => plugins.map(publicPlugin));

ipcMain.handle('plugins:rescan', () => rescanPlugins().map(publicPlugin));

ipcMain.handle('plugins:readFile', (e, { id, file }) => {
  const p = plugins.find((x) => x.id === id);
  if (!p || p.broken) return null;
  try { return pluginsLib.readPluginFile(p.dir, file); } catch (err) { return null; }
});

// What models a plugin ships, so a panel can offer them without a
// hard-coded list - drop a new .glb in the folder and it shows up.
ipcMain.handle('plugins:listAssets', (e, { id }) => {
  const p = plugins.find((x) => x.id === id);
  if (!p || p.broken) return [];
  try {
    return fs.readdirSync(p.dir, { withFileTypes: true })
      .filter((f) => f.isFile() && /\.glb$/i.test(f.name))
      .map((f) => f.name).sort();
  } catch { return []; }
});

// A panel plugin can ask for an asset a library plugin ships (the character
// models, say) so a sandboxed panel can show it. Models only, and only from
// inside that plugin's own folder.
ipcMain.handle('plugins:readAsset', (e, { id, file }) => {
  const p = plugins.find((x) => x.id === id);
  if (!p || p.broken) return null;
  if (!/^[\w.-]+\.glb$/i.test(String(file || ''))) return null;
  try {
    const bytes = pluginsLib.readPluginAsset(p.dir, file);
    return bytes.length > 24 * 1024 * 1024 ? null : bytes.toString('base64');
  } catch { return null; }
});

ipcMain.handle('plugins:openFolder', () => { fs.mkdirSync(userPluginsDir, { recursive: true }); shell.openPath(userPluginsDir); });

// A file:// URL for a panel plugin's own entry HTML, for the renderer to
// put straight in an <iframe src>. Path-sanitized the same way
// readPluginFile is, so a plugin can't point this outside its own folder.
ipcMain.handle('plugins:panelUrl', (e, { id }) => {
  const p = plugins.find((x) => x.id === id);
  if (!p || p.broken || !p.manifest.panel) return null;
  const entry = p.manifest.panel.entry || 'index.html';
  try {
    pluginsLib.readPluginFile(p.dir, entry); // throws if entry escapes the plugin folder or doesn't exist
    return 'file://' + path.resolve(p.dir, entry);
  } catch { return null; }
});

ipcMain.handle('shell:openExternal', (e, url) => { if (/^https?:/.test(url)) shell.openExternal(url); });

ipcMain.handle('shell:openOutput', (e, filePath) => {
  if (!filePath) return false;
  const { outDir } = volt.outputPath(filePath, 'cpp');
  shell.openPath(fs.existsSync(outDir) ? outDir : path.dirname(filePath));
  return true;
});

// ---------------------------------------------------------------------
//  Compiling
// ---------------------------------------------------------------------
// filePath (when known) lets 'image' pack pictures from the .volt file's folder into the page;
// assetDir is an example's own folder, so examples with pictures run before they're saved
function compileSource(source, filePath, assetDir, extra) {
  try {
    // import "x.volt" looks in: the .volt file's own folder, the example's
    // folder, then every library plugin's folder (so a kit like the game
    // kit's game.volt can be imported without copying it anywhere).
    const extraDirs = [assetDir, ...pluginsLib.libraryDirs(plugins)].filter(Boolean);
    const opts = Object.assign({ baseDir: filePath ? path.dirname(filePath) : null, extraDirs }, extra || {});
    const { target, code } = volt.compile(source, opts);
    return { ok: true, target, code };
  } catch (e) {
    if (e instanceof volt.VoltError) return { ok: false, line: e.line, message: e.message, file: e.file || '' };
    return { ok: false, line: 0, message: `Compiler problem: ${e.message}` };
  }
}

// Live compile while typing (nothing is written to disk)
ipcMain.handle('volt:compile', (e, input) => {
  const opts = typeof input === 'string' ? { source: input } : (input || {});
  return compileSource(String(opts.source || ''), opts.filePath || null, opts.assetDir || null);
});

// Compile and save the output next to the .volt file
ipcMain.handle('volt:build', (e, { filePath, source, assetDir }) => {
  const r = compileSource(source, filePath, assetDir);
  if (!r.ok || !filePath) return r;
  const { outDir, outFile } = volt.outputPath(filePath, r.target);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outFile, r.code);
  return { ...r, outFile };
});

// ---------------------------------------------------------------------
//  Finding the upload tools
// ---------------------------------------------------------------------
function exists(p) { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } }

function findOnPath(name) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
  if (r.status === 0) return r.stdout.split(/\r?\n/).find((l) => l.trim()) || null;
  return null;
}

// arduino-cli: settings -> PATH -> the copy bundled inside Arduino IDE 2
function findArduinoCli() {
  if (exists(settings.arduinoCli)) return settings.arduinoCli;
  const onPath = findOnPath('arduino-cli');
  if (onPath) return onPath.trim();
  const exe = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
  const inside = path.join('resources', 'app', 'lib', 'backend', 'resources', exe);
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(local, 'Programs', 'Arduino IDE', inside),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Arduino IDE', inside),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Arduino IDE', inside),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(path.join('/Applications', 'Arduino IDE.app', 'Contents', 'Resources', 'app', 'lib', 'backend', 'resources', exe));
  } else {
    candidates.push(path.join(os.homedir(), 'arduino-ide', inside), path.join('/opt', 'arduino-ide', inside));
  }
  return candidates.find(exists) || null;
}

// The Arduino IDE keeps its own arduino-cli settings (board URLs, folders); share them
function arduinoCliArgs() {
  const ideConfig = path.join(os.homedir(), '.arduinoIDE', 'arduino-cli.yaml');
  return exists(ideConfig) ? ['--config-file', ideConfig] : [];
}

ipcMain.handle('tools:status', () => {
  const cli = findArduinoCli();
  let cliVersion = null;
  if (cli) {
    const r = spawnSync(cli, ['version'], { encoding: 'utf8', timeout: 8000 });
    cliVersion = (r.stdout || '').trim().split('\n')[0] || null;
  }
  return { arduinoCli: cli, cliVersion, serialport: !!SerialPort };
});

ipcMain.handle('tools:chooseCli', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Find arduino-cli',
    properties: ['openFile'],
    filters: process.platform === 'win32' ? [{ name: 'arduino-cli', extensions: ['exe'] }] : [],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.arduinoCli = r.filePaths[0];
  saveSettings();
  return settings.arduinoCli;
});

// ---------------------------------------------------------------------
//  Ports
// ---------------------------------------------------------------------
// USB IDs -> friendly names, so "COM5" can say what is plugged in
const USB_NAMES = {
  '2341:0043': ['Arduino Uno', 'arduino:avr:uno'], '2341:0001': ['Arduino Uno', 'arduino:avr:uno'],
  '2a03:0043': ['Arduino Uno', 'arduino:avr:uno'], '2341:0243': ['Arduino Uno', 'arduino:avr:uno'],
  '2341:0010': ['Arduino Mega', 'arduino:avr:mega'], '2341:0042': ['Arduino Mega', 'arduino:avr:mega'],
  '2341:8036': ['Arduino Leonardo', 'arduino:avr:leonardo'], '2341:0036': ['Arduino Leonardo', 'arduino:avr:leonardo'],
  '1a86:7523': ['CH340 USB chip (Uno/Nano clone)', null],
  '1a86:55d4': ['CH9102 USB chip (often ESP32)', null],
  '10c4:ea60': ['CP210x USB chip (often ESP32)', null],
  '0403:6001': ['FTDI USB chip', null],
  '2e8a:0005': ['Raspberry Pi Pico (MicroPython)', null],
  '2e8a:000a': ['Raspberry Pi Pico', 'rp2040:rp2040:rpipico'],
  '303a:1001': ['ESP32-S3/C3 (USB)', null],
};

ipcMain.handle('ports:list', async () => {
  if (!SerialPort) return { ports: [], error: 'Serial support is missing from this build.' };
  try {
    const list = await SerialPort.list();
    const ports = list
      .filter((p) => p.vendorId || /COM\d+|ttyUSB|ttyACM|cu\.usb/i.test(p.path))
      .map((p) => {
        const id = `${(p.vendorId || '').toLowerCase()}:${(p.productId || '').toLowerCase()}`;
        const [name, fqbn] = USB_NAMES[id] || [p.manufacturer || 'Serial device', null];
        return { path: p.path, label: `${p.path} – ${name}`, fqbn };
      });
    return { ports };
  } catch (e) {
    return { ports: [], error: e.message };
  }
});

// ---------------------------------------------------------------------
//  Serial monitor
// ---------------------------------------------------------------------
function closeMonitor() {
  return new Promise((resolve) => {
    if (!monitor) return resolve();
    const m = monitor;
    monitor = null;
    m.removeAllListeners('close');
    if (m.isOpen) m.close(() => resolve());
    else resolve();
    send('monitor:state', { open: false });
  });
}

function openMonitor(portPath, baud) {
  return new Promise((resolve) => {
    if (!SerialPort) return resolve({ ok: false, message: 'Serial support is missing from this build.' });
    const { StringDecoder } = require('string_decoder');
    const decoder = new StringDecoder('utf8');
    const port = new SerialPort({ path: portPath, baudRate: Number(baud), autoOpen: false });
    port.open((err) => {
      if (err) {
        const busyHint = /access denied|busy|resource busy|permission/i.test(err.message)
          ? ' The port is being used by another program (is the Arduino IDE Serial Monitor open?).' : '';
        return resolve({ ok: false, message: `Couldn't open ${portPath}: ${err.message}.${busyHint}` });
      }
      monitor = port;
      monitorInfo = { port: portPath, baud: Number(baud) };
      port.on('data', (d) => send('monitor:data', decoder.write(d)));
      port.on('close', () => { monitor = null; send('monitor:state', { open: false, message: 'Disconnected (board unplugged?)' }); });
      port.on('error', (e) => send('monitor:data', `\n[serial error: ${e.message}]\n`));
      send('monitor:state', { open: true, port: portPath, baud: Number(baud) });
      resolve({ ok: true });
    });
  });
}

ipcMain.handle('monitor:open', async (e, { port, baud }) => {
  await closeMonitor();
  return openMonitor(port, baud);
});
ipcMain.handle('monitor:close', async () => { await closeMonitor(); monitorInfo = null; return true; });
ipcMain.handle('monitor:send', (e, text) => {
  if (!monitor || !monitor.isOpen) return false;
  monitor.write(text);
  return true;
});

// ---------------------------------------------------------------------
//  Uploading
// ---------------------------------------------------------------------
function run(command, args, { cwd } = {}) {
  return new Promise((resolve) => {
    log(`> ${path.basename(command)} ${args.join(' ')}\n`, 'cmd');
    let output = '';
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (e) {
      log(`${e.message}\n`, 'error');
      return resolve({ code: -1, output: e.message });
    }
    const onData = (kind) => (d) => { const t = d.toString(); output += t; log(t, kind); };
    child.stdout.on('data', onData('info'));
    child.stderr.on('data', onData('warn'));
    child.on('error', (e) => { output += e.message; log(`${e.message}\n`, 'error'); });
    child.on('close', (code) => resolve({ code, output }));
  });
}

// Folder names for arduino-cli must be simple: letters, numbers, _ - .
const safeName = (name) => (name.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z0-9]+/, '') || 'sketch');

function buildDir(filePath, target) {
  const base = safeName(filePath ? path.basename(filePath, path.extname(filePath)) : 'untitled');
  const dir = path.join(app.getPath('userData'), 'build', target, base);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, base };
}

// Explain common upload errors in plain words
function explainFailure(output) {
  const hints = [];
  if (/platform not installed|Platform '.+' not found|Error resolving FQBN|unknown package/i.test(output)) {
    hints.push('Board support for this board is not installed. Use Tools → Install Board Support for Selected Board.');
  }
  if (/Servo\.h: No such file/i.test(output)) hints.push('The Servo library is missing. Use Tools → Install Servo Library.');
  else if (/\.h: No such file/i.test(output)) hints.push('A library in an #include line is missing. Install it from the Arduino IDE Library Manager.');
  if (/not in sync|programmer is not responding/i.test(output)) {
    hints.push('The board did not answer. Check the port, and the board type (for a cheap Nano, try "Arduino Nano (old bootloader)").');
  }
  if (/access is denied|resource busy|permission denied|can't open device/i.test(output)) {
    hints.push('The port is busy. Close the Arduino IDE Serial Monitor or any other program using the board.');
  }
  if (/Failed to connect to ESP32|Wrong boot mode/i.test(output)) {
    hints.push('ESP32 not responding: hold the BOOT button on the board while uploading starts.');
  }
  return hints;
}

const BOARD_URLS = {
  esp32: 'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
  esp8266: 'https://arduino.esp8266.com/stable/package_esp8266com_index.json',
  rp2040: 'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
};

async function uploadCpp({ filePath, code, port, fqbn }) {
  const cli = findArduinoCli();
  if (!cli) {
    log('Uploading C++ needs arduino-cli, which comes with the Arduino IDE 2.\n' +
        'Install the Arduino IDE (arduino.cc/en/software), or use Tools → Choose arduino-cli Location.\n', 'error');
    return { ok: false, needsCli: true };
  }
  const { dir, base } = buildDir(filePath, 'cpp');
  fs.writeFileSync(path.join(dir, `${base}.ino`), code);
  log(`Compiling and uploading for ${fqbn} on ${port}…\n`, 'step');
  const r = await run(cli, [...arduinoCliArgs(), 'compile', '--upload', '-b', fqbn, '-p', port, dir]);
  if (r.code === 0) return { ok: true };
  explainFailure(r.output).forEach((h) => log(`💡 ${h}\n`, 'hint'));
  return { ok: false };
}

async function uploadPython({ code, port }) {
  if (!SerialPort) {
    log('Serial support is missing from this build.\n', 'error');
    return { ok: false };
  }
  log(`Sending main.py to the board on ${port}…\n`, 'step');
  const uploader = new MicroPythonUploader(SerialPort, port, (t) => log(t, 'info'));
  try {
    await uploader.upload('main.py', code);
    log('Board restarted and is running main.py.\n', 'info');
    return { ok: true };
  } catch (e) {
    log(`${e.message}\n`, 'error');
    log('💡 Make sure MicroPython is installed on the board (Thonny can install it: Tools → Options → Interpreter),\n' +
        '   and that no other program (Thonny, Arduino IDE) has the port open.\n', 'hint');
    return { ok: false };
  }
}

ipcMain.handle('volt:upload', async (e, { filePath, source, port, fqbn }) => {
  if (busy) return { ok: false, message: 'An upload is already running.' };
  const compiled = compileSource(source);
  if (!compiled.ok) return compiled;
  if (!volt.TARGETS[compiled.target].board) return { ok: false, message: 'This program is a script, not a board program. Use Run instead.' };
  if (!port) return { ok: false, message: 'Pick a port first (plug in your board and press the refresh button).' };

  // Also save the compiled file next to the .volt file, like the Compile button does
  if (filePath) {
    const { outDir, outFile } = volt.outputPath(filePath, compiled.target);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outFile, compiled.code);
  }

  busy = true;
  send('upload:state', { running: true });
  // The board's port can only be used by one thing at a time
  const reopen = monitor && monitorInfo && monitorInfo.port === port ? { ...monitorInfo } : null;
  if (reopen) { await closeMonitor(); log('(Serial monitor paused for upload)\n', 'info'); }

  let result;
  try {
    result = compiled.target === 'micropython'
      ? await uploadPython({ code: compiled.code, port })
      : await uploadCpp({ filePath, code: compiled.code, port, fqbn });
  } finally {
    busy = false;
    send('upload:state', { running: false });
  }

  if (reopen) {
    await new Promise((r) => setTimeout(r, 1500));   // give the board time to restart
    await openMonitor(reopen.port, reopen.baud);
  }
  return { ...result, target: compiled.target };
});

// Install board support / libraries with arduino-cli
ipcMain.handle('tools:installCore', async (e, fqbn) => {
  const cli = findArduinoCli();
  if (!cli) { log('arduino-cli not found (install the Arduino IDE 2).\n', 'error'); return { ok: false }; }
  const [vendor, arch] = (fqbn || '').split(':');
  if (!vendor || !arch) return { ok: false };
  const url = BOARD_URLS[arch] || BOARD_URLS[vendor];
  const extra = url ? ['--additional-urls', url] : [];
  log(`Installing board support for ${vendor}:${arch} (this can take a few minutes)…\n`, 'step');
  let r = await run(cli, [...arduinoCliArgs(), 'core', 'update-index', ...extra]);
  if (r.code === 0) r = await run(cli, [...arduinoCliArgs(), 'core', 'install', `${vendor}:${arch}`, ...extra]);
  log(r.code === 0 ? 'Board support installed.\n' : 'Installing board support failed.\n', r.code === 0 ? 'step' : 'error');
  return { ok: r.code === 0 };
});

ipcMain.handle('tools:installLib', async (e, name) => {
  const cli = findArduinoCli();
  if (!cli) { log('arduino-cli not found (install the Arduino IDE 2).\n', 'error'); return { ok: false }; }
  log(`Installing the ${name} library…\n`, 'step');
  let r = await run(cli, [...arduinoCliArgs(), 'lib', 'update-index']);
  if (r.code === 0) r = await run(cli, [...arduinoCliArgs(), 'lib', 'install', name]);
  log(r.code === 0 ? `${name} library installed.\n` : `Installing ${name} failed.\n`, r.code === 0 ? 'step' : 'error');
  return { ok: r.code === 0 };
});

// ---------------------------------------------------------------------
//  Running scripts (#python, #ruby, #js) and previewing pages (#html)
// ---------------------------------------------------------------------
let runChild = null;          // the running script process
let previewWin = null;        // the HTML preview window
let lastPagePath = null;      // last built page, for "Open in browser"
const interpreterCache = {};

// Checks a command really is the language (Windows has a fake "python" that opens the Store)
function tryInterpreter(command, args, pattern) {
  try {
    const r = spawnSync(command, [...args, '--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status === 0 && pattern.test(out)) return { command, args, version: out.trim().split(/\r?\n/)[0] };
  } catch { /* not installed */ }
  return null;
}

function findInterpreter(lang) {
  if (interpreterCache[lang]) return interpreterCache[lang];
  let found = null;
  if (lang === 'python') {
    const tries = process.platform === 'win32'
      ? [['py', ['-3']], ['python', []], ['python3', []]]
      : [['python3', []], ['python', []]];
    for (const [c, a] of tries) { found = tryInterpreter(c, a, /Python 3\./); if (found) break; }
  } else if (lang === 'ruby') {
    found = tryInterpreter('ruby', [], /ruby \d/);
    if (!found && process.platform === 'win32') {
      // RubyInstaller puts Ruby in C:\Ruby33-x64\bin and similar
      try {
        const dirs = fs.readdirSync('C:\\').filter((d) => /^Ruby\d+/i.test(d)).sort().reverse();
        for (const d of dirs) {
          found = tryInterpreter(path.join('C:\\', d, 'bin', 'ruby.exe'), [], /ruby \d/);
          if (found) break;
        }
      } catch { /* no C: drive listing */ }
    }
  } else if (lang === 'js') {
    // Volt Studio can run JavaScript itself (Electron includes Node.js)
    found = { command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: '1' }, version: `Node.js ${process.versions.node} (built in)` };
  }
  if (found) interpreterCache[lang] = found;
  return found;
}

const INSTALL_HELP = {
  python: 'Python isn\'t installed. Get it from https://www.python.org/downloads/ and tick "Add python.exe to PATH" in the installer. Then press Run again.',
  ruby: 'Ruby isn\'t installed. Get it from https://rubyinstaller.org/ (pick the version marked "recommended"). Then press Run again.',
};

// Writes the compiled code next to the .volt file (if saved) and into the build folder
function writeOutput(filePath, target, code) {
  if (filePath) {
    const { outDir, outFile } = volt.outputPath(filePath, target);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outFile, code);
    return outFile;
  }
  const { dir, base } = buildDir(null, target);
  const outFile = path.join(dir, volt.TARGETS[target].file(base));
  fs.writeFileSync(outFile, code);
  return outFile;
}

function openPreview(file) {
  lastPagePath = file;
  if (previewWin && !previewWin.isDestroyed()) {
    previewWin.loadFile(file);
    if (previewWin.isMinimized()) previewWin.restore();
    previewWin.show();
    return;
  }
  const b = win ? win.getBounds() : { x: 80, y: 80, width: 1200 };
  previewWin = new BrowserWindow({
    width: 860,
    height: 720,
    x: Math.max(0, b.x + b.width - 880),
    y: b.y + 40,
    title: 'Preview',
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  previewWin.loadFile(file);
  previewWin.on('page-title-updated', (e, title) => { e.preventDefault(); previewWin.setTitle(`Preview – ${title}`); });
  // Show page errors and console.log in the Volt console
  previewWin.webContents.on('console-message', (e) => {
    const level = e.level !== undefined ? e.level : 0;
    const message = e.message !== undefined ? e.message : '';
    // A debug build reports pauses/errors as tagged messages: hand those to
    // the editor's Debug tab instead of printing them.
    if (message.startsWith('\u0001VOLTDBG')) {
      let ev = null; try { ev = JSON.parse(message.slice(8)); } catch { /* ignore */ }
      if (ev && win && !win.isDestroyed()) win.webContents.send('debug:event', ev);
      return;
    }
    const isError = level === 'error' || level === 3;
    log(`[page] ${message}\n`, isError ? 'error' : 'info');
  });
  // Links in the page open in the normal browser
  previewWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  previewWin.on('closed', () => { previewWin = null; if (win && !win.isDestroyed()) win.webContents.send('debug:event', { type: 'ended' }); });
}

// Debug run: an #html program compiled with pause hooks (see the compiler's
// debug build), shown in the preview window.
ipcMain.handle('volt:debug', async (e, { filePath, source, assetDir, breakpoints }) => {
  const compiled = compileSource(source, filePath, assetDir, { debug: true, breakpoints: Array.isArray(breakpoints) ? breakpoints : [] });
  if (!compiled.ok) return compiled;
  if (compiled.target !== 'html') return { ok: false, notHtml: true, message: 'The debugger works with #html programs (pages and games). For other targets, use print to check values.' };
  const outFile = writeOutput(filePath, 'html', compiled.code);
  openPreview(outFile);
  log(`Debugging ${path.basename(outFile)} in the preview window.\n`, 'step');
  return { ok: true, outFile };
});
// Continue / step / pause / live breakpoint changes, sent into the page.
ipcMain.handle('debug:command', async (e, { cmd, breakpoints }) => {
  if (!previewWin || previewWin.isDestroyed()) return { ok: false };
  const wc = previewWin.webContents;
  try {
    if (cmd === 'breakpoints') await wc.executeJavaScript(`window.__voltDbgSetBreakpoints && window.__voltDbgSetBreakpoints(${JSON.stringify(breakpoints || [])})`);
    else if (cmd === 'pause') await wc.executeJavaScript('window.__voltDbgPause && window.__voltDbgPause()');
    else if (cmd === 'stop') previewWin.close();
    else if (['continue', 'over', 'into', 'out'].includes(cmd)) await wc.executeJavaScript(`window.__voltDbgResume && window.__voltDbgResume(${JSON.stringify(cmd)})`);
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('volt:run', async (e, { filePath, source, assetDir }) => {
  const compiled = compileSource(source, filePath, assetDir);
  if (!compiled.ok) return compiled;
  const { target, code } = compiled;
  if (volt.TARGETS[target].board) return { ok: false, message: 'This is a board program. Use Upload instead.' };

  const outFile = writeOutput(filePath, target, code);

  if (target === 'html') {
    openPreview(outFile);
    log(`Showing ${path.basename(outFile)} in the preview window.\n`, 'step');
    return { ok: true, target, outFile, preview: true };
  }

  if (runChild) return { ok: false, message: 'A program is already running. Press Stop first.' };
  const lang = target === 'python' ? 'python' : target;
  const interp = findInterpreter(lang);
  if (!interp) {
    log(`${INSTALL_HELP[lang]}\n`, 'error');
    return { ok: false, target, missing: lang };
  }

  log(`Running ${path.basename(outFile)} with ${interp.version}…\n`, 'step');
  const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...(interp.env || {}) };
  if (!interp.env) delete env.ELECTRON_RUN_AS_NODE;
  try {
    runChild = spawn(interp.command, [...interp.args, outFile], { cwd: path.dirname(outFile), env, windowsHide: true });
  } catch (err) {
    runChild = null;
    log(`Couldn't start the program: ${err.message}\n`, 'error');
    return { ok: false, target };
  }
  const started = Date.now();
  send('run:state', { running: true, target });
  runChild.stdout.on('data', (d) => log(d.toString(), 'out'));
  runChild.stderr.on('data', (d) => log(d.toString(), 'error'));
  runChild.on('error', (err) => log(`${err.message}\n`, 'error'));
  runChild.on('close', (code, signal) => {
    runChild = null;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (signal) log(`■ Stopped after ${secs}s\n`, 'step');
    else log(code === 0 ? `✓ Finished in ${secs}s\n` : `✗ The program ended with an error (exit code ${code})\n`, code === 0 ? 'ok' : 'error');
    send('run:state', { running: false, code });
  });
  return { ok: true, target, outFile };
});

ipcMain.handle('volt:stop', () => {
  if (!runChild) return false;
  runChild.kill();
  return true;
});

// Text typed into the console goes to the running program (for 'ask')
ipcMain.handle('volt:stdin', (e, text) => {
  if (!runChild || !runChild.stdin.writable) return false;
  runChild.stdin.write(text);
  return true;
});

ipcMain.handle('volt:openInBrowser', () => {
  if (lastPagePath && fs.existsSync(lastPagePath)) { shell.openPath(lastPagePath); return true; }
  return false;
});

ipcMain.handle('tools:interpreters', () => ({
  python: findInterpreter('python'),
  ruby: findInterpreter('ruby'),
  js: findInterpreter('js'),
}));

app.on('before-quit', () => { if (runChild) runChild.kill(); });
