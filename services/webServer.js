/**
 * services/webServer.js
 * Express server nhúng vào bot — hiển thị dashboard chỉ số
 */

const express = require('express');
const path    = require('path');
const { getStats } = require('./stats');

let _client = null;

function startWebServer(client) {
    _client = client;

    const app  = express();
    const PORT = process.env.WEB_PORT || 3000;

    // Phục vụ file tĩnh từ thư mục public/
    app.use(express.static(path.join(__dirname, '..', 'public')));

    // API trả về JSON chỉ số
    app.get('/api/stats', (_req, res) => {
        try {
            const data = getStats(_client);
            res.json({ ok: true, data });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Mọi route khác → trả về index.html (SPA)
    app.get('*', (_req, res) => {
        res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
    });

    app.listen(PORT, () => {
        console.log(`🌐 Web dashboard đang chạy tại port ${PORT}`);
    });
}

module.exports = { startWebServer };
