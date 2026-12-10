// =====================================================================
//  Volt Studio - page logic (editor, buttons, panels)
//  Talks to the main process through window.volt (see preload.js)
// =====================================================================
/* global CodeMirror, marked */

const api = window.volt;
const $ = (id) => document.getElementById(id);

const BOARDS = [
  ['arduino:avr:uno', 'Arduino Uno'],
  ['arduino:avr:nano', 'Arduino Nano'],
  ['arduino:avr:nano:cpu=atmega328old', 'Arduino Nano (old bootloader)'],
  ['arduino:avr:mega', 'Arduino Mega 2560'],
  ['arduino:avr:leonardo', 'Arduino Leonardo'],
  ['esp32:esp32:esp32', 'ESP32 Dev Module'],
  ['esp8266:esp8266:nodemcuv2', 'ESP8266 NodeMCU'],
  ['rp2040:rp2040:rpipico', 'Raspberry Pi Pico (Arduino)'],
];

// Every language Volt can make. directive = the first line of the file
const LANGS = {
  cpp: { label: 'Arduino C++', short: 'C++', directive: '#c++', board: true, mode: 'text/x-c++src', group: 'Board', blurb: 'Uno, Nano, Mega, ESP32 with the Arduino IDE' },
  micropython: { label: 'MicroPython', short: 'MicroPython', directive: '#micropython', board: true, mode: 'python', group: 'Board', blurb: 'ESP32 or Raspberry Pi Pico running MicroPython' },
  python: { label: 'Python', short: 'Python', directive: '#python', board: false, mode: 'python', group: 'Script', blurb: 'A Python script that runs on your PC' },
  ruby: { label: 'Ruby', short: 'Ruby', directive: '#ruby', board: false, mode: 'ruby', group: 'Script', blurb: 'A Ruby script that runs on your PC' },
  js: { label: 'JavaScript', short: 'JavaScript', directive: '#js', board: false, mode: 'javascript', group: 'Script', blurb: 'A JavaScript (Node.js) script, no install needed' },
  html: { label: 'HTML page', short: 'HTML', directive: '#html', board: false, mode: 'htmlmixed', group: 'Web', blurb: 'A web page with buttons, text and your own CSS' },
};

const SCRIPT_STARTER = (directive, what) => `${directive}
// My ${what} - press Run (F5)
let name = ask "What's your name?"
print "Hello, " + name + "!"

repeat 3 {
  print "Volt is fun!"
}
`;

const STARTER = {
  cpp: `#c++
// My Volt program - press Upload to send it to your board
pin led = 13

every 500ms {
  toggle led
}
`,
  micropython: `#micropython
// My Volt program for a MicroPython board (ESP32 / Pico)
pin led = 2

every 500ms {
  toggle led
}
`,
  python: SCRIPT_STARTER('#python', 'Python script'),
  ruby: SCRIPT_STARTER('#ruby', 'Ruby script'),
  js: SCRIPT_STARTER('#js', 'JavaScript script'),
  html: `#html
// My web page - press Preview (F5)
## body { background: #10131a; color: #f2f4f8; }

let clicks = 0

title "My Volt Page"
print "Welcome! Click the button."

button "Click me" {
  clicks = clicks + 1
  print "Clicked " + clicks + " times"
}
`,
};

// Reads the language from the first line, without compiling
function directiveTarget(text) {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('//')) || '';
  const m = line.match(/^#(\S+)$/);
  const name = m ? m[1].toLowerCase() : '';
  const map = { 'c++': 'cpp', cpp: 'cpp', arduino: 'cpp', micropython: 'micropython', python: 'python', py: 'python', ruby: 'ruby', rb: 'ruby', js: 'js', javascript: 'js', node: 'js', html: 'html', web: 'html' };
  let t = map[name] || 'cpp';
  if (t === 'python' && /^\s*pin\s/m.test(text)) t = 'micropython';
  return t;
}

const state = {
  filePath: null,
  suggestedName: 'my_program.volt',
  dirty: false,
  projectRoot: null,
  projectFiles: [],
  entryFile: null,
  collapsedDirs: new Set(),
  documents: [],
  activeDoc: null,
  entryDoc: null,
  target: 'cpp',
  lastResult: null,
  errorMark: null,       // { line, widget }
  monitorOpen: false,
  uploading: false,
  running: false,        // a script is running
  settings: {},
};
const assetState = { items: [], selected: null, previewToken: 0, renderToken: 0 };

// ---------------------------------------------------------------------
//  Editors
// ---------------------------------------------------------------------
const editor = CodeMirror($('editor'), {
  mode: 'volt',
  theme: 'volt',
  lineNumbers: true,
  indentUnit: 2,
  tabSize: 2,
  indentWithTabs: false,
  matchBrackets: true,
  autoCloseBrackets: { pairs: '()[]{}""', explode: '{}' },
  styleActiveLine: true,
  gutters: ['breakpoint-gutter', 'CodeMirror-linenumbers', 'error-gutter'],
  extraKeys: {
    Tab: (cm) => {
      if (ghost.accept()) return;
      if (cm.somethingSelected()) cm.indentSelection('add');
      else cm.replaceSelection('  ');
    },
    'Shift-Tab': (cm) => cm.indentSelection('subtract'),
    'Ctrl-Space': (cm) => cm.showHint({ hint: CodeMirror.hint.volt, completeSingle: false }),
    'Ctrl-/': (cm) => cm.toggleComment(),
    'Cmd-/': (cm) => cm.toggleComment(),
  },
});

// Faded suggestions after the cursor (see ghost.js); Tab accepts
const ghost = window.VoltGhost.attach(editor, () => state.target);

// Completions as you type, hover docs, signature hints, F12 / Ctrl+click to
// a definition (this file, other open files, or the project), Ctrl+Shift+O
// for this file's symbols - see intellisense.js.
const sense = window.VoltSense.attach(editor, {
  getReference: () => api.reference(),
  otherDocs: () => state.documents.filter((d) => d !== state.activeDoc && d.relativePath).map((d) => ({ relativePath: d.relativePath, text: d.cm ? d.cm.getValue() : '' })),
  projectFiles: () => state.projectFiles || [],
  readFile: (rel) => api.readProjectScript(state.projectRoot, rel),
  openFile: (rel) => openProjectFile(rel),
  ghost,
  toast: (msg) => toast(msg),
});

const output = CodeMirror($('output'), {
  mode: 'text/x-c++src',
  theme: 'volt',
  readOnly: true,
  lineNumbers: true,
});

// ---------------------------------------------------------------------
//  Small UI helpers
// ---------------------------------------------------------------------
let toastTimer = null;
function toast(text, isError = false) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function setStatus(text, kind = '') {
  const s = $('status');
  s.textContent = text;
  s.className = `status ${kind}`;
}

function modal(title, html, actions = [{ label: 'OK', primary: true }]) {
  return new Promise((resolve) => {
    $('modal-title').textContent = title;
    $('modal-body').innerHTML = html;
    const bar = $('modal-actions');
    bar.innerHTML = '';
    actions.forEach((a, i) => {
      const b = document.createElement('button');
      b.className = `btn${a.primary ? ' primary' : ''}`;
      b.textContent = a.label;
      b.onclick = () => { $('modal').classList.add('hidden'); resolve(i); };
      bar.appendChild(b);
    });
    $('modal').classList.remove('hidden');
    bar.lastChild.focus();
  });
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const baseName = (p) => (p ? p.split(/[\\/]/).pop() : 'untitled.volt');

// Works for any nesting depth: a .tabs nav always toggles the .tab-body
// siblings living alongside it (its parent's direct children) - so the
// Tools tab's own Reference/Examples/Library sub-nav works the same way
// as the top-level side/bottom ones, with no special-casing.
function showTab(group, name) {
  const nav = document.querySelector(`.tabs[data-group="${group}"]`);
  if (!nav) return;
  nav.querySelectorAll(':scope > button[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
  });
  const container = nav.parentElement;
  container.querySelectorAll(':scope > .tab-body').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  if (name === 'output') output.refresh();
  if (group === 'side' && name === 'assets') loadAssetBrowser();
  if (group === 'side' && name.startsWith('panel-')) loadPanelIfNeeded(name);
}
document.querySelectorAll('.tabs').forEach((nav) => {
  nav.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) showTab(nav.dataset.group, b.dataset.tab);
  });
});
// "Close" on a menu-only panel (Reference / Examples / Library - opened
// from the Tools menu, with no tab button of their own) goes back to
// whichever tab it names (usually Output code).
document.querySelectorAll('[data-close-tab]').forEach((b) => {
  b.addEventListener('click', () => showTab('side', b.dataset.closeTab));
});

// ---------------------------------------------------------------------
//  File handling
// ---------------------------------------------------------------------
const pathBase = (p) => (p ? p.split(/[\\/]/).pop() : 'untitled.volt');
const pathDir = (p) => (p ? p.replace(/[\\/][^\\/]*$/, '') : '');
const pathJoin = (root, rel) => `${String(root || '').replace(/[\\/]$/, '')}${String(root || '').includes('\\') ? '\\' : '/'}${String(rel || '').replace(/[\\/]/g, String(root || '').includes('\\') ? '\\' : '/')}`;
const projectRelative = (p, root) => String(p || '').slice(String(root || '').length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
function compileFilePath() {
  if (state.entryDoc?.filePath) return state.entryDoc.filePath;
  if (state.projectRoot && state.entryFile) return pathJoin(state.projectRoot, state.entryFile);
  return null;
}
function anyDirty() { return state.documents.some((d) => d.dirty); }
function syncDirty() {
  state.dirty = anyDirty();
  api.setDirty(state.dirty);
  updateTitle();
  renderDocumentTabs();
}
function updateTitle() {
  const doc = state.activeDoc;
  const name = doc ? pathBase(doc.filePath || doc.relativePath || state.suggestedName) : pathBase(state.filePath);
  $('file-name').textContent = name;
  $('file-name').title = doc?.filePath || (doc?.relativePath ? `${state.projectRoot || ''}/${doc.relativePath}` : 'Not saved yet');
  $('file-name').classList.toggle('dirty', state.dirty);
  document.title = `${name}${state.dirty ? ' ●' : ''} – Volt Studio`;
}

function setDirty(value) {
  if (state.activeDoc) state.activeDoc.dirty = value;
  syncDirty();
}

function renderDocumentTabs() {
  const tabs = $('document-tabs');
  if (!tabs) return;
  tabs.innerHTML = state.documents.map((d, i) => {
    const label = pathBase(d.filePath || d.relativePath || state.suggestedName);
    return `<button class="document-tab${d === state.activeDoc ? ' active' : ''}" data-doc="${i}" title="${escapeHtml(d.filePath || d.relativePath || label)}"><span class="tab-label">${escapeHtml(label)}</span>${d.dirty ? '<span class="tab-dirty">●</span>' : ''}${d.isEntry ? '' : '<span class="tab-close" data-close-doc="' + i + '" title="Close file">×</span>'}</button>`;
  }).join('');
}

function renderProjectTree() {
  const tree = $('project-tree'), box = $('project-files'), pane = document.querySelector('.editor-pane');
  const open = !!state.projectRoot;
  tree.classList.toggle('hidden', !open);
  pane.classList.toggle('project-open', open);
  if (!open) return;
  $('project-title').textContent = pathBase(state.projectRoot) || 'PROJECT';
  if (!state.projectFiles.length) {
    box.innerHTML = '<div class="project-empty">No Volt files in this project yet.</div>';
    return;
  }
  // Folders first, collapsible; files under them. Right-click for
  // New / Rename / Duplicate / Trash / Reveal / Copy path.
  const rows = []; const seenDirs = new Set();
  const sorted = [...state.projectFiles].sort((a, b) => {
    const pa = a.split('/'), pb = b.split('/');
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
      if (pa[i] === pb[i]) continue;
      const aDir = i < pa.length - 1, bDir = i < pb.length - 1;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return pa[i].localeCompare(pb[i]);
    }
    return pa.length - pb.length;
  });
  for (const f of sorted) {
    const parts = f.split('/');
    let hidden = false;
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i + 1).join('/');
      if (!seenDirs.has(dir)) {
        seenDirs.add(dir);
        if (!hidden) rows.push(`<button class="project-dir" data-project-dir="${escapeHtml(dir)}" style="padding-left:${10 + i * 12}px"><span class="dir-caret">${state.collapsedDirs.has(dir) ? '▸' : '▾'}</span><span>${escapeHtml(parts[i])}</span></button>`);
      }
      if (state.collapsedDirs.has(dir)) hidden = true;
    }
    if (hidden) continue;
    const isActive = f === state.activeDoc?.relativePath;
    const depth = parts.length - 1;
    rows.push(`<button class="project-file${isActive ? ' active' : ''}${f === state.entryFile ? ' entry' : ''}" data-project-file="${escapeHtml(f)}" style="padding-left:${12 + depth * 12}px" title="${escapeHtml(f)}${f === state.entryFile ? ' (main game file)' : ''}"><span class="file-glyph">V</span><span>${escapeHtml(parts[depth])}</span></button>`);
  }
  box.innerHTML = rows.join('');
}

function assetSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function assetIcon(asset) {
  if (!asset.supported) return '!';
  if (asset.category === 'Models') return '◇';
  if (asset.category === 'Textures') return '▧';
  if (asset.category === 'Audio') return '♫';
  if (asset.category === 'Video') return '▶';
  return '•';
}
function visibleAssets() {
  const query = $('asset-search').value.trim().toLowerCase(), category = $('asset-category').value;
  return assetState.items.filter((asset) => (category === 'all' || asset.category === category) && (!query || `${asset.name} ${asset.file} ${asset.category}`.toLowerCase().includes(query)));
}
function renderAssetBrowser() {
  const box = $('asset-browser');
  if (!state.projectRoot) {
    box.innerHTML = '<div class="project-empty">Open a project folder to browse and import assets.</div>';
    $('btn-assets-import').disabled = true; $('btn-assets-refresh').disabled = true;
    return;
  }
  $('btn-assets-import').disabled = false; $('btn-assets-refresh').disabled = false;
  if (!assetState.items.length) {
    box.innerHTML = '<div class="project-empty">No supported assets found. Import GLB models, PNG/JPEG images, WAV/MP3/OGG/M4A audio, or MP4/WebM/Ogg video.</div>';
    return;
  }
  const shown = visibleAssets();
  if (!shown.length) { box.innerHTML = '<div class="project-empty">No assets match this search.</div>'; return; }
  box.innerHTML = shown.map((asset) => {
    const selected = assetState.selected?.file === asset.file;
    const image = asset.category === 'Textures' && asset.thumb ? `<img class="asset-thumb" alt="" src="${asset.thumb}">` : `<span class="asset-glyph">${assetIcon(asset)}</span>`;
    return `<button class="asset-card${selected ? ' selected' : ''}${asset.supported ? '' : ' unsupported'}" data-asset-file="${escapeHtml(asset.file)}" title="${escapeHtml(asset.reason || asset.file)}">${image}<span class="asset-name">${escapeHtml(asset.name)}</span><span class="asset-meta">${escapeHtml(asset.label)} · ${assetSize(asset.size)}</span></button>`;
  }).join('');
  const token = ++assetState.renderToken;
  const thumbs = shown.filter((a) => a.category === 'Textures' && a.size <= 2 * 1024 * 1024 && a.thumb === undefined).slice(0, 18);
  if (thumbs.length) Promise.all(thumbs.map(async (asset) => {
    try { asset.thumb = await api.readProjectAsset(state.projectRoot, asset.file); }
    catch { asset.thumb = null; }
  })).then(() => { if (token === assetState.renderToken) renderAssetBrowser(); });
}

async function loadAssetBrowser() {
  if (!state.projectRoot) { assetState.items = []; renderAssetBrowser(); return; }
  try {
    assetState.items = await api.projectAssets(state.projectRoot);
    if (assetState.selected && !assetState.items.some((a) => a.file === assetState.selected.file)) {
      assetState.selected = null;
      $('asset-preview').innerHTML = '<span class="muted">Select an asset to preview it or insert its Volt declaration.</span>';
    }
    renderAssetBrowser();
  } catch (err) { toast(`Could not list project assets: ${err.message}`, true); }
}

function assetIdentifier(asset) {
  const stem = asset.name.replace(/\.[^.]+$/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  return `asset_${stem || 'file'}`;
}
function insertAssetDeclaration(asset) {
  if (!asset?.supported) return;
  if (state.target !== 'html') { toast('Asset declarations are available in #html Volt games.', true); return; }
  const name = assetIdentifier(asset), file = asset.file.replace(/\\/g, '/');
  const quotedFile = JSON.stringify(file);
  const declaration = asset.category === 'Models' ? `model3d ${name} = ${quotedFile}`
    : asset.category === 'Textures' ? `image ${name} = ${quotedFile}`
      : asset.category === 'Video' ? `video ${name} = ${quotedFile}`
        : `audio ${name} = ${quotedFile}`;
  editor.replaceSelection(`${declaration}\n`);
  setDirty(true); scheduleCompile(); editor.focus();
}

async function selectProjectAsset(file) {
  const asset = assetState.items.find((item) => item.file === file);
  if (!asset) return;
  assetState.selected = asset; renderAssetBrowser();
  const preview = $('asset-preview'), token = ++assetState.previewToken;
  if (!asset.supported) {
    preview.innerHTML = `<b>${escapeHtml(asset.name)}</b><p class="asset-reason">${escapeHtml(asset.reason)}</p>`;
    return;
  }
  preview.innerHTML = `<b>${escapeHtml(asset.name)}</b><span> · ${escapeHtml(asset.label)} · ${assetSize(asset.size)}</span><div class="asset-preview-content muted">Loading preview…</div><div class="asset-actions"><button class="link-btn" id="btn-insert-asset">Insert Volt declaration</button><span class="muted">${escapeHtml(asset.file)}</span></div>`;
  $('btn-insert-asset').onclick = () => insertAssetDeclaration(asset);
  if (asset.category === 'Models') {
    preview.querySelector('.asset-preview-content').textContent = 'GLB model is ready to reference from a Volt game. Previewing models in the Asset Browser is not supported yet.';
    return;
  }
  try {
    const data = await api.readProjectAsset(state.projectRoot, asset.file);
    if (token !== assetState.previewToken || assetState.selected?.file !== asset.file) return;
    const content = preview.querySelector('.asset-preview-content');
    if (asset.category === 'Textures') content.innerHTML = `<img alt="Preview of ${escapeHtml(asset.name)}" src="${data}">`;
    else if (asset.category === 'Video') content.innerHTML = `<video controls preload="none" src="${data}" style="max-width:100%">Video preview is not supported by this system.</video>`;
    else content.innerHTML = `<audio controls preload="none" src="${data}">Audio preview is not supported by this system.</audio>`;
  } catch (err) {
    if (token === assetState.previewToken) preview.querySelector('.asset-preview-content').textContent = err.message;
  }
}

async function importProjectAssets() {
  if (!state.projectRoot) { toast('Open a project folder before importing assets.', true); return; }
  const result = await api.importProjectAssets(state.projectRoot);
  if (!result) return;
  if (!Array.isArray(result)) { toast(result.error || 'Could not import assets.', true); return; }
  await loadAssetBrowser();
  toast(`Imported ${result.length} asset${result.length === 1 ? '' : 's'} into Assets/`);
}

async function refreshProjectTree() {
  if (!state.projectRoot) { state.projectFiles = []; renderProjectTree(); await loadAssetBrowser(); return; }
  try { state.projectFiles = await api.projectFiles(state.projectRoot); }
  catch (err) { state.projectFiles = []; toast(`Could not read project files: ${err.message}`, true); }
  renderProjectTree();
  await loadAssetBrowser();
}

function activateDocument(doc, compile = true) {
  if (!doc) return;
  state.activeDoc = doc;
  state.filePath = doc.filePath || null;
  editor.swapDoc(doc.cm);
  $('target-select').disabled = !doc.isEntry;
  updateTitle(); renderDocumentTabs(); renderProjectTree();
  editor.refresh();
  if (doc.isEntry && compile) compileNow();
  else if (!doc.isEntry) {
    clearError();
    $('output-info').textContent = 'Save this script to compile the project';
    setStatus(`Editing project script: ${doc.relativePath}`, '');
  }
  editor.focus();
}

function addDocument(content, filePath, relativePath, isEntry = false) {
  const doc = { cm: new CodeMirror.Doc(content, 'volt'), filePath: filePath || null, relativePath: relativePath || null, isEntry, dirty: false };
  state.documents.push(doc);
  if (isEntry) state.entryDoc = doc;
  return doc;
}

function loadDocument(content, filePath, options = {}) {
  state.documents = [];
  state.activeDoc = null;
  state.entryDoc = null;
  state.filePath = filePath || null;
  const oldProjectRoot = state.projectRoot;
  state.projectRoot = options.projectRoot || (filePath ? pathDir(filePath) : null);
  if (oldProjectRoot !== state.projectRoot) {
    assetState.items = []; assetState.selected = null;
    assetState.previewToken++; assetState.renderToken++;
    $('asset-preview').innerHTML = '<span class="muted">Select an asset to preview it or insert its Volt declaration.</span>';
  }
  state.entryFile = options.entryFile || (filePath && state.projectRoot ? projectRelative(filePath, state.projectRoot) : null);
  state.assetDir = options.assetDir || null;
  state.suggestedName = options.suggestedName || (state.entryFile ? pathBase(state.entryFile) : 'my_program.volt');
  const doc = addDocument(content, filePath, state.entryFile, true);
  state.target = directiveTarget(content);
  setTarget(state.target);
  activateDocument(doc, false);
  syncDirty();
  refreshProjectTree();
  compileNow();
}

function openProjectEntry(root, relative, content, files) {
  const full = pathJoin(root, relative);
  state.projectFiles = files || [];
  state.assetDir = root;
  loadDocument(content, full, { projectRoot: root, entryFile: relative, assetDir: root });
}

async function chooseEntryFile(files) {
  if (!files.length) return null;
  if (files.length === 1) return files[0];
  return new Promise((resolve) => {
    const items = files.map((f) => `<button class="example" data-entry="${escapeHtml(f)}"><h4>${escapeHtml(f)}</h4><p>Open as the project game file</p></button>`).join('');
    modal('Choose the game file', `<p>Select the main .volt file for this project.</p><div class="examples">${items}</div>`, [{ label: 'Cancel' }]).then(() => resolve(null));
    $('modal-body').querySelectorAll('[data-entry]').forEach((b) => b.onclick = () => { $('modal').classList.add('hidden'); resolve(b.dataset.entry); });
  });
}

async function openProject() {
  if (!(await confirmDiscard())) return;
  const project = await api.openProject();
  if (!project) return;
  if (project.error) { toast(project.error, true); return; }
  const entry = project.entry || await chooseEntryFile(project.files || []);
  if (!entry) { toast('Choose a project with a .volt game file.', true); return; }
  try { openProjectEntry(project.root, entry, await api.readProjectScript(project.root, entry), project.files); }
  catch (err) { toast(`Could not open project: ${err.message}`, true); }
  toast(`Opened project: ${project.manifest?.name || pathBase(project.root)}`);
}

async function openProjectFromDetails(project) {
  if (!(await confirmDiscard())) return;
  try { openProjectEntry(project.projectRoot, project.entryFile, project.content, await api.projectFiles(project.projectRoot)); }
  catch (err) { toast(`Could not open project: ${err.message}`, true); return; }
  toast(`Opened project: ${project.name}`);
}

async function confirmDiscard() {
  if (!anyDirty()) return true;
  const choice = await modal('Unsaved changes',
    `<p>${state.documents.filter((d) => d.dirty).map((d) => `<b>${escapeHtml(pathBase(d.filePath || d.relativePath || state.suggestedName))}</b>`).join(', ')} ${state.documents.filter((d) => d.dirty).length === 1 ? 'has' : 'have'} changes that aren't saved.</p>`,
    [{ label: 'Cancel' }, { label: "Don't save" }, { label: 'Save All', primary: true }]);
  if (choice === 0) return false;
  if (choice === 2) return saveAll();
  return true;
}

async function newFile() {
  if (!(await confirmDiscard())) return;
  const keys = Object.keys(LANGS);
  const cards = keys.map((k, i) => `<button class="new-card" data-i="${i}"><span class="group">${LANGS[k].group}</span><b>${LANGS[k].label}</b><span>${LANGS[k].blurb}</span></button>`).join('');
  const picked = await new Promise((resolve) => {
    modal('New Volt file', `<p>What do you want to make?</p><div class="new-grid">${cards}</div>`, [{ label: 'Cancel' }]).then(() => resolve(null));
    document.querySelectorAll('.new-card').forEach((c) => {
      c.onclick = () => { $('modal').classList.add('hidden'); resolve(keys[Number(c.dataset.i)]); };
    });
    const current = document.querySelector(`.new-card[data-i="${keys.indexOf(state.target)}"]`);
    if (current) current.focus();
  });
  if (!picked) return;
  loadDocument(STARTER[picked], null);
  state.suggestedName = 'my_program.volt';
  setDirty(false);
}

async function openFile() {
  if (!(await confirmDiscard())) return;
  const r = await api.open();
  if (r) { loadDocument(r.content, r.path, { projectRoot: r.projectRoot }); toast(`Opened ${baseName(r.path)}`); }
}

async function saveFile(saveAs = false) {
  const doc = state.activeDoc;
  if (!doc) return false;
  if (!doc.isEntry) {
    if (!state.projectRoot || !doc.relativePath) { toast('Open a project folder before saving a script.', true); return false; }
    try {
      await api.writeProjectScript(state.projectRoot, doc.relativePath, doc.cm.getValue());
      doc.dirty = false; syncDirty();
      const functionName = (doc.cm.getValue().match(/^\s*fn\s+([A-Za-z_]\w*)\s*\(/m) || [])[1] || '';
      notifyWorldStudioScriptSaved(doc.relativePath, functionName);
      setStatus(`Saved ${doc.relativePath}`, 'ok');
      return true;
    } catch (err) { toast(`Could not save script: ${err.message}`, true); return false; }
  }
  const r = await api.save({ filePath: doc.filePath, content: doc.cm.getValue(), saveAs, suggestedName: state.suggestedName });
  if (!r) return false;
  doc.filePath = r.path; doc.relativePath = projectRelative(r.path, r.projectRoot); state.filePath = r.path;
  state.projectRoot = r.projectRoot; state.entryFile = doc.relativePath; state.assetDir = null;
  doc.dirty = false; syncDirty(); refreshProjectTree();
  setStatus(`Saved ${baseName(r.path)}`, 'ok');
  return true;
}

async function saveAll() {
  const active = state.activeDoc;
  const docs = [...state.documents].filter((d) => d.dirty).sort((a, b) => Number(b.isEntry) - Number(a.isEntry));
  for (const doc of docs) {
    activateDocument(doc, false);
    if (!(await saveFile(false))) {
      if (active) activateDocument(active, false);
      return false;
    }
  }
  if (active) activateDocument(active, false);
  return true;
}

async function openProjectFile(relative) {
  if (!state.projectRoot) return;
  const entryPath = pathJoin(state.projectRoot, relative);
  let doc = state.documents.find((d) => d.filePath === entryPath || d.relativePath === relative);
  if (!doc) {
    try { doc = addDocument(await api.readProjectScript(state.projectRoot, relative), entryPath, relative, relative === state.entryFile); }
    catch (err) { toast(`Could not open ${relative}: ${err.message}`, true); return; }
  }
  if (doc.isEntry) state.entryDoc = doc;
  activateDocument(doc);
}

async function closeDocument(doc) {
  if (!doc || doc.isEntry) return;
  if (doc.dirty) {
    const choice = await modal('Unsaved script', `<p><b>${escapeHtml(doc.relativePath)}</b> has unsaved changes.</p>`, [{ label: 'Cancel' }, { label: "Don't save" }, { label: 'Save', primary: true }]);
    if (choice === 0) return;
    if (choice === 2) { activateDocument(doc, false); if (!(await saveFile())) return; }
  }
  const index = state.documents.indexOf(doc);
  state.documents.splice(index, 1);
  if (state.activeDoc === doc) activateDocument(state.entryDoc || state.documents[0]);
  syncDirty();
}

// ---------------------------------------------------------------------
//  Compiling
// ---------------------------------------------------------------------
function clearError() {
  if (!state.errorMark) return;
  const { line, widget } = state.errorMark;
  editor.removeLineClass(line, 'background', 'line-error');
  editor.setGutterMarker(line, 'error-gutter', null);
  widget.clear();
  state.errorMark = null;
}

// Does this open document correspond to the file the compiler named? The
// compiler reports the path as it was imported ("Scripts/script.volt"), so
// match on the tail of the path.
function docIsFile(doc, file) {
  if (!doc || !file) return false;
  const want = String(file).replace(/\\/g, '/').toLowerCase();
  const have = String(doc.filePath || doc.name || '').replace(/\\/g, '/').toLowerCase();
  return have === want || have.endsWith('/' + want) || have.split('/').pop() === want.split('/').pop();
}

function showError(line, message, file) {
  clearError();
  state.errorFile = file || '';
  // The compile always runs on the entry document, so an error can belong
  // to a file other than the one being looked at. Marking it here anyway -
  // and clamping the line to fit - is how a perfectly good '}' at the end
  // of an imported file ends up underlined in red. Say where it is instead.
  if (file && !docIsFile(state.activeDoc, file)) return;
  if (!line || line > editor.lineCount()) return;
  const ln = Math.max(0, Math.min(editor.lineCount() - 1, (line || 1) - 1));
  editor.addLineClass(ln, 'background', 'line-error');
  const marker = document.createElement('span');
  marker.className = 'error-marker';
  marker.textContent = '!';
  editor.setGutterMarker(ln, 'error-gutter', marker);
  const box = document.createElement('div');
  box.className = 'error-widget';
  box.textContent = message;
  const widget = editor.addLineWidget(ln, box, { coverGutter: false, noHScroll: true });
  state.errorMark = { line: ln, widget };
}

function setTarget(target) {
  const L = LANGS[target] || LANGS.cpp;
  state.target = target;
  $('target-select').value = target;
  $('output-lang').textContent = L.label;
  $('status-target').textContent = L.label;
  document.body.classList.toggle('script-mode', !L.board);
  $('board-wrap').classList.toggle('hidden', target !== 'cpp');
  $('port-wrap').classList.toggle('hidden', !L.board);
  $('btn-refresh').classList.toggle('hidden', !L.board);
  { const b = $('btn-debug'); if (b) b.classList.toggle('hidden', target !== 'html'); }
  output.setOption('mode', L.mode);
  updatePrimaryButton();
}

// The yellow button is Upload for boards, Run for scripts, Preview for pages, Stop while running
const ICONS = {
  upload: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  run: '<path d="M7 4.5v15l12-7.5z" fill="currentColor"/>',
  preview: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
};
function updatePrimaryButton() {
  const b = $('btn-upload');
  const L = LANGS[state.target] || LANGS.cpp;
  let kind;
  let label;
  let title;
  if (state.running) { kind = 'stop'; label = 'Stop'; title = 'Stop the running program (Shift+F5)'; }
  else if (state.uploading) { kind = 'upload'; label = 'Uploading…'; title = 'Uploading'; }
  else if (L.board) { kind = 'upload'; label = 'Upload'; title = 'Send the program to your board (Ctrl+U)'; }
  else if (state.target === 'html') { kind = 'preview'; label = 'Preview'; title = 'Show the page in the preview window (F5)'; }
  else { kind = 'run'; label = 'Run'; title = 'Run the script (F5)'; }
  b.classList.toggle('run', kind === 'run' || kind === 'preview');
  b.classList.toggle('stop', kind === 'stop');
  b.classList.toggle('running', state.uploading);
  b.disabled = state.uploading;
  b.title = title;
  $('primary-icon').innerHTML = ICONS[kind];
  b.querySelector('span').textContent = label;
}

let compileTimer = null;
function scheduleCompile() {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(compileNow, 250);
}

async function compileNow() {
  const r = await api.compile({ source: state.entryDoc?.cm.getValue() || editor.getValue(), filePath: compileFilePath(), assetDir: state.assetDir || state.projectRoot });
  state.lastResult = r;
  if (r.ok) {
    clearError();
    if (r.target !== state.target) setTarget(r.target);
    const scroll = output.getScrollInfo();
    output.setValue(r.code);
    output.scrollTo(scroll.left, scroll.top);
    const lines = r.code.split('\n').length;
    $('output-info').textContent = `${lines} lines · updates as you type`;
    setStatus(`✓ No errors · compiles to ${LANGS[r.target].label}`, 'ok');
  } else {
    showError(r.line, r.message, r.file);
    $('output-info').textContent = 'Fix the error to update';
    setStatus(`✗ ${r.file ? r.file + ' ' : ''}Line ${r.line}: ${r.message}`, 'error');
  }
  return r;
}

async function compileAndSave() {
  const filePath = compileFilePath();
  if (anyDirty() && !(await saveAll())) return;
  const r = await api.build({ filePath, source: state.entryDoc?.cm.getValue() || editor.getValue(), assetDir: state.assetDir || state.projectRoot });
  showTab('bottom', 'console');
  if (!r.ok) {
    await compileNow();
    logLine(`✗ ${r.file ? r.file + ' ' : ''}Line ${r.line}: ${r.message}\n`, 'error');
    jumpToError();
    return;
  }
  await compileNow();
  if (r.outFile) {
    logLine(`✓ Compiled. Saved ${r.outFile}\n`, 'ok');
    toast(`Compiled → ${baseName(r.outFile)}`);
  } else {
    logLine('✓ Compiled with no errors. Save your .volt file to also save the output file next to it.\n', 'ok');
  }
}

function jumpToError() {
  // the error may be in another open file - go to that tab first
  if (state.errorFile && !docIsFile(state.activeDoc, state.errorFile)) {
    const doc = state.documents.find((d) => docIsFile(d, state.errorFile));
    if (doc) {
      activateDocument(doc);
      const r = state.lastResult;
      if (r && !r.ok) showError(r.line, r.message, r.file);
    }
    return;
  }
  if (!state.errorMark) return;
  editor.setCursor(state.errorMark.line, 0);
  editor.scrollIntoView(null, 120);
  editor.focus();
}
$('status').addEventListener('click', () => { if ($('status').classList.contains('error')) jumpToError(); });

// Rewrites the first line (#c++, #python, #html ...) when a language is picked
function switchTarget(target) {
  const directive = LANGS[target].directive;
  for (let i = 0; i < editor.lineCount(); i++) {
    const text = editor.getLine(i).trim();
    if (text === '' || text.startsWith('//')) continue;
    if (/^#(c\+\+|cpp|arduino|python|py|micropython|ruby|rb|js|javascript|node|html|web)$/i.test(text)) {
      editor.replaceRange(directive, { line: i, ch: 0 }, { line: i, ch: editor.getLine(i).length });
      return;
    }
    break;
  }
  editor.replaceRange(`${directive}\n`, { line: 0, ch: 0 });
}
$('target-select').addEventListener('change', (e) => {
  const target = e.target.value;
  switchTarget(target);
  const L = LANGS[target];
  toast(L.board ? `Now compiling to ${L.label}` : `Now compiling to ${L.label}. Press ${target === 'html' ? 'Preview' : 'Run'} to try it`);
  editor.focus();
});

editor.on('change', () => { setDirty(true); scheduleCompile(); });
editor.on('cursorActivity', () => {
  const c = editor.getCursor();
  $('status-cursor').textContent = `Ln ${c.line + 1}, Col ${c.ch + 1}`;
});

// ---------------------------------------------------------------------
//  Console
// ---------------------------------------------------------------------
function logLine(text, kind = 'info') {
  const el = $('console');
  // A program's 'clear' sends the terminal clear-screen code; wipe the console for it
  const CLEAR = '\x1b[2J';
  if (text.includes(CLEAR)) {
    el.textContent = '';
    text = text.slice(text.lastIndexOf(CLEAR) + CLEAR.length);
  }
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  if (!text) return;
  const span = document.createElement('span');
  span.className = kind;
  span.textContent = text;
  el.appendChild(span);
  while (el.childNodes.length > 2000) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}
api.onConsole(({ text, kind }) => logLine(text, kind));

$('btn-clear').addEventListener('click', () => {
  const active = document.querySelector('.tabs[data-group="bottom"] > button.active').dataset.tab;
  $(active === 'monitor' ? 'monitor' : 'console').textContent = '';
});

// ---------------------------------------------------------------------
//  Boards and ports
// ---------------------------------------------------------------------
function fillBoards() {
  const sel = $('board-select');
  sel.innerHTML = BOARDS.map(([fqbn, name]) => `<option value="${fqbn}">${name}</option>`).join('');
  sel.value = state.settings.board || 'arduino:avr:uno';
  if (!sel.value) sel.value = 'arduino:avr:uno';
}
$('board-select').addEventListener('change', (e) => api.setSettings({ board: e.target.value }));

let lastPortKey = '';
async function refreshPorts(manual = false) {
  if (manual) $('btn-refresh').classList.add('spinning');
  const { ports, error } = await api.ports();
  if (manual) setTimeout(() => $('btn-refresh').classList.remove('spinning'), 400);
  const key = ports.map((p) => p.path).join('|');
  if (key === lastPortKey && !manual) return;
  const previous = $('port-select').value || state.settings.port;
  const sel = $('port-select');

  if (!ports.length) {
    sel.innerHTML = '<option value="">No board found</option>';
    if (manual) toast(error ? `Couldn't list ports: ${error}` : 'No board found. Is it plugged in with a data USB cable?', !!error);
  } else {
    sel.innerHTML = ports.map((p) => `<option value="${escapeHtml(p.path)}" data-fqbn="${p.fqbn || ''}">${escapeHtml(p.label)}</option>`).join('');
    sel.value = ports.some((p) => p.path === previous) ? previous : ports[0].path;
    // A new board was plugged in
    if (lastPortKey && ports.length > lastPortKey.split('|').filter(Boolean).length) {
      toast(`Board connected: ${ports.find((p) => !lastPortKey.split('|').includes(p.path)).label}`);
    }
    onPortChosen(false);
  }
  lastPortKey = key;
}

function onPortChosen(announce = true) {
  const opt = $('port-select').selectedOptions[0];
  if (!opt || !opt.value) return;
  api.setSettings({ port: opt.value });
  const fqbn = opt.dataset.fqbn;
  if (fqbn && $('board-select').value !== fqbn && BOARDS.some(([f]) => f === fqbn)) {
    $('board-select').value = fqbn;
    api.setSettings({ board: fqbn });
    if (announce) toast(`Board type set to ${BOARDS.find(([f]) => f === fqbn)[1]}`);
  }
}
$('port-select').addEventListener('change', () => onPortChosen(true));
$('btn-refresh').addEventListener('click', () => refreshPorts(true));
setInterval(() => { if (document.hasFocus() && !state.uploading) refreshPorts(false); }, 3000);

// ---------------------------------------------------------------------
//  Upload
// ---------------------------------------------------------------------
// Runs a script, or shows a page in the preview window
async function run() {
  if (state.running) { await api.stop(); return; }
  const r = await compileNow();
  if (!r.ok) { jumpToError(); toast(`Fix line ${r.line} first`, true); return; }
  if (anyDirty() && state.projectRoot && !(await saveAll())) return;
  showTab('bottom', 'console');
  if (state.target !== 'html') $('console').textContent = '';
  const res = await api.run({ filePath: compileFilePath(), source: state.entryDoc?.cm.getValue() || editor.getValue(), assetDir: state.assetDir || state.projectRoot });
  if (res.ok && res.preview) {
    setStatus('✓ Page shown in the preview window', 'ok');
  } else if (!res.ok) {
    if (res.message) logLine(`${res.message}\n`, 'error');
    if (res.missing) {
      const links = { python: 'https://www.python.org/downloads/', ruby: 'https://rubyinstaller.org/' };
      const choice = await modal(`${res.missing === 'python' ? 'Python' : 'Ruby'} isn't installed`,
        `<p>Volt turned your program into ${res.missing === 'python' ? 'Python' : 'Ruby'}, but this computer doesn't have ${res.missing === 'python' ? 'Python' : 'Ruby'} installed to run it.</p>` +
        (res.missing === 'python' ? '<p>When installing, tick <b>"Add python.exe to PATH"</b>.</p>' : '<p>Pick the installer marked <b>recommended</b>.</p>') +
        '<p class="muted">You can still press Compile to save the file, or switch to JavaScript, which runs without installing anything.</p>',
        [{ label: 'Close' }, { label: 'Open download page', primary: true }]);
      if (choice === 1) api.openExternal(links[res.missing]);
    }
    setStatus('✗ Could not run. See the console', 'error');
  }
}

api.onRunState(({ running }) => {
  state.running = running;
  $('console-input').classList.toggle('hidden', !running);
  if (running) setTimeout(() => $('stdin-input').focus(), 50);
  setStatus(running ? 'Running… (type answers in the console)' : 'Ready', running ? 'busy' : '');
  updatePrimaryButton();
});

$('console-input').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('stdin-input');
  logLine(`${input.value}\n`, 'echo');
  await api.sendInput(`${input.value}\n`);
  input.value = '';
});

async function upload() {
  if (!(LANGS[state.target] || LANGS.cpp).board) { run(); return; }
  if (state.uploading) return;
  const r = await compileNow();
  if (!r.ok) { jumpToError(); toast(`Fix line ${r.line} first`, true); return; }
  const port = $('port-select').value;
  if (!port) {
    await refreshPorts(true);
    if (!$('port-select').value) {
      modal('No board found',
        '<p>Plug your board into a USB port, then press the refresh button next to the port list.</p>' +
        '<p class="muted">Tip: some USB cables only charge and can\'t send data. If nothing shows up, try another cable.</p>');
      return;
    }
  }
  if (anyDirty() && state.projectRoot && !(await saveAll())) return;

  showTab('bottom', 'console');
  $('console').textContent = '';
  setStatus('Uploading…', 'busy');
  const res = await api.upload({
    filePath: compileFilePath(),
    source: state.entryDoc?.cm.getValue() || editor.getValue(),
    port: $('port-select').value,
    fqbn: $('board-select').value,
  });
  if (res.ok) {
    logLine('✓ Upload complete!\n', 'ok');
    setStatus('✓ Uploaded to your board', 'ok');
    toast('Uploaded! Your board is running the new program.');
  } else {
    if (res.message) logLine(`${res.message}\n`, 'error');
    setStatus('✗ Upload failed. See the console for details', 'error');
    if (res.needsCli) showToolsCheck();
  }
}

api.onUploadState(({ running }) => {
  state.uploading = running;
  updatePrimaryButton();
});

async function showToolsCheck() {
  const s = await api.toolsStatus();
  const row = (ok, title, detail) => `<div class="check-row"><span class="mark ${ok ? 'ok' : 'no'}">${ok ? '✓' : '✗'}</span><div><b>${title}</b><br><span class="muted">${detail}</span></div></div>`;
  const html =
    row(!!s.arduinoCli, 'arduino-cli (for #c++ uploads)', s.arduinoCli
      ? `Found: <code>${escapeHtml(s.arduinoCli)}</code><br>${escapeHtml(s.cliVersion || '')}`
      : 'Not found. Install the <b>Arduino IDE 2</b> from arduino.cc (Volt Studio uses the arduino-cli inside it), or choose an arduino-cli.exe yourself.') +
    row(s.serialport, 'USB serial (ports, monitor, #micropython uploads)', s.serialport ? 'Ready' : 'Missing from this build');
  const it = await api.interpreters();
  const extra =
    row(!!it.python, 'Python (for #python scripts)', it.python ? escapeHtml(it.python.version) : 'Not found. Install it from python.org and tick "Add python.exe to PATH".') +
    row(!!it.ruby, 'Ruby (for #ruby scripts)', it.ruby ? escapeHtml(it.ruby.version) : 'Not found. Install it from rubyinstaller.org.') +
    row(!!it.js, 'JavaScript (for #js scripts)', it.js ? escapeHtml(it.js.version) : 'Missing');
  const choice = await modal('Setup check', html + extra, [{ label: 'Choose arduino-cli…' }, { label: 'Close', primary: true }]);
  if (choice === 0) {
    const p = await api.chooseCli();
    if (p) toast(`Using ${baseName(p)}`);
  }
}

// ---------------------------------------------------------------------
//  Serial monitor
// ---------------------------------------------------------------------
function setMonitorUi(open) {
  state.monitorOpen = open;
  $('btn-monitor').textContent = open ? 'Disconnect' : 'Connect';
  $('monitor-dot').classList.toggle('on', open);
  $('monitor-input').disabled = !open;
  $('btn-send').disabled = !open;
}

async function toggleMonitor() {
  showTab('bottom', 'monitor');
  if (state.monitorOpen) {
    await api.monitorClose();
    setMonitorUi(false);
    return;
  }
  const port = $('port-select').value;
  if (!port) { toast('Pick a port first', true); return; }
  const baud = Number($('baud-select').value);
  const r = await api.monitorOpen({ port, baud });
  if (!r.ok) { appendMonitor(`[${r.message}]\n`); toast(r.message, true); return; }
  api.setSettings({ baud });
  appendMonitor(`[Connected to ${port} at ${baud} baud]\n`);
}

let pendingMonitor = '';
let monitorFrame = null;
function appendMonitor(text) {
  pendingMonitor += text.replace(/\r\n?/g, '\n');
  if (monitorFrame) return;
  monitorFrame = requestAnimationFrame(() => {
    const el = $('monitor');
    el.textContent = (el.textContent + pendingMonitor).slice(-150000);
    pendingMonitor = '';
    monitorFrame = null;
    if ($('autoscroll').checked) el.scrollTop = el.scrollHeight;
  });
}
api.onMonitorData(appendMonitor);
api.onMonitorState((s) => {
  setMonitorUi(s.open);
  if (!s.open && s.message) appendMonitor(`[${s.message}]\n`);
});

async function sendMonitor() {
  const input = $('monitor-input');
  if (!input.value) return;
  await api.monitorSend(`${input.value}\n`);
  input.value = '';
}
$('btn-monitor').addEventListener('click', toggleMonitor);
$('btn-send').addEventListener('click', sendMonitor);
$('monitor-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMonitor(); });

// MicroPython talks at 115200, Serial.begin in Volt's C++ uses 9600
let lastTargetForBaud = null;
setInterval(() => {
  if (state.target !== lastTargetForBaud && !state.monitorOpen) {
    $('baud-select').value = state.target === 'micropython' ? '115200' : '9600';
    lastTargetForBaud = state.target;
  }
}, 500);

// ---------------------------------------------------------------------
//  Reference and examples
// ---------------------------------------------------------------------
const slug = (text) => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&#39;|'|&\w+;/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '');

async function loadReference() {
  const md = await api.reference();
  // The inline suggestions read their built-in signatures straight out of
  // this same document, so they can never offer syntax the reference does
  // not describe (see renderer/ghost.js).
  if (window.VoltGhost && window.VoltGhost.learn) {
    try { window.VoltGhost.learn(md); } catch (e) { console.warn('Could not read signatures from the reference', e); }
  }
  marked.use({
    renderer: {
      heading(text, level) {
        return `<h${level} id="${slug(text)}">${text}</h${level}>`;
      },
    },
  });
  const el = $('reference');
  el.innerHTML = marked.parse(md);

  // Colour the code blocks and add copy buttons
  el.querySelectorAll('pre code').forEach((code) => {
    const lang = (code.className.match(/language-(\S+)/) || [])[1];
    const mode = { volt: 'volt', cpp: 'text/x-c++src', 'c++': 'text/x-c++src', python: 'python', ruby: 'ruby', js: 'javascript', javascript: 'javascript', html: 'htmlmixed', css: 'css' }[lang];
    const text = code.textContent;
    if (mode) {
      code.classList.add('cm-s-volt');
      code.textContent = '';
      CodeMirror.runMode(text, mode, code);
    }
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.textContent = 'Copy';
    btn.onclick = () => { navigator.clipboard.writeText(text); btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = 'Copy'; }, 1200); };
    code.parentElement.appendChild(btn);
  });

  el.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#')) {
      const target = document.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      api.openExternal(href);
    }
  });
}

async function loadExamples() {
  const list = await api.examples();
  const box = $('examples');
  box.innerHTML = '';
  list.forEach((ex) => {
    const lang = LANGS[directiveTarget(ex.content)];
    const b = document.createElement('button');
    b.className = 'example';
    b.innerHTML = `<h4>${escapeHtml(ex.name.replace(/^\d+_/, '').replace(/_/g, ' '))} <span class="lang-pill">${lang.short}</span></h4><p>${escapeHtml(ex.description)}</p>`;
    b.onclick = async () => {
      if (!(await confirmDiscard())) return;
      if (ex.projectRoot && Array.isArray(ex.files)) {
        openProjectEntry(ex.projectRoot, ex.entryFile, ex.content, ex.files);
        toast(`Opened project example: ${ex.name}`);
      } else {
        loadDocument(ex.content, null, { assetDir: ex.assetDir || null });
        state.suggestedName = `${ex.name.replace(/^\d+_/, '')}.volt`;
        setDirty(false);
        toast(`Loaded example: ${ex.name}. Save it to keep your changes.`);
      }
    };
    box.appendChild(b);
  });
}

// ---------------------------------------------------------------------
//  Addons / plugins
// ---------------------------------------------------------------------
// Dynamically-added side tabs for "panel" plugins (built once per rescan,
// since the set of plugins can change if the user drops a new one in).
let panelTabEls = []; // { button, body } pairs added to the DOM
function clearPanelTabs() {
  panelTabEls.forEach(({ button, body }) => { button.remove(); body.remove(); });
  panelTabEls = [];
}

function addPanelTab(plugin) {
  const name = `panel-${plugin.id}`;
  const nav = document.querySelector('.tabs[data-group="side"]');
  const button = document.createElement('button');
  button.dataset.tab = name;
  button.textContent = (plugin.manifest.panel && plugin.manifest.panel.title) || plugin.manifest.name;
  nav.appendChild(button);

  const body = document.createElement('div');
  body.className = 'tab-body';
  body.dataset.panel = name;
  const frame = document.createElement('iframe');
  frame.sandbox = 'allow-scripts';
  frame.style.cssText = 'flex:1;border:0;width:100%;height:100%;background:#fff;';
  body.appendChild(frame);
  $('side-pane').appendChild(body);

  // Loaded lazily: a panel (World Studio's Three.js scene especially) only
  // gets a real src - and starts actually running - once its tab is opened
  // for the first time, not at startup for every installed panel plugin.
  panelTabEls.push({ button, body, frame, urlPromise: api.pluginsPanelUrl({ id: plugin.id }), loaded: false });
}

function loadPanelIfNeeded(name) {
  const entry = panelTabEls.find((p) => p.body.dataset.panel === name);
  if (!entry || entry.loaded) return;
  entry.loaded = true;
  entry.urlPromise.then((url) => { if (url) entry.frame.src = url; });
}

function notifyWorldStudioScriptSaved(relative, fn) {
  for (const panel of panelTabEls) {
    if (panel.frame && /world-studio/i.test(panel.button?.textContent || '')) {
      try { panel.frame.contentWindow.postMessage({ voltHost: 1, type: 'scriptSaved', file: relative, fn }, '*'); } catch { /* panel may be reloading */ }
    }
  }
}

function scriptSlug(name) {
  const slug = String(name || 'World Script').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  return slug || 'world_script';
}

async function openWorldStudioScript(entry, message, reply) {
  if (!state.projectRoot) { reply({ type: 'scriptOpenFailed', message: 'Open or save this game inside a project folder first.' }); return; }
  const requested = typeof message.file === 'string' ? message.file : '';
  let relative = requested, fn = typeof message.fn === 'string' ? message.fn : '';
  try {
    if (!relative) {
      const stem = scriptSlug(message.name);
      let candidateFn = `world_${stem}`;
      let suffix = 1;
      relative = `Scripts/${stem}.volt`;
      while (state.projectFiles.includes(relative)) { relative = `Scripts/${stem}_${++suffix}.volt`; candidateFn = `world_${stem}_${suffix}`; }
      const legacy = String(message.code || '').replace(/\r/g, '').split('\n').filter((line, i, all) => !(i === all.length - 1 && !line.trim()));
      const body = legacy.some((line) => line.trim()) ? legacy.map((line) => line.trim() ? `  ${line}` : '').join('\n') : '  // Add this script\'s behavior here.\n  // Use PLAYER_X, PLAYER_Y, PLAYER_Z and the VFX helpers from the game file.';
      const result = await api.createProjectScript(state.projectRoot, relative, `// World Studio script: ${message.name || 'World Script'}\nfn ${candidateFn}() {\n${body}\n}\n`);
      if (!result.created) { await openWorldStudioScript(entry, { ...message, file: relative, fn: candidateFn }, reply); return; }
      fn = candidateFn;
    }
    const content = await api.readProjectScript(state.projectRoot, relative);
    const declared = [...content.matchAll(/^\s*fn\s+([A-Za-z_]\w*)\s*\(/gm)].map((m) => m[1]);
    if (!declared.includes(fn)) fn = declared[0] || '';
    if (!state.projectFiles.includes(relative)) { state.projectFiles.push(relative); state.projectFiles.sort(); renderProjectTree(); }
    await openProjectFile(relative);
    reply({ type: 'scriptOpened', objectId: message.objectId, file: relative, fn });
  } catch (err) { reply({ type: 'scriptOpenFailed', message: err.message || 'Could not open script file.' }); }
}

// Recomputes a fresh id the same way UI Maker's own hydrate() does (see
// plugins/ui-maker/index.html) - scan every screen, element and preset id
// already in the doc and return one past the max, so a piece Arc adds
// never collides with anything UI Maker itself assigns later.
function nextUiMakerId(uiMaker) {
  let maxId = 0;
  for (const s of uiMaker.screens || []) {
    maxId = Math.max(maxId, Number(s.id) || 0);
    for (const el of s.elements || []) maxId = Math.max(maxId, Number(el.id) || 0);
  }
  for (const p of uiMaker.presets || []) maxId = Math.max(maxId, Number(p.id) || 0);
  return maxId + 1;
}

const AI_UI_PIECE_KINDS = ['box', 'button'];

async function applyAiUiPiece(entry, m, reply) {
  if (!state.projectRoot) {
    reply({ type: 'aiUiPieceApplied', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' });
    return;
  }
  const piece = m.piece && typeof m.piece === 'object' ? m.piece : null;
  if (!piece || !AI_UI_PIECE_KINDS.includes(piece.kind)) {
    reply({ type: 'aiUiPieceApplied', req: m.req, ok: false, error: 'Unsupported UI piece.' });
    return;
  }
  try {
    const data = await api.readGameData(state.projectRoot);
    if (!data.uiMaker || typeof data.uiMaker !== 'object') {
      data.uiMaker = { activeScreenId: null, screens: [], presets: [], target: 'game', pageTitle: '', pageDescription: '', pageFile: '' };
    }
    if (!Array.isArray(data.uiMaker.screens)) data.uiMaker.screens = [];
    if (!data.uiMaker.screens.length) {
      data.uiMaker.screens.push({ id: nextUiMakerId(data.uiMaker), name: 'Screen 1', canvasW: 1280, canvasH: 720, visibleAtStart: true, transition: '', elements: [] });
    }
    if (!data.uiMaker.activeScreenId || !data.uiMaker.screens.some((s) => s.id === data.uiMaker.activeScreenId)) {
      data.uiMaker.activeScreenId = data.uiMaker.screens[0].id;
    }
    const screen = data.uiMaker.screens.find((s) => s.id === data.uiMaker.activeScreenId) || data.uiMaker.screens[0];
    if (!Array.isArray(screen.elements)) screen.elements = [];
    const off = (screen.elements.length % 6) * 24;
    const label = String(piece.label || (piece.kind === 'button' ? 'Button' : 'Label text')).trim().slice(0, 40) || (piece.kind === 'button' ? 'Button' : 'Label text');

    let el;
    if (piece.kind === 'button') {
      // Matches UI Maker's own newButton() defaults exactly (see addButton()
      // in plugins/ui-maker/index.html) - a Arc-made button looks and
      // behaves no differently from one placed by hand.
      el = { id: nextUiMakerId(data.uiMaker), kind: 'button', x: 20 + off, y: 20 + off, w: 22, h: 9, unit: 'pct', bg: '#ffd23f', color: '#1b1600', padding: 10, radius: 8, fontSize: 16, text: label, action: 'script', linkUrl: '', linkNewTab: false, file: '', fn: '', targetScreen: null, scriptPending: false };
    } else {
      el = { id: nextUiMakerId(data.uiMaker), kind: 'box', x: 20 + off, y: 20 + off, w: 28, h: 14, unit: 'pct', bg: '#ffd23f', color: '#1b1600', padding: 10, radius: 8, fontSize: 16, text: label };
    }

    let scripted = false;
    if (piece.kind === 'button' && piece.action && String(piece.action).trim()) {
      const scriptLine = String(piece.action).trim().slice(0, 120).replace(/"/g, "'");
      const scriptResult = await new Promise((resolve) => {
        openWorldStudioScript(entry, { name: label, code: `print "${scriptLine}"` }, resolve);
      });
      if (scriptResult && scriptResult.type === 'scriptOpened') {
        el.file = scriptResult.file;
        el.fn = scriptResult.fn;
        scripted = true;
      }
    }

    screen.elements.push(el);
    await api.writeGameData(state.projectRoot, data);
    for (const panel of panelTabEls) {
      if (panel.frame) { try { panel.frame.contentWindow.postMessage({ voltHost: 1, type: 'gameDataUpdated', data }, '*'); } catch { /* panel may be reloading */ } }
    }
    reply({ type: 'aiUiPieceApplied', req: m.req, ok: true, kind: piece.kind, label, screenName: screen.name, scripted });
  } catch (err) {
    reply({ type: 'aiUiPieceApplied', req: m.req, ok: false, error: err.message || 'Could not add that to the UI.' });
  }
}

// "to be done in ui maker" - same bounded-access shape as applyAiUiPiece
// above, but for a whole connected flow at once: ai/assistant.js hands
// over a pure data plan (screens + elements, no ids yet, 'targetScreen'
// as an index into its own array), and this is the one place that turns
// it into real UI Maker screens with real ids and real navigation wiring
// - the model and the rest of ai/assistant.js never touch the project's
// actual game-data file or get real screen ids to invent with.
const AI_UI_FLOW_ELEMENT_KINDS = ['box', 'button'];
async function applyAiUiFlow(entry, m, reply) {
  if (!state.projectRoot) {
    reply({ type: 'aiUiFlowApplied', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' });
    return;
  }
  const plan = Array.isArray(m.screens) ? m.screens.slice(0, 8) : null;
  if (!plan || !plan.length) {
    reply({ type: 'aiUiFlowApplied', req: m.req, ok: false, error: 'No screens to add.' });
    return;
  }
  try {
    const data = await api.readGameData(state.projectRoot);
    if (!data.uiMaker || typeof data.uiMaker !== 'object') {
      data.uiMaker = { activeScreenId: null, screens: [], presets: [], target: 'game', pageTitle: '', pageDescription: '', pageFile: '' };
    }
    if (!Array.isArray(data.uiMaker.screens)) data.uiMaker.screens = [];

    // Create every new screen first (with real ids) so a 'showScreen'
    // button on an earlier screen can target a later one, in either
    // direction, before any elements are added.
    const newScreens = plan.map((s) => {
      const screen = { id: nextUiMakerId(data.uiMaker), name: String((s && s.name) || 'Screen').trim().slice(0, 40) || 'Screen', canvasW: 1280, canvasH: 720, visibleAtStart: !!(s && s.visibleAtStart), transition: '', elements: [] };
      data.uiMaker.screens.push(screen);
      return screen;
    });

    let scripted = false;
    for (let i = 0; i < plan.length; i++) {
      const planEls = Array.isArray(plan[i] && plan[i].elements) ? plan[i].elements : [];
      const realScreen = newScreens[i];
      for (let j = 0; j < planEls.length && j < 12; j++) {
        const planEl = planEls[j] || {};
        if (!AI_UI_FLOW_ELEMENT_KINDS.includes(planEl.kind)) continue;
        const off = (j % 6) * 24;
        const rawText = String(planEl.text || '').trim();
        const isButton = planEl.kind === 'button';
        const text = (rawText || (isButton ? 'Button' : 'Label text')).slice(0, isButton ? 40 : 140);
        const el = isButton
          ? { id: nextUiMakerId(data.uiMaker), kind: 'button', x: 20 + off, y: 20 + off, w: 22, h: 9, unit: 'pct', bg: '#ffd23f', color: '#1b1600', padding: 10, radius: 8, fontSize: 16, text, action: 'script', linkUrl: '', linkNewTab: false, file: '', fn: '', targetScreen: null, scriptPending: false }
          : { id: nextUiMakerId(data.uiMaker), kind: 'box', x: 20 + off, y: 20 + off, w: 56, h: 14, unit: 'pct', bg: '#ffd23f', color: '#1b1600', padding: 10, radius: 8, fontSize: 16, text };

        if (isButton && planEl.action === 'showScreen' && Number.isInteger(planEl.targetScreen) && newScreens[planEl.targetScreen]) {
          el.action = 'showScreen';
          el.targetScreen = newScreens[planEl.targetScreen].id;
        } else if (isButton && planEl.action === 'script' && String(planEl.script || '').trim()) {
          const scriptLine = String(planEl.script).trim().slice(0, 120).replace(/"/g, "'");
          const scriptResult = await new Promise((resolve) => {
            openWorldStudioScript(entry, { name: text, code: `print "${scriptLine}"` }, resolve);
          });
          if (scriptResult && scriptResult.type === 'scriptOpened') {
            el.file = scriptResult.file;
            el.fn = scriptResult.fn;
            scripted = true;
          }
        }
        realScreen.elements.push(el);
      }
    }

    if (!data.uiMaker.activeScreenId || !data.uiMaker.screens.some((s) => s.id === data.uiMaker.activeScreenId)) {
      data.uiMaker.activeScreenId = newScreens[0].id;
    }

    await api.writeGameData(state.projectRoot, data);
    for (const panel of panelTabEls) {
      if (panel.frame) { try { panel.frame.contentWindow.postMessage({ voltHost: 1, type: 'gameDataUpdated', data }, '*'); } catch { /* panel may be reloading */ } }
    }
    reply({ type: 'aiUiFlowApplied', req: m.req, ok: true, screenNames: newScreens.map((s) => s.name), scripted });
  } catch (err) {
    reply({ type: 'aiUiFlowApplied', req: m.req, ok: false, error: err.message || 'Could not add that UI flow.' });
  }
}

async function loadPlugins() {
  const plugins = await api.pluginsList();

  // Library tab: every "library" plugin's snippet files, click-to-insert
  const box = $('library');
  box.innerHTML = '';
  const libraries = plugins.filter((p) => !p.broken && p.manifest.type === 'library');
  if (!libraries.length) {
    box.innerHTML = '<p class="ai-empty">No library addons installed. Drop a folder with a plugin.json into the plugins folder to add one.</p>';
  }
  for (const p of libraries) {
    for (const snip of (p.manifest.snippets || [])) {
      const b = document.createElement('button');
      b.className = 'example';
      b.innerHTML = `<h4>${escapeHtml(snip.label || snip.file)} <span class="lang-pill">${escapeHtml(p.manifest.name)}</span></h4><p>${escapeHtml(snip.description || '')}</p>`;
      b.onclick = async () => {
        const code = await api.pluginsReadFile({ id: p.id, file: snip.file });
        if (code == null) { toast(`Could not read ${snip.file}`, true); return; }
        editor.replaceSelection(code.endsWith('\n') ? code : `${code}\n`);
        toast(`Inserted ${snip.label || snip.file}`);
        editor.focus();
      };
      box.appendChild(b);
    }
  }

  // Panel tabs: one new side tab per "panel" plugin
  clearPanelTabs();
  plugins.filter((p) => !p.broken && p.manifest.type === 'panel' && !['gameplay-studio', 'rpg-studio'].includes(p.id)).forEach(addPanelTab);
}
$('btn-plugins-folder').addEventListener('click', () => api.pluginsOpenFolder());
$('btn-plugins-rescan').addEventListener('click', async () => { await api.pluginsRescan(); await loadPlugins(); toast('Rescanned plugins'); });

// ---------------------------------------------------------------------
//  Panel bridge: lets a "panel" addon talk to the editor with postMessage.
//  Panels stay sandboxed (no Node, no filesystem) - they can only ask for
//  these few things. See docs/PLUGINS.md ("Talking to the editor").
// ---------------------------------------------------------------------
let sideWidthBeforeWide = null;
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (!m || m.voltPanel !== 1) return;
  const entry = panelTabEls.find((p) => p.frame && p.frame.contentWindow === ev.source);
  if (!entry) return;   // only our own panel frames may talk to the editor
  const reply = (msg) => { try { entry.frame.contentWindow.postMessage(Object.assign({ voltHost: 1 }, msg), '*'); } catch (e) { /* frame went away */ } };
  const code = typeof m.code === 'string' && m.code.length < 4000000 ? m.code : null;
  switch (m.type) {
    case 'hello': reply({ type: 'hello', version: 1 }); break;
    case 'getGameData':
      if (!state.projectRoot) { reply({ type: 'gameData', req: m.req, data: null, error: 'Open or save this game in a project folder first.' }); break; }
      api.readGameData(state.projectRoot)
        .then((data) => reply({ type: 'gameData', req: m.req, data }))
        .catch((err) => reply({ type: 'gameData', req: m.req, data: null, error: err.message }));
      break;
    case 'saveGameData':
      if (!state.projectRoot) { reply({ type: 'gameDataSaved', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' }); break; }
      if (!m.data || m.data.schema !== 'volt-game-project' || JSON.stringify(m.data).length > 8 * 1024 * 1024) {
        reply({ type: 'gameDataSaved', req: m.req, ok: false, error: 'Invalid or oversized game data.' }); break;
      }
      api.writeGameData(state.projectRoot, m.data)
        .then((result) => {
          for (const panel of panelTabEls) {
            if (panel.frame && panel !== entry) {
              try { panel.frame.contentWindow.postMessage({ voltHost: 1, type: 'gameDataUpdated', data: m.data }, '*'); } catch {}
            }
          }
          reply({ type: 'gameDataSaved', req: m.req, ok: true, result });
        })
        .catch((err) => reply({ type: 'gameDataSaved', req: m.req, ok: false, error: err.message }));
      break;
    case 'getSource': reply({ type: 'source', req: m.req, source: state.entryDoc?.cm.getValue() || editor.getValue() }); break;
    // AI assistant (ai/assistant.js, main process) - a small local model
    // downloaded once, never an external API call.
    case 'aiStatus':
      api.aiStatus().then((status) => reply({ type: 'aiStatus', req: m.req, ...status }));
      break;
    case 'aiDownload':
      api.aiDownload().then((result) => reply({ type: 'aiDownloaded', req: m.req, ...result }));
      break;
    case 'aiGenerate':
      api.aiGenerate(String(m.name || ''), String(m.description || ''))
        .then((result) => reply({ type: 'aiGenerated', req: m.req, ...result }));
      break;
    case 'aiChat': {
      const projectSource = state.entryDoc?.cm.getValue() || editor.getValue() || '';
      // "allow it to use my assets" - the folder pictures actually live in
      // (same resolution Run/Build already use for 'picture'/'image').
      const assetDir = state.assetDir || state.projectRoot || null;
      api.aiChat(Array.isArray(m.history) ? m.history : [], String(m.message || ''), projectSource, assetDir)
        .then((result) => reply({ type: 'aiChatReply', req: m.req, ...result }));
      break;
    }
    // "give it search access and access to pixabay" - the panel is a
    // sandboxed iframe with no api.* of its own, so it reaches Pixabay and
    // its own settings only through these bridge cases, same pattern as
    // every other privileged action above.
    case 'aiPixabaySearch':
      api.searchPixabay(String(m.query || ''))
        .then((result) => reply({ type: 'aiPixabayResults', req: m.req, ...result }));
      break;
    case 'aiPixabaySave':
      if (!state.projectRoot) { reply({ type: 'aiPixabaySaved', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' }); break; }
      api.savePixabayPhoto(state.projectRoot, m.photo || {})
        .then((result) => reply({ type: 'aiPixabaySaved', req: m.req, ...result }))
        .catch((err) => reply({ type: 'aiPixabaySaved', req: m.req, ok: false, error: err.message }));
      break;
    // "give it some desktop access ... read/write files in the project
    // folder" - Arc gets no filesystem access of its own, just these three
    // bridge calls, which reuse the exact same project:list/readScript/
    // createScript channels (and the approvedProjectRoots sandbox behind
    // them) the editor's own file explorer already uses.
    case 'aiConvertFile':
      api.aiConvertFile(String(m.name || ''), String(m.content || ''))
        .then((result) => reply({ type: 'aiConverted', req: m.req, ...result }))
        .catch((err) => reply({ type: 'aiConverted', req: m.req, ok: false, error: err.message }));
      break;
    case 'aiListProjectFiles':
      if (!state.projectRoot) { reply({ type: 'aiProjectFiles', req: m.req, ok: false, error: 'Open a project folder before asking about its files.' }); break; }
      api.projectFiles(state.projectRoot)
        .then((files) => reply({ type: 'aiProjectFiles', req: m.req, ok: true, files }))
        .catch((err) => reply({ type: 'aiProjectFiles', req: m.req, ok: false, error: err.message }));
      break;
    case 'aiReadProjectFile':
      if (!state.projectRoot) { reply({ type: 'aiProjectFileRead', req: m.req, ok: false, error: 'Open a project folder before reading a file.' }); break; }
      api.readProjectScript(state.projectRoot, String(m.file || ''))
        .then((content) => reply({ type: 'aiProjectFileRead', req: m.req, ok: true, file: m.file, content }))
        .catch((err) => reply({ type: 'aiProjectFileRead', req: m.req, ok: false, error: err.message }));
      break;
    case 'aiWriteProjectFile':
      if (!state.projectRoot) { reply({ type: 'aiProjectFileWritten', req: m.req, ok: false, error: 'Open a project folder before creating or changing a file.' }); break; }
      (async () => {
        try {
          const existing = (state.projectFiles || []).includes(m.file);
          const result = existing
            ? await api.writeProjectScript(state.projectRoot, String(m.file || ''), String(m.content || ''))
            : await api.createProjectScript(state.projectRoot, String(m.file || ''), String(m.content || ''));
          await refreshProjectTree();
          reply({ type: 'aiProjectFileWritten', req: m.req, ok: true, file: m.file, created: !existing, ...result });
        } catch (err) {
          reply({ type: 'aiProjectFileWritten', req: m.req, ok: false, error: err.message });
        }
      })();
      break;
    case 'aiGetSettings':
      reply({
        type: 'aiSettings',
        req: m.req,
        pixabayApiKey: state.settings.pixabayApiKey || '',
        joltWebSearchEnabled: state.settings.joltWebSearchEnabled !== false,
        arcUserName: state.settings.arcUserName || '',
        arcOnboarded: !!state.settings.arcOnboarded,
      });
      break;
    case 'aiSetSettings': {
      const patch = {};
      if (typeof m.pixabayApiKey === 'string') patch.pixabayApiKey = m.pixabayApiKey.trim();
      if (typeof m.joltWebSearchEnabled === 'boolean') patch.joltWebSearchEnabled = m.joltWebSearchEnabled;
      // One-time install intro ("add name and what you do one time") - the
      // panel sends this once, right after the person submits their name.
      if (typeof m.arcUserName === 'string') patch.arcUserName = m.arcUserName.trim().slice(0, 40);
      if (typeof m.arcOnboarded === 'boolean') patch.arcOnboarded = m.arcOnboarded;
      api.setSettings(patch).then((saved) => {
        state.settings = saved || state.settings;
        reply({ type: 'aiSettingsSaved', req: m.req, ok: true });
      }).catch((err) => reply({ type: 'aiSettingsSaved', req: m.req, ok: false, error: err.message }));
      break;
    }
    case 'openScript': openWorldStudioScript(entry, m, reply); break;
    // Arc ("allow it to also edit ui maker... safe access to the whole of
    // volt"): add a single UI Maker piece (box/button) to the project's
    // shared game-data file, reusing the exact same getGameData/
    // saveGameData path and gameDataUpdated broadcast any other panel
    // uses - Arc gets no filesystem access of its own, just this one
    // bounded, already-validated bridge call. Only called after the user
    // explicitly confirms in the chat panel.
    case 'aiApplyUiPiece': applyAiUiPiece(entry, m, reply); break;
    case 'aiApplyUiFlow': applyAiUiFlow(entry, m, reply); break;
    // A panel (World Studio's model import, a future UI editor's image
    // import) hands over raw bytes it already read with its own file
    // picker; this is the only way those bytes ever become a real file in
    // the project's Assets folder, since the sandboxed iframe has no
    // filesystem access of its own.
    case 'saveAsset':
      if (!state.projectRoot) { reply({ type: 'assetSaved', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' }); break; }
      api.importAssetBytes(state.projectRoot, String(m.name || ''), String(m.base64 || ''))
        .then((result) => reply({ type: 'assetSaved', req: m.req, ...result }))
        .catch((err) => reply({ type: 'assetSaved', req: m.req, ok: false, error: err.message }));
      break;
    case 'getScript': {
      // UI Maker's "Update from script": hand back the main game file's text
      // (the entry document - same file "Insert into game" writes to).
      const d = (state.entryDoc && state.entryDoc.cm) || editor.getDoc();
      reply({ type: 'scriptText', req: m.req, text: d.getValue() });
      break;
    }
    case 'readAsset':
      if (!state.projectRoot) { reply({ type: 'assetRead', req: m.req, ok: false, error: 'Open a project folder first.' }); break; }
      Promise.resolve().then(() => api.readProjectAsset(state.projectRoot, String(m.file || '')))
        .then((data) => reply({ type: 'assetRead', req: m.req, ok: true, data }))
        .catch((err) => reply({ type: 'assetRead', req: m.req, ok: false, error: err.message }));
      break;
    case 'savePage':
      if (!state.projectRoot) { reply({ type: 'pageSaved', req: m.req, ok: false, error: 'Open or save this game in a project folder first.' }); break; }
      if (!api.savePage) { reply({ type: 'pageSaved', req: m.req, ok: false, error: 'Update Volt Studio to save pages.' }); break; }
      api.savePage(state.projectRoot, String(m.name || 'index'), String(m.content || ''), !!m.open)
        .then((result) => { reply({ type: 'pageSaved', req: m.req, ...result }); if (result.ok) refreshProjectTree(); })
        .catch((err) => reply({ type: 'pageSaved', req: m.req, ok: false, error: err.message }));
      break;
    case 'insert': {
      if (code == null) break;
      const toInsert = code.endsWith('\n') ? code : `${code}\n`;
      // "Insert into game" must always land in the main game file (the
      // entry document) - not whichever tab happens to be open in the
      // editor right now. Adding a button in UI Maker auto-creates and
      // silently switches to that button's own script file in the
      // background (see createButtonScript/openWorldStudioScript), so by
      // the time the user presses "Insert into game" the visible tab is
      // often that script file, not game.volt. Inserting into `editor`
      // directly used to paste the generated UI code into whatever tab
      // was on screen while Run/Compile kept reading the untouched entry
      // file - so the button looked inserted but never actually worked.
      const entryCm = state.entryDoc && state.entryDoc.cm;
      const targetDoc = entryCm || editor.getDoc();
      const targetIsVisible = editor.getDoc() === targetDoc;
      // A panel's generated block (the UI Maker is the one that uses this
      // today) starts and ends with a fixed pair of comment lines. If this
      // same block was inserted before, replace it in place instead of
      // pasting another full copy underneath - which used to leave old,
      // now-stale screens/buttons/wiring sitting alongside the new ones
      // (still in the page, still clickable, just reflecting whatever they
      // did before your last edit in the panel).
      const startLine = toInsert.split('\n', 1)[0];
      const endLineMatch = /^\/\/ --- end of .+ generated code ---$/m.exec(toInsert);
      let replaced = false;
      const current = targetDoc.getValue();
      if (/^\/\/ --- .+ generated .+ - edit freely from here down ---$/.test(startLine) && endLineMatch) {
        const endLine = endLineMatch[0];
        const startIdx = current.indexOf(startLine);
        const endIdx = startIdx === -1 ? -1 : current.indexOf(endLine, startIdx);
        if (startIdx !== -1 && endIdx !== -1) {
          let replaceEnd = endIdx + endLine.length;
          if (current[replaceEnd] === '\n') replaceEnd += 1; // consume the old block's trailing newline too
          targetDoc.replaceRange(toInsert, targetDoc.posFromIndex(startIdx), targetDoc.posFromIndex(replaceEnd));
          replaced = true;
        }
      }
      if (!replaced) {
        // Never paste above the program's target line (#html, #js...): the
        // compiler reads the first non-comment line as the target, so a
        // generated block landing above it - which happens whenever the
        // cursor is still at the very top of the file - turned the whole
        // program into a C++ board sketch.
        let directiveLine = -1;
        for (let i = 0; i < targetDoc.lineCount(); i++) {
          const t = targetDoc.getLine(i).trim();
          if (t === '' || t.startsWith('//')) continue;
          if (/^#[A-Za-z][\w+-]*$/.test(t) && !/^#(include|define|ifdef|ifndef|endif|pragma|undef)$/i.test(t)) directiveLine = i;
          break;
        }
        const cur = targetDoc.getCursor('from');
        if (targetIsVisible && directiveLine >= 0 && cur.line <= directiveLine) {
          const at = { line: directiveLine, ch: targetDoc.getLine(directiveLine).length };
          targetDoc.replaceRange('\n' + toInsert.replace(/\n$/, ''), at, at);
        } else if (targetIsVisible) {
          targetDoc.replaceSelection(toInsert);
        } else {
          // There's no cursor to speak of in a document that isn't on
          // screen, so append at the end rather than guessing a position.
          const end = targetDoc.posFromIndex(current.length);
          const sep = current && !current.endsWith('\n') ? '\n' : '';
          targetDoc.replaceRange(sep + toInsert, end, end);
        }
      }
      if (!targetIsVisible) {
        // Bring the main game file into view so the user can actually see
        // what just got inserted, instead of it landing somewhere unseen.
        const targetDocObj = state.documents.find((d) => d.cm === targetDoc);
        if (targetDocObj) activateDocument(targetDocObj);
      }
      editor.focus();
      break;
    }
    case 'replace':   // one undo step in the code editor (Ctrl+Z)
      if (code != null) {
        const doc = state.entryDoc || state.activeDoc;
        doc.cm.setValue(code); doc.cm.setCursor(0, 0); doc.dirty = true; syncDirty(); compileNow();
        if (m.run) run();
      }
      break;
    case 'toast': if (typeof m.text === 'string') toast(m.text.slice(0, 200), !!m.error); break;
    case 'assetList':   // which models a library plugin ships
      api.pluginsListAssets({ id: String(m.plugin || '') })
        .then((files) => reply({ type: 'assetList', req: m.req, files: files || [] }))
        .catch(() => reply({ type: 'assetList', req: m.req, files: [] }));
      break;
    case 'asset':   // a model a library plugin ships, so the panel can show it
      api.pluginsReadAsset({ id: String(m.plugin || ''), file: String(m.file || '') })
        .then((base64) => reply({ type: 'asset', req: m.req, file: m.file, base64 }))
        .catch(() => reply({ type: 'asset', req: m.req, file: m.file, base64: null }));
      break;
    case 'wide': {   // a panel can ask for more room (and give it back)
      const root = document.documentElement.style;
      if (m.on) {
        if (sideWidthBeforeWide === null) sideWidthBeforeWide = root.getPropertyValue('--side-width');
        root.setProperty('--side-width', `${Math.max(280, Math.min(window.innerWidth - 380, Math.round(window.innerWidth * 0.78)))}px`);
      } else if (sideWidthBeforeWide !== null) {
        if (sideWidthBeforeWide) root.setProperty('--side-width', sideWidthBeforeWide); else root.removeProperty('--side-width');
        sideWidthBeforeWide = null;
      }
      editor.refresh(); output.refresh();
      break;
    }
  }
});

// Download progress for the AI assistant comes from the main process, not
// from a panel asking - broadcast it to every open panel so whichever one
// (there's only ever the ai-assistant panel today) started the download can
// show it; the others just ignore a message type they don't recognize.
api.onAiDownloadProgress(({ pct }) => {
  for (const panel of panelTabEls) {
    if (panel.frame) { try { panel.frame.contentWindow.postMessage({ voltHost: 1, type: 'aiDownloadProgress', pct }, '*'); } catch { /* frame went away */ } }
  }
});

// ---------------------------------------------------------------------
//  Resizing the panels
// ---------------------------------------------------------------------
function makeDraggable(handle, onMove) {
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    handle.classList.add('dragging');
    const move = (ev) => { onMove(ev); editor.refresh(); output.refresh(); };
    const up = () => {
      handle.classList.remove('dragging');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}
makeDraggable($('divider-v'), (e) => {
  const width = Math.max(280, Math.min(window.innerWidth - 360, window.innerWidth - e.clientX));
  document.documentElement.style.setProperty('--side-width', `${width}px`);
});
makeDraggable($('divider-h'), (e) => {
  const height = Math.max(90, Math.min(window.innerHeight - 220, window.innerHeight - e.clientY - 26));
  document.documentElement.style.setProperty('--bottom-height', `${height}px`);
});

function setFontSize(px) {
  const size = Math.max(11, Math.min(26, px));
  state.settings.fontSize = size;
  document.documentElement.style.setProperty('--code-size', `${size}px`);
  editor.refresh();
  output.refresh();
  api.setSettings({ fontSize: size });
}

// ---------------------------------------------------------------------
//  Buttons and menu
// ---------------------------------------------------------------------
$('btn-new').addEventListener('click', newFile);
$('btn-open').addEventListener('click', openFile);
$('btn-project').addEventListener('click', openProject);
$('btn-project-refresh').addEventListener('click', refreshProjectTree);
$('btn-assets-refresh').addEventListener('click', loadAssetBrowser);
$('btn-assets-import').addEventListener('click', importProjectAssets);
$('asset-search').addEventListener('input', renderAssetBrowser);
$('asset-category').addEventListener('change', renderAssetBrowser);
$('asset-browser').addEventListener('click', (e) => { const b = e.target.closest('[data-asset-file]'); if (b) selectProjectAsset(b.dataset.assetFile); });
$('project-files').addEventListener('click', (e) => {
  const d = e.target.closest('[data-project-dir]');
  if (d) { const k = d.dataset.projectDir; if (state.collapsedDirs.has(k)) state.collapsedDirs.delete(k); else state.collapsedDirs.add(k); renderProjectTree(); return; }
  const b = e.target.closest('[data-project-file]'); if (b) openProjectFile(b.dataset.projectFile);
});
$('project-files').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const f = e.target.closest('[data-project-file]'), d = e.target.closest('[data-project-dir]');
  projectMenu(e.clientX, e.clientY, f ? { file: f.dataset.projectFile } : d ? { dir: d.dataset.projectDir } : {});
});
$('btn-project-new').addEventListener('click', () => newProjectFile(''));
$('search-form').addEventListener('submit', (e) => { e.preventDefault(); runProjectSearch(); });
$('document-tabs').addEventListener('click', (e) => {
  const close = e.target.closest('[data-close-doc]');
  if (close) { e.stopPropagation(); closeDocument(state.documents[Number(close.dataset.closeDoc)]); return; }
  const tab = e.target.closest('[data-doc]'); if (tab) activateDocument(state.documents[Number(tab.dataset.doc)]);
});
{
  let drag = false;
  $('project-divider').addEventListener('mousedown', (e) => { drag = true; e.preventDefault(); });
  window.addEventListener('mousemove', (e) => { if (drag) document.documentElement.style.setProperty('--project-width', `${Math.max(140, Math.min(420, e.clientX))}px`); });
  window.addEventListener('mouseup', () => { drag = false; });
}
$('btn-save').addEventListener('click', () => saveFile());
$('btn-compile').addEventListener('click', compileAndSave);
$('btn-upload').addEventListener('click', upload);
$('btn-copy-output').addEventListener('click', () => {
  navigator.clipboard.writeText(output.getValue());
  toast('Output code copied');
});
$('btn-open-output').addEventListener('click', async () => {
  const filePath = compileFilePath();
  if (!filePath) { toast('Save your .volt file first'); return; }
  await api.build({ filePath, source: state.entryDoc?.cm.getValue() || editor.getValue(), assetDir: state.assetDir || state.projectRoot });
  api.openOutput(filePath);
});

const MENU = {
  new: newFile,
  open: openFile,
  save: () => saveFile(),
  saveAs: () => saveFile(true),
  openOutput: () => $('btn-open-output').click(),
  find: () => editor.execCommand('find'),
  comment: () => editor.toggleComment(),
  compile: compileAndSave,
  upload,
  stop: () => { if (state.running) api.stop(); },
  openInBrowser: async () => { if (!(await api.openInBrowser())) toast('Preview an #html page first'); },
  monitor: toggleMonitor,
  refreshPorts: () => refreshPorts(true),
  installCore: async () => {
    showTab('bottom', 'console');
    const board = $('board-select').value;
    await api.installCore(board);
  },
  installServo: async () => { showTab('bottom', 'console'); await api.installLib('Servo'); },
  toolsCheck: showToolsCheck,
  chooseCli: async () => { const p = await api.chooseCli(); if (p) toast(`Using ${baseName(p)}`); },
  zoomIn: () => setFontSize((state.settings.fontSize || 15) + 1),
  zoomOut: () => setFontSize((state.settings.fontSize || 15) - 1),
  reference: () => showTab('side', 'reference'),
  examples: () => showTab('side', 'examples'),
  library: () => showTab('side', 'library'),
  about: async () => {
    const info = await api.info();
    modal('Volt Studio',
      `<p><b>Volt Studio ${escapeHtml(info.version)}</b> · Volt language ${escapeHtml(info.voltVersion)}</p>` +
      '<p>Write Volt, compile to Arduino C++ or MicroPython, and upload to your board in one click.</p>');
  },
};
// ---------------------------------------------------------------------
//  Project file management: new / rename (move) / duplicate / trash /
//  reveal / copy path, quick open (Ctrl+P) and search (Ctrl+Shift+F)
// ---------------------------------------------------------------------
function askText(title, label, value, hint) {
  return new Promise((resolve) => {
    modal(title, `<label class="ask-label">${escapeHtml(label)}<input type="text" id="ask-input" value="${escapeHtml(value || '')}" spellcheck="false"></label>${hint ? `<p class="ask-hint">${escapeHtml(hint)}</p>` : ''}`,
      [{ label: 'Cancel' }, { label: 'OK', primary: true }]).then((i) => resolve(i === 1 ? ($('ask-input')?.dataset.final ?? null) : null));
    const inp = $('ask-input');
    // remember the typed value before the modal tears the body down
    const keep = () => { inp.dataset.final = inp.value; };
    inp.addEventListener('input', keep); keep();
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); keep(); $('modal-actions').lastChild.click(); } });
    setTimeout(() => { inp.focus(); const dot = inp.value.lastIndexOf('.'); inp.setSelectionRange(Math.max(0, inp.value.lastIndexOf('/') + 1), dot > 0 ? dot : inp.value.length); }, 0);
  });
}
function cleanVoltPath(p) {
  let v = String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  if (!v) return '';
  if (!/\.volt$/i.test(v)) v += '.volt';
  return v;
}
async function newProjectFile(dir) {
  if (!state.projectRoot) { toast('Open a project folder first (File > Open folder).', true); return; }
  const suggestion = (dir ? dir + '/' : 'Scripts/') + 'new_script.volt';
  const answer = await askText('New file', 'File name (folders are created for you)', suggestion);
  const rel = cleanVoltPath(answer);
  if (!rel) return;
  if (state.projectFiles.includes(rel)) { toast(`${rel} already exists.`, true); openProjectFile(rel); return; }
  const stem = pathBase(rel).replace(/\.volt$/i, '').replace(/\W+/g, '_');
  try {
    const r = await api.createProjectScript(state.projectRoot, rel, `// ${pathBase(rel)}\nfn ${/^\d/.test(stem) ? '_' + stem : stem}() {\n  \n}\n`);
    if (!r || !r.created) { toast(`${rel} already exists.`, true); }
    await refreshProjectTree();
    await openProjectFile(rel);
  } catch (err) { toast(`Could not create ${rel}: ${err.message}`, true); }
}
// Every file that imports `rel` (by its project path).
async function importersOf(rel) {
  const out = [];
  for (const f of state.projectFiles) {
    if (f === rel) continue;
    const open = state.documents.find((d) => d.relativePath === f);
    let text = open ? open.cm.getValue() : null;
    if (text == null) { try { text = await api.readProjectScript(state.projectRoot, f); } catch (e) { continue; } }
    if (new RegExp(`^\\s*import\\s+"${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'm').test(text)) out.push({ file: f, text, open });
  }
  return out;
}
async function renameProjectFile(rel) {
  if (rel === state.entryFile) { toast('The main game file keeps its name - rename the project folder instead, or move code into another file.', true); return; }
  const answer = await askText('Rename or move', 'New path inside the project', rel, 'Imports of this file, and UI Maker / World Studio buttons that run it, are updated for you.');
  const to = cleanVoltPath(answer);
  if (!to || to === rel) return;
  const open = state.documents.find((d) => d.relativePath === rel);
  if (open && open.dirty) { toast(`Save ${pathBase(rel)} first.`, true); return; }
  const users = await importersOf(rel);
  const r = await api.renameProjectScript(state.projectRoot, rel, to);
  if (!r.ok) { toast(r.error || 'Could not rename.', true); return; }
  // 1) open tab follows the file
  if (open) { open.relativePath = r.file; open.filePath = pathJoin(state.projectRoot, r.file); }
  // 2) import lines in other files
  let fixed = 0;
  const pattern = new RegExp(`^(\\s*import\\s+")${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(")`, 'gm');
  for (const u of users) {
    const next = u.text.replace(pattern, `$1${r.file}$2`);
    if (next === u.text) continue;
    if (u.open) { u.open.cm.setValue(next); u.open.dirty = true; }
    else await api.writeProjectScript(state.projectRoot, u.file, next);
    fixed++;
  }
  // 3) UI Maker / World Studio links stored in the game data
  let relinked = 0;
  try {
    const data = await api.readGameData(state.projectRoot);
    if (data && typeof data === 'object') {
      const walk = (v) => { if (Array.isArray(v)) return v.map(walk); if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = walk(v[k]); return v; } if (v === rel) { relinked++; return r.file; } return v; };
      walk(data);
      if (relinked) await api.writeGameData(state.projectRoot, data);
    }
  } catch (e) { /* no game data - nothing to relink */ }
  await refreshProjectTree();
  renderDocumentTabs(); syncDirty && syncDirty();
  toast(`Renamed to ${r.file}${fixed ? ` · updated ${fixed} import${fixed > 1 ? 's' : ''} (save to keep open files)` : ''}${relinked ? ` · relinked ${relinked} button${relinked > 1 ? 's' : ''}/script link${relinked > 1 ? 's' : ''}` : ''}.`);
}
async function duplicateProjectFile(rel) {
  let n = 2, to;
  do { to = rel.replace(/(\.volt)$/i, `_copy${n > 2 ? n - 1 : ''}$1`); n++; } while (state.projectFiles.includes(to));
  try {
    const text = await api.readProjectScript(state.projectRoot, rel);
    await api.createProjectScript(state.projectRoot, to, text);
    await refreshProjectTree(); await openProjectFile(to);
  } catch (err) { toast(`Could not duplicate: ${err.message}`, true); }
}
async function trashProjectFile(rel) {
  if (rel === state.entryFile) { toast("The main game file can't be moved to the trash from here.", true); return; }
  const users = await importersOf(rel);
  const warn = users.length ? `<p><b>${users.length} file${users.length > 1 ? 's' : ''} import${users.length > 1 ? '' : 's'} it:</b> ${users.map((u) => escapeHtml(u.file)).join(', ')} - they'll stop compiling until you remove that import.</p>` : '';
  const choice = await modal('Move to trash', `<p>Move <b>${escapeHtml(rel)}</b> to the ${navigator.platform.startsWith('Win') ? 'Recycle Bin' : 'Trash'}? You can restore it from there.</p>${warn}`, [{ label: 'Cancel' }, { label: 'Move to trash', primary: true }]);
  if (choice !== 1) return;
  const r = await api.trashProjectScript(state.projectRoot, rel);
  if (!r.ok) { toast(r.error || 'Could not move it to the trash.', true); return; }
  const open = state.documents.find((d) => d.relativePath === rel);
  if (open) { const i = state.documents.indexOf(open); state.documents.splice(i, 1); if (state.activeDoc === open) activateDocument(state.entryDoc || state.documents[0]); }
  await refreshProjectTree(); renderDocumentTabs();
  toast(`Moved ${rel} to the trash.`);
}
function projectMenu(x, y, target) {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  if (!state.projectRoot) return;
  const items = [];
  const dirOf = target.file ? target.file.split('/').slice(0, -1).join('/') : (target.dir || '');
  items.push(['New file' + (dirOf ? ` in ${dirOf}` : ''), () => newProjectFile(dirOf)]);
  if (target.file) {
    items.push(['Open', () => openProjectFile(target.file)]);
    items.push(['Rename / move…', () => renameProjectFile(target.file), target.file === state.entryFile]);
    items.push(['Duplicate', () => duplicateProjectFile(target.file)]);
    items.push(['Copy path', () => { navigator.clipboard.writeText(target.file).then(() => toast(`Copied ${target.file}`)); }]);
    items.push(['Reveal in folder', () => api.revealProjectScript(state.projectRoot, target.file)]);
    items.push(['Move to trash', () => trashProjectFile(target.file), target.file === state.entryFile, true]);
  }
  const m = document.createElement('div'); m.className = 'ctx-menu';
  m.innerHTML = items.map(([label, , disabled, danger], i) => `<button data-i="${i}"${disabled ? ' disabled' : ''}${danger ? ' class="danger"' : ''}>${escapeHtml(label)}</button>`).join('');
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 6) + 'px'; m.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
  m.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (!b || b.disabled) return; m.remove(); items[Number(b.dataset.i)][1](); });
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }), 0);
}
function quickOpen() {
  if (!state.projectRoot) { toast('Open a project folder to jump between its files.', true); return; }
  window.VoltSense.quickPick(state.projectFiles.map((f) => ({ label: pathBase(f), detail: f, run: () => openProjectFile(f) })), 'Go to a file in this project');
}
async function openAt(rel, line, col, len) {
  if (rel !== state.activeDoc?.relativePath) await openProjectFile(rel);
  editor.focus();
  const from = { line, ch: col || 0 }, to = { line, ch: (col || 0) + (len || 0) };
  editor.setSelection(from, to); editor.scrollIntoView(from, 120);
}
async function runProjectSearch() {
  const box = $('search-results'), q = $('search-input').value;
  if (!state.projectRoot) { box.innerHTML = '<div class="search-empty">Open a project folder first.</div>'; return; }
  if (!q.trim()) { box.innerHTML = '<div class="search-empty">Type something to search for.</div>'; return; }
  // Save first? Search reads files on disk - say so when open files have edits.
  const unsaved = state.documents.filter((d) => d.dirty && d.relativePath).length;
  box.innerHTML = '<div class="search-empty">Searching…</div>';
  const r = await api.searchProject(state.projectRoot, q, { caseSensitive: $('search-case').checked, wholeWord: $('search-word').checked });
  if (!r.ok) { box.innerHTML = `<div class="search-empty">${escapeHtml(r.error)}</div>`; return; }
  if (!r.matches.length) { box.innerHTML = `<div class="search-empty">No matches for "${escapeHtml(q)}".${unsaved ? ' (Unsaved edits aren\'t searched - save first.)' : ''}</div>`; return; }
  const byFile = new Map();
  for (const m of r.matches) { if (!byFile.has(m.file)) byFile.set(m.file, []); byFile.get(m.file).push(m); }
  const hl = (m) => escapeHtml(m.text.slice(0, m.col)) + '<mark>' + escapeHtml(m.text.slice(m.col, m.col + m.length)) + '</mark>' + escapeHtml(m.text.slice(m.col + m.length));
  box.innerHTML = `<div class="search-summary">${r.matches.length}${r.truncated ? '+' : ''} match${r.matches.length === 1 ? '' : 'es'} in ${byFile.size} file${byFile.size === 1 ? '' : 's'}${unsaved ? ' · unsaved edits aren\'t searched' : ''}</div>`
    + [...byFile].map(([file, ms]) => `<div class="search-file">${escapeHtml(file)} <small>${ms.length}</small></div>` + ms.map((m) => `<button class="search-hit" data-file="${escapeHtml(file)}" data-line="${m.line}" data-col="${m.col}" data-len="${m.length}"><span class="ln">${m.line + 1}</span><span class="tx">${hl(m)}</span></button>`).join('')).join('');
}
$('search-results').addEventListener('click', (e) => { const b = e.target.closest('.search-hit'); if (b) openAt(b.dataset.file, Number(b.dataset.line), Number(b.dataset.col), Number(b.dataset.len)); });
function findInProject() {
  const btn = document.querySelector('.tabs[data-group="bottom"] [data-tab="search"]'); if (btn) btn.click();
  const sel = editor.getSelection();
  if (sel && !sel.includes('\n')) $('search-input').value = sel;
  setTimeout(() => { $('search-input').focus(); $('search-input').select(); }, 0);
}
Object.assign(MENU, {
  findInProject,
  quickOpen,
  gotoSymbol: () => sense.symbolPicker(),
  gotoDefinition: () => sense.goToDefinition(editor.getCursor()),
});

// ---------------------------------------------------------------------
//  Debugger (#html programs): breakpoints in the gutter, a debug build
//  that pauses at them, stepping, variables and the call stack. The
//  compiler adds the pause hooks; main.js relays between the preview
//  window and this Debug tab.
// ---------------------------------------------------------------------
const dbg = { running: false, paused: false, mark: null };
function bpMarker() { const m = document.createElement('span'); m.className = 'bp-dot'; m.title = 'Breakpoint - click to remove'; m.textContent = '●'; return m; }
function toggleBreakpoint(line) {
  const info = editor.lineInfo(line); if (!info) return;
  const has = info.gutterMarkers && info.gutterMarkers['breakpoint-gutter'];
  editor.setGutterMarker(line, 'breakpoint-gutter', has ? null : bpMarker());
  renderBreakpointList();
  if (dbg.running) api.debugCommand('breakpoints', collectBreakpoints());
}
editor.on('gutterClick', (cm, line, gutter) => { if (gutter === 'breakpoint-gutter' || gutter === 'CodeMirror-linenumbers') toggleBreakpoint(line); });
// Every breakpoint in every open file; the main game file is ''.
function collectBreakpoints() {
  const out = [];
  for (const d of state.documents) {
    const file = d.isEntry ? '' : (d.relativePath || '');
    d.cm.eachLine((lh) => { if (lh.gutterMarkers && lh.gutterMarkers['breakpoint-gutter']) out.push({ file, line: d.cm.getLineNumber(lh) + 1, doc: d }); });
  }
  return out;
}
function docForDebugFile(file) {
  if (!file) return state.entryDoc || state.documents.find((d) => d.isEntry) || state.activeDoc;
  return state.documents.find((d) => docIsFile(d, file)) || null;
}
async function showDebugLine(file, line, cls) {
  clearDebugLine();
  let d = docForDebugFile(file);
  if (!d && file && state.projectRoot) { await openProjectFile(file); d = docForDebugFile(file); }
  if (!d) return;
  if (d !== state.activeDoc) activateDocument(d, false);
  const ln = Math.max(0, Math.min(editor.lineCount() - 1, line - 1));
  editor.addLineClass(ln, 'background', cls || 'debug-line');
  dbg.mark = { doc: d, ln, cls: cls || 'debug-line' };
  editor.scrollIntoView({ line: ln, ch: 0 }, 120);
}
function clearDebugLine() {
  if (!dbg.mark) return;
  const { doc, ln, cls } = dbg.mark;
  if (doc.cm === editor.getDoc()) editor.removeLineClass(ln, 'background', cls);
  else doc.cm.removeLineClass(ln, 'background', cls);
  dbg.mark = null;
}
function setDebugUi(status) {
  const on = (id, v) => { $(id).disabled = !v; };
  on('dbg-continue', dbg.paused); on('dbg-over', dbg.paused); on('dbg-into', dbg.paused); on('dbg-out', dbg.paused);
  on('dbg-pause', dbg.running && !dbg.paused); on('dbg-stop', dbg.running);
  $('dbg-start').disabled = dbg.running;
  $('debug-dot').classList.toggle('on', dbg.running);
  if (status != null) $('dbg-status').textContent = status;
}
const fileLabel = (f) => (f ? f : pathBase(state.entryFile || state.suggestedName || 'your program'));
function renderVars(locals, globals) {
  const rows = (o) => Object.keys(o || {}).map((k) => `<div class="var-row"><span class="var-name">${escapeHtml(k)}</span><span class="var-val">${escapeHtml(String(o[k]))}</span></div>`).join('');
  const l = rows(locals), g = rows(globals);
  $('dbg-vars').innerHTML = (l ? `<div class="var-group">This function</div>${l}` : '') + (g ? `<div class="var-group">Top-level variables</div>${g}` : '') || '<div class="debug-empty">No variables here yet.</div>';
}
function renderBreakpointList() {
  const bps = collectBreakpoints();
  $('dbg-bps').innerHTML = bps.length ? bps.map((b, i) => `<button class="stack-row" data-bp="${i}"><span>${escapeHtml(fileLabel(b.file))}</span><small>line ${b.line}</small></button>`).join('') : '<div class="debug-empty">None - click a line number.</div>';
  $('dbg-bps').onclick = (e) => { const r = e.target.closest('[data-bp]'); if (!r) return; const b = bps[Number(r.dataset.bp)]; activateDocument(b.doc, false); editor.setCursor({ line: b.line - 1, ch: 0 }); editor.scrollIntoView({ line: b.line - 1, ch: 0 }, 120); editor.focus(); };
}
async function startDebug() {
  if (dbg.running) { showTab('bottom', 'debug'); return; }
  if (state.target !== 'html') { toast('The debugger works with #html programs (pages and games). Switch the target to HTML page, or use print to check values.', true); return; }
  const r = await compileNow();
  if (!r.ok) { jumpToError(); toast(`Fix line ${r.line} first`, true); return; }
  if (anyDirty() && state.projectRoot && !(await saveAll())) return;
  showTab('bottom', 'debug');
  const bps = collectBreakpoints().map(({ file, line }) => ({ file, line }));
  const res = await api.debugRun({ filePath: compileFilePath(), source: state.entryDoc?.cm.getValue() || editor.getValue(), assetDir: state.assetDir || state.projectRoot, breakpoints: bps });
  if (!res.ok) { if (res.line) showError(res.line, res.message, res.file); setDebugUi(res.message || 'Could not start debugging.'); return; }
  dbg.running = true; dbg.paused = false;
  setDebugUi(bps.length ? `Running - will stop at ${bps.length} breakpoint${bps.length > 1 ? 's' : ''}.` : 'Running - no breakpoints set, press Pause to stop at the next line.');
}
function debugCmd(cmd) {
  if (!dbg.running) return;
  if (['continue', 'over', 'into', 'out'].includes(cmd) && !dbg.paused) return;
  api.debugCommand(cmd);
}
api.onDebugEvent((ev) => {
  if (!ev || !ev.type) return;
  if (ev.type === 'started') { dbg.running = true; dbg.paused = false; setDebugUi(); }
  else if (ev.type === 'paused') {
    dbg.running = true; dbg.paused = true;
    showDebugLine(ev.file, ev.line);
    renderVars(ev.locals, ev.globals);
    $('dbg-stack').innerHTML = (ev.stack || []).length
      ? ev.stack.map((f, i) => `<button class="stack-row" data-frame="${i}"><span>${escapeHtml(f.name)}()</span><small>${escapeHtml(fileLabel(f.file))} · line ${f.line}</small></button>`).join('') + '<div class="stack-row top"><span>main program</span></div>'
      : '<div class="stack-row top"><span>main program</span></div>';
    $('dbg-stack').onclick = (e) => { const r = e.target.closest('[data-frame]'); if (!r) return; const f = ev.stack[Number(r.dataset.frame)]; showDebugLine(f.file, f.line, 'debug-frame'); };
    setDebugUi(`Paused at ${fileLabel(ev.file)} line ${ev.line} - F8 continue · F10 step over · F11 step into · Shift+F11 step out`);
    showTab('bottom', 'debug');
  } else if (ev.type === 'running') { dbg.paused = false; clearDebugLine(); setDebugUi('Running…'); }
  else if (ev.type === 'error') {
    showTab('bottom', 'debug');
    if (ev.line) showError(ev.line, `Runtime error: ${ev.message}`, ev.file);
    setDebugUi(`Error${ev.line ? ` near ${fileLabel(ev.file)} line ${ev.line}` : ''}: ${ev.message}`);
  } else if (ev.type === 'ended') {
    if (!dbg.running) return;
    dbg.running = false; dbg.paused = false; clearDebugLine();
    $('dbg-stack').innerHTML = '';
    setDebugUi('Debugging stopped (preview closed).');
  }
});
$('btn-debug').addEventListener('click', startDebug);
$('dbg-start').addEventListener('click', startDebug);
$('dbg-continue').addEventListener('click', () => debugCmd('continue'));
$('dbg-over').addEventListener('click', () => debugCmd('over'));
$('dbg-into').addEventListener('click', () => debugCmd('into'));
$('dbg-out').addEventListener('click', () => debugCmd('out'));
$('dbg-pause').addEventListener('click', () => debugCmd('pause'));
$('dbg-stop').addEventListener('click', () => debugCmd('stop'));
renderBreakpointList();
Object.assign(MENU, {
  debug: startDebug,
  debugContinue: () => debugCmd('continue'),
  debugOver: () => debugCmd('over'),
  debugInto: () => debugCmd('into'),
  debugOut: () => debugCmd('out'),
  toggleBreakpoint: () => toggleBreakpoint(editor.getCursor().line),
});

api.onMenu((name) => {
  if (name.startsWith('target:')) { const t = name.slice(7); if (t !== state.target) switchTarget(t); return; }
  if (MENU[name]) MENU[name]();
});
api.onOpenPath(async (filePath) => {
  if (!(await confirmDiscard())) return;
  const r = await api.openPath(filePath);
  if (r) { loadDocument(r.content, r.path); toast(`Opened ${baseName(r.path)}`); }
});

// ---------------------------------------------------------------------
//  Start up
// ---------------------------------------------------------------------
(async function start() {
  const info = await api.info();
  state.settings = info.settings || {};
  $('status-version').textContent = `Volt ${info.voltVersion}`;
  if (state.settings.fontSize) setFontSize(state.settings.fontSize);
  $('baud-select').value = String(state.settings.baud || 9600);
  fillBoards();
  setTarget('cpp');

  const last = await api.lastFile();
  if (last) loadDocument(last.content, last.path);
  else { loadDocument(STARTER.cpp, null); setDirty(false); }

  await Promise.all([loadReference(), loadExamples(), loadPlugins(), refreshPorts(false)]);
  editor.refresh();
  output.refresh();
}());
