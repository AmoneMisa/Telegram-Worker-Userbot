import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createPeerCache } from '../src/peer-cache.js';
import { FloodWaitActiveError, createTelegramGateway, floodWaitSeconds } from '../src/telegram-gateway.js';
import { sendTelegramError } from '../src/routes.js';

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tg-peers-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function fakeClient({ entities = {}, floodFor = null } = {}) {
  const calls = { getEntity: [], getMessages: [] };
  return {
    calls,
    getEntity: async (channel) => {
      calls.getEntity.push(channel);
      if (floodFor) {
        const err = new Error(`A wait of ${floodFor} seconds is required (caused by contacts.ResolveUsername)`);
        err.seconds = floodFor;
        throw err;
      }
      const entity = entities[channel];
      if (!entity) throw new Error('Cannot find any entity corresponding to ' + channel);
      return entity;
    },
    getMessages: async (entity, options) => {
      calls.getMessages.push({ entity, options });
      return [];
    },
  };
}

const channelEntity = (id, hash) => ({ className: 'Channel', id: BigInt(id), accessHash: BigInt(hash) });

test('a resolved channel survives a restart without another ResolveUsername call', async () => {
  await withDir(async (dir) => {
    const first = await createPeerCache({ dir, debounceMs: 5 });
    const client1 = fakeClient({ entities: { arentash: channelEntity('1234567890', '987654321') } });
    const gateway1 = createTelegramGateway({ getClient: () => client1, peerCache: first, resolveIntervalMs: 0 });
    await gateway1.getHistory('arentash', { limit: 5, beforeId: 0 });
    assert.deepEqual(client1.calls.getEntity, ['arentash']);
    await first.flush();

    // "Restart": a new cache reads the file, a new gateway starts with empty memory.
    const second = await createPeerCache({ dir });
    assert.equal(second.size(), 1);
    const client2 = fakeClient();
    const gateway2 = createTelegramGateway({ getClient: () => client2, peerCache: second, resolveIntervalMs: 0 });
    await gateway2.getHistory('arentash', { limit: 5, beforeId: 0 });

    assert.deepEqual(client2.calls.getEntity, [], 'must not ask Telegram again');
    const peer = client2.calls.getMessages[0].entity;
    assert.equal(peer.className, 'InputPeerChannel');
    assert.equal(String(peer.channelId), '1234567890');
    assert.equal(String(peer.accessHash), '987654321');
  });
});

test('channel names are matched case-insensitively and without a leading @', async () => {
  await withDir(async (dir) => {
    const cache = await createPeerCache({ dir });
    cache.set('@ArendaTash', { id: '1', accessHash: '2' });
    assert.deepEqual(cache.get('arendatash'), { id: '1', accessHash: '2' });
    assert.deepEqual(cache.get('ARENDATASH'), { id: '1', accessHash: '2' });
  });
});

test('after a flood wait, unresolved channels fail fast and cached ones keep working', async () => {
  await withDir(async (dir) => {
    const cache = await createPeerCache({ dir });
    cache.set('known', { id: '10', accessHash: '20' });

    let time = 1_000_000;
    const client = fakeClient({ floodFor: 3600 });
    const gateway = createTelegramGateway({ getClient: () => client, peerCache: cache, now: () => time, resolveIntervalMs: 0 });

    await assert.rejects(() => gateway.getHistory('first', { limit: 1, beforeId: 0 }), /wait of 3600/);
    assert.deepEqual(client.calls.getEntity, ['first']);

    await assert.rejects(
      () => gateway.getHistory('second', { limit: 1, beforeId: 0 }),
      (err) => err instanceof FloodWaitActiveError && err.retryAfterSeconds === 3600,
    );
    assert.deepEqual(client.calls.getEntity, ['first'], 'no further call to Telegram while limited');

    await gateway.getHistory('known', { limit: 1, beforeId: 0 });
    assert.equal(client.calls.getMessages.length, 1);

    time += 3_601_000;
    assert.equal(gateway.resolveRetryAfterSeconds(), 0);
    await assert.rejects(() => gateway.getHistory('third', { limit: 1, beforeId: 0 }), /wait of 3600/);
    assert.deepEqual(client.calls.getEntity, ['first', 'third'], 'asks again once the wait is over');
  });
});

test('flood wait seconds are read from the error object or its message', () => {
  assert.equal(floodWaitSeconds({ seconds: 25463 }), 25463);
  assert.equal(floodWaitSeconds(new Error('Please wait 24960 seconds before repeating the action.')), 24960);
  assert.equal(floodWaitSeconds({ errorMessage: 'FLOOD_WAIT_300' }), 300);
  assert.equal(floodWaitSeconds(new Error('Cannot send requests while disconnected')), 0);
});

test('a Telegram rate limit becomes 429 with Retry-After, other failures stay 502', () => {
  function fakeRes() {
    const res = { headers: {}, statusCode: null, body: null };
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
  }

  const limited = fakeRes();
  sendTelegramError(limited, new FloodWaitActiveError(120), 'limited');
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['Retry-After'], '120');
  assert.equal(limited.body.retryAfter, 120);

  const broken = fakeRes();
  sendTelegramError(broken, new Error('boom'), 'boom');
  assert.equal(broken.statusCode, 502);
  assert.equal(broken.headers['Retry-After'], undefined);
});

test('first-time lookups are spaced out instead of bursting', async () => {
  await withDir(async (dir) => {
    const cache = await createPeerCache({ dir });
    let time = 5_000;
    const sleeps = [];
    const client = fakeClient({
      entities: { a: channelEntity('1', '1'), b: channelEntity('2', '2'), c: channelEntity('3', '3') },
    });
    const gateway = createTelegramGateway({
      getClient: () => client,
      peerCache: cache,
      now: () => time,
      sleep: async (ms) => { sleeps.push(ms); time += ms; },
      resolveIntervalMs: 2000,
    });

    for (const name of ['a', 'b', 'c']) await gateway.getHistory(name, { limit: 1, beforeId: 0 });
    assert.deepEqual(client.calls.getEntity, ['a', 'b', 'c']);
    assert.deepEqual(sleeps, [2000, 2000], 'every lookup after the first waits out the interval');

    // A repeat is served from memory: no lookup, no wait.
    await gateway.getHistory('a', { limit: 1, beforeId: 0 });
    assert.equal(client.calls.getEntity.length, 3);
    assert.equal(sleeps.length, 2);
  });
});
