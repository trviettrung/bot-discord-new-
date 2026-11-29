/**
 * services/webServer.js
 * Express server nhúng trực tiếp trong bot:
 * - Serve trang web Dashboard tại trang chủ (/)
 * - Cung cấp API /api/stats và /health
 */

const express = require('express');
const path    = require('path');
const { getStats } = require('./stats');

let _client = null;

function startWebServer(client) {
    _client = client;

    const app  = express();
    const PORT = process.env.WEB_PORT || process.env.SERVER_PORT || process.env.PORT || 3000;

    // CORS cho phép gọi từ bên ngoài nếu cần (ví dụ web giới thiệu gọi ké API)
    app.use((_req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET');
        next();
    });

    // Phục vụ file tĩnh từ thư mục public/
    app.use(express.static(path.join(__dirname, '..', 'public')));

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

    // Fallback mọi route còn lại về index.html (tương thích cả Express v4 và v5)
    app.use((_req, res) => {
        res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
    });

    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`🌐 Web Dashboard & API đang chạy tại http://0.0.0.0:${PORT}`);
    });

    server.on('error', (err) => {
        console.error(`⚠️ Lỗi khởi động Web Dashboard trên port ${PORT}:`, err.message);
    });
}

module.exports = { startWebServer };
