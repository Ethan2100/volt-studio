// Tests for the chat-mode additions in ai/assistant.js: intent
// classification, name extraction, the widened-but-still-bounded
// grammar, and the grounding block that injects RAG examples + the
// user's open file into prompts.
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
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

test('paletteHintFor matches a coffee shop to a warm oat/brown palette, and falls back to a subject-drawn direction otherwise', () => {
  assert.match(assistant.paletteHintFor('a cozy coffee shop'), /oat|espresso|caramel|brown/i);
  assert.match(assistant.paletteHintFor('a neighborhood cafe'), /oat|espresso|caramel|brown/i);
  assert.ok(!/drawn from it/i.test(assistant.paletteHintFor('a coffee shop')), 'a matched hint should give a concrete direction, not fall through to the generic one');
  assert.match(assistant.paletteHintFor('a dog grooming service'), /drawn from it/i);
});

test('pictureRule returns null with no asset files, and otherwise only enumerates the exact files given', () => {
  assert.strictEqual(assistant.pictureRule([], ''), null);
  assert.strictEqual(assistant.pictureRule(null, ''), null);
  const g = assistant.pictureRule(['hero.svg', 'americano.svg'], '');
  assert.ok(g.includes('"hero.svg"'));
  assert.ok(g.includes('"americano.svg"'));
  assert.ok(!g.includes('cappuccino.svg'), 'should never offer a filename it was not given');
});

test('sanitizeAssetFiles caps the list and drops anything that could break out of the grammar string literal', () => {
  assert.deepStrictEqual(assistant.sanitizeAssetFiles(null), []);
  assert.deepStrictEqual(assistant.sanitizeAssetFiles(['a.svg', 'evil".svg', '  b.png  ']), ['a.svg', 'b.png']);
  const many = Array.from({ length: 20 }, (_, i) => `f${i}.svg`);
  assert.strictEqual(assistant.sanitizeAssetFiles(many).length, 12);
});

test('buildGrammarV2 with asset files adds an optional picture slot without disturbing the no-asset shape', () => {
  const withoutAssets = assistant.buildGrammarV2([]);
  assert.ok(!withoutAssets.includes('picture'), 'no picture rule should appear when there are no assets');
  const withAssets = assistant.buildGrammarV2(['hero.svg']);
  assert.ok(withAssets.includes('picture'));
  assert.ok(withAssets.includes('"hero.svg"'));
  assert.ok(!/root\s*::=.*[a-zA-Z_]\*/.test(withAssets), 'still no open "*" loop in root');
});

test('a program with a real picture line (as the widened v2 grammar can now produce) compiles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volt-ai-chat-'));
  fs.writeFileSync(path.join(dir, 'hero.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const program = [
    '#html',
    'background.color = "wheat"',
    'text.color = "chocolate"',
    'title "Ember and Oak"',
    'picture "hero.svg", "A steaming mug of coffee"',
    'print "A cozy neighborhood coffee shop."',
    'heading "What we serve"',
    'print "Hand-pulled espresso and fresh pastries."',
    'print "Warm seating for working or catching up."',
    '',
  ].join('\n');
  const { code } = compile(program, { fileName: 'ai-chat-gen.volt', baseDir: dir });
  assert.ok(code.length > 0);
});

test('buildMultiPageGrammar with asset files adds an optional picture slot to the Home page only', () => {
  const withoutAssets = assistant.buildMultiPageGrammar([]);
  assert.ok(!withoutAssets.includes('picture'));
  const withAssets = assistant.buildMultiPageGrammar(['hero.svg']);
  assert.ok(withAssets.includes('picture'));
  assert.ok(withAssets.includes('"hero.svg"'));
  assert.ok(!/root\s*::=.*[a-zA-Z_]\*/.test(withAssets), 'still no open "*" loop in root');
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
  assert.strictEqual(assistant.buildGroundingBlock([], null, []), '');
  const withReference = assistant.buildGroundingBlock([], null, [{ title: 'Pages', snippet: '### Pages\n\n`page "Order" { ... }`' }]);
  assert.ok(withReference.includes('Volt language reference'));
  assert.ok(withReference.includes('page "Order" { ... }'));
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

test('wantsMultiPage recognizes a multi-page/checkout flow but not an ordinary one-page request', () => {
  assert.strictEqual(assistant.wantsMultiPage('three web pages for main page the choosing for coffee then check out'), true);
  assert.strictEqual(assistant.wantsMultiPage('a site with a menu page and a checkout page'), true);
  assert.strictEqual(assistant.wantsMultiPage('make a site for "Cuppa Joy", a cozy coffee shop'), false);
});

test('classifyIntent recognizes the plural/checkout phrasing that a real user actually typed', () => {
  assert.strictEqual(assistant.classifyIntent('three web pages for main page the choosing for coffee then check out'), 'code');
});

test('classifyIntent recognizes a bare "website"/"site" request with no build verb (seen live: "a generic aesthetic coffeeshop order website" fell through to plain chatAnswer(), which has no grammar constraint, and the model hallucinated fake raw HTML instead of real Volt syntax)', () => {
  assert.strictEqual(assistant.classifyIntent('a generic aesthetic coffeeshop order website'), 'code');
  assert.strictEqual(assistant.classifyIntent('a cozy site for my bakery'), 'code');
});

test('buildMultiPageGrammar has no open loop over page blocks (each of the 3 fixed pages is its own named, non-repeating rule)', () => {
  const g = assistant.buildMultiPageGrammar();
  assert.ok(!/root\s*::=.*(homePage|menuPage|checkoutPage)\s*[*+]/.test(g), 'no page rule should be repeated with * or +');
  assert.ok(g.includes('Home') && g.includes('Menu') && g.includes('Checkout'));
});

test('a program shaped by the multi-page grammar actually compiles with real page/go/menu/tell syntax', () => {
  const program = [
    '#html',
    'theme "#E8D9BF", "#2B1B12", "#B23A48"',
    'title "Ember and Oak"',
    'menu "Home", "Menu", "Checkout"',
    '',
    'page "Home" {',
    '  heading "Welcome"',
    '  print "A cozy neighborhood coffee shop."',
    '  button "See the menu" {',
    '    go "Menu"',
    '  }',
    '}',
    '',
    'page "Menu" {',
    '  heading "Our coffee"',
    '  print "Cappuccino, Latte, Americano."',
    '  print "Fresh pastries daily."',
    '  button "Order now" {',
    '    go "Checkout"',
    '  }',
    '}',
    '',
    'page "Checkout" {',
    '  heading "Your order"',
    '  print "Review your order below."',
    '  button "Place order" {',
    '    tell "Thanks for your order!"',
    '  }',
    '}',
    '',
  ].join('\n');
  const { code } = compile(program, { fileName: 'ai-multipage-gen.volt' });
  assert.ok(code.length > 0, 'expected the multi-page program to compile to non-empty output');
  assert.ok(code.includes('__title("Ember and Oak")'));
});

test('withPriorContext recovers the original request when the user replies with just a name - real failure mode: "call it X" alone loses the "three pages...checkout" signal', () => {
  const history = [
    { role: 'user', text: 'three web pages for main page the choosing for coffee then check out' },
    { role: 'assistant', text: 'What should I call it, and describe it in a line?' },
  ];
  const context = assistant.withPriorContext(history, 'call it "The Roasted Bean"');
  assert.ok(context.includes('three web pages'));
  assert.ok(context.includes('The Roasted Bean'));
  assert.strictEqual(assistant.wantsMultiPage(context), true, 'the combined context should still trigger multi-page generation');
});

test('withPriorContext is a no-op for a standalone message with no earlier user turn', () => {
  assert.strictEqual(assistant.withPriorContext([], 'make a site for "Cuppa Joy"'), 'make a site for "Cuppa Joy"');
});

// --- UI Maker pieces ---------------------------------------------------

test('wantsUiPiece requires both a build verb and a UI noun - a bare mention or a bare verb is not enough', () => {
  assert.strictEqual(assistant.wantsUiPiece('add a button that says hi'), true);
  assert.strictEqual(assistant.wantsUiPiece('create a text box for the score'), true);
  assert.strictEqual(assistant.wantsUiPiece('how do buttons work in volt?'), false, 'a question about buttons, no build verb');
  assert.strictEqual(assistant.wantsUiPiece('add more detail to that explanation'), false, 'a build verb with no UI noun');
});

test('classifyUiKind picks button when asked, box otherwise', () => {
  assert.strictEqual(assistant.classifyUiKind('add a button that opens the shop'), 'button');
  assert.strictEqual(assistant.classifyUiKind('add a text box with the player name'), 'box');
});

test('buildUiPieceGrammar is a single fixed shape - label then action, no open loops', () => {
  const g = assistant.buildUiPieceGrammar();
  assert.ok(g.includes('root'));
  assert.ok(g.includes('label:'));
  assert.ok(g.includes('action:'));
  assert.ok(!/[*+]/.test(g.replace(/\{1,\d+\}/g, '')), 'no open-ended repetition operators outside the bounded character classes');
});

test('parseUiPieceOutput reads the label/action lines back out of the model output', () => {
  const piece = assistant.parseUiPieceOutput('label: "Buy a coffee"\naction: "Open the checkout page"');
  assert.strictEqual(piece.label, 'Buy a coffee');
  assert.strictEqual(piece.action, 'Open the checkout page');
});

test('parseUiPieceOutput falls back to a safe default label rather than an empty one', () => {
  const piece = assistant.parseUiPieceOutput('garbage, no labeled lines at all');
  assert.strictEqual(piece.label, 'Button');
  assert.strictEqual(piece.action, '');
});

test('actionImpliesScript treats an explicit "nothing" answer as no script, and a real action as one', () => {
  assert.strictEqual(assistant.actionImpliesScript("Nothing - it's just a label."), false);
  assert.strictEqual(assistant.actionImpliesScript(''), false);
  assert.strictEqual(assistant.actionImpliesScript('Open the checkout page'), true);
});

test('uiPieceLabelLooksBad catches the request echoed back as the label instead of a real short label (seen live with the 3B model)', () => {
  const description = 'add a button that opens the checkout page';
  assert.strictEqual(assistant.uiPieceLabelLooksBad('On the website, add a button that opens,', description), true);
  assert.strictEqual(assistant.uiPieceLabelLooksBad('Checkout', description), false);
  assert.strictEqual(assistant.uiPieceLabelLooksBad('button', description), true, 'a bare placeholder word');
  assert.strictEqual(assistant.uiPieceLabelLooksBad('', description), true, 'an empty label');
});

test('deriveFallbackUiText pulls a real label straight out of the request when the model fails twice in a row (seen live: the model echoed the whole request back as the label on both tries for this exact phrasing)', () => {
  const dest = assistant.deriveFallbackUiText('add a button that opens the checkout page', 'button');
  assert.strictEqual(dest.label, 'Checkout');
  assert.strictEqual(dest.action, 'Open the checkout page');

  const says = assistant.deriveFallbackUiText('add a button that says thanks for visiting', 'button');
  assert.strictEqual(says.label, 'Thanks For Visiting');
  assert.ok(says.action.includes('thanks for visiting'));

  const quoted = assistant.deriveFallbackUiText('add a button labeled "Buy Now"', 'button');
  assert.strictEqual(quoted.label, 'Buy Now');

  const generic = assistant.deriveFallbackUiText('add a button for the thing', 'button');
  assert.strictEqual(generic.label, 'Button');
});

// --- Web search + Pixabay photo search ----------------------------------

test('wantsPhotoSearch requires both a search verb and an image noun - a bare question about photos is not a search request', () => {
  assert.strictEqual(assistant.wantsPhotoSearch('find me a photo of a latte'), true);
  assert.strictEqual(assistant.wantsPhotoSearch('search for a picture of a coffee shop'), true);
  assert.strictEqual(assistant.wantsPhotoSearch('get me an image of espresso beans'), true);
  assert.strictEqual(assistant.wantsPhotoSearch('what is a photo?'), false, 'no search verb');
  assert.strictEqual(assistant.wantsPhotoSearch('find the Checkout page'), false, 'no image noun');
});

test('extractPhotoQuery pulls the subject out of common phrasings', () => {
  assert.strictEqual(assistant.extractPhotoQuery('find me a photo of a latte in a ceramic mug'), 'a latte in a ceramic mug');
  assert.strictEqual(assistant.extractPhotoQuery('search for a picture of espresso beans'), 'espresso beans');
  assert.strictEqual(assistant.extractPhotoQuery('get me an image showing a cozy coffee shop'), 'a cozy coffee shop');
  assert.strictEqual(assistant.extractPhotoQuery('find a picture'), null, 'no subject given');
});

test('buildGroundingBlock folds web search results into the prompt, clearly labeled as external, staying inert when there are none', () => {
  assert.strictEqual(assistant.buildGroundingBlock([], null, [], []), '');
  const withWeb = assistant.buildGroundingBlock([], null, [], [{ title: 'Photosynthesis', text: 'Photosynthesis converts light into chemical energy.' }]);
  assert.ok(withWeb.includes('web search'));
  assert.ok(withWeb.includes('Photosynthesis converts light into chemical energy.'));
});

test('buildChatAnswerPrompt threads web results into the user turn', () => {
  const { user } = assistant.buildChatAnswerPrompt({
    history: [],
    message: 'what is photosynthesis?',
    ragExamples: [],
    projectExcerpt: null,
    webResults: [{ title: 'Photosynthesis', text: 'Plants convert light into energy.' }],
  });
  assert.ok(user.includes('Plants convert light into energy.'));
});

console.log(`\n${passed} passed, ${process.exitCode ? 'some failed' : '0 failed'}`);
