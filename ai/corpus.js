// ai/corpus.js
//
// A tiny, dependency-free "RAG" layer over Volt's own example programs.
//
// Why this exists: a model this small cannot be trusted to invent Volt syntax
// from a description alone (see ai/assistant.js's header comment for the
// full history of that failure). The fix there was grammar-constrained
// decoding. This file is the other half: instead of relying purely on a
// hand-written system prompt, we ground every generation/answer in a
// handful of REAL Volt programs pulled straight from this repo's own
// examples/ and plugins/ directories - "a ridiculous amount of programs"
// as actual few-shot context, picked per-request by simple keyword
// overlap (no embeddings, no network, nothing that needs the model
// itself to run).
//
// This module only reads files that ship inside the app (examples/ and
// plugins/), so it works fully offline and needs no extra download.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CORPUS_DIRS = ['examples', 'plugins'];

// Keep injected snippets small - these are few-shot examples, not the
// whole file, and they share a 4096-token context window with the
// system prompt, chat history, and the user's own project source.
const SNIPPET_MAX_CHARS = 1100;

// Words that appear in almost every file and carry no topical signal.
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'is', 'it', 'for',
  'on', 'with', 'this', 'that', 'your', 'you', 'be', 'are', 'as', 'at',
  'from', 'by', 'but', 'not', 'if', 'else', 'let', 'fn', 'true', 'false',
]);

function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9]+/g) || []).filter(
    (w) => w.length > 2 && !STOPWORDS.has(w)
  );
}

let cache = null;

function listVoltFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listVoltFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.volt')) {
      out.push(full);
    }
  }
  return out;
}

// Builds (once, lazily) an in-memory index of every bundled .volt
// example: { relPath, tokens: Set<string>, snippet, size }.
function getCorpus() {
  if (cache) return cache;
  const files = [];
  for (const dir of CORPUS_DIRS) {
    files.push(...listVoltFiles(path.join(ROOT, dir)));
  }
  cache = files.map((full) => {
    const relPath = path.relative(ROOT, full);
    let content = '';
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      content = '';
    }
    const pathTokens = tokenize(relPath.replace(/[/_.-]/g, ' '));
    const bodyTokens = tokenize(content);
    const tokens = new Set([...pathTokens, ...pathTokens, ...bodyTokens]); // path tokens weighted 2x
    return {
      relPath,
      tokens,
      size: content.length,
      snippet:
        content.length > SNIPPET_MAX_CHARS
          ? content.slice(0, SNIPPET_MAX_CHARS) + '\n// ...(truncated)'
          : content,
    };
  });
  return cache;
}

// Returns the top `k` bundled example files most relevant to `query`
// (plain keyword overlap, path tokens weighted higher, ties broken
// toward shorter/simpler files since those are cleaner teaching
// examples for a small model to pattern-match against).
function retrieveExamples(query, k = 3) {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return [];
  const scored = getCorpus()
    .map((entry) => {
      let score = 0;
      for (const t of qTokens) {
        if (entry.tokens.has(t)) score += 1;
      }
      return { entry, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.size - b.entry.size);
  return scored.slice(0, k).map((s) => ({
    path: s.entry.relPath,
    snippet: s.entry.snippet,
    score: s.score,
  }));
}

function corpusSize() {
  return getCorpus().length;
}

// "didnt we say it should read everything in volt" - up to now Jolt's only
// knowledge of Volt syntax came from real example .volt programs (above)
// and whatever a hand-written system prompt happened to say. docs/
// REFERENCE.md is the actual full language reference, but at ~85KB it's
// far too big to hand the model whole alongside everything else sharing
// the context window - so this indexes it the same way as the example
// corpus: split into its own `##`/`###` sections, each scored by keyword
// overlap with the question, only the best few sections ever make it into
// a prompt.
const REFERENCE_PATH = path.join(ROOT, 'docs', 'REFERENCE.md');
const REFERENCE_SNIPPET_MAX_CHARS = 1400;
let referenceCache = null;

function splitReferenceSections(content) {
  // Split right before any "##" or "###" heading line, keeping the
  // heading itself with the section it introduces. The "# Volt Reference"
  // title and "## Contents" (a table of links, no real content to match
  // against) are dropped - neither is useful as a retrieved snippet.
  const lines = content.split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    if (/^##{1,2}\s+/.test(line)) {
      if (current) sections.push(current);
      current = { title: line.replace(/^##{1,2}\s+/, '').trim(), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);
  return sections
    .filter((s) => s.title.toLowerCase() !== 'contents')
    .map((s) => s.lines.join('\n').trim());
}

function getReferenceCorpus() {
  if (referenceCache) return referenceCache;
  let content = '';
  try {
    content = fs.readFileSync(REFERENCE_PATH, 'utf8');
  } catch {
    content = '';
  }
  referenceCache = splitReferenceSections(content).map((section) => {
    const firstLine = section.split('\n', 1)[0] || '';
    const titleTokens = tokenize(firstLine);
    const bodyTokens = tokenize(section);
    return {
      title: firstLine.replace(/^##{1,2}\s+/, '').trim(),
      tokens: new Set([...titleTokens, ...titleTokens, ...bodyTokens]), // title weighted 2x, same scheme as the example corpus
      snippet: section.length > REFERENCE_SNIPPET_MAX_CHARS
        ? section.slice(0, REFERENCE_SNIPPET_MAX_CHARS) + '\n...(truncated)'
        : section,
    };
  });
  return referenceCache;
}

// Same keyword-overlap retrieval as retrieveExamples, over REFERENCE.md's
// own sections instead of example programs - so a question about syntax
// this model was never specifically shown an example of ("how do I use
// slider", "what's model3d for") still gets grounded in the real docs
// instead of the model guessing.
function retrieveReferenceSections(query, k = 2) {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return [];
  const scored = getReferenceCorpus()
    .map((entry) => {
      let score = 0;
      for (const t of qTokens) {
        if (entry.tokens.has(t)) score += 1;
      }
      return { entry, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, k).map((s) => ({ title: s.entry.title, snippet: s.entry.snippet, score: s.score }));
}

function referenceCorpusSize() {
  return getReferenceCorpus().length;
}

module.exports = { retrieveExamples, corpusSize, tokenize, retrieveReferenceSections, referenceCorpusSize };
