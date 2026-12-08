// Volt Studio's built-in AI assistant: a small (1.5B parameter), local
// language model that writes simple Volt websites. It never leaves the
// computer and never calls out to an external AI API - it's a model file
// downloaded once and run locally with node-llama-cpp.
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

const MODEL_FILE = 'qwen2.5-1.5b-instruct-q4_k_m.gguf';
const MODEL_URL = 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf';
// Qwen2.5-1.5B-Instruct is Apache-2.0 licensed, which is why it's the one
// this downloads - it can be redistributed/bundled-via-download freely.
const MODEL_SIZE_HINT = 1117320736; // bytes, for a progress estimate before headers arrive
const MIN_VALID_SIZE = 500 * 1024 * 1024; // a completed download is always much bigger than this; catches partial/corrupt files

const VALID_COLORS = [
  'black', 'white', 'brown', 'cream', 'tan', 'beige', 'khaki', 'gold', 'navy', 'teal',
  'green', 'olive', 'maroon', 'crimson', 'coral', 'salmon', 'orange', 'peru', 'sienna',
  'chocolate', 'gray', 'silver', 'lavender', 'plum', 'pink', 'skyblue', 'steelblue',
  'forestgreen', 'darkgreen', 'darkslategray', 'ivory', 'linen', 'wheat',
];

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

function buildSystemPrompt() {
  return `You write Volt code for the #html target (a simple website language). Real syntax:

#html
background.color = "#101522"
text.color = "white"
title "Night Mode"
print "Dark background, easy-to-read text - no CSS needed."
button "Click me" {
  print "Clicked!"
}

Rules: "title" sets the big page heading. It MUST be exactly the business's name, taken word-for-word from the request - never a generic word like "class" or "title". "heading" is a smaller section heading. "print" adds a line of text. "background.color"/"text.color" set page colors (hex or a plain color word). Write short, real, on-topic content - never placeholder text.`;
}

function buildUserPrompt({ name, description }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Site';
  const d = String(description || '').trim().slice(0, 300) || 'a small business';
  return `Make a one-page website for "${n}", ${d}. Pick warm, fitting colors. Include a welcome message, a short about line, a heading for a second section, and two items under it.`;
}

function injectKnownValues(voltSource, { name }) {
  const n = String(name || '').trim().slice(0, 60) || 'My Site';
  const escaped = n.replace(/"/g, "'");
  return voltSource.replace(/^title\s+"[^"]*"\s*$/m, `title "${escaped}"`);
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
function looksDegenerate(voltSource) {
  const lines = voltSource.match(/^(print|heading) "([^"]*)"$/gm) || [];
  if (lines.length < 2) return false;
  const bodies = lines.map((l) => l.replace(/^(print|heading) "/, '').replace(/"$/, '').trim().toLowerCase());
  const unique = new Set(bodies);
  // Not just a full collapse to one repeated line (seen: "classic" x4) -
  // half-or-more of the lines repeating (seen: "text-align", "classical",
  // "text-align", "text-align") is just as clearly not real content.
  return unique.size <= Math.floor(lines.length / 2);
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
};
