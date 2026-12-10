#!/usr/bin/env node
// =====================================================================
//  VOLT - a small language that compiles to many languages
//
//  The first line of a .volt file picks the output:
//    #c++          Arduino C++        (Uno, Nano, Mega, ESP32 ...)   -> name/name.ino
//    #micropython  MicroPython        (ESP32, Raspberry Pi Pico)     -> name/main.py
//    #python       Python script      (MicroPython if it uses pins)  -> name/name.py
//    #ruby         Ruby script                                       -> name/name.rb
//    #js           JavaScript (Node)                                 -> name/name.js
//    #html         Web page (HTML + CSS + JavaScript)                -> name/index.html
//
//  Usage:   node volt.js program.volt
//
//  The compiler has three parts, each in its own section below:
//    1. LEXER      text    -> tokens
//    2. PARSER     tokens  -> tree (AST)
//    3. GENERATOR  tree    -> code for the chosen language
//
//  It can also be used as a library (Volt Studio does this):
//    const volt = require('./volt.js');
//    const { target, code } = volt.compile(sourceText);
// =====================================================================

const fs = require('fs');
const path = require('path');

const VERSION = '3.8.0';

// Errors that are the Volt programmer's fault (not a bug in the compiler)
class VoltError extends Error {
  constructor(message, line, file) {
    super(message);
    this.line = line;
    // Which file the line is in: '' for the program itself, otherwise the
    // name it was imported as. Without this an error inside an imported
    // file gets reported against a line number in the merged text, which
    // belongs to no file anyone can open.
    this.file = file || '';
  }
}

// How many single-character edits turn `a` into `b` - used to guess what a
// misspelled name was supposed to be, so error messages can suggest it.
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// The closest name to `target` among `candidates`, or null if nothing is
// close enough to be worth suggesting (so a wildly different name doesn't
// get a misleading "did you mean" guess).
function closestName(target, candidates) {
  let best = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c === target) continue;
    const d = editDistance(target, c);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  const limit = Math.max(2, Math.ceil(target.length / 3));
  return bestDist <= limit ? best : null;
}

// =====================================================================
//  1. LEXER - chops source text into tokens
// =====================================================================

const KEYWORDS = new Set([
  // pins (boards)
  'pin', 'input', 'output', 'analog', 'pwm', 'servo', 'stepper', 'read', 'pressed',
  'step', 'turn',
  'on', 'off', 'toggle', 'set', 'to', 'fade', 'over', 'tone', 'for',
  // variables, input and output
  'let', 'print', 'uptime', 'ask',
  // control flow
  'if', 'else', 'repeat', 'while', 'break', 'wait', 'stop',
  // output
  'show', 'clear',
  'forever', 'every', 'after', 'when', 'fn', 'return',
  // values and logic
  'true', 'false', 'and', 'or', 'not',
]);

function lex(src) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const add = (type, value) => tokens.push({ type, value, line });
  const isWordChar = (ch) => ch !== undefined && /[a-zA-Z0-9_]/.test(ch);

  while (i < src.length) {
    const c = src[i];

    // Newlines (count them so errors can say which line)
    if (c === '\n') { line++; i++; continue; }

    // Other whitespace
    if (/\s/.test(c)) { i++; continue; }

    // Comments: // until end of line
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    // Raw code: the rest of the line is copied into the output as-is
    //   # code          -> goes right here
    //   ## code         -> goes at the top of the file (CSS in #html programs)
    //   #include <x.h>  -> goes at the top of the file (#c++ only)
    if (c === '#') {
      let text = '';
      while (i < src.length && src[i] !== '\n') text += src[i++];
      if (text.startsWith('##')) {
        add('rawtop', text.slice(2).trim());
      } else if (/^#[a-zA-Z]/.test(text)) {
        add('rawtop', text.trim());          // a C++ directive like #include
      } else {
        add('raw', text.slice(1).trim());
        // How far this line is indented past the single space after '#'. Several raw
        // lines in a row keep their indentation relative to each other (Python and
        // Ruby need that: '# if x:' then '#     print(1)'); a lone line or a run
        // that is all at one level comes out unindented, exactly as before.
        tokens[tokens.length - 1].rel = text.slice(1).replace(/^ /, '').match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
      }
      continue;
    }

    // Numbers, and durations like 500ms or 1.5s
    if (/[0-9]/.test(c)) {
      let num = '';
      while (i < src.length && /[0-9.]/.test(src[i])) num += src[i++];

      if (src.startsWith('ms', i) && !isWordChar(src[i + 2])) {
        i += 2;
        add('duration', Math.round(parseFloat(num)));
      } else if (src[i] === 's' && !isWordChar(src[i + 1])) {
        i += 1;
        add('duration', Math.round(parseFloat(num) * 1000));
      } else {
        if (!/^\d+(\.\d+)?$/.test(num)) {
          throw new VoltError(`'${num}' isn't a valid number`, line);
        }
        add('number', num);
      }
      continue;
    }

    // Words: either keywords (let, every, ...) or names (led, count, ...)
    if (/[a-zA-Z_]/.test(c)) {
      let word = '';
      while (isWordChar(src[i])) word += src[i++];
      add(KEYWORDS.has(word) ? word : 'ident', word);
      continue;
    }

    // Text: "hello"
    if (c === '"') {
      const startLine = line;
      let str = '';
      i++; // skip opening quote
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\n') throw new VoltError('Text in quotes must end on the same line', startLine);
        if (src[i] === '\\') {
          // \" quote   \\ backslash   \n new line   \t tab
          const esc = { '"': '"', '\\': '\\', n: '\n', t: '\t' }[src[i + 1]];
          if (esc === undefined) throw new VoltError(`Unknown escape '\\${src[i + 1] || ''}' in text. Use \\" \\\\ \\n or \\t`, line);
          str += esc;
          i += 2;
          continue;
        }
        str += src[i++];
      }
      if (i >= src.length) throw new VoltError('Missing closing " on text', startLine);
      i++; // skip closing quote
      add('string', str);
      continue;
    }

    // Two-character symbols
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '+=', '-=', '*=', '/='].includes(two)) { add(two, two); i += 2; continue; }

    // One-character symbols
    if ('=+-*/%<>{}(),[].:'.includes(c)) { add(c, c); i++; continue; }

    throw new VoltError(`I don't understand the character '${c}'`, line);
  }

  add('eof', null);
  return tokens;
}

// =====================================================================
//  2. PARSER - arranges tokens into a tree (AST)
// =====================================================================

const PIN_MODES = ['input', 'output', 'analog', 'pwm', 'servo', 'stepper'];
const PAGE_WORDS = ['button', 'title', 'html'];
// Game commands (#html canvas games) and list commands. Like the page words they
// aren't keywords, so 'let box = 3' or 'fn draw()' in older programs still work.
const GAME_WORDS = ['canvas', 'image', 'video', 'sprite', 'draw', 'paint', 'box', 'circle', 'poly', 'write', 'camera', 'touchpad', 'music', 'save', 'audio', 'sound', 'volume',
  'world3d', 'clear3d', 'camera3d', 'render3d', 'move3d', 'turn3d', 'show3d', 'glow3d', 'torch3d', 'model3d', 'anim3d', 'fx3d', 'shine3d', 'burst3d', 'look3d',
  'toon3d', 'shot3d', 'lookat3d', 'shake3d', 'slowmo3d', 'hitstop3d', 'bars3d', 'sky3d', 'join3d',
  'slash3d', 'magic3d', 'shock3d', 'beam3d', 'shader3d', 'shadercode3d'];
const LIST_WORDS = ['add', 'remove'];
// Website building words (#html). Like PAGE_WORDS they aren't keywords, so a
// variable called 'page' or 'row' keeps working; each is only a command when
// what follows looks like that command (see webStatement).
const WEB_WORDS = ['page', 'go', 'menu', 'heading', 'tell', 'field', 'choose', 'checkbox', 'slider', 'picture', 'row', 'card', 'theme'];
const NOT_A_COMMAND = ['=', '(', '[', '+=', '-=', '*=', '/=', 'eof'];

// Simple page styling, so you don't need to know CSS: background.color = "yellow"
// Each target maps its field names (spelling variants included) to a real CSS property.
const STYLE_TARGETS = {
  background: {
    el: 'document.body',
    props: { color: 'backgroundColor', colour: 'backgroundColor', image: 'backgroundImage' },
  },
  text: {
    el: '__out',
    props: { color: 'color', colour: 'color', font: 'fontFamily', size: 'fontSize', align: 'textAlign' },
  },
};

function parse(tokens) {
  let pos = 0;

  // Gamedev struct types ('Player = type { ... }') declared anywhere in the file,
  // found with a quick scan so 'Player { ... }' can be recognised as a struct
  // literal in expression position without confusing it with 'if someVar { ... }'.
  const declaredTypes = new Set();
  for (let k = 0; k + 3 < tokens.length; k++) {
    if (tokens[k].type === 'ident' && tokens[k + 1].type === '=' && tokens[k + 2].type === 'ident' && tokens[k + 2].value === 'type' && tokens[k + 3].type === '{') {
      declaredTypes.add(tokens[k].value);
    }
  }

  const peek = (ahead = 0) => tokens[Math.min(pos + ahead, tokens.length - 1)];
  const next = () => tokens[pos++];
  const check = (type) => peek().type === type;
  const match = (type) => (check(type) ? next() : null);
  const describe = (t) => (t.type === 'eof' ? 'the end of the file' : `'${t.value}'`);

  function expect(type, what) {
    if (check(type)) return next();
    const t = peek();
    if (type === 'ident' && KEYWORDS.has(t.type)) {
      throw new VoltError(`'${t.value}' is a Volt word, so it can't be used as a name. Pick another, like '${t.value}1' or 'my${t.value[0].toUpperCase()}${t.value.slice(1)}'`, t.line);
    }
    throw new VoltError(`Expected ${what} but found ${describe(t)}`, t.line);
  }

  // Raw lines on consecutive source lines form one run; the run's least-indented
  // line sets the margin and every other line keeps its extra indentation (pad).
  function normalizeRawRuns(body) {
    for (let i = 0; i < body.length; i++) {
      if (body[i].kind !== 'Raw') continue;
      let j = i;
      while (j + 1 < body.length && body[j + 1].kind === 'Raw' && body[j + 1].line === body[j].line + 1) j++;
      const min = Math.min(...body.slice(i, j + 1).map((r) => r.rel));
      for (let k = i; k <= j; k++) body[k].pad = body[k].rel - min;
      i = j;
    }
    return body;
  }

  // program := statement*
  function program() {
    const body = [];
    while (!check('eof')) body.push(statement(true));
    return normalizeRawRuns(body);
  }

  // block := '{' statement* '}'
  function block() {
    const open = expect('{', "'{'");
    const body = [];
    while (!check('}')) {
      if (check('eof')) throw new VoltError("This '{' is never closed with '}'", open.line);
      body.push(statement(false));
    }
    expect('}', "'}'");
    return normalizeRawRuns(body);
  }

  // 'box (k % 5) * 48, 0, 46, 10 color "#fff"' starts with a bracket that is the
  // first part of a number, not a call like 'draw()'. The word before is only
  // a command when, right after the matching ')' on the same line, the line
  // carries on: an operator, a comma, or a word like 'at' / 'color' / 'to'.
  // A bare 'draw()' or 'draw(x)' - nothing after the ')' - stays a function call.
  const COMMAND_OPTION_WORDS = ['and', 'or', 'at', 'to', 'from', 'color', 'size', 'frame', 'flip', 'flipped', 'scale', 'alpha', 'flash', 'tint', 'glow', 'angle',
    'edge', 'edgecolor', 'round', 'centered', 'right', 'shadow', 'font', 'bold', 'volume', 'for', 'tempo', 'stick', 'button', 'icons'];
  const CONTINUES_AN_EXPRESSION = [',', '+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>='];
  function parenOpensCommandArgs() {
    if (peek(1).type !== '(') return false;
    let depth = 0, k = 1;
    for (; ; k++) {
      const tk = peek(k);
      if (tk.type === 'eof') return false;
      if (tk.type === '(') depth++;
      else if (tk.type === ')' && --depth === 0) break;
    }
    const close = peek(k), after = peek(k + 1);
    if (after.type === 'eof' || after.line !== close.line) return false;
    // Only the command's own option words count - never just "some word": a
    // call followed by another statement on the same line ('draw() paint "#000"')
    // must stay a call.
    const word = after.type === 'ident' ? after.value : after.type;
    return CONTINUES_AN_EXPRESSION.includes(after.type) || COMMAND_OPTION_WORDS.includes(word);
  }

  let pageDepth = 0;   // inside page "..." { } - buttons and fields are fine there
  // Is the word at the cursor a website command? (and not e.g. 'row = 2')
  function isWebStatement() {
    const t = peek(), n = peek(1);
    if (t.type !== 'ident' || !WEB_WORDS.includes(t.value)) return false;
    switch (t.value) {
      case 'card': return n.type === '{';
      case 'row': return n.type === '{' || n.type === 'number' && peek(2).type === '{';
      case 'page': case 'menu': case 'theme': return n.type === 'string';
      // picture "cup.svg"  or  picture pics[i]  (a file name worked out while running)
      case 'picture': return n.type === 'string' || n.type === 'ident' && n.value !== 'from';
      case 'heading': case 'tell': return !NOT_A_COMMAND.includes(n.type) && n.type !== '.' && n.type !== 'eof';
      // go "Order"   go page   go currentPage()   go pages[i]
      case 'go': return n.type === 'string' || n.type === 'ident' && (peek(2).type === '(' || peek(2).type === '[' || !NOT_A_COMMAND.includes(peek(2).type));
      case 'field': case 'choose': case 'checkbox': case 'slider': return n.type === 'ident' && peek(2).type === 'string';
      default: return false;
    }
  }
  function webStatement(topLevel) {
    const t = next(), line = t.line;
    const optBlock = () => (check('{') ? block() : null);
    switch (t.value) {
      // page "Order" { ... }   - runs each time the page is shown
      case 'page': {
        if (!topLevel) topLevelOnly(t);
        const name = expression();
        pageDepth++;
        try { return { kind: 'Page', name, body: block(), line }; } finally { pageDepth--; }
      }
      // go "Order"
      case 'go': return { kind: 'Go', target: expression(), line };
      // heading "Our coffee"   - a section heading (title is the big one at the top)
      case 'heading': return { kind: 'Heading', value: expression(), line };
      // tell "Please add your name"   - a popup with an OK button; waits until it's closed
      case 'tell': return { kind: 'Tell', value: expression(), line };
      // menu "Home", "Order", "Details"
      case 'menu': {
        const items = [expression()];
        while (match(',')) items.push(expression());
        return { kind: 'Menu', items, line };
      }
      // theme "#E8D9BF", "#2B1B12", "#B23A48"     (main, ink, accent)
      case 'theme': {
        const colors = [expression()];
        while (match(',')) colors.push(expression());
        if (colors.length !== 3) throw new VoltError(`'theme' takes three colours - main (background), ink (text) and accent (buttons), like: theme "#E8D9BF", "#2B1B12", "#B23A48" - got ${colors.length}`, line);
        return { kind: 'Theme', colors, line };
      }
      // picture "cappuccino.svg"   or   picture "cappuccino.svg", "A cappuccino"
      case 'picture': {
        if (check('string') && [',', '}', 'eof'].includes(peek(1).type) || check('string') && peek(1).line !== peek().line) {
          const file = next().value;
          const alt = match(',') ? expression() : null;
          return { kind: 'Picture', file, alt, line };
        }
        const src = expression();
        const alt = match(',') ? expression() : null;
        return { kind: 'Picture', src, alt, line };
      }
      // row { ... }   card { ... }
      // row 3 { ... }   - the same, in 3 equal columns (one column on phones)
      case 'row': case 'card': {
        const cols = t.value === 'row' && check('number') ? next().value : 0;
        if (cols && (cols < 1 || cols > 6 || cols % 1)) throw new VoltError(`A row can have 1 to 6 columns, not ${cols}`, line);
        return { kind: 'WebBox', box: t.value, cols, body: block(), line };
      }
      // field name "Your name" [secret|phone|email|long] [{ on change }]
      case 'field': {
        const name = expect('ident', 'a variable name').value;
        const label = expression();
        let style = '';
        if (check('ident') && ['secret', 'phone', 'email', 'long'].includes(peek().value)) style = next().value;
        return { kind: 'Field', name, label, style, body: optBlock(), line };
      }
      // checkbox milk "Oat milk" [{ ... }]
      case 'checkbox': {
        const name = expect('ident', 'a variable name').value;
        return { kind: 'Checkbox', name, label: expression(), body: optBlock(), line };
      }
      // choose size "Cup size" from ["Small", "Medium", "Large"] [{ ... }]
      case 'choose': {
        const name = expect('ident', 'a variable name').value;
        const label = expression();
        const fromTok = next();
        if (!(fromTok.type === 'ident' && fromTok.value === 'from')) throw new VoltError(`Expected 'from' and a list of choices, like: choose size "Cup size" from ["Small", "Medium", "Large"]`, fromTok.line);
        return { kind: 'Choose', name, label, options: expression(), body: optBlock(), line };
      }
      // slider tip "Tip (%)" from 0 to 25 [{ ... }]
      case 'slider': {
        const name = expect('ident', 'a variable name').value;
        const label = expression();
        const fromTok = next();
        if (!(fromTok.type === 'ident' && fromTok.value === 'from')) throw new VoltError(`Expected 'from', like: slider tip "Tip (%)" from 0 to 25`, fromTok.line);
        const lo = expression();
        expect('to', "'to', like: slider tip \"Tip\" from 0 to 25");
        return { kind: 'Slider', name, label, lo, hi: expression(), body: optBlock(), line };
      }
    }
    throw new VoltError(`Unknown website command '${t.value}'`, line);
  }

  function topLevelOnly(t) {
    throw new VoltError(`'${t.value}' can only be used at the top level, not inside { }`, t.line);
  }

  // A time: either 500ms / 2s, or an expression followed by ms or s ("wait gap ms")
  function duration(what) {
    const t = peek();
    if (t.type === 'duration') {
      next();
      return { kind: 'Number', value: String(t.value), line: t.line };
    }
    const value = expression();
    const unit = peek();
    if (unit.type === 'ident' && (unit.value === 'ms' || unit.value === 's')) {
      next();
      if (unit.value === 'ms') return value;
      return { kind: 'Binary', op: '*', left: value, right: { kind: 'Number', value: '1000', line: unit.line }, line: unit.line };
    }
    throw new VoltError(`Expected 'ms' or 's' after the time for ${what}, found ${describe(unit)}`, unit.line);
  }

  function statement(topLevel) {
    const t = peek();
    const line = t.line;

    switch (t.type) {
      // pin led = 13     pin button = 2 input     pin knob = A0 analog
      case 'pin': {
        if (!topLevel) topLevelOnly(t);
        next();
        const name = expect('ident', 'a pin name').value;
        expect('=', "'='");
        const pinNumber = () => {
          const numTok = next();
          if (numTok.type === 'number') return numTok.value;
          if (numTok.type === 'ident' && /^A\d+$/.test(numTok.value)) return numTok.value;
          throw new VoltError(`Expected a pin number like 13 or A0 but found ${describe(numTok)}`, numTok.line);
        };
        // pin motor = 8, 9, 10, 11 stepper      (a stepper uses 4 pins: IN1, IN2, IN3, IN4)
        const nums = [pinNumber()];
        while (match(',')) nums.push(pinNumber());
        let mode = 'output';
        if (PIN_MODES.includes(peek().type)) mode = next().type;
        if (mode === 'stepper' && nums.length !== 4) {
          throw new VoltError(`A stepper needs 4 pins (IN1, IN2, IN3, IN4), like: pin ${name} = 8, 9, 10, 11 stepper`, line);
        }
        if (mode !== 'stepper' && nums.length > 1) {
          throw new VoltError(`Only stepper pins use more than one number. Did you mean: pin ${name} = ${nums.join(', ')} stepper`, line);
        }
        return { kind: 'Pin', name, num: nums[0], nums, mode, line };
      }

      // let count = 0      let name = "Ethan"
      case 'let': {
        next();
        const name = expect('ident', 'a variable name').value;
        expect('=', "'='");
        return { kind: 'Let', name, value: expression(), topLevel, line };
      }

      // fn add(a, b) { return a + b }
      case 'fn': {
        if (!topLevel) topLevelOnly(t);
        next();
        const name = expect('ident', 'a function name').value;
        expect('(', "'('");
        const params = [];
        if (!check(')')) {
          do { params.push(expect('ident', 'a parameter name').value); } while (match(','));
        }
        expect(')', "')'");
        return { kind: 'Fn', name, params, body: block(), line };
      }

      // return x
      case 'return': {
        next();
        const value = check('}') ? null : expression();
        return { kind: 'Return', value, line };
      }

      // forever { ... }
      case 'forever': {
        if (!topLevel) topLevelOnly(t);
        next();
        return { kind: 'Forever', body: block(), line };
      }

      // every 500ms { ... }
      case 'every': {
        if (!topLevel) topLevelOnly(t);
        next();
        // every frame { ... }      (#html games: 60 times a second, in step with the screen)
        if (peek().type === 'ident' && peek().value === 'frame') {
          next();
          return { kind: 'EveryFrame', body: block(), line };
        }
        const ms = expect('duration', 'a time like 500ms or 2s (or the word frame)').value;
        return { kind: 'Every', ms, body: block(), line };
      }

      // after 1700ms { ... }   runs the block once, later, without holding up the game.
      // Unlike 'wait' it does not stop everything else while it counts down.
      case 'after': {
        next();
        const ms = expect('duration', 'a time like 500ms or 2s').value;
        return { kind: 'After', ms, body: block(), line };
      }

      // when button pressed { ... }
      case 'when': {
        if (!topLevel) topLevelOnly(t);
        next();
        // when key "k" pressed { ... }      (web pages)
        if (peek().type === 'ident' && peek().value === 'key' && peek(1).type === 'string') {
          next();
          const key = next().value;
          expect('pressed', "'pressed'");
          return { kind: 'WhenKey', key, body: block(), line };
        }
        // when request "GET /todos/:id" { ... }      (#js backend, run with Node)
        if (peek().type === 'ident' && peek().value === 'request' && peek(1).type === 'string') {
          next();
          const raw = next().value;
          const m = /^([A-Za-z]+)\s+(\/\S*)$/.exec(raw.trim());
          if (!m) {
            throw new VoltError(`'when request' needs a method and a path, like "GET /todos" or "POST /todos/:id" - got "${raw}"`, line);
          }
          const method = m[1].toUpperCase();
          if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            throw new VoltError(`'${m[1]}' isn't a request method 'when request' understands - use GET, POST, PUT, PATCH or DELETE`, line);
          }
          return { kind: 'WhenRequest', method, path: m[2], body: block(), line };
        }
        const pin = expect('ident', 'a pin name').value;
        expect('pressed', "'pressed'");
        return { kind: 'When', pin, body: block(), line };
      }

      // on led / off led / toggle led
      case 'on':
      case 'off':
      case 'toggle': {
        next();
        const pin = expect('ident', 'a pin name').value;
        return { kind: 'Write', action: t.type, pin, line };
      }

      // set led to 50      (pwm: 0-100%, servo: 0-180 degrees, output: on if not 0)
      case 'set': {
        next();
        const pin = expect('ident', 'a pin name').value;
        // set motor speed to 10      (stepper speed, in turns per minute)
        if (peek().type === 'ident' && peek().value === 'speed') {
          next();
          expect('to', "'to'");
          return { kind: 'SetSpeed', pin, value: expression(), line };
        }
        expect('to', "'to'");
        return { kind: 'Set', pin, value: expression(), line };
      }

      // step motor 512      (2048 steps = one full turn; negative goes the other way)
      // turn motor 90       (degrees; negative goes the other way)
      case 'step':
      case 'turn': {
        next();
        const pin = expect('ident', 'a stepper pin name').value;
        return { kind: t.type === 'step' ? 'Step' : 'Turn', pin, value: expression(), line };
      }

      // fade led to 100 over 2s
      case 'fade': {
        next();
        const pin = expect('ident', 'a pin name').value;
        expect('to', "'to'");
        const value = expression();
        expect('over', "'over'");
        return { kind: 'Fade', pin, value, time: duration("'fade'"), line };
      }

      // tone buzzer 440 for 200ms          (boards: a buzzer on a pin)
      // tone 440 for 200ms                 (#html: a retro beep through the speakers)
      // tone 880 to 220 for 150ms          (#html: slides from one pitch to another)
      case 'tone': {
        next();
        let pin = null;
        let freq = expression();
        if (!check('for') && !check('to')) {
          // the first value was the pin: tone buzzer 440 for 200ms
          if (freq.kind !== 'Var') throw new VoltError("Expected 'for' after the pitch, like: tone 440 for 200ms", peek().line);
          pin = freq.name;
          freq = expression();
        }
        let toFreq = null;
        if (match('to')) toFreq = expression();
        expect('for', "'for'");
        return { kind: 'Tone', pin, freq, toFreq, time: duration("'tone'"), line };
      }

      // wait 200ms     wait gap ms
      case 'wait':
        next();
        return { kind: 'Wait', time: duration("'wait'"), line };

      // print "hello"
      case 'print':
        next();
        return { kind: 'Print', value: expression(), line };

      // show "Score: " + score      (on a page: one line that updates; elsewhere: like print)
      case 'show':
        next();
        return { kind: 'Show', value: expression(), line };

      // clear      (wipes printed text)
      case 'clear':
        next();
        return { kind: 'Clear', line };

      // stop      (ends the program)
      case 'stop':
        next();
        return { kind: 'Stop', line };

      // for i from 1 to 10 { ... }      (counts down too: for i from 10 to 1)
      case 'for': {
        next();
        // for each enemy in enemies { ... }      (every value in a list)
        if (peek().type === 'ident' && peek().value === 'each' && peek(1).type === 'ident' && peek(2).type === 'ident' && peek(2).value === 'in') {
          next();
          const item = next().value;
          next();
          return { kind: 'ForEach', name: item, list: expression(), body: block(), line };
        }
        const name = expect('ident', 'a name for the counter, like i').value;
        const from = peek();
        if (!(from.type === 'ident' && from.value === 'from')) {
          throw new VoltError(`Expected 'from' after '${name}', like: for ${name} from 1 to 10 { }`, from.line);
        }
        next();
        const start = expression();
        expect('to', "'to'");
        const end = expression();
        return { kind: 'For', name, start, end, body: block(), line };
      }

      // if cond { ... } else { ... }
      case 'if':
        return ifStatement();

      // repeat 3 { ... }
      case 'repeat': {
        next();
        const count = expression();
        return { kind: 'Repeat', count, body: block(), line };
      }

      // while cond { ... }
      case 'while': {
        next();
        const cond = expression();
        return { kind: 'While', cond, body: block(), line };
      }

      // break
      case 'break':
        next();
        return { kind: 'Break', line };

      // # raw code line
      case 'raw':
        next();
        return { kind: 'Raw', code: t.value, line, rel: t.rel || 0 };

      // ## raw code for the top of the file, or #include
      case 'rawtop':
        if (!topLevel) {
          throw new VoltError("'##' and '#include' lines must be at the top level, not inside { }. Use a single '#' here", line);
        }
        next();
        return { kind: 'RawTop', code: t.value, line };

      // count = count + 1     or     beep(3)     or     score += 1
      case 'ident': {
        // A gamedev struct type: Player = type { name: string, health: int, speed: float }
        if (peek(1).type === '=' && peek(2).type === 'ident' && peek(2).value === 'type' && peek(3).type === '{') {
          if (!topLevel) topLevelOnly(t);
          next(); next(); next(); next(); // name  =  type  {
          const fields = [];
          while (!check('}')) {
            const fname = expect('ident', 'a field name').value;
            expect(':', "':' after the field name, like health: int");
            const fkind = expect('ident', 'a field type like string, int, float or bool').value;
            fields.push({ name: fname, kindName: fkind });
            if (!match(',')) break;
          }
          expect('}', "'}' to close the type");
          return { kind: 'TypeDecl', name: t.value, fields, line };
        }
        // Changing a field, possibly through a list: player.health = 10   enemies[i].hp -= 5
        if (peek(1).type === '.' || peek(1).type === '[') {
          const save = pos;
          next();
          let e = { kind: 'Var', name: t.value, line };
          let steps = 0;
          while (check('.') || check('[')) {
            if (check('.')) {
              next();
              const fname = expect('ident', 'a field name').value;
              e = { kind: 'Member', target: e, field: fname, line };
            } else {
              next();
              const idx = expression();
              expect(']', "']'");
              e = { kind: 'Index', target: e, index: idx, line };
            }
            steps++;
          }
          if (steps > 0 && e.kind === 'Member' && ['=', '+=', '-=', '*=', '/='].includes(peek().type)) {
            const opTok = next();
            let value = expression();
            if (opTok.type !== '=') {
              value = { kind: 'Binary', op: opTok.type[0], left: e, right: value, line };
            }
            return { kind: 'MemberAssign', target: e.target, field: e.field, value, line };
          }
          pos = save;   // not a field assignment after all - let the rest of this function try it
        }
        if (['+=', '-=', '*=', '/='].includes(peek(1).type)) {
          next();
          const opTok = next();
          const value = expression();
          const target = { kind: 'Var', name: t.value, line };
          return { kind: 'Assign', name: t.value, value: { kind: 'Binary', op: opTok.type[0], left: target, right: value, line }, line };
        }
        // Changing one value in a list: scores[2] = 10     hp[i] -= 1
        if (peek(1).type === '[') {
          next();
          next();
          const index = expression();
          expect(']', "']'");
          const opTok = next();
          if (!['=', '+=', '-=', '*=', '/='].includes(opTok.type)) {
            throw new VoltError(`Expected '=' after ${t.value}[...], like: ${t.value}[0] = 5`, opTok.line);
          }
          let value = expression();
          if (opTok.type !== '=') {
            const current = { kind: 'Index', target: { kind: 'Var', name: t.value, line }, index, line };
            value = { kind: 'Binary', op: opTok.type[0], left: current, right: value, line };
          }
          return { kind: 'IndexAssign', name: t.value, index, value, line };
        }
        // Game and list commands
        if ((GAME_WORDS.includes(t.value) || LIST_WORDS.includes(t.value)) && (!NOT_A_COMMAND.includes(peek(1).type) || parenOpensCommandArgs())) {
          next();
          return gameStatement(t, topLevel);
        }
        if (isWebStatement()) return webStatement(topLevel);
        // Web page commands. They aren't keywords, so 'pin button = 2' still works:
        //   button "Click me" { ... }      title "My page"      html "<b>bold</b>"
        if (PAGE_WORDS.includes(t.value) && !['=', '(', 'eof'].includes(peek(1).type)) {
          next();
          if (t.value === 'button') {
            if (!topLevel && !pageDepth) topLevelOnly(t);
            const label = expression();
            return { kind: 'Button', label, body: block(), line };
          }
          return { kind: t.value === 'title' ? 'Title' : 'Html', value: expression(), line };
        }
        if (peek(1).type === '(') {
          return { kind: 'CallStmt', call: primary(), line };
        }
        next();
        expect('=', `'=' after '${t.value}'`);
        return { kind: 'Assign', name: t.value, value: expression(), line };
      }

      default:
        throw new VoltError(`A line can't start with ${describe(t)}`, line);
    }
  }

  function ifStatement() {
    const line = expect('if', "'if'").line;
    const cond = expression();
    const then = block();
    let otherwise = null;
    if (match('else')) {
      otherwise = check('if') ? [ifStatement()] : block();   // supports "else if"
    }
    return { kind: 'If', cond, then, otherwise, line };
  }

  // Little words inside game commands (at, size, frame, color ...) aren't keywords either
  // (an option word only counts on the same line, so 'color = 3' on the next line is still its own statement)
  const isWord = (w) => peek().type === 'ident' && peek().value === w && peek().line === tokens[pos - 1].line;
  function word(w, example) {
    if (isWord(w)) return next();
    throw new VoltError(`Expected '${w}' but found ${describe(peek())}. Like this: ${example}`, peek().line);
  }
  function pair() {
    const a = expression();
    expect(',', "','");
    return [a, expression()];
  }

  function gameStatement(t, topLevel) {
    const line = t.line;
    switch (t.value) {
      // canvas 320, 180      (makes a pixel screen, 320 pixels wide and 180 tall)
      case 'canvas': {
        const [w, h] = pair();
        return { kind: 'Canvas', w, h, line };
      }
      // image tiles = "dungeon.png"
      case 'image': {
        if (!topLevel) topLevelOnly(t);
        const name = expect('ident', 'a name for the image').value;
        expect('=', "'='");
        const file = expect('string', 'the image file in quotes, like "tiles.png"').value;
        return { kind: 'Image', name, file, line };
      }
      // video clip = "intro.mp4"      (packed into the page, played with a <video> element)
      case 'video': {
        if (!topLevel) topLevelOnly(t);
        const name = expect('ident', 'a name for the video').value;
        expect('=', "'='");
        const file = expect('string', 'the video file in quotes, like "clip.mp4"').value;
        return { kind: 'Video', name, file, line };
      }
      // model3d hunter = "hunter.glb"      (a 3D model, put it in the world with put3d)
      case 'model3d': {
        if (!topLevel) topLevelOnly(t);
        const name = expect('ident', 'a name for the model').value;
        expect('=', "'='");
        const file = expect('string', 'the model file in quotes, like "hunter.glb"').value;
        return { kind: 'Model3d', name, file, line };
      }
      // sprite hero = tiles at 128, 106 size 16, 22 frames 4
      case 'sprite': {
        if (!topLevel) topLevelOnly(t);
        const name = expect('ident', 'a name for the sprite').value;
        expect('=', "'='");
        const image = expect('ident', 'the name of an image').value;
        const ex = `sprite ${name} = ${image} at 0, 0 size 16, 16 frames 4`;
        word('at', ex);
        const [x, y] = pair();
        word('size', ex);
        const [w, h] = pair();
        let frames = { kind: 'Number', value: '1', line };
        if (isWord('frames')) { next(); frames = expression(); }
        return { kind: 'Sprite', name, image, x, y, w, h, frames, line };
      }
      // draw hero at x, y frame f flip left angle 90 size 2 alpha 50 flash hurt
      case 'draw': {
        const sprite = expect('ident', 'a sprite name').value;
        word('at', `draw ${sprite} at x, y`);
        const [x, y] = pair();
        const opts = {};
        for (;;) {
          if (isWord('flipped')) { next(); opts.flip = { kind: 'Bool', value: true, line }; continue; }
          if (isWord('glow')) { next(); opts.glow = true; continue; }
          const o = ['frame', 'flip', 'angle', 'size', 'alpha', 'flash', 'tint', 'scale'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'Draw', sprite, x, y, opts, line };
      }
      // paint "#14111a"      (fills the whole screen)
      case 'paint':
        return { kind: 'Paint', color: expression(), line };
      // box x, y, 40, 8 color "#ff4d6d"
      case 'box': {
        const [x, y] = pair();
        expect(',', "','");
        const [w, h] = pair();
        const opts = {};
        let color = null;
        for (;;) {
          if (isWord('color')) { next(); color = expression(); continue; }
          const o = ['round', 'edge', 'edgecolor'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'Box', x, y, w, h, color, opts, line };
      }
      // circle x, y, r color "#ffd23f" edge 2 edgecolor "#000"
      case 'circle': {
        const [x, y] = pair();
        expect(',', "','");
        const rad = expression();
        const opts = {};
        let color = null;
        for (;;) {
          if (isWord('color')) { next(); color = expression(); continue; }
          const o = ['edge', 'edgecolor'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'Circle', x, y, r: rad, color, opts, line };
      }
      // poly x, y, r, sides color "#..." angle 90 edge 2 edgecolor "#..."
      case 'poly': {
        const [x, y] = pair();
        expect(',', "','");
        const [rad, sides] = pair();
        const opts = {};
        let color = null;
        for (;;) {
          if (isWord('color')) { next(); color = expression(); continue; }
          const o = ['angle', 'edge', 'edgecolor'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'Poly', x, y, r: rad, sides, color, opts, line };
      }
      // write "Hello" at 10, 10 color "#ffd23f" size 2 centered shadow
      case 'write': {
        const value = expression();
        word('at', 'write "Hello" at 10, 10');
        const [x, y] = pair();
        const opts = {};
        for (;;) {
          if (isWord('centered')) { next(); opts.centered = true; continue; }
          if (isWord('shadow')) { next(); opts.shadow = true; continue; }
          if (isWord('bold')) { next(); opts.bold = true; continue; }
          if (isWord('right')) { next(); opts.right = true; continue; }
          const o = ['color', 'size', 'font'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'WriteText', value, x, y, opts, line };
      }
      // camera x, y      (moves the view; HUD things go after camera 0, 0)
      case 'camera': {
        const [x, y] = pair();
        return { kind: 'Camera', x, y, line };
      }
      // ---- 3D (Three.js): the 3D world, drawn behind the 2D canvas (which then works as the HUD) ----
      // world3d "#05060a" fog 1400 ambient 8 fov 75 shadows
      case 'world3d': {
        const color = expression();
        const opts = {};
        for (;;) {
          if (isWord('shadows')) { next(); opts.shadows = true; continue; }
          const o = ['fog', 'ambient', 'fov'].find(isWord);
          if (!o) break;
          next();
          opts[o] = expression();
        }
        return { kind: 'Cmd3d', cmd: 'world3d', args: [color], opts, line };
      }
      case 'clear3d':
      case 'render3d':
        return { kind: 'Cmd3d', cmd: t.value, args: [], opts: {}, line };
      // shader3d id, "lava"   or   shader3d id, "water", "#2a7fb8"      shadercode3d "name", "glsl"
      case 'shader3d': case 'shadercode3d': {
        const args = [expression()];
        while (match(',')) args.push(expression());
        const ok = t.value === 'shader3d' ? (args.length === 2 || args.length === 3) : args.length === 2;
        if (!ok) {
          throw new VoltError(t.value === 'shader3d'
            ? `'shader3d' needs an object and a shader name (and optionally a colour), like: shader3d rock, "lava"  - got ${args.length} values`
            : `'shadercode3d' needs a name and the GLSL, like: shadercode3d "toxic", "col = base * fbm3(pos * 3.0 + t);"  - got ${args.length} values`, line);
        }
        return { kind: 'Cmd3d', cmd: t.value, args, opts: {}, line };
      }
      // camera3d x, y, z, yaw, pitch      move3d id, x, y, z      turn3d id, yaw      show3d id, flag
      // glow3d id, "#4de1ff"      torch3d power, range
      // toon3d bands, outline, rim      shot3d x, y, z, atx, aty, atz, ms      lookat3d x, y, z
      // shake3d power, ms      slowmo3d percent, ms      hitstop3d ms      bars3d on
      case 'camera3d': case 'move3d': case 'turn3d': case 'show3d': case 'glow3d': case 'torch3d': case 'anim3d': case 'fx3d': case 'shine3d': case 'burst3d': case 'look3d':
      case 'toon3d': case 'shot3d': case 'lookat3d': case 'shake3d': case 'slowmo3d': case 'hitstop3d': case 'bars3d': case 'sky3d': case 'join3d':
      case 'slash3d': case 'magic3d': case 'shock3d': case 'beam3d': {
        const need = { camera3d: 5, move3d: 4, turn3d: 2, show3d: 2, glow3d: 2, torch3d: 2, anim3d: 2, fx3d: 3, shine3d: 3, burst3d: 6, look3d: 2,
          toon3d: 3, shot3d: 7, lookat3d: 3, shake3d: 2, slowmo3d: 2, hitstop3d: 1, bars3d: 1, sky3d: 1, join3d: 2,
          slash3d: 6, magic3d: 6, shock3d: 5, beam3d: 8 }[t.value];
        const args = [expression()];
        while (match(',')) args.push(expression());
        if (args.length !== need) {
          throw new VoltError(`'${t.value}' needs ${need} values separated by commas, got ${args.length}`, line);
        }
        return { kind: 'Cmd3d', cmd: t.value, args, opts: {}, line };
      }
      // audio hit = "hit1.mp3", "hit2.mp3"      (several files: one is picked at random each time)
      case 'audio': {
        if (!topLevel) topLevelOnly(t);
        const name = expect('ident', 'a name for the sound').value;
        expect('=', "'='");
        const files = [expect('string', 'the sound file in quotes, like "hit.mp3"').value];
        while (match(',')) files.push(expect('string', 'another sound file in quotes').value);
        return { kind: 'Audio', name, files, line };
      }
      // sound hit      sound hit volume 40
      case 'sound': {
        const name = expect('ident', 'the name of a sound (made with audio)').value;
        let volume = null;
        if (isWord('volume')) { next(); volume = expression(); }
        return { kind: 'Sound', name, volume, line };
      }
      // volume 50      (how loud everything is, 0 to 100)
      case 'volume':
        return { kind: 'Volume', value: expression(), line };
      // touchpad "x", "z"      (on phones: arrow pad plus buttons for these keys)
      case 'touchpad': {
        const keys = [expect('string', 'a key in quotes, like "x"').value];
        while (match(',')) keys.push(expect('string', 'a key in quotes, like "x"').value);
        // optional pictures: stick "pad.png", "nub.png"   button "button.png"   icons "a.png", "b.png"
        const art = {};
        const files = () => {
          const list = [expect('string', 'a picture file in quotes').value];
          while (match(',')) list.push(expect('string', 'a picture file in quotes').value);
          return list;
        };
        for (;;) {
          const o = ['stick', 'button', 'icons'].find(isWord);
          if (!o) break;
          next();
          art[o] = files();
        }
        if (art.icons && art.icons.length !== keys.length) {
          throw new VoltError(`Give one icon per key: ${keys.length} key${keys.length === 1 ? '' : 's'}, ${art.icons.length} icon${art.icons.length === 1 ? '' : 's'}`, line);
        }
        return { kind: 'Touchpad', keys, art, line };
      }
      // music "e5 g5 a5 _", "a2 - e2 -" tempo 140      music off
      case 'music': {
        if (match('off')) return { kind: 'Music', melody: null, line };
        const melody = expression();
        const bass = match(',') ? expression() : null;
        let tempo = { kind: 'Number', value: '140', line };
        if (isWord('tempo')) { next(); tempo = expression(); }
        return { kind: 'Music', melody, bass, tempo, line };
      }
      // save "best", score      (kept in this browser; read it back with saved("best", 0))
      case 'save': {
        const key = expression();
        expect(',', "',' between the name and the value, like: save \"best\", score");
        return { kind: 'Save', key, value: expression(), line };
      }
      // add 5 to scores
      case 'add': {
        const value = expression();
        expect('to', "'to'");
        const list = expect('ident', 'a list name').value;
        return { kind: 'ListAdd', list, value, line };
      }
      // remove scores[0]
      case 'remove': {
        const list = expect('ident', 'a list name').value;
        if (!check('[')) throw new VoltError(`Say which item to remove, like: remove ${list}[0]`, line);
        next();
        const index = expression();
        expect(']', "']'");
        return { kind: 'ListRemove', list, index, line };
      }
    }
    throw new Error(`Compiler bug: game word ${t.value}`);
  }

  // ---- Expressions, lowest precedence first ----
  // or -> and -> comparison -> add/subtract -> multiply/divide -> unary -> primary

  function binaryLevel(nextLevel, ops) {
    return function () {
      let left = nextLevel();
      while (ops.includes(peek().type)) {
        const op = next();
        const right = nextLevel();
        left = { kind: 'Binary', op: op.type, left, right, line: op.line };
      }
      return left;
    };
  }

  function unary() {
    if (check('not') || check('-')) {
      const op = next();
      return { kind: 'Unary', op: op.type, operand: unary(), line: op.line };
    }
    return primary();
  }

  // A value, then any number of [index] or .field after it: rows[y][x]   player.health
  function primary() {
    let e = atom();
    while ((check('[') || check('.')) && (e.kind === 'Var' || e.kind === 'Index' || e.kind === 'Member' || e.kind === 'List' || e.kind === 'Call' || e.kind === 'StructLit')) {
      if (check('[')) {
        const line = next().line;
        const index = expression();
        expect(']', "']'");
        e = { kind: 'Index', target: e, index, line };
      } else {
        const line = next().line;
        const field = expect('ident', 'a field name').value;
        e = { kind: 'Member', target: e, field, line };
      }
    }
    return e;
  }

  function atom() {
    const t = next();
    switch (t.type) {
      case 'number': return { kind: 'Number', value: t.value, line: t.line };
      case 'string': return { kind: 'String', value: t.value, line: t.line };
      case 'true':   return { kind: 'Bool', value: true, line: t.line };
      case 'false':  return { kind: 'Bool', value: false, line: t.line };
      case 'uptime': return { kind: 'Uptime', line: t.line };
      // ask "What's your name?"  (everything up to a comparison is the question)
      // input works the same, like Python: input "Name?" or input("Name?")
      case 'ask':
      case 'input':  return { kind: 'Ask', prompt: additive(), line: t.line };
      case 'ident': {
        // confirm "Place this order?"  -> a Yes/No popup, true if they pick Yes   (#html)
        if (t.value === 'confirm' && check('string')) return { kind: 'Confirm', prompt: additive(), line: t.line };
        if (match('(')) {
          const args = [];
          if (!check(')')) {
            do { args.push(expression()); } while (match(','));
          }
          expect(')', "')'");
          return { kind: 'Call', name: t.value, args, line: t.line };
        }
        // A struct value: Player { name: "Finn", health: 10, speed: 2 }
        if (check('{') && declaredTypes.has(t.value)) {
          next();
          const fields = [];
          while (!check('}')) {
            const fname = expect('ident', 'a field name').value;
            expect(':', "':' after the field name, like health: 10");
            const value = expression();
            fields.push({ name: fname, value });
            if (!match(',')) break;
          }
          expect('}', "'}' to close the struct value");
          return { kind: 'StructLit', type: t.value, fields, line: t.line };
        }
        // Looks like someone's trying Player { field: value } but never declared Player as a type
        if (check('{') && peek(1).type === 'ident' && peek(2).type === ':') {
          throw new VoltError(`'${t.value}' isn't a type. Declare it first, like: ${t.value} = type { name: string, health: int }`, t.line);
        }
        return { kind: 'Var', name: t.value, line: t.line };
      }
      case 'read': {
        const pin = expect('ident', 'a pin name').value;
        return { kind: 'Read', pin, line: t.line };
      }
      case '(': {
        const e = expression();
        expect(')', "')'");
        return e;
      }
      // A list: [3, 5, 8]     [] is an empty list
      case '[': {
        const items = [];
        if (!check(']')) {
          do {
            if (check(']')) break;     // allows a comma after the last item
            items.push(expression());
          } while (match(','));
        }
        expect(']', "']' to close the list");
        return { kind: 'List', items, line: t.line };
      }
      default:
        if (t.value === 'pressed') throw new VoltError(`'pressed' only works in 'when button pressed { }'. To check a keyboard key use held("space"), or write 'when key "space" pressed { }'`, t.line);
        throw new VoltError(`Expected a value but found ${describe(t)}`, t.line);
    }
  }

  const multiplicative = binaryLevel(unary, ['*', '/', '%']);
  const additive = binaryLevel(multiplicative, ['+', '-']);
  const comparison = binaryLevel(additive, ['==', '!=', '<', '>', '<=', '>=']);
  const andExpr = binaryLevel(comparison, ['and']);
  const expression = binaryLevel(andExpr, ['or']);

  return program();
}

// =====================================================================
//  3. GENERATOR - turns the tree into code for the chosen language
// =====================================================================

// Every output Volt can make
const TARGETS = {
  cpp:         { label: 'Arduino C++', board: true,  lang: 'cpp', file: (n) => `${n}.ino` },
  micropython: { label: 'MicroPython', board: true,  lang: 'py',  file: () => 'main.py' },
  python:      { label: 'Python',      board: false, lang: 'py',  file: (n) => `${n}.py` },
  ruby:        { label: 'Ruby',        board: false, lang: 'rb',  file: (n) => `${n}.rb` },
  js:          { label: 'JavaScript',  board: false, lang: 'js',  file: (n) => `${n}.js` },
  html:        { label: 'HTML page',   board: false, lang: 'js',  file: () => 'index.html' },
};

// Addon-registered targets: id -> generate(ast) => string. Populated only
// by registerTarget() below; the four built-in targets never go through
// this - they're handled by the generate() function directly.
const EXTRA_GENERATORS = {};

// Lets an addon add a brand new output language without touching the
// generator above (which is tightly woven together for the 4 built-in
// targets and isn't meant to be forked). An addon target reuses Volt's
// real lexer and parser - so addon authors get real Volt syntax for free
// and never have to write their own parser - and supplies only its own
// backend: a generate(ast) function that walks the same AST shape the
// built-in targets use (see the full list of node .kind values in
// docs/PLUGINS.md) and returns the output source as a string.
//   registerTarget('rust', {
//     label: 'Rust',
//     file: (name) => `${name}.rs`,
//     generate(ast) { ... return rustSourceString; },
//   });
// After that, a .volt file starting with "#rust" compiles through this
// generator instead of one of the built-ins.
function registerTarget(firstLineWord, def) {
  const id = firstLineWord.toLowerCase();
  if (TARGET_NAMES[id] || EXTRA_GENERATORS[id]) {
    throw new Error(`A target called '${id}' is already registered`);
  }
  TARGET_NAMES[id] = id;
  TARGETS[id] = { label: def.label || id, board: !!def.board, lang: def.lang || 'text', file: def.file || ((n) => `${n}.${id}.txt`) };
  EXTRA_GENERATORS[id] = def.generate;
}

// What can go on the first line. 'python?' means: MicroPython if the program uses pins
const TARGET_NAMES = {
  'c++': 'cpp', cpp: 'cpp', arduino: 'cpp',
  micropython: 'micropython',
  python: 'python?', py: 'python?',
  ruby: 'ruby', rb: 'ruby',
  js: 'js', javascript: 'js', node: 'js',
  html: 'html', web: 'html',
};

// Built-in functions: name -> number of values they take
const BUILTINS = {
  random: 2, abs: 1, min: 2, max: 2, constrain: 3, map: 5, number: 1, text: 1, length: 1, upper: 1, lower: 1, trim: 1, contains: 2, part: 3, sign: 1, held: 1, saved: 2, touchscreen: 0,
  // 3D and engine helpers (sin3/cos3/atan2 use tenths of a degree and thousandths - see the 3D section of the reference)
  block3d: 7, ball3d: 5, cyl3d: 6, lamp3d: 6, put3d: 6, group3d: 3, mousedx: 0, mousedy: 0, locked3d: 0, clicked3d: 0, hot3d: 4, sky3d: 1, screenx3d: 3, screeny3d: 3, onscreen3d: 3, crisp: 1, sin3: 1, cos3: 1, atan2: 2,
  // everyday math (decimal sin/cos in degrees)
  sqrt: 1, sin: 1, cos: 1,
  // small gamedev helpers - plain math, so they work on every target
  dist: 4,       // dist(x1, y1, x2, y2) -> straight-line distance, rounded down
  lerp: 3,       // lerp(from, to, percent) -> a point percent% of the way from 'from' to 'to'
  overlaps: 8,   // overlaps(ax, ay, aw, ah, bx, by, bw, bh) -> true if the two boxes touch
  // everyday math and text/list helpers, for non-game logic
  pow: 2,        // pow(base, exponent) -> base to the power of exponent, rounded down
  join: 2,       // join(list, separator) -> one piece of text, list items glued together with separator between them
  split: 2,      // split(text, separator) -> a list of the pieces of text between each separator
  // backend/Node helpers (#js run with Node; fetchText also works in #html)
  readFile: 1,   // readFile(path) -> the file's contents as text
  writeFile: 2,  // writeFile(path, text) -> saves text to a file, true if it worked
  envVar: 1,     // envVar(name) -> an environment variable's value, or "" if it isn't set
  fetchText: 1,  // fetchText(url) -> downloads a URL and returns its text
  // a small backend server (#js, run with Node): 'when request "GET /path" { }' registers a
  // route, serve(port) starts listening. Inside a route: requestMethod/requestPath/requestBody,
  // requestQuery(name)/requestParam(name), respondJson(v)/respondText(v)/respondStatus(code)
  serve: 1,            // serve(port) -> starts the backend server on that port
  requestMethod: 0,    // requestMethod() -> "GET", "POST", ...
  requestPath: 0,      // requestPath() -> the request's path, e.g. "/todos/12"
  requestBody: 0,      // requestBody() -> the raw request body as text
  requestQuery: 1,     // requestQuery(name) -> a ?name=value query value, or ""
  requestParam: 1,     // requestParam(name) -> a :name path value, or ""
  respondJson: 1,      // respondJson(value) -> answers the request with value as JSON
  respondText: 1,      // respondText(text) -> answers the request with plain text
  respondStatus: 1,    // respondStatus(code) -> sets the status code for the next respond*
  // JSON, for talking to a backend or reading its replies (#js and #html)
  jsonEncode: 1,       // jsonEncode(value) -> a number, piece of text or list, as JSON text
  jsonGet: 2,          // jsonGet(json, key) -> a field's value as text, "" if missing
  jsonGetList: 2,      // jsonGetList(json, key) -> an array field as a list of text
  jsonAt: 2,           // jsonAt(jsonArray, index) -> one element of a JSON array, as JSON text
  jsonLength: 1,       // jsonLength(jsonArray) -> how many elements are in a JSON array
  // a database, for a #js backend: dbOpen a SQLite file path or a postgres:// connection
  // string (needs "npm install pg" for Postgres); params is always a list, even an empty one
  dbOpen: 1,           // dbOpen(pathOrUrl) -> a database handle
  dbRun: 3,            // dbRun(db, sql, params) -> runs a statement that doesn't return rows
  dbQuery: 3,          // dbQuery(db, sql, params) -> runs a SELECT, returns rows as JSON text
  clock: 0,      // clock() -> the time now as text, like "14:05"   (#js and #html)
  secondsUntil: 1, // secondsUntil("2027-01-16 18:00") -> whole seconds until then (0 once it's passed)
  currentPage: 0,  // currentPage() -> the name of the page being shown (#html websites)
};

// Names that would clash with Volt, C++, Python, Ruby or JavaScript.
// All of them are checked for every program, so a Volt file can switch languages freely.
const RESERVED = new Set([
  // C++ / Arduino
  'int', 'long', 'float', 'double', 'char', 'bool', 'void', 'byte', 'short',
  'unsigned', 'signed', 'const', 'static', 'auto', 'return', 'for', 'while',
  'do', 'switch', 'case', 'break', 'continue', 'class', 'struct', 'new',
  'delete', 'this', 'default', 'goto', 'setup', 'loop', 'delay', 'millis',
  'micros', 'pinMode', 'digitalWrite', 'digitalRead', 'analogRead', 'analogWrite',
  'Serial', 'String', 'Servo', 'HIGH', 'LOW', 'INPUT', 'OUTPUT', 'INPUT_PULLUP',
  'LED_BUILTIN', 'randomSeed', 'noTone',
  // Python / MicroPython
  'def', 'import', 'from', 'in', 'is', 'None', 'True', 'False', 'lambda',
  'pass', 'yield', 'with', 'as', 'try', 'except', 'raise', 'global', 'del',
  'elif', 'assert', 'finally', 'nonlocal', 'async', 'await', 'Pin', 'PWM',
  'ADC', 'time', 'machine', 'range', 'str', 'len', 'list', 'dict', 'type', 'sum',
  'int', 'float', 'id', 'open', 'format', 'object',
  // Ruby
  'alias', 'begin', 'defined', 'end', 'ensure', 'module', 'next', 'nil', 'redo',
  'rescue', 'retry', 'self', 'super', 'then', 'undef', 'unless', 'until', 'puts',
  'gets', 'rand', 'sleep', 'require', 'p', 'elsif',
  // JavaScript
  'var', 'function', 'typeof', 'instanceof', 'null', 'undefined', 'throw', 'catch',
  'export', 'extends', 'debugger', 'of', 'document', 'window', 'console', 'Math',
  'Date', 'prompt', 'alert', 'setTimeout', 'setInterval', 'parseInt', 'arguments',
  'eval', 'Number', 'Object', 'Array', 'process', 'require', 'NaN', 'Infinity',
  // Volt built-in functions
  ...Object.keys(BUILTINS),
]);

// C++ helper functions, added to the output only when used.
// (Arduino's min/max/abs/constrain are macros that can run an argument twice,
//  which breaks things like min(random(1, 6), 3), so Volt uses its own.)
const CPP_HELPERS = {
  clamp: 'long __clamp(long v, long lo, long hi) { return v < lo ? lo : (v > hi ? hi : v); }',
  min: 'long __min(long a, long b) { return a < b ? a : b; }',
  max: 'long __max(long a, long b) { return a > b ? a : b; }',
  abs: 'long __abs(long v) { return v < 0 ? -v : v; }',
  upper: 'String __upper(String s) { s.toUpperCase(); return s; }',
  lower: 'String __lower(String s) { s.toLowerCase(); return s; }',
  trim: 'String __trim(String s) { s.trim(); return s; }',
};

// Stepper driver (28BYJ-48 + ULN2003): half-steps, 4096 per turn, coils on IN1..IN4
const CPP_STEPPER = [
  'const byte __half[8][4] = {{1,0,0,0},{1,1,0,0},{0,1,0,0},{0,1,1,0},{0,0,1,0},{0,0,1,1},{0,0,0,1},{1,0,0,1}};',
  'void __stepper_coils(const int *p, long pos) { int s = ((pos % 8) + 8) % 8; for (int i = 0; i < 4; i++) digitalWrite(p[i], __half[s][i]); }',
  'void __stepper_move(const int *p, long &pos, long rpm, long halfSteps) {',
  '  unsigned long wait = 60000000UL / (4096UL * (unsigned long)(rpm < 1 ? 1 : rpm));',
  '  long dir = halfSteps > 0 ? 1 : -1;',
  '  for (long i = 0; i < halfSteps * dir; i++) { pos += dir; __stepper_coils(p, pos); delayMicroseconds(wait); }',
  '}',
  'long __round_div(long a, long b) { return a >= 0 ? (a + b / 2) / b : -((-a + b / 2) / b); }',
  'void __stepper_to(const int *p, long &pos, long rpm, long angle) {',
  '  long now = ((pos % 4096) + 4096) % 4096;',
  '  long target = __round_div(((angle % 360) + 360) % 360 * 4096L, 360);',
  '  long diff = target - now;',
  '  if (diff > 2048) diff -= 4096;',
  '  if (diff < -2048) diff += 4096;',
  '  __stepper_move(p, pos, rpm, diff);',
  '}',
  'void __stepper_off(const int *p) { for (int i = 0; i < 4; i++) digitalWrite(p[i], LOW); }',
];
const PY_STEPPER = [
  '_HALF = ((1,0,0,0),(1,1,0,0),(0,1,0,0),(0,1,1,0),(0,0,1,0),(0,0,1,1),(0,0,0,1),(1,0,0,1))',
  'def _stepper_move(pins, pos, rpm, half_steps):',
  '    wait = 60000000 // (4096 * max(1, rpm))',
  '    d = 1 if half_steps > 0 else -1',
  '    for _ in range(abs(half_steps)):',
  '        pos += d',
  '        s = _HALF[pos % 8]',
  '        for i in range(4):',
  '            pins[i].value(s[i])',
  '        time.sleep_us(wait)',
  '    return pos',
  'def _stepper_to(pins, pos, rpm, angle):',
  '    diff = round((angle % 360) * 4096 / 360) - pos % 4096',
  '    if diff > 2048:',
  '        diff -= 4096',
  '    if diff < -2048:',
  '        diff += 4096',
  '    return _stepper_move(pins, pos, rpm, diff)',
  'def _stepper_off(pins):',
  '    for p in pins:',
  '        p.value(0)',
];

// Python helpers (desktop Python and MicroPython)
const PY_HELPERS = {
  ms: ['_start = time.monotonic()', 'def _ms():', '    return int((time.monotonic() - _start) * 1000)'],
  add: ['def _add(a, b):', '    if isinstance(a, str) or isinstance(b, str):', '        return str(a) + str(b)', '    return a + b'],
  num: ['def _num(v):', '    try:', '        return int(str(v).strip())', '    except ValueError:', '        return 0'],
  div: ['def _div(a, b):', '    # whole numbers divide by dropping the remainder; a decimal on either side means real division', '    return a // b if isinstance(a, int) and isinstance(b, int) else a / b'],
};

const RB_HELPERS = {
  ms: ['$_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)', 'def _ms', '  ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - $_start) * 1000).to_i', 'end'],
  truthy: ['def _truthy(v)', '  !(v.nil? || v == false || v == 0 || v == "")', 'end'],
  add: ['def _add(a, b)', '  (a.is_a?(String) || b.is_a?(String)) ? a.to_s + b.to_s : a + b', 'end'],
  ask: ['def _ask(q)', '  print(q.to_s + " ")', '  ($stdin.gets || "").chomp', 'end'],
};

const JS_HELPERS = {
  math3: ['const __D2R = Math.PI / 1800;', 'function __sin3(a) { return Math.round(Math.sin(a * __D2R) * 1000); }', 'function __cos3(a) { return Math.round(Math.cos(a * __D2R) * 1000); }', 'function __atan23(y, x) { const v = Math.round(Math.atan2(y, x) / __D2R); return ((v % 3600) + 3600) % 3600; }', 'function __sqrt3(v) { return Math.floor(Math.sqrt(Math.max(0, v))); }'],
  random: ['function __random(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }'],
  len: ['function __len(v) { return Array.isArray(v) ? v.length : String(v).length; }'],
  has: ['function __has(v, x) { return Array.isArray(v) ? v.includes(x) : String(v).includes(String(x)); }'],
  ask: [
    "const __rl = require('readline').createInterface({ input: process.stdin });",
    'const __lines = __rl[Symbol.asyncIterator]();',
    "async function __ask(q) { process.stdout.write(String(q) + ' '); const r = await __lines.next(); return r.done ? '' : r.value; }",
  ],
  div: ['function __div(a, b) { return (Number.isInteger(a) && Number.isInteger(b)) ? Math.trunc(a / b) : a / b; }'],
  fs: ["const __fs = require('fs');"],
  writeFile: ['function __writeFile(p, s) { try { __fs.writeFileSync(p, String(s)); return true; } catch (e) { return false; } }'],
  // a small backend server: 'when request' registers a route here, serve(port) starts
  // listening. AsyncLocalStorage keeps each request's own method/body/params/response
  // straight even while several requests are in flight (one awaiting a db query, say) -
  // a plain shared variable would mix them up.
  server: [
    "const __http = require('http');",
    'const __routes = [];',
    "function __addRoute(method, pattern, handler) { const names = []; const re = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { names.push(m.slice(1)); return '([^/]+)'; }) + '$'); __routes.push({ method, re, names, handler }); }",
    "const __reqStore = new (require('async_hooks').AsyncLocalStorage)();",
    'function __reqCtx() { return __reqStore.getStore() || {}; }',
    'function __serve(port) {',
    '  __http.createServer((req, res) => {',
    "    let body = '';",
    "    req.on('data', (c) => { body += c; });",
    "    req.on('end', () => {",
    "      const u = new URL(req.url, 'http://x');",
    '      let hit = null;',
    '      for (const r of __routes) {',
    '        if (r.method !== req.method) continue;',
    '        const m = r.re.exec(u.pathname);',
    '        if (m) { const params = {}; r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); }); hit = { handler: r.handler, params }; break; }',
    '      }',
    '      const ctx = { req, res, body, url: u, params: hit ? hit.params : {}, status: 200, sent: false };',
    '      __reqStore.run(ctx, async () => {',
    "        if (!hit) { res.statusCode = 404; res.end('Not found'); return; }",
    '        try { await hit.handler(); if (!ctx.sent) { res.statusCode = ctx.status; res.end(); } }',
    "        catch (e) { console.error(e); if (!ctx.sent) { res.statusCode = 500; res.end('Server error'); } }",
    '      });',
    '    });',
    "  }).listen(Number(port), () => console.log('Listening on port ' + port));",
    '  return true;',
    '}',
    "function __requestMethod() { return __reqCtx().req ? __reqCtx().req.method : ''; }",
    "function __requestPath() { const c = __reqCtx(); return c.url ? c.url.pathname : ''; }",
    "function __requestBody() { return __reqCtx().body || ''; }",
    "function __requestQuery(n) { const c = __reqCtx(); return c.url ? (c.url.searchParams.get(String(n)) || '') : ''; }",
    "function __requestParam(n) { const c = __reqCtx(); return (c.params && c.params[String(n)]) || ''; }",
    // dbQuery/jsonEncode already hand back JSON text, so sending that text straight through
    // (rather than JSON.stringify-ing it again into an escaped string) is what people expect
    // from respondJson(rows) - a plain Volt list/number/bool still gets encoded as usual.
    "function __respondJsonBody(v) { if (typeof v !== 'string') return JSON.stringify(v); const s = v.trim(); if (!s) return JSON.stringify(v); try { JSON.parse(s); return s; } catch (e) { return JSON.stringify(v); } }",
    "function __respondJson(v) { const c = __reqCtx(); if (!c.res || c.sent) return 0; c.sent = true; c.res.statusCode = c.status; c.res.setHeader('Content-Type', 'application/json'); c.res.end(__respondJsonBody(v)); return 1; }",
    "function __respondText(t) { const c = __reqCtx(); if (!c.res || c.sent) return 0; c.sent = true; c.res.statusCode = c.status; c.res.setHeader('Content-Type', 'text/plain'); c.res.end(String(t)); return 1; }",
    'function __respondStatus(n) { const c = __reqCtx(); if (c) c.status = Number(n) || 200; return 1; }',
  ],
  // JSON helpers: everything comes back as text, so jsonGet/jsonAt return plain text (or
  // the JSON text of a nested object/array) rather than inventing a Volt object type.
  jsonHelpers: [
    'function __jsonParseSafe(s) { try { return JSON.parse(String(s)); } catch (e) { return null; } }',
    "function __jsonGet(s, k) { const v = __jsonParseSafe(s); if (v == null || typeof v !== 'object') return ''; const x = v[String(k)]; return x == null ? '' : (typeof x === 'object' ? JSON.stringify(x) : String(x)); }",
    "function __jsonGetList(s, k) { const v = __jsonParseSafe(s); const x = v && typeof v === 'object' ? v[String(k)] : null; return Array.isArray(x) ? x.map((it) => (it == null ? '' : (typeof it === 'object' ? JSON.stringify(it) : String(it)))) : []; }",
    "function __jsonAt(s, i) { const v = __jsonParseSafe(s); const x = Array.isArray(v) ? v[Number(i)] : undefined; return x == null ? '' : (typeof x === 'object' ? JSON.stringify(x) : String(x)); }",
    'function __jsonLength(s) { const v = __jsonParseSafe(s); return Array.isArray(v) ? v.length : 0; }',
  ],
  // a database: dbOpen picks SQLite (a plain file, Node 22.5+'s built-in node:sqlite, no
  // install needed) or Postgres (a postgres:// string - needs "npm install pg") by looking
  // at what was passed in. SQLite is synchronous under the hood but still wrapped in an
  // async function, so dbRun/dbQuery always need 'await', whichever database is behind them.
  db: [
    'const __dbHandles = [];',
    'function __dbOpen(target) {',
    '  const t = String(target);',
    '  if (/^postgres(ql)?:\\/\\//.test(t)) {',
    "    const { Client } = require('pg');",
    '    const client = new Client({ connectionString: t });',
    '    const ready = client.connect();',
    "    __dbHandles.push({ kind: 'pg', client, ready });",
    '  } else {',
    '    let DatabaseSync;',
    "    try { ({ DatabaseSync } = require('node:sqlite')); }",
    "    catch (e) { throw new Error('dbOpen needs Node 22.5 or newer for its built-in SQLite support (node:sqlite) - upgrade Node, or use a postgres:// connection string instead.'); }",
    "    __dbHandles.push({ kind: 'sqlite', db: new DatabaseSync(t) });",
    '  }',
    '  return __dbHandles.length - 1;',
    '}',
    'async function __dbRun(h, sql, params) {',
    '  const d = __dbHandles[h]; if (!d) return false;',
    '  try {',
    "    if (d.kind === 'pg') { await d.ready; await d.client.query(String(sql), params || []); return true; }",
    '    d.db.prepare(String(sql)).run(...(params || [])); return true;',
    '  } catch (e) { console.error(e); return false; }',
    '}',
    'async function __dbQuery(h, sql, params) {',
    "  const d = __dbHandles[h]; if (!d) return '[]';",
    '  try {',
    "    if (d.kind === 'pg') { await d.ready; const r = await d.client.query(String(sql), params || []); return JSON.stringify(r.rows); }",
    '    return JSON.stringify(d.db.prepare(String(sql)).all(...(params || [])));',
    "  } catch (e) { console.error(e); return '[]'; }",
    '}',
  ],
};

// Website pieces (#html): pages, menu, fields, choices, popups, cards. Colours
// come from 'theme' (CSS variables) with fallbacks, so an unthemed page
// still looks tidy; your own ## CSS lines come after this and win.
const WEB_CSS = `  /* website pieces */
  #volt:has(.volt-pages) { max-width: 1040px; }
  body.volt-themed { background: var(--volt-main); color: var(--volt-ink); }
  body.volt-themed button { background: var(--volt-accent); color: var(--volt-on-accent); }
  .volt-menu { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 22px; }
  .volt-menu a { padding: 7px 15px; border-radius: 999px; text-decoration: none; color: inherit; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); font-weight: 600; }
  .volt-menu a:hover { border-color: color-mix(in srgb, currentColor 55%, transparent); }
  .volt-menu a.on { background: var(--volt-accent, #2b5fd9); color: var(--volt-on-accent, #fff); border-color: transparent; }
  .volt-page { animation: voltPageIn .22s ease-out; }
  .volt-page.volt-again { animation: none; }
  @keyframes voltPageIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .volt-page { animation: none; } }
  .volt-heading { font-size: 1.45em; margin: 26px 0 10px; }
  .volt-card > .volt-heading:first-child { margin-top: 0; }
  .volt-row { display: flex; flex-wrap: wrap; gap: 18px; align-items: flex-start; margin: 14px 0; }
  .volt-row > * { flex: 1 1 220px; }
  .volt-card { padding: 18px 20px; margin: 12px 0; border-radius: 14px; background: var(--volt-card, color-mix(in srgb, var(--volt-main, #ffffff) 82%, white)); border: 1px solid color-mix(in srgb, var(--volt-ink, #1d2130) 12%, transparent); box-shadow: 0 1px 0 color-mix(in srgb, var(--volt-ink, #1d2130) 6%, transparent); }
  .volt-row > .volt-card { margin: 0; }
  .volt-row > button { flex: 0 0 auto; margin: 0; }   /* buttons in a row keep their own size */
  .volt-row.volt-cols { display: grid; grid-template-columns: repeat(var(--volt-cols), minmax(0, 1fr)); align-items: stretch; }
  @media (max-width: 760px) { .volt-row.volt-cols { grid-template-columns: repeat(var(--volt-cols-sm), minmax(0, 1fr)); } }
  @media (max-width: 480px) { .volt-row.volt-cols { grid-template-columns: minmax(0, 1fr); } }
  .volt-picture { display: block; max-width: 100%; height: auto; border-radius: 10px; margin: 8px 0; }
  .volt-field, .volt-choose, .volt-slider { display: flex; flex-direction: column; gap: 6px; margin: 12px 0; }
  .volt-field-label { font-weight: 600; font-size: .92em; }
  .volt-field input, .volt-field textarea { font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--volt-ink, #1d2130) 28%, transparent); background: var(--volt-input, color-mix(in srgb, var(--volt-main, #ffffff) 70%, white)); color: inherit; max-width: 420px; }
  .volt-choose select { font: inherit; padding: 9px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--volt-ink, #1d2130) 28%, transparent); background: var(--volt-input, color-mix(in srgb, var(--volt-main, #ffffff) 70%, white)); color: inherit; max-width: 420px; }
  .volt-choose select:focus-visible { outline: 3px solid color-mix(in srgb, var(--volt-accent, #2b5fd9) 55%, transparent); outline-offset: 2px; }
  .volt-field textarea { min-height: 90px; resize: vertical; }
  .volt-field input:focus-visible, .volt-field textarea:focus-visible, .volt-options button:focus-visible, .volt-check input:focus-visible { outline: 3px solid color-mix(in srgb, var(--volt-accent, #2b5fd9) 55%, transparent); outline-offset: 2px; }
  .volt-options { display: flex; flex-wrap: wrap; gap: 8px; }
  .volt-options button { margin: 0; background: transparent !important; color: inherit !important; border: 1.5px solid color-mix(in srgb, var(--volt-ink, #1d2130) 30%, transparent); font-weight: 600; }
  .volt-options button.on { background: var(--volt-ink, #1d2130) !important; color: var(--volt-main, #ffffff) !important; border-color: transparent; }
  .volt-check { display: flex; align-items: flex-start; gap: 8px; margin: 10px 0; font-weight: 600; cursor: pointer; }
  .volt-check input { flex: none; width: 18px; height: 18px; margin: 3px 0 0; accent-color: var(--volt-accent, #2b5fd9); }
  .volt-slider .volt-slider-row { display: flex; align-items: center; gap: 12px; max-width: 420px; }
  .volt-slider input { flex: 1; accent-color: var(--volt-accent, #2b5fd9); }
  .volt-slider output { min-width: 3ch; font-weight: 700; text-align: right; }
  .volt-modal { position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center; background: rgba(15, 12, 10, .45); padding: 16px; animation: voltPageIn .15s ease-out; }
  .volt-modal-box { width: min(380px, 100%); padding: 22px 22px 16px; border-radius: 16px; background: var(--volt-main, #ffffff); color: var(--volt-ink, #1d2130); box-shadow: 0 18px 50px rgba(0, 0, 0, .35); }
  .volt-modal-box p { margin: 0 0 16px; font-size: 1.1em; font-weight: 600; }
  .volt-modal-box .volt-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .volt-modal-box .volt-no { background: transparent !important; color: inherit !important; border: 1.5px solid color-mix(in srgb, currentColor 30%, transparent); }`;

// Website pieces (#html): page / go / menu, field / choose / checkbox /
// slider, confirm, picture, row / card, theme. Added only when used.
const WEB_RUNTIME = [
  "// ---- Volt website runtime ----",
  "let __target = null;   // where new things go: the shown page, or a row/card being built",
  "const __slug = (n) => String(n).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page';",
  "const __pages = []; let __pageHost = null, __curPage = null, __siteTitle = '';",
  "function __page(name, fn) {",
  "  __pages.push({ name: String(name), slug: __slug(name), fn });",
  "  // pages appear where the first 'page' was written: things printed before it",
  "  // (a title, a menu) stay above, things printed after it (a footer) below",
  "  if (!__pageHost) { __pageHost = document.createElement('div'); __pageHost.className = 'volt-pages'; (__target || __out).appendChild(__pageHost); }",
  "}",
  "function __go(name) {",
  "  const s = __slug(name);",
  "  if (!__pages.some((p) => p.slug === s)) throw new Error('There is no page called \"' + name + '\" - pages: ' + __pages.map((p) => p.name).join(', '));",
  "  if (location.hash.slice(1) === s) __route(); else location.hash = s;",
  "}",
  "async function __route() {",
  "  if (!__pages.length || __stopped) return;",
  "  const s = decodeURIComponent(location.hash.slice(1));",
  "  const pg = __pages.find((p) => p.slug === s) || __pages[0];",
  "  // going to the page you're already on redraws it: keep the scroll position",
  "  // and the box being typed in, so a search box can filter as you type",
  "  const again = __curPage === pg && __pageHost.firstChild;",
  "  let focus = null;",
  "  if (again) { const all = [...__pageHost.querySelectorAll('input, textarea, button, select')]; const a = document.activeElement; const i = all.indexOf(a); if (i >= 0) focus = { i, s: a.selectionStart, e: a.selectionEnd }; }",
  "  const view = document.createElement('section'); view.className = 'volt-page' + (again ? ' volt-again' : ''); view.dataset.page = pg.slug;",
  "  __pageHost.replaceChildren(view); __curPage = pg; __target = view; __showEl = null;",
  "  __menus.forEach(__markMenu);",
  "  document.title = __siteTitle ? (pg === __pages[0] ? __siteTitle : pg.name + ' · ' + __siteTitle) : pg.name;",
  "  const y = scrollY; if (!again) window.scrollTo(0, 0);",
  "  try { await pg.fn(); } catch (e) { __error(e); }",
  "  if (again) {",
  "    if (scrollY !== y) window.scrollTo(0, y);",
  "    const el = focus && view.querySelectorAll('input, textarea, button, select')[focus.i];",
  "    if (el) { el.focus({ preventScroll: true }); try { if (focus.s != null) el.setSelectionRange(focus.s, focus.e); } catch (e) { /* not a text box */ } }",
  "  }",
  "}",
  "addEventListener('hashchange', () => { __route(); });",
  "const __menus = [];",
  "function __menu(items) {",
  "  const n = document.createElement('nav'); n.className = 'volt-menu'; n.setAttribute('aria-label', 'Pages');",
  "  for (const it of items) { const a = document.createElement('a'); a.textContent = String(it); a.href = '#' + __slug(it); n.appendChild(a); }",
  "  __menus.push(n); __add(n); __markMenu(n);",
  "}",
  "function __markMenu(n) { const s = __curPage ? __curPage.slug : ''; n.querySelectorAll('a').forEach((a) => { const on = a.getAttribute('href') === '#' + s; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }); }",
  "async function __wbox(kind, fn, cols) {",
  "  const d = document.createElement('div'); d.className = 'volt-' + kind; __add(d);",
  "  if (cols) { d.classList.add('volt-cols'); d.style.setProperty('--volt-cols', cols); d.style.setProperty('--volt-cols-sm', Math.min(2, cols)); }",
  "  const prev = __target; __target = d;",
  "  try { await fn(); } finally { if (__target === d) __target = prev; }",
  "}",
  "function __heading(v) { const h = document.createElement('h2'); h.className = 'volt-heading'; h.textContent = String(v); __add(h); }",
  "function __picture(src, alt) { const im = document.createElement('img'); im.className = 'volt-picture'; im.src = src; im.alt = String(alt == null ? '' : alt); im.loading = 'lazy'; __add(im); }",
  "function __label(text) { const t = document.createElement('span'); t.className = 'volt-field-label'; t.textContent = String(text); return t; }",
  "function __changed(fn) { if (fn && !__stopped) fn().catch(__error); }",
  "function __field(label, get, set, kind, onChange) {",
  "  const w = document.createElement('label'); w.className = 'volt-field'; w.appendChild(__label(label));",
  "  const i = document.createElement(kind === 'long' ? 'textarea' : 'input');",
  "  if (kind !== 'long') i.type = { number: 'number', secret: 'password', phone: 'tel', email: 'email' }[kind] || 'text';",
  "  if (kind === 'phone') i.autocomplete = 'tel'; if (kind === 'email') i.autocomplete = 'email'; if (kind === 'secret') i.autocomplete = 'off';",
  "  i.value = get();",
  "  i.addEventListener('input', () => { set(kind === 'number' ? (Number(i.value) || 0) : i.value); __changed(onChange); });",
  "  w.appendChild(i); __add(w);",
  "}",
  "function __checkbox(label, get, set, onChange) {",
  "  const w = document.createElement('label'); w.className = 'volt-check';",
  "  const i = document.createElement('input'); i.type = 'checkbox'; i.checked = !!get();",
  "  i.addEventListener('change', () => { set(i.checked); __changed(onChange); });",
  "  w.append(i, document.createTextNode(String(label))); __add(w);",
  "}",
  "function __choose(label, options, get, set, onChange) {",
  "  const w = document.createElement('div'); w.className = 'volt-choose';",
  "  const t = __label(label); t.id = 'volt-c' + Math.random().toString(36).slice(2); w.appendChild(t);",
  "  const list = Array.isArray(options) ? options : [options];",
  "  if (list.length > 8) {   // lots of choices: a drop-down list instead of a wall of buttons",
  "    const sel = document.createElement('select'); sel.setAttribute('aria-labelledby', t.id);",
  "    for (const o of list) { const op = document.createElement('option'); op.value = String(o); op.textContent = String(o); sel.appendChild(op); }",
  "    sel.value = String(get());",
  "    sel.addEventListener('change', () => { set(sel.value); __changed(onChange); });",
  "    w.appendChild(sel); __add(w); return;",
  "  }",
  "  const row = document.createElement('div'); row.className = 'volt-options'; row.setAttribute('role', 'radiogroup'); row.setAttribute('aria-labelledby', t.id);",
  "  const mark = () => row.querySelectorAll('button').forEach((b) => { const on = b.dataset.v === String(get()); b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false'); });",
  "  for (const o of list) {",
  "    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.textContent = String(o); b.dataset.v = String(o);",
  "    b.addEventListener('click', () => { set(String(o)); mark(); __changed(onChange); });",
  "    row.appendChild(b);",
  "  }",
  "  w.appendChild(row); mark(); __add(w);",
  "}",
  "function __slider(label, lo, hi, get, set, onChange) {",
  "  const w = document.createElement('label'); w.className = 'volt-slider'; w.appendChild(__label(label));",
  "  const r = document.createElement('div'); r.className = 'volt-slider-row';",
  "  const i = document.createElement('input'); i.type = 'range'; i.min = lo; i.max = hi; i.value = get();",
  "  const o = document.createElement('output'); o.textContent = i.value;",
  "  i.addEventListener('input', () => { o.textContent = i.value; set(Number(i.value)); __changed(onChange); });",
  "  r.append(i, o); w.appendChild(r); __add(w);",
  "}",
  "// confirm \"...\" -> a Yes/No popup; Enter means Yes, Escape (or leaving the page) means No",
  "function __confirm(q, okOnly) {   // okOnly: the 'tell' popup, one OK button",
  "  return new Promise((resolve) => {",
  "    const bg = document.createElement('div'); bg.className = 'volt-modal';",
  "    const box = document.createElement('div'); box.className = 'volt-modal-box'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');",
  "    const p = document.createElement('p'); p.textContent = String(q); p.id = 'volt-q' + Math.random().toString(36).slice(2); box.setAttribute('aria-labelledby', p.id);",
  "    const acts = document.createElement('div'); acts.className = 'volt-modal-actions';",
  "    const no = document.createElement('button'); no.type = 'button'; no.className = 'volt-no'; no.textContent = 'No';",
  "    const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'volt-yes'; yes.textContent = okOnly ? 'OK' : 'Yes';",
  "    const before = document.activeElement;",
  "    const done = (v) => { bg.remove(); removeEventListener('hashchange', cancel); document.removeEventListener('keydown', keys, true); if (before && before.focus) before.focus(); resolve(v); };",
  "    const cancel = () => done(false);",
  "    const keys = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(false); } else if (e.key === 'Tab') { e.preventDefault(); if (!okOnly) (document.activeElement === yes ? no : yes).focus(); } };",
  "    yes.onclick = () => done(true); no.onclick = () => done(false);",
  "    bg.addEventListener('mousedown', (e) => { if (e.target === bg) done(false); });",
  "    if (okOnly) acts.append(yes); else acts.append(no, yes); box.append(p, acts); bg.appendChild(box); document.body.appendChild(bg);",
  "    addEventListener('hashchange', cancel); document.addEventListener('keydown', keys, true);",
  "    setTimeout(() => yes.focus(), 0);",
  "  });",
  "}",
  "// theme main, ink, accent - the three brand colours",
  "function __theme(main, ink, accent) {",
  "  const lum = (c) => { const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c).trim()); if (!m) return 0.5; let h = m[1]; if (h.length === 3) h = h.replace(/./g, '$&$&'); const v = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4))); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };",
  "  const r = document.documentElement.style;",
  "  r.setProperty('--volt-main', String(main)); r.setProperty('--volt-ink', String(ink)); r.setProperty('--volt-accent', String(accent));",
  "  // text on accent buttons: whichever of ink/white reads better",
  "  r.setProperty('--volt-on-accent', lum(accent) > 0.4 ? String(ink) : '#ffffff');",
  "  const light = lum(main) > 0.4; r.colorScheme = light ? 'light' : 'dark';",
  "  // cards and boxes sit a little lighter than a light page, or a little lighter than a dark one",
  "  r.setProperty('--volt-card', light ? 'color-mix(in srgb, ' + main + ' 80%, white)' : 'color-mix(in srgb, ' + main + ' 92%, ' + ink + ')');",
  "  r.setProperty('--volt-input', light ? 'color-mix(in srgb, ' + main + ' 65%, white)' : 'color-mix(in srgb, ' + main + ' 82%, black)');",
  "  document.body.classList.add('volt-themed');",
  "}",
];

// The look of #html pages before any of your own CSS
const HTML_CSS = `  :root { color-scheme: light dark; }
  body { margin: 0; font: 17px/1.55 system-ui, "Segoe UI", sans-serif; background: #f6f7fb; color: #1d2130; }
  #volt { max-width: 760px; margin: 0 auto; padding: 32px 22px 60px; }
  h1 { font-size: 2em; margin: 0 0 16px; }
  .volt-line { margin: 4px 0; white-space: pre-wrap; }
  .volt-error { margin: 12px 0; padding: 10px 14px; border-radius: 8px; background: #ffe3e3; color: #a1121a; font-family: monospace; }
  button { font: inherit; margin: 6px 8px 6px 0; padding: 9px 18px; border: 0; border-radius: 9px; background: #ffd23f; color: #1b1600; font-weight: 600; cursor: pointer; }
  button:hover { filter: brightness(1.06); }
  button:active { transform: translateY(1px); }
  .volt-ask { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0; }
  .volt-ask input { font: inherit; padding: 8px 12px; border-radius: 9px; border: 1px solid #b9bfcc; min-width: 220px; background: transparent; color: inherit; }
  .volt-answer { opacity: 0.75; }
  .volt-show { font-size: 1.6em; font-weight: 700; margin: 10px 0; }
  @media (prefers-color-scheme: dark) {
    body { background: #14161c; color: #e2e5ee; }
    .volt-error { background: #3a1518; color: #ffb3b3; }
  }`;

// 3D games bundle Three.js (lib/three.min.js, MIT) and our small 3D runtime into the page
const THREE_SRC = () => fs.readFileSync(path.join(__dirname, '..', 'lib', 'three.min.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
const VOLT3D_SRC = () => fs.readFileSync(path.join(__dirname, '..', 'lib', 'volt3d.js'), 'utf8');
// The anime layer wraps functions from volt3d.js, so it must be concatenated after it.
const VOLT3D_ANIME_SRC = () => fs.readFileSync(path.join(__dirname, '..', 'lib', 'volt3d-anime.js'), 'utf8');

// Helpers for #html games, added to the page only when it uses canvas
// save / saved: values kept in this browser (localStorage). Part of the game
// runtime, and also added on its own to ordinary pages that use them.
const STORE_RUNTIME = [
  "function __saveKey(k) { return 'volt:' + (window.__voltSaveId || location.pathname) + ':' + String(k); }",
  "function __save(k, v) { try { localStorage.setItem(__saveKey(k), JSON.stringify(v)); } catch (e) { /* storage blocked: skip */ } }",
  "function __saved(k, d) {",
  "  try {",
  "    let s = localStorage.getItem(__saveKey(k));",
  "    if (s == null && window.__voltSaveId) {   // first run of a new upload: adopt the saves an older upload left behind",
  "      if (window.__voltOld === undefined) {",
  "        window.__voltOld = null;",
  "        const tail = ':' + window.__voltSaveId;",
  "        for (let n = 0; n < localStorage.length && !window.__voltOld; n++) {",
  "          const key = localStorage.key(n);",
  "          if (key.indexOf('volt:') === 0 && key.slice(-tail.length) === tail && key !== __saveKey(window.__voltSaveId)) window.__voltOld = key.slice(0, key.length - window.__voltSaveId.length);",
  "        }",
  "      }",
  "      if (window.__voltOld) { s = localStorage.getItem(window.__voltOld + String(k)); if (s != null) localStorage.setItem(__saveKey(k), s); }",
  "    }",
  "    return s == null ? d : JSON.parse(s);",
  "  } catch (e) { return d; }",
  "}",
];

const GAME_RUNTIME = [
  "// ---- Volt game runtime: canvas, images, sprites, text, keys, sound ----",
  "let __cv = null, __cx = null, __W = 0, __H = 0, __camX = 0, __camY = 0;",
  "function __fit() {",
  "  if (!__cv) return;",
  "  let s = Math.min(window.innerWidth / __W, window.innerHeight / __H);",
  "  if (s >= 2) s = Math.floor(s);",
  "  __cv.style.width = Math.floor(__W * s) + 'px';",
  "  __cv.style.height = Math.floor(__H * s) + 'px';",
  "}",
  "function __canvas(w, h) {",
  "  __W = Math.max(1, w | 0); __H = Math.max(1, h | 0);",
  "  if (!__cv) {",
  "    __cv = document.createElement('canvas'); __cv.className = 'volt-canvas'; __cv.tabIndex = 0;",
  "    document.body.classList.add('volt-game'); __add(__cv);",
  "    window.addEventListener('resize', __fit);",
  "  }",
  "  __cv.width = __W; __cv.height = __H;",
  "  __cx = __cv.getContext('2d'); __cx.imageSmoothingEnabled = false;",
  "  __fit(); __cv.focus();",
  "}",
  "let __UI = 1, __fnt = null;",
  "function __crisp(n) {",
  "  __UI = Math.max(1, n | 0); __need();",
  "  __cv.width = __W * __UI; __cv.height = __H * __UI;",
  "  __cx = __cv.getContext('2d'); __cx.imageSmoothingEnabled = false; __cx.setTransform(__UI, 0, 0, __UI, 0, 0);",
  "  return 0;",
  "}",
  "function __need() { if (!__cx) throw new Error('Make a screen first, like: canvas 320, 180'); }",
  "function __paint(c) { __need(); __cx.fillStyle = String(c); __cx.fillRect(0, 0, __W, __H); }",
  "function __camera(x, y) { __camX = Math.round(x); __camY = Math.round(y); }",
  "function __box(x, y, w, h, c, round, edge, ec) {",
  "  __need();",
  "  const px = Math.round(x) - __camX, py = Math.round(y) - __camY;",
  "  const pw = Math.round(w), ph = Math.round(h);",
  "  const rad = Math.max(0, Math.min(round | 0, Math.floor(Math.min(pw, ph) / 2)));",
  "  if (!rad && !edge) {",
  "    __cx.fillStyle = c == null ? '#fff' : String(c);",
  "    __cx.fillRect(px, py, pw, ph);",
  "    return;",
  "  }",
  "  __cx.beginPath();",
  "  if (rad && __cx.roundRect) __cx.roundRect(px, py, pw, ph, rad);",
  "  else if (rad) __roundPath(px, py, pw, ph, rad);",
  "  else __cx.rect(px, py, pw, ph);",
  "  if (c != null) { __cx.fillStyle = String(c); __cx.fill(); }",
  "  __edge(edge, ec);",
  "}",
  "// a rounded rectangle by hand, for anything without roundRect",
  "function __roundPath(x, y, w, h, r) {",
  "  __cx.moveTo(x + r, y);",
  "  __cx.arcTo(x + w, y, x + w, y + h, r);",
  "  __cx.arcTo(x + w, y + h, x, y + h, r);",
  "  __cx.arcTo(x, y + h, x, y, r);",
  "  __cx.arcTo(x, y, x + w, y, r);",
  "  __cx.closePath();",
  "}",
  "function __edge(edge, ec) {",
  "  if (!edge) return;",
  "  __cx.lineWidth = Math.max(1, edge | 0);",
  "  __cx.strokeStyle = ec == null ? '#000' : String(ec);",
  "  __cx.stroke();",
  "}",
  "// circle x, y, r      - x and y are the middle",
  "function __circle(x, y, r, c, edge, ec) {",
  "  __need();",
  "  __cx.beginPath();",
  "  __cx.arc(Math.round(x) - __camX, Math.round(y) - __camY, Math.max(0, Math.round(r)), 0, Math.PI * 2);",
  "  if (c != null) { __cx.fillStyle = String(c); __cx.fill(); }",
  "  __edge(edge, ec);",
  "}",
  "// poly x, y, r, sides - a regular shape: 3 a triangle, 6 a hexagon.",
  "// angle is in degrees, and 0 puts a point straight up.",
  "function __poly(x, y, r, sides, c, angle, edge, ec) {",
  "  __need();",
  "  const n = Math.max(3, sides | 0), rad = Math.max(0, Math.round(r));",
  "  const cx = Math.round(x) - __camX, cy = Math.round(y) - __camY;",
  "  const turn = ((angle || 0) * Math.PI) / 180 - Math.PI / 2;",
  "  __cx.beginPath();",
  "  for (let i = 0; i < n; i++) {",
  "    const a = turn + (i * Math.PI * 2) / n;",
  "    const px = cx + Math.cos(a) * rad, py = cy + Math.sin(a) * rad;",
  "    if (i) __cx.lineTo(px, py); else __cx.moveTo(px, py);",
  "  }",
  "  __cx.closePath();",
  "  if (c != null) { __cx.fillStyle = String(c); __cx.fill(); }",
  "  __edge(edge, ec);",
  "}",
  "// 5x7 pixel font (Adafruit-GFX classic font, BSD licence): 5 columns per letter, ASCII 32-126",
  "const __FONT = '000000000000005f00000007000700147f147f14242a7f2a12231308646236495620500008070300001c2241000041221c002a1c7f1c2a08083e080800807030000808080808000060600020100804023e5149453e00427f400072494949462141494d331814127f1027454545393c4a49493141211109073649494936464949291e0000140000004034000000081422411414141414004122140802015909063e415d594e7c1211127c7f494949363e414141227f4141413e7f494949417f090909013e414151737f0808087f00417f41002040413f017f081422417f404040407f021c027f7f0408107f3e4141413e7f090909063e4151215e7f09192946264949493203017f01033f4040403f1f2040201f3f4038403f631408146303047804036159494d43007f4141410204081020004141417f04020102044040404040000307080020545478407f284444383844444428384444287f385454541800087e090218a4a49c787f0804047800447d40002040403d007f1028440000417f40007c047804787c080404783844444438fc1824241818242418fc7c08040408485454542404043f44243c4040207c1c2040201c3c4030403c44281028444c9090907c4464544c440008364100000077000000413608000201020402';",
  "const __glyphs = {};",
  "function __fontFor(c) {",
  "  if (__glyphs[c]) return __glyphs[c];",
  "  const g = document.createElement('canvas'); g.width = 95 * 6; g.height = 8;",
  "  const x = g.getContext('2d'); x.fillStyle = c;",
  "  for (let ch = 0; ch < 95; ch++) for (let col = 0; col < 5; col++) {",
  "    const b = parseInt(__FONT.substr((ch * 5 + col) * 2, 2), 16);",
  "    for (let row = 0; row < 8; row++) if ((b >> row) & 1) x.fillRect(ch * 6 + col, row, 1, 1);",
  "  }",
  "  return (__glyphs[c] = g);",
  "}",
  "function __text(t, x, y, c, s, center) {",
  "  if (__UI > 1) return __vtext(t, x, y, c, s, center);",
  "  const g = __fontFor(c);",
  "  String(t).split('\\n').forEach((ln, row) => {",
  "    let px = Math.round(x) - __camX;",
  "    if (center) px -= Math.floor((ln.length * 6 - 1) * s / 2);",
  "    const py = Math.round(y) - __camY + row * 9 * s;",
  "    for (let i = 0; i < ln.length; i++) {",
  "      let k = ln.charCodeAt(i) - 32;",
  "      if (k < 0 || k > 94) k = 31;",
  "      if (k) __cx.drawImage(g, k * 6, 0, 6, 8, px + i * 6 * s, py, 6 * s, 8 * s);",
  "    }",
  "  });",
  "}",
  "function __vtext(t, x, y, c, s, center) {",
  "  if (!__fnt) {",
  "    const fam = 'Consolas, \"Lucida Console\", \"DejaVu Sans Mono\", \"Courier New\", monospace';",
  "    __cx.save(); __cx.setTransform(1, 0, 0, 1, 0, 0); __cx.font = '700 100px ' + fam;",
  "    const adv = __cx.measureText('M').width / 100; __cx.restore();",
  "    __fnt = { fam, size: 5.4 / adv };",
  "  }",
  "  __cx.font = '700 ' + (__fnt.size * s) + 'px ' + __fnt.fam; __cx.fillStyle = c; __cx.textBaseline = 'alphabetic'; __cx.textAlign = 'center';",
  "  String(t).split('\\n').forEach((ln, row) => {",
  "    let px = Math.round(x) - __camX;",
  "    if (center) px -= Math.floor((ln.length * 6 - 1) * s / 2);",
  "    const py = Math.round(y) - __camY + row * 9 * s + 6.6 * s;",
  "    for (let i = 0; i < ln.length; i++) { const ch = ln[i]; if (ch !== ' ') __cx.fillText(ch, px + i * 6 * s + 3 * s, py); }",
  "  });",
  "}",
  "function __write(t, x, y, c, size, center, shadow, font, bold, right) {",
  "  __need();",
  "  const s = Math.max(1, size | 0);",
  "  if (font) {",
  "    if (shadow) __ftext(t, x + s, y + s, '#000', s, center, font, bold, right);",
  "    __ftext(t, x, y, c == null ? '#fff' : String(c), s, center, font, bold, right);",
  "    return;",
  "  }",
  "  // the pixel font is 6 wide a character, so ending at x is just a shift",
  "  if (right) {",
  "    const wide = Math.max(...String(t).split('\\n').map((l) => l.length)) * 6 * s;",
  "    x = x - wide;",
  "  }",
  "  if (shadow) __text(t, x + s, y + s, '#000', s, center);",
  "  __text(t, x, y, c == null ? '#fff' : String(c), s, center);",
  "}",
  "// write ... font \"Georgia\"   - a real font instead of the pixel one.",
  "// Size is in the same steps as the pixel font (1 is 8 tall) so swapping",
  "// a font in does not move everything else around.",
  "const __FONTS = {",
  "  serif: 'Georgia, \"Times New Roman\", serif',",
  "  sans: 'system-ui, \"Segoe UI\", Helvetica, Arial, sans-serif',",
  "  mono: 'Consolas, \"DejaVu Sans Mono\", \"Courier New\", monospace',",
  "  round: '\"Trebuchet MS\", \"Segoe UI\", Verdana, sans-serif',",
  "  slab: '\"Rockwell\", \"Courier New\", Georgia, serif',",
  "  fancy: '\"Palatino Linotype\", \"Book Antiqua\", Palatino, Georgia, serif',",
  "};",
  "function __ftext(t, x, y, c, s, center, font, bold, right) {",
  "  const fam = __FONTS[String(font).toLowerCase()] || String(font);",
  "  __cx.save();",
  "  __cx.font = (bold ? '700 ' : '400 ') + (8 * s) + 'px ' + fam;",
  "  __cx.fillStyle = c;",
  "  __cx.textAlign = center ? 'center' : right ? 'right' : 'left';",
  "  __cx.textBaseline = 'top';",
  "  String(t).split('\\n').forEach((ln, row) => {",
  "    __cx.fillText(ln, Math.round(x) - __camX, Math.round(y) - __camY + row * 10 * s);",
  "  });",
  "  __cx.restore();",
  "}",
  "// Images load before the program starts; sprites are rectangles cut out of them",
  "const __imgs = [];",
  "function __image(src, name) {",
  "  const im = new Image(); if (/hq/.test(String(name))) im.__hq = true;",
  "  __imgs.push(new Promise((ok, fail) => {",
  "    im.onload = ok;",
  "    im.onerror = () => fail(new Error(\"Couldn't load the image '\" + name + \"'. Keep the picture next to your .volt file\"));",
  "  }));",
  "  im.src = src;",
  "  return im;",
  "}",
  "// A looping, muted, autoplaying background video element - the usual shape for a hero",
  "// clip or promo loop. It isn't added to the page preload queue (unlike images): a",
  "// packed video can be sizeable, and waiting for it to fully decode shouldn't delay the",
  "// rest of the program starting.",
  "function __video(src, name) {",
  "  const v = document.createElement('video');",
  "  v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true; v.setAttribute('playsinline', '');",
  "  v.src = src; v.load();",
  "  return v;",
  "}",
  "function __sprite(img, x, y, w, h, n) { return { img, x, y, w, h, n: Math.max(1, n | 0) }; }",
  "// draw options: frame, flip, angle, size (whole times), scale (percent, around the centre),",
  "// alpha, flash (pure white), tint (a colour, for white sprites like glows and smoke), glow (adds light)",
  "function __tinted(s, sx, sy, color) {",
  "  const cache = s.img.__tints || (s.img.__tints = new Map());",
  "  const key = sx + ',' + sy + ',' + s.w + ',' + s.h + ',' + color;",
  "  let t = cache.get(key);",
  "  if (!t) {",
  "    t = document.createElement('canvas'); t.width = s.w; t.height = s.h;",
  "    const g = t.getContext('2d');",
  "    g.drawImage(s.img, sx, sy, s.w, s.h, 0, 0, s.w, s.h);",
  "    g.globalCompositeOperation = 'source-atop'; g.fillStyle = color; g.fillRect(0, 0, s.w, s.h);",
  "    if (cache.size > 400) cache.clear();",
  "    cache.set(key, t);",
  "  }",
  "  return t;",
  "}",
  "function __draw(s, x, y, f, flip, ang, size, alpha, flash, tint, glow, scale) {",
  "  __need();",
  "  const sz = size == null ? 1 : Math.max(0, size);",
  "  const w0 = s.w * sz, h0 = s.h * sz, sc = scale == null ? 1 : Math.max(0, scale / 100);",
  "  const w = w0 * sc, h = h0 * sc;",
  "  const cx = Math.round(x) - __camX + w0 / 2, cy = Math.round(y) - __camY + h0 / 2, m = Math.max(w, h);",
  "  if (cx - m > __W || cy - m > __H || cx + m < 0 || cy + m < 0) return;",
  "  const k = (((f | 0) % s.n) + s.n) % s.n;",
  "  let src = s.img, sx = s.x + k * s.w, sy = s.y;",
  "  const color = flash ? '#fff' : tint;",
  "  if (color != null) { src = __tinted(s, sx, sy, String(color)); sx = 0; sy = 0; }",
  "  const c = __cx;",
  "  c.save();",
  "  if (alpha != null) c.globalAlpha = Math.max(0, Math.min(1, alpha / 100));",
  "  if (glow) c.globalCompositeOperation = 'lighter';",
  "  c.translate(cx, cy);",
  "  if (ang) c.rotate(ang * Math.PI / 180);",
  "  if (flip) c.scale(-1, 1);",
  "  c.imageSmoothingEnabled = !!s.img.__hq;",
  "  c.drawImage(src, sx, sy, s.w, s.h, -w / 2, -h / 2, w, h);",
  "  c.restore();",
  "}",
  "// Keys that are held down right now: held(\"left\"), held(\"x\") ...",
  "const __down = new Set();",
  "function __keyOf(name) { const k = String(name).toLowerCase(); return __keyNames[k] || k; }",
  "function __held(name) { return __down.has(__keyOf(name)); }",
  "function __touchscreen() { return window.matchMedia('(pointer: coarse)').matches; }",
  "document.addEventListener('keydown', (e) => {",
  "  const k = e.key.toLowerCase();",
  "  __down.add(k);",
  "  if (__cv && (k === ' ' || k.startsWith('arrow'))) e.preventDefault();",
  "});",
  "document.addEventListener('keyup', (e) => { __down.delete(e.key.toLowerCase()); });",
  "window.addEventListener('blur', () => __down.clear());",
  "// every frame { }: runs 60 times a second, whatever the screen's refresh rate",
  "function __onFrame(fn) {",
  "  let last = performance.now(), acc = 0, busy = false;",
  "  const step = 1000 / 60;",
  "  const tick = async (now) => {",
  "    if (__stopped) return;",
  "    acc = Math.min(acc + (now - last), step * 4); last = now;",
  "    if (!busy && acc >= step) {",
  "      busy = true;",
  "      try { while (acc >= step) { acc -= step; await fn(); } } catch (e) { __error(e); return; } finally { busy = false; }",
  "    }",
  "    requestAnimationFrame(tick);",
  "  };",
  "  requestAnimationFrame(tick);",
  "}",
  "// tone 440 for 100ms (and tone 880 to 220 for 150ms): a little square-wave beep",
  "let __ac = null;",
  "function __beep(f1, f2, ms) {",
  "  if (!__gesture) return;",
  "  try {",
  "    __ac = __ac || new (window.AudioContext || window.webkitAudioContext)();",
  "    if (__ac.state === 'suspended') __ac.resume();",
  "    const o = __ac.createOscillator(), g = __ac.createGain(), t = __ac.currentTime, d = Math.max(10, ms) / 1000;",
  "    o.type = 'square';",
  "    o.frequency.setValueAtTime(Math.max(20, f1), t);",
  "    if (f2 != null) o.frequency.exponentialRampToValueAtTime(Math.max(20, f2), t + d);",
  "    g.gain.setValueAtTime(0.05, t);",
  "    g.gain.exponentialRampToValueAtTime(0.0001, t + d);",
  "    o.connect(g); g.connect(__sfxBus());",
  "    o.start(t); o.stop(t + d + 0.02);",
  "  } catch (e) { /* no sound card: stay quiet */ }",
  "}",
  "// touchpad \"x\", \"z\": on touch screens, an arrow pad (or a joystick) plus a button for each key",
  "// art (optional): { pad, nub } for a joystick, button for the button background, icons for each key",
  "function __touchpad(keys, art) {",
  "  if (!window.matchMedia('(pointer: coarse)').matches) return;",
  "  art = art || {};",
  "  const pad = document.createElement('div'); pad.className = 'volt-touch';",
  "  const press = (k) => {",
  "    if (__down.has(k)) return;",
  "    __down.add(k);",
  "    if (!__stopped) __keys.filter((h) => h.key === k || h.key === 'any').forEach((h) => h.fn().catch(__error));",
  "  };",
  "  const btn = (label, key, cls, icon) => {",
  "    const b = document.createElement('button'); b.className = cls;",
  "    if (art.button) { b.classList.add('volt-art'); b.style.backgroundImage = 'url(\"' + art.button + '\")'; }",
  "    if (icon) { const i = document.createElement('img'); i.src = icon; i.alt = label; b.append(i); } else b.textContent = label;",
  "    const k = __keyOf(key);",
  "    const down = (e) => { e.preventDefault(); b.classList.add('volt-down'); press(k); };",
  "    const up = (e) => { e.preventDefault(); b.classList.remove('volt-down'); __down.delete(k); };",
  "    b.addEventListener('pointerdown', down); b.addEventListener('pointerup', up);",
  "    b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);",
  "    return b;",
  "  };",
  "  let left;",
  "  if (art.pad) {",
  "    // a joystick: drag the nub; it holds the arrow keys for that direction (8 ways)",
  "    left = document.createElement('div'); left.className = 'volt-stick';",
  "    left.style.backgroundImage = 'url(\"' + art.pad + '\")';",
  "    const nub = document.createElement('img'); nub.className = 'volt-nub'; nub.src = art.nub || art.pad; nub.alt = '';",
  "    left.append(nub);",
  "    const dirs = ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'];",
  "    let id = null;",
  "    const move = (e) => {",
  "      const r = left.getBoundingClientRect(), rad = r.width / 2;",
  "      let dx = e.clientX - (r.left + rad), dy = e.clientY - (r.top + rad);",
  "      const len = Math.hypot(dx, dy), max = rad * 0.55;",
  "      if (len > max) { dx = dx * max / len; dy = dy * max / len; }",
  "      nub.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)';",
  "      const t = max * 0.4, want = new Set();",
  "      if (dx < -t) want.add('arrowleft'); if (dx > t) want.add('arrowright');",
  "      if (dy < -t) want.add('arrowup'); if (dy > t) want.add('arrowdown');",
  "      dirs.forEach((d) => { if (want.has(d)) press(d); else __down.delete(d); });",
  "    };",
  "    const end = (e) => {",
  "      if (e.pointerId !== id) return;",
  "      id = null; nub.style.transform = ''; dirs.forEach((d) => __down.delete(d));",
  "    };",
  "    left.addEventListener('pointerdown', (e) => { e.preventDefault(); id = e.pointerId; left.setPointerCapture(id); move(e); });",
  "    left.addEventListener('pointermove', (e) => { if (e.pointerId === id) move(e); });",
  "    left.addEventListener('pointerup', end); left.addEventListener('pointercancel', end);",
  "  } else {",
  "    left = document.createElement('div'); left.className = 'volt-dpad';",
  "    left.append(btn('\u25b2', 'up', 'u'), btn('\u25c0', 'left', 'l'), btn('\u25b6', 'right', 'r'), btn('\u25bc', 'down', 'd'));",
  "  }",
  "  const acts = document.createElement('div'); acts.className = 'volt-acts' + (keys.length === 5 ? ' volt-acts5' : '');",
  "  keys.forEach((k, i) => acts.append(btn(String(k).toUpperCase(), k, 'a', art.icons && art.icons[i])));",
  "  pad.append(left, acts);",
  "  document.body.appendChild(pad);",
  "  // --- movable, resizable controls (window.__ctlEdit(true) opens the editor) ---",
  "  const items = [];",
  "  const reg = (el, id) => { el.dataset.ctl = id; items.push({ el, id }); };",
  "  reg(left, 'move');",
  "  Array.from(acts.children).forEach((el, i) => reg(el, 'k' + i));",
  "  let lay = {};",
  "  try { lay = JSON.parse(localStorage.getItem(__saveKey('layout')) || '{}') || {}; } catch (e) { lay = {}; }",
  "  const getv = (id) => lay[id] || [0, 0, 1];",
  "  const apply = () => items.forEach((it) => {",
  "    const v = getv(it.id);",
  "    it.el.style.setProperty('--tx', v[0] + 'px'); it.el.style.setProperty('--ty', v[1] + 'px'); it.el.style.setProperty('--ts', v[2]);",
  "  });",
  "  const fit = (it) => {",
  "    const r = it.el.getBoundingClientRect(); let dx = 0, dy = 0;",
  "    if (r.left < 4) dx = 4 - r.left; if (r.right > innerWidth - 4) dx = innerWidth - 4 - r.right;",
  "    if (r.top < 4) dy = 4 - r.top; if (r.bottom > innerHeight - 4) dy = innerHeight - 4 - r.bottom;",
  "    if (dx || dy) { const v = getv(it.id); lay[it.id] = [v[0] + dx, v[1] + dy, v[2]]; apply(); }",
  "  };",
  "  const store = () => { try { localStorage.setItem(__saveKey('layout'), JSON.stringify(lay)); } catch (e) { /* skip */ } };",
  "  apply();",
  "  addEventListener('resize', () => { apply(); items.forEach(fit); });",
  "  let editing = false, sel = items[1], bar = null, label = null;",
  "  const mark = () => items.forEach((it) => it.el.classList.toggle('volt-sel', editing && it === sel));",
  "  const size = (d) => {",
  "    const v = getv(sel.id); const s = Math.max(0.6, Math.min(1.8, Math.round((v[2] + d) * 10) / 10));",
  "    lay[sel.id] = [v[0], v[1], s]; apply(); fit(sel); label.textContent = 'SIZE ' + Math.round(s * 100) + '%';",
  "  };",
  "  const done = () => {",
  "    editing = false; pad.classList.remove('volt-editing'); mark(); store();",
  "    if (bar) { bar.remove(); bar = null; }",
  "    if (window.__ctlDone) window.__ctlDone();",
  "  };",
  "  const tb = (txt, fn) => { const b = document.createElement('button'); b.textContent = txt; b.addEventListener('click', fn); return b; };",
  "  window.__ctlEdit = (on) => {",
  "    if (!on) { if (editing) done(); return; }",
  "    if (editing) return;",
  "    editing = true; pad.classList.add('volt-editing'); __down.clear();",
  "    bar = document.createElement('div'); bar.className = 'volt-ctlbar';",
  "    label = document.createElement('span'); label.textContent = 'SIZE ' + Math.round(getv(sel.id)[2] * 100) + '%';",
  "    const hint = document.createElement('div'); hint.textContent = 'Drag to move. Tap one, then - or + to resize.';",
  "    const row = document.createElement('div');",
  "    row.append(tb('\u2212', () => size(-0.1)), label, tb('+', () => size(0.1)), tb('RESET', () => { lay = {}; apply(); store(); items.forEach(fit); size(0); }), tb('DONE', done));",
  "    bar.append(hint, row); document.body.appendChild(bar); mark();",
  "  };",
  "  pad.addEventListener('pointerdown', (e) => {",
  "    if (!editing) return;",
  "    const el = e.target.closest && e.target.closest('[data-ctl]');",
  "    if (!el) return;",
  "    e.stopPropagation(); e.preventDefault();",
  "    const it = items.find((x) => x.el === el); sel = it; mark();",
  "    label.textContent = 'SIZE ' + Math.round(getv(it.id)[2] * 100) + '%';",
  "    const v0 = getv(it.id), sx = e.clientX, sy = e.clientY;",
  "    const mv = (ev) => { lay[it.id] = [v0[0] + ev.clientX - sx, v0[1] + ev.clientY - sy, v0[2]]; apply(); };",
  "    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); fit(it); store(); };",
  "    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);",
  "  }, true);",
  "}",
  "// volume 50: loudness of everything (0 is silent). audio/sound: sound files, picked at random when there are several",
  "let __vol = 1, __master = null;",
  "function __dest() {",
  "  if (!__master) { __master = __ac.createGain(); __master.gain.value = __vol; __master.connect(__ac.destination); }",
  "  return __master;",
  "}",
  "function __volume(v) { __vol = Math.max(0, Math.min(1, v / 100)); if (__master) __master.gain.value = __vol; }",
  "// two mixer channels under the master volume: sound effects and music (window.__setMix(sfx, music), each 0-100)",
  "let __sfxV = 1, __musV = 1, __sfxG = null, __musG = null;",
  "function __sfxBus() { if (!__sfxG) { __sfxG = __ac.createGain(); __sfxG.gain.value = __sfxV; __sfxG.connect(__dest()); } return __sfxG; }",
  "function __musBus() { if (!__musG) { __musG = __ac.createGain(); __musG.gain.value = __musV; __musG.connect(__dest()); } return __musG; }",
  "window.__setMix = (sfx, mus) => { __sfxV = Math.max(0, Math.min(1, sfx / 100)); __musV = Math.max(0, Math.min(1, mus / 100)); if (__sfxG) __sfxG.gain.value = __sfxV; if (__musG) __musG.gain.value = __musV; };",
  "window.__setLefty = (on) => { const t = document.querySelector('.volt-touch'); if (t) t.classList.toggle('volt-lefty', !!on); window.__lefty = !!on; };",
  "const __sounds = [];",
  "function __audio(srcs, name) { const a = { srcs, name, bufs: null, busy: false }; __sounds.push(a); return a; }",
  "function __bytes(src) {",
  "  if (src.startsWith('data:')) {",
  "    const bin = atob(src.slice(src.indexOf(',') + 1)), out = new Uint8Array(bin.length);",
  "    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);",
  "    return Promise.resolve(out.buffer);",
  "  }",
  "  return fetch(src).then((r) => r.arrayBuffer());",
  "}",
  "function __decode(buf) { return new Promise((ok, fail) => { const p = __ac.decodeAudioData(buf, ok, fail); if (p && p.catch) p.catch(fail); }); }",
  "function __loadSounds() {",
  "  if (!__ac) return;",
  "  __sounds.forEach((a) => {",
  "    if (a.busy) return;",
  "    a.busy = true;",
  "    Promise.all(a.srcs.map((s) => __bytes(s).then(__decode)))",
  "      .then((bufs) => { a.bufs = bufs; })",
  "      .catch(() => { a.bufs = []; console.warn(\"Couldn't play the sound '\" + a.name + \"'. Try an .mp3 file\"); });",
  "  });",
  "}",
  "function __sound(a, vol) {",
  "  if (!__gesture) return;",
  "  try { __ac = __ac || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; }",
  "  if (!a.busy) __loadSounds();",
  "  if (!a.bufs || !a.bufs.length) return;",
  "  const s = __ac.createBufferSource(), g = __ac.createGain();",
  "  s.buffer = a.bufs[Math.floor(Math.random() * a.bufs.length)];",
  "  g.gain.value = vol == null ? 1 : Math.max(0, vol / 100);",
  "  s.connect(g); g.connect(__sfxBus());",
  "  s.start();",
  "}",
  "// save \"best\", 120 and saved(\"best\", 0): values kept in this browser between visits",
  "// a game can set window.__voltSaveId so its saves survive being re-uploaded under a new path (itch.io gives every upload its own folder)",
  ...STORE_RUNTIME,
  "// music \"e5 g5 a5 _ -\", \"a2 - e2 -\" tempo 140: a looping chiptune (square melody, triangle bass)",
  "// each word is one step (an eighth note): a note like c4 or f#5, - for a rest, _ to hold the note before",
  "const __NOTE = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };",
  "function __freq(n) {",
  "  const m = /^([a-g])(#|b)?(\\d)$/.exec(n);",
  "  if (!m) return 0;",
  "  const semis = __NOTE[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);",
  "  return 440 * Math.pow(2, (semis - 9) / 12 + (Number(m[3]) - 4));",
  "}",
  "let __song = null, __wantSong = null, __gesture = false;",
  "['keydown', 'pointerdown'].forEach((t) => document.addEventListener(t, () => { if (__gesture) return; __gesture = true; try { __ac = __ac || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; } __loadSounds(); if (__wantSong) { const w = __wantSong; __wantSong = null; __music(w[0], w[1], w[2]); } }, true));",
  "function __music(mel, bass, tempo) {",
  "  if (!__gesture) { __wantSong = mel == null ? null : [mel, bass, tempo]; return; }  // browsers need a key press or click first",
  "  const key = mel == null ? '' : String(mel) + '|' + String(bass) + '|' + tempo;",
  "  if (__song && __song.key === key) return;",
  "  if (__song) {",
  "    clearInterval(__song.timer);",
  "    try { __song.out.gain.setTargetAtTime(0, __ac.currentTime, 0.05); } catch (e) { /* ignore */ }",
  "    __song = null;",
  "  }",
  "  if (mel == null) return;",
  "  try { __ac = __ac || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; }",
  "  const words = (t) => String(t == null ? '' : t).trim().toLowerCase().split(/\\s+/).filter(Boolean);",
  "  const voices = [words(mel), words(bass)];",
  "  const out = __ac.createGain(); out.connect(__musBus());",
  "  const s = { key, out, step: 0, next: __ac.currentTime + 0.08, dur: 60 / Math.max(30, tempo || 140) / 2 };",
  "  s.timer = setInterval(() => {",
  "    if (__stopped) { clearInterval(s.timer); return; }",
  "    if (__ac.state === 'suspended') __ac.resume();",
  "    if (s.next < __ac.currentTime - 0.1) s.next = __ac.currentTime + 0.05;",
  "    while (s.next < __ac.currentTime + 0.25) {",
  "      voices.forEach((v, vi) => {",
  "        if (!v.length) return;",
  "        const n = v[s.step % v.length];",
  "        const f = __freq(n);",
  "        if (!f) return;",
  "        let len = 1;",
  "        while (len < v.length && v[(s.step + len) % v.length] === '_') len++;",
  "        const o = __ac.createOscillator(), g = __ac.createGain();",
  "        const t = s.next, d = s.dur * len * 0.9, vol = vi === 0 ? 0.022 : 0.05;",
  "        o.type = vi === 0 ? 'square' : 'triangle';",
  "        o.frequency.value = f;",
  "        g.gain.setValueAtTime(0, t);",
  "        g.gain.linearRampToValueAtTime(vol, t + 0.01);",
  "        g.gain.setValueAtTime(vol, t + d * 0.6);",
  "        g.gain.linearRampToValueAtTime(0, t + d);",
  "        o.connect(g); g.connect(out);",
  "        o.start(t); o.stop(t + d + 0.02);",
  "      });",
  "      s.step++;",
  "      s.next += s.dur;",
  "    }",
  "  }, 50);",
  "  __song = s;",
  "}",
];

// Extra CSS for pages that use 'canvas' (games): full window, crisp pixels
const GAME_CSS = `  body.volt-game { background: #000; overflow: hidden; }
  body.volt-game #volt { max-width: none; padding: 0; height: 100vh; display: grid; place-items: center; align-content: center; }
  body.volt-game #volt > h1 { display: none; }
  body.volt-game .volt-error { position: fixed; top: 10px; left: 10px; right: 10px; z-index: 5; }
  .volt-3d { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; z-index: 0; }
  body.volt-has3d #volt { position: relative; z-index: 1; }
  .volt-canvas { display: block; image-rendering: pixelated; image-rendering: crisp-edges; outline: none; touch-action: none; }
  .volt-touch { position: fixed; inset: auto 0 0 0; display: flex; justify-content: space-between; align-items: end; padding: 18px max(18px, env(safe-area-inset-right, 0px)) max(18px, env(safe-area-inset-bottom, 0px)) max(18px, env(safe-area-inset-left, 0px)); pointer-events: none; z-index: 4; user-select: none; -webkit-user-select: none; }
  .volt-touch.volt-lefty { flex-direction: row-reverse; }
  .volt-touch button { pointer-events: auto; margin: 0; padding: 0; border-radius: 50%; background: rgba(255,255,255,0.10); color: rgba(255,255,255,0.75); font: 700 18px system-ui, sans-serif; touch-action: none; border: 2px solid rgba(255,255,255,0.25); }
  .volt-touch button:active { background: rgba(255,255,255,0.35); }
  .volt-dpad { display: grid; grid-template-columns: repeat(3, 44px); grid-template-rows: repeat(3, 44px); }
  .volt-dpad .u { grid-area: 1 / 2; } .volt-dpad .l { grid-area: 2 / 1; } .volt-dpad .r { grid-area: 2 / 3; } .volt-dpad .d { grid-area: 3 / 2; }
  .volt-dpad button { border-radius: 12px; }
  .volt-acts { display: flex; gap: 14px; align-items: end; }
  .volt-acts button { width: 56px; height: 56px; }
  .volt-acts button:nth-child(2) { margin-bottom: 34px; }
  /* five buttons: a thumb cluster in two rows, the first key (the main action) big at the bottom right */
  .volt-acts5 { display: grid; grid-template-columns: repeat(3, 58px); grid-template-rows: repeat(2, 58px); gap: 14px 12px; align-items: center; justify-items: center; }
  .volt-acts5 button { width: 58px; height: 58px; margin: 0 !important; }
  .volt-acts5 button:nth-child(1) { grid-area: 2 / 3; width: 70px; height: 70px; }
  .volt-acts5 button:nth-child(2) { grid-area: 2 / 2; }
  .volt-acts5 button:nth-child(3) { grid-area: 1 / 3; }
  .volt-acts5 button:nth-child(4) { grid-area: 1 / 2; }
  .volt-acts5 button:nth-child(5) { grid-area: 1 / 1; }
  .volt-touch button.volt-art { background: center / contain no-repeat; border: 0; display: grid; place-items: center; }
  .volt-touch button img { width: 46%; height: 46%; pointer-events: none; }
  .volt-touch [data-ctl] { transform: translate(var(--tx, 0px), var(--ty, 0px)) scale(var(--ts, 1)); }
  .volt-touch button.volt-down { transform: translate(var(--tx, 0px), var(--ty, 0px)) scale(calc(var(--ts, 1) * 0.92)); filter: brightness(1.35); }
  .volt-touch.volt-editing [data-ctl] { outline: 2px dashed rgba(255,210,63,0.7); outline-offset: 3px; background-color: rgba(255,255,255,0.18); }
  .volt-touch.volt-editing [data-ctl].volt-sel { outline: 3px solid #ffd23f; }
  .volt-ctlbar { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); z-index: 9; background: rgba(11,9,18,0.94); border: 2px solid #d3bfa9; padding: 8px 10px; text-align: center; color: #e8f4ff; font: 700 12px "Courier New", ui-monospace, monospace; max-width: calc(100vw - 24px); box-sizing: border-box; }
  .volt-ctlbar div { margin: 2px 0 6px; color: #c9c3d6; }
  .volt-ctlbar div + div { margin: 0; display: flex; gap: 8px; align-items: center; justify-content: center; }
  .volt-ctlbar button { margin: 0; padding: 8px 14px; min-width: 44px; border: 2px solid #ffd23f; border-radius: 0; background: #ffd23f; color: #05040a; font: 700 14px "Courier New", ui-monospace, monospace; }
  .volt-ctlbar span { min-width: 76px; color: #ffd23f; }
  @media (pointer: coarse) and (max-height: 520px) {
    .volt-touch { padding: 6px max(14px, env(safe-area-inset-right, 0px)) max(8px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px)); }
    .volt-stick { width: 104px !important; height: 104px !important; opacity: 0.8; }
    .volt-acts { gap: 8px; }
    .volt-acts button { width: 46px; height: 46px; opacity: 0.8; }
    .volt-acts button:nth-child(2n) { margin-bottom: 26px; }
    .volt-acts5 { grid-template-columns: repeat(3, 50px); grid-template-rows: repeat(2, 50px); gap: 10px 10px; }
    .volt-acts5 button { width: 50px; height: 50px; opacity: 0.85; }
    .volt-acts5 button:nth-child(1) { width: 62px; height: 62px; }
  }
  .volt-stick { position: relative; width: 132px; height: 132px; display: grid; place-items: center; background: center / contain no-repeat; pointer-events: auto; touch-action: none; }
  .volt-nub { width: 48%; height: 48%; pointer-events: none; }
  body.volt-game .volt-ask { position: fixed; left: 50%; top: 40%; transform: translate(-50%, -50%); z-index: 6; margin: 0; padding: 16px 18px; gap: 10px; justify-content: center; width: min(420px, calc(100vw - 32px)); box-sizing: border-box; background: #05040a; color: #ffd23f; border: 2px solid #d3bfa9; border-radius: 0; box-shadow: 0 0 0 2px #05040a, 0 0 0 3px #6b5b55, 0 8px 30px rgba(0,0,0,0.6); font: 700 15px "Courier New", ui-monospace, monospace; letter-spacing: 1px; text-transform: uppercase; image-rendering: pixelated; }
  body.volt-game .volt-ask label { flex: 1 0 100%; text-align: center; }
  body.volt-game .volt-ask input { flex: 1 1 160px; min-width: 0; padding: 9px 10px; border: 2px solid #6b5b55; border-radius: 0; background: #0b0912; color: #e8f4ff; caret-color: #ffd23f; font: 700 16px "Courier New", ui-monospace, monospace; letter-spacing: 2px; text-transform: uppercase; outline: none; }
  body.volt-game .volt-ask input:focus { border-color: #ffd23f; }
  body.volt-game .volt-ask button { margin: 0; padding: 9px 16px; border: 2px solid #ffd23f; border-radius: 0; background: #ffd23f; color: #05040a; font: 700 14px "Courier New", ui-monospace, monospace; letter-spacing: 1px; text-transform: uppercase; }
  body.volt-game .volt-ask button:active { transform: translateY(1px); }
  body.volt-game .volt-answer, body.volt-game .volt-line { display: none; }`;

// Removes one pair of outer brackets: "(a + b)" -> "a + b" (but not "(a) + (b)")
function bare(code) {
  if (!code.startsWith('(') || !code.endsWith(')')) return code;
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < code.length - 1) return code;   // closed before the end
    }
  }
  return code.slice(1, -1);
}

// The debug runtime added to a debug build (see `dbg` in generate). The page
// reports a pause with a tagged console message, which Volt Studio's main
// process picks up from the preview window; Volt Studio resumes it by
// calling window.__voltDbgResume(...) in the page. While paused, every
// other piece of the program (frame callbacks, timers) waits too.
function DEBUG_RUNTIME(breakpoints) {
  const bps = JSON.stringify((breakpoints || []).map((b) => [String(b.file || ''), Number(b.line) || 0]));
  return `const __dbgS = { mode: 'run', bps: ${bps}, stack: [], target: 0, paused: false, gate: null, open: null, resume: null, last: null };
function __dbgSame(a, b) { a = String(a).replace(/\\\\/g, '/').replace(/^\\.\\//, ''); b = String(b).replace(/\\\\/g, '/').replace(/^\\.\\//, ''); return a === b || (a && b && (a.endsWith('/' + b) || b.endsWith('/' + a))); }
function __dbgSer(v, depth) {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v.length > 200 ? v.slice(0, 200) + '…' : v);
  if (typeof v === 'function') return 'function';
  if ((depth || 0) > 2) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) return '[' + v.slice(0, 20).map((x) => __dbgSer(x, (depth || 0) + 1)).join(', ') + (v.length > 20 ? ', … ' + v.length + ' items' : '') + ']';
  if (typeof v === 'object') { try { const k = Object.keys(v).slice(0, 12); return '{ ' + k.map((n) => n + ': ' + __dbgSer(v[n], (depth || 0) + 1)).join(', ') + (Object.keys(v).length > 12 ? ', …' : '') + ' }'; } catch (e) { return '{…}'; } }
  return String(v);
}
function __dbgSend(o) { try { console.debug('\\u0001VOLTDBG' + JSON.stringify(o)); } catch (e) { /* unserialisable - skip */ } }
function __dbgEnter(name, file, line) { __dbgS.stack.push({ name, file, line }); }
function __dbgExit() { __dbgS.stack.pop(); }
async function __dbg(file, line, vars) {
  const S = __dbgS;
  while (S.paused) await S.gate;
  S.last = { file, line };
  let stop = S.mode === 'pause' || S.mode === 'into'
    || (S.mode === 'over' && S.stack.length <= S.target)
    || (S.mode === 'out' && S.stack.length < S.target);
  if (!stop) for (const b of S.bps) if (b[1] === line && __dbgSame(b[0], file)) { stop = true; break; }
  if (!stop) return;
  let v = { l: {}, g: {} };
  try { v = vars(); } catch (e) { /* a value can't be read yet */ }
  const ser = (o) => { const out = {}; for (const k of Object.keys(o || {})) out[k] = __dbgSer(o[k]); return out; };
  S.paused = true; S.gate = new Promise((r) => { S.open = r; });
  __dbgSend({ type: 'paused', file, line, locals: ser(v.l), globals: ser(v.g), stack: S.stack.slice().reverse().map((f) => ({ name: f.name, file: f.file, line: f.line })) });
  const cmd = await new Promise((r) => { S.resume = r; });
  S.mode = cmd === 'continue' ? 'run' : cmd; S.target = S.stack.length;
  S.paused = false; const open = S.open; S.open = null; open();
  __dbgSend({ type: 'running' });
}
window.__voltDbgResume = (cmd) => { const r = __dbgS.resume; __dbgS.resume = null; if (r) r(cmd); return !!r; };
window.__voltDbgPause = () => { if (!__dbgS.paused) __dbgS.mode = 'pause'; };
window.__voltDbgSetBreakpoints = (list) => { __dbgS.bps = (list || []).map((b) => [String(b.file || ''), Number(b.line) || 0]); };
window.addEventListener('error', (e) => { const L = __dbgS.last; __dbgSend({ type: 'error', message: String(e.message || e.error || 'Error'), file: L ? L.file : '', line: L ? L.line : 0 }); });
window.addEventListener('unhandledrejection', (e) => { const L = __dbgS.last; const r = e.reason; __dbgSend({ type: 'error', message: String(r && r.message ? r.message : r), file: L ? L.file : '', line: L ? L.line : 0 }); });
// The program's own error handler catches errors from the main program and
// buttons - report those too, at the last line that ran.
if (typeof __error === 'function') { const __dbgOrigError = __error; __error = function (e) { if (typeof __STOP === 'undefined' || e !== __STOP) { const L = __dbgS.last; __dbgSend({ type: 'error', message: String(e && e.message ? e.message : e), file: L ? L.file : '', line: L ? L.line : 0 }); } return __dbgOrigError(e); }; }
__dbgSend({ type: 'started' });`;
}

function generate(ast, target = 'cpp', options = {}) {
  const T = TARGETS[target];
  if (!T) throw new Error(`Compiler bug: unknown target ${target}`);
  const lang = T.lang;
  const cpp = lang === 'cpp';
  const py = lang === 'py';
  const rb = lang === 'rb';
  const js = lang === 'js';
  const micro = target === 'micropython';
  const html = target === 'html';
  const node = target === 'js';
  // Debug builds (#html only): a pause hook before every statement, so
  // Volt Studio can stop at breakpoints, step, and show variables. The
  // hook knows each statement's real file and line (imports included).
  const dbg = !!(options.debug && html);
  const lineMap = options.lineMap || null;
  const where = (line) => { const at = lineMap && lineMap[line - 1]; return at ? [at.file || '', at.line] : ['', line]; };

  const IND = py ? '    ' : '  ';                  // Python uses 4 spaces
  const END = cpp || js ? ';' : '';                 // C++ and JS lines end with ;
  const CMT = cpp || js ? '//' : '#';               // comment marker in the output

  const pins = new Map();       // name -> Pin node
  const funcs = new Map();      // name -> Fn node
  const topLines = [];          // raw code for the very top (#include, ## lines)
  const cssLines = [];          // ## lines in #html programs
  const globals = [];           // variables declared before the program starts
  const setupExtra = [];        // things C++ setup() needs (servo attach, random seed)
  const setupLines = [];        // statements that run once
  const loopLines = [];         // statements that run forever
  const funcLines = [];         // function definitions
  const scopes = [new Map()];   // visible variables: name -> type ('num' | 'text' | 'any')
  const helpers = new Set();    // helper functions used
  let usesSerial = false;
  let usesRandom = false;
  let usesServo = false;
  let usesMath = false;
  let usesStepper = false;
  let usesForever = false;
  let usesGame = false;         // canvas, sprites, held keys ... (#html)
  let usesPicTable = false;     // 'picture' with a worked-out file name
  const picFiles = new Map();   // picture files named in quotes, for that lookup
  let usesWeb = false;          // pages, menus, form fields, popups, pictures, theme (#html)
  let usesPages = false;
  let usesStore = false;        // save / saved without the rest of the game runtime
  let uses3d = false;           // world3d, block3d ... (#html): adds Three.js
  const models = new Map();     // name -> Model3d node (.glb files)
  const images = new Map();     // name -> Image node
  const sprites = new Map();    // name -> Sprite node
  const types = new Map();      // name -> TypeDecl node (gamedev structs, 'Player = type { ... }')
  // Field names declared as `float` in any type - used only so `.field` access can tell a
  // decimal field apart from a whole-number one (Member access doesn't know which specific
  // struct type it's reading, so this is a same-field-name heuristic, not a real per-type check).
  const floatFields = new Set();
  const audios = new Map();     // name -> Audio node
  const videos = new Map();     // name -> Video node (.mp4/.webm/.ogv files)
  let uid = 0;                  // makes hidden helper names unique
  let loopDepth = 0;            // inside repeat/while?
  let inFunction = false;       // inside fn?

  // ---------- small helpers ----------
  const pad = (depth) => IND.repeat(depth);
  const hidden = (name) => (py || rb ? `_${name}` : `__${name}`);
  const levelVar = (pin) => hidden(`level_${pin}`);   // pwm brightness 0-100
  const angleVar = (pin) => hidden(`angle_${pin}`);   // servo angle 0-180
  const servoObj = (pin) => `__servo_${pin}`;         // C++ Servo object
  const posVar = (pin) => hidden(`pos_${pin}`);       // stepper position in half-steps (4096 per turn)
  const rpmVar = (pin) => hidden(`rpm_${pin}`);       // stepper speed in turns per minute
  const global = (name) => (rb ? `$${name}` : name);  // Ruby top-level variables need $

  const help = (name) => { helpers.add(name); };
  function cppHelper(name) { helpers.add(name); return `__${name}`; }

  function boardOnly(what, line) {
    if (!T.board) {
      throw new VoltError(`${what} only works when Volt compiles for a board (#c++ or #micropython)`, line);
    }
  }
  function htmlOnly(what, line) {
    if (!html) throw new VoltError(`${what} only works in #html programs (web pages)`, line);
  }
  function gameOnly(what, line) {
    if (!html) throw new VoltError(`${what} is for games, so it only works in #html programs`, line);
    usesGame = true;
  }
  function listsOk(line) {
    if (T.board) throw new VoltError('Lists work in #python, #ruby, #js and #html programs, not on boards (yet)', line);
  }
  function jsOnly(what, line) {
    if (!js) throw new VoltError(`${what} only works in #js and #html programs`, line);
  }
  // background.color = "yellow"   text.size = 20   -> plain CSS, no CSS knowledge needed
  function genStyleAssign(s, p) {
    htmlOnly(`'${s.target.name}.${s.field} = ...'`, s.line);
    const spec = STYLE_TARGETS[s.target.name];
    const cssProp = spec.props[s.field];
    if (!cssProp) {
      const known = [...new Set(Object.keys(spec.props))];
      const suggestion = closestName(s.field, known);
      throw new VoltError(
        `'${s.target.name}' doesn't have a '${s.field}' to set${suggestion ? ` (did you mean '${suggestion}'?)` : ''}. Try: ${known.map((k) => `${s.target.name}.${k}`).join(', ')}`,
        s.line,
      );
    }
    const value = genExpr(s.value);
    let code = bare(value.code);
    if (cssProp === 'fontSize' && (value.type === 'num' || value.type === 'float')) {
      code = `(${code}) + 'px'`;          // text.size = 20  ->  "20px"
    } else if (cssProp === 'backgroundImage') {
      code = `"url(" + (${code}) + ")"`;  // background.image = "stars.png"
    }
    return [`${p}${spec.el}.style.${cssProp} = ${code}${END}`];
  }
  function nodeOnly(what, line) {
    if (!node) throw new VoltError(`${what} only works in #js programs run with Node (not #html pages, which run in a browser)`, line);
  }

  // Text in quotes, written safely for the output language
  function strLit(s) {
    let out = JSON.stringify(s);
    if (rb) out = out.replace(/#/g, '\\#');               // Ruby would treat #{ } as code
    if (html) out = out.replace(/</g, '\\u003c');          // keep </script> from ending the page script
    return out;
  }

  // Where an image comes from. When Volt knows the .volt file's folder (Volt Studio's
  // Run/Build and the command line), the picture is packed into the page itself,
  // so the finished index.html works anywhere - even uploaded on its own.
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
  const SOUND_MIME = { mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4' };
  const VIDEO_MIME = { mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg' };
  function imageSource(node) { return embedFile(node.file, node.line, MIME, "a picture", '.png, .jpg, .gif, .webp or .svg'); }
  function soundSource(f, line) { return embedFile(f, line, SOUND_MIME, "a sound", '.mp3, .ogg, .wav or .m4a'); }
  function videoSource(node) { return embedFile(node.file, node.line, VIDEO_MIME, "a video", '.mp4, .webm or .ogv'); }
  function embedFile(f, line, types, what, list) {
    if (/^(https?:|data:)/.test(f)) return f;
    const ext = (f.split('.').pop() || '').toLowerCase();
    if (!types[ext]) throw new VoltError(`'${f}' isn't ${what} Volt knows. Use a ${list} file`, line);
    // options.baseDir is the .volt file's folder; options.extraDirs are other places to look
    // (Volt Studio passes an example's own folder, so a saved copy still finds its pictures)
    const dirs = [options.baseDir, ...(options.extraDirs || [])].filter(Boolean);
    if (dirs.length) {
      const full = dirs.map((d) => path.resolve(d, f)).find((x) => fs.existsSync(x));
      if (!full) throw new VoltError(`Can't find the ${what === 'a sound' ? 'sound' : what === 'a video' ? 'video' : 'image'} '${f}'. Put it in the same folder as your .volt file`, line);
      return `data:${types[ext]};base64,${fs.readFileSync(full).toString('base64')}`;
    }
    return `../${f.replace(/\\/g, '/')}`;   // the page sits one folder down, in name/index.html
  }

  function clamp(code, lo, hi) {
    if (py) return `max(${lo}, min(${hi}, ${code}))`;
    if (rb) return `(${code}).clamp(${lo}, ${hi})`;
    if (js) return `Math.min(Math.max(${code}, ${lo}), ${hi})`;
    return `${cppHelper('clamp')}(${code}, ${lo}, ${hi})`;
  }

  function lookupVar(name) {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].has(name)) return { type: scopes[i].get(name), top: i === 0 };
    }
    return null;
  }

  // Every variable and pin name visible right now - used only to suggest a
  // fix for a typo'd name in an error message, never for codegen.
  function allVarNames() {
    const names = new Set();
    for (const scope of scopes) for (const k of scope.keys()) names.add(k);
    for (const k of pins.keys()) names.add(k);
    return [...names];
  }

  // `local` is true for anything that belongs to the piece of code being
  // written rather than to the whole program: a function's parameters, a
  // `let` inside a function or block, a loop's counter.
  //
  // Those may share a name with a top-level variable. Without that, every
  // name a library happens to use inside its own functions is taken for
  // the whole program - `let i = 0` in your own game would fail because
  // game.volt counts with `i` somewhere inside itself, and the error
  // would point into a file you did not write. Two names only clash when
  // they are declared in the same place.
  // kind: 'local' for a let or loop counter inside a function or block -
  // checked against the scope it is being declared in, which is already
  // the current one. 'param' for a function's parameters, which are
  // checked before their scope exists, so nothing to compare against.
  function checkName(name, line, kind = false) {
    if (RESERVED.has(name) || name.startsWith('_')) {
      throw new VoltError(`'${name}' is a reserved name (Volt or one of its languages already uses it), please pick another`, line);
    }
    if (rb && /^[A-Z]/.test(name)) {
      throw new VoltError(`In #ruby, names must start with a lowercase letter ('${name}' would be a Ruby constant)`, line);
    }
    const clash = kind === 'param' ? false
      : kind === 'local' ? scopes[scopes.length - 1].has(name)
      : !!lookupVar(name);
    if (pins.has(name) || funcs.has(name) || images.has(name) || models.has(name) || sprites.has(name) || audios.has(name) || videos.has(name) || clash) {
      throw new VoltError(`'${name}' already exists`, line);
    }
  }

  function getPin(name, line, allowed, action) {
    const p = pins.get(name);
    if (!p) {
      if (lookupVar(name)) throw new VoltError(`'${name}' is a variable, not a pin`, line);
      if (!T.board) boardOnly(`${action || 'Using pins'}`, line);
      throw new VoltError(`There is no pin called '${name}'`, line);
    }
    if (allowed && !allowed.includes(p.mode)) {
      const a = (m) => (/^[aeiou]/.test(m) ? 'an' : 'a');
      const list = allowed.length === 1 ? allowed[0] : `${allowed.slice(0, -1).join(', ')} or ${allowed[allowed.length - 1]}`;
      throw new VoltError(`Can't use ${action} on '${name}': it's ${a(p.mode)} ${p.mode} pin, but this needs ${a(allowed[0])} ${list} pin`, line);
    }
    return p;
  }

  // A rough guess of an expression's type, used to declare top-level variables
  function staticType(e) {
    switch (e.kind) {
      case 'String': case 'Ask': return 'text';
      case 'Number': return e.value.includes('.') ? 'float' : 'num';
      case 'List': return 'list';
      case 'Index': return 'any';
      case 'Member': return floatFields.has(e.field) ? 'float' : 'any';
      case 'StructLit': return 'any';
      case 'Call':
        if (['text', 'upper', 'lower', 'trim', 'clock', 'currentPage', 'part', 'join', 'readFile', 'envVar', 'fetchText', 'requestMethod', 'requestPath', 'requestBody', 'requestQuery', 'requestParam', 'jsonEncode', 'jsonGet', 'jsonAt', 'dbQuery'].includes(e.name)) return 'text';
        if (e.name === 'split' || e.name === 'jsonGetList') return 'list';
        if (['sin', 'cos'].includes(e.name)) return 'float';
        if (e.name === 'saved') return e.args[1] && e.args[1].kind === 'List' ? 'list' : 'any';
        if (BUILTINS[e.name] !== undefined) return 'num';
        return cpp ? 'num' : 'any';
      case 'Var': { const v = lookupVar(e.name); return v ? v.type : 'any'; }
      case 'Unary': return e.op === 'not' ? 'bool' : staticType(e.operand);
      case 'Binary': {
        const l = staticType(e.left);
        const r = staticType(e.right);
        if (e.op === '+') {
          if (l === 'text' || r === 'text') return 'text';
          if (l === 'any' || r === 'any') return 'any';
        }
        if (!['and', 'or', '==', '!=', '<', '>', '<=', '>='].includes(e.op) && (l === 'float' || r === 'float')) return 'float';
        return 'num';
      }
      default: return 'num';
    }
  }

  // ---------- pass 1: collect pins, functions, top-level variables, top-of-file code ----------
  for (const node of ast) {
    if (node.kind === 'Pin') {
      boardOnly('Using pins', node.line);
      checkName(node.name, node.line);
      if (micro && /^A/.test(node.num)) {
        throw new VoltError(`Pins like ${node.num} only work in #c++. On ESP32/Pico, use the GPIO number instead`, node.line);
      }
      pins.set(node.name, node);
      const { name, num, mode } = node;
      if (mode === 'stepper') {
        usesStepper = true;
        if (micro) {
          globals.push(`${name} = [${node.nums.map((n) => `Pin(${n}, Pin.OUT)`).join(', ')}]`);
          globals.push(`${posVar(name)} = 0`, `${rpmVar(name)} = 10`);
        } else {
          globals.push(`const int ${name}[4] = {${node.nums.join(', ')}};`);
          globals.push(`long ${posVar(name)} = 0;`, `long ${rpmVar(name)} = 10;`);
          setupExtra.push(`  for (int __p = 0; __p < 4; __p++) pinMode(${name}[__p], OUTPUT);`);
        }
        continue;
      }
      if (micro) {
        globals.push({
          output: `${name} = Pin(${num}, Pin.OUT)`,
          input: `${name} = Pin(${num}, Pin.IN, Pin.PULL_UP)`,
          analog: `${name} = ADC(Pin(${num}))`,
          pwm: `${name} = PWM(Pin(${num}), freq=1000, duty_u16=0)`,
          servo: `${name} = PWM(Pin(${num}), freq=50)`,
        }[mode]);
        if (mode === 'pwm') globals.push(`${levelVar(name)} = 0`);
        if (mode === 'servo') globals.push(`${angleVar(name)} = 0`);
      } else {
        globals.push(`const int ${name} = ${num};`);
        if (mode === 'pwm') globals.push(`long ${levelVar(name)} = 0;`);
        if (mode === 'servo') {
          usesServo = true;
          globals.push(`Servo ${servoObj(name)};`, `long ${angleVar(name)} = 0;`);
          setupExtra.push(`  ${servoObj(name)}.attach(${name});`);
        }
      }
    } else if (node.kind === 'TypeDecl') {
      htmlOnly(`'${node.name} = type { ... }'`, node.line);
      checkName(node.name, node.line);
      const seen = new Set();
      for (const f of node.fields) {
        if (seen.has(f.name)) throw new VoltError(`'${node.name}' already has a field called '${f.name}'`, node.line);
        seen.add(f.name);
      }
      types.set(node.name, node.fields);
      for (const f of node.fields) {
        if (f.kindName.toLowerCase() === 'float') floatFields.add(f.name);
      }
    } else if (node.kind === 'Fn') {
      checkName(node.name, node.line);
      funcs.set(node.name, node);
    } else if (node.kind === 'Image') {
      gameOnly("'image'", node.line);
      checkName(node.name, node.line);
      images.set(node.name, node);
      globals.push(`const ${node.name} = __image(${strLit(imageSource(node))}, ${strLit(node.file)});`);
    } else if (node.kind === 'Model3d') {
      gameOnly("'model3d'", node.line);
      checkName(node.name, node.line);
      models.set(node.name, node);
      uses3d = true;
      globals.push(`const ${node.name} = __model3d(${strLit(embedFile(node.file, node.line, { glb: 'model/gltf-binary' }, 'a 3D model', '.glb'))}, ${strLit(node.file)});`);
    } else if (node.kind === 'Audio') {
      gameOnly("'audio'", node.line);
      checkName(node.name, node.line);
      audios.set(node.name, node);
      globals.push(`const ${node.name} = __audio([${node.files.map((f) => strLit(soundSource(f, node.line))).join(', ')}], ${strLit(node.name)});`);
    } else if (node.kind === 'Video') {
      gameOnly("'video'", node.line);
      checkName(node.name, node.line);
      videos.set(node.name, node);
      globals.push(`const ${node.name} = __video(${strLit(videoSource(node))}, ${strLit(node.file)});`);
    } else if (node.kind === 'Sprite') {
      gameOnly("'sprite'", node.line);
      checkName(node.name, node.line);
      if (!images.has(node.image)) {
        throw new VoltError(`There is no image called '${node.image}'. Load it first, like: image ${node.image} = "tiles.png"`, node.line);
      }
      sprites.set(node.name, node);
      globals.push(`let ${node.name} = null;`);
    } else if (node.kind === 'RawTop') {
      // A C/C++ directive (#include, #define) starts with # followed by a letter; a CSS id
      // selector (#world3d { ... }) also starts with # but is followed by a name then '{',
      // so it isn't mistaken for one here.
      if (!cpp && !html && /^#[a-zA-Z]/.test(node.code)) {
        throw new VoltError(`'${node.code.split(/\s/)[0]}' only works in #c++ programs`, node.line);
      }
      if (html) cssLines.push(node.code);
      else topLines.push(node.code);
      if (node.code.includes('Serial.')) usesSerial = true;
    }
  }
  // Top-level variables (after functions, so 'let x = f(1)' knows f is a function)
  for (const node of ast) {
    if (node.kind !== 'Let' || !node.topLevel) continue;
    checkName(node.name, node.line);
    let type = staticType(node.value);
    if (type === 'bool' || (cpp && type === 'any')) type = 'num';
    if (type === 'list') listsOk(node.line);
    scopes[0].set(node.name, type);
    const empty = type === 'text' ? '""' : type === 'list' ? '[]' : '0';
    if (cpp) globals.push(type === 'text' ? `String ${node.name} = "";` : `long ${node.name} = 0;`);
    else if (js) globals.push(`let ${node.name} = ${empty};`);
    else globals.push(`${global(node.name)} = ${empty}`);
  }

  // ---------- expressions ----------
  // Each returns { code, type } where type is 'num', 'float' (a decimal number), 'text', 'bool',
  // 'list' or 'any' (unknown until it runs). 'float' only ever comes from a decimal literal -
  // boards (#c++, #micropython) reject those, so cpp/micro code never has to handle it.
  // In C++, 'obj' marks a String object (so '+' joins text instead of adding pointers).
  function genExpr(e) {
    switch (e.kind) {
      case 'Number': {
        const isDecimal = e.value.includes('.');
        if (isDecimal && T.board) {
          throw new VoltError(`Boards (#c++ and #micropython) only support whole numbers, found ${e.value}. Decimals work in #python, #ruby, #js and #html`, e.line);
        }
        return { code: e.value, type: isDecimal ? 'float' : 'num' };
      }

      case 'Bool':
        if (py) return { code: e.value ? 'True' : 'False', type: 'bool' };
        return { code: String(e.value), type: 'bool' };

      case 'String':
        if (html && /^[\w\- ./]+\.(png|jpe?g|gif|webp|svg)$/i.test(e.value) && !picFiles.has(e.value)) {
          const dirs = [options.baseDir, ...(options.extraDirs || [])].filter(Boolean);
          if (dirs.some((d) => fs.existsSync(path.resolve(d, e.value)))) picFiles.set(e.value, e.line);
        }
        return { code: strLit(e.value), type: 'text' };

      case 'Uptime':
        if (cpp) return { code: '(long)millis()', type: 'num' };
        if (micro) return { code: 'time.ticks_ms()', type: 'num' };
        if (js) return { code: '(Date.now() - __start)', type: 'num' };
        help('ms');
        return { code: '_ms()', type: 'num' };

      case 'Confirm':
        htmlOnly("'confirm'", e.line); usesWeb = true;
        return { code: `(await __confirm(${bare(genExpr(e.prompt).code)}))`, type: 'bool' };
      case 'Ask': {
        if (cpp) throw new VoltError("'ask' needs a keyboard, so it doesn't work in #c++. Try #python, #ruby, #js or #html", e.line);
        const q = genExpr(e.prompt).code;
        if (py) return { code: `input(str(${bare(q)}) + " ")`, type: 'text' };
        if (rb) { help('ask'); return { code: `_ask(${bare(q)})`, type: 'text' }; }
        if (!html) help('ask');   // web pages have their own __ask (an in-page question box)
        return { code: `(await __ask(${bare(q)}))`, type: 'text' };
      }

      case 'Var': {
        if (pins.has(e.name)) {
          throw new VoltError(`'${e.name}' is a pin. Use 'read ${e.name}' to get its value`, e.line);
        }
        if (funcs.has(e.name)) {
          throw new VoltError(`'${e.name}' is a function. Call it with ${e.name}(...)`, e.line);
        }
        if (sprites.has(e.name)) throw new VoltError(`'${e.name}' is a sprite. Show it with: draw ${e.name} at x, y`, e.line);
        if (audios.has(e.name)) throw new VoltError(`'${e.name}' is a sound. Play it with: sound ${e.name}`, e.line);
        if (models.has(e.name)) return { code: e.name, type: 'any' };
        if (images.has(e.name)) throw new VoltError(`'${e.name}' is an image. Cut sprites out of it with: sprite name = ${e.name} at x, y size w, h`, e.line);
        const v = lookupVar(e.name);
        if (!v) {
          const guess = closestName(e.name, allVarNames());
          throw new VoltError(guess
            ? `Unknown variable '${e.name}'. Did you mean '${guess}'?`
            : `Unknown variable '${e.name}'. Did you forget 'let ${e.name} = ...'?`, e.line);
        }
        return { code: v.top ? global(e.name) : e.name, type: v.type, obj: cpp && v.type === 'text' };
      }

      case 'Read': {
        const p = getPin(e.pin, e.line, null, "'read'");
        const n = e.pin;
        let code;
        switch (p.mode) {
          // Input pins use the pull-up resistor, so "pressed" reads LOW.
          // We flip it so 'read button' is 1 when pressed - more natural.
          case 'input': code = micro ? `(${n}.value() == 0)` : `(digitalRead(${n}) == LOW)`; break;
          case 'output': code = micro ? `${n}.value()` : `digitalRead(${n})`; break;
          // 0-1023 on both targets (MicroPython gives 0-65535, so shift it down)
          case 'analog': code = micro ? `(${n}.read_u16() >> 6)` : `analogRead(${n})`; break;
          case 'pwm': code = levelVar(n); break;
          case 'servo': code = angleVar(n); break;
          // stepper: its angle, 0-359
          case 'stepper':
            code = micro ? `((${posVar(n)} % 4096 * 360 + 2048) // 4096 % 360)` : `(((${posVar(n)} % 4096 + 4096) % 4096 * 360 + 2048) / 4096 % 360)`;
            break;
        }
        return { code, type: 'num' };
      }

      case 'Call':
        return genCall(e);

      // [1, 2, 3]
      case 'List': {
        listsOk(e.line);
        const items = e.items.map((x) => bare(genExpr(x).code));
        return { code: `[${items.join(', ')}]`, type: 'list' };
      }

      // scores[0]     rows[y][x]      (counting starts at 0)
      case 'Index': {
        listsOk(e.line);
        const target = genExpr(e.target);
        if (target.type === 'num' || target.type === 'float' || target.type === 'bool') {
          throw new VoltError("Only lists and text can be read with [ ], like scores[0] or name[0]", e.line);
        }
        const i = genNumber(e.index, "A list position");
        return { code: `${target.code}[${bare(i)}]`, type: target.type === 'text' ? 'text' : 'any' };
      }

      case 'Unary': {
        if (e.op === 'not') {
          const inner = genExpr(e.operand);
          if (py) return { code: `(not ${inner.code})`, type: 'bool' };
          if (rb) return { code: `!${truthy(inner)}`, type: 'bool' };
          return { code: `!(${bare(inner.code)})`, type: 'bool' };
        }
        const operand = genExpr(e.operand);
        if (operand.type === 'text') throw new VoltError("'-' needs a number, not text. Use number(...) to turn text into a number", e.line);
        return { code: `-(${bare(operand.code)})`, type: operand.type === 'float' ? 'float' : 'num' };
      }

      case 'Binary':
        return genBinary(e);

      // player.health     enemies[i].hp
      case 'Member': {
        gameOnly("'.field'", e.line);
        const target = genExpr(e.target);
        return { code: `${target.code}.${e.field}`, type: floatFields.has(e.field) ? 'float' : 'any' };
      }

      // Player { name: "Finn", health: 10 }  - any field left out gets a sensible
      // default (0 for int/float/num, "" for string/text, false for bool)
      case 'StructLit': {
        gameOnly("a struct value like Player { ... }", e.line);
        const fields = types.get(e.type);
        if (!fields) throw new VoltError(`'${e.type}' isn't a type. Declare it first, like: ${e.type} = type { name: string, health: int }`, e.line);
        const known = new Set(fields.map((f) => f.name));
        const given = new Map();
        for (const f of e.fields) {
          if (!known.has(f.name)) {
            throw new VoltError(`'${e.type}' has no field called '${f.name}'. It has: ${[...known].join(', ')}`, e.line);
          }
          if (given.has(f.name)) throw new VoltError(`'${f.name}' is set twice in this ${e.type}`, e.line);
          given.set(f.name, bare(genExpr(f.value).code));
        }
        const parts = fields.map((f) => `${f.name}: ${given.has(f.name) ? given.get(f.name) : defaultForKind(f.kindName)}`);
        return { code: `{ ${parts.join(', ')} }`, type: 'any' };
      }

      default:
        throw new Error(`Compiler bug: unknown expression ${e.kind}`);
    }
  }

  // The value an untouched struct field gets: 0 for numbers, "" for text, false for yes/no
  function defaultForKind(kindName) {
    const k = kindName.toLowerCase();
    if (['string', 'text', 'str'].includes(k)) return '""';
    if (['bool', 'boolean'].includes(k)) return 'false';
    return '0';   // int, float, num, or anything else numeric-looking
  }

  // Ruby treats 0 and "" as true, so conditions go through _truthy() unless already true/false
  function truthy(r) {
    if (!rb || r.type === 'bool') return r.code;
    help('truthy');
    return `_truthy(${bare(r.code)})`;
  }
  function genCond(e) {
    return bare(truthy(genExpr(e)));
  }

  function genNumber(e, where) {
    const r = genExpr(e);
    if (r.type === 'text') throw new VoltError(`${where} needs a number, not text. Use number(...) to turn text into a number`, e.line);
    return r.code;
  }

  function genBinary(e) {
    const left = genExpr(e.left);
    const right = genExpr(e.right);
    const L = left.code;
    const R = right.code;
    const anyText = left.type === 'text' || right.type === 'text';
    const anyUnknown = left.type === 'any' || right.type === 'any';

    // Joining text: "Count: " + count
    if (e.op === '+' && anyText) {
      if (js) return { code: `(${L} + ${R})`, type: 'text' };
      if (py) {
        // true/false print as lowercase, like the other languages
        const toStr = (x) => (x.type === 'bool' ? `("true" if ${bare(x.code)} else "false")` : `str(${bare(x.code)})`);
        const l = left.type === 'text' ? L : toStr(left);
        const r = right.type === 'text' ? R : toStr(right);
        return { code: `${l} + ${r}`, type: 'text' };
      }
      if (rb) {
        const l = left.type === 'text' ? L : `(${bare(L)}).to_s`;
        const r = right.type === 'text' ? R : `(${bare(R)}).to_s`;
        return { code: `${l} + ${r}`, type: 'text' };
      }
      // C++: the left side must be a String object so '+' joins instead of adding pointers
      const l = left.obj ? L : `String(${bare(L)})`;
      const r = right.type === 'text' ? R : `String(${bare(R)})`;
      return { code: `${l} + ${r}`, type: 'text', obj: true };
    }

    // '+' where one side's type is only known when the program runs (function results, parameters)
    if (e.op === '+' && anyUnknown && !js) {
      help('add');
      return { code: `_add(${bare(L)}, ${bare(R)})`, type: 'any' };
    }

    if (['and', 'or'].includes(e.op)) {
      if (py) return { code: `(${L} ${e.op} ${R})`, type: 'bool' };
      const op = e.op === 'and' ? '&&' : '||';
      return { code: `(${truthy(left)} ${op} ${truthy(right)})`, type: 'bool' };
    }

    const isNum = (t) => t === 'num' || t === 'float';
    if (['==', '!=', '<', '>', '<=', '>='].includes(e.op)) {
      const textVsNumber = (left.type === 'text' && isNum(right.type)) || (isNum(left.type) && right.type === 'text');
      if (textVsNumber && !['==', '!='].includes(e.op)) {
        throw new VoltError(`Can't compare text and a number with '${e.op}'. Use number(...) to turn the text into a number`, e.line);
      }
      let op = e.op;
      if (js && op === '==') op = '===';
      if (js && op === '!=') op = '!==';
      // C++: comparing text needs a String object on the left
      const l = cpp && anyText && !left.obj ? `String(${bare(L)})` : L;
      return { code: `(${l} ${op} ${R})`, type: 'bool' };
    }

    // Arithmetic: - * / %
    if (anyText) {
      throw new VoltError(`Can't use '${e.op}' with text, only with numbers. Use number(...) to turn text into a number`, e.line);
    }
    const anyFloat = left.type === 'float' || right.type === 'float';
    const type = anyUnknown ? 'any' : anyFloat ? 'float' : 'num';
    if (e.op === '/' && !anyFloat) {
      if (anyUnknown) {
        // Can't tell at compile time whether this is whole numbers or a decimal - e.g. a
        // struct field read generically, or a function parameter (params aren't typed).
        // Decide for real at runtime instead of guessing and risking a wrong truncation.
        if (py) { help('div'); return { code: `_div(${L}, ${R})`, type }; }
        if (js) { help('div'); return { code: `__div(${L}, ${R})`, type }; }
        // Ruby's native '/' already divides exactly this way depending on the actual value
      } else {
        // Both sides are known whole numbers, so division drops the remainder. A decimal on
        // either side means real division instead (the plain '/' below, already correct in
        // every target here).
        if (py) return { code: `(${L} // ${R})`, type };
        if (js) return { code: `Math.trunc(${L} / ${R})`, type };
      }
    }
    return { code: `(${L} ${e.op} ${R})`, type };
  }

  function genCall(e) {
    const args = e.args.map((a) => genExpr(a));

    if (BUILTINS[e.name] !== undefined) {
      const need = BUILTINS[e.name];
      if (args.length !== need) {
        throw new VoltError(`'${e.name}' needs ${need} value${need === 1 ? '' : 's'}, got ${args.length}`, e.line);
      }
      const numeric = ['random', 'abs', 'min', 'max', 'constrain', 'map', 'sign', 'dist', 'lerp', 'overlaps', 'sqrt', 'pow', 'sin', 'cos'];
      if (numeric.includes(e.name)) {
        args.forEach((a, i) => {
          if (a.type === 'text') throw new VoltError(`'${e.name}' needs numbers, not text. Use number(...) to turn text into a number`, e.args[i].line);
        });
      }
      const c = args.map((a) => bare(a.code));
      const [a, b, x, d, f] = c;
      switch (e.name) {
        case 'random':
          usesRandom = true;
          if (py) return { code: `random.randint(${a}, ${b})`, type: 'num' };
          if (rb) return { code: `rand((${a})..(${b}))`, type: 'num' };
          if (js) { help('random'); return { code: `__random(${a}, ${b})`, type: 'num' }; }
          return { code: `random(${a}, (${b}) + 1)`, type: 'num' };
        case 'abs':
          if (py) return { code: `abs(${a})`, type: 'num' };
          if (rb) return { code: `(${a}).abs`, type: 'num' };
          if (js) return { code: `Math.abs(${a})`, type: 'num' };
          return { code: `${cppHelper('abs')}(${a})`, type: 'num' };
        case 'min':
        case 'max':
          if (py) return { code: `${e.name}(${a}, ${b})`, type: 'num' };
          if (rb) return { code: `[${a}, ${b}].${e.name}`, type: 'num' };
          if (js) return { code: `Math.${e.name}(${a}, ${b})`, type: 'num' };
          return { code: `${cppHelper(e.name)}(${a}, ${b})`, type: 'num' };
        case 'constrain':
          return { code: clamp(a, b, x), type: 'num' };
        case 'map':
          if (py) return { code: `((${a} - ${b}) * (${f} - ${d}) // (${x} - ${b}) + ${d})`, type: 'num' };
          if (rb) return { code: `((${a} - ${b}) * (${f} - ${d}) / (${x} - ${b}) + ${d})`, type: 'num' };
          if (js) return { code: `(Math.trunc((${a} - ${b}) * (${f} - ${d}) / (${x} - ${b})) + ${d})`, type: 'num' };
          return { code: `map(${a}, ${b}, ${x}, ${d}, ${f})`, type: 'num' };
        case 'number':
          if (args[0].type === 'num' || args[0].type === 'float') return { code: args[0].code, type: args[0].type };
          if (py) { help('num'); return { code: `_num(${a})`, type: 'num' }; }
          if (rb) return { code: `(${a}).to_s.to_i`, type: 'num' };
          if (js) return { code: `(parseInt(${a}, 10) || 0)`, type: 'num' };
          return { code: `String(${a}).toInt()`, type: 'num' };
        case 'text':
          if (py) return { code: `str(${a})`, type: 'text' };
          if (rb) return { code: `(${a}).to_s`, type: 'text' };
          return { code: `String(${a})`, type: 'text', obj: cpp };
        case 'upper':
        case 'lower': {
          if (py) return { code: `str(${a}).${e.name}()`, type: 'text' };
          if (rb) return { code: `(${a}).to_s.${e.name === 'upper' ? 'upcase' : 'downcase'}`, type: 'text' };
          if (js) return { code: `String(${a}).to${e.name === 'upper' ? 'Upper' : 'Lower'}Case()`, type: 'text' };
          return { code: `${cppHelper(e.name)}(String(${a}))`, type: 'text', obj: true };
        }
        case 'trim':   // trim("  hi ") -> "hi": spaces off both ends
          if (py) return { code: `str(${a}).strip()`, type: 'text' };
          if (rb) return { code: `(${a}).to_s.strip`, type: 'text' };
          if (js) return { code: `String(${a}).trim()`, type: 'text' };
          return { code: `${cppHelper('trim')}(String(${a}))`, type: 'text', obj: true };
        case 'contains':
          if (args[0].type === 'list') {
            if (py) return { code: `(${b} in ${a})`, type: 'bool' };
            if (rb) return { code: `${a}.include?(${b})`, type: 'bool' };
            return { code: `${a}.includes(${b})`, type: 'bool' };
          }
          if (args[0].type === 'any' && js) { help('has'); return { code: `__has(${a}, ${b})`, type: 'bool' }; }
          if (py) return { code: `(str(${b}) in str(${a}))`, type: 'bool' };
          if (rb) return { code: `(${a}).to_s.include?((${b}).to_s)`, type: 'bool' };
          if (js) return { code: `String(${a}).includes(String(${b}))`, type: 'bool' };
          return { code: `(String(${a}).indexOf(String(${b})) >= 0)`, type: 'bool' };
        case 'length':
          if (args[0].type === 'list') {
            if (py) return { code: `len(${a})`, type: 'num' };
            return { code: `${a}.length`, type: 'num' };
          }
          if (args[0].type === 'any' && !T.board) {
            // could be a list or text: only known when the program runs
            if (py) return { code: `len(${a} if isinstance(${a}, list) else str(${a}))`, type: 'num' };
            if (rb) return { code: `(${a}.is_a?(Array) ? ${a} : ${a}.to_s).length`, type: 'num' };
            help('len');
            return { code: `__len(${a})`, type: 'num' };
          }
          if (py) return { code: `len(str(${a}))`, type: 'num' };
          if (rb) return { code: `(${a}).to_s.length`, type: 'num' };
          if (js) return { code: `String(${a}).length`, type: 'num' };
          return { code: `String(${a}).length()`, type: 'num' };
        // part("Hello", 1, 3) -> "ell"      (from position 1, 3 letters)
        case 'part':
          if (py) return { code: `str(${a})[${b}:(${b}) + (${x})]`, type: 'text' };
          if (rb) return { code: `((${a}).to_s[${b}, ${x}] || "")`, type: 'text' };
          if (js) return { code: `String(${a}).substr(${b}, ${x})`, type: 'text' };
          return { code: `String(${a}).substring(${b}, (${b}) + (${x}))`, type: 'text', obj: true };
        // sign(x) -> -1, 0 or 1
        case 'sign':
          if (py) return { code: `((${a} > 0) - (${a} < 0))`, type: 'num' };
          if (rb) return { code: `((${a}) <=> 0)`, type: 'num' };
          if (js) return { code: `Math.sign(${a})`, type: 'num' };
          return { code: `(((${a}) > 0) - ((${a}) < 0))`, type: 'num' };
        // saved("best", 0) -> what 'save' stored, or the default      (#html)
        case 'saved':
          htmlOnly("'saved'", e.line); usesStore = true;
          return { code: `__saved(${a}, ${b})`, type: args[1].type === 'list' ? 'list' : 'any' };
        // 3D (#html): block3d(x, y, z, w, h, d, "#color") -> id      lamp3d(x, y, z, "#color", power, range) -> id
        case 'block3d':
        case 'ball3d':
        case 'cyl3d':
        case 'lamp3d':
        case 'put3d':
        case 'group3d':
          gameOnly(`'${e.name}'`, e.line);
          uses3d = true;
          return { code: `__${e.name}(${c.join(', ')})`, type: 'num' };
        case 'crisp':
          gameOnly(`'${e.name}'`, e.line);
          return { code: `__crisp(${c.join(', ')})`, type: 'num' };
        case 'mousedx':
        case 'mousedy':
        case 'locked3d':
        case 'clicked3d':
        case 'hot3d':
        case 'sky3d':
          gameOnly(`'${e.name}'`, e.line);
          uses3d = true;
          return { code: `__${e.name}(${c.join(', ')})`, type: 'num' };
        // where a point in the 3D world lands on the 2D HUD layer
        case 'screenx3d':
        case 'screeny3d':
          gameOnly(`'${e.name}'`, e.line);
          uses3d = true;
          return { code: `__${e.name}(${c.join(', ')})`, type: 'num' };
        case 'onscreen3d':
          gameOnly(`'${e.name}'`, e.line);
          uses3d = true;
          return { code: `__onscreen3d(${c.join(', ')})`, type: 'bool' };
        // maths for 3D: angles in tenths of a degree, results in thousandths (sin3(900) is 1000)
        case 'sin3':
        case 'cos3':
        case 'atan2':
          if (!js) throw new VoltError(`'${e.name}' only works in #html and #js programs`, e.line);
          help('math3');
          return { code: `__${e.name.replace(/3$/, '')}3(${c.join(', ')})`, type: 'num' };
        // touchscreen() -> true on phones and tablets      (#html)
        case 'touchscreen':
          gameOnly("'touchscreen'", e.line);
          return { code: '__touchscreen()', type: 'bool' };
        // held("left") -> true while the key is down      (#html)
        case 'held':
          gameOnly("'held'", e.line);
          return { code: `__held(${a})`, type: 'bool' };
        // dist(x1, y1, x2, y2) -> straight-line distance, rounded down
        case 'dist': {
          const sq = `((${a}) - (${x})) * ((${a}) - (${x})) + ((${b}) - (${d})) * ((${b}) - (${d}))`;
          if (py) return { code: `int((${sq}) ** 0.5)`, type: 'num' };
          if (rb) return { code: `Math.sqrt(${sq}).to_i`, type: 'num' };
          if (js) return { code: `Math.trunc(Math.sqrt(${sq}))`, type: 'num' };
          return { code: `(long)sqrt((double)(${sq}))`, type: 'num' };
        }
        // lerp(from, to, percent) -> a point percent% (0-100) of the way from 'from' to 'to'
        case 'lerp': {
          if (py) return { code: `(${a} + (${b} - (${a})) * (${x}) // 100)`, type: 'num' };
          if (rb) return { code: `(${a} + (${b} - (${a})) * (${x}) / 100)`, type: 'num' };
          if (js) return { code: `Math.trunc(${a} + (${b} - (${a})) * (${x}) / 100)`, type: 'num' };
          return { code: `(${a} + (${b} - (${a})) * (${x}) / 100)`, type: 'num' };
        }
        // overlaps(ax, ay, aw, ah, bx, by, bw, bh) -> true if the two boxes touch
        case 'overlaps': {
          const [ax, ay, aw, ah, bx, by, bw, bh] = c;
          const cond = `(${ax}) < (${bx}) + (${bw}) and (${ax}) + (${aw}) > (${bx}) and (${ay}) < (${by}) + (${bh}) and (${ay}) + (${ah}) > (${by})`;
          if (py) return { code: `(${cond})`, type: 'bool' };
          const jsCond = cond.replace(/\band\b/g, '&&');
          return { code: `(${jsCond})`, type: 'bool' };
        }
        // sqrt(x) -> square root, rounded down
        case 'sqrt':
          if (py) { usesMath = true; return { code: `int(math.sqrt(${a}))`, type: 'num' }; }
          if (rb) return { code: `Math.sqrt(${a}).to_i`, type: 'num' };
          if (js) return { code: `Math.trunc(Math.sqrt(${a}))`, type: 'num' };
          return { code: `(long)sqrt((double)(${a}))`, type: 'num' };
        // pow(base, exponent) -> base to the power of exponent, rounded down
        case 'pow':
          if (py) return { code: `int((${a}) ** (${b}))`, type: 'num' };
          if (rb) return { code: `((${a}) ** (${b})).to_i`, type: 'num' };
          if (js) return { code: `Math.trunc(Math.pow(${a}, ${b}))`, type: 'num' };
          return { code: `(long)pow((double)(${a}), (double)(${b}))`, type: 'num' };
        // sin(degrees) / cos(degrees) -> sine/cosine of an angle given in degrees.
        // Needs real decimals, so (for now) it's scripts/web only, not boards.
        case 'sin':
          if (T.board) throw new VoltError("'sin' needs decimals, which boards (#c++, #micropython) don't support yet", e.line);
          if (py) { usesMath = true; return { code: `math.sin((${a}) * math.pi / 180)`, type: 'float' }; }
          if (rb) return { code: `Math.sin((${a}) * Math::PI / 180)`, type: 'float' };
          return { code: `Math.sin((${a}) * Math.PI / 180)`, type: 'float' };
        case 'cos':
          if (T.board) throw new VoltError("'cos' needs decimals, which boards (#c++, #micropython) don't support yet", e.line);
          if (py) { usesMath = true; return { code: `math.cos((${a}) * math.pi / 180)`, type: 'float' }; }
          if (rb) return { code: `Math.cos((${a}) * Math::PI / 180)`, type: 'float' };
          return { code: `Math.cos((${a}) * Math.PI / 180)`, type: 'float' };
        // join(list, separator) -> list items glued into one piece of text
        case 'join':
          listsOk(e.line);
          if (py) return { code: `str(${b}).join(str(__j) for __j in ${a})`, type: 'text' };
          return { code: `(${a}).join(${b})`, type: 'text' };
        // split(text, separator) -> a list of the pieces between each separator
        case 'split':
          listsOk(e.line);
          if (py) return { code: `str(${a}).split(str(${b}))`, type: 'list' };
          if (rb) return { code: `(${a}).to_s.split(${b})`, type: 'list' };
          return { code: `String(${a}).split(${b})`, type: 'list' };
        // readFile(path) -> the file's contents as text      (#js run with Node)
        case 'readFile':
          nodeOnly("'readFile'", e.line);
          help('fs');
          return { code: `__fs.readFileSync(${a}, 'utf8')`, type: 'text' };
        // writeFile(path, text) -> saves text to a file, true if it worked      (#js run with Node)
        case 'writeFile':
          nodeOnly("'writeFile'", e.line);
          help('fs');
          help('writeFile');
          return { code: `__writeFile(${a}, ${b})`, type: 'bool' };
        // envVar(name) -> an environment variable's value, or "" if it isn't set      (#js run with Node)
        case 'envVar':
          nodeOnly("'envVar'", e.line);
          return { code: `(process.env[${a}] || "")`, type: 'text' };
        // fetchText(url) -> downloads a URL and returns its text      (#js and #html)
        case 'clock':
          jsOnly("'clock'", e.line);
          return { code: `new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })`, type: 'text' };
        case 'secondsUntil':
          jsOnly("'secondsUntil'", e.line);
          return { code: `Math.max(0, Math.floor((new Date(String(${a}).trim().replace(' ', 'T')) - Date.now()) / 1000) || 0)`, type: 'num' };
        case 'currentPage':
          htmlOnly("'currentPage'", e.line); usesWeb = true;
          return { code: `(__curPage ? __curPage.name : '')`, type: 'text' };
        case 'fetchText':
          jsOnly("'fetchText'", e.line);
          return { code: `(await (await fetch(${a})).text())`, type: 'text' };
        // a small backend server (#js, run with Node) - see 'when request' above
        case 'serve':
          nodeOnly("'serve'", e.line);
          help('server');
          return { code: `__serve(${a})`, type: 'num' };
        case 'requestMethod':
          nodeOnly("'requestMethod'", e.line);
          help('server');
          return { code: '__requestMethod()', type: 'text' };
        case 'requestPath':
          nodeOnly("'requestPath'", e.line);
          help('server');
          return { code: '__requestPath()', type: 'text' };
        case 'requestBody':
          nodeOnly("'requestBody'", e.line);
          help('server');
          return { code: '__requestBody()', type: 'text' };
        case 'requestQuery':
          nodeOnly("'requestQuery'", e.line);
          help('server');
          return { code: `__requestQuery(${a})`, type: 'text' };
        case 'requestParam':
          nodeOnly("'requestParam'", e.line);
          help('server');
          return { code: `__requestParam(${a})`, type: 'text' };
        case 'respondJson':
          nodeOnly("'respondJson'", e.line);
          help('server');
          return { code: `__respondJson(${a})`, type: 'num' };
        case 'respondText':
          nodeOnly("'respondText'", e.line);
          help('server');
          return { code: `__respondText(${a})`, type: 'num' };
        case 'respondStatus':
          nodeOnly("'respondStatus'", e.line);
          help('server');
          return { code: `__respondStatus(${a})`, type: 'num' };
        // JSON (#js and #html) - for talking to a backend, or reading a database row
        case 'jsonEncode':
          jsOnly("'jsonEncode'", e.line);
          return { code: `JSON.stringify(${a})`, type: 'text' };
        case 'jsonGet':
          jsOnly("'jsonGet'", e.line);
          help('jsonHelpers');
          return { code: `__jsonGet(${a}, ${b})`, type: 'text' };
        case 'jsonGetList':
          jsOnly("'jsonGetList'", e.line);
          help('jsonHelpers');
          return { code: `__jsonGetList(${a}, ${b})`, type: 'list' };
        case 'jsonAt':
          jsOnly("'jsonAt'", e.line);
          help('jsonHelpers');
          return { code: `__jsonAt(${a}, ${b})`, type: 'text' };
        case 'jsonLength':
          jsOnly("'jsonLength'", e.line);
          help('jsonHelpers');
          return { code: `__jsonLength(${a})`, type: 'num' };
        // a database for a #js backend - see dbOpen/dbRun/dbQuery above
        case 'dbOpen':
          nodeOnly("'dbOpen'", e.line);
          help('db');
          return { code: `__dbOpen(${a})`, type: 'num' };
        case 'dbRun':
          nodeOnly("'dbRun'", e.line);
          help('db');
          return { code: `(await __dbRun(${a}, ${b}, ${x}))`, type: 'bool' };
        case 'dbQuery':
          nodeOnly("'dbQuery'", e.line);
          help('db');
          return { code: `(await __dbQuery(${a}, ${b}, ${x}))`, type: 'text' };
      }
    }

    const fn = funcs.get(e.name);
    if (!fn) {
      if (pins.has(e.name) || lookupVar(e.name)) {
        throw new VoltError(`'${e.name}' is not a function`, e.line);
      }
      {
        const guess = closestName(e.name, [...funcs.keys(), ...Object.keys(BUILTINS)]);
        throw new VoltError(guess
          ? `Unknown function '${e.name}'. Did you mean '${guess}'?`
          : `Unknown function '${e.name}'. Make it with 'fn ${e.name}(...) { }'`, e.line);
      }
    }
    if (args.length !== fn.params.length) {
      throw new VoltError(`'${e.name}' needs ${fn.params.length} value${fn.params.length === 1 ? '' : 's'}, got ${args.length}`, e.line);
    }
    if (cpp) {
      args.forEach((a, i) => {
        if (a.type === 'text') throw new VoltError("In #c++, functions can only be given numbers, not text", e.args[i].line);
      });
    }
    const call = `${e.name}(${args.map((a) => bare(a.code)).join(', ')})`;
    if (js) return { code: `(await ${call})`, type: 'any' };
    return { code: call, type: cpp ? 'num' : 'any' };
  }

  // ---------- pin output (boards) ----------
  function genSetPin(p, valueCode, depth) {
    const pd = pad(depth);
    const n = p.name;
    switch (p.mode) {
      case 'output':
        return [micro ? `${pd}${n}.value(1 if ${valueCode} else 0)` : `${pd}digitalWrite(${n}, (${valueCode}) ? HIGH : LOW);`];
      case 'pwm':
        return micro
          ? [`${pd}${levelVar(n)} = ${clamp(valueCode, 0, 100)}`, `${pd}${n}.duty_u16(${levelVar(n)} * 65535 // 100)`]
          : [`${pd}${levelVar(n)} = ${clamp(valueCode, 0, 100)};`, `${pd}analogWrite(${n}, ${levelVar(n)} * 255 / 100);`];
      case 'servo':
        return micro
          ? [`${pd}${angleVar(n)} = ${clamp(valueCode, 0, 180)}`, `${pd}${n}.duty_ns(500000 + ${angleVar(n)} * 2000000 // 180)`]
          : [`${pd}${angleVar(n)} = ${clamp(valueCode, 0, 180)};`, `${pd}${servoObj(n)}.write(${angleVar(n)});`];
    }
    throw new Error('Compiler bug: genSetPin');
  }

  // ---------- statements ----------
  // Block syntax for each language
  const open = (depth, header) => {
    if (py) return `${pad(depth)}${header}:`;
    if (rb) return `${pad(depth)}${header}`;
    return `${pad(depth)}${header} {`;
  };
  const close = (depth) => (py ? [] : [`${pad(depth)}${rb ? 'end' : '}'}`]);

  // () => ({ l: {locals declared so far}, g: {top-level variables} }) -
  // only names already declared at this point, so reading them can't hit
  // a not-yet-initialised `let`.
  function dbgVars() {
    const g = [...scopes[0].keys()].map((n) => `${n}: ${n}`);
    const l = []; const seen = new Set();
    for (let i = scopes.length - 1; i >= 1; i--) for (const n of scopes[i].keys()) if (!seen.has(n)) { seen.add(n); l.push(`${n}: ${n}`); }
    return `() => ({ l: { ${l.join(', ')} }, g: { ${g.join(', ')} } })`;
  }
  function genBlock(stmts, depth, params = [], paramType = null) {
    scopes.push(new Map(params.map((p) => [p, paramType || (cpp ? 'num' : 'any')])));
    const out = [];
    for (const s of stmts) {
      if (dbg && s.line) { const [f, ln] = where(s.line); out.push(`${pad(depth)}await __dbg(${JSON.stringify(f)}, ${ln}, ${dbgVars()});`); }
      out.push(...genStmt(s, depth));
    }
    scopes.pop();
    if (py && out.length === 0) out.push(`${pad(depth)}pass`);
    return out;
  }

  function genLoopBlock(stmts, depth) {
    loopDepth++;
    const out = genBlock(stmts, depth);
    loopDepth--;
    return out;
  }

  function checkAssignType(name, varType, valueType, line) {
    if (varType === 'any' || valueType === 'any') return;
    if ((varType === 'list') !== (valueType === 'list')) {
      throw new VoltError(varType === 'list' ? `'${name}' is a list, so it can only be given another list` : `'${name}' isn't a list, so it can't be given one. Make a new variable for the list`, line);
    }
    const isText = (t) => t === 'text';
    if (isText(varType) !== isText(valueType)) {
      throw new VoltError(varType === 'text'
        ? `'${name}' holds text, so it can't be given a number. Use text(...) to turn the number into text`
        : `'${name}' holds a number, so it can't be given text. Use number(...) to turn text into a number`, line);
    }
  }

  function genStmt(s, depth) {
    const p = pad(depth);

    switch (s.kind) {
      case 'Let': {
        const value = genExpr(s.value);
        const code = bare(value.code);
        if (s.topLevel) {
          // already declared in pass 1
          checkAssignType(s.name, scopes[0].get(s.name), value.type, s.line);
          return [`${p}${global(s.name)} = ${code}${END}`];
        }
        checkName(s.name, s.line, scopes.length > 1 ? 'local' : false);
        const type = value.type === 'bool' ? 'num' : value.type;
        scopes[scopes.length - 1].set(s.name, type);
        if (cpp) return [`${p}${type === 'text' ? 'String' : 'long'} ${s.name} = ${code};`];
        if (js) return [`${p}let ${s.name} = ${code};`];
        return [`${p}${s.name} = ${code}`];
      }

      case 'Assign': {
        if (pins.has(s.name)) throw new VoltError(`Can't change pin '${s.name}' with '='. Use set, on, off or toggle`, s.line);
        if (funcs.has(s.name)) throw new VoltError(`Can't change function '${s.name}' with '='`, s.line);
        const v = lookupVar(s.name);
        if (!v) {
          const guess = closestName(s.name, allVarNames());
          throw new VoltError(guess
            ? `Unknown variable '${s.name}'. Did you mean '${guess}'?`
            : `Unknown variable '${s.name}'. Did you mean 'let ${s.name} = ...'?`, s.line);
        }
        const value = genExpr(s.value);
        checkAssignType(s.name, v.type, value.type, s.line);
        return [`${p}${v.top ? global(s.name) : s.name} = ${bare(value.code)}${END}`];
      }

      case 'Write': {
        if (s.action !== 'off' && pins.has(s.pin) && pins.get(s.pin).mode === 'stepper') {
          throw new VoltError(`'${s.action}' doesn't work on a stepper. Use turn ${s.pin} 90, step ${s.pin} 100 or set ${s.pin} to 180`, s.line);
        }
        const pin = getPin(s.pin, s.line, s.action === 'off' ? ['output', 'pwm', 'stepper'] : ['output', 'pwm'], `'${s.action}'`);
        if (pin.mode === 'stepper') {
          // Switch the coils off so the motor and driver don't get warm while resting
          return [micro ? `${p}_stepper_off(${s.pin})` : `${p}__stepper_off(${s.pin});`];
        }
        if (pin.mode === 'pwm') {
          const v = { on: '100', off: '0' }[s.action]
            || (micro ? `(0 if ${levelVar(pin.name)} else 100)` : `(${levelVar(pin.name)} ? 0 : 100)`);
          return genSetPin(pin, v, depth);
        }
        if (micro) {
          if (s.action === 'on') return [`${p}${s.pin}.value(1)`];
          if (s.action === 'off') return [`${p}${s.pin}.value(0)`];
          return [`${p}${s.pin}.value(not ${s.pin}.value())`];
        }
        if (s.action === 'on') return [`${p}digitalWrite(${s.pin}, HIGH);`];
        if (s.action === 'off') return [`${p}digitalWrite(${s.pin}, LOW);`];
        return [`${p}digitalWrite(${s.pin}, !digitalRead(${s.pin}));`];
      }

      case 'Set': {
        const pin = getPin(s.pin, s.line, ['output', 'pwm', 'servo', 'stepper'], "'set'");
        if (pin.mode === 'stepper') {
          // Go to an exact angle, the short way round
          const target = bare(genNumber(s.value, "'set'"));
          const n = s.pin;
          if (micro) return [`${p}${posVar(n)} = _stepper_to(${n}, ${posVar(n)}, ${rpmVar(n)}, ${target})`];
          return [`${p}__stepper_to(${n}, ${posVar(n)}, ${rpmVar(n)}, ${target});`];
        }
        return genSetPin(pin, bare(genNumber(s.value, "'set'")), depth);
      }

      case 'SetSpeed': {
        getPin(s.pin, s.line, ['stepper'], "'set … speed'");
        const v = bare(genNumber(s.value, "'speed'"));
        // 28BYJ-48 motors stall above about 15 turns per minute
        return [`${p}${rpmVar(s.pin)} = ${clamp(v, 1, 15)}${END}`];
      }

      case 'Step':
      case 'Turn': {
        getPin(s.pin, s.line, ['stepper'], `'${s.kind.toLowerCase()}'`);
        const v = bare(genNumber(s.value, `'${s.kind.toLowerCase()}'`));
        const n = s.pin;
        // Volt steps: 2048 per turn. Moved as half-steps (4096 per turn) for smoothness.
        const half = s.kind === 'Step' ? `(${v}) * 2` : (micro ? `round((${v}) * 4096 / 360)` : `__round_div((${v}) * 4096L, 360)`);
        if (micro) return [`${p}${posVar(n)} = _stepper_move(${n}, ${posVar(n)}, ${rpmVar(n)}, ${half})`];
        return [`${p}__stepper_move(${n}, ${posVar(n)}, ${rpmVar(n)}, ${half});`];
      }

      case 'Fade': {
        // Smoothly change brightness in 50 small steps
        const pin = getPin(s.pin, s.line, ['pwm'], "'fade'");
        const n = pin.name;
        const lv = levelVar(n);
        const k = uid++;
        const to = genNumber(s.value, "'fade'");
        const ms = genNumber(s.time, "'fade'");
        if (micro) {
          const [from, goal, step, wait] = [`_from${k}`, `_to${k}`, `_s${k}`, `_ms${k}`];
          return [
            `${p}${from} = ${lv}`,
            `${p}${goal} = ${clamp(to, 0, 100)}`,
            `${p}${wait} = ${ms}`,
            `${p}for ${step} in range(1, 51):`,
            `${pad(depth + 1)}${lv} = ${from} + (${goal} - ${from}) * ${step} // 50`,
            `${pad(depth + 1)}${n}.duty_u16(${lv} * 65535 // 100)`,
            `${pad(depth + 1)}time.sleep_ms(${wait} // 50)`,
          ];
        }
        const [from, goal, step, wait] = [`__from${k}`, `__to${k}`, `__s${k}`, `__ms${k}`];
        return [
          `${p}{`,
          `${p}  long ${from} = ${lv};`,
          `${p}  long ${goal} = ${clamp(to, 0, 100)};`,
          `${p}  long ${wait} = ${ms};`,
          `${p}  for (int ${step} = 1; ${step} <= 50; ${step}++) {`,
          `${p}    ${lv} = ${from} + (${goal} - ${from}) * ${step} / 50;`,
          `${p}    analogWrite(${n}, ${lv} * 255 / 100);`,
          `${p}    delay(${wait} / 50);`,
          `${p}  }`,
          `${p}}`,
        ];
      }

      case 'Tone': {
        if (!s.pin) {
          // tone 440 for 100ms: a beep from the speakers on web pages (doesn't wait)
          if (!html) {
            throw new VoltError(T.board
              ? "On a board, 'tone' needs the buzzer's pin, like: tone buzzer 440 for 200ms"
              : "A 'tone' without a pin only works in #html pages", s.line);
          }
          usesGame = true;
          const f2 = s.toFreq ? bare(genNumber(s.toFreq, "'tone'")) : 'null';
          return [`${p}__beep(${bare(genNumber(s.freq, "'tone'"))}, ${f2}, ${bare(genNumber(s.time, "'tone'"))});`];
        }
        if (s.toFreq) throw new VoltError("Sliding tones ('to') only work in #html pages", s.line);
        getPin(s.pin, s.line, ['output'], "'tone'");
        const freq = genNumber(s.freq, "'tone'");
        const ms = genNumber(s.time, "'tone'");
        const k = uid++;
        if (micro) {
          const pw = `_pw${k}`;
          return [
            `${p}${pw} = PWM(${s.pin}, freq=${freq}, duty_u16=32768)`,
            `${p}time.sleep_ms(${ms})`,
            `${p}${pw}.deinit()`,
            `${p}${s.pin}.init(Pin.OUT)`,
          ];
        }
        return [`${p}{ long __ms${k} = ${ms}; tone(${s.pin}, ${freq}, __ms${k}); delay(__ms${k}); }`];
      }

      case 'Wait': {
        const ms = bare(genNumber(s.time, "'wait'"));
        if (cpp) return [`${p}delay(${ms});`];
        if (micro) return [`${p}time.sleep_ms(${ms})`];
        if (py) return [`${p}time.sleep((${ms}) / 1000)`];
        if (rb) return [`${p}sleep((${ms}) / 1000.0)`];
        return [`${p}await __sleep(${ms});`];
      }

      case 'Print': {
        const printed = genExpr(s.value);
        let value = bare(printed.code);
        if (py && printed.type === 'bool') value = `"true" if ${value} else "false"`;
        if (cpp) { usesSerial = true; return [`${p}Serial.println(${value});`]; }
        if (micro) return [`${p}print(${value})`];
        if (py) return [`${p}print(${value}, flush=True)`];
        if (rb) return [`${p}puts(${value})`];
        if (html) return [`${p}__print(${value});`];
        return [`${p}console.log(${value});`];
      }

      case 'Show': {
        if (!html) return genStmt({ kind: 'Print', value: s.value, line: s.line }, depth);
        return [`${p}__show(${bare(genExpr(s.value).code)});`];
      }

      case 'Clear': {
        if (T.board) throw new VoltError("'clear' doesn't work on boards. It's for scripts and #html pages", s.line);
        if (html) return [`${p}__clear();`];
        if (py) return [`${p}print("\\x1b[2J\\x1b[H", end="", flush=True)`];
        if (rb) return [`${p}print("\\e[2J\\e[H")`];
        return [`${p}process.stdout.write("\\x1b[2J\\x1b[H");`];
      }

      case 'Stop': {
        if (cpp) return [`${p}while (true) { delay(1000); }   // stop`];
        if (py) return [`${p}raise SystemExit`];
        if (rb) return [`${p}exit`];
        if (html) return [`${p}__stop();`];
        return [`${p}process.exit(0);`];
      }

      case 'For': {
        const k = uid++;
        const a = bare(genNumber(s.start, "'for'"));
        const b = bare(genNumber(s.end, "'for'"));
        const v = s.name;
        scopes.push(new Map());
        checkName(v, s.line, 'local');
        scopes.pop();
        loopDepth++;
        const bodyLines = genBlock(s.body, depth + 1, [v], 'num');
        loopDepth--;
        // (genBlock gives parameters the type 'any' in scripts; a counter is always a number)
        if (cpp) {
          const [A, B, S] = [`__a${k}`, `__b${k}`, `__s${k}`];
          return [
            `${p}{`,
            `${p}  long ${A} = ${a}, ${B} = ${b}, ${S} = ${A} <= ${B} ? 1 : -1;`,
            `${p}  for (long ${v} = ${A}; ${S} > 0 ? ${v} <= ${B} : ${v} >= ${B}; ${v} += ${S}) {`,
            ...bodyLines.map((l) => `  ${l}`),
            `${p}  }`,
            `${p}}`,
          ];
        }
        if (py) {
          const [A, B] = [`_a${k}`, `_b${k}`];
          return [
            `${p}${A}, ${B} = ${a}, ${b}`,
            `${p}for ${v} in (range(${A}, ${B} + 1) if ${A} <= ${B} else range(${A}, ${B} - 1, -1)):`,
            ...bodyLines,
          ];
        }
        if (rb) {
          const [A, B] = [`_a${k}`, `_b${k}`];
          return [
            `${p}${A}, ${B} = ${a}, ${b}`,
            `${p}${A}.step(${B}, ${A} <= ${B} ? 1 : -1).each do |${v}|`,
            ...bodyLines,
            `${p}end`,
          ];
        }
        const [A, B, S] = [`__a${k}`, `__b${k}`, `__s${k}`];
        return [
          `${p}for (let ${A} = ${a}, ${B} = ${b}, ${S} = ${A} <= ${B} ? 1 : -1, ${v} = ${A}; ${S} > 0 ? ${v} <= ${B} : ${v} >= ${B}; ${v} += ${S}) {`,
          ...bodyLines,
          `${p}}`,
        ];
      }

      case 'Title':
      case 'Html': {
        htmlOnly(`'${s.kind.toLowerCase()}'`, s.line);
        return [`${p}__${s.kind.toLowerCase()}(${bare(genExpr(s.value).code)});`];
      }

      case 'WhenKey': {
        if (!html) {
          throw new VoltError(T.board
            ? "'when key' is for #html pages. On a board, use a button: pin button = 2 input, then when button pressed { }"
            : "'when key' only works in #html pages. Scripts read the keyboard one line at a time with ask", s.line);
        }
        if (!s.key.trim()) throw new VoltError('Put a key name in the quotes, like "k", "space" or "up"', s.line);
        const saved = loopDepth;
        loopDepth = 0;
        const body = genBlock(s.body, depth + 1);
        loopDepth = saved;
        return [`${p}__onKey(${strLit(s.key)}, async () => {`, ...body, `${p}});`];
      }

      // when request "GET /todos/:id" { ... }      (#js backend, run with Node)
      // registers a route; call serve(port) once (usually last) to start listening.
      // Inside the block: requestMethod()/requestPath()/requestBody(), requestQuery(name)/
      // requestParam(name) for ?query= and :path params, and respondJson(v)/respondText(v)/
      // respondStatus(code) to answer - the response is sent automatically if the block
      // finishes without responding (an empty 200), or a 500 if it throws.
      case 'WhenRequest': {
        nodeOnly("'when request'", s.line);
        help('server');
        const saved = loopDepth;
        loopDepth = 0;
        const body = genBlock(s.body, depth + 1);
        loopDepth = saved;
        return [`${p}__addRoute(${strLit(s.method)}, ${strLit(s.path)}, async () => {`, ...body, `${p}});`];
      }

      // ---- website building (#html) ----
      case 'Page': {
        htmlOnly("'page'", s.line); usesWeb = true; usesPages = true;
        const body = genBlock(s.body, depth + 1);
        return [`${p}__page(${bare(genExpr(s.name).code)}, async () => {`, ...body, `${p}});`];
      }
      case 'Go':
        htmlOnly("'go'", s.line); usesWeb = true;
        return [`${p}__go(${bare(genExpr(s.target).code)});`];
      case 'Tell':
        htmlOnly("'tell'", s.line); usesWeb = true;
        return [`${p}await __confirm(${bare(genExpr(s.value).code)}, true);`];
      case 'Heading':
        htmlOnly("'heading'", s.line); usesWeb = true;
        return [`${p}__heading(${bare(genExpr(s.value).code)});`];
      case 'Menu':
        htmlOnly("'menu'", s.line); usesWeb = true;
        return [`${p}__menu([${s.items.map((e) => bare(genExpr(e).code)).join(', ')}]);`];
      case 'Theme':
        htmlOnly("'theme'", s.line); usesWeb = true;
        return [`${p}__theme(${s.colors.map((e) => bare(genExpr(e).code)).join(', ')});`];
      case 'Picture': {
        htmlOnly("'picture'", s.line); usesWeb = true;
        if (s.src) {
          // the name is only known while the page runs, so every picture file named
          // anywhere in the program (in quotes) is packed in and looked up by name
          usesPicTable = true;
          const alt = s.alt ? bare(genExpr(s.alt).code) : 'null';
          return [`${p}__pic(${bare(genExpr(s.src).code)}, ${alt});`];
        }
        const src = /^(https?:|data:)/i.test(s.file) ? s.file : embedFile(s.file, s.line, MIME, 'a picture', '.png, .jpg, .gif, .webp or .svg');
        const alt = s.alt ? bare(genExpr(s.alt).code) : strLit(s.file.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '));
        return [`${p}__picture(${strLit(src)}, ${alt});`];
      }
      case 'WebBox': {
        htmlOnly(`'${s.box}'`, s.line); usesWeb = true;
        const body = genBlock(s.body, depth + 1);
        return [`${p}await __wbox(${strLit(s.box)}, async () => {`, ...body, `${p}}${s.cols ? `, ${s.cols}` : ''});`];
      }
      case 'Field': case 'Checkbox': case 'Choose': case 'Slider': {
        const word = { Field: 'field', Checkbox: 'checkbox', Choose: 'choose', Slider: 'slider' }[s.kind];
        htmlOnly(`'${word}'`, s.line); usesWeb = true;
        const v = lookupVar(s.name);
        if (!v) {
          const example = s.kind === 'Checkbox' ? 'false' : s.kind === 'Slider' ? '0' : '""';
          throw new VoltError(`'${word} ${s.name}' needs a variable to keep the answer in. Make it first with: let ${s.name} = ${example}`, s.line);
        }
        if (pins.has(s.name) || funcs.has(s.name)) throw new VoltError(`'${s.name}' isn't a variable`, s.line);
        const ref = v.top ? global(s.name) : s.name;
        const isNum = v.type === 'num' || v.type === 'bool';
        if ((s.kind === 'Choose') && isNum) throw new VoltError(`'choose ${s.name}' keeps the chosen text, so '${s.name}' must hold text - like: let ${s.name} = ""`, s.line);
        if (s.kind === 'Slider' && v.type === 'text') throw new VoltError(`'slider ${s.name}' keeps a number, so '${s.name}' must hold a number - like: let ${s.name} = 0`, s.line);
        const get = `() => ${ref}`;
        const set = `(__v) => { ${ref} = __v; }`;
        const label = bare(genExpr(s.label).code);
        const onChange = s.body ? [`async () => {`, ...genBlock(s.body, depth + 1), `${p}}`] : ['null'];
        const tail = onChange.length === 1 ? `${onChange[0]});` : null;
        let head;
        if (s.kind === 'Field') head = `__field(${label}, ${get}, ${set}, ${strLit(isNum ? 'number' : (s.style || 'text'))}, `;
        else if (s.kind === 'Checkbox') head = `__checkbox(${label}, ${get}, ${set}, `;
        else if (s.kind === 'Choose') head = `__choose(${label}, ${bare(genExpr(s.options).code)}, ${get}, ${set}, `;
        else head = `__slider(${label}, ${bare(genNumber(s.lo, "'from'"))}, ${bare(genNumber(s.hi, "'to'"))}, ${get}, ${set}, `;
        if (tail) return [`${p}${head}${tail}`];
        return [`${p}${head}${onChange[0]}`, ...onChange.slice(1, -1), `${onChange[onChange.length - 1]});`];
      }

      case 'Button': {
        htmlOnly("'button'", s.line);
        const label = bare(genExpr(s.label).code);
        const saved = loopDepth;
        loopDepth = 0;
        const body = genBlock(s.body, depth + 1);
        loopDepth = saved;
        return [`${p}__button(${label}, async () => {`, ...body, `${p}});`];
      }

      case 'If': {
        // else-if chains become elif / elsif / else if
        const out = [];
        let node = s;
        let first = true;
        while (node) {
          const cond = genCond(node.cond);
          if (first) out.push(open(depth, py || rb ? `if ${cond}` : `if (${cond})`));
          else if (py) out.push(`${p}elif ${cond}:`);
          else if (rb) out.push(`${p}elsif ${cond}`);
          else out.push(`${p}} else if (${cond}) {`);
          out.push(...genBlock(node.then, depth + 1));
          first = false;
          const other = node.otherwise;
          if (other && other.length === 1 && other[0].kind === 'If') {
            node = other[0];
          } else {
            if (other) {
              out.push(py ? `${p}else:` : rb ? `${p}else` : `${p}} else {`);
              out.push(...genBlock(other, depth + 1));
            }
            node = null;
          }
        }
        out.push(...close(depth));
        return out;
      }

      case 'Repeat': {
        const n = bare(genNumber(s.count, "'repeat'"));
        const i = hidden(`i${uid++}`);
        let header;
        if (cpp) header = `${p}for (long ${i} = 0; ${i} < ${n}; ${i}++) {`;
        else if (js) header = `${p}for (let ${i} = 0; ${i} < ${n}; ${i}++) {`;
        else if (py) header = `${p}for ${i} in range(${n}):`;
        else header = `${p}(${n}).times do`;
        return [header, ...genLoopBlock(s.body, depth + 1), ...close(depth)];
      }

      case 'While': {
        const cond = genCond(s.cond);
        return [open(depth, py || rb ? `while ${cond}` : `while (${cond})`), ...genLoopBlock(s.body, depth + 1), ...close(depth)];
      }

      case 'Break':
        if (loopDepth === 0) throw new VoltError("'break' only works inside 'repeat' or 'while'", s.line);
        return [`${p}break${END}`];

      case 'Return': {
        if (!inFunction) throw new VoltError("'return' only works inside a function (fn)", s.line);
        const value = s.value ? genExpr(s.value) : { code: '0', type: 'num' };
        if (cpp && value.type === 'text') throw new VoltError('In #c++, functions can only return numbers, not text', s.line);
        return [`${p}return ${bare(value.code)}${END}`];
      }

      case 'CallStmt': {
        const call = genCall(s.call).code;
        return [`${p}${js ? `await ${bare(call).replace(/^await /, '')}` : call}${END}`];
      }

      case 'Forever':
        usesForever = true;
        return [`${p}${CMT} forever (line ${s.line})`, ...genBlock(s.body, depth)];

      case 'Every': {
        // A timer checked on every pass of the main loop, so several can run side by side
        const t = hidden(`every${uid++}`);
        if (cpp) {
          globals.push(`unsigned long ${t} = 0;`);
          return [
            `${p}// every ${s.ms}ms (line ${s.line})`,
            open(depth, `if (millis() - ${t} >= ${s.ms}UL)`),
            `${pad(depth + 1)}${t} = millis();`,
            ...genBlock(s.body, depth + 1),
            ...close(depth),
          ];
        }
        if (micro) {
          globals.push(`${t} = 0`);
          return [
            `${p}# every ${s.ms}ms (line ${s.line})`,
            open(depth, `if time.ticks_diff(time.ticks_ms(), ${t}) >= ${s.ms}`),
            `${pad(depth + 1)}${t} = time.ticks_ms()`,
            ...genBlock(s.body, depth + 1),
          ];
        }
        if (js) {
          globals.push(`let ${t} = 0;`);
          return [
            `${p}// every ${s.ms}ms (line ${s.line})`,
            open(depth, `if (Date.now() - ${t} >= ${s.ms})`),
            `${pad(depth + 1)}${t} = Date.now();`,
            ...genBlock(s.body, depth + 1),
            ...close(depth),
          ];
        }
        help('ms');
        const g = global(t);
        globals.push(`${g} = -1000000`);
        return [
          `${p}# every ${s.ms}ms (line ${s.line})`,
          open(depth, `if _ms() - ${g} >= ${s.ms}`),
          `${pad(depth + 1)}${g} = _ms()`,
          ...genBlock(s.body, depth + 1),
          ...close(depth),
        ];
      }

      case 'When': {
        // Debounced button: the reading must stay the same for 30ms before we trust it
        getPin(s.pin, s.line, ['input'], "'when ... pressed'");
        const n = uid++;
        const lastRaw = hidden(`lastRaw${n}`);
        const stable = hidden(`stable${n}`);
        const changedAt = hidden(`changedAt${n}`);
        const p1 = pad(depth + 1);
        const p2 = pad(depth + 2);

        if (micro) {
          const raw = hidden(`raw${n}`);
          globals.push(`${lastRaw} = False`, `${stable} = False`, `${changedAt} = 0`);
          return [
            `${p}# when ${s.pin} pressed (line ${s.line})`,
            `${p}${raw} = (${s.pin}.value() == 0)`,
            `${p}if ${raw} != ${lastRaw}:`,
            `${p1}${lastRaw} = ${raw}`,
            `${p1}${changedAt} = time.ticks_ms()`,
            `${p}if time.ticks_diff(time.ticks_ms(), ${changedAt}) > 30 and ${raw} != ${stable}:`,
            `${p1}${stable} = ${raw}`,
            `${p1}if ${stable}:`,
            ...genBlock(s.body, depth + 2),
          ];
        }

        globals.push(`bool ${lastRaw} = false;`, `bool ${stable} = false;`, `unsigned long ${changedAt} = 0;`);
        return [
          `${p}// when ${s.pin} pressed (line ${s.line})`,
          `${p}{`,
          `${p1}bool raw = (digitalRead(${s.pin}) == LOW);`,
          `${p1}if (raw != ${lastRaw}) { ${lastRaw} = raw; ${changedAt} = millis(); }`,
          `${p1}if (millis() - ${changedAt} > 30 && raw != ${stable}) {`,
          `${p2}${stable} = raw;`,
          `${p2}if (${stable}) {`,
          ...genBlock(s.body, depth + 3),
          `${p2}}`,
          `${p1}}`,
          `${p}}`,
        ];
      }

      // ---------- lists ----------
      case 'IndexAssign': {
        listsOk(s.line);
        const v = lookupVar(s.name);
        if (!v) throw new VoltError(`Unknown list '${s.name}'. Make it first, like: let ${s.name} = []`, s.line);
        if (v.type !== 'list' && v.type !== 'any') throw new VoltError(`'${s.name}' isn't a list, so it can't use [ ]`, s.line);
        const name = v.top ? global(s.name) : s.name;
        const i = bare(genNumber(s.index, 'A list position'));
        return [`${p}${name}[${i}] = ${bare(genExpr(s.value).code)}${END}`];
      }

      case 'ListAdd':
      case 'ListRemove': {
        listsOk(s.line);
        const v = lookupVar(s.list);
        if (!v) throw new VoltError(`Unknown list '${s.list}'. Make it first, like: let ${s.list} = []`, s.line);
        if (v.type !== 'list' && v.type !== 'any') throw new VoltError(`'${s.list}' isn't a list`, s.line);
        const name = v.top ? global(s.list) : s.list;
        if (s.kind === 'ListAdd') {
          const value = bare(genExpr(s.value).code);
          if (py) return [`${p}${name}.append(${value})`];
          return [`${p}${name}.push(${value})${END}`];
        }
        const i = bare(genNumber(s.index, 'A list position'));
        if (py) return [`${p}del ${name}[${i}]`];
        if (rb) return [`${p}${name}.delete_at(${i})`];
        return [`${p}${name}.splice(${i}, 1);`];
      }

      case 'ForEach': {
        listsOk(s.line);
        const list = bare(genExpr(s.list).code);
        scopes.push(new Map());
        checkName(s.name, s.line, 'local');
        scopes.pop();
        loopDepth++;
        const body = genBlock(s.body, depth + 1, [s.name], 'any');
        loopDepth--;
        // (loops over a copy, so removing items inside the loop is safe)
        if (py) return [`${p}for ${s.name} in list(${list}):`, ...body];
        if (rb) return [`${p}(${list}).dup.each do |${s.name}|`, ...body, `${p}end`];
        return [`${p}for (const ${s.name} of [...${list}]) {`, ...body, `${p}}`];
      }

      // ---------- games (#html) ----------
      case 'Canvas':
        gameOnly("'canvas'", s.line);
        return [`${p}__canvas(${bare(genNumber(s.w, "'canvas'"))}, ${bare(genNumber(s.h, "'canvas'"))});`];

      case 'Model3d':
      case 'Image':
      case 'Audio':
      case 'Video':
        return [];  // loaded in pass 1

      case 'Sound': {
        gameOnly("'sound'", s.line);
        if (!audios.has(s.name)) throw new VoltError(`There is no sound called '${s.name}'. Load it first, like: audio ${s.name} = "${s.name}.mp3"`, s.line);
        const vol = s.volume ? `, ${bare(genNumber(s.volume, "'volume'"))}` : '';
        return [`${p}__sound(${s.name}${vol});`];
      }

      case 'Volume':
        gameOnly("'volume'", s.line);
        return [`${p}__volume(${bare(genNumber(s.value, "'volume'"))});`];

      case 'Sprite': {
        const n = (e, what) => bare(genNumber(e, `The sprite's ${what}`));
        return [`${p}${s.name} = __sprite(${s.image}, ${n(s.x, 'x')}, ${n(s.y, 'y')}, ${n(s.w, 'width')}, ${n(s.h, 'height')}, ${n(s.frames, 'frames')});`];
      }

      case 'Draw': {
        gameOnly("'draw'", s.line);
        if (!sprites.has(s.sprite)) {
          if (images.has(s.sprite)) throw new VoltError(`'${s.sprite}' is a whole image. Cut a sprite out of it first: sprite name = ${s.sprite} at x, y size w, h`, s.line);
          throw new VoltError(`There is no sprite called '${s.sprite}'. Make it with: sprite ${s.sprite} = image at x, y size w, h`, s.line);
        }
        const o = s.opts;
        const num = (e, what) => (e ? bare(genNumber(e, what)) : 'null');
        const cond = (e) => (e ? genCond(e) : 'false');
        const args = [
          s.sprite, bare(genNumber(s.x, "'draw'")), bare(genNumber(s.y, "'draw'")),
          num(o.frame, "'frame'"), cond(o.flip), num(o.angle, "'angle'"), num(o.size, "'size'"), num(o.alpha, "'alpha'"), cond(o.flash),
          o.tint ? bare(genExpr(o.tint).code) : 'null', String(!!o.glow), num(o.scale, "'scale'"),
        ];
        while (args.length > 3 && (args[args.length - 1] === 'null' || args[args.length - 1] === 'false')) args.pop();
        return [`${p}__draw(${args.join(', ')});`];
      }

      case 'Paint':
        gameOnly("'paint'", s.line);
        return [`${p}__paint(${bare(genExpr(s.color).code)});`];

      case 'Box': {
        gameOnly("'box'", s.line);
        const n = (e) => bare(genNumber(e, "'box'"));
        const o = s.opts || {};
        const color = s.color ? bare(genExpr(s.color).code) : '"#fff"';
        const args = [n(s.x), n(s.y), n(s.w), n(s.h), color,
          o.round ? n(o.round) : '0', o.edge ? n(o.edge) : '0',
          o.edgecolor ? bare(genExpr(o.edgecolor).code) : 'null'];
        const defaults = [null, null, null, null, null, '0', '0', 'null'];
        while (args.length > 5 && args[args.length - 1] === defaults[args.length - 1]) args.pop();
        return [`${p}__box(${args.join(', ')});`];
      }

      case 'Circle': {
        gameOnly("'circle'", s.line);
        const n = (e) => bare(genNumber(e, "'circle'"));
        const o = s.opts || {};
        return [`${p}__circle(${n(s.x)}, ${n(s.y)}, ${n(s.r)}, ${s.color ? bare(genExpr(s.color).code) : '"#fff"'}, ` +
          `${o.edge ? n(o.edge) : '0'}, ${o.edgecolor ? bare(genExpr(o.edgecolor).code) : 'null'});`];
      }

      case 'Poly': {
        gameOnly("'poly'", s.line);
        const n = (e) => bare(genNumber(e, "'poly'"));
        const o = s.opts || {};
        return [`${p}__poly(${n(s.x)}, ${n(s.y)}, ${n(s.r)}, ${n(s.sides)}, ${s.color ? bare(genExpr(s.color).code) : '"#fff"'}, ` +
          `${o.angle ? n(o.angle) : '0'}, ${o.edge ? n(o.edge) : '0'}, ${o.edgecolor ? bare(genExpr(o.edgecolor).code) : 'null'});`];
      }

      case 'WriteText': {
        gameOnly("'write'", s.line);
        const o = s.opts;
        const args = [
          bare(genExpr(s.value).code), bare(genNumber(s.x, "'write'")), bare(genNumber(s.y, "'write'")),
          o.color ? bare(genExpr(o.color).code) : 'null', o.size ? bare(genNumber(o.size, "'size'")) : '1',
          String(!!o.centered), String(!!o.shadow),
          o.font ? bare(genExpr(o.font).code) : 'null', String(!!o.bold), String(!!o.right),
        ];
        const defaults = [null, null, null, 'null', '1', 'false', 'false', 'null', 'false', 'false'];
        while (args.length > 3 && args[args.length - 1] === defaults[args.length - 1]) args.pop();
        return [`${p}__write(${args.join(', ')});`];
      }

      case 'Cmd3d': {
        gameOnly(`'${s.cmd}'`, s.line);
        uses3d = true;
        const n = (e) => bare(genNumber(e, `'${s.cmd}'`));
        const str = (e) => bare(genExpr(e).code);
        const a = s.args;
        const o = s.opts;
        const opt = (e) => (e ? n(e) : 'null');
        switch (s.cmd) {
          case 'world3d': return [`${p}__world3d(${str(a[0])}, ${opt(o.fog)}, ${opt(o.ambient)}, ${opt(o.fov)}, ${!!o.shadows});`];
          case 'clear3d': return [`${p}__clear3d();`];
          case 'render3d': return [`${p}__render3d();`];
          case 'show3d': return [`${p}__show3d(${n(a[0])}, ${genCond(a[1])});`];
          case 'glow3d': return [`${p}__glow3d(${n(a[0])}, ${str(a[1])});`];
          case 'anim3d': return [`${p}__anim3d(${n(a[0])}, ${str(a[1])});`];
          case 'look3d': return [`${p}__look3d(${n(a[0])}, ${str(a[1])});`];
          case 'burst3d': return [`${p}__burst3d(${n(a[0])}, ${n(a[1])}, ${n(a[2])}, ${str(a[3])}, ${n(a[4])}, ${n(a[5])});`];
          case 'slash3d': return [`${p}__slash3d(${n(a[0])}, ${n(a[1])}, ${n(a[2])}, ${n(a[3])}, ${n(a[4])}, ${str(a[5])});`];
          case 'magic3d': return [`${p}__magic3d(${n(a[0])}, ${n(a[1])}, ${n(a[2])}, ${n(a[3])}, ${str(a[4])}, ${n(a[5])});`];
          case 'shock3d': return [`${p}__shock3d(${n(a[0])}, ${n(a[1])}, ${n(a[2])}, ${n(a[3])}, ${str(a[4])});`];
          case 'shader3d': return [`${p}__shader3d(${n(a[0])}, ${str(a[1])}, ${a[2] ? str(a[2]) : 'null'});`];
          case 'shadercode3d': return [`${p}__shadercode3d(${str(a[0])}, ${str(a[1])});`];
          case 'beam3d': return [`${p}__beam3d(${n(a[0])}, ${n(a[1])}, ${n(a[2])}, ${n(a[3])}, ${n(a[4])}, ${n(a[5])}, ${n(a[6])}, ${str(a[7])});`];
          default: return [`${p}__${s.cmd}(${a.map(n).join(', ')});`];
        }
      }

      case 'Camera':
        gameOnly("'camera'", s.line);
        return [`${p}__camera(${bare(genNumber(s.x, "'camera'"))}, ${bare(genNumber(s.y, "'camera'"))});`];

      case 'Music': {
        gameOnly("'music'", s.line);
        if (!s.melody) return [`${p}__music(null);`];
        const bass = s.bass ? bare(genExpr(s.bass).code) : 'null';
        return [`${p}__music(${bare(genExpr(s.melody).code)}, ${bass}, ${bare(genNumber(s.tempo, "'tempo'"))});`];
      }

      case 'Save':
        htmlOnly("'save'", s.line); usesStore = true;
        return [`${p}__save(${bare(genExpr(s.key).code)}, ${bare(genExpr(s.value).code)});`];

      case 'Touchpad': {
        gameOnly("'touchpad'", s.line);
        const pic = (f) => strLit(embedFile(f, s.line, MIME, 'a picture', '.png, .jpg, .gif, .webp or .svg'));
        const parts = [];
        if (s.art.stick) {
          parts.push(`pad: ${pic(s.art.stick[0])}`);
          if (s.art.stick[1]) parts.push(`nub: ${pic(s.art.stick[1])}`);
        }
        if (s.art.button) parts.push(`button: ${pic(s.art.button[0])}`);
        if (s.art.icons) parts.push(`icons: [${s.art.icons.map(pic).join(', ')}]`);
        const art = parts.length ? `, { ${parts.join(', ')} }` : '';
        return [`${p}__touchpad([${s.keys.map(strLit).join(', ')}]${art});`];
      }

      case 'After': {
        if (!html && !js) {
          throw new VoltError("'after' is for #html games and #js. On a board use a counter with 'every'.", s.line);
        }
        return [
          `${p}// after ${s.ms}ms (line ${s.line})`,
          `${p}setTimeout(() => { if (__stopped) return; (async () => {`,
          ...genBlock(s.body, depth + 1),
          `${p}})().catch(__error); }, ${s.ms});`,
        ];
      }

      case 'EveryFrame': {
        if (!html) {
          throw new VoltError("'every frame' is for #html games. Use a time instead, like: every 20ms { }", s.line);
        }
        usesGame = true;
        const saved = loopDepth;
        loopDepth = 0;
        const body = genBlock(s.body, depth + 1);
        loopDepth = saved;
        return [`${p}// every frame (line ${s.line})`, `${p}__onFrame(async () => {`, ...body, `${p}});`];
      }

      case 'Raw':
        // Volt doesn't check raw code - the language's own compiler or interpreter will
        if (s.code.includes('Serial.')) usesSerial = true;
        return [`${p}${' '.repeat(s.pad || 0)}${s.code}`];

      case 'Pin':
      case 'RawTop':
      case 'Fn':
      case 'TypeDecl':
        return []; // handled separately

      case 'MemberAssign': {
        if (s.target.kind === 'Var' && STYLE_TARGETS[s.target.name]) {
          return genStyleAssign(s, p);
        }
        gameOnly("'.field = ...'", s.line);
        const target = genExpr(s.target);
        const value = genExpr(s.value);
        return [`${p}${target.code}.${s.field} = ${bare(value.code)}${END}`];
      }

      default:
        throw new Error(`Compiler bug: unknown statement ${s.kind}`);
    }
  }

  // ---------- functions ----------
  // Python functions need 'global' to change top-level variables (and pin levels on boards)
  const pyGlobals = () => [
    ...scopes[0].keys(),
    ...[...pins.values()].filter((q) => q.mode === 'pwm').map((q) => levelVar(q.name)),
    ...[...pins.values()].filter((q) => q.mode === 'servo').map((q) => angleVar(q.name)),
    ...[...pins.values()].filter((q) => q.mode === 'stepper').flatMap((q) => [posVar(q.name), rpmVar(q.name)]),
  ];

  const prototypes = [];
  for (const fn of funcs.values()) {
    for (const param of fn.params) {
      checkName(param, fn.line, 'param');
      if (fn.params.filter((x) => x === param).length > 1) {
        throw new VoltError(`'${fn.name}' has two parameters called '${param}'`, fn.line);
      }
    }
    inFunction = true;
    const bodyLines = genBlock(fn.body, 1, fn.params);
    inFunction = false;
    const params = fn.params.join(', ');
    const body = py && bodyLines.length === 1 && bodyLines[0].trim() === 'pass' ? [] : bodyLines;

    if (py) {
      const g = pyGlobals().filter((name) => !fn.params.includes(name));
      funcLines.push(`# fn ${fn.name} (line ${fn.line})`, `def ${fn.name}(${params}):`,
        ...(g.length ? [`    global ${g.join(', ')}`] : []), ...body, '    return 0', '');
    } else if (rb) {
      funcLines.push(`# fn ${fn.name} (line ${fn.line})`, `def ${fn.name}(${params})`, ...body, '  return 0', 'end', '');
    } else if (js) {
      if (dbg) {
        const [f, ln] = where(fn.line);
        funcLines.push(`// fn ${fn.name} (line ${fn.line})`, `async function ${fn.name}(${params}) {`, `  __dbgEnter(${JSON.stringify(fn.name)}, ${JSON.stringify(f)}, ${ln}); try {`, ...body, '  return 0;', '  } finally { __dbgExit(); }', '}', '');
      } else funcLines.push(`// fn ${fn.name} (line ${fn.line})`, `async function ${fn.name}(${params}) {`, ...body, '  return 0;', '}', '');
    } else {
      const sig = `long ${fn.name}(${fn.params.map((x) => `long ${x}`).join(', ')})`;
      prototypes.push(`${sig};`);
      funcLines.push(`// fn ${fn.name} (line ${fn.line})`, `${sig} {`, ...body, '  return 0;', '}', '');
    }
  }

  // ---------- pass 2: the main program in source order ----------
  const setupDepth = cpp || js ? 1 : 0;      // Python/Ruby "runs once" code sits at the top level
  const loopBodyDepth = js ? 2 : 1;
  for (const node of ast) {
    if (node.kind === 'Forever' || node.kind === 'Every' || node.kind === 'When') {
      loopLines.push(...genStmt(node, loopBodyDepth));
    } else {
      // Anything outside forever/every/when runs once at the start
      const code = genStmt(node, setupDepth);
      if (dbg && node.line && code.some((l) => l.trim() && !l.trim().startsWith('//'))) {
        const [f, ln] = where(node.line);
        setupLines.push(`${pad(setupDepth)}await __dbg(${JSON.stringify(f)}, ${ln}, ${dbgVars()});`);
      }
      setupLines.push(...code);
    }
  }

  // ---------- assemble the final file ----------
  const helperLines = (table) => [...helpers].filter((h) => table[h]).flatMap((h) => table[h]);
  const block = (lines) => (lines.length ? [...lines, ''] : []);

  // C++ (Arduino)
  if (cpp) {
    const includes = [];
    if (usesServo && !topLines.some((l) => /#include\s*<Servo\.h>/.test(l))) includes.push('#include <Servo.h>');
    const pinModes = [...pins.values()]
      .filter((q) => q.mode === 'output' || q.mode === 'pwm' || q.mode === 'input')
      .map((q) => `  pinMode(${q.name}, ${q.mode === 'input' ? 'INPUT_PULLUP' : 'OUTPUT'});`);
    if (usesRandom) setupExtra.push('  randomSeed(analogRead(A0));');
    return [
      '// Generated by Volt. Edit the .volt file, not this one.',
      '',
      ...block([...includes, ...topLines]),
      ...globals,
      '',
      ...block([...[...helpers].filter((h) => CPP_HELPERS[h]).map((h) => CPP_HELPERS[h]), ...(usesStepper ? CPP_STEPPER : []), ...prototypes]),
      ...funcLines,
      'void setup() {',
      ...(usesSerial ? ['  Serial.begin(9600);'] : []),
      ...pinModes,
      ...setupExtra,
      ...setupLines,
      '}',
      '',
      'void loop() {',
      ...loopLines,
      '}',
      '',
    ].join('\n');
  }

  // MicroPython (boards)
  if (micro) {
    const imports = ['from machine import Pin, PWM, ADC', 'import time'];
    if (usesRandom) imports.push('import random');
    if (usesMath) imports.push('import math');
    return [
      '# Generated by Volt (MicroPython). Edit the .volt file, not this one.',
      ...imports,
      '',
      ...block(topLines),
      ...block([...helperLines(PY_HELPERS), ...(usesStepper ? PY_STEPPER : [])]),
      ...globals,
      '',
      ...funcLines,
      '# ---- runs once ----',
      ...setupLines,
      ...(loopLines.length ? ['', '# ---- runs forever ----', 'while True:', ...loopLines] : []),
      '',
    ].join('\n');
  }

  // Python (desktop)
  if (py) {
    const imports = ['import time'];
    if (usesRandom) imports.push('import random');
    if (usesMath) imports.push('import math');
    return [
      '# Generated by Volt (Python). Edit the .volt file, not this one.',
      ...imports,
      '',
      ...block(topLines),
      ...block(helperLines(PY_HELPERS)),
      ...block(globals),
      ...funcLines,
      '# ---- runs once ----',
      ...setupLines,
      ...(loopLines.length
        ? ['', '# ---- runs forever ----', 'while True:', ...loopLines, `    time.sleep(${usesForever ? '0.001' : '0.005'})`]
        : []),
      '',
    ].join('\n');
  }

  // Ruby
  if (rb) {
    return [
      '# Generated by Volt (Ruby). Edit the .volt file, not this one.',
      '$stdout.sync = true',
      '',
      ...block(topLines),
      ...block(helperLines(RB_HELPERS)),
      ...block(globals),
      ...funcLines,
      '# ---- runs once ----',
      ...setupLines,
      ...(loopLines.length
        ? ['', '# ---- runs forever ----', 'loop do', ...loopLines, `  sleep(${usesForever ? '0.001' : '0.005'})`, 'end']
        : []),
      '',
    ].join('\n');
  }

  if (uses3d) help('math3');   // the 3D runtime needs the angle maths
  // JavaScript (Node.js) and web pages share the program part
  const program = [
    ...block(helperLines(JS_HELPERS)),
    ...block(globals),
    ...funcLines,
    'async function __main() {',
    ...(images.size || models.size ? ['  await Promise.all(__imgs);   // wait for the pictures to load'] : []),
    ...setupLines,
    ...(usesPages ? ['  __route();   // show the page in the address (#order) or the first page'] : []),
    ...(loopLines.length
      ? ['  // runs forever', '  while (true) {', ...loopLines, `    await __sleep(${usesForever ? 0 : 5});`, '  }']
      : []),
    '}',
  ];

  if (node) {
    return [
      '// Generated by Volt (JavaScript for Node.js). Edit the .volt file, not this one.',
      "'use strict';",
      '',
      ...block(topLines),
      'const __start = Date.now();',
      'const __sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      '',
      ...program,
      '',
      '__main()',
      '  .catch((e) => { console.error(e && e.message ? e.message : e); process.exitCode = 1; })',
      `  .finally(() => { ${helpers.has('ask') ? '__rl.close(); ' : ''}});`,
      '',
    ].join('\n');
  }

  // Web page
  return [
    '<!doctype html>',
    '<!-- Generated by Volt. Edit the .volt file, not this one. -->',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Volt page</title>',
    '<style>',
    // @import must come before every other rule or the browser ignores it,
    // so a font pulled in with '## @import url(...)' goes first
    ...cssLines.filter((l) => /^\s*@import\b/i.test(l)).map((l) => `  ${l}`),
    HTML_CSS,
    ...(usesGame ? [GAME_CSS] : []),
    ...(usesWeb ? [WEB_CSS] : []),
    ...(cssLines.some((l) => !/^\s*@import\b/i.test(l)) ? ['  /* your CSS (## lines) */', ...cssLines.filter((l) => !/^\s*@import\b/i.test(l)).map((l) => `  ${l}`)] : []),
    '</style>',
    '</head>',
    '<body>',
    '<main id="volt"></main>',
    '<script>',
    "'use strict';",
    "const __out = document.getElementById('volt');",
    'const __start = Date.now();',
    "const __sleep = (ms) => new Promise((resolve, reject) => setTimeout(() => (__stopped ? reject(__STOP) : resolve()), ms));",
    "function __add(el) { (typeof __target !== 'undefined' && __target ? __target : __out).appendChild(el); return el; }",
    "function __print(v) { const d = document.createElement('div'); d.className = 'volt-line'; d.textContent = String(v); __add(d); }",
    "function __html(v) { const d = document.createElement('div'); d.className = 'volt-html'; d.innerHTML = String(v); __add(d); }",
    "let __showEl = null;",
    "function __show(v) { if (!__showEl || !__showEl.isConnected) { __showEl = document.createElement('div'); __showEl.className = 'volt-show'; __add(__showEl); } __showEl.textContent = String(v); }",
    "function __clear() { __out.querySelectorAll('.volt-line, .volt-html, .volt-answer, .volt-error').forEach((el) => el.remove()); }",
    "let __stopped = false;",
    "const __STOP = { stop: true };",
    "function __stop() { __stopped = true; throw __STOP; }",
    "function __title(v) { document.title = String(v); if (typeof __siteTitle !== 'undefined' && !__siteTitle) __siteTitle = String(v); const h = document.createElement('h1'); h.textContent = String(v); __add(h); }",
    "function __error(e) { if (e === __STOP) return; console.error(e); const d = document.createElement('div'); d.className = 'volt-error'; d.textContent = 'Error: ' + (e && e.message ? e.message : e); __add(d); }",
    '// Key presses: "k", "space", "up", "enter" ... ("any" means every key)',
    "const __keys = [];",
    "const __keyNames = { space: ' ', spacebar: ' ', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright', esc: 'escape', return: 'enter' };",
    "function __onKey(name, fn) { const k = String(name).toLowerCase(); __keys.push({ key: __keyNames[k] || k, fn }); }",
    "document.addEventListener('keydown', (e) => {",
    "  if (e.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;",
    "  const pressed = e.key.toLowerCase();",
    "  const hits = __keys.filter((h) => h.key === pressed || h.key === 'any');",
    "  if (hits.length && (pressed === ' ' || pressed.startsWith('arrow'))) e.preventDefault();",
    "  if (__stopped) return;",
    "  hits.forEach((h) => h.fn().catch(__error));",
    "});",
    "function __button(label, fn) { const b = document.createElement('button'); b.textContent = String(label); b.onclick = () => { if (!__stopped) fn().catch(__error); }; __add(b); }",
    'function __ask(q) {',
    '  return new Promise((resolve) => {',
    "    const f = document.createElement('form'); f.className = 'volt-ask';",
    "    const l = document.createElement('label'); l.textContent = String(q);",
    "    const i = document.createElement('input'); i.autocomplete = 'off';",
    "    const b = document.createElement('button'); b.textContent = 'OK';",
    '    f.append(l, i, b);',
    "    i.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { i.value = ''; if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event('submit', { cancelable: true })); } });",
    "    f.onsubmit = (e) => { e.preventDefault(); const d = document.createElement('div'); d.className = 'volt-line volt-answer'; d.textContent = String(q) + ' ' + i.value; f.replaceWith(d); resolve(i.value); };",
    '    __add(f); setTimeout(() => i.focus(), 0);   // after the key that opened it, so that key isn\'t typed in',
    '  });',
    '}',
    ...(usesGame ? GAME_RUNTIME : (usesStore ? STORE_RUNTIME : [])),
    ...(usesWeb ? WEB_RUNTIME : []),
    ...(usesPicTable ? [
      `const __picFiles = { ${[...picFiles].map(([f, line]) => `${strLit(f)}: ${strLit(embedFile(f, line, MIME, 'a picture', '.png, .jpg, .gif, .webp or .svg'))}`).join(', ')} };`,
      "// a packed-in picture, or a web address; no alt text given -> made from the file name",
      "function __pic(f, alt) { f = String(f); __picture(__picFiles[f] || f, alt != null ? alt : f.replace(/^.*[\\\\/]/, '').replace(/\\.[^.]+$/, '').replace(/[-_]+/g, ' ')); }",
    ] : []),
    ...(uses3d ? [THREE_SRC(), VOLT3D_SRC(), VOLT3D_ANIME_SRC()] : []),
    ...block(topLines),
    ...(dbg ? [DEBUG_RUNTIME(options.breakpoints)] : []),
    ...program,
    '',
    '__main().catch(__error);',
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

// =====================================================================
//  Putting it together
// =====================================================================

// The first real line picks the output language: #c++, #python, #ruby, #js, #html ...
function detectTarget(src) {
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (text === '' || text.startsWith('//')) continue;    // skip blank lines and comments

    const m = text.match(/^#(\S+)$/);
    if (!m) break;                                         // first line is normal code
    const name = m[1].toLowerCase();
    if (/^(include|define|ifdef|ifndef|endif|pragma|undef)$/.test(name)) break;   // C++ directive
    if (name === 'css') {
      throw new VoltError('CSS goes inside a web page: start the file with #html and put your CSS on ## lines', i + 1);
    }
    if (!TARGET_NAMES[name]) {
      throw new VoltError(`Volt can't make '${m[1]}' yet. Use #c++, #micropython, #python, #ruby, #js or #html`, i + 1);
    }
    lines[i] = '';                                         // blank it out, keeping line numbers
    return { target: TARGET_NAMES[name], src: lines.join('\n') };
  }
  return { target: 'cpp', src };
}

// Splices `import "file.volt"` lines in place with that file's contents,
// recursively, before anything is lexed - so a .volt file (or a library
// plugin's snippet) can be reused from other .volt files instead of only
// ever being copy-pasted in by hand. Must be its own unindented line,
// written as `import "name.volt"` (a literal path in quotes, no
// expressions), optionally followed by a // comment. The path resolves
// the same way 'image'/'audio' files do: against options.baseDir, then
// options.extraDirs - which includes every library plugin's folder, so a
// kit a plugin ships can be imported without copying it anywhere.
// Importing the same file twice (directly, or via two other imports) is
// fine - the second one is silently skipped, so shared libraries don't
// produce "already a function called ..." errors.
// Returns { lines, map }: the merged text, and for each merged line which
// file and line it came from. Without that map an error inside an imported
// file is reported at its position in the merged text - a line number that
// belongs to no file the person can open, and that editors then pin to
// whatever line happens to be there.
function resolveImports(source, dirs, seen, origin) {
  const srcLines = source.split('\n');
  const lines = [], map = [];
  const here = (i) => ({ file: origin || '', line: i + 1 });
  for (let i = 0; i < srcLines.length; i++) {
    const m = /^import\s+"([^"]+)"\s*(?:\/\/.*)?$/.exec(srcLines[i]);   // a trailing // comment is fine
    if (!m) { lines.push(srcLines[i]); map.push(here(i)); continue; }
    const name = m[1];
    if (!dirs.length) {
      throw new VoltError(`Can't import '${name}' - this program has no folder to look in`, i + 1, origin);
    }
    const full = dirs.map((d) => path.resolve(d, name)).find((x) => fs.existsSync(x));
    if (!full) {
      throw new VoltError(`Can't import '${name}'. Put it in the same folder as your .volt file`, i + 1, origin);
    }
    if (seen.has(full)) { lines.push(`// (already imported '${name}')`); map.push(here(i)); continue; }
    seen.add(full);
    const imported = fs.readFileSync(full, 'utf8').replace(/\r\n?/g, '\n');
    lines.push(`// ---- imported from '${name}' ----`); map.push(here(i));
    const inner = resolveImports(imported, [path.dirname(full), ...dirs.slice(1)], seen, name);
    for (let k = 0; k < inner.lines.length; k++) { lines.push(inner.lines[k]); map.push(inner.map[k]); }
    lines.push(`// ---- end '${name}' ----`); map.push(here(i));
  }
  return { lines, map };
}

// options.baseDir: the .volt file's folder, so 'image' can pack pictures into the page
function compile(source, options = {}) {
  let normalized = source.replace(/\r\n?/g, '\n');
  let lineMap = null;
  if (/^import\s+"/m.test(normalized)) {
    const dirs = [options.baseDir, ...(options.extraDirs || [])].filter(Boolean);
    const merged = resolveImports(normalized, dirs, new Set(), '');
    normalized = merged.lines.join('\n');
    lineMap = merged.map;
  }
  try {
    const detected = detectTarget(normalized);
    const tokens = lex(detected.src);
    const ast = parse(tokens);
    // #python means a board (MicroPython) when the program uses pins, otherwise a normal script
    let target = detected.target;
    if (target === 'python?') target = ast.some((n) => n.kind === 'Pin') ? 'micropython' : 'python';
    if (EXTRA_GENERATORS[target]) return { target, code: EXTRA_GENERATORS[target](ast) };
    return { target, code: generate(ast, target, lineMap ? Object.assign({}, options, { lineMap }) : options) };
  } catch (e) {
    // Put the line back where the person can find it: their own file, or
    // the imported one, rather than a position in the merged text.
    if (lineMap && e instanceof VoltError && e.line > 0) {
      const at = lineMap[e.line - 1];
      if (at) { e.mergedLine = e.line; e.line = at.line; e.file = at.file; }
    }
    throw e;
  }
}

// Where the compiled file goes for a given .volt file
function outputPath(voltFile, target) {
  const name = path.basename(voltFile, path.extname(voltFile));
  const outDir = path.join(path.dirname(voltFile), name);
  const t = TARGETS[target] || TARGETS.cpp;
  return { outDir, outFile: path.join(outDir, t.file(name)) };
}

const HINTS = {
  cpp: 'Arduino: open it in the Arduino IDE',
  micropython: 'MicroPython: copy main.py to your board',
  python: 'run it with: python',
  ruby: 'run it with: ruby',
  js: 'run it with: node',
  html: 'open it in a web browser',
};

function main() {
  const file = process.argv[2];
  if (!file || file === '--help' || file === '-h') {
    console.log(`Volt ${VERSION}\nUsage: node volt.js <program.volt>`);
    process.exit(file ? 0 : 1);
  }

  if (!fs.existsSync(file)) {
    console.error(`Can't find '${file}' in ${path.resolve(path.dirname(file))}`);
    if (fs.existsSync(file + '.txt')) {
      console.error(`Found '${file}.txt' instead. Your editor added .txt - rename it to '${path.basename(file)}'.`);
    } else if (fs.existsSync(path.join('..', path.basename(file)))) {
      console.error(`It's in the folder one level up. Move it here, or run: node volt.js ..${path.sep}${path.basename(file)}`);
    } else {
      console.error('Check the spelling, and make sure the file is in this folder.');
    }
    process.exit(1);
  }

  const src = fs.readFileSync(file, 'utf8');
  try {
    const { target, code } = compile(src, { baseDir: path.dirname(path.resolve(file)) });
    const { outDir, outFile } = outputPath(file, target);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outFile, code);
    console.log(`Compiled ${file} -> ${outFile}  (${HINTS[target] || 'see the addon that provides this target'})`);
  } catch (e) {
    if (e instanceof VoltError) {
      // e.file is set when the error is inside a file this one imported -
      // name that file, and quote the line from it, not from this one
      const where = e.file ? e.file : file;
      console.error(`${where}, line ${e.line}: ${e.message}`);
      let text = src;
      if (e.file) {
        try { text = fs.readFileSync(path.resolve(path.dirname(file), e.file), 'utf8'); } catch { text = ''; }
      }
      const srcLine = text.replace(/\r\n?/g, '\n').split('\n')[e.line - 1];
      if (srcLine !== undefined && srcLine.trim() !== '') {
        console.error(`  ${e.line} | ${srcLine}`);
      }
      if (e.file) console.error(`  (imported by ${file})`);
      process.exit(1);
    }
    throw e;
  }
}

module.exports = { VERSION, lex, parse, generate, compile, outputPath, VoltError, KEYWORDS, BUILTINS, TARGETS, registerTarget };
if (require.main === module) main();
