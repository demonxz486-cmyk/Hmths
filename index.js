const { Telegraf } = require('telegraf');
const http = require('http');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'servers.json');

if (!BOT_TOKEN) {
    console.error('ОШИБКА: BOT_TOKEN не задан!');
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

// Инициализация базы данных (храним URL, геоданные и статус)
let userServers = {};
try {
    if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE);
        const parsed = JSON.parse(raw);
        // Миграция со старого формата (Array/Set) на новый (Объекты с геоданными)
        Object.keys(parsed).forEach(userId => {
            userServers[userId] = {};
            if (Array.isArray(parsed[userId])) {
                parsed[userId].forEach(url => {
                    userServers[userId][url] = { url, status: 'unknown', lat: null, lon: null };
                });
            } else {
                userServers[userId] = parsed[userId];
            }
        });
    }
} catch (e) {
    console.error('Ошибка загрузки базы данных:', e);
    userServers = {};
}

const saveToDisk = () => {
    try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(userServers));
    } catch (e) {
        console.error('Ошибка сохранения:', e);
    }
};

// Вспомогательная функция для получения геоданных сервера по URL
async function fetchServerGeo(targetUrl) {
    try {
        const { hostname } = new URL(targetUrl);
        const response = await axios.get(`http://ip-api.com/json/${hostname}`, { timeout: 5000 });
        if (response.data.status === 'success') {
            return {
                ip: response.data.query,
                country: response.data.country,
                city: response.data.city,
                lat: response.data.lat,
                lon: response.data.lon,
                isp: response.data.isp
            };
        }
    } catch (error) {
        console.log(`Geodata fetch failed for ${targetUrl}:`, error.message);
    }
    return { ip: 'Unknown', country: 'Unknown', city: 'Unknown', lat: 0, lon: 0, isp: 'Unknown' };
}

// --- Keep-Alive Logic (Каждые 15 секунд) ---
setInterval(async () => {
    const allUrls = [];
    Object.keys(userServers).forEach(userId => {
        Object.values(userServers[userId]).forEach(serverData => {
            allUrls.push({ userId, url: serverData.url });
        });
    });

    for (const { userId, url } of allUrls) {
        try {
            await axios.get(url, {
                timeout: 8000,
                headers: { 'User-Agent': 'KeepAliveProBot/2.0 (Monitoring & GeoTracker)' }
            });
            if (userServers[userId] && userServers[userId][url]) {
                userServers[userId][url].status = 'online';
                userServers[userId][url].lastPing = Date.now();
            }
            console.log(`[${new Date().toLocaleTimeString()}] PING OK: ${url}`);
        } catch (err) {
            if (userServers[userId] && userServers[userId][url]) {
                userServers[userId][url].status = 'offline';
                userServers[userId][url].lastPing = Date.now();
            }
            console.error(`[${new Date().toLocaleTimeString()}] PING FAIL: ${url}`);
        }
    }
}, 15000);

// --- Bot Logic ---
bot.start((ctx) => {
    ctx.replyWithMarkdown(
        `🚀 *Keep-Alive PRO Мониторинг*\n\nЯ буду пинговать ваши сервера каждые *15 секунд*, чтобы они не уходили в спящий режим.\n\n🌍 *Новое:* Теперь мы отслеживаем геопозицию ваших серверов и отображаем их на интерактивной карте!\n\nНажмите кнопку ниже, чтобы управлять своими серверами.`,
        {
            reply_markup: {
                inline_keyboard: [
                    [{ text: '💎 Открыть Панель PRO', web_app: { url: process.env.WEBAPP_URL || `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` } }]
                ]
            }
        }
    );
});

bot.catch((err) => console.error('Telegraf Error:', err));

// --- HTTP Server (API + Static) ---
const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') { res.writeHead(200); return res.end(); }

    const url = new URL(req.url, `http://${req.headers.host}`);
    
    if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(html);
    }

    if (req.method === 'GET' && url.pathname === '/api/servers') {
        const userId = url.searchParams.get('userId');
        const list = userServers[userId] ? Object.values(userServers[userId]) : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(list));
    }

    if (req.method === 'POST' && url.pathname === '/api/servers') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
            try {
                const { userId, targetUrl } = JSON.parse(body);
                if (!userServers[userId]) userServers[userId] = {};
                
                // Получаем геоданные для нового сервера
                const geo = await fetchServerGeo(targetUrl);
                
                userServers[userId][targetUrl] = {
                    url: targetUrl,
                    status: 'pending',
                    ...geo
                };
                saveToDisk();
                
                res.writeHead(200); res.end(JSON.stringify({ ok: true, data: userServers[userId][targetUrl] }));
            } catch (e) {
                res.writeHead(400); res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/servers') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { userId, targetUrl } = JSON.parse(body);
                if (userServers[userId] && userServers[userId][targetUrl]) {
                    delete userServers[userId][targetUrl];
                    saveToDisk();
                }
                res.writeHead(200); res.end(JSON.stringify({ ok: true }));
            } catch (e) {
                res.writeHead(400); res.end();
            }
        });
        return;
    }

    res.writeHead(404); res.end();
});

// КРИТИЧЕСКИ ВАЖНО: 0.0.0.0 для Render.com
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
    bot.launch();
});

process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));
process.once('SIGINT', () => { bot.stop('SIGINT'); server.close(); });
process.once('SIGTERM', () => { bot.stop('SIGTERM'); server.close(); });