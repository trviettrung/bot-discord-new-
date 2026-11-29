/**
 * services/webServer.js
 * Express server nhúng trực tiếp trong bot:
 * - Serve Dashboard HTML tại trang chủ (/)
 * - Cung cấp API /api/stats và /health
 * - Tự động tạo Cloudflare Tunnel (TryCloudflare) — Vào thẳng 100%, không bị hiện trang xác nhận
 * - Tự động fallback về LocalTunnel nếu Cloudflare gặp sự cố
 */

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const { getStats } = require('./stats');

let _client = null;

// Khởi động Cloudflare Tunnel
async function startCloudflareTunnel(port) {
    try {
        const { Tunnel, bin, install } = require('cloudflared');

        // Tự động tải binary cloudflared nếu chưa có
        if (!fs.existsSync(bin)) {
            console.log('⚡ Đang chuẩn bị Cloudflare Tunnel binary...');
            await install(bin);
        }

        const tunnel = Tunnel.quick(`http://127.0.0.1:${port}`);

        tunnel.once('url', (url) => {
            console.log('\n==================================================');
            console.log(`🚀 CLOUDFLARE DASHBOARD URL: ${url}`);
            console.log('👉 Vào thẳng 100% — Không bị hiện trang xác nhận bảo mật!');
            console.log('==================================================\n');
        });

        tunnel.on('exit', (code) => {
            console.warn(`⚠️ Cloudflare Tunnel thoát (code: ${code}). Đang kết nối lại sau 5s...`);
            setTimeout(() => startCloudflareTunnel(port), 5000);
        });

        tunnel.on('error', (err) => {
            console.error('⚠️ Lỗi Cloudflare Tunnel:', err.message);
        });

        return true;
    } catch (err) {
        console.error('⚠️ Không thể khởi tạo Cloudflare Tunnel:', err.message);
        console.log('🔄 Đang chuyển sang LocalTunnel làm dự phòng...');
        startLocalTunnelFallback(port);
        return false;
    }
}

// Fallback sang LocalTunnel nếu Cloudflare không khả dụng
async function startLocalTunnelFallback(port) {
    try {
        const localtunnel = require('localtunnel');
        const tunnel = await localtunnel({ port });

        console.log('\n==================================================');
        console.log(`🚀 LOCALTUNNEL DASHBOARD URL: ${tunnel.url}`);
        console.log('👉 Truy cập đường link trên để xem Dashboard!');
        console.log('==================================================\n');

        tunnel.on('close', () => {
            console.warn('⚠️ LocalTunnel bị ngắt. Đang kết nối lại sau 5s...');
            setTimeout(() => startLocalTunnelFallback(port), 5000);
        });
    } catch (err) {
        console.error('⚠️ Lỗi LocalTunnel fallback:', err.message);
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
        
        // Khởi động Cloudflare Tunnel
        startCloudflareTunnel(PORT);
    });

    server.on('error', (err) => {
        console.error(`⚠️ Lỗi khởi động Web Dashboard trên port ${PORT}:`, err.message);
    });
}

module.exports = { startWebServer };
