// Code intelligence helpers (renderer/intellisense.js): reference parsing,
// symbol collection and go-to-definition, without a browser.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../renderer/intellisense.js');

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('  ok ' + name); };

ok('reads command docs from the real reference guide', () => {
  const ref = S.parseReference(fs.readFileSync(path.join(__dirname, '..', 'docs', 'REFERENCE.md'), 'utf8'));
  assert.ok(ref.size > 100, 'expected many documented commands, got ' + ref.size);
  assert.ok(ref.get('shader3d')[0].sig.startsWith('shader3d id'));
  assert.ok(ref.get('block3d')[0].sig.includes('block3d('), 'let b = block3d(...) rows are keyed by block3d');
  assert.ok(![...ref.values()].flat().some((r) => r.sig.startsWith('#')), 'target rows like `#c++` are not commands');
});

ok('table cells keep | inside code and strip markdown from descriptions', () => {
  const ref = S.parseReference('| `a \\| b` | Uses **bold** and [a link](x.md) |\n| `fade led to 100` | Fades |\n');
  assert.strictEqual(ref.get('a')[0].sig, 'a | b');
  assert.strictEqual(ref.get('a')[0].desc, 'Uses bold and a link');
  assert.strictEqual(ref.get('fade')[0].desc, 'Fades');
});

ok('collects functions, variables, types and loop names with their lines', () => {
  const syms = S.collectSymbols('#html\nfn greet(n) {\n}\nlet score = 0\nPlayer = type { x: int }\nfor i in 1..3 {\n}\nmodel3d hero = "h.glb"\n');
  assert.deepStrictEqual(syms.map((s) => `${s.kind}:${s.name}:${s.line}`), ['fn:greet:1', 'let:score:3', 'type:Player:4', 'for:i:5', 'model3d:hero:7']);
});

ok('go to definition prefers a real definition and reports misses', () => {
  const src = 'for x in 1..2 {\n}\nlet x = 5\nfn y() {\n}\n';
  assert.strictEqual(S.findDefinition(src, 'x'), 2);
  assert.strictEqual(S.findDefinition(src, 'y'), 3);
  assert.strictEqual(S.findDefinition(src, 'nope'), -1);
});

console.log(`intellisense-test: ${passed} passed`);
