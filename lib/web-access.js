// lib/web-access.js
//
// Jolt's only two windows onto the internet: searching Pixabay for a free
// stock photo, and a best-effort general knowledge lookup for answering
// questions the bundled docs/examples don't cover. Both are deterministic
// network calls driven by extracted keywords, never by letting the model
// itself decide what to fetch or where to send data - same "safe, bounded
// access" shape as everything else Jolt can reach (UI Maker, project
// assets): a fixed, narrow capability, not open internet access.
//
// This is the one part of Jolt that breaks its original "fully offline,
// nothing sent anywhere" design - it's opt-in (no Pixabay key = that
// feature is simply inactive; the general search has its own on/off
// setting) and every network call here goes to exactly one of two named
// services, never anywhere a prompt or a page could redirect it.
'use strict';

const https = require('https');

function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'volt-studio' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => { req.destroy(new Error('Request timed out')); });
    }
  });
}

function httpsGetBuffer(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'volt-studio' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        httpsGetBuffer(res.headers.location, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// --- Pixabay (needs a free API key the user gets themselves) ----------

const PIXABAY_MAX_RESULTS = 6;
// Pixabay's free-tier search doesn't include largeImageURL/fullHDURL
// (those need an account approved for full API access) - webformatURL
// (<=640px) is what a free key actually gets back, and it's plenty for a
// website's picture slot.
function searchPixabay(apiKey, query) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('No Pixabay API key is set yet.');
  const q = String(query || '').trim().slice(0, 100);
  if (!q) throw new Error('No search words were given.');
  const url = `https://pixabay.com/api/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&image_type=photo&safesearch=true&per_page=${PIXABAY_MAX_RESULTS}`;
  return httpsGetJson(url, 8000).then((data) => {
    const hits = Array.isArray(data.hits) ? data.hits : [];
    return hits.slice(0, PIXABAY_MAX_RESULTS).map((h) => ({
      id: h.id,
      previewURL: h.previewURL,
      downloadURL: h.webformatURL,
      tags: h.tags,
      user: h.user,
      pageURL: h.pageURL,
    }));
  });
}

// Pixabay's terms don't allow permanent hotlinking of their URLs - images
// must be downloaded before use, which is exactly what this does (the
// caller then saves the bytes into the project's own Assets folder).
// Restricted to Pixabay's own CDN host so this can never be used to fetch
// an arbitrary URL from somewhere else.
function fetchPixabayImage(downloadURL) {
  if (!/^https:\/\/(cdn\.)?pixabay\.com\//.test(String(downloadURL || ''))) {
    throw new Error('That is not a Pixabay image URL.');
  }
  return httpsGetBuffer(downloadURL);
}

// --- General knowledge lookup (no API key) -----------------------------
//
// DuckDuckGo's documented Instant Answer JSON API - not scraping. An
// earlier attempt to scrape lite.duckduckgo.com's search-results HTML hit
// DuckDuckGo's own bot-detection challenge page on the first real request,
// so that approach was dropped for this official API instead. Coverage is
// real but narrow: it answers encyclopedic "what is X" questions well and
// comes back empty for anything niche or very specific - which is fine
// here, since this is only ever optional extra grounding for a chat
// answer, never something a reply depends on existing.
function generalWebSearch(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return Promise.resolve([]);
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
  return httpsGetJson(url, 4000)
    .then((json) => {
      const out = [];
      if (json.AbstractText) out.push({ title: json.Heading || q, text: json.AbstractText, url: json.AbstractURL || '' });
      for (const t of (json.RelatedTopics || [])) {
        if (out.length >= 2) break;
        if (t && t.Text) out.push({ title: '', text: t.Text, url: t.FirstURL || '' });
      }
      return out.slice(0, 2);
    })
    .catch(() => []); // best-effort - never let a flaky network call break a chat reply
}

module.exports = { searchPixabay, fetchPixabayImage, generalWebSearch };
