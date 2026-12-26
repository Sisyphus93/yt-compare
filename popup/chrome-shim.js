(function () {
  'use strict';

  // Only activate in a regular web browser where extension APIs are unavailable.
  if (globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.sendMessage) {
    return;
  }

  const core = globalThis.YTCompareCore;
  const STORAGE_KEY = 'ytc_state_v1';
  const listeners = new Set();

  let storageLock = Promise.resolve();
  let resumedPending = false;

  function withLock(fn) {
    const next = storageLock.then(fn, fn);
    storageLock = next.catch(() => {});
    return next;
  }

  function readState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const state = raw ? JSON.parse(raw) : null;
      return {
        videos: Array.isArray(state?.videos) ? state.videos : [],
        prefs: core.normalizePrefs(state?.prefs)
      };
    } catch {
      return {
        videos: [],
        prefs: { ...core.DEFAULT_PREFS }
      };
    }
  }

  function notifyListeners(newValue) {
    const changes = { [STORAGE_KEY]: { newValue } };
    for (const listener of listeners) {
      try {
        listener(changes, 'local');
      } catch {
        // Ignore individual listener errors
      }
    }
  }

  function writeState(state) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore quota/storage errors
    }
    notifyListeners(state);
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    notifyListeners(readState());
  });

  async function fetchWatchData(videoId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(`/api/watch?v=${encodeURIComponent(videoId)}`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload) {
        return { ok: false, error: payload?.error || `HTTP ${res.status}` };
      }
      return payload;
    } catch (err) {
      return {
        ok: false,
        error: err?.name === 'AbortError' ? 'Timed out' : (err?.message || 'Network error')
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchAndSave(videoId) {
    const result = await fetchWatchData(videoId);

    await withLock(async () => {
      const state = readState();
      const idx = state.videos.findIndex((v) => v.id === videoId);
      if (idx === -1) return;

      const prev = state.videos[idx];
      if (result.ok && result.data) {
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
          error: result.error || 'Failed to fetch video data'
        };
      }
      writeState(state);
    });
  }

  async function runBatchFetch(videoIds, concurrency = 3) {
    const queue = videoIds.slice();
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length > 0) {
        const id = queue.shift();
        await fetchAndSave(id);
      }
    });
    await Promise.all(workers);
  }

  async function addVideos(items) {
    const toFetch = [];

    await withLock(async () => {
      const state = readState();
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
          thumbnail:
            core.sanitizeHttpUrl(meta.thumbnail) ||
            `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`,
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

      writeState(state);
    });

    if (toFetch.length > 0) {
      runBatchFetch(toFetch);
    }

    return toFetch;
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string') {
      return { ok: false, error: 'Invalid message' };
    }

    switch (msg.type) {
      case 'GET_STATE': {
        const state = readState();
        if (!resumedPending) {
          resumedPending = true;
          const pendingIds = state.videos
            .filter((v) => v.status === 'loading')
            .map((v) => v.id);
          if (pendingIds.length > 0) {
            runBatchFetch(pendingIds);
          }
        }
        return { ok: true, ...state };
      }

      case 'ADD_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          return { ok: false, error: 'Invalid YouTube video ID' };
        }
        await addVideos([{ id, meta: msg.meta }]);
        return { ok: true, videoId: id };
      }

      case 'ADD_MANY': {
        const ids = Array.isArray(msg.videoIds) ? msg.videoIds : [];
        const queued = await addVideos(ids.map((id) => ({ id })));
        return { ok: true, queuedCount: queued.length };
      }

      case 'TOGGLE_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          return { ok: false, error: 'Invalid YouTube video ID' };
        }
        let action = 'added';
        let needsFetch = false;

        await withLock(async () => {
          const state = readState();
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
              thumbnail:
                core.sanitizeHttpUrl(meta.thumbnail) ||
                `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`,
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
          writeState(state);
        });

        if (needsFetch) {
          fetchAndSave(id);
        }
        return { ok: true, action, videoId: id };
      }

      case 'REMOVE_VIDEO': {
        const id = msg.videoId;
        await withLock(async () => {
          const state = readState();
          state.videos = state.videos.filter((v) => v.id !== id);
          writeState(state);
        });
        return { ok: true };
      }

      case 'REFRESH_VIDEO': {
        const id = core.extractVideoId(msg.videoId);
        if (!id) {
          return { ok: false };
        }
        await withLock(async () => {
          const state = readState();
          const item = state.videos.find((v) => v.id === id);
          if (item) {
            item.status = 'loading';
            item.error = null;
            writeState(state);
          }
        });
        fetchAndSave(id);
        return { ok: true };
      }

      case 'REFRESH_ALL': {
        let ids = [];
        await withLock(async () => {
          const state = readState();
          ids = state.videos.map((v) => v.id);
          for (const v of state.videos) {
            v.status = 'loading';
            v.error = null;
          }
          writeState(state);
        });
        if (ids.length > 0) {
          runBatchFetch(ids);
        }
        return { ok: true };
      }

      case 'CLEAR_ALL': {
        await withLock(async () => {
          const state = readState();
          state.videos = [];
          writeState(state);
        });
        return { ok: true };
      }

      case 'SET_PREFS': {
        await withLock(async () => {
          const state = readState();
          state.prefs = core.normalizePrefs({ ...state.prefs, ...(msg.prefs || {}) });
          writeState(state);
        });
        return { ok: true };
      }

      default:
        return { ok: false, error: 'Unknown action' };
    }
  }

  globalThis.chrome = {
    runtime: {
      lastError: null,
      getURL(p) {
        return `/${String(p || '').replace(/^\/+/, '')}`;
      },
      sendMessage(msg, callback) {
        handleMessage(msg)
          .then((res) => {
            if (typeof callback === 'function') callback(res);
          })
          .catch(() => {
            if (typeof callback === 'function') callback({ ok: false, error: 'Request failed' });
          });
      }
    },
    storage: {
      local: {
        async get(key) {
          const data = readState();
          if (typeof key === 'string') return { [key]: data };
          return { [STORAGE_KEY]: data };
        },
        async set(obj) {
          if (obj && Object.prototype.hasOwnProperty.call(obj, STORAGE_KEY)) {
            writeState(obj[STORAGE_KEY]);
          }
        }
      },
      onChanged: {
        addListener(fn) {
          if (typeof fn === 'function') listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        }
      }
    },
    tabs: {
      async query() {
        return [];
      },
      create({ url } = {}) {
        if (url) {
          window.location.href = url;
        }
      }
    }
  };
})();
