// Arc's file converter: convert sample programs to Volt, compile them with the
// real compiler, RUN the original and the converted program, and compare what
// they print. (Programs are run here only because these are our own fixtures -
// the app itself only ever compiles a converted file.)
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const volt = require('../compiler/volt.js');
const { convert } = require('../lib/to-volt.js');

let passed = 0, failed = 0;
function check(name, ok, extra) { if (ok) { passed++; console.log('pass  ' + name); } else { failed++; console.log('FAIL  ' + name + (extra ? '\n      ' + extra : '')); } }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tovolt-'));
function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000, input: input || '' });
  return (r.stdout || '') + (r.status ? '[exit ' + r.status + '] ' + (r.stderr || '').split('\n').slice(-3).join(' ') : '');
}
function runConverted(res, lang) {
  const out = volt.compile(res.volt);
  const f = path.join(tmp, 'c.' + (lang === 'python' ? 'py' : 'js'));
  fs.writeFileSync(f, out.code);
  return run(lang === 'python' ? 'python3' : 'node', [f]);
}

const JS = {
  'counter.js': ['structured', 'let n = 0;\nwhile (n < 3) {\n  n++;\n  console.log("n is " + n);\n}\nconsole.log("done");\n'],
  'fizz.js': ['structured', 'let i = 1;\nwhile (i <= 15) {\n  if (i % 15 === 0) {\n    console.log("FizzBuzz");\n  } else if (i % 3 === 0) {\n    console.log("Fizz");\n  } else {\n    console.log(i);\n  }\n  i += 1;\n}\n'],
  'funcs.js': ['structured', 'function square(x) {\n  return x * x;\n}\nconst a = square(7);\nconsole.log("a=" + a);\nconsole.log(a > 40 && a < 60);\n'],
  'mixed.js': ['mixed', 'const items = [3, 1, 2];\nlet total = 0;\nitems.forEach((v) => {\n  total += v;\n});\nconsole.log("total " + total);\nclass Dog {\n  speak() { return "woof"; }\n}\nconsole.log(new Dog().speak());\nconsole.log(7 / 2);\n'],
  'rawonly.js': ['raw', 'const m = new Map();\nm.set("a", 1);\nfor (const [k, v] of m) {\n  console.log(`${k}=${v}`);\n}\n'],
  'loops.js': ['mixed', 'let l = [];\nfor (let i = 0; i < 4; i++) {\n  l.push(i * 2);\n}\nfor (const v of l) {\n  console.log(v);\n}\nconsole.log(l.length);\nl[1] = 99;\nl[2] += 1;\nconsole.log(l[1] + l[2]);\nfor (let j = 0; j < 0; j++) {\n  console.log("never");\n}\n'],
  'quotes.js': ['structured', "let s = 'it\"s';\nconsole.log(s + ' ok');\n"],
};
const PY = {
  'count.py': ['structured', 'n = 0\nwhile n < 3:\n    n += 1\n    print("n is " + str(n)) if False else print(n)\n'],
  'fizz.py': ['structured', 'i = 1\nwhile i <= 15:\n    if i % 15 == 0:\n        print("FizzBuzz")\n    elif i % 3 == 0:\n        print("Fizz")\n    elif i % 5 == 0:\n        print("Buzz")\n    else:\n        print(i)\n    i += 1\n'],
  'func.py': ['structured', 'def square(x):\n    return x * x\n\na = square(7)\nprint(a)\nif a > 40 and a < 60:\n    print("mid")\nelse:\n    print("other")\n'],
  'loops.py': ['structured', 'l = []\nfor i in range(4):\n    l.append(i * 2)\nfor v in l:\n    print(v)\nprint(len(l))\nl[1] = 99\nprint(str(len(l)) + " items")\nprint(int("7") + 1)\n'],
  'raw.py': ['raw', 'import math\nfor i in range(3):\n    print(math.sqrt(i * i))\nprint(f"done {3 + 4}")\n'],
};

for (const [name, [expectMode, src]] of Object.entries(JS)) {
  const r = convert(src, name);
  check(name + ' converts', r.ok, r.error);
  if (!r.ok) continue;
  check(name + ' mode ' + expectMode, r.mode === expectMode, 'got ' + r.mode + '\n' + r.volt);
  check(name + ' compiles', r.verified, r.error);
  const orig = run('node', ['-e', src]);
  const conv = r.verified ? runConverted(r, 'js') : '(no compile)';
  check(name + ' output matches', orig === conv, `original: ${JSON.stringify(orig)}\n      converted: ${JSON.stringify(conv)}\n${r.volt}`);
}
for (const [name, [expectMode, src]] of Object.entries(PY)) {
  if (name === 'count.py') continue;      // not a plain-subset program; covered by raw fallback below
  const r = convert(src, name);
  check(name + ' converts', r.ok, r.error);
  if (!r.ok) continue;
  check(name + ' mode ' + expectMode, r.mode === expectMode, 'got ' + r.mode + '\n' + r.volt);
  check(name + ' compiles', r.verified, r.error);
  const orig = run('python3', ['-c', src]);
  const conv = r.verified ? runConverted(r, 'python') : '(no compile)';
  check(name + ' output matches', orig === conv, `original: ${JSON.stringify(orig)}\n      converted: ${JSON.stringify(conv)}\n${r.volt}`);
}
{ // a Python program that uses things outside the subset still converts (raw) and behaves the same
  const src = PY['count.py'][1];
  const r = convert(src, 'count.py');
  check('count.py falls back to raw', r.ok && r.mode === 'raw' && r.verified, r.error);
  check('count.py output matches', run('python3', ['-c', src]) === runConverted(r, 'python'));
}

// Other languages are wrapped raw and still compile (Ruby), and HTML is split into parts
{
  const rb = convert('puts "hi"\n3.times { |i| puts i }\n', 'a.rb');
  check('ruby wraps raw', rb.ok && rb.mode === 'raw' && rb.verified && /^#ruby$/m.test(rb.volt), rb.error);
  const cpp = convert('void setup() {\n  pinMode(13, OUTPUT);\n}\nvoid loop() {\n  digitalWrite(13, HIGH);\n}\n', 'blink.ino');
  check('c++ wraps raw', cpp.ok && /^#c\+\+$/m.test(cpp.volt), cpp.error);
  const html = convert('<!doctype html><html><head><title>Hi</title><style>\nbody { background: #123; }\n</style></head><body><h1 id="t">Hello</h1><script>\nlet n = 0;\ndocument.getElementById("t").textContent = "n=" + (n + 1);\n</script></body></html>', 'p.html');
  check('html converts and compiles', html.ok && html.verified && /^## body/m.test(html.volt) && /^title "Hi"$/m.test(html.volt), (html.error || '') + html.volt);
}
// problems are reported, not thrown
check('unknown language is refused', convert('???', 'notes.txt').ok === false);
check('empty file is refused', convert('   \n', 'a.js').ok === false);
check('a name like "box" stays raw', convert('let box = 3;\nconsole.log(box);\n', 'a.js').mode === 'raw');

console.log(`# to-volt: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
