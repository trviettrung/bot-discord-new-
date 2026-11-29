/**
 * services/webServer.js
 * Chỉ expose /api/stats cho web dashboard bên ngoài gọi vào
 * Không serve static — static do project noitu-web đảm nhiệm
 */

const express    = require('express');
const { getStats } = require('./stats');

let _client = null;

function startWebServer(client) {
    _client = client;

    const app  = express();
    const PORT = process.env.WEB_PORT || process.env.SERVER_PORT || process.env.PORT || 3000;

    // CORS — cho phép web project khác domain gọi vào
    app.use((_req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET');
        next();
    });

    // API stats
    app.get('/api/stats', (_req, res) => {
        try {
            res.json({ ok: true, data: getStats(_client) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Health check
    app.get('/health', (_req, res) => {
        res.json({ ok: true, uptime: process.uptime() });
    });

    app.listen(PORT, () => {
        console.log(`🌐 Bot API server đang chạy tại port ${PORT} (endpoint: /api/stats)`);
    });
}

module.exports = { startWebServer };
