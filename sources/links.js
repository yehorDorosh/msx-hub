// Источник «Мои ссылки»: прямые ссылки на видео/потоки и свои M3U-плейлисты.
// Хранится в data/links.json, редактируется через веб-страницу /admin.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const iptv = require('./iptv');
const { VIDEO_PROPERTIES } = require('../lib/msx');

const FILE = path.join(__dirname, '..', 'data', 'links.json');

// Файл можно править руками: id и type необязательны, их подставим сами.
// Ошибку в JSON не глотаем, иначе сохранение из /admin затёрло бы файл с ручными правками.
function load() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  let links;
  try {
    links = JSON.parse(text);
  } catch (err) {
    throw new Error(`Ошибка в data/links.json: ${err.message}`);
  }
  if (!Array.isArray(links)) throw new Error('data/links.json должен быть списком [ ... ]');
  return links.map((l) => ({
    ...l,
    id: l.id || crypto.createHash('sha1').update(`${l.title}|${l.url}`).digest('hex').slice(0, 12),
    type: l.type === 'playlist' ? 'playlist' : 'video',
    title: l.title || l.url,
    image: l.image || null,
  }));
}

function save(links) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(links, null, 2));
}

function add({ type, title, url, image }) {
  if (!['video', 'playlist'].includes(type)) throw new Error('type должен быть video или playlist');
  if (!/^https?:\/\//i.test(url || '')) throw new Error('Ссылка должна начинаться с http:// или https://');
  const link = { id: crypto.randomUUID(), type, title: (title || '').trim() || url, url: url.trim(), image: (image || '').trim() || null };
  const links = load();
  links.push(link);
  save(links);
  return link;
}

function remove(id) {
  save(load().filter((l) => l.id !== id));
}

function root(base) {
  const links = load();
  const items = links.map((l) => l.type === 'playlist'
    ? { title: l.title, titleFooter: 'Плейлист', image: l.image, icon: 'msx-white-soft:playlist-play', action: iptv.playlistAction(base, l.title, l.url) }
    : { title: l.title, titleFooter: 'Видео', image: l.image, icon: 'msx-white-soft:play-circle-outline', playerLabel: l.title, properties: VIDEO_PROPERTIES, action: 'video:' + l.url });
  if (!items.length) {
    items.push({ title: 'Пока пусто', titleFooter: `Добавьте ссылки на ${base}/admin`, icon: 'msx-white-soft:info' });
  }
  return {
    type: 'pages',
    headline: 'Мои ссылки',
    template: { type: 'separate', layout: '0,0,3,2', imageFiller: 'cover', color: 'msx-glass' },
    items,
  };
}

module.exports = { load, add, remove, root };
