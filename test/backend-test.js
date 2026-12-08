// A small backend server for the #js target: 'when request' routes, serve(),
// request*/respond* builtins, JSON helpers, and dbOpen/dbRun/dbQuery (SQLite
// via Node's built-in node:sqlite, and detecting a postgres:// handle).
//   Run with: node test/backend-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { compile } = require('../compiler/volt');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('pass ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + (e && e.message)); }
}
const errorOf = (src, opts) => { try { compile(src, opts); return ''; } catch (e) { return e.message; } };

// Kill a child process and wait for it to actually exit (with a timeout
// fallback) before we try to remove its temp directory. On Windows, deleting
// a directory that still holds a file the just-killed process had open
// (e.g. a node:sqlite database file) fails with EBUSY/EPERM if the process
// hasn't released its handle yet - killing is not synchronous with the OS
// actually reclaiming the handle. We also retry the rmSync a few times as a
// belt-and-suspenders fallback for any remaining timing slop.
async function killAndWait(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill();
  });
}

function rmDirRetrying(dir, retries = 10, delayMs = 100) {
  for (let i = 0; i < retries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if ((e.code === 'EBUSY' || e.code === 'EPERM') && i < retries - 1) {
        const until = Date.now() + delayMs;
        while (Date.now() < until) { /* brief synchronous wait */ }
        continue;
      }
      throw e;
    }
  }
}

(async () => {

// ---------- gating: these only work in #js, not #html or boards ----------

await t('when request is rejected outside #js', () => {
  assert.match(errorOf('#html\nwhen request "GET /x" { }\n'), /only works in #js programs run with Node/);
  assert.match(errorOf('#c++\npin led = 13\nwhen request "GET /x" { }\n'), /only works in #js programs run with Node/);
});

await t('dbOpen/dbRun/dbQuery/serve are #js-only', () => {
  assert.match(errorOf('#html\nlet d = dbOpen("x.sqlite")\n'), /only works in #js programs run with Node/);
  assert.match(errorOf('#python\nserve(3000)\n'), /only works in #js programs run with Node/);
});

await t('jsonEncode/jsonGet work in #html too, not just #js, but not on boards or #ruby/#python', () => {
  assert.strictEqual(errorOf('#html\nlet j = jsonEncode(5)\n'), '');
  assert.match(errorOf('#ruby\nlet j = jsonEncode(5)\n'), /only works in #js and #html programs/);
  assert.match(errorOf('#python\nlet j = jsonEncode(5)\n'), /only works in #js and #html programs/);
});

await t("a bad method in 'when request' is a clear error", () => {
  assert.match(errorOf('#js\nwhen request "WOOF /x" { }\n'), /isn't a request method/);
});

await t("'when request' needs a method and a path", () => {
  assert.match(errorOf('#js\nwhen request "nopath" { }\n'), /needs a method and a path/);
});

// ---------- codegen shape ----------

await t('when request compiles to a route registration', () => {
  const { code } = compile('#js\nwhen request "GET /todos/:id" {\n  respondText("hi")\n}\nserve(3000)\n', { fileName: 'a.volt' });
  assert.match(code, /__addRoute\("GET", "\/todos\/:id", async \(\) => \{/);
  assert.match(code, /__serve\(3000\)/);
});

await t('dbOpen generates both the sqlite and postgres paths', () => {
  const { code } = compile('#js\nlet d = dbOpen("x.sqlite")\n', { fileName: 'a.volt' });
  assert.match(code, /require\('node:sqlite'\)/);
  assert.match(code, /require\('pg'\)/);  // both branches are always emitted; picked at runtime
});

// ---------- real end-to-end: compile, run, hit it with real HTTP requests ----------

await t('a compiled backend really serves requests, with a real SQLite db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-backend-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const src = `#js
let db = dbOpen(${JSON.stringify(dbPath)})
dbRun(db, "CREATE TABLE todos (id INTEGER PRIMARY KEY, title TEXT)", [])
dbRun(db, "INSERT INTO todos (title) VALUES (?)", ["Buy milk"])

when request "GET /todos" {
  let rows = dbQuery(db, "SELECT id, title FROM todos", [])
  respondJson(rows)
}
when request "POST /todos" {
  let title = jsonGet(requestBody(), "title")
  dbRun(db, "INSERT INTO todos (title) VALUES (?)", [title])
  respondStatus(201)
  respondText("created")
}
when request "GET /hello/:name" {
  respondText("Hello, " + requestParam("name") + "!")
}
when request "GET /search" {
  respondText("q=" + requestQuery("q"))
}
serve(${port})
`;
  const { code } = compile(src, { fileName: 'backend.volt' });
  const outFile = path.join(dir, 'backend.js');
  fs.writeFileSync(outFile, code);

  const child = require('child_process').spawn(process.execPath, [outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  try {
    // wait for it to actually start listening
    await new Promise((resolve, reject) => {
      const start = Date.now();
      const tryConnect = () => {
        const req = http.get(`http://127.0.0.1:${port}/todos`, (res) => { res.resume(); resolve(); });
        req.on('error', () => { if (Date.now() - start > 5000) reject(new Error('server never came up: ' + stderr)); else setTimeout(tryConnect, 100); });
      };
      tryConnect();
    });

    const get = (p) => new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${p}`, (res) => {
        let body = ''; res.on('data', (c) => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
    const post = (p, data) => new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}${p}`, { method: 'POST' }, (res) => {
        let body = ''; res.on('data', (c) => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject); req.end(data);
    });

    const r1 = await get('/todos');
    assert.deepStrictEqual(JSON.parse(r1.body), [{ id: 1, title: 'Buy milk' }]);

    const r2 = await post('/todos', JSON.stringify({ title: 'Buy eggs' }));
    assert.strictEqual(r2.status, 201);
    assert.strictEqual(r2.body, 'created');

    const r3 = await get('/todos');
    assert.deepStrictEqual(JSON.parse(r3.body), [{ id: 1, title: 'Buy milk' }, { id: 2, title: 'Buy eggs' }]);

    const r4 = await get('/hello/World');
    assert.strictEqual(r4.body, 'Hello, World!');

    const r5 = await get('/search?q=socks');
    assert.strictEqual(r5.body, 'q=socks');

    const r6 = await get('/no-such-route');
    assert.strictEqual(r6.status, 404);
  } finally {
    await killAndWait(child);
    rmDirRetrying(dir);
  }
});

await t('respondJson sends JSON text (from dbQuery/jsonEncode) as-is, not double-encoded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-backend-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const src = `#js
when request "GET /list" {
  respondJson(["apple", "banana"])
}
when request "GET /num" {
  respondJson(jsonEncode(42))
}
serve(${port})
`;
  const { code } = compile(src, { fileName: 'b.volt' });
  const outFile = path.join(dir, 'b.js');
  fs.writeFileSync(outFile, code);
  const child = require('child_process').spawn(process.execPath, [outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const start = Date.now();
      const tryConnect = () => {
        const req = http.get(`http://127.0.0.1:${port}/list`, (res) => { res.resume(); resolve(); });
        req.on('error', () => { if (Date.now() - start > 5000) reject(new Error('server never came up')); else setTimeout(tryConnect, 100); });
      };
      tryConnect();
    });
    const get = (p) => new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${p}`, (res) => {
        let body = ''; res.on('data', (c) => body += c); res.on('end', () => resolve(body));
      }).on('error', reject);
    });
    assert.strictEqual(await get('/list'), '["apple","banana"]');
    assert.strictEqual(await get('/num'), '42');
  } finally {
    await killAndWait(child);
    rmDirRetrying(dir);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

})();
