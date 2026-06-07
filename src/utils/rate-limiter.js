/**
 * Rate Limiter — Sliding Window Counter per IP
 * Configurabile per endpoint, con supporto header X-RateLimit-*
 */

class RateLimiter {
  /**
   * @param {Object} options
   * @param {number} options.maxPerMinute - Richieste max per minuto (default 60)
   * @param {number} options.maxPerHour - Richieste max per ora (default 1000)
   * @param {number} options.windowMs - Finestra temporale in ms (default 60000)
   */
  constructor(options = {}) {
    this.maxPerMinute = options.maxPerMinute || 60;
    this.maxPerHour = options.maxPerHour || 1000;
    this.windowMs = options.windowMs || 60000;
    this.requests = new Map(); // ip → { timestamps: [] }
    this.cleanupInterval = null;
  }

  /**
   * Avvia il cleanup periodico (ogni 5 min)
   */
  start() {
    this.cleanupInterval = setInterval(() => this._cleanup(), 5 * 60 * 1000);
  }

  /**
   * Ferma il cleanup
   */
  stop() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  /**
   * Rimuove entry scadute (> 1 ora)
   */
  _cleanup() {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    for (const [ip, data] of this.requests.entries()) {
      data.timestamps = data.timestamps.filter(t => t > oneHourAgo);
      if (data.timestamps.length === 0) {
        this.requests.delete(ip);
      }
    }
  }

  /**
   * Controlla se una richiesta è consentita per un IP
   * @param {string} ip - Indirizzo IP client
   * @returns {{ allowed: boolean, headers: Object }}
   */
  check(ip) {
    const now = Date.now();
    const oneMinuteAgo = now - this.windowMs;
    const oneHourAgo = now - 60 * 60 * 1000;

    if (!this.requests.has(ip)) {
      this.requests.set(ip, { timestamps: [] });
    }

    const data = this.requests.get(ip);

    // Pulisce i timestamp vecchi
    data.timestamps = data.timestamps.filter(t => t > oneHourAgo);

    // Conta richieste nell'ultimo minuto
    const recent = data.timestamps.filter(t => t > oneMinuteAgo);
    const total = data.timestamps.length;

    const allowed = recent.length < this.maxPerMinute && total < this.maxPerHour;

    const headers = {
      'X-RateLimit-Limit-Minute': this.maxPerMinute,
      'X-RateLimit-Limit-Hour': this.maxPerHour,
      'X-RateLimit-Remaining-Minute': Math.max(0, this.maxPerMinute - recent.length),
      'X-RateLimit-Remaining-Hour': Math.max(0, this.maxPerHour - total),
      'X-RateLimit-Reset': new Date(now + this.windowMs).toISOString()
    };

    return { allowed, headers };
  }

  /**
   * Registra una richiesta (chiamare solo se allowed === true)
   * @param {string} ip
   */
  record(ip) {
    if (!this.requests.has(ip)) {
      this.requests.set(ip, { timestamps: [] });
    }
    this.requests.get(ip).timestamps.push(Date.now());
  }

  /**
   * Reset manuale per un IP (utile per test)
   * @param {string} ip
   */
  reset(ip) {
    this.requests.delete(ip);
  }

  /**
   * Reset di tutti gli IP
   */
  resetAll() {
    this.requests.clear();
  }
}

module.exports = RateLimiter;
