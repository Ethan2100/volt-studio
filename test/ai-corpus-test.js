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

console.log(`\n${passed} passed, ${process.exitCode ? 'some failed' : '0 failed'}`);
