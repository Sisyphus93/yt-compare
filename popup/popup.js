(function () {
  'use strict';

  const core = globalThis.YTCompareCore;
  const STORAGE_KEY = 'ytc_state_v1';
  const isFullMode = document.body.classList.contains('mode-full');
  const appEl = document.getElementById('app');

  const ICON_REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 3v3h-3"/></svg>';
  const ICON_COPY = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6"/><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>';
  const ICON_EXPAND = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 4.2h10.4M6 4.2V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.2M4.5 4.2l.6 8.6a1.2 1.2 0 0 0 1.2 1.1h3.4a1.2 1.2 0 0 0 1.2-1.1l.6-8.6"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  let state = {
    videos: [],
    prefs: { ...core.DEFAULT_PREFS }
  };
  let activeTabVideoId = null;
  let toastTimer = null;

  appEl.innerHTML = `
    <div class="header">
      <div class="brand">
        <span class="dot"></span>
        <span>YT Compare</span>
        <span class="count-chip" id="count-chip">0</span>
      </div>
      <div class="controls">
        <div class="seg" role="group" aria-label="Display format">
          <button type="button" id="mode-pct">%</button>
          <button type="button" id="mode-ratio">Ratio</button>
        </div>
        <button type="button" class="icon-btn" id="btn-refresh" title="Refresh all">${ICON_REFRESH}</button>
        <button type="button" class="icon-btn" id="btn-copy" title="Copy CSV">${ICON_COPY}</button>
        ${isFullMode ? '' : `<button type="button" class="icon-btn" id="btn-expand" title="Open full view">${ICON_EXPAND}</button>`}
        <button type="button" class="icon-btn danger" id="btn-clear" title="Clear all">${ICON_TRASH}</button>
      </div>
    </div>

    <form class="add-bar" id="add-form">
      <input type="text" class="add-input" id="add-input" placeholder="Paste YouTube video URL(s) or ID…" autocomplete="off" />
      <button type="submit" class="btn-sm">Add</button>
      <button type="button" class="btn-sm" id="btn-add-tab" style="display:none">+ Current tab</button>
    </form>

    <div class="table-wrap" id="table-wrap"></div>

    <div class="footer" id="footer" style="display:none">
      <span>Average</span>
      <div class="avg-list" id="avg-list"></div>
    </div>

    <div class="toast" id="toast"></div>
  `;

  const countChip = document.getElementById('count-chip');
  const modePctBtn = document.getElementById('mode-pct');
  const modeRatioBtn = document.getElementById('mode-ratio');
  const addForm = document.getElementById('add-form');
  const addInput = document.getElementById('add-input');
  const addTabBtn = document.getElementById('btn-add-tab');
  const tableWrap = document.getElementById('table-wrap');
  const footer = document.getElementById('footer');
  const avgList = document.getElementById('avg-list');
  const toastEl = document.getElementById('toast');

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false });
            return;
          }
          resolve(res || { ok: false });
        });
      } catch {
        resolve({ ok: false });
      }
    });
  }

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  function sortIndicator(col) {
    if (state.prefs.sortBy !== col) return '';
    return state.prefs.sortDir === 'asc' ? ' ↑' : ' ↓';
  }

  function metricCell(video, key, maxVal, mode, readyCount) {
    if (video.status === 'loading') return '<span class="skeleton"></span>';
    if (video.status === 'error') return '<span class="err-text">—</span>';

    const val = core.computeMetrics(video)[key];
    const formatted = core.formatMetric(key, val, mode);
    const tip = core.escapeHtml(core.getMetricTooltip(key, video));
    const isLeader = readyCount >= 2 && Number.isFinite(val) && maxVal > 0 && Math.abs(val - maxVal) < 1e-12;
    const width = Number.isFinite(val) && maxVal > 0 ? Math.max(4, Math.min(100, (val / maxVal) * 100)) : 0;

    return `
      <div class="metric-cell" title="${tip}">
        <span class="metric-val${isLeader ? ' leader' : ''}">${core.escapeHtml(formatted)}</span>
        <div class="bar-track"><div class="bar-fill${isLeader ? ' leader' : ''}" style="width:${width.toFixed(1)}%"></div></div>
      </div>
    `;
  }

  function render() {
    const mode = state.prefs.displayMode || 'percent';
    countChip.textContent = String(state.videos.length);
    modePctBtn.classList.toggle('active', mode === 'percent');
    modeRatioBtn.classList.toggle('active', mode === 'ratio');

    const alreadyHasTab = activeTabVideoId && state.videos.some((v) => v.id === activeTabVideoId);
    addTabBtn.style.display = activeTabVideoId && !alreadyHasTab ? 'inline-block' : 'none';

    if (state.videos.length === 0) {
      footer.style.display = 'none';
      tableWrap.innerHTML = `
        <div class="empty">
          <div class="empty-title">Select YouTube videos to compare</div>
          <div>Hover any thumbnail on YouTube and click <strong>+</strong>, or paste video links above.</div>
        </div>
      `;
      return;
    }

    const sorted = core.sortVideos(state.videos, state.prefs.sortBy, state.prefs.sortDir);
    const summary = core.computeSummary(state.videos);
    const readyCount = state.videos.filter((v) => v.status === 'ready').length;

    const rows = sorted.map((v) => {
      const safeTitle = core.escapeHtml(v.title || 'Untitled');
      const safeUrl = core.escapeHtml(core.sanitizeHttpUrl(v.url) || `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`);
      const safeThumb = core.escapeHtml(core.sanitizeHttpUrl(v.thumbnail) || `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`);

      const subLine = v.status === 'error'
        ? `<span class="err-text">${core.escapeHtml(v.error || 'Unavailable')}</span>`
        : isFullMode
          ? core.escapeHtml(v.channel || '')
          : core.escapeHtml(
              v.status === 'ready'
                ? `${v.channel || ''} · ${core.formatCompact(v.views)} views · ${core.formatCompact(v.subs)} subs`
                : (v.channel || 'Loading…')
            );

      return `
        <tr>
          <td>
            <div class="video-cell">
              <a href="${safeUrl}" target="_blank" rel="noopener noreferrer">
                <img class="thumb" src="${safeThumb}" alt="" loading="lazy" />
              </a>
              <div class="video-meta">
                <a class="video-title" href="${safeUrl}" target="_blank" rel="noopener noreferrer" title="${safeTitle}">${safeTitle}</a>
                <div class="video-sub">${subLine}</div>
              </div>
            </div>
          </td>
          <td class="col-raw"><span class="raw-num" title="${core.formatExact(v.subs)}">${v.status === 'ready' ? core.formatCompact(v.subs) : '—'}</span></td>
          <td class="col-raw"><span class="raw-num" title="${core.formatExact(v.views)}">${v.status === 'ready' ? core.formatCompact(v.views) : '—'}</span></td>
          <td class="col-raw"><span class="raw-num" title="${core.formatExact(v.likes)}">${v.status === 'ready' ? core.formatCompact(v.likes) : '—'}</span></td>
          <td>${metricCell(v, 'subToViews', summary.max.subToViews, mode, readyCount)}</td>
          <td>${metricCell(v, 'subToLikes', summary.max.subToLikes, mode, readyCount)}</td>
          <td>${metricCell(v, 'likesToViews', summary.max.likesToViews, mode, readyCount)}</td>
          <td>
            <button type="button" class="icon-btn remove-btn" data-remove="${core.escapeHtml(v.id)}" title="Remove">${ICON_CLOSE}</button>
          </td>
        </tr>
      `;
    }).join('');

    tableWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Video</th>
            <th class="col-raw ${state.prefs.sortBy === 'subs' ? 'sorted' : ''}" data-sort="subs">Subs${sortIndicator('subs')}</th>
            <th class="col-raw ${state.prefs.sortBy === 'views' ? 'sorted' : ''}" data-sort="views">Views${sortIndicator('views')}</th>
            <th class="col-raw ${state.prefs.sortBy === 'likes' ? 'sorted' : ''}" data-sort="likes">Likes${sortIndicator('likes')}</th>
            <th class="${state.prefs.sortBy === 'subToViews' ? 'sorted' : ''}" data-sort="subToViews" title="Views ÷ Subscribers">Sub → Views${sortIndicator('subToViews')}</th>
            <th class="${state.prefs.sortBy === 'subToLikes' ? 'sorted' : ''}" data-sort="subToLikes" title="Likes ÷ Subscribers">Sub → Likes${sortIndicator('subToLikes')}</th>
            <th class="${state.prefs.sortBy === 'likesToViews' ? 'sorted' : ''}" data-sort="likesToViews" title="Likes ÷ Views">Likes → Views${sortIndicator('likesToViews')}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;

    if (readyCount >= 2) {
      footer.style.display = 'flex';
      avgList.innerHTML = `
        <span>Sub→Views<strong>${core.escapeHtml(core.formatMetric('subToViews', summary.avg.subToViews, mode))}</strong></span>
        <span>Sub→Likes<strong>${core.escapeHtml(core.formatMetric('subToLikes', summary.avg.subToLikes, mode))}</strong></span>
        <span>Likes→Views<strong>${core.escapeHtml(core.formatMetric('likesToViews', summary.avg.likesToViews, mode))}</strong></span>
      `;
    } else {
      footer.style.display = 'none';
    }
  }

  // Events
  modePctBtn.addEventListener('click', () => send({ type: 'SET_PREFS', prefs: { displayMode: 'percent' } }));
  modeRatioBtn.addEventListener('click', () => send({ type: 'SET_PREFS', prefs: { displayMode: 'ratio' } }));

  document.getElementById('btn-refresh').addEventListener('click', () => {
    if (state.videos.length === 0) return;
    send({ type: 'REFRESH_ALL' });
    showToast('Refreshing…');
  });

  document.getElementById('btn-copy').addEventListener('click', async () => {
    if (state.videos.length === 0) return;
    try {
      await navigator.clipboard.writeText(core.buildCsv(state.videos));
      showToast('Copied CSV');
    } catch {
      showToast('Copy failed');
    }
  });

  const expandBtn = document.getElementById('btn-expand');
  if (expandBtn) {
    expandBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup/compare.html') });
    });
  }

  document.getElementById('btn-clear').addEventListener('click', () => {
    if (state.videos.length === 0) return;
    send({ type: 'CLEAR_ALL' });
    showToast('Cleared');
  });

  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const ids = core.extractMultipleVideoIds(addInput.value);
    if (ids.length === 0) {
      showToast('Invalid YouTube URL');
      return;
    }
    send({ type: 'ADD_MANY', videoIds: ids });
    addInput.value = '';
    showToast(ids.length === 1 ? 'Added video' : `Added ${ids.length} videos`);
  });

  addTabBtn.addEventListener('click', () => {
    if (!activeTabVideoId) return;
    send({ type: 'ADD_VIDEO', videoId: activeTabVideoId });
    showToast('Added current video');
  });

  tableWrap.addEventListener('click', (e) => {
    const sortTh = e.target.closest('th[data-sort]');
    if (sortTh) {
      const col = sortTh.dataset.sort;
      let sortBy = col;
      let sortDir = 'desc';
      if (state.prefs.sortBy === col) {
        if (state.prefs.sortDir === 'desc') sortDir = 'asc';
        else sortBy = 'order';
      }
      send({ type: 'SET_PREFS', prefs: { sortBy, sortDir } });
      return;
    }

    const rem = e.target.closest('button[data-remove]');
    if (rem) {
      send({ type: 'REMOVE_VIDEO', videoId: rem.dataset.remove });
    }
  });

  async function init() {
    if (!isFullMode && chrome.tabs?.query) {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        activeTabVideoId = core.extractVideoId(tabs?.[0]?.url || '');
      } catch {
        activeTabVideoId = null;
      }
    }

    const res = await send({ type: 'GET_STATE' });
    if (res && res.ok) {
      state = {
        videos: Array.isArray(res.videos) ? res.videos : [],
        prefs: { ...core.DEFAULT_PREFS, ...(res.prefs || {}) }
      };
    }
    render();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue || {};
      state = {
        videos: Array.isArray(next.videos) ? next.videos : [],
        prefs: { ...core.DEFAULT_PREFS, ...(next.prefs || {}) }
      };
      render();
    });
  }

  init();
})();
