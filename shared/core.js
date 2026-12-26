(function (root) {
  'use strict';

  const DEFAULT_PREFS = {
    displayMode: 'percent', // 'percent' | 'ratio'
    sortBy: 'order',        // 'order' | 'subToViews' | 'subToLikes' | 'likesToViews' | 'views' | 'subs' | 'likes'
    sortDir: 'desc'         // 'desc' | 'asc'
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeHttpUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url, 'https://www.youtube.com');
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.href;
      }
    } catch {
      return '';
    }
    return '';
  }

  function extractVideoId(input) {
    if (!input || typeof input !== 'string') return null;
    const raw = input.trim();
    if (!raw) return null;

    if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) return raw;

    try {
      // Accept absolute URLs, scheme-less hosts, and root-relative hrefs (as found in YouTube cards).
      let url;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
        url = new URL(raw);
      } else if (raw.startsWith('/') || raw.startsWith('?')) {
        url = new URL(raw, 'https://www.youtube.com');
      } else if (/^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(raw)) {
        url = new URL(`https://${raw}`);
      } else {
        url = new URL(raw, 'https://www.youtube.com');
      }

      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      const host = url.hostname.toLowerCase();

      if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
        const id = url.pathname.split('/').filter(Boolean)[0];
        if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
      }

      if (host === 'youtube.com' || host.endsWith('.youtube.com') ||
          host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
        const v = url.searchParams.get('v');
        if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

        const m = url.pathname.match(/^\/(?:shorts|live|embed|v)\/([a-zA-Z0-9_-]{11})/);
        if (m) return m[1];
      }
    } catch {
      return null;
    }

    return null;
  }

  function extractMultipleVideoIds(text) {
    if (!text || typeof text !== 'string') return [];
    const tokens = text.split(/[\s,;]+/).filter(Boolean);
    const seen = new Set();
    const out = [];

    for (const token of tokens) {
      const cleaned = token.replace(/^[<("'[\]]+|[>)"'\]]+$/g, '');
      const id = extractVideoId(cleaned);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }

    // Catch URLs embedded in surrounding text that the token pass could not split cleanly.
    const re = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s#]*?&)?v=|shorts\/|live\/|embed\/|v\/))([a-zA-Z0-9_-]{11})/gi;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (!seen.has(match[1])) {
        seen.add(match[1]);
        out.push(match[1]);
      }
    }

    return out;
  }

  function extractJsonObject(html, varName) {
    if (!html || typeof html !== 'string') return null;

    const patterns = [
      new RegExp(`var\\s+${varName}\\s*=\\s*`),
      new RegExp(`window\\["${varName}"\\]\\s*=\\s*`),
      new RegExp(`window\\['${varName}'\\]\\s*=\\s*`),
      new RegExp(`(?<![\\w$])${varName}\\s*=\\s*`)
    ];

    for (const re of patterns) {
      const match = re.exec(html);
      if (!match) continue;

      let i = match.index + match[0].length;
      while (i < html.length && /\s/.test(html[i])) i++;
      if (html[i] !== '{') continue;

      const start = i;
      let depth = 0;
      let inString = false;
      let escaped = false;

      for (; i < html.length; i++) {
        const ch = html[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(start, i + 1));
            } catch {
              break;
            }
          }
        }
      }
    }

    return null;
  }

  function detectLang(html) {
    const m = html && html.match(/<html[^>]*\blang=["']([^"']+)["']/i);
    return (m ? m[1] : 'en').toLowerCase();
  }

  function getText(obj) {
    if (!obj) return '';
    if (typeof obj === 'string') return obj;
    if (typeof obj.simpleText === 'string') return obj.simpleText;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.runs)) {
      return obj.runs.map((r) => r?.text || '').join('');
    }
    return '';
  }

  function parseHumanCount(raw, lang = 'en') {
    if (raw === null || raw === undefined) return { value: null, approx: false };
    const text = String(raw).replace(/\u00a0/g, ' ').trim();
    if (!text) return { value: null, approx: false };

    const lower = text.toLowerCase();
    if (/\b(no views?|no likes?|no subscribers?|görüntüleme yok|beğeni yok|abone yok)\b/.test(lower)) {
      return { value: 0, approx: false };
    }

    const isTurkish = lang.startsWith('tr') || /\b(abone|görüntüleme|beğen)/.test(lower);

    const suffixRe = /(\d[\d.,\s]*)\s*(billion|million|thousand|milyar|milyon|bin|bn|mn|mr|b|m|k)(?![a-zçğıöşü])/i;
    const sm = text.match(suffixRe);
    if (sm) {
      let numStr = sm[1].replace(/\s+/g, '');
      const unit = sm[2].toLowerCase();

      if (numStr.includes(',') && numStr.includes('.')) {
        if (numStr.lastIndexOf(',') > numStr.lastIndexOf('.')) {
          numStr = numStr.replace(/\./g, '').replace(',', '.');
        } else {
          numStr = numStr.replace(/,/g, '');
        }
      } else if (numStr.includes(',')) {
        numStr = numStr.replace(',', '.');
      }

      const num = parseFloat(numStr);
      if (!Number.isFinite(num)) return { value: null, approx: false };

      let mult = 1;
      if (unit === 'k' || unit === 'thousand' || unit === 'bin' || (unit === 'b' && isTurkish)) {
        mult = 1e3;
      } else if (unit === 'm' || unit === 'mn' || unit === 'million' || unit === 'milyon') {
        mult = 1e6;
      } else if (unit === 'b' || unit === 'bn' || unit === 'mr' || unit === 'billion' || unit === 'milyar') {
        mult = 1e9;
      }

      return { value: Math.round(num * mult), approx: true };
    }

    const dm = text.match(/\d[\d.,\s]*/);
    if (!dm) return { value: null, approx: false };

    const digits = dm[0].replace(/\D/g, '');
    if (!digits) return { value: null, approx: false };

    const val = parseInt(digits, 10);
    return Number.isFinite(val) ? { value: val, approx: false } : { value: null, approx: false };
  }

  function findNodes(rootObj, targetKey, maxHits = 20) {
    const hits = [];
    if (!rootObj || typeof rootObj !== 'object') return hits;

    const stack = [rootObj];
    while (stack.length > 0 && hits.length < maxHits) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          stack.push(node[i]);
        }
      } else {
        const keys = Object.keys(node);
        for (let i = keys.length - 1; i >= 0; i--) {
          const k = keys[i];
          const v = node[k];
          if (k === targetKey) {
            hits.push(v);
            if (hits.length >= maxHits) break;
          }
          if (v && typeof v === 'object') {
            stack.push(v);
          }
        }
      }
    }

    return hits;
  }

  function extractLikes(initialData, html, lang) {
    const exactCandidates = [];
    const approxCandidates = [];
    const countPattern = '([\\d.,\\s\\u00a0]+?(?:\\s*(?:billion|million|thousand|milyar|milyon|bin|bn|mn|mr|[bmk]))?)';
    const enLikeRe = new RegExp(`along with\\s+${countPattern}\\s+other`, 'i');
    const trLikeRe = new RegExp(`(?:diğer\\s+${countPattern}\\s+kişi|${countPattern}\\s+diğer\\s+kişi)`, 'i');
    const enPeopleRe = new RegExp(`along with\\s+${countPattern}\\s+other\\s+people`, 'i');

    const record = (parsed) => {
      if (!parsed || parsed.value === null) return;
      if (parsed.approx) approxCandidates.push(parsed.value);
      else exactCandidates.push(parsed.value);
    };

    if (initialData) {
      // 1) Factoid renderers inside description header
      const factoids = findNodes(initialData, 'factoidRenderer', 30);
      for (const f of factoids) {
        const label = getText(f?.label).toLowerCase();
        const a11y = String(f?.accessibilityText || '');
        const isLikeFactoid =
          /^(likes?|beğeni|beğeniler)$/i.test(label) ||
          /(^|\s)(likes?|beğeni)/i.test(a11y);

        if (!isLikeFactoid) continue;

        if (a11y) record(parseHumanCount(a11y, lang));
        const valText = getText(f?.value);
        if (valText) record(parseHumanCount(valText, lang));
      }

      // 2) Modern segmentedLikeDislikeButtonViewModel / likeButtonViewModel
      const likeViewModels = findNodes(initialData, 'likeButtonViewModel', 10);
      for (const outer of likeViewModels) {
        const inner = outer?.likeButtonViewModel || outer;
        const toggleOuter = inner?.toggleButtonViewModel;
        const toggle = toggleOuter?.toggleButtonViewModel || toggleOuter;
        const btnVariants = [
          toggle?.defaultButtonViewModel?.buttonViewModel,
          toggle?.toggledButtonViewModel?.buttonViewModel
        ].filter(Boolean);

        for (const btn of btnVariants) {
          const a11y = String(btn.accessibilityText || '');
          const enMatch = a11y.match(enLikeRe);
          if (enMatch) {
            record(parseHumanCount(enMatch[1], 'en'));
          } else {
            const trMatch = a11y.match(trLikeRe);
            if (trMatch) {
              record(parseHumanCount(trMatch[1] || trMatch[2], 'tr'));
            }
          }

          if (btn.title && /\d/.test(btn.title)) {
            record(parseHumanCount(btn.title, lang));
          }
        }
      }

      // 3) Legacy segmentedLikeDislikeButtonRenderer
      const legacyButtons = findNodes(initialData, 'segmentedLikeDislikeButtonRenderer', 5);
      for (const seg of legacyButtons) {
        const tbr = seg?.likeButton?.toggleButtonRenderer;
        if (!tbr) continue;

        const candidates = [
          tbr?.defaultText?.accessibility?.accessibilityData?.label,
          tbr?.toggledText?.accessibility?.accessibilityData?.label,
          tbr?.accessibilityData?.accessibilityData?.label,
          getText(tbr?.defaultText),
          getText(tbr?.toggledText)
        ].filter(Boolean);

        for (const text of candidates) {
          const enMatch = text.match(enLikeRe);
          if (enMatch) {
            record(parseHumanCount(enMatch[1], 'en'));
          } else if (/\d/.test(text)) {
            record(parseHumanCount(text, lang));
          }
        }
      }
    }

    // 4) Direct HTML regex fallback for the exact like accessibility string
    if (exactCandidates.length === 0 && html) {
      const m = html.match(enPeopleRe);
      if (m) record(parseHumanCount(m[1], 'en'));
    }

    if (exactCandidates.length > 0) {
      return { value: exactCandidates[0], approx: false };
    }
    if (approxCandidates.length > 0) {
      return { value: approxCandidates[0], approx: true };
    }
    return { value: null, approx: false };
  }

  function extractSubscribers(initialData, lang) {
    if (!initialData) return { value: null, approx: false };

    const owners = findNodes(initialData, 'videoOwnerRenderer', 5);
    for (const owner of owners) {
      const subObj = owner?.subscriberCountText;
      if (!subObj) continue;

      const a11y = subObj?.accessibility?.accessibilityData?.label;
      if (a11y) {
        const parsed = parseHumanCount(a11y, lang);
        if (parsed.value !== null) return parsed;
      }

      const text = getText(subObj);
      if (text) {
        const parsed = parseHumanCount(text, lang);
        if (parsed.value !== null) return parsed;
      }
    }

    return { value: null, approx: false };
  }

  function pickThumbnail(videoDetails, videoId) {
    const thumbs = videoDetails?.thumbnail?.thumbnails;
    if (Array.isArray(thumbs) && thumbs.length > 0) {
      const preferred =
        thumbs.find((t) => t.width >= 300 && t.width <= 480) ||
        thumbs[thumbs.length - 1];
      const safe = sanitizeHttpUrl(preferred?.url);
      if (safe) return safe;
    }
    return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
  }

  function parseWatchPageHtml(html, videoId) {
    if (!html || typeof html !== 'string') {
      return { ok: false, error: 'Empty response' };
    }

    const lang = detectLang(html);
    const player = extractJsonObject(html, 'ytInitialPlayerResponse');
    if (!player) {
      return { ok: false, error: 'Blocked or consent page returned' };
    }

    const status = player?.playabilityStatus?.status;
    if (status && status !== 'OK') {
      const reason = player?.playabilityStatus?.reason || status;
      return { ok: false, error: reason };
    }

    const details = player?.videoDetails;
    if (!details || !details.videoId) {
      return { ok: false, error: 'Missing video details' };
    }

    const initialData = extractJsonObject(html, 'ytInitialData');
    const micro = player?.microformat?.playerMicroformatRenderer || {};

    const viewsRaw = details.viewCount ?? micro.viewCount;
    const views = viewsRaw !== undefined && viewsRaw !== null && /^\d+$/.test(String(viewsRaw))
      ? parseInt(String(viewsRaw), 10)
      : parseHumanCount(viewsRaw, lang).value;

    const likesInfo = extractLikes(initialData, html, lang);
    const subsInfo = extractSubscribers(initialData, lang);

    const id = details.videoId || videoId;
    const channelUrl = sanitizeHttpUrl(micro.ownerProfileUrl || (details.channelId ? `https://www.youtube.com/channel/${details.channelId}` : ''));

    return {
      ok: true,
      data: {
        id,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
        title: details.title || 'Untitled Video',
        channel: details.author || micro.ownerChannelName || 'Unknown Channel',
        channelUrl,
        thumbnail: pickThumbnail(details, id),
        durationSec: Number.isFinite(Number(details.lengthSeconds)) ? Number(details.lengthSeconds) : null,
        publishDate: typeof micro.publishDate === 'string' ? micro.publishDate.slice(0, 10) : '',
        views: Number.isFinite(views) ? views : null,
        likes: likesInfo.value,
        likesApprox: likesInfo.approx,
        subs: subsInfo.value,
        subsApprox: subsInfo.approx,
        fetchedAt: Date.now()
      }
    };
  }

  function computeMetrics(video) {
    const views = Number.isFinite(video?.views) ? video.views : null;
    const likes = Number.isFinite(video?.likes) ? video.likes : null;
    const subs = Number.isFinite(video?.subs) ? video.subs : null;

    return {
      subToViews: views !== null && subs !== null && subs > 0 ? views / subs : null,
      subToLikes: likes !== null && subs !== null && subs > 0 ? likes / subs : null,
      likesToViews: likes !== null && views !== null && views > 0 ? likes / views : null
    };
  }

  function formatCompact(num) {
    if (!Number.isFinite(num)) return '—';
    const abs = Math.abs(num);
    if (abs >= 1e9) return `${(num / 1e9).toFixed(abs >= 1e10 ? 1 : 2).replace(/\.0+$/, '')}B`;
    if (abs >= 1e6) return `${(num / 1e6).toFixed(abs >= 1e7 ? 1 : 2).replace(/\.0+$/, '')}M`;
    if (abs >= 1e3) return `${(num / 1e3).toFixed(abs >= 1e4 ? 1 : 1).replace(/\.0$/, '')}K`;
    return Math.round(num).toLocaleString('en-US');
  }

  function formatExact(num) {
    if (!Number.isFinite(num)) return '—';
    return Math.round(num).toLocaleString('en-US');
  }

  function formatPercent(value) {
    if (!Number.isFinite(value)) return '—';
    const pct = value * 100;
    if (pct === 0) return '0%';
    if (pct >= 1000) return `${Math.round(pct).toLocaleString('en-US')}%`;
    if (pct >= 10) return `${pct.toFixed(1)}%`;
    if (pct >= 0.1) return `${pct.toFixed(2)}%`;
    return `${pct.toFixed(3)}%`;
  }

  function formatMetric(key, value, mode = 'percent') {
    if (!Number.isFinite(value)) return '—';

    if (mode === 'ratio') {
      if (key === 'subToViews') {
        return value >= 10 ? `${value.toFixed(1)}×` : `${value.toFixed(2)}×`;
      }
      if (value <= 0) return '—';
      const inv = 1 / value;
      if (inv >= 100) return `1 : ${Math.round(inv).toLocaleString('en-US')}`;
      if (inv >= 10) return `1 : ${inv.toFixed(1)}`;
      return `1 : ${inv.toFixed(2)}`;
    }

    return formatPercent(value);
  }

  function getMetricTooltip(key, video) {
    const m = computeMetrics(video);
    const val = m[key];
    if (!Number.isFinite(val)) {
      if (key === 'likesToViews') return 'Likes hidden or unavailable';
      return 'Subscribers or metric unavailable';
    }

    const subLabel = video.subsApprox ? `~${formatCompact(video.subs)}` : formatExact(video.subs);
    const likeLabel = video.likesApprox ? `~${formatCompact(video.likes)}` : formatExact(video.likes);
    const viewLabel = formatExact(video.views);

    if (key === 'subToViews') {
      return `Views ÷ Subs = ${viewLabel} ÷ ${subLabel} (${formatPercent(val)} · ${val.toFixed(2)} views per subscriber)`;
    }
    if (key === 'subToLikes') {
      const inv = val > 0 ? (1 / val).toFixed(1) : '∞';
      return `Likes ÷ Subs = ${likeLabel} ÷ ${subLabel} (${formatPercent(val)} · 1 like per ${inv} subscribers)`;
    }
    if (key === 'likesToViews') {
      const inv = val > 0 ? (1 / val).toFixed(1) : '∞';
      return `Likes ÷ Views = ${likeLabel} ÷ ${viewLabel} (${formatPercent(val)} · 1 like per ${inv} views)`;
    }
    return '';
  }

  function computeSummary(videos) {
    const keys = ['subToViews', 'subToLikes', 'likesToViews'];
    const max = { subToViews: 0, subToLikes: 0, likesToViews: 0 };
    const sums = { subToViews: 0, subToLikes: 0, likesToViews: 0 };
    const counts = { subToViews: 0, subToLikes: 0, likesToViews: 0 };

    for (const v of videos) {
      if (v.status !== 'ready') continue;
      const m = computeMetrics(v);
      for (const k of keys) {
        if (Number.isFinite(m[k])) {
          sums[k] += m[k];
          counts[k]++;
          if (m[k] > max[k]) max[k] = m[k];
        }
      }
    }

    const avg = {};
    for (const k of keys) {
      avg[k] = counts[k] > 0 ? sums[k] / counts[k] : null;
    }

    return { max, avg, counts };
  }

  function sortVideos(videos, sortBy, sortDir) {
    const dir = sortDir === 'asc' ? 1 : -1;
    const copy = videos.slice();

    if (!sortBy || sortBy === 'order') return copy;

    copy.sort((a, b) => {
      const getVal = (v) => {
        if (v.status !== 'ready') return null;
        if (sortBy === 'views' || sortBy === 'subs' || sortBy === 'likes') {
          return Number.isFinite(v[sortBy]) ? v[sortBy] : null;
        }
        return computeMetrics(v)[sortBy];
      };

      const av = getVal(a);
      const bv = getVal(b);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av - bv) * dir;
    });

    return copy;
  }

  function csvCell(val) {
    const str = String(val ?? '');
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function buildCsv(videos) {
    const header = [
      'Video ID',
      'Title',
      'Channel',
      'URL',
      'Subscribers',
      'Views',
      'Likes',
      'Sub-to-Views (%)',
      'Sub-to-Likes (%)',
      'Likes-to-Views (%)'
    ];

    const rows = [header.map(csvCell).join(',')];
    for (const v of videos) {
      const m = computeMetrics(v);
      rows.push([
        v.id,
        v.title || '',
        v.channel || '',
        v.url || `https://www.youtube.com/watch?v=${v.id}`,
        Number.isFinite(v.subs) ? v.subs : '',
        Number.isFinite(v.views) ? v.views : '',
        Number.isFinite(v.likes) ? v.likes : '',
        Number.isFinite(m.subToViews) ? (m.subToViews * 100).toFixed(2) : '',
        Number.isFinite(m.subToLikes) ? (m.subToLikes * 100).toFixed(3) : '',
        Number.isFinite(m.likesToViews) ? (m.likesToViews * 100).toFixed(3) : ''
      ].map(csvCell).join(','));
    }

    return rows.join('\n');
  }

  root.YTCompareCore = {
    DEFAULT_PREFS,
    escapeHtml,
    sanitizeHttpUrl,
    extractVideoId,
    extractMultipleVideoIds,
    parseHumanCount,
    extractJsonObject,
    parseWatchPageHtml,
    computeMetrics,
    formatCompact,
    formatExact,
    formatPercent,
    formatMetric,
    getMetricTooltip,
    computeSummary,
    sortVideos,
    buildCsv
  };
})(globalThis);
