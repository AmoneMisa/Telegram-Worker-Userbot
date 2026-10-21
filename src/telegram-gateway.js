import { Api } from 'telegram';
import bigInt from 'big-integer';
import { createSerialQueue } from './queue.js';

// Seconds Telegram asks us to wait, from either a FloodWaitError or its message
// ("A wait of N seconds is required" / "Please wait N seconds" / FLOOD_WAIT_N).
export function floodWaitSeconds(err) {
  const direct = Number(err?.seconds);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const text = `${err?.errorMessage || ''} ${err?.message || ''}`;
  const match = text.match(/FLOOD_WAIT_(\d+)|wait(?: of)? (\d+) seconds?/i);
  const value = match ? Number(match[1] || match[2]) : 0;
  return value > 0 ? value : 0;
}

export class FloodWaitActiveError extends Error {
  constructor(retryAfterSeconds) {
    super(`Telegram rate limit active, retry in ${retryAfterSeconds}s`);
    this.name = 'FloodWaitActiveError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const DEFAULT_RESOLVE_INTERVAL_MS = Math.max(0, Number(process.env.TG_RESOLVE_INTERVAL_MS ?? 2000));

export function createTelegramGateway({
  getClient,
  onError,
  peerCache = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  resolveIntervalMs = DEFAULT_RESOLVE_INTERVAL_MS,
}) {
  const entityCache = new Map();
  const enqueue = createSerialQueue();
  // contacts.ResolveUsername is rate-limited per account. While Telegram says
  // wait, do not ask again: repeating the call gains nothing and a crawl that
  // hammers it risks extending the ban.
  let resolveBlockedUntil = 0;
  let lastResolveAt = 0;

  function peerFromCache(channel) {
    const stored = peerCache?.get(channel);
    if (!stored) return null;
    try {
      return new Api.InputPeerChannel({
        channelId: bigInt(stored.id),
        accessHash: bigInt(stored.accessHash),
      });
    } catch {
      peerCache.delete(channel);
      return null;
    }
  }

  async function resolve(channel) {
    if (entityCache.has(channel)) return entityCache.get(channel);

    const stored = peerFromCache(channel);
    if (stored) {
      entityCache.set(channel, stored);
      return stored;
    }

    const blockedFor = Math.ceil((resolveBlockedUntil - now()) / 1000);
    if (blockedFor > 0) throw new FloodWaitActiveError(blockedFor);

    // Space out first-time lookups so a cold cache (new deploy, wiped state)
    // does not resolve every channel in one burst.
    const wait = lastResolveAt + resolveIntervalMs - now();
    if (wait > 0) await sleep(wait);
    lastResolveAt = now();

    let entity;
    try {
      entity = await getClient().getEntity(channel);
    } catch (err) {
      const seconds = floodWaitSeconds(err);
      if (seconds > 0) resolveBlockedUntil = now() + seconds * 1000;
      throw err;
    }

    entityCache.set(channel, entity);
    if (entity?.id != null && entity?.accessHash != null && entity.className === 'Channel') {
      peerCache?.set(channel, { id: entity.id.toString(), accessHash: entity.accessHash.toString() });
    }
    return entity;
  }

  async function getHistory(channel, { limit, beforeId }) {
    return enqueue(async () => {
      const entity = await resolve(channel);
      return getClient().getMessages(entity, { limit, offsetId: beforeId });
    }).catch((err) => {
      onError?.(err);
      throw err;
    });
  }

  async function getPhoto(channel, id) {
    return enqueue(async () => {
      const client = getClient();
      const entity = await resolve(channel);
      const [message] = await client.getMessages(entity, { ids: [id] });
      if (!message?.photo) return null;
      return client.downloadMedia(message, {});
    }).catch((err) => {
      onError?.(err);
      throw err;
    });
  }

  return {
    getHistory,
    getPhoto,
    resolveRetryAfterSeconds: () => Math.max(0, Math.ceil((resolveBlockedUntil - now()) / 1000)),
  };
}
