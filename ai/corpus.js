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

module.exports = { retrieveExamples, corpusSize, tokenize };
