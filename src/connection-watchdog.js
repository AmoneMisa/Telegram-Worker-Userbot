// Keeps the worker from sitting half-dead after Telegram drops the connection.
//
// gramjs gives up after `connectionRetries` attempts and leaves the client
// disconnected: every request then fails with "Cannot send requests while
// disconnected", /health reports ok:false, yet the Node process stays up, so
// Docker's `restart: unless-stopped` never fires. This happened on 2026-10-05
// and went unnoticed for two weeks.
//
// The watchdog first tries to reconnect in place. If the client is still down
// after the grace period it exits non-zero so the supervisor starts a fresh
// process. An invalid session is not a connection problem and a restart cannot
// fix it, so that case is left alone.

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_GRACE_MS = 180_000;
const DEFAULT_RECONNECT_TIMEOUT_MS = 20_000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createConnectionWatchdog({
  getClient,
  isSessionDead = () => false,
  intervalMs = DEFAULT_INTERVAL_MS,
  graceMs = DEFAULT_GRACE_MS,
  reconnectTimeoutMs = DEFAULT_RECONNECT_TIMEOUT_MS,
  exit = (code) => process.exit(code),
  log = (message) => console.warn(message),
  now = () => Date.now(),
} = {}) {
  let downSince = null;
  let running = false;
  let timer = null;

  async function tick() {
    if (running) return;
    running = true;
    try {
      const client = getClient();
      if (!client || client.connected === true || isSessionDead()) {
        if (downSince !== null && client?.connected === true) {
          log('[tg-worker] Telegram connection is back');
        }
        downSince = null;
        return;
      }

      if (downSince === null) {
        downSince = now();
        log('[tg-worker] Telegram connection lost, trying to reconnect');
      }

      try {
        await withTimeout(client.connect(), reconnectTimeoutMs, 'reconnect');
      } catch (err) {
        log('[tg-worker] reconnect failed: ' + (err?.message ?? err));
      }

      if (getClient()?.connected === true) {
        log('[tg-worker] Telegram connection restored');
        downSince = null;
        return;
      }

      const downFor = now() - downSince;
      if (downFor >= graceMs) {
        log(
          `[tg-worker] still disconnected after ${Math.round(downFor / 1000)}s, ` +
            'exiting so the supervisor restarts the worker',
        );
        exit(1);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), intervalMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

// 0 disables the watchdog; anything else is seconds.
export function watchdogOptionsFromEnv(env = process.env) {
  const seconds = (name, fallbackMs) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallbackMs;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value * 1000 : fallbackMs;
  };
  const intervalMs = seconds('TG_WATCHDOG_INTERVAL_SECONDS', DEFAULT_INTERVAL_MS);
  const graceMs = seconds('TG_WATCHDOG_GRACE_SECONDS', DEFAULT_GRACE_MS);
  return {
    enabled: intervalMs > 0 && graceMs > 0,
    intervalMs: Math.max(1_000, intervalMs),
    graceMs,
  };
}
