/**
 * services/webServer.js
 * Express server nhúng trực tiếp trong bot:
 * - Serve trang web Dashboard tại trang chủ (/)
 * - Cung cấp API /api/stats và /health
 * - Tự động tạo Public Tunnel (LocalTunnel) để vượt qua Firewall Wispbyte
 */

const express     = require('express');
const path        = require('path');
const localtunnel = require('localtunnel');
const { getStats } = require('./stats');

let _client = null;

async function startTunnel(port) {
    const customSubdomain = process.env.TUNNEL_SUBDOMAIN || undefined;

    try {
        const tunnel = await localtunnel({
            port,
            subdomain: customSubdomain
        });

        console.log('\n==================================================');
        console.log(`🚀 PUBLIC DASHBOARD URL: ${tunnel.url}`);
        console.log('👉 Truy cập đường link trên để xem Dashboard trực tiếp!');
        console.log('==================================================\n');

        tunnel.on('close', () => {
            console.warn('⚠️ Tunnel bị ngắt. Đang tự động kết nối lại sau 5s...');
            setTimeout(() => startTunnel(port), 5000);
        });

        tunnel.on('error', (err) => {
            console.error('⚠️ Lỗi Tunnel:', err.message);
        });
    } catch (err) {
        console.error('⚠️ Không thể khởi tạo Tunnel:', err.message);
        console.log('🔄 Đang thử lại sau 10s...');
        setTimeout(() => startTunnel(port), 10000);
    }
}

function startWebServer(client) {
    _client = client;

    const app  = express();
    const PORT = process.env.WEB_PORT || process.env.SERVER_PORT || process.env.PORT || 3000;

    // CORS cho phép gọi từ bên ngoài
    app.use((_req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET');
        res.setHeader('Access-Control-Allow-Headers', '*');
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

    // Fallback mọi route còn lại về index.html
    app.use((_req, res) => {
        res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
    });

    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`🌐 Web Dashboard & API nội bộ đang chạy tại http://0.0.0.0:${PORT}`);
        
        // Tự động khởi tạo Public Tunnel
        startTunnel(PORT);
    });

    server.on('error', (err) => {
        console.error(`⚠️ Lỗi khởi động Web Dashboard trên port ${PORT}:`, err.message);
    });
}

module.exports = { startWebServer };
