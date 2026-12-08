// Debug builds (compiler option `debug`, #html only): pause hooks with real
// file/line numbers and in-scope variables, function enter/exit for the
// call stack, the runtime, and that normal builds are untouched. Then the
// runtime itself is exercised in a tiny fake page: breakpoints, stepping,
// variables and error reporting.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { compile } = require('../compiler/volt');

let passed = 0;
const ok = async (name, fn) => { await fn(); passed++; console.log('  ok ' + name); };
const SRC = '#html\nlet total = 0\nfn addUp(n) {\n  let acc = 0\n  let i = 1\n  while i <= n {\n    acc = acc + i\n    i = i + 1\n  }\n  return acc\n}\ntotal = addUp(3)\nprint(total)\n';

(async () => {
  await ok('normal builds have no debug code', () => {
    assert.ok(!compile(SRC).code.includes('__dbg'));
  });

  await ok('debug builds hook every statement with its line and visible variables', () => {
    const { code } = compile(SRC, { debug: true });
    assert.ok(code.includes('await __dbg("", 4, () => ({ l: { n: n }, g: { total: total } }));'), 'first statement in addUp sees only n');
    assert.ok(code.includes('await __dbg("", 5, () => ({ l: { n: n, acc: acc }, g: { total: total } }));'), 'acc is visible after it is declared');
    assert.ok(code.includes('__dbgEnter("addUp", "", 3); try {') && code.includes('} finally { __dbgExit(); }'));
    assert.ok(code.includes('await __dbg("", 12,'), 'top-level statements are hooked too');
    assert.ok(code.includes('window.__voltDbgResume'));
  });

  await ok('hooks in imported files carry that file and its own line numbers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-dbg-'));
    fs.mkdirSync(path.join(dir, 'Scripts'));
    fs.writeFileSync(path.join(dir, 'Scripts', 'm.volt'), 'fn twice(x) {\n  let r = x * 2\n  return r\n}\n');
    const { code } = compile('#html\nimport "Scripts/m.volt"\nprint(twice(2))\n', { debug: true, baseDir: dir });
    assert.ok(code.includes('await __dbg("Scripts/m.volt", 2,'));
    assert.ok(code.includes('await __dbg("", 3,'));
  });

  await ok('only #html programs get debug code', () => {
    assert.ok(!compile(SRC.replace('#html', '#js'), { debug: true }).code.includes('__dbg'));
  });

  await ok('runtime: breakpoint pauses with variables, step over, continue, error reporting', async () => {
    const { code } = compile(SRC, { debug: true, breakpoints: [{ file: '', line: 4 }] });
    const js = code.slice(code.indexOf('<script>') + 8, code.lastIndexOf('</script>'));
    const sent = [];
    const listeners = {};
    const el = () => ({ style: {}, appendChild() {}, append() {}, set textContent(v) { this._t = v; }, get textContent() { return this._t; }, classList: { add() {} }, addEventListener() {}, setAttribute() {} });
    const sandbox = {
      console: { debug: (m) => { if (String(m).startsWith('\u0001VOLTDBG')) sent.push(JSON.parse(String(m).slice(8))); }, log() {}, error() {} },
      document: { getElementById: () => el(), createElement: () => el(), querySelector: () => el(), querySelectorAll: () => [], addEventListener() {}, body: el(), head: el(), title: '' },
      requestAnimationFrame: (f) => setTimeout(f, 16), navigator: {}, location: { href: '' },
      setTimeout, clearTimeout, Date, Math, JSON, Promise,
    };
    sandbox.window = sandbox;
    sandbox.addEventListener = (t, f) => { listeners[t] = f; };
    vm.createContext(sandbox);
    vm.runInContext(js, sandbox);
    const tick = () => new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 50 && !sent.some((e) => e.type === 'paused'); i++) await tick();
    const p1 = sent.find((e) => e.type === 'paused');
    assert.ok(p1, 'paused at the breakpoint');
    assert.strictEqual(p1.line, 4);
    assert.deepStrictEqual(p1.locals, { n: '3' });
    assert.deepStrictEqual(p1.globals, { total: '0' });
    assert.deepStrictEqual(p1.stack.map((f) => f.name), ['addUp']);
    sent.length = 0;
    sandbox.__voltDbgResume('over');
    for (let i = 0; i < 50 && !sent.some((e) => e.type === 'paused'); i++) await tick();
    const p2 = sent.find((e) => e.type === 'paused');
    assert.strictEqual(p2.line, 5);
    assert.deepStrictEqual(p2.locals, { n: '3', acc: '0' });
    sent.length = 0;
    sandbox.__voltDbgResume('continue');
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!sent.some((e) => e.type === 'paused'), 'no more breakpoints');
    sandbox.__error(new Error('boom'));
    const err = sent.find((e) => e.type === 'error');
    assert.strictEqual(err.message, 'boom');
    assert.strictEqual(err.line, 13, 'reported at the last line that ran');
  });

  console.log(`debugger-test: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
