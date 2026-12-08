// Website pieces for #html (pages, menus, form fields, popups, pictures,
// rows/cards, theme) and the three example sites. The compile checks need
// only Node; if Playwright and its Chromium are installed, the pages are
// also opened and clicked through for real.
//   Run with: node test/website-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compile } = require('../compiler/volt');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('pass ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + (e && e.message)); }
}
const errorOf = (src, opts) => { try { compile(src, opts); return ''; } catch (e) { return e.message; } };
const script = (code) => code.slice(code.indexOf('<script>') + 8, code.lastIndexOf('</script>'));

const SITE = `#html
theme "#E8D9BF", "#2B1B12", "#B23A48"
## @import url('https://fonts.googleapis.com/css2?family=Fredoka&display=swap');
## h1 { color: red; }
title "Test Cafe"
menu "Home", "Order"
let coffee = "Mocha"
let size = "Medium"
let name = ""
let oat = false
let tip = 10
page "Home" {
  heading "Hello"
  row 3 {
    card { print "one" }
    card { print "two" }
  }
  button "Order now" { go "Order" }
}
page "Order" {
  choose coffee "Coffee" from ["Cappuccino", "Mocha", "Americano"] {
    show "You picked " + coffee
  }
  choose size "Size" from ["Small", "Medium", "Large"]
  checkbox oat "Oat milk"
  slider tip "Tip (%)" from 0 to 25
  field name "Your name"
  show "You picked " + coffee
  button "Place order" {
    if trim(name) == "" {
      tell "Add your name"
    } else if confirm "Place this order?" {
      save "last", name
      print "Thanks " + name + " at " + clock()
    }
  }
}
print "Footer"
`;

(async () => {
  await t('pages, menu, fields and popups compile to the website runtime', () => {
    const { code } = compile(SITE);
    const js = script(code);
    for (const s of ['__page("Home"', '__menu(["Home", "Order"])', '__go("Order")', '__heading("Hello")', '__theme("#E8D9BF", "#2B1B12", "#B23A48")',
      '__choose("Coffee"', '__checkbox("Oat milk"', '__slider("Tip (%)", 0, 25', '__field("Your name"', '(await __confirm("Place this order?"))',
      'await __confirm("Add your name", true)', 'String(name).trim()', 'toLocaleTimeString', '__route();']) {
      assert.ok(js.includes(s), 'missing ' + s);
    }
    assert.ok(js.includes(`await __wbox("row", async () => {`) && js.includes('}, 3);'), 'row 3 passes its columns');
  });

  await t('## @import goes first in the stylesheet, other ## lines after the built-in look', () => {
    const { code } = compile(SITE);
    const css = code.slice(code.indexOf('<style>') + 7, code.indexOf('</style>')).trim();
    assert.ok(css.startsWith('@import url('), 'the @import line leads');
    assert.ok(css.indexOf('h1 { color: red; }') > css.indexOf('.volt-menu'), 'own CSS comes after Volt\'s');
    assert.strictEqual(css.split('@import').length, 2, 'the @import appears once');
  });

  await t('save and saved work on a plain page (no game needed)', () => {
    const js = script(compile('#html\nlet n = saved("n", 0)\nn += 1\nsave "n", n\nprint n\n').code);
    assert.ok(js.includes('function __save(') && js.includes('function __saved('));
    assert.ok(!js.includes('function __page('), 'no website runtime when it isn\'t used');
  });

  await t('website runtime is only added when a website piece is used', () => {
    const { code } = compile('#html\ntitle "Plain"\nprint "hi"\n');
    assert.ok(!code.includes('__route') && !code.includes('.volt-menu'));
  });

  await t('helpful errors for website mistakes', () => {
    assert.match(errorOf('#html\nfield nope "Name"\n'), /needs a variable to keep the answer in/);
    assert.match(errorOf('#html\ntheme "#fff", "#000"\n'), /three|3/i);
    assert.match(errorOf('#html\nlet n = 1\nchoose n "Pick" from ["a", "b"]\n'), /text/);
    assert.match(errorOf('#html\nlet x = 1\nrow 9 {\n  print x\n}\n'), /1 to 6 columns/);
    assert.match(errorOf('#js\npage "Home" {\n  print "hi"\n}\n'), /html/i);
    assert.match(errorOf('#html\nif true {\n  page "Inner" {\n    print 1\n  }\n}\n'), /top level|top-level/i);
  });

  await t('heading, tell and picture still work as ordinary names', () => {
    const { code } = compile('#js\nlet heading = 3\nheading = heading + 1\nlet tell = "x"\nprint heading\nprint tell\n');
    assert.ok(code.includes('heading = heading + 1'));
  });

  await t('trim() and clock() in scripts', () => {
    assert.ok(compile('#python\nprint trim("  hi ")\n').code.includes('.strip()'));
    assert.ok(compile('#ruby\nprint trim("  hi ")\n').code.includes('.strip'));
    assert.ok(compile('#js\nprint trim("  hi ") + clock()\n').code.includes('.trim()'));
    assert.match(errorOf('#python\nprint clock()\n'), /js|html/i);
  });

  await t('worked-out picture names pack in every picture named in quotes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-web-'));
    fs.writeFileSync(path.join(dir, 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(dir, 'b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const src = '#html\nlet pics = ["a.svg", "b.svg"]\nlet i = 1\npicture pics[i]\npicture "a.svg", "Fixed"\n';
    const js = script(compile(src, { baseDir: dir }).code);
    assert.ok(/const __picFiles = \{ "a\.svg": "data:image\/svg\+xml;base64,[^"]+", "b\.svg": "data:image\/svg\+xml;base64,/.test(js), 'both files packed');
    assert.ok(js.includes('__pic(pics[i], null);'));
    assert.ok(js.includes('__picture("data:image/svg+xml;base64,'), 'a fixed picture is embedded directly');
    assert.match(errorOf('#html\npicture "missing.png"\n', { baseDir: dir }), /Can't find the image 'missing.png'/);
  });

  const examples = ['cuppa-joy/cuppa_joy', 'shelf-life/shelf_life', 'pixel-jam/pixel_jam'];
  for (const ex of examples) {
    await t(`example ${ex}.volt compiles`, () => {
      const file = path.join(__dirname, '..', 'examples', ex + '.volt');
      const { code } = compile(fs.readFileSync(file, 'utf8'), { baseDir: path.dirname(file) });
      assert.ok(code.includes('__route();') && code.length > 5000);
    });
  }

  // ---- in a real browser, when one is available ----
  let chromium = null;
  try { ({ chromium } = require('playwright')); } catch (e) { /* not installed */ }
  let browser = null;
  if (chromium) { try { browser = await chromium.launch(); } catch (e) { browser = null; } }
  if (!browser) {
    console.log('(no Playwright Chromium here: browser checks skipped)');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-web-run-'));
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, compile(SITE).code);
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('file://' + file);
    await page.waitForTimeout(300);

    await t('browser: first page shows, menu marks it, footer stays below the pages', async () => {
      assert.strictEqual(await page.locator('.volt-page h2').textContent(), 'Hello');
      assert.strictEqual(await page.locator('.volt-menu a.on').textContent(), 'Home');
      const order = await page.evaluate(() => [...document.querySelector('#volt').children].map((c) => c.className || c.tagName));
      assert.ok(order.indexOf('volt-pages') < order.findIndex((c) => /volt-line/.test(c)), 'footer after the pages: ' + order);
      assert.strictEqual(await page.evaluate(() => getComputedStyle(document.querySelector('.volt-row')).display), 'grid');
    });

    await t('browser: go, choose with its change block, values kept across pages', async () => {
      await page.click('button:has-text("Order now")');
      await page.waitForTimeout(150);
      assert.ok(page.url().endsWith('#order'));
      assert.strictEqual(await page.title(), 'Order · Test Cafe');
      await page.click('.volt-options button:has-text("Americano")');
      assert.strictEqual(await page.locator('.volt-show').textContent(), 'You picked Americano');
      await page.goBack(); await page.waitForTimeout(150);
      await page.goForward(); await page.waitForTimeout(150);
      assert.strictEqual(await page.locator('.volt-options button.on >> nth=0').textContent(), 'Americano');
    });

    await t('browser: tell, then confirm No and Yes', async () => {
      await page.click('button:has-text("Place order")'); await page.waitForTimeout(100);
      assert.strictEqual(await page.locator('.volt-modal button').count(), 1, 'tell has one button');
      await page.keyboard.press('Enter'); await page.waitForTimeout(100);
      await page.fill('.volt-field input', 'Amina');
      await page.click('button:has-text("Place order")'); await page.waitForTimeout(100);
      await page.click('.volt-no'); await page.waitForTimeout(100);
      assert.ok(!(await page.locator('.volt-page').textContent()).includes('Thanks'));
      await page.click('button:has-text("Place order")'); await page.waitForTimeout(100);
      await page.click('.volt-yes'); await page.waitForTimeout(100);
      assert.ok((await page.locator('.volt-page').textContent()).includes('Thanks Amina at '));
      assert.strictEqual(await page.evaluate(() => Object.keys(localStorage).some((k) => k.endsWith(':last'))), true);
    });

    await t('browser: going to the page you are on redraws it and keeps typing focus', async () => {
      const f2 = path.join(dir, 'search.html');
      fs.writeFileSync(f2, compile('#html\nlet q = ""\nlet items = ["apple", "pear", "plum"]\npage "List" {\n  field q "Search" {\n    go "List"\n  }\n  for each it in items {\n    if contains(it, q) { print it }\n  }\n}\n').code);
      await page.goto('file://' + f2); await page.waitForTimeout(200);
      await page.click('.volt-field input');
      await page.keyboard.type('pe', { delay: 30 });
      await page.waitForTimeout(150);
      assert.strictEqual(await page.locator('.volt-page .volt-line').count(), 1);
      assert.strictEqual(await page.evaluate(() => document.activeElement.value), 'pe');
    });

    await t('browser: no errors', () => assert.deepStrictEqual(errors, []));
    await browser.close();
  }

  console.log(`website-test: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
