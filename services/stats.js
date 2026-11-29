/**
 * services/stats.js
 * Thu thập và cung cấp các chỉ số hoạt động của bot
 */

const startTime = Date.now();

const counters = {
    commandsHandled: 0,
    messagesReceived: 0,
    gamesStarted: 0,
    wordsPlayed: 0
};

function increment(key) {
    if (key in counters) counters[key]++;
}

function getUptimeMs() {
    return Date.now() - startTime;
}

function formatUptime(ms) {
    const totalSec = Math.floor(ms / 1000);
    const days    = Math.floor(totalSec / 86400);
    const hours   = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;

    const parts = [];
    if (days)    parts.push(`${days}d`);
    if (hours)   parts.push(`${hours}h`);
    if (minutes) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);
    return parts.join(' ');
}

function getStats(client) {
    const mem = process.memoryUsage();
    const uptimeMs = getUptimeMs();

    // Tổng số thành viên (không trùng)
    let totalUsers = 0;
    if (client) {
        client.guilds.cache.forEach(g => { totalUsers += g.memberCount; });
    }

    // Active wordconnect sessions (nếu có export)
    let activeSessions = 0;
    try {
        const { getActiveSessions } = require('../games/wordconnect/wordManager');
        activeSessions = typeof getActiveSessions === 'function' ? getActiveSessions() : 0;
    } catch { /* module chưa export hàm này, bỏ qua */ }

    return {
        uptime: {
            ms: uptimeMs,
            formatted: formatUptime(uptimeMs),
            startedAt: new Date(startTime).toISOString()
        },
        ping: client ? client.ws.ping : -1,
        guilds: client ? client.guilds.cache.size : 0,
        users: totalUsers,
        activeSessions,
        commands: counters.commandsHandled,
        messagesReceived: counters.messagesReceived,
        gamesStarted: counters.gamesStarted,
        wordsPlayed: counters.wordsPlayed,
        memory: {
            heapUsedMB: (mem.heapUsed / 1024 / 1024).toFixed(1),
            heapTotalMB: (mem.heapTotal / 1024 / 1024).toFixed(1),
            rssMB: (mem.rss / 1024 / 1024).toFixed(1)
        },
        nodeVersion: process.version
    };
}

module.exports = { getStats, increment, getUptimeMs };
