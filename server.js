// MSX Hub — сервер каталога для Media Station X.
// На ТВ в MSX: Настройки → Start Parameter → адрес этого сервера (например 192.168.1.50:8080).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const iptv = require('./sources/iptv');
const archive = require('./sources/archive');
const links = require('./sources/links');
const hdrezka = require('./sources/hdrezka');
const { cached } = require('./lib/cache');

const MSX_PLUGIN_FILES = {
  '/interaction/input.html': 'text/html; charset=utf-8',
  '/interaction/js/input.js': 'application/javascript; charset=utf-8',
  '/js/tvx-plugin.min.js': 'application/javascript; charset=utf-8',
};

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
hdrezka.setup(config.hdrezka);
const PORT = Number(process.env.PORT) || config.port || 8080;
const ADMIN_HTML = path.join(__dirname, 'public', 'admin.html');

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    // Нужен Chrome, когда веб-версия MSX (публичный сайт) обращается к серверу в локальной сети.
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-cache',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e5) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function menu(base) {
  return {
    headline: config.name,
    menu: [
      { icon: 'live-tv', label: 'IPTV', data: `${base}/msx/iptv.json` },
      { icon: 'movie', label: 'Internet Archive', data: `${base}/msx/archive.json` },
      ...(config.hdrezka?.enabled === false ? [] : [{ icon: 'theaters', label: 'HDRezka', data: `${base}/msx/hdrezka.json` }]),
      { icon: 'link', label: 'Мои ссылки', data: `${base}/msx/links.json` },
    ],
  };
}

// Ошибку показываем прямо на экране ТВ, а не пустой страницей.
function errorContent(err) {
  return {
    type: 'pages',
    headline: 'Ошибка',
    template: { type: 'default', layout: '0,0,12,2', icon: 'msx-red:error', color: 'msx-glass' },
    items: [{ title: 'Не удалось загрузить данные', text: String(err.message || err) }],
  };
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const q = (name, def = '') => url.searchParams.get(name) ?? def;
  const base = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
  const p = url.pathname;

  if (req.method === 'OPTIONS') return send(res, 204, '');

  // --- MSX ---
  if (p === '/msx/start.json') {
    return send(res, 200, { name: config.name, version: '1.0.0', parameter: `menu:${base}/msx/menu.json`, welcome: 'none' });
  }
  if (p === '/msx/menu.json') return send(res, 200, menu(base));

  const msxRoutes = {
    '/msx/iptv.json': () => iptv.root(base, config.iptv),
    '/msx/iptv/groups': () => iptv.groups(base, q('u'), q('n', 'Плейлист')),
    '/msx/iptv/channels': () => iptv.channelList(base, q('u'), q('n', 'Плейлист'), q('g'), Number(q('o', '0')) || 0),
    '/msx/archive.json': () => archive.root(base, config.archive),
    '/msx/archive/list': () => archive.list(base, q('c'), q('n', q('c')), Number(q('p', '1')) || 1),
    '/msx/archive/search': () => archive.search(base, q('q'), Number(q('p', '1')) || 1),
    '/msx/archive/item': () => archive.item(q('id')),
    '/msx/links.json': () => links.root(base),
    '/msx/hdrezka.json': () => hdrezka.root(base),
    '/msx/hdrezka/list': () => hdrezka.list(base, q('path', '/films/'), q('f'), q('n', 'HDRezka'), Number(q('p', '1')) || 1),
    '/msx/hdrezka/search': () => hdrezka.search(base, q('q'), Number(q('p', '1')) || 1),
    '/msx/hdrezka/item': () => hdrezka.item(base, q('u'), q('sq')),
    '/msx/hdrezka/searches': () => hdrezka.searches(base, q('clear') === '1'),
    '/msx/hdrezka/watched': () => hdrezka.watched(base, q('clear') === '1'),
    '/msx/hdrezka/quality': () => hdrezka.quality(base, q('set')),
    '/msx/hdrezka/episodes': () => hdrezka.episodes(base, q('id'), q('t'), q('n'), q('tn'), Number(q('s', '0')) || 0, q('u')),
  };
  if (msxRoutes[p]) {
    try {
      return send(res, 200, await msxRoutes[p]());
    } catch (err) {
      console.error(new Date().toISOString(), p, err.message);
      return send(res, 200, errorContent(err));
    }
  }

  // Плагин ввода MSX (клавиатура для поиска) отдаём со своего адреса. С msx.benzac.de он работает в iframe
  // публичного сайта, и Chrome не пускает такой iframe в локальную сеть (ошибка «status 0»).
  if (MSX_PLUGIN_FILES[p]) {
    try {
      const body = await cached(`plugin:${p}`, 24 * 3600e3, async () => {
        const r = await fetch(`https://msx.benzac.de${p}`);
        if (!r.ok) throw new Error(`msx.benzac.de: HTTP ${r.status}`);
        return r.text();
      });
      return send(res, 200, body, MSX_PLUGIN_FILES[p]);
    } catch (err) {
      return send(res, 502, String(err.message || err), 'text/plain; charset=utf-8');
    }
  }

  // Плеер MSX открывает этот адрес, а мы перенаправляем на свежую ссылку HDRezka (они живут ограниченное время).
  if (p === '/hdrezka/play') {
    try {
      const video = await hdrezka.resolve({ id: q('id'), t: q('t'), s: q('s'), e: q('e'), q: q('q'), u: q('u'), d: q('d'), c: q('c'), a: q('a') });
      res.writeHead(302, { Location: video.url, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
      return res.end();
    } catch (err) {
      console.error(new Date().toISOString(), p, err.message);
      return send(res, 502, String(err.message || err), 'text/plain; charset=utf-8');
    }
  }

  // --- Управление ссылками ---
  if (p === '/' || p === '/admin') return send(res, 200, fs.readFileSync(ADMIN_HTML, 'utf8'), 'text/html; charset=utf-8');
  if (p === '/api/links' && req.method === 'GET') {
    try {
      return send(res, 200, links.load());
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }
  if (p === '/api/links' && req.method === 'POST') {
    try {
      return send(res, 201, links.add(await readBody(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }
  if (p.startsWith('/api/links/') && req.method === 'DELETE') {
    try {
      links.remove(decodeURIComponent(p.slice('/api/links/'.length)));
      return send(res, 204, '');
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }

  send(res, 404, { error: 'Not found' });
}

function handler(req, res) {
  route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: err.message });
  });
}

http.createServer(handler).listen(PORT, () => console.log(`MSX Hub: http://0.0.0.0:${PORT}  (управление ссылками: /admin)`));

// HTTPS нужен только для теста в веб-версии MSX в браузере (https://msx.benzac.de).
// ТВ работает по http. Включается, если в папке certs лежат key.pem и cert.pem.
const CERT_DIR = path.join(__dirname, 'certs');
if (fs.existsSync(path.join(CERT_DIR, 'key.pem')) && fs.existsSync(path.join(CERT_DIR, 'cert.pem'))) {
  const HTTPS_PORT = Number(process.env.HTTPS_PORT) || config.httpsPort || 8443;
  https
    .createServer({ key: fs.readFileSync(path.join(CERT_DIR, 'key.pem')), cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem')) }, handler)
    .listen(HTTPS_PORT, () => console.log(`MSX Hub: https://localhost:${HTTPS_PORT}  (для веб-версии MSX в браузере)`));
}
