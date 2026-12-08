// Tests the AI assistant's pure logic (grammar building, prompt building,
// the known-value injection fix) without loading the actual model - the
// model is a ~1.1GB download that doesn't belong in CI. The grammar and
// generation behavior were verified for real against the real compiler and
// a real browser render during development (see RELEASING.md).
//   Run with: node test/ai-assistant-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ai = require('../ai/assistant.js');
const { compile } = require('../compiler/volt');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('pass ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + (e && e.message)); }
}

(async () => {

await t('isModelDownloaded is false for a fresh/missing directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-'));
  assert.strictEqual(ai.isModelDownloaded(dir), false);
});

await t('isModelDownloaded is false for a tiny/partial file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-'));
  fs.mkdirSync(ai.getModelDir(dir), { recursive: true });
  fs.writeFileSync(ai.getModelPath(dir), 'not a real model');
  assert.strictEqual(ai.isModelDownloaded(dir), false);
});

await t('isModelDownloaded is true once the file is a plausible size', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-test-'));
  fs.mkdirSync(ai.getModelDir(dir), { recursive: true });
  // Sparse file - big enough to pass the size check without writing 1GB of real bytes.
  const fd = fs.openSync(ai.getModelPath(dir), 'w');
  fs.ftruncateSync(fd, 600 * 1024 * 1024);
  fs.closeSync(fd);
  assert.strictEqual(ai.isModelDownloaded(dir), true);
});

await t('buildGrammar only allows real CSS color words, not made-up ones', () => {
  const grammar = ai.buildGrammar();
  assert.ok(grammar.includes('"brown"'));
  assert.ok(!grammar.includes('"dark"'), "a bare 'dark' isn't a valid CSS color - it would silently fail to style anything");
});

await t('injectKnownValues replaces the title line with the real name, even if the model wrote something else', () => {
  const src = '#html\nbackground.color = "brown"\ntitle "class"\nprint "hi"\nheading "Menu"\nprint "a"\nprint "b"\n';
  const fixed = ai.injectKnownValues(src, { name: 'Ember & Oak' });
  assert.ok(fixed.includes('title "Ember & Oak"'));
  assert.ok(!fixed.includes('"class"'));
});

await t("injectKnownValues escapes quotes in the business name so it can't break out of the string", () => {
  const src = '#html\ntitle "placeholder"\n';
  const fixed = ai.injectKnownValues(src, { name: 'Bob\'s "Best" Cafe' });
  assert.ok(fixed.includes('title "Bob\'s \'Best\' Cafe"'));
});

await t('a program built from the grammar + a realistic generation actually compiles', () => {
  // This is what a real (grammar-constrained) generation looks like, with
  // injectKnownValues already applied - confirms the shape this module
  // produces is genuinely valid Volt, independent of the model itself.
  const src = ai.injectKnownValues(
    '#html\nbackground.color = "brown"\ntext.color = "white"\ntitle "class"\nprint "Welcome to Ember and Oak Coffee Shop!"\nheading "Drinks"\nprint "Caramel Latte"\nprint "Vanilla Latte"\n',
    { name: 'Ember and Oak Coffee Shop' }
  );
  const { code } = compile(src, { fileName: 'ai-gen.volt' });
  assert.ok(code.length > 0);
  assert.ok(code.includes('__title("Ember and Oak Coffee Shop")'), 'the real name should reach the compiled __title() call');
  assert.ok(!/__title\(\s*"class"\s*\)/.test(code), 'the bad placeholder should never reach __title()');
});

await t('looksDegenerate catches a repeated-word collapse (seen live: "classic" on every line) so it can be retried', () => {
  const degenerate = '#html\nbackground.color = "darkgreen"\ntext.color = "white"\ntitle "Ember & Oak"\nprint "classic"\nheading "classic"\nprint "classic"\nprint "classic"\n';
  const healthy = '#html\nbackground.color = "brown"\ntext.color = "white"\ntitle "Ember and Oak"\nprint "Welcome to Ember and Oak Coffee Shop!"\nheading "Drinks"\nprint "Caramel Latte"\nprint "Vanilla Latte"\n';
  assert.strictEqual(ai.looksDegenerate(degenerate), true);
  assert.strictEqual(ai.looksDegenerate(healthy), false);
});

await t('looksDegenerate also catches a half-repeated collapse (seen live: "text-align", "classical", "text-align", "text-align"), not just a full one', () => {
  const halfRepeated = '#html\nbackground.color = "brown"\ntext.color = "white"\ntitle "Ember & Oak"\nprint "text-align"\nheading "classical"\nprint "text-align"\nprint "text-align"\n';
  assert.strictEqual(ai.looksDegenerate(halfRepeated), true);
});

await t('looksDegenerate also catches just ONE exact duplicate line among otherwise-distinct ones (seen live, chat mode: two "pasty" lines identical, two others distinct - the old half-or-more threshold missed this)', () => {
  const oneDuplicate = '#html\nbackground.color = "orange"\ntext.color = "white"\ntitle "The Roasted Bean"\nprint "Welcome to The Roasted Bean"\nheading "About us"\nprint "We offer a wide variety of coffee drinks and a selection of pastries."\nprint "We offer a wide variety of coffee drinks and a selection of pastries."\n';
  assert.strictEqual(ai.looksDegenerate(oneDuplicate), true);
});

await t('buildUserPrompt and buildSystemPrompt produce non-empty, on-topic text', () => {
  const sys = ai.buildSystemPrompt();
  const user = ai.buildUserPrompt({ name: 'Ember & Oak', description: 'a cozy coffee shop' });
  assert.ok(sys.includes('#html'));
  assert.ok(user.includes('Ember & Oak'));
  assert.ok(user.includes('cozy coffee shop'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

})();
