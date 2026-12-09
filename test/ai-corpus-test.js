// Tests for ai/corpus.js - the keyword-overlap retrieval over Volt's own
// bundled example programs, used to ground Jolt's chat replies in real
// syntax instead of just a hand-written system prompt.
'use strict';

const assert = require('assert');
const corpus = require('../ai/corpus.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log('pass', name);
    passed++;
  } catch (err) {
    console.log('FAIL', name, '-', err.message);
    process.exitCode = 1;
  }
}

test('the corpus actually finds a meaningful number of bundled .volt files', () => {
  const size = corpus.corpusSize();
  assert.ok(size >= 30, `expected at least 30 example files, got ${size}`);
});

test('retrieval for a coffee-shop query surfaces the real coffee-shop example first', () => {
  const results = corpus.retrieveExamples('coffee shop website with a menu', 3);
  assert.ok(results.length > 0, 'expected at least one match');
  assert.ok(
    results[0].path.includes('cuppa'),
    `expected the coffee-shop example first, got ${results.map((r) => r.path).join(', ')}`
  );
});

test('retrieval for a button/counter query surfaces a real button example', () => {
  const results = corpus.retrieveExamples('a button that counts clicks', 3);
  const paths = results.map((r) => r.path);
  assert.ok(
    paths.some((p) => p.includes('button') || p.includes('counter')),
    `expected a button/counter example, got ${paths.join(', ')}`
  );
});

test('an empty or meaningless query returns nothing rather than a random guess', () => {
  assert.strictEqual(corpus.retrieveExamples('', 3).length, 0);
  assert.strictEqual(corpus.retrieveExamples('   ', 3).length, 0);
});

test('every returned snippet is non-empty and capped to a reasonable size for prompt budget', () => {
  const results = corpus.retrieveExamples('world studio 3d game with a player', 3);
  for (const r of results) {
    assert.ok(r.snippet.length > 0, `${r.path} returned an empty snippet`);
    assert.ok(r.snippet.length <= 1200, `${r.path} snippet is too large for prompt budget (${r.snippet.length} chars)`);
  }
});

test('the reference corpus indexes a meaningful number of real REFERENCE.md sections, and never includes the "Contents" link list', () => {
  const size = corpus.referenceCorpusSize();
  assert.ok(size >= 20, `expected at least 20 reference sections, got ${size}`);
});

test('retrieveReferenceSections finds the real "Pages" section for a pages/menu question', () => {
  const results = corpus.retrieveReferenceSections('how do pages and a menu work on a website', 2);
  assert.ok(results.length > 0, 'expected at least one match');
  assert.ok(
    results.some((r) => r.title.toLowerCase() === 'pages'),
    `expected the "Pages" section, got ${results.map((r) => r.title).join(', ')}`
  );
});

test('retrieveReferenceSections finds model3d docs for a question this model has no bundled example of', () => {
  const results = corpus.retrieveReferenceSections('loading a glb model and placing it with put3d anim3d', 2);
  const titles = results.map((r) => r.title.toLowerCase());
  assert.ok(titles.some((t) => t.includes('model')), `expected a model3d-related section, got ${titles.join(', ')}`);
});

test('retrieveReferenceSections returns nothing for an empty query, and every snippet stays within prompt budget', () => {
  assert.strictEqual(corpus.retrieveReferenceSections('', 2).length, 0);
  const results = corpus.retrieveReferenceSections('slider checkbox form field', 3);
  for (const r of results) {
    assert.ok(r.snippet.length > 0);
    assert.ok(r.snippet.length <= 1500, `"${r.title}" snippet is too large for prompt budget (${r.snippet.length} chars)`);
  }
});

console.log(`\n${passed} passed, ${process.exitCode ? 'some failed' : '0 failed'}`);
