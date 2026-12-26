'use strict';

const path = require('path');
const express = require('express');
require('./shared/core.js');

const core = globalThis.YTCompareCore;
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchYouTubeWatchHtml(videoId, withConsentCookie) {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  const headers = {
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache'
  };

  if (withConsentCookie) {
    headers['Cookie'] = 'CONSENT=YES+cb.20230531-04-p0.en+FX+908; SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgJnPpwY';
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal
    });

    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }

    const html = await res.text();
    return { ok: true, html };
  } catch (err) {
    const error = err && err.name === 'AbortError' ? 'Timed out' : (err && err.message) || 'Network error';
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWatchData(videoId) {
  let lastError = 'Failed to fetch video data';
  let bestResult = null;
  let bestScore = -1;

  for (const withConsentCookie of [false, true]) {
    const fetched = await fetchYouTubeWatchHtml(videoId, withConsentCookie);
    if (!fetched.ok) {
      lastError = fetched.error || lastError;
      continue;
    }

    const parsed = core.parseWatchPageHtml(fetched.html, videoId);
    if (parsed.ok) {
      const score = core.scoreWatchDataCompleteness(parsed.data);
      if (score >= 8) {
        return parsed;
      }
      if (score > bestScore) {
        bestScore = score;
        bestResult = parsed;
      }
      continue;
    }

    lastError = parsed.error || lastError;
  }

  return bestResult || { ok: false, error: lastError };
}

app.get('/api/watch', async (req, res) => {
  const rawId = typeof req.query.v === 'string' ? req.query.v : '';
  const videoId = core.extractVideoId(rawId);
  if (!videoId) {
    res.status(400).json({ ok: false, error: 'Invalid YouTube video ID' });
    return;
  }

  const result = await fetchWatchData(videoId);
  res.setHeader('Cache-Control', 'no-store');
  res.json(result);
});

app.use('/shared', express.static(path.join(__dirname, 'shared')));
app.use('/popup', express.static(path.join(__dirname, 'popup')));

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'popup', 'compare.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`YT Compare running at http://${HOST}:${PORT}`);
});
