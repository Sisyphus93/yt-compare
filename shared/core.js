(function (root) {
  'use strict';

  const LOW_SAMPLE_VIEWS = 200;
  const VELOCITY_DAMP_DAYS = 7;
  const VELOCITY_REF_DAYS = 365;
  const VELOCITY_REF_FACTOR = Math.sqrt(VELOCITY_REF_DAYS + VELOCITY_DAMP_DAYS);
  const COMMENT_LOG_SCALE = 1000;
  const MS_PER_DAY = 864e5;

  const METRIC_KEYS = ['likeRate', 'viewsPerSub', 'velocity', 'commentRate'];

  const INDEX_WEIGHTS = {
    likeRate: 0.30,
    viewsPerSub: 0.25,
    velocity: 0.25,
    commentRate: 0.20
  };

  const METRIC_LABELS = {
    likeRate: 'Likes / Views',
    viewsPerSub: 'Views / Subs',
    velocity: 'Velocity',
    commentRate: 'Comments / Views'
  };

  const VALID_SORT_KEYS = new Set([
    'index',
    'likeRate',
    'viewsPerSub',
    'velocity',
    'commentRate',
    'views',
    'subs',
    'likes',
    'comments',
    'age',
    'order'
  ]);

  const LEGACY_SORT_MAP = {
    subToViews: 'viewsPerSub',
    likesToViews: 'likeRate',
    subToLikes: 'index'
  };

  const DEFAULT_PREFS = {
    displayMode: 'percent', // 'percent' | 'ratio'
    sortBy: 'index',        // 'index' | 'likeRate' | 'viewsPerSub' | 'velocity' | 'commentRate' | 'views' | 'subs' | 'likes' | 'comments' | 'age' | 'order'
    sortDir: 'desc'         // 'desc' | 'asc'
  };

  function normalizeSortBy(sortBy) {
    if (typeof sortBy !== 'string') return 'index';
    if (Object.prototype.hasOwnProperty.call(LEGACY_SORT_MAP, sortBy)) {
      return LEGACY_SORT_MAP[sortBy];
    }
    return VALID_SORT_KEYS.has(sortBy) ? sortBy : 'index';
  }

  function normalizePrefs(prefs) {
    const src = prefs && typeof prefs === 'object' ? prefs : {};
    return {
      displayMode: src.displayMode === 'ratio' ? 'ratio' : 'percent',
      sortBy: normalizeSortBy(src.sortBy),
      sortDir: src.sortDir === 'asc' ? 'asc' : 'desc'
    };
  }

  function clamp(min, max, val) {
    if (!Number.isFinite(val)) return min;
    return Math.min(max, Math.max(min, val));
  }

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
    if (/\b(no views?|no likes?|no subscribers?|no comments?|görüntüleme yok|beğeni yok|abone yok|yorum yok)\b/.test(lower)) {
      return { value: 0, approx: false };
    }

    const isTurkish = lang.startsWith('tr') || /\b(abone|görüntüleme|beğen|yorum)/.test(lower);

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

  function isCommentsPanel(panel) {
    if (!panel || typeof panel !== 'object') return false;
    const panelId = panel.panelIdentifier;
    const targetId = panel.targetId;
    return (
      panelId === 'engagement-panel-comments-section' ||
      panelId === 'comment-item-section' ||
      targetId === 'engagement-panel-comments-section'
    );
  }

  function isCommentsItemSection(section) {
    if (!section || typeof section !== 'object') return false;
    return (
      section.sectionIdentifier === 'comments-entry-point' ||
      section.targetId === 'comments-entry-point'
    );
  }

  function isDisabledCommentsText(text) {
    if (!text || typeof text !== 'string') return false;
    return /comments?\s+(are\s+)?turned\s+off|yorumlar\s+kapal/i.test(text);
  }

  function extractComments(initialData, lang = 'en') {
    if (!initialData || typeof initialData !== 'object') {
      return { value: null, approx: false, disabled: false };
    }

    // Collect engagementPanelSectionListRenderer nodes without duplicates
    const seenPanels = new Set();
    const commentPanels = [];

    const addPanel = (panel) => {
      if (!panel || typeof panel !== 'object' || seenPanels.has(panel)) return;
      seenPanels.add(panel);
      if (isCommentsPanel(panel)) {
        commentPanels.push(panel);
      }
    };

    if (Array.isArray(initialData.engagementPanels)) {
      for (const entry of initialData.engagementPanels) {
        if (entry?.engagementPanelSectionListRenderer) {
          addPanel(entry.engagementPanelSectionListRenderer);
        }
      }
    }

    for (const panel of findNodes(initialData, 'engagementPanelSectionListRenderer', 25)) {
      addPanel(panel);
    }

    // 1) Engagement panel header contextualInfo
    for (const panel of commentPanels) {
      const ctxInfo = panel?.header?.engagementPanelTitleHeaderRenderer?.contextualInfo;
      const text = getText(ctxInfo);
      if (text) {
        const parsed = parseHumanCount(text, lang);
        if (parsed.value !== null) {
          return { value: parsed.value, approx: parsed.approx, disabled: false };
        }
      }
    }

    // 2) commentsEntryPointHeaderRenderer.commentCount
    for (const entryHeader of findNodes(initialData, 'commentsEntryPointHeaderRenderer', 5)) {
      const text = getText(entryHeader?.commentCount);
      if (text) {
        const parsed = parseHumanCount(text, lang);
        if (parsed.value !== null) {
          return { value: parsed.value, approx: parsed.approx, disabled: false };
        }
      }
    }

    // 3) commentsHeaderRenderer.countText
    for (const header of findNodes(initialData, 'commentsHeaderRenderer', 5)) {
      const text = getText(header?.countText);
      if (text) {
        const parsed = parseHumanCount(text, lang);
        if (parsed.value !== null) {
          return { value: parsed.value, approx: parsed.approx, disabled: false };
        }
      }
    }

    // 4) Disabled-comments message strictly inside comments panel or comments-entry-point section
    const messageScopes = commentPanels.slice();
    for (const section of findNodes(initialData, 'itemSectionRenderer', 40)) {
      if (isCommentsItemSection(section)) {
        messageScopes.push(section);
      }
    }

    for (const scope of messageScopes) {
      const messages = findNodes(scope, 'messageRenderer', 10);
      for (const msg of messages) {
        const combined = [getText(msg), getText(msg?.text), getText(msg?.subtext)]
          .filter(Boolean)
          .join(' ');
        if (isDisabledCommentsText(combined)) {
          return { value: null, approx: false, disabled: true };
        }
      }
    }

    // 5) Unavailable (never invent 0)
    return { value: null, approx: false, disabled: false };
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

  function scoreWatchDataCompleteness(data) {
    if (!data || typeof data !== 'object') return 0;
    let score = 0;
    if (Number.isFinite(data.subs)) score += 4;
    if (Number.isFinite(data.likes)) score += 2;
    if (Number.isFinite(data.comments) || data.commentsDisabled === true) score += 1;
    if (data.publishedAt || data.publishDate) score += 1;
    return score;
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
    const commentsInfo = extractComments(initialData, lang);

    const publishedAt =
      typeof micro.publishDate === 'string' && micro.publishDate
        ? micro.publishDate
        : (typeof micro.uploadDate === 'string' && micro.uploadDate ? micro.uploadDate : '');

    const id = details.videoId || videoId;
    const channelUrl = sanitizeHttpUrl(
      micro.ownerProfileUrl || (details.channelId ? `https://www.youtube.com/channel/${details.channelId}` : '')
    );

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
        publishedAt,
        publishDate: publishedAt ? publishedAt.slice(0, 10) : '',
        views: Number.isFinite(views) ? views : null,
        likes: likesInfo.value,
        likesApprox: likesInfo.approx,
        subs: subsInfo.value,
        subsApprox: subsInfo.approx,
        comments: commentsInfo.value,
        commentsApprox: commentsInfo.approx,
        commentsDisabled: commentsInfo.disabled,
        fetchedAt: Date.now()
      }
    };
  }

  function getAgeDays(video, now = Date.now()) {
    const raw = (
      (typeof video?.publishedAt === 'string' && video.publishedAt.trim()) ||
      (typeof video?.publishDate === 'string' && video.publishDate.trim()) ||
      ''
    );
    if (!raw) return null;

    const ms = /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? Date.parse(`${raw}T00:00:00Z`)
      : Date.parse(raw);

    if (!Number.isFinite(ms)) return null;
    return Math.max(0, (now - ms) / MS_PER_DAY);
  }

  function formatAge(ageDays) {
    if (!Number.isFinite(ageDays)) return '—';
    if (ageDays < 1) return '<1d';
    if (ageDays < 45) return `${Math.round(ageDays)}d`;
    if (ageDays < 365) return `${Math.max(1, Math.round(ageDays / 30.4375))}mo`;
    const years = ageDays / 365.25;
    if (years < 4) return `${years.toFixed(1).replace(/\.0$/, '')}y`;
    return `${Math.round(years)}y`;
  }

  function computeRawMetrics(video, now = Date.now()) {
    const views = Number.isFinite(video?.views) ? video.views : null;
    const likes = Number.isFinite(video?.likes) ? video.likes : null;
    const subs = Number.isFinite(video?.subs) ? video.subs : null;
    const comments = Number.isFinite(video?.comments) ? video.comments : null;
    const ageDays = getAgeDays(video, now);

    const likeRate = likes !== null && views !== null && views > 0 ? likes / views : null;
    const viewsPerSub = views !== null && subs !== null && subs > 0 ? views / subs : null;
    const velocity = views !== null && ageDays !== null ? views / Math.sqrt(ageDays + VELOCITY_DAMP_DAYS) : null;
    const velocity1yEq = velocity !== null ? velocity * VELOCITY_REF_FACTOR : null;
    const viewsPerDay = views !== null && ageDays !== null ? views / Math.max(ageDays, 1) : null;
    const commentRate = comments !== null && views !== null && views > 0 ? comments / views : null;

    return {
      likeRate,
      viewsPerSub,
      velocity,
      velocity1yEq,
      viewsPerDay,
      commentRate,
      ageDays
    };
  }

  function transformMetric(key, raw) {
    if (!Number.isFinite(raw)) return null;
    switch (key) {
      case 'likeRate':
        return raw;
      case 'viewsPerSub':
        return Math.log1p(Math.max(0, raw));
      case 'velocity':
        return Math.log1p(Math.max(0, raw));
      case 'commentRate':
        return Math.log1p(Math.max(0, raw * COMMENT_LOG_SCALE));
      default:
        return null;
    }
  }

  function isLegacyMissing(video) {
    if (!video || video.status !== 'ready') return false;
    const legacyDate = !('publishedAt' in video) && !(typeof video.publishDate === 'string' && video.publishDate.trim());
    const legacyComments = !('comments' in video) || typeof video.commentsDisabled !== 'boolean';
    return legacyDate || legacyComments;
  }

  function computeIndexResults(videos, now = Date.now()) {
    const list = Array.isArray(videos) ? videos : [];
    const prepared = list.map((video) => {
      const ready = video && video.status === 'ready';
      const views = Number.isFinite(video?.views) ? video.views : null;
      const lowSample = ready && (views === null || views < LOW_SAMPLE_VIEWS);
      const raw = ready
        ? computeRawMetrics(video, now)
        : {
            likeRate: null,
            viewsPerSub: null,
            velocity: null,
            velocity1yEq: null,
            viewsPerDay: null,
            commentRate: null,
            ageDays: null
          };
      const transformed = {
        likeRate: ready ? transformMetric('likeRate', raw.likeRate) : null,
        viewsPerSub: ready ? transformMetric('viewsPerSub', raw.viewsPerSub) : null,
        velocity: ready ? transformMetric('velocity', raw.velocity) : null,
        commentRate: ready ? transformMetric('commentRate', raw.commentRate) : null
      };
      return {
        video,
        ready,
        lowSample,
        raw,
        transformed
      };
    });

    const readyEntries = prepared.filter((p) => p.ready);
    const regularPool = readyEntries.filter((p) => !p.lowSample);
    const lowSampleFallback = regularPool.length === 0 && readyEntries.length > 0;
    const boundsPool = regularPool.length > 0 ? regularPool : readyEntries;

    const bounds = {};
    for (const key of METRIC_KEYS) {
      let min = Infinity;
      let max = -Infinity;
      let count = 0;
      for (const entry of boundsPool) {
        const val = entry.transformed[key];
        if (!Number.isFinite(val)) continue;
        if (val < min) min = val;
        if (val > max) max = val;
        count++;
      }
      bounds[key] = count > 0 ? { min, max, count } : null;
    }

    const byId = Object.create(null);
    const results = [];
    let hasLegacyMissingData = false;

    for (const entry of prepared) {
      const { video, ready, lowSample, raw, transformed } = entry;
      const scores = {
        likeRate: null,
        viewsPerSub: null,
        velocity: null,
        commentRate: null
      };
      const missingKeys = [];
      let weightedSum = 0;
      let activeWeight = 0;

      if (ready) {
        for (const key of METRIC_KEYS) {
          const tVal = transformed[key];
          const b = bounds[key];
          if (!Number.isFinite(tVal)) {
            missingKeys.push(key);
            continue;
          }
          if (!b) {
            missingKeys.push(key);
            continue;
          }
          const score = b.max === b.min
            ? 50
            : clamp(0, 100, ((tVal - b.min) / (b.max - b.min)) * 100);
          scores[key] = score;
          weightedSum += score * INDEX_WEIGHTS[key];
          activeWeight += INDEX_WEIGHTS[key];
        }
      }

      const index = ready && activeWeight > 0 ? weightedSum / activeWeight : null;
      const legacyMissing = ready ? isLegacyMissing(video) : false;
      if (legacyMissing) hasLegacyMissingData = true;

      const rec = {
        id: video.id,
        rank: null,
        index,
        lowSample,
        reweighted: ready && missingKeys.length > 0,
        missingKeys,
        activeWeight,
        legacyMissing,
        ageDays: raw.ageDays,
        raw,
        transformed,
        scores
      };

      byId[video.id] = rec;
      results.push(rec);
    }

    // Assign stable 1-based rank strictly from Index order
    const rankable = results
      .filter((r) => Number.isFinite(r.index))
      .map((r) => ({
        rec: r,
        video: list.find((v) => v.id === r.id)
      }));

    rankable.sort((a, b) => {
      if (Math.abs(b.rec.index - a.rec.index) > 1e-12) {
        return b.rec.index - a.rec.index;
      }
      const av = Number.isFinite(a.video?.views) ? a.video.views : -1;
      const bv = Number.isFinite(b.video?.views) ? b.video.views : -1;
      if (bv !== av) return bv - av;

      const aa = Number.isFinite(a.video?.addedAt) ? a.video.addedAt : Infinity;
      const ba = Number.isFinite(b.video?.addedAt) ? b.video.addedAt : Infinity;
      if (aa !== ba) return aa - ba;

      return String(a.rec.id).localeCompare(String(b.rec.id));
    });

    rankable.forEach((item, idx) => {
      item.rec.rank = idx + 1;
    });

    return {
      byId,
      results,
      bounds,
      weights: INDEX_WEIGHTS,
      lowSampleFallback,
      hasLegacyMissingData
    };
  }

  function computeMedian(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function computeSummary(videos, indexDataOrNow) {
    const indexData =
      indexDataOrNow && typeof indexDataOrNow === 'object' && indexDataOrNow.byId
        ? indexDataOrNow
        : computeIndexResults(videos, typeof indexDataOrNow === 'number' ? indexDataOrNow : Date.now());

    const keys = ['index', 'likeRate', 'viewsPerSub', 'velocity1yEq', 'commentRate'];
    const buckets = {};
    const max = {};
    const avg = {};
    const median = {};
    const counts = {};

    for (const k of keys) {
      buckets[k] = [];
      max[k] = 0;
    }

    let readyCount = 0;
    for (const v of videos) {
      if (!v || v.status !== 'ready') continue;
      readyCount++;
      const res = indexData.byId[v.id];
      if (!res) continue;

      const vals = {
        index: res.index,
        likeRate: res.raw.likeRate,
        viewsPerSub: res.raw.viewsPerSub,
        velocity1yEq: res.raw.velocity1yEq,
        commentRate: res.raw.commentRate
      };

      for (const k of keys) {
        if (Number.isFinite(vals[k])) {
          buckets[k].push(vals[k]);
          if (vals[k] > max[k]) max[k] = vals[k];
        }
      }
    }

    for (const k of keys) {
      const arr = buckets[k];
      counts[k] = arr.length;
      avg[k] = arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
      median[k] = computeMedian(arr);
    }

    return {
      max,
      avg,
      median,
      counts,
      readyCount,
      hasLegacyMissingData: indexData.hasLegacyMissingData
    };
  }

  function sortVideos(videos, sortBy, sortDir, indexDataOrNow) {
    const key = normalizeSortBy(sortBy);
    const copy = videos.slice();
    if (key === 'order') return copy;

    const dir = sortDir === 'asc' ? 1 : -1;
    const indexData =
      indexDataOrNow && typeof indexDataOrNow === 'object' && indexDataOrNow.byId
        ? indexDataOrNow
        : computeIndexResults(videos, typeof indexDataOrNow === 'number' ? indexDataOrNow : Date.now());

    const getVal = (v) => {
      if (!v || v.status !== 'ready') return null;
      const res = indexData.byId[v.id];
      switch (key) {
        case 'index':
          return res && Number.isFinite(res.index) ? res.index : null;
        case 'likeRate':
          return res && Number.isFinite(res.raw.likeRate) ? res.raw.likeRate : null;
        case 'viewsPerSub':
          return res && Number.isFinite(res.raw.viewsPerSub) ? res.raw.viewsPerSub : null;
        case 'velocity':
          return res && Number.isFinite(res.raw.velocity) ? res.raw.velocity : null;
        case 'commentRate':
          return res && Number.isFinite(res.raw.commentRate) ? res.raw.commentRate : null;
        case 'age':
          return res && Number.isFinite(res.raw.ageDays) ? res.raw.ageDays : null;
        case 'views':
        case 'subs':
        case 'likes':
        case 'comments':
          return Number.isFinite(v[key]) ? v[key] : null;
        default:
          return null;
      }
    };

    copy.sort((a, b) => {
      const aReady = a && a.status === 'ready';
      const bReady = b && b.status === 'ready';
      if (aReady !== bReady) return aReady ? -1 : 1;

      const av = getVal(a);
      const bv = getVal(b);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;

      if (Math.abs(av - bv) > 1e-12) {
        return (av - bv) * dir;
      }

      // Deterministic tie-breaker matching Index rank order
      if (key === 'index') {
        const aViews = Number.isFinite(a?.views) ? a.views : -1;
        const bViews = Number.isFinite(b?.views) ? b.views : -1;
        if (bViews !== aViews) return bViews - aViews;

        const aa = Number.isFinite(a?.addedAt) ? a.addedAt : Infinity;
        const ba = Number.isFinite(b?.addedAt) ? b.addedAt : Infinity;
        if (aa !== ba) return aa - ba;

        return String(a?.id || '').localeCompare(String(b?.id || ''));
      }

      return 0;
    });

    return copy;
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

  function formatIndex(value) {
    if (!Number.isFinite(value)) return '—';
    return value.toFixed(1);
  }

  function formatVelocity(velocity1yEq) {
    if (!Number.isFinite(velocity1yEq)) return '—';
    return `${formatCompact(velocity1yEq)} eq`;
  }

  function formatMetric(key, value, mode = 'percent') {
    if (!Number.isFinite(value)) return '—';

    if (key === 'index') {
      return formatIndex(value);
    }

    if (key === 'velocity' || key === 'velocity1yEq') {
      return formatVelocity(value);
    }

    if (mode === 'ratio') {
      if (key === 'viewsPerSub') {
        return value >= 10 ? `${value.toFixed(1)}×` : `${value.toFixed(2)}×`;
      }
      if (value === 0) return '0';
      if (value < 0) return '—';
      const inv = 1 / value;
      if (inv >= 100) return `1 : ${Math.round(inv).toLocaleString('en-US')}`;
      if (inv >= 10) return `1 : ${inv.toFixed(1)}`;
      return `1 : ${inv.toFixed(2)}`;
    }

    return formatPercent(value);
  }

  function getMetricTooltip(key, video, res, mode = 'percent') {
    const raw = res?.raw || computeRawMetrics(video);
    const score = res?.scores?.[key];
    const scoreStr = Number.isFinite(score) ? ` · Score: ${score.toFixed(1)}/100` : '';
    const subLabel = video.subsApprox ? `~${formatCompact(video.subs)}` : formatExact(video.subs);
    const likeLabel = video.likesApprox ? `~${formatCompact(video.likes)}` : formatExact(video.likes);
    const commentLabel = video.commentsApprox ? `~${formatCompact(video.comments)}` : formatExact(video.comments);
    const viewLabel = formatExact(video.views);

    if (key === 'likeRate') {
      if (!Number.isFinite(raw.likeRate)) return 'Likes hidden or unavailable';
      const ratioPart = raw.likeRate > 0 ? `1 like per ${(1 / raw.likeRate).toFixed(1)} views` : '0 likes';
      return `Likes / Views = ${likeLabel} / ${viewLabel} (${formatPercent(raw.likeRate)} · ${ratioPart})${scoreStr}`;
    }

    if (key === 'viewsPerSub') {
      if (!Number.isFinite(raw.viewsPerSub)) return 'Subscribers unavailable';
      return `Views / Subs = ${viewLabel} / ${subLabel} (${formatPercent(raw.viewsPerSub)} · ${raw.viewsPerSub.toFixed(2)} views per subscriber)${scoreStr}`;
    }

    if (key === 'velocity') {
      if (!Number.isFinite(raw.velocity)) return res?.legacyMissing ? 'Publish date unavailable — refresh to fetch' : 'Publish date unavailable';
      const dateStr = video.publishDate || (video.publishedAt ? video.publishedAt.slice(0, 10) : 'unknown date');
      return `Velocity = ${formatCompact(raw.velocity1yEq)} 1y eq · damped ${raw.velocity.toFixed(1)} (views / √(age + 7)) · ${formatCompact(raw.viewsPerDay)} views/day · ${formatAge(raw.ageDays)} (${dateStr})${scoreStr}`;
    }

    if (key === 'commentRate') {
      if (video.commentsDisabled) return 'Comments are turned off on this video — weight re-distributed';
      if (!Number.isFinite(raw.commentRate)) return res?.legacyMissing ? 'Comment count unavailable — refresh to fetch' : 'Comment count unavailable';
      const ratioPart = raw.commentRate > 0 ? `1 comment per ${(1 / raw.commentRate).toFixed(1)} views` : '0 comments';
      return `Comments / Views = ${commentLabel} / ${viewLabel} (${formatPercent(raw.commentRate)} · ${ratioPart})${scoreStr} · Note: YouTube's count includes creator replies.`;
    }

    return '';
  }

  function getIndexTooltip(video, res, mode = 'percent') {
    if (!res || !Number.isFinite(res.index)) return 'Index unavailable';
    const lines = [
      `Index: ${res.index.toFixed(1)} / 100 (relative to current list)`,
      ...METRIC_KEYS.map((key) => {
        const w = Math.round(INDEX_WEIGHTS[key] * 100);
        const s = res.scores[key];
        const val = key === 'velocity' ? res.raw.velocity1yEq : res.raw[key];
        if (!Number.isFinite(s)) {
          const reason = key === 'commentRate' && video.commentsDisabled ? 'comments off' : 'unavailable';
          return `${METRIC_LABELS[key]} (${w}%): ${reason} — re-weighted`;
        }
        return `${METRIC_LABELS[key]} (${w}%): ${formatMetric(key, val, mode)} → ${s.toFixed(1)}`;
      })
    ];
    if (res.lowSample) {
      lines.push(`Low sample (<${LOW_SAMPLE_VIEWS} views) — excluded from min/max bounds.`);
    }
    if (res.reweighted) {
      lines.push('Weights normalized across available metrics.');
    }
    return lines.join('\n');
  }

  function csvCell(val) {
    const str = String(val ?? '');
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function buildCsv(videos, indexDataOrNow) {
    const list = Array.isArray(videos) ? videos : [];
    const indexData =
      indexDataOrNow && typeof indexDataOrNow === 'object' && indexDataOrNow.byId
        ? indexDataOrNow
        : computeIndexResults(list, typeof indexDataOrNow === 'number' ? indexDataOrNow : Date.now());

    const header = [
      'Rank',
      'Video ID',
      'Title',
      'Channel',
      'URL',
      'Publish Date',
      'Age (days)',
      'Subscribers',
      'Views',
      'Likes',
      'Comments',
      'Comments Disabled',
      'Views/Subs (%)',
      'Likes/Views (%)',
      'Comments/Views (%)',
      'Velocity (1y eq)',
      'Views/Day',
      'Like Score',
      'Reach Score',
      'Velocity Score',
      'Comment Score',
      'Low Sample',
      'Index (0-100)'
    ];

    const rows = [header.map(csvCell).join(',')];
    for (const v of list) {
      const res = indexData.byId[v.id];
      const raw = res?.raw || computeRawMetrics(v);
      const scores = res?.scores || {};
      const publishDate = v.publishDate || (typeof v.publishedAt === 'string' ? v.publishedAt.slice(0, 10) : '');

      rows.push([
        res && Number.isFinite(res.rank) ? res.rank : '',
        v.id,
        v.title || '',
        v.channel || '',
        v.url || `https://www.youtube.com/watch?v=${v.id}`,
        publishDate,
        Number.isFinite(raw.ageDays) ? raw.ageDays.toFixed(1) : '',
        Number.isFinite(v.subs) ? v.subs : '',
        Number.isFinite(v.views) ? v.views : '',
        Number.isFinite(v.likes) ? v.likes : '',
        Number.isFinite(v.comments) ? v.comments : '',
        v.commentsDisabled ? 'true' : 'false',
        Number.isFinite(raw.viewsPerSub) ? (raw.viewsPerSub * 100).toFixed(2) : '',
        Number.isFinite(raw.likeRate) ? (raw.likeRate * 100).toFixed(3) : '',
        Number.isFinite(raw.commentRate) ? (raw.commentRate * 100).toFixed(4) : '',
        Number.isFinite(raw.velocity1yEq) ? Math.round(raw.velocity1yEq) : '',
        Number.isFinite(raw.viewsPerDay) ? Math.round(raw.viewsPerDay) : '',
        Number.isFinite(scores.likeRate) ? scores.likeRate.toFixed(1) : '',
        Number.isFinite(scores.viewsPerSub) ? scores.viewsPerSub.toFixed(1) : '',
        Number.isFinite(scores.velocity) ? scores.velocity.toFixed(1) : '',
        Number.isFinite(scores.commentRate) ? scores.commentRate.toFixed(1) : '',
        res?.lowSample ? 'true' : 'false',
        res && Number.isFinite(res.index) ? res.index.toFixed(1) : ''
      ].map(csvCell).join(','));
    }

    return rows.join('\n');
  }

  root.YTCompareCore = {
    LOW_SAMPLE_VIEWS,
    VELOCITY_DAMP_DAYS,
    VELOCITY_REF_DAYS,
    VELOCITY_REF_FACTOR,
    COMMENT_LOG_SCALE,
    METRIC_KEYS,
    INDEX_WEIGHTS,
    METRIC_LABELS,
    DEFAULT_PREFS,
    normalizeSortBy,
    normalizePrefs,
    escapeHtml,
    sanitizeHttpUrl,
    extractVideoId,
    extractMultipleVideoIds,
    parseHumanCount,
    extractJsonObject,
    extractComments,
    scoreWatchDataCompleteness,
    parseWatchPageHtml,
    getAgeDays,
    formatAge,
    computeRawMetrics,
    transformMetric,
    isLegacyMissing,
    computeIndexResults,
    computeSummary,
    sortVideos,
    formatCompact,
    formatExact,
    formatPercent,
    formatIndex,
    formatVelocity,
    formatMetric,
    getMetricTooltip,
    getIndexTooltip,
    buildCsv
  };
})(globalThis);
