"use strict";

/**
 * Khóa bất đồng bộ theo kênh (FIFO async mutex) để chống race condition
 * khi nhiều người chơi gửi tin nhắn gần như cùng mili-giây.
 */
class ChannelLock {
    constructor() {
        this._queues = new Map();
    }

    run(channelId, task) {
        const key = String(channelId || "global");
        const previous = this._queues.get(key) || Promise.resolve();

        let release;
        const current = new Promise(resolve => {
            release = resolve;
        });

        const tail = previous.then(() => current);
        this._queues.set(key, tail);

        return previous.then(async () => {
            try {
                return await task();
            } finally {
                release();
                if (this._queues.get(key) === tail) {
                    this._queues.delete(key);
                }
            }
        });
    }
}

/**
 * Giới hạn tốc độ ngắn theo kênh + người chơi để tránh spam API từ điển / AI.
 */
class CooldownTracker {
    constructor(cooldownMs = 500) {
        this.cooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : 500;
        this._lastAt = new Map();
    }

    checkAndMark(scopeKey, now = Date.now()) {
        if (this.cooldownMs <= 0) return { allowed: true, retryAfterMs: 0 };

        const last = this._lastAt.get(scopeKey) || 0;
        const elapsed = now - last;

        if (elapsed < this.cooldownMs) {
            return {
                allowed: false,
                retryAfterMs: this.cooldownMs - elapsed
            };
        }

        this._lastAt.set(scopeKey, now);

        // Dọn dẹp nhẹ nếu map phình to
        if (this._lastAt.size > 5000) {
            const cutoff = now - this.cooldownMs * 2;
            for (const [key, ts] of this._lastAt) {
                if (ts < cutoff) this._lastAt.delete(key);
            }
        }

        return { allowed: true, retryAfterMs: 0 };
    }
}

module.exports = {
    ChannelLock,
    CooldownTracker
};
