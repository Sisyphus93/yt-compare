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
  const ICON_CHEVRON = '<svg class="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';

  let state = {
    videos: [],
    prefs: core.normalizePrefs(core.DEFAULT_PREFS)
  };
  let activeTabVideoId = null;
  let toastTimer = null;
  let dismissedLegacyHint = false;
  const expandedIds = new Set();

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

    <div class="legacy-banner" id="legacy-banner" style="display:none">
      <span>Some entries are missing comments or publish dates.</span>
      <div class="legacy-banner-actions">
        <button type="button" class="link-btn" id="btn-legacy-refresh">Refresh</button>
        <button type="button" class="dismiss-btn" id="btn-legacy-dismiss" title="Dismiss">${ICON_CLOSE}</button>
      </div>
    </div>

    <div class="table-wrap" id="table-wrap"></div>

    <div class="footer" id="footer" style="display:none">
      <div class="footer-note" title="Index (0–100) is relative to the current list — adding or removing an outlier shifts other scores slightly. Weights: 30% Likes / Views, 25% Views / Subs, 25% Velocity, 20% Comments / Views.">
        <span>Average</span>
        <span class="footer-sub">Relative 0–100 · 30 / 25 / 25 / 20</span>
      </div>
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
  const legacyBanner = document.getElementById('legacy-banner');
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

  function pruneExpanded() {
    const valid = new Set(state.videos.filter((v) => v.status === 'ready').map((v) => v.id));
    for (const id of expandedIds) {
      if (!valid.has(id)) expandedIds.delete(id);
    }
  }

  function renderMetricCell(video, res, key, mode) {
    if (video.status === 'loading') return '<span class="skeleton"></span>';
    if (video.status === 'error') return '<span class="err-text">—</span>';

    const rawVal = key === 'velocity' ? res?.raw?.velocity1yEq : res?.raw?.[key];
    const score = res?.scores?.[key];
    const formatted = key === 'commentRate' && video.commentsDisabled
      ? 'Off'
      : core.formatMetric(key, rawVal, mode);
    const tip = core.escapeHtml(core.getMetricTooltip(key, video, res, mode));
    const width = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;

    return `
      <div class="metric-cell" title="${tip}">
        <span class="metric-val">${core.escapeHtml(formatted)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${width.toFixed(1)}%"></div></div>
      </div>
    `;
  }

  function renderIndexCell(video, res, readyCount, mode) {
    if (video.status === 'loading') return '<span class="skeleton"></span>';
    if (video.status === 'error') return '<span class="err-text">—</span>';

    const val = res?.index;
    const isLeader = readyCount >= 2 && res?.rank === 1 && Number.isFinite(val);
    const width = Number.isFinite(val) ? Math.max(0, Math.min(100, val)) : 0;
    const tip = core.escapeHtml(core.getIndexTooltip(video, res, mode));

    return `
      <div class="index-cell" title="${tip}">
        <div class="index-stack">
          <span class="index-val${isLeader ? ' leader' : ''}">${core.escapeHtml(core.formatIndex(val))}</span>
          <div class="bar-track index-bar"><div class="bar-fill${isLeader ? ' leader' : ''}" style="width:${width.toFixed(1)}%"></div></div>
        </div>
        ${ICON_CHEVRON}
      </div>
    `;
  }

  function renderBreakdownRow(video, res, colSpan, mode, isLast) {
    const viewLabel = core.formatCompact(video.views);
    const subLabel = video.subsApprox ? `~${core.formatCompact(video.subs)}` : core.formatCompact(video.subs);
    const likeLabel = video.likesApprox ? `~${core.formatCompact(video.likes)}` : core.formatCompact(video.likes);
    const commentLabel = video.commentsApprox ? `~${core.formatCompact(video.comments)}` : core.formatCompact(video.comments);
    const dateStr = video.publishDate || (typeof video.publishedAt === 'string' ? video.publishedAt.slice(0, 10) : '');

    const cards = core.METRIC_KEYS.map((key) => {
      const label = core.METRIC_LABELS[key];
      const weightPct = `${Math.round(core.INDEX_WEIGHTS[key] * 100)}%`;
      const score = res?.scores?.[key];
      const width = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;
      const tip = core.escapeHtml(core.getMetricTooltip(key, video, res, mode));

      let valText = '—';
      let rawText = '';

      if (key === 'likeRate') {
        valText = core.formatMetric('likeRate', res?.raw?.likeRate, mode);
        rawText = Number.isFinite(res?.raw?.likeRate)
          ? `${likeLabel} / ${viewLabel}`
          : 'Likes unavailable';
      } else if (key === 'viewsPerSub') {
        valText = core.formatMetric('viewsPerSub', res?.raw?.viewsPerSub, mode);
        rawText = Number.isFinite(res?.raw?.viewsPerSub)
          ? `${viewLabel} / ${subLabel}`
          : 'Subs unavailable';
      } else if (key === 'velocity') {
        valText = core.formatVelocity(res?.raw?.velocity1yEq);
        rawText = Number.isFinite(res?.raw?.velocity)
          ? `${core.formatCompact(res.raw.viewsPerDay)}/d · ${core.formatAge(res.raw.ageDays)}${dateStr ? ` (${dateStr})` : ''}`
          : (res?.legacyMissing ? 'Publish date missing — refresh' : 'Publish date unavailable');
      } else if (key === 'commentRate') {
        if (video.commentsDisabled) {
          valText = 'Off';
          rawText = 'Comments off — re-weighted';
        } else if (!Number.isFinite(res?.raw?.commentRate)) {
          valText = '—';
          rawText = res?.legacyMissing ? 'Unavailable — refresh' : 'Unavailable';
        } else {
          valText = core.formatMetric('commentRate', res.raw.commentRate, mode);
          rawText = `${commentLabel} / ${viewLabel}`;
        }
      }

      const scoreText = Number.isFinite(score) ? `${score.toFixed(1)}` : 'Re-wtd';

      return `
        <div class="metric-card" title="${tip}">
          <div class="metric-card-head">
            <span>${core.escapeHtml(label)}</span>
            <span class="metric-weight">${weightPct}</span>
          </div>
          <div class="metric-card-val">${core.escapeHtml(valText)}</div>
          <div class="metric-card-raw">${core.escapeHtml(rawText)}</div>
          <div class="metric-card-score">
            <div class="bar-track"><div class="bar-fill${score >= 99.9 ? ' leader' : ''}" style="width:${width.toFixed(1)}%"></div></div>
            <span class="score-pill">${core.escapeHtml(scoreText)}</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      <tr class="breakdown-row${isLast ? ' last-row' : ''}">
        <td colspan="${colSpan}">
          <div class="breakdown-grid">${cards}</div>
        </td>
      </tr>
    `;
  }

  function render() {
    state.prefs = core.normalizePrefs(state.prefs);
    pruneExpanded();

    const mode = state.prefs.displayMode;
    countChip.textContent = String(state.videos.length);
    modePctBtn.classList.toggle('active', mode === 'percent');
    modeRatioBtn.classList.toggle('active', mode === 'ratio');

    const alreadyHasTab = activeTabVideoId && state.videos.some((v) => v.id === activeTabVideoId);
    addTabBtn.style.display = activeTabVideoId && !alreadyHasTab ? 'inline-block' : 'none';

    if (state.videos.length === 0) {
      legacyBanner.style.display = 'none';
      footer.style.display = 'none';
      tableWrap.innerHTML = `
        <div class="empty">
          <div class="empty-title">Select YouTube videos to compare</div>
          <div>Hover any thumbnail on YouTube and click <strong>+</strong>, or paste video links above.</div>
        </div>
      `;
      return;
    }

    const indexData = core.computeIndexResults(state.videos);
    const summary = core.computeSummary(state.videos, indexData);
    const sorted = core.sortVideos(state.videos, state.prefs.sortBy, state.prefs.sortDir, indexData);
    const readyCount = summary.readyCount;
    const colSpan = isFullMode ? 11 : 4;

    legacyBanner.style.display = summary.hasLegacyMissingData && !dismissedLegacyHint ? 'flex' : 'none';

    const rowsHtml = sorted.map((v, idx) => {
      const res = indexData.byId[v.id];
      const safeId = core.escapeHtml(v.id);
      const safeTitle = core.escapeHtml(v.title || 'Untitled');
      const safeUrl = core.escapeHtml(core.sanitizeHttpUrl(v.url) || `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`);
      const safeThumb = core.escapeHtml(core.sanitizeHttpUrl(v.thumbnail) || `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`);
      const isReady = v.status === 'ready';
      const isExpanded = isReady && expandedIds.has(v.id);
      const isLast = idx === sorted.length - 1;
      const isLeaderRank = readyCount >= 2 && res?.rank === 1;

      const badges = [];
      if (isReady && res?.lowSample) {
        badges.push('<span class="tiny-badge warn" title="Under 200 views — excluded from min/max bounds">Low sample</span>');
      }
      if (isReady && v.commentsDisabled) {
        badges.push('<span class="tiny-badge" title="Comments turned off — weight re-distributed">Comments off</span>');
      } else if (isReady && res?.legacyMissing) {
        badges.push('<span class="tiny-badge warn" title="Missing comments or publish date — refresh to update">Refresh</span>');
      }

      const badgesHtml = badges.length > 0 ? `<span class="badge-row">${badges.join('')}</span>` : '';

      let metaText;
      if (v.status === 'error') {
        metaText = `<span class="err-text">${core.escapeHtml(v.error || 'Unavailable')}</span>`;
      } else if (isFullMode) {
        metaText = `<span class="video-sub-text">${core.escapeHtml(v.channel || '')}</span>${badgesHtml}`;
      } else {
        const parts = [];
        if (v.channel) parts.push(v.channel);
        if (isReady) {
          parts.push(`${core.formatCompact(v.views)} views`);
          parts.push(`${core.formatCompact(v.subs)} subs`);
          const ageStr = core.formatAge(res?.ageDays);
          if (ageStr !== '—') parts.push(ageStr);
        } else {
          parts.push('Loading…');
        }
        metaText = `<span class="video-sub-text">${core.escapeHtml(parts.join(' · '))}</span>${badgesHtml}`;
      }

      const fullCols = isFullMode
        ? `
          <td class="col-full"><span class="raw-num" title="${core.formatExact(v.subs)}">${isReady ? (v.subsApprox ? '~' : '') + core.formatCompact(v.subs) : '—'}</span></td>
          <td class="col-full"><span class="raw-num" title="${core.formatExact(v.views)}">${isReady ? core.formatCompact(v.views) : '—'}</span></td>
          <td class="col-full"><span class="raw-num" title="${core.escapeHtml(v.publishDate || '')}">${isReady ? core.formatAge(res?.ageDays) : '—'}</span></td>
          <td class="col-full">${renderMetricCell(v, res, 'likeRate', mode)}</td>
          <td class="col-full">${renderMetricCell(v, res, 'viewsPerSub', mode)}</td>
          <td class="col-full">${renderMetricCell(v, res, 'velocity', mode)}</td>
          <td class="col-full">${renderMetricCell(v, res, 'commentRate', mode)}</td>
        `
        : '';

      const row = `
        <tr class="video-row${isReady ? ' is-clickable' : ''}${isExpanded ? ' is-expanded' : ''}${isLast ? ' last-row' : ''}" data-id="${safeId}">
          <td class="col-rank"><span class="rank-num${isLeaderRank ? ' leader' : ''}">${res && Number.isFinite(res.rank) ? res.rank : '—'}</span></td>
          <td class="col-video">
            <div class="video-cell">
              <a href="${safeUrl}" target="_blank" rel="noopener noreferrer">
                <img class="thumb" src="${safeThumb}" alt="" loading="lazy" />
              </a>
              <div class="video-meta">
                <a class="video-title" href="${safeUrl}" target="_blank" rel="noopener noreferrer" title="${safeTitle}">${safeTitle}</a>
                <div class="video-sub">${metaText}</div>
              </div>
            </div>
          </td>
          ${fullCols}
          <td>${renderIndexCell(v, res, readyCount, mode)}</td>
          <td class="col-actions">
            <button type="button" class="icon-btn remove-btn" data-remove="${safeId}" title="Remove">${ICON_CLOSE}</button>
          </td>
        </tr>
      `;

      return isExpanded ? row + renderBreakdownRow(v, res, colSpan, mode, isLast) : row;
    }).join('');

    const fullHeaders = isFullMode
      ? `
        <th class="col-full ${state.prefs.sortBy === 'subs' ? 'sorted' : ''}" data-sort="subs">Subs${sortIndicator('subs')}</th>
        <th class="col-full ${state.prefs.sortBy === 'views' ? 'sorted' : ''}" data-sort="views">Views${sortIndicator('views')}</th>
        <th class="col-full ${state.prefs.sortBy === 'age' ? 'sorted' : ''}" data-sort="age" title="Time since publish">Age${sortIndicator('age')}</th>
        <th class="col-full ${state.prefs.sortBy === 'likeRate' ? 'sorted' : ''}" data-sort="likeRate" title="Likes / Views (30% weight)">Likes / Views${sortIndicator('likeRate')}</th>
        <th class="col-full ${state.prefs.sortBy === 'viewsPerSub' ? 'sorted' : ''}" data-sort="viewsPerSub" title="Views / Subs (25% weight)">Views / Subs${sortIndicator('viewsPerSub')}</th>
        <th class="col-full ${state.prefs.sortBy === 'velocity' ? 'sorted' : ''}" data-sort="velocity" title="1-year-equivalent pace from views / √(age + 7) (25% weight)">Velocity${sortIndicator('velocity')}</th>
        <th class="col-full ${state.prefs.sortBy === 'commentRate' ? 'sorted' : ''}" data-sort="commentRate" title="Comments / Views (20% weight)">Comments / Views${sortIndicator('commentRate')}</th>
      `
      : '';

    tableWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th class="col-rank" title="Rank by composite Index">#</th>
            <th class="col-video">Video</th>
            ${fullHeaders}
            <th class="col-index ${state.prefs.sortBy === 'index' ? 'sorted' : ''}" data-sort="index" title="Composite 0–100 Index (30% Likes / Views, 25% Views / Subs, 25% Velocity, 20% Comments / Views)">Index${sortIndicator('index')}</th>
            <th class="col-actions"></th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;

    if (readyCount >= 2) {
      footer.style.display = 'flex';
      avgList.innerHTML = `
        <span>Index<strong>${core.escapeHtml(core.formatIndex(summary.avg.index))}</strong></span>
        <span>Likes / Views<strong>${core.escapeHtml(core.formatMetric('likeRate', summary.avg.likeRate, mode))}</strong></span>
        <span>Views / Subs<strong>${core.escapeHtml(core.formatMetric('viewsPerSub', summary.avg.viewsPerSub, mode))}</strong></span>
        <span>Comments / Views<strong>${core.escapeHtml(core.formatMetric('commentRate', summary.avg.commentRate, mode))}</strong></span>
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
    dismissedLegacyHint = false;
    send({ type: 'REFRESH_ALL' });
    showToast('Refreshing…');
  });

  document.getElementById('btn-legacy-refresh').addEventListener('click', () => {
    if (state.videos.length === 0) return;
    dismissedLegacyHint = false;
    send({ type: 'REFRESH_ALL' });
    showToast('Refreshing…');
  });

  document.getElementById('btn-legacy-dismiss').addEventListener('click', () => {
    dismissedLegacyHint = true;
    legacyBanner.style.display = 'none';
  });

  document.getElementById('btn-copy').addEventListener('click', async () => {
    if (state.videos.length === 0) return;
    try {
      const indexData = core.computeIndexResults(state.videos);
      const sorted = core.sortVideos(state.videos, state.prefs.sortBy, state.prefs.sortDir, indexData);
      await navigator.clipboard.writeText(core.buildCsv(sorted, indexData));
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
    expandedIds.clear();
    dismissedLegacyHint = false;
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
        if (state.prefs.sortDir === 'desc') {
          sortDir = 'asc';
        } else {
          sortBy = 'index';
          sortDir = 'desc';
        }
      }
      send({ type: 'SET_PREFS', prefs: { sortBy, sortDir } });
      return;
    }

    const rem = e.target.closest('button[data-remove]');
    if (rem) {
      expandedIds.delete(rem.dataset.remove);
      send({ type: 'REMOVE_VIDEO', videoId: rem.dataset.remove });
      return;
    }

    if (e.target.closest('a, button')) return;

    const row = e.target.closest('tr.video-row.is-clickable');
    if (row && row.dataset.id) {
      const id = row.dataset.id;
      if (expandedIds.has(id)) expandedIds.delete(id);
      else expandedIds.add(id);
      render();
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
        prefs: core.normalizePrefs(res.prefs)
      };
    }
    render();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue || {};
      state = {
        videos: Array.isArray(next.videos) ? next.videos : [],
        prefs: core.normalizePrefs(next.prefs)
      };
      render();
    });
  }

  init();
})();
