// Volt Studio's built-in AI assistant: a small (3B parameter), local
// language model that writes simple Volt websites. It never leaves the
// computer and never calls out to an external AI API - it's a model file
// downloaded once and run locally with node-llama-cpp. (Started as the
// 1.5B variant of the same family; moved up to 3B for noticeably steadier
// label/text-field quality, at the cost of a bigger one-time download and
// somewhat slower generation on CPU-only machines - still well within
// what a modest laptop handles for a chat reply.)
//
// Why so small, and why grammar-constrained: a model this size can't
// reliably write a custom language's syntax from a text description alone
// (tried - it drifts into plain HTML or plain English). So generation is
// constrained with a formal grammar (GBNF) built from Volt's own
// #html syntax in docs/REFERENCE.md, which guarantees the output is
// syntactically valid Volt even though the model has never seen Volt
// before. The one thing the grammar can't guarantee is which exact words
// go in a free-text slot - and this exact model has a specific quirk
// where the page title slot sometimes comes out as a generic word like
// "class" instead of the real business name. Since we already know the
// real name (the user typed it), injectKnownValues() below replaces the
// title line outright rather than trusting the model to retype it.
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const corpus = require('./corpus.js');
const webAccess = require('../lib/web-access.js');

const MODEL_FILE = 'qwen2.5-3b-instruct-q4_k_m.gguf';
const MODEL_URL = 'https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf';
// Qwen2.5-3B-Instruct is Apache-2.0 licensed, same as the 1.5B model this
// replaced - it can be redistributed/bundled-via-download freely.
const MODEL_SIZE_HINT = 2104932768; // bytes, for a progress estimate before headers arrive
const MIN_VALID_SIZE = 500 * 1024 * 1024; // a completed download is always much bigger than this; catches partial/corrupt files

const VALID_COLORS = [
  'black', 'white', 'brown', 'cream', 'tan', 'beige', 'khaki', 'gold', 'navy', 'teal',
  'green', 'olive', 'maroon', 'crimson', 'coral', 'salmon', 'orange', 'peru', 'sienna',
  'chocolate', 'gray', 'silver', 'lavender', 'plum', 'pink', 'skyblue', 'steelblue',
  'forestgreen', 'darkgreen', 'darkslategray', 'ivory', 'linen', 'wheat',
];

// "tell it to use coffeeshop color schemes like warm oat and dark and
// light browns" - "Pick warm, fitting colors" alone wasn't specific enough
// (seen live: the model fell back to generic neutrals like #f5f5dc/#333333
// instead of anything that actually reads as a coffee shop). This gives a
// concrete, real-world palette per business type, in the same spirit as
// Ethan's standing preference to draw a palette from the subject itself
// rather than a generic default. Order matters: first match wins, and an
// unmatched description still gets a direction (subject-drawn, not generic)
// rather than silently falling back to "pick something warm".
const PALETTE_HINTS = [
  { test: /\b(coffee|cafe|café|espresso|latte|cappuccino|barista|roaster(?:y)?)\b/, hint: 'Coffee-shop colors: a warm oat/cream background, dark espresso-brown text, and a lighter caramel or light-brown accent for buttons - not generic blues or purples.' },
  { test: /\b(bakery|bread|pastry|patisserie)\b/, hint: 'Bakery colors: a warm cream or flour-white background, deep chocolate-brown text, and a soft terracotta or honey accent.' },
  { test: /\b(florist|flower|bouquet|plant shop|nursery)\b/, hint: 'Florist colors: a soft off-white background, deep forest-green text, and a warm petal-pink or coral accent.' },
  { test: /\b(bar|pub|cocktail|brewery|beer)\b/, hint: 'Bar colors: a dark charcoal or near-black background, warm cream text, and a brass or amber accent.' },
];

function paletteHintFor(description) {
  const d = String(description || '').toLowerCase();
  const hit = PALETTE_HINTS.find((p) => p.test.test(d));
  return hit ? hit.hint : 'Pick colors that visually suggest the real business described, drawn from it - never a generic default palette.';
}

function getModelDir(userDataPath) {
  return path.join(userDataPath, 'ai-model');
}
function getModelPath(userDataPath) {
  return path.join(getModelDir(userDataPath), MODEL_FILE);
}
function isModelDownloaded(userDataPath) {
  try {
    return fs.statSync(getModelPath(userDataPath)).size > MIN_VALID_SIZE;
  } catch {
    return false;
  }
}

function buildGrammar() {
  const colorAlt = VALID_COLORS.map((c) => `"${c}"`).join('|');
  return [
    'root       ::= "#html\\n" "background.color = " color "\\n" "text.color = " color "\\n" "title " shorttext "\\n" "print " medtext "\\n" "heading " shorttext "\\n" item item',
    'item       ::= "print " medtext "\\n"',
    `color      ::= "\\"" ("#" [0-9a-fA-F]{3,6} | (${colorAlt})) "\\""`,
    "shorttext  ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,40} \"\\\"\"",
    "medtext    ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,140} \"\\\"\"",
  ].join('\n');
}

function buildSystemPrompt(assetFiles) {
  const pictureNote = assetFiles && assetFiles.length
    ? ` This project already has real picture files you can use: ${assetFiles.map((f) => `"${f}"`).join(', ')}. If one actually fits the business, add one line right after "title": picture "<filename>", "<short alt text>" - use a filename exactly as given, never invent one, and skip this line entirely if none of them fit.`
    : '';
  return `You write Volt code for the #html target (a simple website language). Real syntax:

#html
background.color = "#101522"
text.color = "white"
title "Night Mode"
print "Dark background, easy-to-read text - no CSS needed."
button "Click me" {
  print "Clicked!"
}

Rules: "title" sets the big page heading. It MUST be exactly the business's name, taken word-for-word from the request - never a generic word like "class" or "title". "heading" is a smaller section heading. "print" adds a line of text. "background.color"/"text.color" set page colors (hex or a plain color word). Write short, real, on-topic content - never placeholder text.${pictureNote}`;
}

function buildUserPrompt({ name, description }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Site';
  const d = String(description || '').trim().slice(0, 300) || 'a small business';
  return `Make a one-page website for "${n}", ${d}. ${paletteHintFor(d)} Include a welcome message, a short about line, a heading for a second section, and two items under it.`;
}

function injectKnownValues(voltSource, { name }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Site';
  const escaped = n.replace(/"/g, "'");
  return voltSource.replace(/^title\s+"[^"]*"\s*$/m, `title "${escaped}"`);
}

// --- Chat mode -------------------------------------------------------
//
// Arc is conversational (see plugins/ai-assistant/index.html), but code
// it hands back is still generated on the same "short lease" as the
// original one-shot form: grammar-constrained decoding, never free text.
// What chat mode adds on top:
//  - RAG grounding: every reply (code or plain chat) is given a few real
//    Volt programs pulled live from this repo's own examples/ and
//    plugins/ directories (ai/corpus.js), picked by keyword overlap with
//    what the user just asked. That's the "ridiculous amount of
//    programs" teaching it real syntax by example, not just rules.
//  - User-data grounding: the panel sends the currently-open document's
//    source as context, so Arc can talk about (and build on top of)
//    the user's actual project, not just generic one-page sites.
//  - A slightly wider, but still fully enumerable, grammar (see
//    buildGrammarV2 below) - one new optional slot (a button), not an
//    open-ended "write whatever" loop.
// Plain chat replies (no code requested) use no grammar at all, since
// they're never inserted into the user's program - but they're still
// bounded (short maxTokens, low temperature, grounded in real examples)
// rather than a fully open-ended chatbot.

const PROJECT_EXCERPT_MAX_CHARS = 2200;
const RAG_SNIPPETS_PER_TURN = 2;
const REFERENCE_SECTIONS_PER_TURN = 2;
const HISTORY_TURNS_KEPT = 8; // user+assistant pairs
// "give it larger context" - Qwen2.5-3B-Instruct natively supports up to
// 32768 tokens, but llama.cpp allocates its KV cache up front for however
// much of that a context asks for, so doubling (not maxing it out) is the
// difference between "room for REFERENCE.md excerpts + more history + a
// bigger project file" and quietly eating a lot more RAM on whatever
// laptop this is running on for headroom that would rarely get used.
const GENERATION_CONTEXT_SIZE = 8192;

// "allow it to use my assets" - when the project already has real picture
// files sitting next to the .volt file, this lets the model place ONE of
// them with a real 'picture "file.svg", "alt text"' line, rather than
// describing a shop with no pictures at all or (if it could write anything)
// inventing a filename that doesn't exist. Grammar-constrained decoding
// does the safety work here, the same way VALID_COLORS does for colors:
// "filename" is an exact enumeration of the real files handed in, so the
// model can physically only ever pick a name that's actually there - there
// is nothing left for the compiler's "can't find the picture" error to
// catch later. `indent` matches whatever the surrounding template uses
// (none at the top level, two spaces inside a page { ... } block).
function pictureRule(assetFiles, indent) {
  if (!assetFiles || !assetFiles.length) return null;
  const fileAlt = assetFiles.map((f) => `"${String(f).replace(/"/g, '')}"`).join(' | ');
  return [
    `pic        ::= "${indent || ''}picture \\"" filename "\\", " shorttext "\\n"`,
    `filename   ::= ${fileAlt}`,
  ].join('\n');
}

function buildGrammarV2(assetFiles) {
  // Same core template as buildGrammar(), plus one optional, fixed-shape
  // slot (a button with a single canned print in its body). Still zero
  // open loops - "cta" either appears once or not at all, so there's
  // nothing for grammar-constrained decoding to repeat into a collapse.
  const colorAlt = VALID_COLORS.map((c) => `"${c}"`).join('|');
  const pic = pictureRule(assetFiles, '');
  const rules = [
    `root       ::= "#html\\n" "background.color = " color "\\n" "text.color = " color "\\n" "title " shorttext "\\n" ${pic ? 'pic? ' : ''}"print " medtext "\\n" "heading " shorttext "\\n" item item cta?`,
    'item       ::= "print " medtext "\\n"',
    'cta        ::= "button " shorttext " {\\n  print " medtext "\\n}\\n"',
    `color      ::= "\\"" ("#" [0-9a-fA-F]{3,6} | (${colorAlt})) "\\""`,
    "shorttext  ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,40} \"\\\"\"",
    "medtext    ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,140} \"\\\"\"",
  ];
  if (pic) rules.push(pic);
  return rules.join('\n');
}

// A real multi-page Volt site (docs/REFERENCE.md "Websites: pages, menus
// and forms") - theme + title + menu, then one page { ... } block per
// page, linked with button-triggered go "PageName". The three pages and
// their names (Home / Menu / Checkout) are FIXED, not something the model
// chooses - this is the same fixed-sequential-template approach as
// buildGrammar/buildGrammarV2, just applied to a shop's natural shape
// (browse -> order -> checkout) instead of a single page. A general
// "however many pages you want" grammar would need an open loop over
// page blocks, and that open-loop-over-repeatable-structure shape is
// exactly what caused the original repetition-collapse bug - so instead
// of generalizing, this adds one more proven, bounded template alongside
// the single-page one, rather than trying to make either one looser.
function buildMultiPageGrammar(assetFiles) {
  const colorAlt = VALID_COLORS.map((c) => `"${c}"`).join('|');
  const pic = pictureRule(assetFiles, '  ');
  const rules = [
    'root       ::= "#html\\n" "theme " color ", " color ", " color "\\n" "title " shorttext "\\n" "menu \\"Home\\", \\"Menu\\", \\"Checkout\\"\\n\\n" homePage "\\n" menuPage "\\n" checkoutPage',
    `homePage    ::= "page \\"Home\\" {\\n" ${pic ? 'pic? ' : ''}"  heading " shorttext "\\n" "  print " medtext "\\n" "  button \\"See the menu\\" {\\n" "    go \\"Menu\\"\\n" "  }\\n" "}\\n"`,
    'menuPage    ::= "page \\"Menu\\" {\\n" "  heading " shorttext "\\n" "  print " medtext "\\n" "  print " medtext "\\n" "  button \\"Order now\\" {\\n" "    go \\"Checkout\\"\\n" "  }\\n" "}\\n"',
    'checkoutPage ::= "page \\"Checkout\\" {\\n" "  heading " shorttext "\\n" "  print " medtext "\\n" "  button \\"Place order\\" {\\n" "    tell " shorttext "\\n" "  }\\n" "}\\n"',
    `color      ::= "\\"" ("#" [0-9a-fA-F]{3,6} | (${colorAlt})) "\\""`,
    "shorttext  ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,40} \"\\\"\"",
    "medtext    ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,140} \"\\\"\"",
  ];
  if (pic) rules.push(pic);
  return rules.join('\n');
}

function buildMultiPageSystemPrompt(assetFiles) {
  const pictureNote = assetFiles && assetFiles.length
    ? ` This project already has real picture files you can use: ${assetFiles.map((f) => `"${f}"`).join(', ')}. If one actually fits the business, add one line right after the Home page's "{": picture "<filename>", "<short alt text>" - use a filename exactly as given, never invent one, and skip this line entirely if none of them fit.`
    : '';
  return `You write Volt code for the #html target - specifically a small multi-page website. Real syntax:

#html
theme "#E8D9BF", "#2B1B12", "#B23A48"
title "Cuppa Joy"
menu "Home", "Menu", "Checkout"

page "Home" {
  heading "Sit down. Stay a while."
  print "Small batch coffee, roasted every Monday."
  button "Buy a coffee" { go "Menu" }
}

page "Menu" {
  heading "Our coffee"
  print "Cappuccino, Latte, Americano."
  button "Order now" { go "Checkout" }
}

page "Checkout" {
  heading "Your order"
  print "Review your order below."
  button "Place order" { tell "Thanks for your order!" }
}

Rules: "theme" sets the site's three brand colours (page, text, accent). "title" MUST be exactly the business's name, word-for-word from the request - never a placeholder. "page \\"Name\\" { ... }" is one page; "go \\"Name\\"" inside a button jumps to it. "heading" is a section heading, "print" is a line of text, "tell" is a popup message. Write short, real, on-topic content for a real business - never placeholder text.${pictureNote}`;
}

function buildMultiPageUserPrompt({ name, description }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Shop';
  const d = String(description || '').trim().slice(0, 300) || 'a small business';
  return `Make a 3-page website for "${n}", ${d}: a Home page that welcomes visitors, a Menu page describing what's on offer, and a Checkout page that thanks the customer for ordering. ${paletteHintFor(d)}`;
}

// --- UI Maker pieces ---------------------------------------------------
//
// "give it safe access to the whole of volt so that it can also do small
// stuff like creating the ui and coding it" - this lets Arc add a single
// UI Maker element (a box/label or a button) to the project's shared
// game-data file, on the same short-lease principle as everything else:
// the model only ever supplies a couple of bounded free-text fields
// (reusing the same shorttext/medtext character-class rules as the site
// grammars), and every structural/positional field (x, y, size, color,
// padding, radius...) is filled in by code, copied exactly from UI
// Maker's own "Add Button"/"Add Box" defaults - so a Arc-made piece is
// indistinguishable from one a person placed by hand, never a model
// invention. The actual read/append/write of the project's game-data file
// happens in renderer.js (it owns the project root), gated behind an
// explicit confirm step in the chat panel, exactly like the existing
// code-insert flow. V1 intentionally covers two kinds only - button and
// box/label - the ones a text request can unambiguously ask for; prompt/
// dialogue/tracker pieces can follow the same pattern later.
function wantsUiPiece(message) {
  const m = String(message || '').toLowerCase();
  const hasBuildVerb = /\b(add|make|build|create|put|place|insert|wire)\b/.test(m);
  const namesUiNoun = /\bbutton\b|\btext box\b|\bui (piece|element)\b|\b(a|an) (label|box)\b|\bhud\b/.test(m);
  return hasBuildVerb && namesUiNoun;
}

function classifyUiKind(message) {
  return /\bbutton\b/.test(String(message || '').toLowerCase()) ? 'button' : 'box';
}

// "give it search access and access to pixabay" - these two are plain
// functions, not generation: deciding WHAT the user wants (a stock photo,
// and what to search for) needs no model call at all, so it's done the
// same deterministic, pattern-matching way as classifyIntent/wantsUiPiece
// above. Actually reaching Pixabay needs the user's API key and a
// project root to save into, neither of which this module has - so chat()
// below only ever returns the extracted search query; main.js/renderer.js
// (which already own settings and project-root approval, same as every
// other privileged action) do the real network call and file write.
function wantsPhotoSearch(message) {
  const m = String(message || '').toLowerCase();
  const hasSearchVerb = /\b(find|search(?: for)?|look for|get me|show me|pick)\b/.test(m);
  const namesImageNoun = /\b(photo|picture|image|pic)s?\b/.test(m);
  return hasSearchVerb && namesImageNoun;
}

function extractPhotoQuery(message) {
  const m = String(message || '').trim();
  const ofMatch = m.match(/\b(?:photo|picture|image|pic)s?\s+(?:of|for|showing)\s+(.+?)[.!?]*$/i);
  if (ofMatch) return ofMatch[1].trim().slice(0, 100) || null;
  const stripped = m
    .replace(/^.*?\b(?:find|search(?: for)?|look for|get me|show me|pick)\b/i, '')
    .replace(/\b(?:a|an|the|photo|picture|image|pic)s?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped ? stripped.slice(0, 100) : null;
}

// --- Project file access ("give it some desktop access") ---------------
//
// Same division of labor as Pixabay above: deciding WHAT the user is
// asking for - the project's file list, one file's contents, or a new/
// changed file's name and content - needs no model call, so it's done the
// same deterministic, pattern-matching way. The actual read/write never
// happens in this module: main.js/renderer.js do it, through the exact
// same approvedProjectRoots-gated project:list/readScript/writeScript/
// createScript channels the editor's own file explorer already uses, so
// Arc never gains a path or a permission the user hasn't already granted
// by opening that project folder.
function wantsFileList(message) {
  const m = String(message || '').toLowerCase();
  return /\b(what|which)\s+files\b/.test(m)
    || /\blist\s+(my\s+|the\s+|all\s+)?(project\s+)?files\b/.test(m)
    || /\bwhat'?s\s+in\s+(this|my)\s+project\b/.test(m)
    || /\bshow\s+me\s+(the\s+|my\s+)?(project\s+)?files\b/.test(m);
}

// A plain `name.volt` token - deliberately narrow (only the project's own
// script files, matching what project:list/listVoltFiles actually lists)
// so an ordinary sentence ("I'm not sure what's going on.") can never be
// misread as a filename, and so Arc never offers to touch the project's
// other files (game data, assets) through this chat path.
const FILE_TOKEN_RE = /\b([\w-]+\.volt)\b/i;

function wantsFileRead(message) {
  const m = String(message || '');
  const verb = /\b(read|open|show me|what'?s in|cat|look at)\b/i.test(m);
  return verb && FILE_TOKEN_RE.test(m);
}

function extractFileName(message) {
  const m = String(message || '').match(FILE_TOKEN_RE);
  return m ? m[1] : null;
}

function wantsFileWrite(message) {
  const m = String(message || '');
  const verb = /\b(create|add|make|write)\s+a?\s*file\b/i.test(m);
  return verb && FILE_TOKEN_RE.test(m);
}

// Pulls the content out of a request like 'create a file called foo.volt
// with "fn greet() { print "hi" }"' or 'add a file bar.txt containing:
// hello' - whatever text follows the usual hand-off word, quoted or not.
// Returns null (never a guess) when the user hasn't actually supplied
// content, so chat() can ask for it instead of writing an empty file.
function extractFileContent(message) {
  const m = String(message || '');
  const after = m.match(/\b(?:with|containing|that says|that contains)\s*:?\s*(.+)$/is);
  if (!after) return null;
  let content = after[1].trim();
  const quoted = content.match(/^["'`]([\s\S]+)["'`]$/);
  if (quoted) content = quoted[1];
  return content.trim() || null;
}

// --- UI Maker multi-screen order flows ----------------------------------
//
// "make a full coffeeshop website... to be done in ui maker" - distinct
// from both the single-piece UI Maker feature above (one box/button) and
// the #html multi-page site generator: this builds a connected 3-screen
// UI Maker flow (pick order type -> choose an item -> checkout), wired
// with real screen-navigation buttons, in one go. Same fixed-shape
// discipline as buildMultiPageGrammar: the screen structure and
// navigation wiring are always exactly these three screens, built
// entirely in code below (buildUiFlowScreens) - the model only ever
// supplies the handful of business-specific free-text fields (three menu
// item names and a thank-you line), the same short-lease principle as
// every other grammar in this file. The checkout word is checked with a
// regex that also matches "check out" as two words (seen live in the
// request that prompted this).
const CHECKOUT_WORD_RE = /\bcheck\s*-?\s*out\b/i;
function wantsUiFlow(message) {
  const m = String(message || '');
  const mentionsUiMaker = /\bui\s*maker\b/i.test(m);
  const mentionsScreens = /\bscreens?\b/i.test(m) || CHECKOUT_WORD_RE.test(m);
  const mentionsOrderFlow = /\border\b/i.test(m) || /\btake\s*-?\s*out\b/i.test(m) || /\bchoose\b/i.test(m) || CHECKOUT_WORD_RE.test(m);
  return mentionsUiMaker && mentionsScreens && mentionsOrderFlow;
}

// Pulls the category of thing being chosen ("choose a drink" -> "drink")
// so the flow's middle screen and its generated items fit what was asked
// for, rather than always assuming "drink". Falls back to a generic noun
// when nothing specific was named.
function extractFlowItemNoun(message) {
  const m = String(message || '');
  const choose = m.match(/\bchoose\s+(?:an?\s+)?([a-z]+)/i);
  return choose ? choose[1].toLowerCase() : 'item';
}

function buildUiFlowGrammar() {
  return [
    'root    ::= "item1: " shorttext "\\nitem2: " shorttext "\\nitem3: " shorttext "\\nthanks: " medtext',
    "shorttext ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,30} \"\\\"\"",
    "medtext   ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,120} \"\\\"\"",
  ].join('\n');
}

function buildUiFlowSystemPrompt(itemNoun) {
  const noun = itemNoun || 'item';
  return `You are helping design a real business's ordering flow for a UI. Reply with exactly four lines, nothing else, no other words:
item1: "..."
item2: "..."
item3: "..."
thanks: "..."
Each "item" is the short name of a real ${noun} this business would actually sell (a few words, title case) - never a placeholder and never just the word "${noun}" itself. "thanks" is one short sentence thanking the customer after they place their order.

Example:
item1: "Cappuccino"
item2: "Latte"
item3: "Cold Brew"
thanks: "Thanks for your order - we'll have it ready shortly!"`;
}

function buildUiFlowUserPrompt({ name, description, itemNoun }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Shop';
  const d = String(description || '').trim().slice(0, 300) || 'a small business';
  const noun = itemNoun || 'item';
  return `Business: "${n}", ${d}. List three real ${noun}s this business would sell, and a short thank-you line for after checkout.`;
}

function parseUiFlowOutput(raw) {
  const text = String(raw || '');
  const grab = (key) => (text.match(new RegExp(key + ':\\s*"([^"]*)"', 'i')) || [])[1];
  return {
    item1: (grab('item1') || '').trim(),
    item2: (grab('item2') || '').trim(),
    item3: (grab('item3') || '').trim(),
    thanks: (grab('thanks') || '').trim(),
  };
}

// Same "treating the slot name as the answer" failure mode as
// uiPieceLabelLooksBad, plus a check for the model repeating the same
// item three times - checked before PLACEHOLDER_BODIES is declared below,
// so this is called lazily from chat(), by which point the file has
// finished loading and the const is defined.
function uiFlowLooksDegenerate(flow, itemNoun) {
  const vals = [flow.item1, flow.item2, flow.item3, flow.thanks].map((v) => String(v || '').trim().toLowerCase());
  if (vals.some((v) => !v)) return true;
  const bad = new Set([...PLACEHOLDER_BODIES, String(itemNoun || '').toLowerCase()]);
  if (bad.has(vals[0]) || bad.has(vals[1]) || bad.has(vals[2])) return true;
  if (vals[0] === vals[1] || vals[1] === vals[2] || vals[0] === vals[2]) return true;
  return false;
}

// Deterministic, model-free fallback (same role as deriveFallbackUiText)
// for when the model can't produce three distinct, real-sounding items
// even on a retry.
function deriveFallbackUiFlow(itemNoun) {
  const generic = {
    drink: ['House Blend', 'Latte', 'Cold Brew'],
    coffee: ['House Blend', 'Latte', 'Cold Brew'],
    food: ['Chef Special', 'Daily Combo', 'Side Dish'],
  };
  const items = generic[String(itemNoun || '').toLowerCase()] || ['Classic', 'Special', 'Combo'];
  return { item1: items[0], item2: items[1], item3: items[2], thanks: 'Thanks for your order!' };
}

// Pure data: the fixed 3-screen plan (Order Type -> Choose a <noun> ->
// Checkout), business content filled in from the model's (or the
// fallback's) output. Returns declarative screens/elements only -
// real screen ids, element ids, and the actual game-data read/write all
// happen in renderer.js's applyAiUiFlow, which owns the project root,
// exactly like applyAiUiPiece does for a single piece. targetScreen here
// is an INDEX into this returned array, not a real id yet - renderer.js
// resolves it once the real screens (and their real ids) exist.
function buildUiFlowScreens({ name, itemNoun, flow }) {
  const noun = titleCaseShort(itemNoun || 'Item');
  const shopName = String(name || 'This shop').trim();
  return [
    {
      name: 'Order Type',
      visibleAtStart: true,
      elements: [
        { kind: 'box', text: `${shopName} - How would you like to order?` },
        { kind: 'button', text: 'Dine In', action: 'showScreen', targetScreen: 1 },
        { kind: 'button', text: 'Takeout', action: 'showScreen', targetScreen: 1 },
      ],
    },
    {
      name: `Choose a ${noun}`,
      visibleAtStart: false,
      elements: [
        { kind: 'box', text: `Choose a ${noun.toLowerCase()}` },
        { kind: 'button', text: flow.item1, action: 'showScreen', targetScreen: 2 },
        { kind: 'button', text: flow.item2, action: 'showScreen', targetScreen: 2 },
        { kind: 'button', text: flow.item3, action: 'showScreen', targetScreen: 2 },
      ],
    },
    {
      name: 'Checkout',
      visibleAtStart: false,
      elements: [
        { kind: 'box', text: 'Review your order, then place it below.' },
        { kind: 'button', text: 'Place Order', action: 'script', script: flow.thanks },
      ],
    },
  ];
}

// Same shape as generateUiPiece - one bounded free-text call, grammar-
// constrained, no RAG (this has nothing to do with Volt syntax).
async function generateUiFlow(runtime, { name, description, itemNoun }, temperature) {
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await runtime.model.createContext({ threads, contextSize: 4096 });
  try {
    const session = new runtime.LlamaChatSession({ contextSequence: context.getSequence() });
    const grammar = new runtime.LlamaGrammar(runtime.llama, { grammar: buildUiFlowGrammar() });
    const system = buildUiFlowSystemPrompt(itemNoun);
    const raw = await session.prompt(buildUiFlowUserPrompt({ name, description, itemNoun }), {
      systemPrompt: system,
      maxTokens: 220,
      grammar,
      temperature,
    });
    return parseUiFlowOutput(raw);
  } finally {
    await context.dispose();
  }
}

function buildUiPieceGrammar() {
  // Always asks for both a label and an action line; for a 'box' piece the
  // action line is simply unused. One fixed shape, no open loops.
  return [
    'root    ::= "label: " shorttext "\\naction: " medtext',
    "shorttext ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,40} \"\\\"\"",
    "medtext   ::= \"\\\"\" [A-Za-z0-9 &'.,!?-]{1,140} \"\\\"\"",
  ].join('\n');
}

function buildUiPieceSystemPrompt(kind) {
  const what = kind === 'button' ? 'a single button' : 'a single text label/box';
  const example =
    kind === 'button'
      ? 'Request: add a button that opens the checkout page\nlabel: "Checkout"\naction: "Open the checkout page"'
      : 'Request: add a text box with a welcome message\nlabel: "Welcome!"\naction: "Nothing - it\'s just a label."';
  return `You are helping design ${what} for a game or app's UI. The "Request" line is an instruction from the developer, describing what they want - it is NEVER the label text itself, so never copy it or paraphrase it as the label. Reply with exactly two lines, nothing else, no other words:
label: "..."
action: "..."
"label" is the short text actually printed on the ${kind === 'button' ? 'button' : 'label'} - a few words only (like a real UI would show), title case, never a restatement of the request and never a placeholder word. "action" is one short plain-English sentence describing what should happen when ${kind === 'button' ? 'the button is clicked' : 'this is shown'} - if nothing specific is implied, write exactly "Nothing - it's just a label.".

Example:
${example}`;
}

function buildUiPieceUserPrompt({ description, kind }) {
  const d = String(description || '').trim().slice(0, 240) || (kind === 'button' ? 'a button' : 'a text label');
  return `Request: ${d}`;
}

function parseUiPieceOutput(raw) {
  const text = String(raw || '');
  const label = (text.match(/label:\s*"([^"]*)"/i) || [])[1];
  const action = (text.match(/action:\s*"([^"]*)"/i) || [])[1];
  return {
    label: (label || '').trim() || 'Button',
    action: (action || '').trim(),
  };
}

// Catches the 3B-model failure seen live: instead of inventing a short
// label, it echoed the request back almost verbatim as the "label" (e.g.
// request "add a button that opens the checkout page" -> label "On the
// website, add a button that opens,"). A real UI label is short; a
// request restated as a label is not, and it or the placeholder bodies
// above are the only ways this grammar's bounded output can still be
// unusable despite being syntactically valid.
function uiPieceLabelLooksBad(label, description) {
  const l = String(label || '').trim().toLowerCase();
  if (!l || PLACEHOLDER_BODIES.has(l)) return true;
  if (l.length > 28) return true;
  const d = String(description || '').trim().toLowerCase();
  return d.length >= 12 && l.includes(d.slice(0, 12));
}

function titleCaseShort(text) {
  return String(text || '')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 40);
}

// Deterministic, model-free fallback for when the model echoes the whole
// request back as the "label" twice in a row (seen live: "add a button
// that opens the checkout page" -> "How can I add a button that opens
// the 'X" on one try and "On the product page, add a button that," on a
// retry - the exact same request failing a different way each time, so a
// third model call wouldn't be a reliable fix). Rather than keep
// re-rolling the model, pull the label straight out of the request with
// a few common phrasings - the same short-lease principle as everything
// else here: when the model can't be trusted, fall back to something
// bounded and predictable instead of showing broken text.
function deriveFallbackUiText(description, kind) {
  const raw = String(description || '').trim();
  const quoted = raw.match(/"([^"]{1,40})"|'([^']{1,40})'/);
  if (quoted) {
    const text = (quoted[1] || quoted[2]).trim();
    return { label: text.slice(0, 40), action: kind === 'button' ? `Say "${text}"` : '' };
  }
  const saysMatch = raw.match(/\bsays?\s+(.+?)[.!]*$/i);
  if (saysMatch) {
    const text = saysMatch[1].trim();
    return { label: titleCaseShort(text), action: kind === 'button' ? `Say "${text}"` : '' };
  }
  const destMatch = raw.match(/\b(?:opens?|goes? to|navigates? to|links? to|shows?)\s+(?:the\s+)?([a-z0-9 '&-]+?)(?:\s+page)?[.!?]*$/i);
  if (destMatch) {
    const dest = destMatch[1].trim();
    return { label: titleCaseShort(dest), action: kind === 'button' ? `Open the ${dest} page` : '' };
  }
  return { label: kind === 'button' ? 'Button' : 'Label text', action: '' };
}

// A described action only becomes a real script when it clearly asks for
// one (vs. a plain label/button with no behavior) - otherwise Arc leaves
// the button's script slot empty, exactly like UI Maker's own default for
// a freshly-added button before a person wires it up.
function actionImpliesScript(action) {
  const a = String(action || '').trim().toLowerCase();
  if (!a) return false;
  return !/^nothing\b|^no action\b|^none\b|^n\/a\b/.test(a);
}

// No RAG grounding here, unlike site generation - this task has nothing
// to do with Volt syntax (there's no code in the output), so pulling in
// whole example .volt programs just dilutes the model's attention on the
// one thing that actually matters: reading the worked example in the
// system prompt and following its label-vs-action distinction.
async function generateUiPiece(runtime, { kind, description }, temperature) {
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await runtime.model.createContext({ threads, contextSize: 4096 });
  try {
    const session = new runtime.LlamaChatSession({ contextSequence: context.getSequence() });
    const grammar = new runtime.LlamaGrammar(runtime.llama, { grammar: buildUiPieceGrammar() });
    const system = buildUiPieceSystemPrompt(kind);
    const raw = await session.prompt(buildUiPieceUserPrompt({ description, kind }), {
      systemPrompt: system,
      maxTokens: 150,
      grammar,
      temperature,
    });
    return parseUiPieceOutput(raw);
  } finally {
    await context.dispose();
  }
}

// Decides whether a chat message is asking Arc to produce/insert code
// (which must go through the grammar) or is a plain question/remark
// (which gets an ungrammared, bounded text reply - never inserted
// anywhere, so it doesn't need to be syntactically valid Volt).
function classifyIntent(message) {
  const m = String(message || '').toLowerCase();
  // "website"/"site" alone (not just "a site for X") is included because of
  // a real failure found live: "a generic aesthetic coffeeshop order
  // website" has no verb this regex originally looked for, so it fell
  // through to plain chatAnswer() - which has no grammar constraint and
  // isn't grounded for code at all - and the model happily hallucinated
  // fake raw HTML/CSS (not even real Volt syntax) instead of refusing or
  // asking a clarifying question. Wanting "a ... website" is a strong
  // enough signal on its own to route to the grammar-constrained builder.
  return /\b(make|build|create|write|generate|insert|put together|code (me|for|up)|a (page|site|website) for|pages? for|checkout|check out|website|site)\b/.test(m)
    ? 'code'
    : 'chat';
}

// A build request that names more than one page (a menu/browse/checkout
// flow, "three pages", etc.) needs real page navigation - a single
// #html page can't do that. Detected separately from classifyIntent so a
// plain "make a page for X" (one page) still goes through the smaller,
// more reliable single-page grammar, and only a genuine multi-page ask
// pays for the bigger one.
function wantsMultiPage(message) {
  const m = String(message || '').toLowerCase();
  return /\bpages\b|\bcheckout\b|check out|multi-?page/.test(m);
}

// Best-effort extraction of a proper name/title from a free-text chat
// message, e.g. 'make a site for "Cuppa Joy"' or 'build one called Ember
// Coffee'. Code generation refuses to guess a name outright (that's the
// "class" placeholder bug from the form flow, and in chat there's no
// dedicated name field to fall back on) - if nothing can be confidently
// extracted, chat() below asks the user instead of inventing one.
function extractNameFromMessage(message) {
  const m = String(message || '');
  const quoted = m.match(/["“]([^"”]{2,60})["”]/);
  if (quoted) return quoted[1].trim();
  // Stop at a connective word like "and"/"for" only when it's NOT itself
  // leading into another capitalized word - that lets a real multi-word
  // name like "Ember and Oak" survive, while "call it Ember and make it
  // cozy" still stops at "and" (followed by a lowercase verb).
  const called = m.match(/\b(?:call(?:ed)?|name[d]?)\s+(?:it\s+)?([A-Z][A-Za-z0-9' -]{1,40}?)(?=[.,!?]|\s+(?:and|that|which|for|with)(?!\s+[A-Z])\b|$)/);
  if (called) return called[1].trim();
  return null;
}

function buildGroundingBlock(ragExamples, projectExcerpt, referenceSections, webResults) {
  // Each piece of grounding is wrapped in its own fenced code block. Found
  // through real testing: without a clear fence, this model can blur the
  // line between "here is some context" and "here is the conversation so
  // far" - in one live run it described a chat greeting as if it were a
  // line from the user's file. A fenced block it was never trained to
  // treat as a question reads much more clearly as "this is data".
  let block = '';
  // "read everything in volt" - real excerpts from docs/REFERENCE.md,
  // retrieved the same keyword-overlap way as the example programs below
  // (ai/corpus.js's retrieveReferenceSections). This is what lets Arc
  // answer correctly about a command it has no bundled example of at all.
  if (referenceSections && referenceSections.length) {
    block += '\n\nFrom the real Volt language reference (the authority on syntax - trust this over your own guess):\n';
    for (const sec of referenceSections) {
      block += `\n\`\`\`\n${sec.snippet}\n\`\`\`\n`;
    }
  }
  if (ragExamples && ragExamples.length) {
    block += '\n\nReal Volt programs for reference (style/syntax only - write new, original content, never copy these verbatim):\n';
    for (const ex of ragExamples) {
      block += `\n// from ${ex.path}\n\`\`\`\n${ex.snippet}\n\`\`\`\n`;
    }
  }
  if (projectExcerpt) {
    block += `\n\nThe user's currently open Volt file (for context - they may be asking about this):\n\`\`\`\n${projectExcerpt}\n\`\`\`\n`;
  }
  // "give it search access" - a general knowledge lookup (ai/corpus.js has
  // no notion of this - see lib/web-access.js), only for things outside
  // Volt itself. Clearly labeled as external and not fenced as code, since
  // it's prose, not syntax to copy.
  if (webResults && webResults.length) {
    block += '\n\nFrom a web search (outside information - double check anything load-bearing, and say it came from a web search if you use it):\n';
    for (const w of webResults) {
      block += `\n- ${w.title ? w.title + ': ' : ''}${w.text}\n`;
    }
  }
  return block;
}

// IMPORTANT, found through real testing (not guessed): this model follows
// context placed in the USER turn far more reliably than the same text
// placed in the system prompt. With the open-file excerpt in the system
// prompt, asking "what does my current file do?" got "I don't have any
// file to analyze" - moved into the user turn with no other change, the
// same question got a correct, specific answer. So the system prompt
// stays short and purely instructional; grounding (RAG examples, the
// open file) rides in the user turn, right next to the question it's
// meant to answer.
function buildChatAnswerPrompt({ history, message, ragExamples, projectExcerpt, referenceSections, webResults }) {
  const recent = (history || []).slice(-HISTORY_TURNS_KEPT * 2);
  const transcript = recent.map((t) => `${t.role === 'user' ? 'User' : 'Arc'}: ${t.text}`).join('\n');
  // The explicit "copy it exactly" line was added after a real failure:
  // asked about put3d with the correct reference section grounded in
  // (which spells out "scale is a percent (100 = the size it was made)"),
  // the model still got the command name and argument order right but
  // added an extra argument that doesn't exist and used scale=1.0 instead
  // of the percent convention the grounded text literally stated. Chat
  // answers are free text with no grammar to catch this (that safety net
  // only exists on the code-insert path) - this is the only lever left,
  // and it measurably helped in testing.
  const system = "You are Arc, Volt Studio's small offline AI assistant. You mainly discuss Volt (this app's own programming language) and the user's open project, but can also answer a general question using the web search results below when given some, and can find a free stock photo from Pixabay when the user describes what it should show (e.g. \"find a photo of a latte\") - this needs a Pixabay API key set up in Settings first, so say that plainly if asked and no key has been set. You can also build a piece (a button or text box) straight into the UI Maker editor when asked (e.g. \"add a button that says Order Now\"), or a whole 3-screen order flow (order type, choose an item, checkout) when asked to do that \"in UI Maker\". You can list the files in the open project, read one back (e.g. \"what's in helpers.volt\"), or create/update one when given its name and content (e.g. \"create a file called helpers.volt with ...\") - say so plainly if asked, and this only works inside the project folder the user has open. When the user attaches a program with the paperclip button (or drags it into the chat) - JavaScript, Python, Ruby, Lua, C++/Arduino or an HTML page - Arc rewrites it as a .volt file, checks that it compiles, shows a preview, and saves it into the project only when the user presses Save; it never runs the uploaded program. If asked how to convert a file, tell them to use the paperclip. Keep answers short - 1 to 4 sentences - unless asked for code, and say so plainly if you don't know something rather than guessing. When the Volt language reference below gives an exact command's syntax (its arguments, their order, their units), copy it exactly - never add an argument it doesn't list, drop one it does, or change what a value means (e.g. if it says a number is a percent, don't switch to a 0-1 fraction).";
  const grounding = buildGroundingBlock(ragExamples, projectExcerpt, referenceSections, webResults);
  const user = `${grounding ? grounding.trim() + '\n\n' : ''}${transcript ? 'Conversation so far:\n' + transcript + '\n\n' : ''}Question: ${message}`;
  return { system, user };
}

async function chatAnswer(runtime, { history, message, ragExamples, projectExcerpt, referenceSections, webResults }) {
  const { system, user } = buildChatAnswerPrompt({ history, message, ragExamples, projectExcerpt, referenceSections, webResults });
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await runtime.model.createContext({ threads, contextSize: GENERATION_CONTEXT_SIZE });
  try {
    const session = new runtime.LlamaChatSession({ contextSequence: context.getSequence() });
    const raw = await session.prompt(user, { systemPrompt: system, maxTokens: 220, temperature: 0.4 });
    return raw.trim();
  } finally {
    await context.dispose();
  }
}

async function generateChatCode(runtime, { name, description, ragExamples, assetFiles, referenceSections }, temperature) {
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await runtime.model.createContext({ threads, contextSize: GENERATION_CONTEXT_SIZE });
  try {
    const session = new runtime.LlamaChatSession({ contextSequence: context.getSequence() });
    const grammar = new runtime.LlamaGrammar(runtime.llama, { grammar: buildGrammarV2(assetFiles) });
    const system = buildSystemPrompt(assetFiles) + buildGroundingBlock(ragExamples, null, referenceSections);
    const raw = await session.prompt(buildUserPrompt({ name, description }), {
      systemPrompt: system,
      maxTokens: 400,
      grammar,
      temperature,
    });
    return injectKnownValues(raw.trim(), { name });
  } finally {
    await context.dispose();
  }
}

// Same shape as generateChatCode, but for the fixed 3-page (Home / Menu /
// Checkout) template - a bigger document, so a bigger token budget.
async function generateMultiPageChatCode(runtime, { name, description, ragExamples, assetFiles, referenceSections }, temperature) {
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await runtime.model.createContext({ threads, contextSize: GENERATION_CONTEXT_SIZE });
  try {
    const session = new runtime.LlamaChatSession({ contextSequence: context.getSequence() });
    const grammar = new runtime.LlamaGrammar(runtime.llama, { grammar: buildMultiPageGrammar(assetFiles) });
    const system = buildMultiPageSystemPrompt(assetFiles) + buildGroundingBlock(ragExamples, null, referenceSections);
    const raw = await session.prompt(buildMultiPageUserPrompt({ name, description }), {
      systemPrompt: system,
      maxTokens: 650,
      grammar,
      temperature,
    });
    return injectKnownValues(raw.trim(), { name });
  } finally {
    await context.dispose();
  }
}

// The single entry point the chat UI calls. Returns one of:
//   { type: 'ask',  text }          - Arc needs a name before it can build
//   { type: 'chat', text }          - a plain conversational reply
//   { type: 'code', text, code }    - a reply plus Volt source to insert
//   { type: 'ui',   text, piece }   - a UI Maker piece (box/button) to add
// When Arc asks "what should I call it?" and the user replies with just
// a name ("call it The Roasted Bean"), that reply alone has lost the
// original request's content (the "three pages... coffee... checkout"
// part). Folding in the most recent prior USER message recovers it for
// name extraction, the multi-page check, RAG retrieval and the
// description handed to generation - all of which would otherwise see
// only "call it The Roasted Bean" and either lose the multi-page signal
// or generate a page with no real description to work from.
function withPriorContext(history, message) {
  const priorUser = [...(history || [])].reverse().find((h) => h.role === 'user');
  const trimmed = String(message || '').trim();
  if (priorUser && priorUser.text && priorUser.text.trim() && priorUser.text.trim() !== trimmed) {
    return `${priorUser.text} ${message}`;
  }
  return message;
}

// Defensive re-cap/sanitize of whatever the caller hands in as the
// project's asset files - main.js already only ever lists real files from
// an already-approved project folder and caps it to 12, but chat() is a
// library function other callers (tests, a future caller) could hit
// directly, and a long or malformed list would just bloat the grammar for
// no benefit.
function sanitizeAssetFiles(assetFiles) {
  if (!Array.isArray(assetFiles)) return [];
  return assetFiles
    .map((f) => String(f || '').trim())
    .filter((f) => f && !f.includes('"') && f.length <= 80)
    .slice(0, 12);
}

async function chat({ userDataPath, history, message, projectSource, assetFiles, webSearchEnabled }) {
  if (!isModelDownloaded(userDataPath)) {
    throw new Error('The AI assistant has not been downloaded yet.');
  }
  const modelPath = getModelPath(userDataPath);
  const runtime = await getRuntime(modelPath);
  const projectExcerpt = String(projectSource || '').slice(-PROJECT_EXCERPT_MAX_CHARS);
  const assets = sanitizeAssetFiles(assetFiles);

  // "give it search access and access to pixabay" - no model call needed
  // to tell "find me a photo of X" apart from everything else; the actual
  // Pixabay search + download happens in main.js/renderer.js, which own
  // the API key and the project-root approval this module doesn't have.
  if (wantsPhotoSearch(message) || wantsPhotoSearch(withPriorContext(history, message))) {
    const context = withPriorContext(history, message);
    const query = extractPhotoQuery(message) || extractPhotoQuery(context);
    if (!query) {
      return { type: 'ask', text: 'What should the photo show? (e.g. "a latte in a ceramic mug")' };
    }
    return { type: 'photoSearch', text: `Searching Pixabay for "${query}"...`, query };
  }

  // "give it some desktop access ... read/write files in the project
  // folder" - no model call needed to tell these apart from everything
  // else either; the actual file read/write happens in main.js/
  // renderer.js, which already own the approvedProjectRoots sandbox this
  // module doesn't have. Checked before the UI-piece/flow and code checks
  // below so "create a file called order.volt with ..." is read as a
  // file-write request rather than a code-insert-into-the-current-file one.
  if (wantsFileList(message)) {
    return { type: 'fileList', text: 'Here are the files in this project:' };
  }
  if (wantsFileWrite(message) || wantsFileWrite(withPriorContext(history, message))) {
    const context = withPriorContext(history, message);
    const file = extractFileName(message) || extractFileName(context);
    const content = extractFileContent(message) || extractFileContent(context);
    if (!file) return { type: 'ask', text: 'What should the file be called? (e.g. "helpers.volt")' };
    if (!content) return { type: 'ask', text: `What should be in ${file}?` };
    return { type: 'fileWrite', text: `Writing ${file}...`, file, content };
  }
  if (wantsFileRead(message) || wantsFileRead(withPriorContext(history, message))) {
    const context = withPriorContext(history, message);
    const file = extractFileName(message) || extractFileName(context);
    if (!file) return { type: 'ask', text: 'Which file should I read?' };
    return { type: 'fileRead', text: `Reading ${file}...`, file };
  }

  // "to be done in ui maker" - checked before wantsUiPiece/classifyIntent
  // so a request that also contains "website"/"checkout" (classifyIntent's
  // own trigger words) doesn't fall through to the #html site generator
  // just because it mentions them too.
  if (wantsUiFlow(message) || wantsUiFlow(withPriorContext(history, message))) {
    const context = withPriorContext(history, message);
    const name = extractNameFromMessage(context);
    if (!name) {
      return { type: 'ask', text: 'What should I call the business, and describe it in a line? (e.g. "Cuppa Joy" - a cozy neighborhood coffee shop)' };
    }
    const itemNoun = extractFlowItemNoun(context);
    let flow = await generateUiFlow(runtime, { name, description: context, itemNoun }, 0.6);
    if (uiFlowLooksDegenerate(flow, itemNoun)) {
      const retry = await generateUiFlow(runtime, { name, description: context, itemNoun }, 0.9);
      flow = uiFlowLooksDegenerate(retry, itemNoun) ? deriveFallbackUiFlow(itemNoun) : retry;
    }
    const screens = buildUiFlowScreens({ name, itemNoun, flow });
    const nounLabel = titleCaseShort(itemNoun);
    return {
      type: 'uiFlow',
      text: `Here's a 3-screen order flow for "${name}" (Order Type -> Choose a ${nounLabel} -> Checkout) - want me to add it to UI Maker?`,
      screens,
    };
  }

  if (wantsUiPiece(message) || wantsUiPiece(withPriorContext(history, message))) {
    const context = withPriorContext(history, message);
    const kind = classifyUiKind(context);
    let { label, action } = await generateUiPiece(runtime, { kind, description: context }, 0.6);
    if (uiPieceLabelLooksBad(label, context)) {
      const retry = await generateUiPiece(runtime, { kind, description: context }, 0.8);
      if (!uiPieceLabelLooksBad(retry.label, context)) {
        ({ label, action } = retry);
      } else {
        ({ label, action } = deriveFallbackUiText(context, kind));
      }
    }
    const scripted = kind === 'button' && actionImpliesScript(action);
    const piece = { kind, label, action: scripted ? action : '' };
    const kindNote = kind === 'button' ? `button ("${label}")${scripted ? ', wired to a small script' : ''}` : `text box ("${label}")`;
    return { type: 'ui', text: `Here's a ${kindNote} - want me to add it to your UI?`, piece };
  }

  if (classifyIntent(message) === 'code' || classifyIntent(withPriorContext(history, message)) === 'code') {
    const context = withPriorContext(history, message);
    const name = extractNameFromMessage(context);
    if (!name) {
      return { type: 'ask', text: "What should I call it, and describe it in a line? (e.g. \"Cuppa Joy\" - a cozy neighborhood coffee shop)" };
    }
    const ragExamples = corpus.retrieveExamples(context, RAG_SNIPPETS_PER_TURN);
    const referenceSections = corpus.retrieveReferenceSections(context, REFERENCE_SECTIONS_PER_TURN);
    const multiPage = wantsMultiPage(context);
    const generate = multiPage ? generateMultiPageChatCode : generateChatCode;
    const first = await generate(runtime, { name, description: context, ragExamples, assetFiles: assets, referenceSections }, 0.6);
    const code = looksDegenerate(first)
      ? (await generate(runtime, { name, description: context, ragExamples, assetFiles: assets, referenceSections }, 0.9))
      : first;
    const final = looksDegenerate(code) ? first : code;
    const pageNote = multiPage ? ' (a 3-page site: Home, Menu, Checkout)' : '';
    return { type: 'code', text: `Here's "${name}"${pageNote} - want me to insert it into your game?`, code: final };
  }

  const ragExamples = corpus.retrieveExamples(message, RAG_SNIPPETS_PER_TURN);
  const referenceSections = corpus.retrieveReferenceSections(message, REFERENCE_SECTIONS_PER_TURN);
  // "give it search access" - only for plain chat questions, never for code
  // generation (the grammar there is for Volt syntax, not web prose), and
  // only when the user has turned it on (settings.joltWebSearchEnabled,
  // read by main.js - this module never reads settings itself).
  const webResults = webSearchEnabled ? await webAccess.generalWebSearch(message) : [];

  const text = await chatAnswer(runtime, { history, message, ragExamples, projectExcerpt, referenceSections, webResults });
  return { type: 'chat', text };
}

let runtimeCache = null; // { modelPath, promise } - the model is loaded once and reused
async function getRuntime(modelPath) {
  if (!runtimeCache || runtimeCache.modelPath !== modelPath) {
    runtimeCache = {
      modelPath,
      promise: (async () => {
        const { getLlama, LlamaChatSession, LlamaGrammar } = await import('node-llama-cpp');
        const llama = await getLlama();
        const model = await llama.loadModel({ modelPath });
        return { llama, model, LlamaChatSession, LlamaGrammar };
      })(),
    };
  }
  return runtimeCache.promise;
}

// The model occasionally collapses into repeating one generic word (seen in
// testing: "classic" filling every print/heading line) instead of writing
// real content. The grammar still guarantees the result compiles either
// way, but a page that just repeats one word isn't worth showing someone -
// so this checks for that specific failure shape and asks for one retry
// before giving up and returning whatever it got.
// Bare words the model sometimes echoes back instead of writing real
// content - it's clearly treating the slot name itself as the answer
// (seen live with the 3B model: a button labeled "button", a heading
// text of literally "heading", body text "about line"). Checked as a
// whole-string match, not a substring, so a real sentence that happens to
// contain one of these words is never flagged.
const PLACEHOLDER_BODIES = new Set([
  'title', 'heading', 'print', 'button', 'text', 'label', 'default',
  'about line', 'welcome message', 'placeholder', 'lorem ipsum', 'your text here',
]);

function looksDegenerate(voltSource) {
  // Every free-text slot the grammars can produce: print/heading lines,
  // a button's label, and a button's own print line.
  const lines = voltSource.match(/^\s*(print|heading|button) "([^"]*)"/gm) || [];
  if (!lines.length) return false;
  const bodies = lines.map((l) => l.replace(/^\s*(print|heading|button) "/, '').replace(/".*$/, '').trim().toLowerCase());

  if (bodies.some((b) => PLACEHOLDER_BODIES.has(b))) return true;

  // Catches a narrower variant of the same slot-name-leak failure (seen
  // live with the 3B model: a heading reading "title.coloor" and a button
  // labeled "button.coloor" - the model garbling "background.color"/
  // "text.color" from the system prompt's own syntax example into a fake
  // property-access word instead of writing real UI text). Real marketing
  // copy essentially never contains a bare word.word token with no space
  // around the dot, so this is a safe thing to flag.
  if (bodies.some((b) => /\b[a-z]{3,}\.[a-z]{3,}\b/i.test(b))) return true;

  if (bodies.length < 2) return false;
  const unique = new Set(bodies);
  // Catches a full collapse to one repeated line (seen: "classic" x4), a
  // half-repeated collapse (seen: "text-align", "classical", "text-align",
  // "text-align"), AND the narrower case found live in chat mode: a real
  // Qwen generation that wrote one genuinely different line and then
  // repeated a second line byte-for-byte as a third - only one duplicate
  // among four otherwise-distinct lines, which the old "half or more
  // repeats" threshold let through. No two real, independently-written
  // sentences come out identical, so ANY exact duplicate is reason enough
  // to retry.
  if (unique.size < bodies.length) return true;

  // Catches a near-duplicate collapse where the model restates the same
  // stock sentence with a slightly different, often truncated, ending
  // (seen live with the 3B model: "Just a moment, while we work on your
  // One Page Website for Cuppa Joy" used as the welcome line, the second
  // heading, AND a body line, each cut off at a different point) - an
  // exact-match check alone misses this since no two copies are
  // byte-identical. Two bodies sharing a long common prefix is never
  // something two independently-written sentences would do by chance.
  const PREFIX_LEN = 24;
  const prefixes = bodies.filter((b) => b.length >= PREFIX_LEN).map((b) => b.slice(0, PREFIX_LEN));
  const uniquePrefixes = new Set(prefixes);
  if (uniquePrefixes.size < prefixes.length) return true;

  return false;
}

async function generateOnce({ llama, model, LlamaChatSession, LlamaGrammar }, { name, description }, temperature) {
  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const context = await model.createContext({ threads, contextSize: 4096 });
  try {
    const session = new LlamaChatSession({ contextSequence: context.getSequence() });
    const grammar = new LlamaGrammar(llama, { grammar: buildGrammar() });
    const raw = await session.prompt(buildUserPrompt({ name, description }), {
      systemPrompt: buildSystemPrompt(),
      maxTokens: 350,
      grammar,
      temperature,
    });
    return injectKnownValues(raw.trim(), { name });
  } finally {
    await context.dispose();
  }
}

async function generateSite({ userDataPath, name, description }) {
  if (!isModelDownloaded(userDataPath)) {
    throw new Error('The AI assistant has not been downloaded yet.');
  }
  const modelPath = getModelPath(userDataPath);
  const runtime = await getRuntime(modelPath);
  const first = await generateOnce(runtime, { name, description }, 0.6);
  if (!looksDegenerate(first)) return first;
  // One retry at a higher temperature - a fresh sampling run is far more
  // likely to break out of a repetition collapse than the same settings
  // run again, and costs one extra ~10-20s generation only in the rare
  // case it's actually needed.
  const second = await generateOnce(runtime, { name, description }, 0.9);
  return looksDegenerate(second) ? first : second;
}

function httpGetFollowingRedirects(url, onResponse, onError, redirectsLeft = 5) {
  https.get(url, { headers: { 'User-Agent': 'volt-studio' } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
      res.resume();
      httpGetFollowingRedirects(res.headers.location, onResponse, onError, redirectsLeft - 1);
      return;
    }
    onResponse(res);
  }).on('error', onError);
}

function downloadModel(userDataPath, onProgress) {
  return new Promise((resolve, reject) => {
    const dir = getModelDir(userDataPath);
    fs.mkdirSync(dir, { recursive: true });
    const finalPath = getModelPath(userDataPath);
    const tmpPath = finalPath + '.part';
    httpGetFollowingRedirects(
      MODEL_URL,
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`Download failed: HTTP ${res.statusCode}`));
          return;
        }
        const total = parseInt(res.headers['content-length'] || '0', 10) || MODEL_SIZE_HINT;
        let received = 0;
        const file = fs.createWriteStream(tmpPath);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (onProgress) onProgress(Math.min(1, received / total));
        });
        res.pipe(file);
        res.on('error', (err) => { file.close(); reject(err); });
        file.on('finish', () => {
          file.close(() => {
            try {
              fs.renameSync(tmpPath, finalPath);
              resolve();
            } catch (err) {
              reject(err);
            }
          });
        });
        file.on('error', (err) => reject(err));
      },
      reject
    );
  });
}

module.exports = {
  MODEL_FILE,
  MODEL_URL,
  MODEL_SIZE_HINT,
  VALID_COLORS,
  getModelDir,
  getModelPath,
  isModelDownloaded,
  buildGrammar,
  buildSystemPrompt,
  buildUserPrompt,
  injectKnownValues,
  looksDegenerate,
  generateSite,
  downloadModel,
  buildGrammarV2,
  buildMultiPageGrammar,
  buildMultiPageSystemPrompt,
  buildMultiPageUserPrompt,
  classifyIntent,
  wantsMultiPage,
  withPriorContext,
  extractNameFromMessage,
  buildGroundingBlock,
  buildChatAnswerPrompt,
  wantsUiPiece,
  classifyUiKind,
  buildUiPieceGrammar,
  buildUiPieceSystemPrompt,
  buildUiPieceUserPrompt,
  parseUiPieceOutput,
  uiPieceLabelLooksBad,
  deriveFallbackUiText,
  actionImpliesScript,
  paletteHintFor,
  pictureRule,
  sanitizeAssetFiles,
  wantsPhotoSearch,
  extractPhotoQuery,
  wantsFileList,
  wantsFileRead,
  wantsFileWrite,
  extractFileName,
  extractFileContent,
  wantsUiFlow,
  extractFlowItemNoun,
  buildUiFlowGrammar,
  buildUiFlowSystemPrompt,
  buildUiFlowUserPrompt,
  parseUiFlowOutput,
  uiFlowLooksDegenerate,
  deriveFallbackUiFlow,
  buildUiFlowScreens,
  chat,
};
