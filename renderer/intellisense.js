// =====================================================================
//  Code intelligence for the Volt editor
//    - completions pop up as you type (keywords, commands, your own names)
//    - hovering a command shows its signature and what it does
//    - typing a command's arguments shows its signature above the line
//    - F12 / Ctrl+click (Cmd+click) jumps to where a name is defined,
//      in this file, another open file, or any .volt file in the project
//    - Ctrl+Shift+O lists the functions, variables and types in the file
//  Command docs come from docs/REFERENCE.md itself, so they never drift
//  from the reference guide.
// =====================================================================
/* global CodeMirror */

(function (root) {
  // ---------- pure helpers (also used by test/intellisense-test.js) ----------
  const stripMd = (s) => String(s)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\\\|/g, '|')
    .trim();

  // Split a markdown table row, keeping "|" inside `code` together.
  function cells(row) {
    const out = []; let cur = '', code = false;
    for (let i = 0; i < row.length; i++) {
      const c = row[i];
      if (c === '`') code = !code;
      if (c === '\\' && row[i + 1] === '|') { cur += '|'; i++; continue; }
      if (c === '|' && !code) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    out.push(cur);
    return out.slice(1, -1).map((x) => x.trim());
  }

  // The word a reference row documents: `shader3d id, "name"` -> shader3d,
  // `let b = block3d(...)` -> block3d, `abs(x)` -> abs, `#html` -> skipped.
  function keyOf(sig) {
    let m = /^let\s+\w+\s*=\s*([A-Za-z_]\w*)\s*\(/.exec(sig);
    if (m) return m[1];
    m = /^([A-Za-z_]\w*)/.exec(sig);
    return m ? m[1] : null;
  }

  function parseReference(md) {
    const map = new Map();
    for (const line of String(md || '').split(/\r?\n/)) {
      if (!/^\|\s*`/.test(line)) continue;
      const c = cells(line);
      if (c.length < 2) continue;
      const sigs = [...c[0].matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
      if (!sigs.length) continue;
      const key = keyOf(sigs[0]);
      if (!key) continue;
      const desc = stripMd(c.slice(1).join(' - '));
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ sig: sigs.join('   or   '), desc });
    }
    return map;
  }

  const DEF_KINDS = 'fn|let|pin|const|model3d|video|image|sound|stepper|servo';
  // Every name this file defines, with the line it's on.
  function collectSymbols(text) {
    const out = [];
    String(text || '').split('\n').forEach((line, i) => {
      let m = new RegExp(`^\\s*(${DEF_KINDS})\\s+([A-Za-z_]\\w*)`).exec(line);
      if (m) { out.push({ name: m[2], kind: m[1], line: i, text: line.trim() }); return; }
      m = /^\s*([A-Za-z_]\w*)\s*=\s*type\s*\{/.exec(line);
      if (m) out.push({ name: m[1], kind: 'type', line: i, text: line.trim() });
      m = /^\s*for\s+([A-Za-z_]\w*)\s+in\b/.exec(line);
      if (m) out.push({ name: m[1], kind: 'for', line: i, text: line.trim() });
    });
    return out;
  }
  function findDefinition(text, name) {
    // Prefer a real definition (fn/let/type...) over a loop variable.
    const syms = collectSymbols(text).filter((s) => s.name === name);
    const best = syms.find((s) => s.kind !== 'for') || syms[0];
    return best ? best.line : -1;
  }

  const api = { parseReference, collectSymbols, findDefinition, keyOf, cells };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return; // Node (tests): pure helpers only

  // ---------- editor wiring ----------
  const tip = (cls) => { const d = document.createElement('div'); d.className = 'sense-tip ' + cls; d.hidden = true; document.body.appendChild(d); return d; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function wordAt(cm, pos) {
    const line = cm.getLine(pos.line) || '';
    let a = pos.ch, b = pos.ch;
    while (a > 0 && /\w/.test(line[a - 1])) a--;
    while (b < line.length && /\w/.test(line[b])) b++;
    return a < b ? { word: line.slice(a, b), from: a, to: b } : null;
  }
  const inStringOrComment = (cm, pos) => { const t = cm.getTokenTypeAt(pos) || ''; return /string|comment/.test(t); };

  function attach(cm, opts) {
    const o = Object.assign({ getReference: async () => '', otherDocs: () => [], projectFiles: () => [], readFile: async () => '', openFile: async () => {}, ghost: null }, opts);
    let ref = new Map();
    o.getReference().then((md) => { ref = parseReference(md); }).catch(() => {});

    // ---- completions as you type ----
    const baseHint = CodeMirror.hint.volt;
    function hint(inst) {
      const res = baseHint(inst) || { list: [], from: inst.getCursor(), to: inst.getCursor() };
      const prefix = inst.getRange(res.from, res.to).toLowerCase();
      const have = new Set(res.list.map((w) => (typeof w === 'string' ? w : w.text).replace(/\($/, '')));
      const extra = [];
      for (const [key, rows] of ref) {
        if (have.has(key) || !key.toLowerCase().startsWith(prefix)) continue;
        extra.push({ text: key, displayText: key, className: 'hint-command', sig: rows[0].sig, desc: rows[0].desc });
      }
      const list = [...res.list, ...extra.sort((a, b) => a.text.localeCompare(b.text))]
        // the word you've already typed in full isn't a suggestion - and
        // offering it would swallow your Enter key
        .filter((w) => (typeof w === 'string' ? w : w.text).toLowerCase() !== prefix)
        .map((w) => {
          if (typeof w === 'string') return w;
          const key = (w.text || '').replace(/\($/, '');
          const doc = w.sig ? w : (ref.get(key) ? { sig: ref.get(key)[0].sig, desc: ref.get(key)[0].desc } : null);
          if (doc) w.render = (el) => { el.innerHTML = `<span class="h-word">${esc(w.displayText || w.text)}</span><span class="h-sig">${esc(doc.sig.length > 46 ? doc.sig.slice(0, 45) + '…' : doc.sig)}</span>`; el.title = doc.desc; };
          return w;
        });
      return { list, from: res.from, to: res.to };
    }
    cm.setOption('extraKeys', Object.assign({}, cm.getOption('extraKeys'), {
      'Ctrl-Space': (inst) => inst.showHint({ hint, completeSingle: false }),
      F12: (inst) => goToDefinition(inst.getCursor()),
      'Shift-Ctrl-O': () => symbolPicker(),
      'Shift-Cmd-O': () => symbolPicker(),
    }));
    let hintTimer = 0;
    cm.on('inputRead', (inst, change) => {
      if (change.origin !== '+input') return;
      const ch = change.text.join('');
      if (!/^[A-Za-z_]$/.test(ch) || inst.state.completionActive) return;
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => {
        const cur = inst.getCursor();
        if (inStringOrComment(inst, cur)) return;
        const w = wordAt(inst, { line: cur.line, ch: cur.ch });
        if (!w || cur.ch - w.from < 2) return;
        inst.showHint({ hint, completeSingle: false, closeCharacters: /[\s()[\]{};:>,"]/ });
      }, 80);
    });
    cm.on('startCompletion', () => { if (o.ghost) o.ghost.clear(); });

    // ---- hover docs ----
    const hoverTip = tip('sense-hover');
    let hoverTimer = 0;
    const hideHover = () => { clearTimeout(hoverTimer); hoverTip.hidden = true; };
    cm.getWrapperElement().addEventListener('mousemove', (e) => {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        const pos = cm.coordsChar({ left: e.clientX, top: e.clientY }, 'window');
        const w = wordAt(cm, pos);
        if (!w || inStringOrComment(cm, { line: pos.line, ch: w.from + 1 })) { hoverTip.hidden = true; return; }
        let html = '';
        if (ref.has(w.word)) {
          const rows = ref.get(w.word);
          html = rows.slice(0, 2).map((r) => `<code>${esc(r.sig)}</code><div>${esc(r.desc)}</div>`).join('<hr>') + (rows.length > 2 ? `<div class="more">+${rows.length - 2} more in the Reference</div>` : '');
        } else {
          const sym = collectSymbols(cm.getValue()).find((s) => s.name === w.word && s.kind !== 'for');
          if (sym) html = `<code>${esc(sym.text.replace(/\s*\{\s*$/, ''))}</code><div>Defined on line ${sym.line + 1} - F12 or Ctrl+click to go there.</div>`;
        }
        if (!html) { hoverTip.hidden = true; return; }
        hoverTip.innerHTML = html; hoverTip.hidden = false;
        const r = hoverTip.getBoundingClientRect();
        hoverTip.style.left = Math.max(8, Math.min(e.clientX + 12, innerWidth - r.width - 8)) + 'px';
        hoverTip.style.top = (e.clientY + 18 + r.height > innerHeight ? e.clientY - r.height - 10 : e.clientY + 18) + 'px';
      }, 350);
    });
    cm.getWrapperElement().addEventListener('mouseleave', hideHover);
    cm.on('keydown', hideHover); cm.on('scroll', hideHover);

    // ---- signature help while typing a command's arguments ----
    const sigTip = tip('sense-sig');
    let sigTimer = 0;
    const updateSig = () => {
      const cur = cm.getCursor();
      const before = (cm.getLine(cur.line) || '').slice(0, cur.ch);
      const m = /^\s*(?:let\s+\w+\s*=\s*)?([A-Za-z_]\w*)[\s(]/.exec(before);
      if (!m || !ref.has(m[1]) || cm.somethingSelected() || !cm.hasFocus()) { sigTip.hidden = true; return; }
      const row = ref.get(m[1])[0];
      if (!/[\s(,]/.test(row.sig.slice(m[1].length, m[1].length + 1))) { sigTip.hidden = true; return; }
      sigTip.innerHTML = `<code>${esc(row.sig)}</code>`;
      sigTip.hidden = false;
      const c = cm.cursorCoords(cur, 'window');
      const r = sigTip.getBoundingClientRect();
      sigTip.style.left = Math.max(8, Math.min(c.left - 20, innerWidth - r.width - 8)) + 'px';
      sigTip.style.top = Math.max(4, c.top - r.height - 6) + 'px';
    };
    cm.on('cursorActivity', () => { clearTimeout(sigTimer); sigTimer = setTimeout(updateSig, 120); });
    cm.on('blur', () => { sigTip.hidden = true; });
    cm.on('keydown', (inst, e) => { if (e.key === 'Escape') sigTip.hidden = true; });

    // ---- go to definition ----
    async function goToDefinition(pos) {
      const w = wordAt(cm, pos);
      if (!w) return false;
      const here = findDefinition(cm.getValue(), w.word);
      if (here >= 0 && here !== pos.line) { jump(cm, here); return true; }
      if (here === pos.line) return false; // already on it
      for (const d of o.otherDocs()) {
        const at = findDefinition(d.text, w.word);
        if (at >= 0) { await o.openFile(d.relativePath); jump(cm, at); return true; }
      }
      const open = new Set(o.otherDocs().map((d) => d.relativePath));
      for (const rel of o.projectFiles().filter((f) => /\.volt$/i.test(f) && !open.has(f)).slice(0, 80)) {
        let text = '';
        try { text = await o.readFile(rel); } catch (e) { continue; }
        const at = findDefinition(text, w.word);
        if (at >= 0) { await o.openFile(rel); jump(cm, at); return true; }
      }
      if (o.toast) o.toast(`Couldn't find where "${w.word}" is defined.`);
      return false;
    }
    function jump(inst, line) {
      const text = inst.getLine(line) || '';
      const ch = Math.max(0, text.search(/\S/));
      inst.focus(); inst.setCursor({ line, ch });
      inst.scrollIntoView({ line, ch }, 120);
      inst.addLineClass(line, 'background', 'sense-flash');
      setTimeout(() => inst.removeLineClass(line, 'background', 'sense-flash'), 900);
    }
    cm.getWrapperElement().addEventListener('mousedown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return;
      const pos = cm.coordsChar({ left: e.clientX, top: e.clientY }, 'window');
      if (!wordAt(cm, pos)) return;
      e.preventDefault();
      goToDefinition(pos);
    }, true);

    // ---- symbols in this file ----
    function symbolPicker() {
      const syms = collectSymbols(cm.getValue()).filter((s) => s.kind !== 'for');
      quickPick(syms.map((s) => ({ label: s.name, detail: `${s.kind} · line ${s.line + 1}`, run: () => jump(cm, s.line) })), 'Go to a function, variable or type in this file');
    }
    return { goToDefinition, symbolPicker, hint, reference: () => ref };
  }

  // A small filterable list (used for symbols; reusable for "open file").
  function quickPick(items, placeholder) {
    const old = document.querySelector('.sense-pick'); if (old) old.remove();
    const box = document.createElement('div'); box.className = 'sense-pick';
    box.innerHTML = `<input type="text" placeholder="${esc(placeholder || 'Type to filter')}"><div class="sense-pick-list"></div>`;
    document.body.appendChild(box);
    const input = box.querySelector('input'), listEl = box.querySelector('.sense-pick-list');
    let shown = [], idx = 0;
    const close = () => box.remove();
    const render = () => {
      const q = input.value.toLowerCase();
      // exact name first, then names starting with what you typed, then
      // names containing it, then matches only in the detail (path/kind)
      const rank = (it) => { const l = it.label.toLowerCase(), stem = l.replace(/\.[^.]+$/, ''); return !q ? 0 : (stem === q || l === q) ? 0 : l.startsWith(q) ? 1 : l.includes(q) ? 2 : (it.detail || '').toLowerCase().includes(q) ? 3 : 9; };
      shown = items.map((it, i) => ({ it, r: rank(it), i })).filter((x) => x.r < 9).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.it).slice(0, 200);
      idx = Math.min(idx, Math.max(0, shown.length - 1));
      listEl.innerHTML = shown.length ? shown.map((it, i) => `<div class="sense-pick-item${i === idx ? ' on' : ''}" data-i="${i}"><span>${esc(it.label)}</span><small>${esc(it.detail || '')}</small></div>`).join('') : '<div class="sense-pick-empty">Nothing matches</div>';
      const on = listEl.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => { idx = 0; render(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { idx = Math.min(idx + 1, shown.length - 1); render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { idx = Math.max(idx - 1, 0); render(); e.preventDefault(); }
      else if (e.key === 'Enter') { const it = shown[idx]; close(); if (it) it.run(); e.preventDefault(); }
      else if (e.key === 'Escape') { close(); e.preventDefault(); }
    });
    listEl.addEventListener('mousedown', (e) => { const row = e.target.closest('[data-i]'); if (!row) return; e.preventDefault(); const it = shown[Number(row.dataset.i)]; close(); if (it) it.run(); });
    input.addEventListener('blur', () => setTimeout(close, 120));
    render(); input.focus();
    return box;
  }

  root.VoltSense = Object.assign({ attach, quickPick }, api);
}(typeof window !== 'undefined' ? window : globalThis));
