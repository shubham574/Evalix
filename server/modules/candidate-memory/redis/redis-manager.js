const { createClient } = require('redis');
const env = require('../../../config/env');

/**
 * Redis connection manager for working memory.
 *
 * Redis is an accelerator, never a dependency: every operation goes through `run()`, which
 * returns `{ ok: false }` instead of throwing when Redis is disabled, not connected, slow or
 * erroring. Callers then fall back to MongoDB. In particular:
 *   - the offline queue is disabled, so commands fail fast while disconnected instead of
 *     piling up and replaying late;
 *   - each command is bounded by `commandTimeoutMs` (a slow Redis cannot slow a turn down);
 *   - reconnection is automatic with capped exponential backoff and jitter.
 */
const redactUrl = (url) => String(url || '').replace(/\/\/([^@/]*)@/, '//***@');

class RedisManager {
  constructor({
    url = env.REDIS_URL,
    enabled = env.REDIS_ENABLED,
    connectTimeoutMs = env.REDIS_CONNECT_TIMEOUT_MS,
    commandTimeoutMs = env.REDIS_COMMAND_TIMEOUT_MS,
    logger = console,
  } = {}) {
    this.url = url;
    this.enabled = Boolean(enabled && url);
    this.connectTimeoutMs = connectTimeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.logger = logger;
    this.client = null;
    this._connecting = null;
    this._lastErrorLogAt = 0;
    this.stats = { commands: 0, failures: 0, timeouts: 0, skippedNotReady: 0, reconnects: 0 };
  }

  _logError(message) {
    // Rate-limited: an outage must not flood the logs. Never logs credentials.
    const now = Date.now();
    if (now - this._lastErrorLogAt < 30000) return;
    this._lastErrorLogAt = now;
    this.logger.warn(`[redis] ${message} (url=${redactUrl(this.url)})`);
  }

  /** Connect once (idempotent). Resolves even on failure; status() tells the truth. */
  async connect() {
    if (!this.enabled) return false;
    if (this.client?.isReady) return true;
    if (this._connecting) return this._connecting;

    this.client = createClient({
      url: this.url,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: this.connectTimeoutMs,
        // Capped exponential backoff with jitter; never gives up while the process lives.
        reconnectStrategy: (retries) => Math.min(5000, 100 * 2 ** Math.min(retries, 6)) + Math.floor(Math.random() * 100),
      },
    });
    this.client.on('error', (err) => {
      this.stats.failures += 1;
      this._logError(`connection error: ${err.message}`);
    });
    this.client.on('reconnecting', () => {
      this.stats.reconnects += 1;
    });
    this.client.on('ready', () => this.logger.info?.(`[redis] ready (${redactUrl(this.url)})`));

    // With an infinite reconnect strategy, client.connect() only settles once Redis is reachable.
    // Never wait longer than the connect timeout: the client keeps retrying in the background
    // and run() starts using it as soon as it becomes ready.
    const attempt = this.client.connect().then(
      () => true,
      (err) => {
        this._logError(`initial connect failed: ${err.message}; working memory falls back to MongoDB`);
        return false;
      }
    );
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        this._logError('Redis not reachable within connect timeout; retrying in background, MongoDB fallback active');
        resolve(false);
      }, this.connectTimeoutMs + 250);
      if (typeof timer.unref === 'function') timer.unref();
    });
    this._connecting = Promise.race([attempt, timeout]).finally(() => {
      clearTimeout(timer);
      this._connecting = null;
    });
    return this._connecting;
  }

  isReady() {
    return Boolean(this.enabled && this.client?.isReady);
  }

  /**
   * Run `fn(client)` with a timeout. Never throws.
   * @template T
   * @param {(client: import('redis').RedisClientType) => Promise<T>} fn
   * @returns {Promise<{ ok: true, value: T } | { ok: false, reason: string }>}
   */
  async run(fn) {
    if (!this.enabled) return { ok: false, reason: 'DISABLED' };
    if (!this.isReady()) {
      this.stats.skippedNotReady += 1;
      if (!this._connecting && !this.client) void this.connect();
      return { ok: false, reason: 'NOT_READY' };
    }
    this.stats.commands += 1;
    let timer;
    try {
      const value = await Promise.race([
        fn(this.client),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('redis command timeout'), { code: 'REDIS_TIMEOUT' })), this.commandTimeoutMs);
        }),
      ]);
      return { ok: true, value };
    } catch (err) {
      if (err.code === 'REDIS_TIMEOUT') this.stats.timeouts += 1;
      else this.stats.failures += 1;
      this._logError(`command failed: ${err.message}`);
      return { ok: false, reason: err.code === 'REDIS_TIMEOUT' ? 'TIMEOUT' : 'ERROR' };
    } finally {
      clearTimeout(timer);
    }
  }

  async ping() {
    const res = await this.run((c) => c.ping());
    return res.ok && res.value === 'PONG';
  }

  status() {
    if (!this.enabled) return 'disabled';
    return this.isReady() ? 'ready' : 'unavailable';
  }

  /** Graceful shutdown: flush pending replies, then close. Bounded so shutdown never hangs. */
  async close(timeoutMs = 2000) {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      if (client.isReady) {
        await Promise.race([client.quit(), new Promise((r) => setTimeout(r, timeoutMs))]);
      }
    } catch {
      /* already closed */
    }
    try {
      // Also stops a client that is still in its reconnect loop (Redis unreachable).
      if (client.isOpen) client.destroy();
    } catch {
      /* ignore */
    }
  }
}

let defaultManager = null;
const getRedisManager = () => {
  if (!defaultManager) defaultManager = new RedisManager();
  return defaultManager;
};
/** Tests only: swap the process-wide manager. */
const setRedisManager = (manager) => {
  defaultManager = manager;
};

module.exports = { RedisManager, getRedisManager, setRedisManager, redactUrl };
