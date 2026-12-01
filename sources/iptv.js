// Источник IPTV: любые M3U-плейлисты (по умолчанию открытый каталог iptv-org).
const { cached } = require('../lib/cache');
const { VIDEO_PROPERTIES } = require('../lib/msx');

const TTL = 6 * 3600e3;
const PAGE = 120;

function parseM3u(text) {
  const channels = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      for (const m of line.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[m[1].toLowerCase()] = m[2];
      const rest = line.replace(/([\w-]+)="[^"]*"/g, '');
      const name = rest.slice(rest.indexOf(',') + 1).trim() || attrs['tvg-name'] || 'Без названия';
      const groups = (attrs['group-title'] || '').split(';').map((g) => g.trim()).filter(Boolean);
      current = { name, logo: attrs['tvg-logo'] || null, groups: groups.length ? groups : ['Без группы'] };
    } else if (!line.startsWith('#')) {
      channels.push({ ...(current || { name: line, logo: null, groups: ['Без группы'] }), url: line });
      current = null;
    }
  }
  return channels;
}

function loadPlaylist(url) {
  return cached('m3u:' + url, TTL, async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Плейлист не загрузился: HTTP ${res.status}`);
    return parseM3u(await res.text());
  });
}

function playlistAction(base, name, url) {
  return `content:${base}/msx/iptv/groups?u=${encodeURIComponent(url)}&n=${encodeURIComponent(name)}`;
}

function root(base, playlists) {
  return {
    type: 'pages',
    headline: 'IPTV',
    template: { type: 'default', layout: '0,0,4,2', icon: 'msx-white-soft:live-tv', color: 'msx-glass' },
    items: playlists.map((p) => ({ title: p.name, titleFooter: 'M3U-плейлист', action: playlistAction(base, p.name, p.url) })),
  };
}

async function groups(base, url, name) {
  const channels = await loadPlaylist(url);
  const counts = new Map();
  for (const ch of channels) for (const g of ch.groups) counts.set(g, (counts.get(g) || 0) + 1);
  // Одна группа — сразу показываем каналы, без лишнего шага.
  if (counts.size <= 1) return channelList(base, url, name, '', 0);

  const chUrl = (g) => `content:${base}/msx/iptv/channels?u=${encodeURIComponent(url)}&n=${encodeURIComponent(name)}&g=${encodeURIComponent(g)}`;
  const sorted = [...counts].sort((a, b) => a[0].localeCompare(b[0]));
  return {
    type: 'pages',
    headline: name,
    template: { type: 'default', layout: '0,0,3,1', color: 'msx-glass' },
    items: [
      { title: `Все каналы (${channels.length})`, action: chUrl('') },
      ...sorted.map(([g, n]) => ({ title: `${g} (${n})`, action: chUrl(g) })),
    ],
  };
}

async function channelList(base, url, name, group, offset) {
  const all = await loadPlaylist(url);
  const filtered = group ? all.filter((ch) => ch.groups.includes(group)) : all;
  const page = filtered.slice(offset, offset + PAGE);
  const items = page.map((ch) => ({
    title: ch.name,
    playerLabel: ch.name,
    image: ch.logo,
    properties: VIDEO_PROPERTIES,
    action: 'video:' + ch.url,
  }));
  if (offset + PAGE < filtered.length) {
    items.push({
      title: `Ещё ${filtered.length - offset - PAGE} →`,
      image: null,
      icon: 'msx-white-soft:navigate-next',
      action: `content:${base}/msx/iptv/channels?u=${encodeURIComponent(url)}&n=${encodeURIComponent(name)}&g=${encodeURIComponent(group)}&o=${offset + PAGE}`,
    });
  }
  return {
    type: 'pages',
    headline: group ? `${name} · ${group}` : name,
    template: { type: 'separate', layout: '0,0,2,2', imageFiller: 'fit', icon: 'msx-white-soft:live-tv', color: 'msx-glass' },
    items,
  };
}

module.exports = { root, groups, channelList, playlistAction, parseM3u };
