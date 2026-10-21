import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createWebPreview, parseEmbedPhotoUrl, parsePreviewPage } from '../src/web-preview.js';
import { FloodWaitActiveError } from '../src/telegram-gateway.js';
import { registerRoutes } from '../src/routes.js';

// Condensed from a real t.me/s page: an album whose bubble is keyed by its first
// photo, a text-only post, and a photo-only post without a caption.
const album = (post, photos, text, datetime) => `
<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="arenda_samarkand/${post}">
<div class="tgme_widget_message_grouped_wrap">${photos.map((id) =>
  `<a class="tgme_widget_message_photo_wrap grouped_media_wrap" style="background-image:url('https://cdn4.telesco.pe/file/${id}.jpg')" href="https://t.me/arenda_samarkand/${id}?single"></a>`).join('')}</div>
<div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div>
<div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/arenda_samarkand/${post}"><time datetime="${datetime}" class="time">06:28</time></a></div>
</div></div>`;

const PAGE = [
  '<a class="tme_messages_more" href="/s/arenda_samarkand?before=7137"></a>',
  album(7137, [7137, 7138, 7139], '<a href="?q=%23x">#Аренда</a>&nbsp;N°524<br/>Цена: 4&nbsp;800 000 сум<br/>Звоните&#33; <a href="https://t.me/zolotoykluch" target="_blank">https://t.me/zolotoykluch</a>', '2026-10-16T06:28:58+00:00'),
  `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="arenda_samarkand/7140"><div class="tgme_widget_message_text js-message_text" dir="auto">Только текст<br/>вторая строка</div><a class="tgme_widget_message_date" href="https://t.me/arenda_samarkand/7140"><time datetime="2026-10-17T10:00:00+00:00" class="time">10:00</time></a></div></div>`,
  `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="arenda_samarkand/7141"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/p.jpg')" href="https://t.me/arenda_samarkand/7141?single"></a><a class="tgme_widget_message_date" href="https://t.me/arenda_samarkand/7141"><time datetime="2026-10-17T11:00:00+00:00" class="time">11:00</time></a></div></div>`,
].join('');

test('a preview page is parsed into the /history shape, newest first', () => {
  const { messages, minId } = parsePreviewPage(PAGE);

  assert.equal(minId, 7137, 'minId counts photo-only posts too, like the MTProto path');
  assert.deepEqual(messages.map((m) => m.id), [7140, 7137], 'posts without text are not returned');

  const albumMessage = messages.find((m) => m.id === 7137);
  assert.equal(albumMessage.text, '#Аренда N°524\nЦена: 4 800 000 сум\nЗвоните! https://t.me/zolotoykluch');
  assert.equal(albumMessage.date, '2026-10-16T06:28:58.000Z');
  assert.equal(albumMessage.hasPhoto, true);
  assert.deepEqual(albumMessage.photoIds, [7137, 7138, 7139]);
  assert.deepEqual(albumMessage.photoUrls, [
    'https://cdn4.telesco.pe/file/7137.jpg',
    'https://cdn4.telesco.pe/file/7138.jpg',
    'https://cdn4.telesco.pe/file/7139.jpg',
  ]);
  assert.deepEqual(albumMessage.photoFingerprints, []);
  assert.deepEqual(albumMessage.urls, ['https://t.me/zolotoykluch']);

  const textOnly = messages.find((m) => m.id === 7140);
  assert.equal(textOnly.text, 'Только текст\nвторая строка');
  assert.equal(textOnly.hasPhoto, false);
  assert.deepEqual(textOnly.photoIds, []);
  assert.deepEqual(textOnly.photoUrls, []);
});

test('only Telegram CDN photo URLs are accepted from an embed page', () => {
  const wrap = (url) => `<a class="tgme_widget_message_photo_wrap" style="background-image:url('${url}')"></a>`;
  assert.equal(parseEmbedPhotoUrl(wrap('https://cdn4.telesco.pe/file/abc.jpg')), 'https://cdn4.telesco.pe/file/abc.jpg');
  assert.equal(parseEmbedPhotoUrl(wrap('https://evil.example/x.jpg')), null);
  assert.equal(parseEmbedPhotoUrl(wrap('http://cdn4.telesco.pe/file/abc.jpg')), null);
  assert.equal(parseEmbedPhotoUrl('<div>no photo</div>'), null);
});

function previewWith(responses) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const next = responses(String(url));
    return {
      status: next.status ?? 200,
      text: async () => next.body ?? '',
      arrayBuffer: async () => (next.bytes ?? new Uint8Array()).buffer,
    };
  };
  return { calls, preview: createWebPreview({ fetchImpl, intervalMs: 0 }) };
}

test('a channel without a web preview (redirect) is reported as unavailable', async () => {
  const { preview } = previewWith(() => ({ status: 302 }));
  assert.equal(await preview.getHistory('ArendaKyiva', { limit: 5, beforeId: 0 }), null);
});

test('history pages use ?before and are cached briefly', async () => {
  const { calls, preview } = previewWith(() => ({ body: PAGE }));
  const first = await preview.getHistory('arenda_samarkand', { limit: 1, beforeId: 7200 });
  assert.equal(calls[0], 'https://t.me/s/arenda_samarkand?before=7200');
  assert.deepEqual(first.messages.map((m) => m.id), [7140], 'limit trims to the newest message');
  assert.equal(first.minId, 7137);

  await preview.getHistory('arenda_samarkand', { limit: 5, beforeId: 7200 });
  assert.equal(calls.length, 1, 'the second identical request is served from the cache');
});

test('channel names that are not plain usernames are never fetched', async () => {
  const { calls, preview } = previewWith(() => ({ body: PAGE }));
  assert.equal(await preview.getHistory('../etc/passwd', {}), null);
  assert.equal(await preview.getPhoto('a b', 5), null);
  assert.equal(calls.length, 0);
});

async function serve({ gatewayError, webPreview }) {
  const gateway = {
    getHistory: async () => { throw gatewayError; },
    getPhoto: async () => { throw gatewayError; },
  };
  const photoCache = { get: async () => null, set: async () => {}, cleanup() {} };
  const app = express();
  registerRoutes(app, { gateway, photoCache, health: () => ({ ok: true }), webPreview });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('while rate limited /history answers from the web preview and says so', async () => {
  const { preview } = previewWith(() => ({ body: PAGE }));
  const { base, close } = await serve({ gatewayError: new FloodWaitActiveError(600), webPreview: preview });
  try {
    const res = await fetch(`${base}/history?channel=arenda_samarkand&limit=10`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.degraded, true);
    assert.equal(body.source, 'web-preview');
    assert.deepEqual(body.messages.map((m) => m.id), [7140, 7137]);
  } finally {
    close();
  }
});

test('without a preview the rate limit is still reported as 429 with Retry-After', async () => {
  const { preview } = previewWith(() => ({ status: 302 }));
  const { base, close } = await serve({ gatewayError: new FloodWaitActiveError(600), webPreview: preview });
  try {
    const res = await fetch(`${base}/history?channel=ArendaKyiva&limit=10`);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '600');
  } finally {
    close();
  }
});

test('an ordinary Telegram error is not masked by the preview', async () => {
  const { calls, preview } = previewWith(() => ({ body: PAGE }));
  const { base, close } = await serve({ gatewayError: new Error('CHANNEL_PRIVATE'), webPreview: preview });
  try {
    const res = await fetch(`${base}/history?channel=arenda_samarkand&limit=10`);
    assert.equal(res.status, 502);
    assert.equal(calls.length, 0);
  } finally {
    close();
  }
});

test('/photo falls back to the preview, /photo-fingerprint never does', async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const embed = `<a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/p.jpg')"></a>`;
  const { preview } = previewWith((url) => (url.includes('embed=1') ? { body: embed } : { bytes: jpeg }));
  const { base, close } = await serve({ gatewayError: new FloodWaitActiveError(600), webPreview: preview });
  try {
    const photo = await fetch(`${base}/photo?channel=arenda_samarkand&id=7141`);
    assert.equal(photo.status, 200);
    assert.deepEqual([...new Uint8Array(await photo.arrayBuffer())], [...jpeg]);

    const fingerprint = await fetch(`${base}/photo-fingerprint?channel=arenda_samarkand&id=7141`);
    assert.equal(fingerprint.status, 429);
  } finally {
    close();
  }
});

test('photo fallbacks are budgeted per minute so a crawl cannot starve history pages', async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const embed = `<a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/p.jpg')"></a>`;
  const calls = [];
  let time = 1_000_000;
  const preview = createWebPreview({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return {
        status: 200,
        text: async () => embed,
        arrayBuffer: async () => jpeg.buffer,
      };
    },
    intervalMs: 0,
    photosPerMinute: 2,
    now: () => time,
  });

  assert.ok(await preview.getPhoto('arenda_samarkand', 1));
  assert.ok(await preview.getPhoto('arenda_samarkand', 2));
  const before = calls.length;
  assert.equal(await preview.getPhoto('arenda_samarkand', 3), null, 'over budget: unavailable, no request made');
  assert.equal(calls.length, before);

  time += 61_000;
  assert.ok(await preview.getPhoto('arenda_samarkand', 3), 'the budget refills after a minute');
});
