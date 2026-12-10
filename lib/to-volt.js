// lib/to-volt.js
//
// Arc's file converter: takes the text of a program written in another
// language and rewrites it as a .volt file.
//
// How it works (deliberately NOT model-based - a 3B model cannot be trusted
// to translate code faithfully, and a wrong translation of someone's program
// is worse than none):
//
//   1. STRUCTURED: a small, strict translator for the plain subset both
//      languages share with Volt (variables, print, if/else, while, functions,
//      += and ++). Anything outside that subset - a decimal, a '/', a method
//      call, a template string, a class - makes the translator give up on that
//      piece instead of guessing.
//   2. RAW FALLBACK: a piece the translator gave up on is carried over
//      unchanged as Volt '# ' raw lines, which the compiler pastes straight into
//      the output language. JavaScript can mix structured and raw pieces
//      freely. Python cannot (indentation), so Python is all-structured or
//      all-raw. Ruby, Lua and C++ are always raw wrapped in a Volt header.
//   3. VERIFY: the finished .volt text is compiled with the real compiler. If
//      the structured version doesn't compile it is thrown away and the whole
//      file is raw-wrapped. The result says which mode was used and whether
//      it compiled. The converted program is only ever COMPILED here, never run.
//
// Pure functions, no filesystem or network access.

const volt = require('../compiler/volt.js');

const LANGS = {
  js:     { header: '#js',      raw: 'js' },
  python: { header: '#python',  raw: 'python' },
  ruby:   { header: '#ruby',    raw: 'ruby' },
  lua:    { header: '#lua',     raw: 'lua' },
  cpp:    { header: '#c++',     raw: 'cpp' },
  html:   { header: '#html',    raw: 'html' },
};

const EXT = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js',
  '.py': 'python', '.rb': 'ruby', '.lua': 'lua',
  '.cpp': 'cpp', '.cc': 'cpp', '.ino': 'cpp', '.c': 'cpp',
  '.html': 'html', '.htm': 'html',
};

function detectLanguage(filename, source) {
  const m = /\.[A-Za-z0-9]+$/.exec(String(filename || ''));
  const ext = m ? m[0].toLowerCase() : '';
  if (EXT[ext]) return EXT[ext];
  const s = String(source || '');
  if (/^\s*<!doctype html|^\s*<html/i.test(s)) return 'html';
  if (/^\s*#include\b|\bvoid\s+(setup|loop)\s*\(/m.test(s)) return 'cpp';
  if (/^\s*def\s+\w+\(.*\)\s*:/m.test(s) || /^\s*print\(/m.test(s)) return 'python';
  if (/^\s*(local\s+\w+\s*=|function\s+\w+\(.*\)\s*$)/m.test(s)) return 'lua';
  if (/\bputs\s/.test(s) && /\bend\b/.test(s)) return 'ruby';
  if (/\b(console\.log|const |let |function )/.test(s)) return 'js';
  return null;
}

// Words Volt treats as commands or special names. If someone's variable or
// function is called one of these, a structured translation could be read
// as a command, so that piece stays raw.
const VOLT_WORDS = new Set([
  'pin', 'input', 'output', 'analog', 'pwm', 'servo', 'stepper', 'read', 'pressed', 'step', 'turn',
  'on', 'off', 'toggle', 'set', 'to', 'fade', 'over', 'tone', 'for', 'let', 'print', 'uptime', 'ask',
  'if', 'else', 'repeat', 'while', 'break', 'wait', 'stop', 'show', 'clear', 'forever', 'every', 'after',
  'when', 'fn', 'return', 'true', 'false', 'and', 'or', 'not', 'p',
  'canvas', 'image', 'video', 'sprite', 'draw', 'paint', 'box', 'circle', 'poly', 'write', 'camera',
  'touchpad', 'music', 'save', 'audio', 'sound', 'volume', 'add', 'remove', 'insert', 'title', 'html',
  'button', 'go', 'page', 'change', 'key', 'import', 'list', 'struct', 'new', 'at', 'from',
]);

const JS_RESERVED = new Set(['var', 'const', 'function', 'null', 'undefined', 'this', 'new', 'typeof', 'class', 'of', 'in', 'do', 'switch', 'case', 'default', 'try', 'catch', 'throw', 'async', 'await', 'continue', 'delete', 'void', 'yield', 'let']);

// ---------------------------------------------------------------- expressions
// Returns the Volt text for a JS/Python expression, or null if it uses
// anything outside the shared subset.
const PY_CALLS = { len: 'length', str: 'text', int: 'number' };

function convertExpr(text, lang) {
  let out = '';
  let i = 0;
  const s = String(text).trim();
  if (!s) return null;
  const isPy = lang === 'python';
  while (i < s.length) {
    const c = s[i];
    // strings
    if (c === '"' || c === "'") {
      let j = i + 1, body = '';
      while (j < s.length && s[j] !== c) {
        if (s[j] === '\\') {
          const n = s[j + 1];
          if (n === undefined) return null;
          if (n === 'n' || n === 't' || n === '\\' || n === '"' || n === "'") { body += n === "'" ? "'" : '\\' + n; j += 2; continue; }
          return null;
        }
        if (c === "'" && s[j] === '"') body += '\\"'; else body += s[j];
        j++;
      }
      if (j >= s.length) return null;
      // reject f"..." / r'...' style prefixes (the letter was already emitted as an identifier)
      if (/[A-Za-z]$/.test(out) && /(^|[^A-Za-z0-9_])[bBfFrRuU]$/.test(out)) return null;
      out += '"' + body + '"';
      i = j + 1;
      continue;
    }
    // numbers: whole numbers only (Volt numbers are whole)
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < s.length && /[0-9]/.test(s[j])) j++;
      if (s[j] === '.' || /[A-Za-z_]/.test(s[j] || '')) return null;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    // identifiers and keywords
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      const w = s.slice(i, j);
      // 'list.length' (JavaScript) is the one property Volt has a word for
      if (!isPy && s[j] === '.' && /^\.length(?![\w$])/.test(s.slice(j)) && !out.endsWith('.') && okName(w)) {
        out += `length(${w})`; i = j + 7; continue;
      }
      // 'obj.thing' / 'a.b()' - a property or method call is not in the subset
      if (s[j] === '.') return null;
      if (isPy && s[j] === '(' && PY_CALLS[w]) { out += PY_CALLS[w]; i = j; continue; }
      if (isPy && w === 'input' && s[j] === '(') {
        const mi = /^\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')?\s*\)/.exec(s.slice(j));
        if (!mi) return null;
        const q = mi[1] ? convertExpr(mi[1], 'python') : '""';
        if (q === null) return null;
        out += `ask ${q}`; i = j + mi[0].length; continue;
      }
      if (out.endsWith('.')) return null;
      if (isPy) {
        if (w === 'True') out += 'true';
        else if (w === 'False') out += 'false';
        else if (w === 'and' || w === 'or' || w === 'not') out += w;
        else if (w === 'None' || w === 'lambda' || w === 'is' || w === 'in' || w === 'if' || w === 'else' || w === 'for') return null;
        else out += w;
      } else {
        if (JS_RESERVED.has(w)) return null;
        out += w;
      }
      if (w !== 'true' && w !== 'false' && w !== 'True' && w !== 'False' && w !== 'and' && w !== 'or' && w !== 'not' && VOLT_WORDS.has(w)) return null;
      i = j;
      continue;
    }
    if (c === ' ' || c === '\t') { out += ' '; i++; continue; }
    // operators
    const three = s.slice(i, i + 3), two = s.slice(i, i + 2);
    if (!isPy && three === '===') { out += '=='; i += 3; continue; }
    if (!isPy && three === '!==') { out += '!='; i += 3; continue; }
    if (!isPy && two === '&&') { out += ' and '; i += 2; continue; }
    if (!isPy && two === '||') { out += ' or '; i += 2; continue; }
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') { out += two; i += 2; continue; }
    if (isPy && two === '//') { out += '/'; i += 2; continue; }       // whole-number division, same as Volt's '/'
    if (!isPy && c === '!') { out += 'not '; i++; continue; }
    if ('+-*%<>(),[]'.includes(c)) { out += c; i++; continue; }
    // anything else: '/', '.', '?', ':', '=>', '{', '`', '=' (assignment inside an expression) ...
    return null;
  }
  const r = out.replace(/\s+/g, ' ').trim();
  return r || null;
}

function okName(n) {
  return /^[A-Za-z_]\w*$/.test(n) && !VOLT_WORDS.has(n) && !JS_RESERVED.has(n) && n !== 'None';
}

// ------------------------------------------------------------------ JS pieces
// Translate one top-level JS chunk (a list of lines that end back at brace
// depth 0). Returns Volt lines, or null to keep the whole chunk raw.
function jsChunk(lines) {
  const out = [];
  let depth = 0;
  // Parallel stack: what kind of block each open '{' belongs to, so a closing
  // '} else {' can be told apart from a plain '}'.
  for (let raw of lines) {
    const ind = '  '.repeat(depth);
    let l = raw.trim();
    if (!l) { out.push(''); continue; }
    if (/^\/\//.test(l)) { out.push(ind + l); continue; }
    if (/\/\/|\/\*|\*\//.test(l.replace(/(["'])(?:\\.|(?!\1).)*\1/g, ''))) return null;   // trailing comments: keep raw
    let m;
    if ((m = /^\}\s*else\s+if\s*\((.*)\)\s*\{$/.exec(l))) {
      const c = convertExpr(m[1], 'js'); if (c === null || depth < 1) return null;
      depth--; out.push('  '.repeat(depth) + `} else if ${c} {`); depth++; continue;
    }
    if ((m = /^\}\s*else\s*\{$/.exec(l))) {
      if (depth < 1) return null;
      depth--; out.push('  '.repeat(depth) + '} else {'); depth++; continue;
    }
    if (l === '}' || l === '};') {
      if (depth < 1) return null;
      depth--; out.push('  '.repeat(depth) + '}'); continue;
    }
    l = l.replace(/;$/, '');
    if ((m = /^if\s*\((.*)\)\s*\{$/.exec(l))) {
      const c = convertExpr(m[1], 'js'); if (c === null) return null;
      out.push(`${ind}if ${c} {`); depth++; continue;
    }
    if ((m = /^while\s*\((.*)\)\s*\{$/.exec(l))) {
      const c = convertExpr(m[1], 'js'); if (c === null) return null;
      out.push(`${ind}while ${c} {`); depth++; continue;
    }
    if ((m = /^function\s+(\w+)\s*\(([^)]*)\)\s*\{$/.exec(l))) {
      const params = m[2].split(',').map((x) => x.trim()).filter(Boolean);
      if (!okName(m[1]) || !params.every(okName)) return null;
      out.push(`${ind}fn ${m[1]}(${params.join(', ')}) {`); depth++; continue;
    }
    if ((m = /^(?:const|let|var)\s+(\w+)\s*=\s*(.+)$/.exec(l))) {
      const e = convertExpr(m[2], 'js'); if (e === null || !okName(m[1])) return null;
      out.push(`${ind}let ${m[1]} = ${e}`); continue;
    }
    if ((m = /^console\.log\((.*)\)$/.exec(l))) {
      const e = convertExpr(m[1], 'js'); if (e === null || /(^|[^"\w])\s*,/.test(stripStrings(e))) return null;
      out.push(`${ind}print ${e}`); continue;
    }
    if ((m = /^(\w+)\.push\((.+)\)$/.exec(l))) {
      const e = convertExpr(m[2], 'js'); if (e === null || !okName(m[1]) || /,/.test(stripStrings(e).replace(/\([^()]*\)/g, ''))) return null;
      out.push(`${ind}add ${e} to ${m[1]}`); continue;
    }
    // counting loop with literal ends: for (let i = 0; i < 5; i++)
    if ((m = /^for\s*\(\s*(?:let|var)\s+(\w+)\s*=\s*(\d+)\s*;\s*\1\s*(<|<=)\s*(\d+)\s*;\s*(?:\1\+\+|\+\+\1|\1\s*\+=\s*1)\s*\)\s*\{$/.exec(l))) {
      const from = +m[2], to = m[3] === '<' ? +m[4] - 1 : +m[4];
      if (!okName(m[1]) || from > to) return null;
      out.push(`${ind}for ${m[1]} from ${from} to ${to} {`); depth++; continue;
    }
    if ((m = /^for\s*\(\s*(?:const|let|var)\s+(\w+)\s+of\s+(\w+)\s*\)\s*\{$/.exec(l))) {
      if (!okName(m[1]) || !okName(m[2])) return null;
      out.push(`${ind}for each ${m[1]} in ${m[2]} {`); depth++; continue;
    }
    if ((m = /^(\w+(?:\[[^\]]+\])+)\s*([+\-*%])?=\s*(.+)$/.exec(l)) && !/^=/.test(m[3])) {
      const target = convertExpr(m[1], 'js'), e = convertExpr(m[3], 'js');
      if (target === null || e === null) return null;
      out.push(m[2] ? `${ind}${target} = ${target} ${m[2]} (${e})` : `${ind}${target} = ${e}`); continue;
    }
    if ((m = /^(\w+)\s*(\+\+|--)$/.exec(l))) {
      if (!okName(m[1])) return null;
      out.push(`${ind}${m[1]} = ${m[1]} ${m[2] === '++' ? '+' : '-'} 1`); continue;
    }
    if ((m = /^(\w+)\s*([+\-*%])=\s*(.+)$/.exec(l))) {
      const e = convertExpr(m[3], 'js'); if (e === null || !okName(m[1])) return null;
      out.push(`${ind}${m[1]} = ${m[1]} ${m[2]} (${e})`); continue;
    }
    if ((m = /^(\w+)\s*=\s*(.+)$/.exec(l)) && !/^=/.test(m[2])) {
      const e = convertExpr(m[2], 'js'); if (e === null || !okName(m[1])) return null;
      out.push(`${ind}${m[1]} = ${e}`); continue;
    }
    if ((m = /^return(?:\s+(.+))?$/.exec(l))) {
      if (m[1] === undefined) { out.push(`${ind}return`); continue; }
      const e = convertExpr(m[1], 'js'); if (e === null) return null;
      out.push(`${ind}return ${e}`); continue;
    }
    if (l === 'break') { out.push(`${ind}break`); continue; }
    return null;
  }
  return depth === 0 ? out : null;
}

function stripStrings(s) { return s.replace(/"(?:\\.|[^"\\])*"/g, '""'); }

function braceDelta(line) {
  const t = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '').replace(/\/\/.*$/, '');
  let d = 0;
  for (const ch of t) { if (ch === '{') d++; else if (ch === '}') d--; }
  return d;
}

function rawLines(lines) {
  return lines.map((l) => (l.trim() === '' ? '' : '# ' + l.replace(/\t/g, '    ').replace(/\s+$/, '')));
}

function convertJs(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  // 'use strict' / shebang lines are just noise
  const body = lines.filter((l) => !/^#!/.test(l) && !/^\s*['"]use strict['"];?\s*$/.test(l));
  const out = [];
  let chunk = [], depth = 0, inBlock = false, structured = 0, raw = 0;
  const flush = () => {
    if (!chunk.length) return;
    const real = chunk.some((l) => l.trim() && !/^\s*\/\//.test(l));
    const t = real ? jsChunk(chunk) : chunk.map((l) => l.trim());
    if (t) { out.push(...t); if (real) structured++; }
    else { out.push(...rawLines(chunk)); raw++; }
    chunk = [];
  };
  for (const l of body) {
    // multi-line /* */ comment: keep raw
    if (inBlock || /^\s*\/\*/.test(l)) { chunk.push(l); if (/\*\//.test(l)) inBlock = false; else inBlock = true; continue; }
    if (!l.trim() && depth === 0) { flush(); out.push(''); continue; }
    chunk.push(l);
    depth += braceDelta(l);
    if (depth <= 0) { depth = 0; flush(); }
  }
  flush();
  const mode = raw === 0 ? 'structured' : structured === 0 ? 'raw' : 'mixed';
  return { lines: out, mode, structured, raw };
}

// ------------------------------------------------------------------ Python
function convertPython(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\t/g, '    '));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const out = [];
  const stack = [0];          // indent widths of open blocks
  let prevOpened = false;
  for (const raw of lines) {
    if (!raw.trim()) { out.push(''); continue; }
    const ind = raw.length - raw.trimStart().length;
    let l = raw.trim();
    if (/^#/.test(l)) { out.push('  '.repeat(stack.length - 1) + '//' + l.slice(1)); continue; }
    if (/(^|\s)#/.test(stripPyStrings(l))) return null;
    // dedent: close blocks, but an else/elif continues the block it closes
    const cont = /^(elif\b|else\s*:)/.test(l);
    if (prevOpened) {
      if (ind <= stack[stack.length - 1]) return null;     // empty block
      stack.push(ind);
    } else {
      if (ind > stack[stack.length - 1]) return null;      // unexpected indent
      while (ind < stack[stack.length - 1]) {
        stack.pop();
        if (stack.length < 1 || ind > stack[stack.length - 1]) return null;
        const closing = '  '.repeat(stack.length - 1);
        if (!(cont && ind === stack[stack.length - 1])) out.push(closing + '}');
        else out.push('\u0000');   // placeholder: merged below into '} else ...'
      }
    }
    prevOpened = false;
    const pad = '  '.repeat(stack.length - 1);
    let m, v;
    const ex = (e) => convertExpr(e, 'python');
    const lead = (s) => { // merge a pending '}' placeholder with the else/elif
      if (out[out.length - 1] === '\u0000') { out.pop(); out.push(pad + '} ' + s); } else out.push(pad + s);
    };
    if ((m = /^if\s+(.+):$/.exec(l))) { v = ex(m[1]); if (v === null) return null; out.push(pad + `if ${v} {`); prevOpened = true; continue; }
    if ((m = /^elif\s+(.+):$/.exec(l))) { v = ex(m[1]); if (v === null || out[out.length - 1] !== '\u0000') return null; lead(`else if ${v} {`); prevOpened = true; continue; }
    if (/^else\s*:$/.test(l)) { if (out[out.length - 1] !== '\u0000') return null; lead('else {'); prevOpened = true; continue; }
    if ((m = /^for\s+(\w+)\s+in\s+range\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)\s*:$/.exec(l))) {
      const from = m[3] === undefined ? 0 : +m[2], end = m[3] === undefined ? +m[2] : +m[3];
      if (!okName(m[1]) || end - 1 < from) return null;
      out.push(pad + `for ${m[1]} from ${from} to ${end - 1} {`); prevOpened = true; continue;
    }
    if ((m = /^for\s+(\w+)\s+in\s+(\w+)\s*:$/.exec(l))) {
      if (!okName(m[1]) || !okName(m[2]) || !listNames.has(m[2])) return null;
      out.push(pad + `for each ${m[1]} in ${m[2]} {`); prevOpened = true; continue;
    }
    if ((m = /^while\s+(.+):$/.exec(l))) { v = ex(m[1]); if (v === null) return null; out.push(pad + `while ${v} {`); prevOpened = true; continue; }
    if ((m = /^def\s+(\w+)\s*\(([^)]*)\)\s*:$/.exec(l))) {
      const params = m[2].split(',').map((x) => x.trim()).filter(Boolean);
      if (!okName(m[1]) || !params.every(okName)) return null;
      out.push(pad + `fn ${m[1]}(${params.join(', ')}) {`); prevOpened = true; continue;
    }
    if (out[out.length - 1] === '\u0000') return null;
    if ((m = /^(\w+)\.append\((.+)\)$/.exec(l))) {
      v = ex(m[2]); if (v === null || !okName(m[1]) || !listNames.has(m[1]) || /,/.test(stripStrings(v).replace(/\([^()]*\)/g, ''))) return null;
      out.push(pad + `add ${v} to ${m[1]}`); continue;
    }
    if ((m = /^(\w+(?:\[[^\]]+\])+)\s*([+\-*%])?=\s*(.+)$/.exec(l)) && !/^=/.test(m[3])) {
      const t = ex(m[1]); v = ex(m[3]); if (t === null || v === null) return null;
      out.push(pad + (m[2] ? `${t} = ${t} ${m[2]} (${v})` : `${t} = ${v}`)); continue;
    }
    if ((m = /^print\((.*)\)$/.exec(l))) { v = ex(m[1]); if (v === null || /,/.test(stripStrings(v).replace(/\([^()]*\)/g, ''))) return null; out.push(pad + `print ${v}`); continue; }
    if ((m = /^(\w+)\s*([+\-*%])=\s*(.+)$/.exec(l))) { v = ex(m[3]); if (v === null || !okName(m[1])) return null; out.push(pad + `${m[1]} = ${m[1]} ${m[2]} (${v})`); continue; }
    if ((m = /^(\w+)\s*=\s*(.+)$/.exec(l)) && !/^=/.test(m[2])) {
      v = ex(m[2]); if (v === null || !okName(m[1])) return null;
      if (/^\[/.test(v)) listNames.add(m[1]); else listNames.delete(m[1]);
      out.push(pad + `${declared.has(m[1]) ? '' : 'let '}${m[1]} = ${v}`); declared.add(m[1]); continue;
    }
    if ((m = /^return(?:\s+(.+))?$/.exec(l))) {
      if (m[1] === undefined) { out.push(pad + 'return'); continue; }
      v = ex(m[1]); if (v === null) return null; out.push(pad + `return ${v}`); continue;
    }
    if (l === 'break') { out.push(pad + 'break'); continue; }
    return null;
  }
  if (prevOpened) return null;
  while (stack.length > 1) { stack.pop(); out.push('  '.repeat(stack.length - 1) + '}'); }
  return out.includes('\u0000') ? null : out;
}
let declared = new Set();
let listNames = new Set();
function stripPyStrings(s) { return s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""'); }

// ------------------------------------------------------------------- HTML
function convertHtml(source) {
  let s = String(source).replace(/\r\n?/g, '\n');
  const css = [], js = [], notes = [];
  s = s.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_, c) => { c.split('\n').forEach((l) => { if (l.trim()) css.push('## ' + l.trim()); }); return ''; });
  s = s.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (all, attrs, code) => {
    if (/\bsrc\s*=/i.test(attrs)) { notes.push('An external <script src> was left out - Volt pages add scripts through code, not tags.'); return ''; }
    if (/type\s*=\s*["'](?!text\/javascript|module)/i.test(attrs)) return all;
    code.replace(/\s+$/, '').split('\n').forEach((l) => js.push(l));
    return '';
  });
  let titleLine = '';
  s = s.replace(/<title[^>]*>([\s\S]*?)<\/title>/i, (_, t) => { titleLine = `title "${t.trim().replace(/"/g, '\\"')}"`; return ''; });
  s = s.replace(/<!doctype[^>]*>/i, '').replace(/<\/?(html|head|body)[^>]*>/gi, '').replace(/<meta[^>]*>/gi, '').replace(/<link[^>]*>/gi, '');
  const markup = s.split('\n').map((l) => l.trim()).filter(Boolean);
  const lines = [];
  lines.push(...css);
  if (titleLine) lines.push(titleLine);
  if (markup.length) lines.push(`html "${markup.join('').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  // js: keep relative indentation
  const minInd = Math.min(...js.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length), 0 + 9999);
  lines.push(...rawLines(js.map((l) => (l.trim() ? l.slice(Number.isFinite(minInd) && minInd < 9999 ? minInd : 0) : ''))));
  // A Volt page runs its code inside a function, so a plain 'function bump()' is not global the
  // way it is in a normal <script>, and onclick="bump()" attributes could not find it.
  const fnNames = [];
  js.forEach((l) => { const m = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(l); if (m) fnNames.push(m[1]); });
  if (fnNames.length) {
    lines.push(...rawLines(fnNames.map((n) => `window.${n} = ${n};`)));
    notes.push('Top-level functions are also exposed on window so onclick="..." attributes keep working.');
  }
  return { lines, notes };
}

// ------------------------------------------------------------------- driver
function compiles(text) {
  try { volt.compile(text); return { ok: true }; } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
}

function convert(source, filename) {
  const text = String(source == null ? '' : source);
  const lang = detectLanguage(filename, text);
  if (!lang) {
    return { ok: false, error: "I couldn't tell what language that file is written in. I can convert JavaScript, Python, Ruby, Lua, C++/Arduino and HTML files." };
  }
  if (text.length > 400000) return { ok: false, error: 'That file is too big to convert here (400 KB limit).' };
  if (!text.trim()) return { ok: false, error: 'That file is empty.' };
  const base = String(filename || 'program').replace(/^.*[\\/]/, '');
  const head = [`// Converted from ${base} by Arc.`, LANGS[lang].header];
  const notes = [];
  let mode = 'raw', body, structuredBody = null;

  if (lang === 'js') {
    const r = convertJs(text);
    structuredBody = r.lines; mode = r.mode;
    if (r.mode !== 'structured') notes.push(r.mode === 'raw' ? 'Nothing here fit Volt\'s own commands, so the code is carried over as raw JavaScript lines (they still run as written).' : 'Simple parts were rewritten as Volt commands; the rest is carried over as raw JavaScript lines.');
  } else if (lang === 'python') {
    declared = new Set(); listNames = new Set();
    const t = convertPython(text);
    if (t) { structuredBody = t; mode = 'structured'; }
    else notes.push('This Python uses things Volt has no command for, so the whole file is carried over as raw Python lines (they still run as written).');
  } else if (lang === 'html') {
    const r = convertHtml(text);
    structuredBody = r.lines; mode = 'html'; notes.push(...r.notes);
  } else {
    notes.push(`${LANGS[lang].header.slice(1)} code is carried over as raw lines inside a Volt file (they still run as written).`);
  }

  const wrapRaw = () => [...head, ...rawLines(text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n'))].join('\n') + '\n';
  let outText;
  if (structuredBody) {
    outText = [...head, ...structuredBody].join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
    const c = compiles(outText);
    if (!c.ok && lang !== 'html') {
      notes.push('The rewritten version did not compile, so I used the raw version instead.');
      outText = wrapRaw(); mode = 'raw';
    }
  } else {
    outText = wrapRaw();
    // an HTML-less target like C++ is raw by nature; a Python/JS failure also lands here
  }
  const verdict = compiles(outText);
  return { ok: true, language: lang, mode, volt: outText, verified: verdict.ok, error: verdict.ok ? null : verdict.error, notes };
}

module.exports = { convert, detectLanguage, convertExpr, LANGS };
