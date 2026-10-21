// Persistent username -> channel peer map.
//
// Resolving a public @username costs a contacts.ResolveUsername call, and
// Telegram rate-limits that method hard (FLOOD_WAIT of many hours). Channel ids
// and access hashes do not change, so once a channel is resolved it can be
// rebuilt from disk after a restart without asking Telegram again. Without this
// every restart forgot all channels and the first crawl re-resolved ~140 of
// them at once, which is what triggered the ban on 2026-10-21.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const FILE_NAME = 'peers.json';

export async function createPeerCache({
  dir = process.env.TG_PHOTO_DIR || path.join(process.cwd(), 'photo-cache'),
  fileName = FILE_NAME,
  debounceMs = 2_000,
} = {}) {
  const file = path.join(dir, fileName);
  const peers = new Map();
  let saving = null;
  let dirty = false;
  let timer = null;

  await mkdir(dir, { recursive: true }).catch(() => {});
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    for (const [name, peer] of Object.entries(parsed?.peers || {})) {
      if (peer?.id && peer?.accessHash) peers.set(name, { id: String(peer.id), accessHash: String(peer.accessHash) });
    }
  } catch {
    // First start or an unreadable file: start empty, channels are resolved again.
  }

  const key = (channel) => String(channel || '').trim().replace(/^@/, '').toLowerCase();

  async function flush() {
    if (saving) return saving;
    dirty = false;
    const body = JSON.stringify({ peers: Object.fromEntries(peers) });
    const tmp = `${file}.tmp`;
    saving = writeFile(tmp, body)
      .then(() => rename(tmp, file))
      .catch((err) => console.warn('[tg-worker] could not save peer cache: ' + (err?.message ?? err)))
      .finally(() => {
        saving = null;
        if (dirty) schedule();
      });
    return saving;
  }

  function schedule() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
    if (timer.unref) timer.unref();
  }

  return {
    get: (channel) => peers.get(key(channel)),
    set(channel, peer) {
      const name = key(channel);
      if (!name || !peer?.id || !peer?.accessHash) return;
      const current = peers.get(name);
      if (current?.id === String(peer.id) && current?.accessHash === String(peer.accessHash)) return;
      peers.set(name, { id: String(peer.id), accessHash: String(peer.accessHash) });
      schedule();
    },
    delete(channel) {
      if (peers.delete(key(channel))) schedule();
    },
    size: () => peers.size,
    flush: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await flush();
    },
  };
}
