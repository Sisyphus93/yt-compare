(function () {
  'use strict';

  const core = globalThis.YTCompareCore;
  if (!core) return;

  const STORAGE_KEY = 'ytc_state_v1';

  const ICON_PLUS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
  const ICON_CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.4l3 3 6.6-6.6"/></svg>';
  const ICON_REFRESH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 3v3h-3"/></svg>';
  const ICON_COPY = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6"/><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 4.2h10.4M6 4.2V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.2M4.5 4.2l.6 8.6a1.2 1.2 0 0 0 1.2 1.1h3.4a1.2 1.2 0 0 0 1.2-1.1l.6-8.6"/></svg>';

  let state = {
    videos: [],
    prefs: { ...core.DEFAULT_PREFS }
  };
  let modalOpen = false;
  let toastTimer = null;
  let scanTimer = null;
  let hoverCard = null;
  let hoverRaf = 0;

  function safeSend(message) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve({ ok: false });
          return;
        }
        chrome.runtime.sendMessage(message, (res) => {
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

  function isSelected(videoId) {
    return !!videoId && state.videos.some((v) => v.id === videoId);
  }

  function isDarkMode() {
    return document.documentElement.hasAttribute('dark');
  }

  // ---------- Card Detection & Injection ----------

  const CARD_SELECTORS = [
    'yt-lockup-view-model',
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-playlist-video-renderer',
    'ytd-playlist-panel-video-renderer',
    'ytm-shorts-lockup-view-model-v2',
    'ytd-reel-item-renderer'
  ].join(',');

  function findVideoLink(card) {
    return (
      card.querySelector('a#thumbnail[href]') ||
      card.querySelector('a.ytLockupViewModelContentImage[href]') ||
      card.querySelector('a.yt-lockup-view-model__content-image[href]') ||
      card.querySelector('a.ytLockupMetadataViewModelTitle[href]') ||
      card.querySelector('a.yt-lockup-metadata-view-model__title[href]') ||
      card.querySelector('a[href*="/watch?v="]') ||
      card.querySelector('a[href*="/shorts/"]')
    );
  }

  function getCardVideoId(card) {
    const link = findVideoLink(card);
    if (!link) return null;
    return core.extractVideoId(link.getAttribute('href') || '');
  }

  function getCardMeta(card, videoId) {
    const titleEl =
      card.querySelector('#video-title') ||
      card.querySelector('.ytLockupMetadataViewModelTitle') ||
      card.querySelector('.yt-lockup-metadata-view-model__title') ||
      card.querySelector('h3 a');
    const channelEl =
      card.querySelector('ytd-channel-name #text') ||
      card.querySelector('#channel-name a') ||
      card.querySelector('.yt-core-attributed-string__link') ||
      card.querySelector('.ytContentMetadataViewModelMetadataText');
    const imgEl = card.querySelector('img[src]');

    return {
      title: (titleEl?.textContent || '').trim() || undefined,
      channel: (channelEl?.textContent || '').trim() || undefined,
      thumbnail: imgEl?.src?.startsWith('http')
        ? imgEl.src
        : `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`
    };
  }

  function getThumbHost(card) {
    const candidate =
      card.querySelector('yt-thumbnail-view-model') ||
      card.querySelector('ytd-thumbnail') ||
      card.querySelector('a.ytLockupViewModelContentImage') ||
      card.querySelector('a.yt-lockup-view-model__content-image') ||
      card.querySelector('a#thumbnail');

    if (!candidate) return null;
    const rect = candidate.getBoundingClientRect();
    if (rect.width > 0 && rect.width < 90) return null;
    return candidate;
  }

  function enhanceCard(card) {
    // Avoid double-wrapping when ytd-rich-item-renderer contains yt-lockup-view-model
    if (card.tagName === 'YTD-RICH-ITEM-RENDERER' && card.querySelector('yt-lockup-view-model')) {
      return;
    }

    const videoId = getCardVideoId(card);
    if (!videoId) return;

    const host = getThumbHost(card);
    if (!host) return;

    card.classList.add('ytc-card-host');
    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }

    let btn = host.querySelector(':scope > .ytc-thumb-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytc-thumb-btn';

      const stopEvent = (e) => {
        e.stopPropagation();
      };
      btn.addEventListener('mousedown', stopEvent);
      btn.addEventListener('pointerdown', stopEvent);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const currentId = getCardVideoId(card);
        if (!currentId) return;
        const meta = getCardMeta(card, currentId);
        safeSend({ type: 'TOGGLE_VIDEO', videoId: currentId, meta });
      });

      host.appendChild(btn);
    }

    const selected = isSelected(videoId);
    btn.dataset.videoId = videoId;
    btn.classList.toggle('is-selected', selected);
    btn.innerHTML = selected ? ICON_CHECK : ICON_PLUS;
    btn.title = selected ? 'Remove from comparison' : 'Add to comparison';
    btn.setAttribute('aria-label', btn.title);
  }

  // A top-layer copy of the hover button lives in the Shadow DOM so it stays
  // visible and clickable above YouTube's inline hover-preview player.
  function getCardThumbRect(card) {
    const host = getThumbHost(card);
    if (!host) return null;
    const rect = host.getBoundingClientRect();
    if (rect.width < 90 || rect.height < 40) return null;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) return null;
    return rect;
  }

  function hideHoverButton() {
    hoverCard = null;
    if (hoverRaf) {
      cancelAnimationFrame(hoverRaf);
      hoverRaf = 0;
    }
    hoverAddEl.classList.remove('is-visible');
  }

  function syncHoverButton() {
    hoverRaf = 0;
    if (modalOpen || !hoverCard || !hoverCard.isConnected) {
      hoverAddEl.classList.remove('is-visible');
      return;
    }

    const videoId = getCardVideoId(hoverCard);
    const rect = videoId ? getCardThumbRect(hoverCard) : null;
    if (!videoId || !rect) {
      hoverAddEl.classList.remove('is-visible');
      return;
    }

    const selected = isSelected(videoId);
    const left = Math.max(4, Math.min(window.innerWidth - 32, rect.left + 8));
    const top = Math.max(4, Math.min(window.innerHeight - 32, rect.top + 8));

    hoverAddEl.dataset.videoId = videoId;
    hoverAddEl.classList.toggle('is-selected', selected);
    hoverAddEl.innerHTML = selected ? ICON_CHECK : ICON_PLUS;
    hoverAddEl.title = selected ? 'Remove from comparison' : 'Add to comparison';
    hoverAddEl.setAttribute('aria-label', hoverAddEl.title);
    hoverAddEl.style.left = `${left}px`;
    hoverAddEl.style.top = `${top}px`;
    hoverAddEl.classList.add('is-visible');
  }

  function scheduleHoverButton() {
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(syncHoverButton);
  }

  function setHoverCard(card) {
    if (hoverCard === card) {
      if (card && !hoverAddEl.classList.contains('is-visible')) scheduleHoverButton();
      return;
    }
    hoverCard = card;
    if (!card) {
      if (hoverRaf) {
        cancelAnimationFrame(hoverRaf);
        hoverRaf = 0;
      }
      hoverAddEl.classList.remove('is-visible');
      return;
    }
    syncHoverButton();
  }

  function getCurrentWatchMeta(videoId) {
    const titleEl =
      document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
      document.querySelector('h1.ytd-watch-metadata');
    const channelEl =
      document.querySelector('ytd-watch-metadata ytd-channel-name a') ||
      document.querySelector('#owner #channel-name a');
    return {
      title: (titleEl?.textContent || '').trim() || undefined,
      channel: (channelEl?.textContent || '').trim() || undefined,
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`
    };
  }

  function enhanceWatchPage() {
    const watchId = core.extractVideoId(location.href);
    const isWatchRoute = location.pathname === '/watch';
    const existing = document.querySelector('.ytc-watch-btn');

    if (!isWatchRoute || !watchId) {
      if (existing) existing.remove();
      return;
    }

    const anchor =
      document.querySelector('ytd-watch-metadata #top-row #actions') ||
      document.querySelector('ytd-watch-metadata #actions-inner');
    if (!anchor) return;

    let btn = anchor.querySelector('.ytc-watch-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytc-watch-btn';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = core.extractVideoId(location.href);
        if (!id) return;
        safeSend({ type: 'TOGGLE_VIDEO', videoId: id, meta: getCurrentWatchMeta(id) });
      });
      anchor.insertBefore(btn, anchor.firstChild);
    }

    const selected = isSelected(watchId);
    btn.dataset.videoId = watchId;
    btn.classList.toggle('is-selected', selected);
    btn.innerHTML = `${selected ? ICON_CHECK : ICON_PLUS}<span>${selected ? 'Added' : 'Compare'}</span>`;
    btn.title = selected ? 'Remove current video from comparison' : 'Add current video to comparison';
  }

  function syncButtonStates() {
    document.querySelectorAll('.ytc-thumb-btn').forEach((btn) => {
      const card = btn.closest('.ytc-card-host');
      const vid = card ? getCardVideoId(card) : btn.dataset.videoId;
      if (!vid) return;
      const selected = isSelected(vid);
      btn.dataset.videoId = vid;
      btn.classList.toggle('is-selected', selected);
      btn.innerHTML = selected ? ICON_CHECK : ICON_PLUS;
      btn.title = selected ? 'Remove from comparison' : 'Add to comparison';
    });

    enhanceWatchPage();
  }

  function scanPage() {
    if (document.hidden) return;
    const cards = document.querySelectorAll(CARD_SELECTORS);
    for (const card of cards) {
      enhanceCard(card);
    }
    enhanceWatchPage();

    if (hoverCard) {
      if (hoverCard.isConnected) scheduleHoverButton();
      else hideHoverButton();
    }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      requestAnimationFrame(scanPage);
    }, 180);
  }

  // ---------- Shadow DOM Floating Pill & Comparison Modal ----------

  const shadowHost = document.createElement('div');
  shadowHost.id = 'yt-compare-root';
  const shadow = shadowHost.attachShadow({ mode: 'open' });

  const SHADOW_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.4;
      color-scheme: dark;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    .shell {
      --bg: rgba(16, 16, 18, 0.92);
      --bg-solid: #121214;
      --bg-soft: rgba(255, 255, 255, 0.04);
      --bg-hover: rgba(255, 255, 255, 0.07);
      --border: rgba(255, 255, 255, 0.09);
      --text: #f4f4f5;
      --text-2: #a1a1aa;
      --text-3: #71717a;
      --accent: #34d399;
      --accent-soft: rgba(52, 211, 153, 0.14);
      --bar-bg: rgba(255, 255, 255, 0.07);
      --bar-fill: rgba(255, 255, 255, 0.24);
      --danger: #f87171;
      --shadow: 0 24px 64px rgba(0, 0, 0, 0.55), 0 0 0 1px var(--border);
      color: var(--text);
    }

    .shell[data-theme="light"] {
      --bg: rgba(255, 255, 255, 0.94);
      --bg-solid: #ffffff;
      --bg-soft: rgba(0, 0, 0, 0.03);
      --bg-hover: rgba(0, 0, 0, 0.055);
      --border: rgba(0, 0, 0, 0.09);
      --text: #09090b;
      --text-2: #52525b;
      --text-3: #a1a1aa;
      --accent: #059669;
      --accent-soft: rgba(5, 150, 105, 0.11);
      --bar-bg: rgba(0, 0, 0, 0.06);
      --bar-fill: rgba(0, 0, 0, 0.22);
      --danger: #dc2626;
      --shadow: 0 24px 64px rgba(0, 0, 0, 0.16), 0 0 0 1px var(--border);
      color-scheme: light;
    }

    /* Floating Pill */
    .pill {
      position: fixed;
      right: 22px;
      bottom: 22px;
      z-index: 2147483640;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      height: 40px;
      padding: 0 14px 0 16px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      color: var(--text);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3);
      cursor: pointer;
      transition: transform 0.18s ease, border-color 0.18s ease, opacity 0.18s ease;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: -0.01em;
      user-select: none;
    }

    .pill:hover {
      transform: translateY(-1px);
      border-color: var(--accent);
    }

    .pill.hidden {
      opacity: 0;
      pointer-events: none;
      transform: translateY(10px);
    }

    .pill-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
    }

    .pill-count {
      font-variant-numeric: tabular-nums;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 600;
    }

    /* Modal Backdrop & Card */
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483645;
      background: rgba(0, 0, 0, 0.52);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      animation: fadeIn 0.14s ease;
    }

    .backdrop.hidden {
      display: none;
    }

    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    .modal {
      width: min(980px, 100%);
      max-height: min(82vh, 720px);
      background: var(--bg);
      backdrop-filter: blur(24px);
      -webkit-backdrop-filter: blur(24px);
      border-radius: 16px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 16px 20px;
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.02em;
    }

    .count-chip {
      font-size: 11px;
      font-weight: 600;
      color: var(--text-2);
      background: var(--bg-soft);
      border: 1px solid var(--border);
      padding: 1px 7px;
      border-radius: 999px;
      font-variant-numeric: tabular-nums;
    }

    .controls {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .seg {
      display: inline-flex;
      background: var(--bg-soft);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
    }

    .seg button {
      border: 0;
      background: transparent;
      color: var(--text-2);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: background-color 0.14s, color 0.14s;
    }

    .seg button.active {
      background: var(--bg-solid);
      color: var(--text);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
    }

    .icon-btn {
      width: 30px;
      height: 30px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-2);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      transition: background-color 0.14s, color 0.14s, border-color 0.14s;
    }

    .icon-btn:hover {
      background: var(--bg-hover);
      color: var(--text);
    }

    .icon-btn.danger:hover {
      color: var(--danger);
    }

    .icon-btn svg {
      width: 14px;
      height: 14px;
    }

    .add-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--bg-soft);
    }

    .add-input {
      flex: 1;
      height: 32px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-solid);
      color: var(--text);
      font-family: inherit;
      font-size: 12.5px;
      outline: none;
      transition: border-color 0.14s;
    }

    .add-input:focus {
      border-color: var(--accent);
    }

    .add-input::placeholder {
      color: var(--text-3);
    }

    .btn-sm {
      height: 32px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-solid);
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 0.14s, border-color 0.14s;
    }

    .btn-sm:hover {
      background: var(--bg-hover);
      border-color: var(--accent);
    }

    .table-wrap {
      flex: 1;
      overflow: auto;
      padding: 0 20px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 720px;
    }

    thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--bg-solid);
      text-align: right;
      font-size: 11px;
      font-weight: 500;
      color: var(--text-3);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 12px 10px 10px;
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      transition: color 0.14s;
    }

    thead th:first-child {
      text-align: left;
      padding-left: 0;
      cursor: default;
    }

    thead th:last-child {
      width: 44px;
      cursor: default;
      padding-right: 0;
    }

    thead th:hover:not(:first-child):not(:last-child),
    thead th.sorted {
      color: var(--text);
    }

    tbody tr {
      border-bottom: 1px solid var(--border);
      transition: background-color 0.12s;
    }

    tbody tr:last-child {
      border-bottom: 0;
    }

    tbody tr:hover {
      background: var(--bg-hover);
    }

    td {
      padding: 12px 10px;
      vertical-align: middle;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    td:first-child {
      text-align: left;
      padding-left: 0;
      max-width: 340px;
    }

    td:last-child {
      padding-right: 0;
      width: 44px;
    }

    .video-cell {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 240px;
    }

    .thumb {
      width: 72px;
      height: 40px;
      border-radius: 6px;
      object-fit: cover;
      flex-shrink: 0;
      background: var(--bg-soft);
      border: 1px solid var(--border);
    }

    .video-meta {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .video-title {
      color: var(--text);
      text-decoration: none;
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      letter-spacing: -0.01em;
    }

    .video-title:hover {
      color: var(--accent);
    }

    .video-sub {
      color: var(--text-3);
      font-size: 11.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .raw-num {
      font-size: 12px;
      color: var(--text-2);
      white-space: nowrap;
    }

    .metric-cell {
      display: inline-flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 5px;
      min-width: 86px;
    }

    .metric-val {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--text);
      padding: 1px 6px;
      border-radius: 6px;
      letter-spacing: -0.01em;
    }

    .metric-val.leader {
      color: var(--accent);
      background: var(--accent-soft);
    }

    .bar-track {
      width: 76px;
      height: 3px;
      border-radius: 999px;
      background: var(--bar-bg);
      overflow: hidden;
    }

    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--bar-fill);
      transition: width 0.25s ease;
    }

    .bar-fill.leader {
      background: var(--accent);
    }

    .row-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      opacity: 0.45;
      transition: opacity 0.14s;
    }

    tbody tr:hover .row-actions {
      opacity: 1;
    }

    .skeleton {
      display: inline-block;
      width: 54px;
      height: 14px;
      border-radius: 4px;
      background: var(--bar-bg);
      animation: pulse 1.2s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 0.45; }
      50% { opacity: 0.9; }
    }

    .err-text {
      color: var(--danger);
      font-size: 11.5px;
    }

    .summary-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 11px 20px;
      border-top: 1px solid var(--border);
      background: var(--bg-soft);
      font-size: 11.5px;
      color: var(--text-2);
    }

    .summary-metrics {
      display: flex;
      align-items: center;
      gap: 18px;
      font-variant-numeric: tabular-nums;
    }

    .summary-metrics strong {
      color: var(--text);
      font-weight: 600;
      margin-left: 4px;
    }

    .empty {
      padding: 48px 20px;
      text-align: center;
      color: var(--text-2);
    }

    .empty-title {
      font-size: 14px;
      font-weight: 500;
      color: var(--text);
      margin-bottom: 4px;
    }

    /* Top-layer thumbnail hover button */
    .hover-add {
      position: fixed;
      z-index: 2147483642;
      width: 28px;
      height: 28px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      background: rgba(15, 15, 17, 0.72);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      color: #f4f4f5;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      opacity: 0;
      transform: scale(0.92);
      pointer-events: none;
      transition: opacity 0.16s ease, transform 0.16s ease, background-color 0.16s ease, border-color 0.16s ease;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
      outline: none;
    }

    .hover-add.is-visible {
      opacity: 1;
      transform: scale(1);
      pointer-events: auto;
    }

    .hover-add:hover {
      background: rgba(24, 24, 27, 0.92);
      border-color: rgba(255, 255, 255, 0.45);
    }

    .hover-add.is-selected {
      background: #10b981;
      border-color: #34d399;
      color: #052e16;
      box-shadow: 0 4px 14px rgba(16, 185, 129, 0.42);
    }

    .hover-add svg {
      width: 14px;
      height: 14px;
      display: block;
      pointer-events: none;
    }

    .toast {
      position: fixed;
      left: 50%;
      bottom: 28px;
      transform: translateX(-50%);
      z-index: 2147483647;
      padding: 7px 14px;
      border-radius: 999px;
      background: var(--text);
      color: var(--bg-solid);
      font-size: 12px;
      font-weight: 500;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.16s ease;
    }

    .toast.show {
      opacity: 1;
    }
  `;

  shadow.innerHTML = `
    <style>${SHADOW_CSS}</style>
    <div class="shell" data-theme="dark">
      <button type="button" class="pill hidden" id="ytc-pill" title="Open YT Compare">
        <span class="pill-dot"></span>
        <span>Compare</span>
        <span class="pill-count" id="ytc-pill-count">0</span>
      </button>

      <button type="button" class="hover-add" id="ytc-hover-add" tabindex="-1" title="Add to comparison" aria-label="Add to comparison"></button>

      <div class="backdrop hidden" id="ytc-backdrop">
        <div class="modal" role="dialog" aria-modal="true" aria-label="YouTube Video Comparison">
          <div class="header">
            <div class="brand">
              <span>YT Compare</span>
              <span class="count-chip" id="ytc-count">0</span>
            </div>
            <div class="controls">
              <div class="seg" role="group" aria-label="Display format">
                <button type="button" data-mode="percent" id="ytc-mode-pct">%</button>
                <button type="button" data-mode="ratio" id="ytc-mode-ratio">Ratio</button>
              </div>
              <button type="button" class="icon-btn" id="ytc-refresh" title="Refresh all">${ICON_REFRESH}</button>
              <button type="button" class="icon-btn" id="ytc-copy" title="Copy CSV">${ICON_COPY}</button>
              <button type="button" class="icon-btn danger" id="ytc-clear" title="Clear all">${ICON_TRASH}</button>
              <button type="button" class="icon-btn" id="ytc-close" title="Close (Esc)">${ICON_CLOSE}</button>
            </div>
          </div>

          <form class="add-bar" id="ytc-add-form">
            <input type="text" class="add-input" id="ytc-add-input" placeholder="Paste YouTube video URL(s) or ID…" autocomplete="off" />
            <button type="submit" class="btn-sm">Add</button>
            <button type="button" class="btn-sm" id="ytc-add-current" style="display:none">+ Current</button>
          </form>

          <div class="table-wrap" id="ytc-body"></div>

          <div class="summary-row" id="ytc-footer" style="display:none">
            <span>Average across loaded videos</span>
            <div class="summary-metrics" id="ytc-averages"></div>
          </div>
        </div>
      </div>

      <div class="toast" id="ytc-toast"></div>
    </div>
  `;

  const shellEl = shadow.querySelector('.shell');
  const pillEl = shadow.getElementById('ytc-pill');
  const pillCountEl = shadow.getElementById('ytc-pill-count');
  const hoverAddEl = shadow.getElementById('ytc-hover-add');
  const backdropEl = shadow.getElementById('ytc-backdrop');
  const countEl = shadow.getElementById('ytc-count');
  const modePctBtn = shadow.getElementById('ytc-mode-pct');
  const modeRatioBtn = shadow.getElementById('ytc-mode-ratio');
  const bodyEl = shadow.getElementById('ytc-body');
  const footerEl = shadow.getElementById('ytc-footer');
  const averagesEl = shadow.getElementById('ytc-averages');
  const addForm = shadow.getElementById('ytc-add-form');
  const addInput = shadow.getElementById('ytc-add-input');
  const addCurrentBtn = shadow.getElementById('ytc-add-current');
  const toastEl = shadow.getElementById('ytc-toast');

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  function setModalOpen(open) {
    modalOpen = open;
    backdropEl.classList.toggle('hidden', !open);
    pillEl.classList.toggle('hidden', state.videos.length === 0 || modalOpen);
    if (open) {
      hideHoverButton();
      renderModal();
    }
  }

  function metricCellHtml(video, key, maxVal, mode) {
    if (video.status === 'loading') {
      return '<span class="skeleton"></span>';
    }
    if (video.status === 'error') {
      return '<span class="err-text">—</span>';
    }
    const m = core.computeMetrics(video);
    const val = m[key];
    const formatted = core.formatMetric(key, val, mode);
    const tooltip = core.escapeHtml(core.getMetricTooltip(key, video));
    const readyCount = state.videos.filter((v) => v.status === 'ready').length;
    const isLeader = readyCount >= 2 && Number.isFinite(val) && maxVal > 0 && Math.abs(val - maxVal) < 1e-12;
    const pctWidth = Number.isFinite(val) && maxVal > 0 ? Math.max(4, Math.min(100, (val / maxVal) * 100)) : 0;

    return `
      <div class="metric-cell" title="${tooltip}">
        <span class="metric-val${isLeader ? ' leader' : ''}">${core.escapeHtml(formatted)}</span>
        <div class="bar-track"><div class="bar-fill${isLeader ? ' leader' : ''}" style="width:${pctWidth.toFixed(1)}%"></div></div>
      </div>
    `;
  }

  function sortIndicator(col) {
    if (state.prefs.sortBy !== col) return '';
    return state.prefs.sortDir === 'asc' ? ' ↑' : ' ↓';
  }

  function renderUI() {
    shellEl.setAttribute('data-theme', isDarkMode() ? 'dark' : 'light');

    const count = state.videos.length;
    pillCountEl.textContent = String(count);
    countEl.textContent = String(count);
    pillEl.classList.toggle('hidden', count === 0 || modalOpen);

    syncButtonStates();
    if (modalOpen) renderModal();
    if (hoverCard && !modalOpen) scheduleHoverButton();
  }

  function renderModal() {
    const mode = state.prefs.displayMode || 'percent';
    modePctBtn.classList.toggle('active', mode === 'percent');
    modeRatioBtn.classList.toggle('active', mode === 'ratio');

    const currentWatchId = core.extractVideoId(location.href);
    const showCurrent = !!currentWatchId && !isSelected(currentWatchId);
    addCurrentBtn.style.display = showCurrent ? 'inline-block' : 'none';

    if (state.videos.length === 0) {
      footerEl.style.display = 'none';
      bodyEl.innerHTML = `
        <div class="empty">
          <div class="empty-title">No videos selected yet</div>
          <div>Hover any YouTube thumbnail and click <strong>+</strong>, or paste a URL above.</div>
        </div>
      `;
      return;
    }

    const sorted = core.sortVideos(state.videos, state.prefs.sortBy, state.prefs.sortDir);
    const summary = core.computeSummary(state.videos);

    const rowsHtml = sorted.map((v) => {
      const safeTitle = core.escapeHtml(v.title || 'Untitled');
      const safeChannel = core.escapeHtml(v.channel || '');
      const safeUrl = core.escapeHtml(core.sanitizeHttpUrl(v.url) || `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`);
      const safeThumb = core.escapeHtml(core.sanitizeHttpUrl(v.thumbnail) || `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`);

      const subLine = v.status === 'error'
        ? `<span class="err-text">${core.escapeHtml(v.error || 'Could not load')}</span>`
        : safeChannel;

      const rawSubs = v.status === 'ready' ? core.formatCompact(v.subs) : '—';
      const rawViews = v.status === 'ready' ? core.formatCompact(v.views) : '—';
      const rawLikes = v.status === 'ready' ? core.formatCompact(v.likes) : '—';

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
          <td><span class="raw-num" title="${core.formatExact(v.subs)}">${rawSubs}</span></td>
          <td><span class="raw-num" title="${core.formatExact(v.views)}">${rawViews}</span></td>
          <td><span class="raw-num" title="${core.formatExact(v.likes)}">${rawLikes}</span></td>
          <td>${metricCellHtml(v, 'subToViews', summary.max.subToViews, mode)}</td>
          <td>${metricCellHtml(v, 'subToLikes', summary.max.subToLikes, mode)}</td>
          <td>${metricCellHtml(v, 'likesToViews', summary.max.likesToViews, mode)}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="icon-btn" data-action="remove" data-id="${core.escapeHtml(v.id)}" title="Remove">${ICON_CLOSE}</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    bodyEl.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Video</th>
            <th data-sort="subs" class="${state.prefs.sortBy === 'subs' ? 'sorted' : ''}">Subs${sortIndicator('subs')}</th>
            <th data-sort="views" class="${state.prefs.sortBy === 'views' ? 'sorted' : ''}">Views${sortIndicator('views')}</th>
            <th data-sort="likes" class="${state.prefs.sortBy === 'likes' ? 'sorted' : ''}">Likes${sortIndicator('likes')}</th>
            <th data-sort="subToViews" class="${state.prefs.sortBy === 'subToViews' ? 'sorted' : ''}" title="Views ÷ Subscribers">Sub → Views${sortIndicator('subToViews')}</th>
            <th data-sort="subToLikes" class="${state.prefs.sortBy === 'subToLikes' ? 'sorted' : ''}" title="Likes ÷ Subscribers">Sub → Likes${sortIndicator('subToLikes')}</th>
            <th data-sort="likesToViews" class="${state.prefs.sortBy === 'likesToViews' ? 'sorted' : ''}" title="Likes ÷ Views">Likes → Views${sortIndicator('likesToViews')}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;

    const readyCount = state.videos.filter((v) => v.status === 'ready').length;
    if (readyCount >= 2) {
      footerEl.style.display = 'flex';
      averagesEl.innerHTML = `
        <span>Sub→Views<strong>${core.escapeHtml(core.formatMetric('subToViews', summary.avg.subToViews, mode))}</strong></span>
        <span>Sub→Likes<strong>${core.escapeHtml(core.formatMetric('subToLikes', summary.avg.subToLikes, mode))}</strong></span>
        <span>Likes→Views<strong>${core.escapeHtml(core.formatMetric('likesToViews', summary.avg.likesToViews, mode))}</strong></span>
      `;
    } else {
      footerEl.style.display = 'none';
    }
  }

  // Top-layer hover button events
  const stopHoverEvent = (e) => e.stopPropagation();
  hoverAddEl.addEventListener('pointerdown', stopHoverEvent);
  hoverAddEl.addEventListener('mousedown', stopHoverEvent);
  hoverAddEl.addEventListener('pointerup', stopHoverEvent);
  hoverAddEl.addEventListener('mouseup', stopHoverEvent);
  hoverAddEl.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!hoverCard || !hoverCard.isConnected) return;
    const videoId = getCardVideoId(hoverCard);
    if (!videoId) return;
    safeSend({ type: 'TOGGLE_VIDEO', videoId, meta: getCardMeta(hoverCard, videoId) });
  });

  document.addEventListener('pointermove', (e) => {
    if (modalOpen) {
      if (hoverCard) hideHoverButton();
      return;
    }

    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(hoverAddEl)) return;

    const target = e.target;
    if (target === shadowHost) {
      if (hoverCard) hideHoverButton();
      return;
    }

    if (target instanceof Element) {
      const card = target.closest(CARD_SELECTORS);
      if (card) {
        setHoverCard(card);
        return;
      }
    }

    if (!hoverCard) return;

    // YouTube's inline preview player covers the card once it opens; keep the
    // top-layer button alive while the pointer remains over the card area.
    if (hoverCard.isConnected) {
      const rect = hoverCard.getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
        return;
      }
    }

    hideHoverButton();
  }, true);

  document.documentElement.addEventListener('pointerleave', () => {
    if (hoverCard) hideHoverButton();
  });

  window.addEventListener('scroll', () => {
    if (hoverCard) scheduleHoverButton();
  }, true);

  window.addEventListener('resize', () => {
    if (hoverCard) scheduleHoverButton();
  }, { passive: true });

  // Event listeners inside Shadow DOM
  pillEl.addEventListener('click', () => setModalOpen(true));
  shadow.getElementById('ytc-close').addEventListener('click', () => setModalOpen(false));
  backdropEl.addEventListener('click', (e) => {
    if (e.target === backdropEl) setModalOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalOpen) setModalOpen(false);
  });

  modePctBtn.addEventListener('click', () => {
    safeSend({ type: 'SET_PREFS', prefs: { displayMode: 'percent' } });
  });
  modeRatioBtn.addEventListener('click', () => {
    safeSend({ type: 'SET_PREFS', prefs: { displayMode: 'ratio' } });
  });

  shadow.getElementById('ytc-refresh').addEventListener('click', () => {
    if (state.videos.length === 0) return;
    safeSend({ type: 'REFRESH_ALL' });
    showToast('Refreshing metrics…');
  });

  shadow.getElementById('ytc-copy').addEventListener('click', async () => {
    if (state.videos.length === 0) return;
    try {
      await navigator.clipboard.writeText(core.buildCsv(state.videos));
      showToast('Copied CSV to clipboard');
    } catch {
      showToast('Could not copy CSV');
    }
  });

  shadow.getElementById('ytc-clear').addEventListener('click', () => {
    if (state.videos.length === 0) return;
    safeSend({ type: 'CLEAR_ALL' });
    showToast('Cleared comparison');
  });

  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const ids = core.extractMultipleVideoIds(addInput.value);
    if (ids.length === 0) {
      showToast('No valid YouTube URL found');
      return;
    }
    safeSend({ type: 'ADD_MANY', videoIds: ids });
    addInput.value = '';
    showToast(ids.length === 1 ? 'Added video' : `Added ${ids.length} videos`);
  });

  addCurrentBtn.addEventListener('click', () => {
    const id = core.extractVideoId(location.href);
    if (!id) return;
    safeSend({ type: 'ADD_VIDEO', videoId: id, meta: getCurrentWatchMeta(id) });
    showToast('Added current video');
  });

  bodyEl.addEventListener('click', (e) => {
    const sortTh = e.target.closest('th[data-sort]');
    if (sortTh) {
      const col = sortTh.dataset.sort;
      let sortBy = col;
      let sortDir = 'desc';
      if (state.prefs.sortBy === col) {
        if (state.prefs.sortDir === 'desc') sortDir = 'asc';
        else sortBy = 'order';
      }
      safeSend({ type: 'SET_PREFS', prefs: { sortBy, sortDir } });
      return;
    }

    const removeBtn = e.target.closest('button[data-action="remove"]');
    if (removeBtn) {
      safeSend({ type: 'REMOVE_VIDEO', videoId: removeBtn.dataset.id });
    }
  });

  // Mount Shadow DOM cleanly
  function mount() {
    if (!document.getElementById('yt-compare-root')) {
      document.documentElement.appendChild(shadowHost);
    }
  }

  // Initial load & live storage sync
  async function init() {
    mount();
    const res = await safeSend({ type: 'GET_STATE' });
    if (res && res.ok) {
      state = {
        videos: Array.isArray(res.videos) ? res.videos : [],
        prefs: { ...core.DEFAULT_PREFS, ...(res.prefs || {}) }
      };
    }

    renderUI();
    scanPage();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue || {};
      state = {
        videos: Array.isArray(next.videos) ? next.videos : [],
        prefs: { ...core.DEFAULT_PREFS, ...(next.prefs || {}) }
      };
      renderUI();
    });

    const observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.body, { childList: true, subtree: true });

    const themeObserver = new MutationObserver(() => {
      shellEl.setAttribute('data-theme', isDarkMode() ? 'dark' : 'light');
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });

    window.addEventListener('yt-navigate-finish', () => {
      scheduleScan();
      setTimeout(enhanceWatchPage, 400);
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleScan();
    });
  }

  init();
})();
