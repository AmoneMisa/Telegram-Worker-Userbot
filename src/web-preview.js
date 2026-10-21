// Emergency read path through Telegram's public web preview (t.me/s/<channel>).
//
// The MTProto account is the primary transport. When it is unavailable (a
// FLOOD_WAIT on contacts.ResolveUsername, a dropped connection) /history and
// /photo can still answer for channels that publish a web preview, so a Telegram
// rate limit degrades the feed instead of stopping it. The preview is public,
// needs no account, and is throttled by Telegram, so requests are spaced and
// pages are cached briefly.
//
// Transport only, like the rest of the worker: it returns raw messages in the
// /history shape and no domain interpretation.

import { createSerialQueue } from './queue.js';

const CHANNEL_RE = /^[A-Za-z0-9_]{3,64}$/;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

const ENTITIES = {
  '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&hellip;': '…',
};

function decodeEntities(value) {
  return String(value || '')
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos|hellip);/g, (m) => ENTITIES[m])
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

function htmlToText(fragment) {
  return decodeEntities(
    String(fragment || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textBlock(block) {
  const openTag = /<div class="tgme_widget_message_text[^"]*"[^>]*>/gi;
  let last = null;
  let match;
  while ((match = openTag.exec(block))) last = match;
  if (!last) return null;
  const start = last.index + last[0].length;
  const end = block.indexOf('</div>', start);
  return block.slice(start, end === -1 ? undefined : end);
}

function messageUrls(textHtml) {
  const urls = [];
  const re = /<a\b[^>]*\bhref="([^"]+)"/gi;
  let match;
  while ((match = re.exec(textHtml || ''))) {
    const href = decodeEntities(match[1]);
    if (/^https?:\/\//i.test(href)) urls.push(href);
  }
  return [...new Set(urls)];
}

// Parses one t.me/s/<channel> page into the same shape /history returns.
export function parsePreviewPage(html) {
  const blocks = String(html || '').split('tgme_widget_message_wrap').slice(1);
  const parsed = [];

  for (const block of blocks) {
    const post = block.match(/data-post="[^"/]+\/(\d+)"/);
    if (!post) continue;
    const id = Number(post[1]);

    const photoIds = [...new Set(
      [...block.matchAll(/href="https?:\/\/t\.me\/[^"/]+\/(\d+)\?single"/g)].map((m) => Number(m[1])),
    )].sort((a, b) => a - b);
    const hasPhotoWrap = /tgme_widget_message_photo_wrap/.test(block);
    const ids = photoIds.length ? photoIds : hasPhotoWrap ? [id] : [];
    const cdn = photoUrlsById(block);

    const textHtml = textBlock(block);
    const date = block.match(/tgme_widget_message_date[\s\S]{0,300}?<time[^>]*datetime="([^"]+)"/);
    const time = date ? Date.parse(date[1]) : NaN;

    parsed.push({
      id,
      text: textHtml ? htmlToText(textHtml) : '',
      date: Number.isNaN(time) ? null : new Date(time).toISOString(),
      hasPhoto: ids.length > 0,
      photoIds: ids,
      // Direct Telegram CDN URLs in the order of photoIds (null when unknown), so
      // a caller can show the photos while /photo is unavailable.
      photoUrls: ids.map((photoId) => cdn.get(photoId) ?? null),
      photoFingerprints: [],
      preview: null,
      urls: textHtml ? messageUrls(textHtml) : [],
    });
  }

  const minId = parsed.length ? Math.min(...parsed.map((message) => message.id)) : null;
  const messages = parsed
    .filter((message) => message.text)
    .sort((a, b) => b.id - a.id);
  return { messages, minId };
}

// The photo's CDN URL inside a single-message embed page.
// Only Telegram's own CDN: the URL comes out of fetched HTML.
function trustedCdnUrl(raw) {
  const url = raw ? decodeEntities(raw) : null;
  if (!url) return null;
  try {
    const { protocol, hostname } = new URL(url);
    const trusted = /(?:^|\.)(?:telesco\.pe|telegram\.org|t\.me)$/i.test(hostname);
    return protocol === 'https:' && trusted ? url : null;
  } catch {
    return null;
  }
}

export function parseEmbedPhotoUrl(html) {
  const match = String(html || '').match(
    /tgme_widget_message_photo_wrap[^>]*background-image:url\(['"]?([^'")]+)['"]?\)/i,
  );
  return trustedCdnUrl(match?.[1]);
}

// Photo CDN URL per message id, read from the photo anchors of one message.
function photoUrlsById(block) {
  const urls = new Map();
  for (const tag of block.match(/<a\b[^>]*tgme_widget_message_photo_wrap[^>]*>/g) || []) {
    const id = tag.match(/href="https?:\/\/t\.me\/[^"/]+\/(\d+)(?:\?single)?"/);
    const image = tag.match(/background-image:url\(['"]?([^'")]+)['"]?\)/i);
    const url = trustedCdnUrl(image?.[1]);
    if (id && url) urls.set(Number(id[1]), url);
  }
  return urls;
}

export function createWebPreview({
  fetchImpl = fetch,
  intervalMs = Math.max(0, Number(process.env.TG_PREVIEW_INTERVAL_MS ?? 1000)),
  timeoutMs = 15_000,
  cacheMs = 60_000,
  photosPerMinute = Math.max(0, Number(process.env.TG_PREVIEW_PHOTOS_PER_MINUTE ?? 12)),
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const enqueue = createSerialQueue();
  const pages = new Map();
  const photoStamps = [];
  let lastRequestAt = 0;

  async function pace() {
    const wait = lastRequestAt + intervalMs - now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();
  }

  async function request(url, init = {}) {
    await pace();
    return fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; tg-worker preview)', accept: 'text/html,image/*' },
      ...init,
    });
  }

  // Resolves to { messages, minId }, or null when the channel has no public web
  // preview (t.me redirects those to the channel page) or the page is unusable.
  function getHistory(channel, { limit = 100, beforeId = 0 } = {}) {
    if (!CHANNEL_RE.test(String(channel))) return Promise.resolve(null);
    const before = Number(beforeId) > 0 ? `?before=${Math.trunc(Number(beforeId))}` : '';
    const url = `https://t.me/s/${channel}${before}`;

    return enqueue(async () => {
      const cached = pages.get(url);
      let page = cached && now() - cached.at < cacheMs ? cached.page : null;
      if (!page) {
        const res = await request(url);
        if (res.status !== 200) return null;
        page = parsePreviewPage(await res.text());
        if (page.minId === null) return null;
        pages.set(url, { at: now(), page });
        if (pages.size > 200) pages.delete(pages.keys().next().value);
      }
      return {
        messages: page.messages.slice(0, Math.min(Number(limit) || 100, 200)),
        minId: page.minId,
      };
    });
  }

  // The photo's bytes via the message embed, or null when it has none.
  function getPhoto(channel, id) {
    if (!CHANNEL_RE.test(String(channel)) || !Number.isInteger(Number(id)) || Number(id) <= 0) {
      return Promise.resolve(null);
    }

    // A crawl hashes and classifies every photo of every listing it saves, which
    // is hundreds of photo requests per channel and two t.me requests each. That
    // starves the history pages that carry the actual listings and hammers a
    // throttled endpoint. Past the budget a photo simply answers "unavailable".
    const cutoff = now() - 60_000;
    while (photoStamps.length && photoStamps[0] < cutoff) photoStamps.shift();
    if (photoStamps.length >= photosPerMinute) return Promise.resolve(null);
    photoStamps.push(now());

    return enqueue(async () => {
      const embed = await request(`https://t.me/${channel}/${Number(id)}?embed=1&mode=tme`);
      if (embed.status !== 200) return null;
      const photoUrl = parseEmbedPhotoUrl(await embed.text());
      if (!photoUrl) return null;

      const image = await request(photoUrl, { headers: { accept: 'image/*' } });
      if (image.status !== 200) return null;
      const bytes = Buffer.from(await image.arrayBuffer());
      return bytes.length && bytes.length <= MAX_PHOTO_BYTES ? bytes : null;
    });
  }

  return { getHistory, getPhoto };
}
