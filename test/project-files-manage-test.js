// Project file management helpers in lib/project-files.js: rename/move,
// search, and the guards that keep both inside the project.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pf = require('../lib/project-files');

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('  ok ' + name); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-manage-'));
fs.mkdirSync(path.join(dir, 'Scripts'));
fs.writeFileSync(path.join(dir, 'game.volt'), '#html\nimport "Scripts/a.volt"\nhello()\n');
fs.writeFileSync(path.join(dir, 'Scripts', 'a.volt'), 'fn hello() {\n  print("Hello")\n}\n');

ok('search finds every match with file, line and column', () => {
  const r = pf.searchVoltFiles(dir, 'hello');
  assert.deepStrictEqual(r.matches.map((m) => `${m.file}:${m.line}:${m.col}`), ['game.volt:2:0', 'Scripts/a.volt:0:3', 'Scripts/a.volt:1:9']);
  assert.strictEqual(pf.searchVoltFiles(dir, 'hello', { caseSensitive: true }).matches.length, 2);
  assert.strictEqual(pf.searchVoltFiles(dir, 'hell', { wholeWord: true }).matches.length, 0);
  assert.strictEqual(pf.searchVoltFiles(dir, 'a.volt').matches.length, 1, 'special characters are matched literally');
  assert.strictEqual(pf.searchVoltFiles(dir, '   ').matches.length, 0);
});

ok('rename moves a file into new folders and never overwrites', () => {
  assert.deepStrictEqual(pf.renameVoltFile(dir, 'Scripts/a.volt', 'Scripts/util/b.volt'), { file: 'Scripts/util/b.volt' });
  assert.ok(fs.existsSync(path.join(dir, 'Scripts', 'util', 'b.volt')) && !fs.existsSync(path.join(dir, 'Scripts', 'a.volt')));
  assert.throws(() => pf.renameVoltFile(dir, 'Scripts/util/b.volt', 'game.volt'), /already exists/);
});

ok('rename refuses paths outside the project and non-.volt names', () => {
  assert.throws(() => pf.renameVoltFile(dir, 'game.volt', '../escape.volt'), /not allowed/);
  assert.throws(() => pf.renameVoltFile(dir, 'game.volt', '/abs/x.volt'), /relative path/);
  assert.throws(() => pf.renameVoltFile(dir, 'game.volt', 'notes.txt'), /Only Volt source files/);
  assert.throws(() => pf.voltFullPath(dir, '../../etc/passwd.volt'), /not allowed/);
});

console.log(`project-files-manage-test: ${passed} passed`);
