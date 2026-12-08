// Tests for the chat-mode additions in ai/assistant.js: intent
// classification, name extraction, the widened-but-still-bounded
// grammar, and the grounding block that injects RAG examples + the
// user's open file into prompts.
'use strict';

const assert = require('assert');
const { compile } = require('../compiler/volt');
const assistant = require('../ai/assistant.js');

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

test('classifyIntent recognizes a build request as code, a question as chat', () => {
  assert.strictEqual(assistant.classifyIntent('make a site for "Cuppa Joy"'), 'code');
  assert.strictEqual(assistant.classifyIntent('build me a page for my bakery'), 'code');
  assert.strictEqual(assistant.classifyIntent('how do buttons work in volt?'), 'chat');
  assert.strictEqual(assistant.classifyIntent('what does #html do'), 'chat');
});

test('extractNameFromMessage pulls a quoted name out of a free-text request', () => {
  assert.strictEqual(assistant.extractNameFromMessage('make a page for "Cuppa Joy"'), 'Cuppa Joy');
});

test('extractNameFromMessage handles "call it X" and keeps a real multi-word name together', () => {
  assert.strictEqual(assistant.extractNameFromMessage('call it Ember and Oak and make it cozy'), 'Ember and Oak');
  assert.strictEqual(assistant.extractNameFromMessage('call it Ember and make it warm'), 'Ember');
});

test('extractNameFromMessage returns null rather than guessing when nothing is given', () => {
  assert.strictEqual(assistant.extractNameFromMessage('make a site about my bakery'), null);
});

test('buildGrammarV2 still only allows real CSS color words', () => {
  const g = assistant.buildGrammarV2();
  assert.ok(g.includes('"brown"'));
  assert.ok(!g.includes('"dark"'));
});

test('buildGrammarV2 has no open-ended loop (every repeating rule is a fixed, named, non-recursive slot)', () => {
  const g = assistant.buildGrammarV2();
  // The original repetition-collapse bug came from an open "stmt*"-style
  // loop. The root production should list each slot once (optionally
  // with a bounded "?"), never a bare "*" or "+" on a whole statement.
  assert.ok(!/root\s*::=.*[a-zA-Z_]\*/.test(g), 'root should not contain an open "*" loop');
  assert.ok(!/root\s*::=.*[a-zA-Z_]\+/.test(g), 'root should not contain an open "+" loop');
});

test('a program shaped by the v2 grammar (with the optional button slot used) actually compiles', () => {
  const program = [
    '#html',
    'background.color = "steelblue"',
    'text.color = "white"',
    'title "Ember and Oak"',
    'print "A cozy neighborhood coffee shop."',
    'heading "What we serve"',
    'print "Hand-pulled espresso and fresh pastries."',
    'print "Warm seating for working or catching up."',
    'button "Say hi" {',
    '  print "Thanks for stopping by!"',
    '}',
    '',
  ].join('\n');
  const { code } = compile(program, { fileName: 'ai-chat-gen.volt' });
  assert.ok(code.length > 0, 'expected the v2-shaped program to compile to non-empty output');
  assert.ok(code.includes('__title("Ember and Oak")'));
});

test('buildGroundingBlock folds retrieved examples and the open file into the prompt, staying inert when there are none', () => {
  assert.strictEqual(assistant.buildGroundingBlock([], null), '');
  const withExamples = assistant.buildGroundingBlock(
    [{ path: 'examples/02_button_counter.volt', snippet: 'button "Click me" {\n  count = count + 1\n}' }],
    null
  );
  assert.ok(withExamples.includes('examples/02_button_counter.volt'));
  assert.ok(withExamples.includes('count = count + 1'));
  const withProject = assistant.buildGroundingBlock([], '#html\ntitle "My Game"');
  assert.ok(withProject.includes('title "My Game"'));
});

test('buildChatAnswerPrompt puts grounding (RAG + open file) in the user turn, not the system prompt - verified live that this model ignores the same text in system', () => {
  const { system, user } = assistant.buildChatAnswerPrompt({
    history: [],
    message: 'what does my current file do?',
    ragExamples: [],
    projectExcerpt: '#html\ntitle "Dragon Quest"',
  });
  assert.ok(!system.includes('Dragon Quest'), 'the open file should not be folded into the system prompt');
  assert.ok(user.includes('Dragon Quest'), 'the open file should be folded into the user turn');
  assert.ok(user.includes('Question: what does my current file do?'));
});

console.log(`\n${passed} passed, ${process.exitCode ? 'some failed' : '0 failed'}`);
