importScripts('/shared/core.js');

const core = globalThis.YTCompareCore;
const STORAGE_KEY = 'ytc_state_v1';

let storageLock = Promise.resolve();
function withLock(fn) {
  const next = storageLock.then(fn, fn);
  storageLock = next.catch(() => {});
  return next;
}

async function readState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const state = res[STORAGE_KEY];
  return {
    videos: Array.isArray(state?.videos) ? state.videos : [],
    prefs: core.normalizePrefs(state?.prefs)
  };
}

async function writeState(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  updateBadge(state.videos.length);
}

function updateBadge(count) {
  const text = count > 0 ? String(count > 99 ? '99+' : count) : '';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
  if (chrome.action.setBadgeTextColor) {
    chrome.action.setBadgeTextColor({ color: '#052e16' });
  }
}

const CONCURRENCY = 1;
const FETCH_DELAY_MIN_MS = 500;
const FETCH_DELAY_MAX_MS = 1100;
const RATE_LIMIT_ERROR =
  'YouTube temporarily blocked or redirected this request (rate limit/check). Open a video on YouTube once, then try again.';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomFetchDelayMs() {
  return (
    FETCH_DELAY_MIN_MS +
    Math.floor(Math.random() * (FETCH_DELAY_MAX_MS - FETCH_DELAY_MIN_MS + 1))
  );
}

async function fetchWatchData(videoId) {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`;
  const modes = ['include', 'omit'];
  let lastError = 'Failed to fetch video data';
  let bestResult = null;
  let bestScore = -1;

  for (const credentials of modes) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials,
        cache: 'no-store',
        redirect: 'manual',
        signal: controller.signal
      });

      if (res.type === 'opaqueredirect' || res.status === 429) {
        return { ok: false, rateLimited: true, error: RATE_LIMIT_ERROR };
      }

      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }

      const html = await res.text();
      const parsed = core.parseWatchPageHtml(html, videoId);
      if (parsed.ok) {
        const score = core.scoreWatchDataCompleteness(parsed.data);
        if (score > bestScore) {
          bestScore = score;
          bestResult = parsed;
        }
        // Only spend a second request when core subs or likes counts are missing.
        if (Number.isFinite(parsed.data.subs) && Number.isFinite(parsed.data.likes)) {
          return bestResult;
        }
        continue;
      }
      lastError = parsed.error || lastError;
    } catch (err) {
      lastError = err?.name === 'AbortError' ? 'Timed out' : (err?.message || 'Network error');
    } finally {
      clearTimeout(timer);
    }
  }

  return bestResult || { ok: false, error: lastError };
}

async function fetchAndSave(videoId) {
  const result = await fetchWatchData(videoId);

  await withLock(async () => {
    const state = await readState();
    const idx = state.videos.findIndex((v) => v.id === videoId);
    if (idx === -1) return; // User removed it while loading

    const prev = state.videos[idx];
    if (result.ok) {
      state.videos[idx] = {
        ...prev,
        ...result.data,
        status: 'ready',
        error: null
      };
    } else {
      state.videos[idx] = {
        ...prev,
        status: 'error',
        error: result.error
      };
    }
    await writeState(state);
  });

  return result;
}

async function markRemainingRateLimited(ids) {
  if (!ids.length) return;
  const idSet = new Set(ids);
  await withLock(async () => {
    const state = await readState();
    let changed = false;
    for (const v of state.videos) {
      if (idSet.has(v.id) && v.status === 'loading') {
        v.status = 'error';
        v.error = RATE_LIMIT_ERROR;
        changed = true;
      }
    }
    if (changed) {
      await writeState(state);
    }
  });
}

async function runBatchFetch(videoIds, concurrency = CONCURRENCY) {
  const queue = videoIds.slice();
  let aborted = false;
  let fetchedCount = 0;

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0 && !aborted) {
      if (fetchedCount > 0) {
        await sleep(randomFetchDelayMs());
        if (aborted || queue.length === 0) break;
      }
      const id = queue.shift();
      fetchedCount++;
      const result = await fetchAndSave(id);
      if (result?.rateLimited) {
        aborted = true;
        const remaining = queue.splice(0);
        await markRemainingRateLimited(remaining);
        break;
      }
    }
  });
  await Promise.all(workers);
}

async function addVideos(items) {
  const toFetch = [];

  await withLock(async () => {
    const state = await readState();
    for (const item of items) {
      const videoId = core.extractVideoId(item?.id || item?.videoId || '');
      if (!videoId) continue;

      const existing = state.videos.find((v) => v.id === videoId);
      if (existing) {
        if (existing.status === 'error') {
          existing.status = 'loading';
          existing.error = null;
          toFetch.push(videoId);
        }
        continue;
      }

      const meta = item.meta || {};
      state.videos.push({
        id: videoId,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        title: meta.title || 'Loading video…',
        channel: meta.channel || '',
        channelUrl: '',
        thumbnail: core.sanitizeHttpUrl(meta.thumbnail) || `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`,
        views: null,
        likes: null,
        subs: null,
        comments: null,
        commentsApprox: false,
        commentsDisabled: false,
        publishedAt: '',
        publishDate: '',
        status: 'loading',
        error: null,
        addedAt: Date.now()
      });
      toFetch.push(videoId);
    }

    await writeState(state);
  });

  if (toFetch.length > 0) {
    runBatchFetch(toFetch);
  }

  return toFetch;
}

chrome.runtime.onInstalled.addListener(async () => {
  const state = await readState();
  updateBadge(state.videos.length);
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await readState();
  updateBadge(state.videos.length);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || typeof msg.type !== 'string') {
      sendResponse({ ok: false, error: 'Invalid message' });
      return;
    }

    switch (msg.type) {
      case 'GET_STATE': {
        const state = await readState();
        sendResponse({ ok: true, ...state });
        break;
      }

      case 'ADD_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          sendResponse({ ok: false, error: 'Invalid YouTube video ID' });
          return;
        }
        await addVideos([{ id, meta: msg.meta }]);
        sendResponse({ ok: true, videoId: id });
        break;
      }

      case 'ADD_MANY': {
        const ids = Array.isArray(msg.videoIds) ? msg.videoIds : [];
        const queued = await addVideos(ids.map((id) => ({ id })));
        sendResponse({ ok: true, queuedCount: queued.length });
        break;
      }

      case 'TOGGLE_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          sendResponse({ ok: false, error: 'Invalid YouTube video ID' });
          return;
        }
        let action = 'added';
        let needsFetch = false;

        await withLock(async () => {
          const state = await readState();
          const idx = state.videos.findIndex((v) => v.id === id);
          if (idx !== -1) {
            state.videos.splice(idx, 1);
            action = 'removed';
          } else {
            const meta = msg.meta || {};
            state.videos.push({
              id,
              url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
              title: meta.title || 'Loading video…',
              channel: meta.channel || '',
              channelUrl: '',
              thumbnail: core.sanitizeHttpUrl(meta.thumbnail) || `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`,
              views: null,
              likes: null,
              subs: null,
              comments: null,
              commentsApprox: false,
              commentsDisabled: false,
              publishedAt: '',
              publishDate: '',
              status: 'loading',
              error: null,
              addedAt: Date.now()
            });
            needsFetch = true;
          }
          await writeState(state);
        });

        if (needsFetch) fetchAndSave(id);
        sendResponse({ ok: true, action, videoId: id });
        break;
      }

      case 'REMOVE_VIDEO': {
        const id = msg.videoId;
        await withLock(async () => {
          const state = await readState();
          state.videos = state.videos.filter((v) => v.id !== id);
          await writeState(state);
        });
        sendResponse({ ok: true });
        break;
      }

      case 'REFRESH_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          sendResponse({ ok: false });
          return;
        }
        await withLock(async () => {
          const state = await readState();
          const item = state.videos.find((v) => v.id === id);
          if (item) {
            item.status = 'loading';
            item.error = null;
            await writeState(state);
          }
        });
        fetchAndSave(id);
        sendResponse({ ok: true });
        break;
      }

      case 'REFRESH_ALL': {
        let ids = [];
        await withLock(async () => {
          const state = await readState();
          ids = state.videos.map((v) => v.id);
          for (const v of state.videos) {
            v.status = 'loading';
            v.error = null;
          }
          await writeState(state);
        });
        if (ids.length > 0) runBatchFetch(ids);
        sendResponse({ ok: true });
        break;
      }

      case 'CLEAR_ALL': {
        await withLock(async () => {
          const state = await readState();
          state.videos = [];
          await writeState(state);
        });
        sendResponse({ ok: true });
        break;
      }

      case 'SET_PREFS': {
        await withLock(async () => {
          const state = await readState();
          state.prefs = core.normalizePrefs({ ...state.prefs, ...(msg.prefs || {}) });
          await writeState(state);
        });
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown action' });
    }
  })();

  return true; // Keep message channel open for async response
});
