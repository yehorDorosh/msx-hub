// Источник Internet Archive (archive.org): фильмы и передачи в общественном достоянии.
const { cached } = require('../lib/cache');
const { VIDEO_PROPERTIES } = require('../lib/msx');

const IA = 'https://archive.org';
const TTL = 3600e3;
const ROWS = 60;

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'msx-hub/1.0' } });
  if (!res.ok) throw new Error(`archive.org: HTTP ${res.status}`);
  return res.json();
}

function searchDocs(query, page) {
  const params = new URLSearchParams({ q: `(${query}) AND mediatype:movies`, rows: String(ROWS), page: String(page), output: 'json' });
  for (const f of ['identifier', 'title', 'year']) params.append('fl[]', f);
  params.append('sort[]', 'downloads desc');
  return cached(`ia:s:${query}:${page}`, TTL, async () => {
    const data = await getJson(`${IA}/advancedsearch.php?${params}`);
    return { docs: data.response.docs, total: data.response.numFound };
  });
}

function root(base, collections) {
  const searchAction = `content:request:interaction:${base}/msx/archive/search?q={INPUT}|search:3|ru|Поиск в Internet Archive@${base}/interaction/input.html`;
  return {
    type: 'pages',
    headline: 'Internet Archive',
    template: { type: 'default', layout: '0,0,4,2', icon: 'msx-white-soft:movie', color: 'msx-glass' },
    items: [
      { title: 'Поиск', titleFooter: 'по всему архиву', icon: 'msx-white-soft:search', action: searchAction },
      ...collections.map((c) => ({
        title: c.name,
        titleFooter: c.id,
        action: `content:${base}/msx/archive/list?c=${encodeURIComponent(c.id)}&n=${encodeURIComponent(c.name)}`,
      })),
    ],
  };
}

function grid(base, headline, { docs, total }, nextAction) {
  const items = docs.map((d) => ({
    title: d.title || d.identifier,
    titleFooter: d.year ? String(d.year) : '',
    image: `${IA}/services/img/${encodeURIComponent(d.identifier)}`,
    action: `panel:${base}/msx/archive/item?id=${encodeURIComponent(d.identifier)}`,
  }));
  if (nextAction) items.push({ title: 'Ещё →', image: null, icon: 'msx-white-soft:navigate-next', action: nextAction });
  if (!items.length) items.push({ title: 'Ничего не найдено', image: null, icon: 'msx-white-soft:search-off' });
  return {
    type: 'pages',
    headline: `${headline} (${total})`,
    template: { type: 'separate', layout: '0,0,2,3', imageFiller: 'cover', icon: 'msx-white-soft:movie', color: 'msx-glass' },
    items,
  };
}

async function list(base, collection, name, page) {
  const result = await searchDocs(`collection:"${collection}"`, page);
  const next = page * ROWS < result.total
    ? `content:${base}/msx/archive/list?c=${encodeURIComponent(collection)}&n=${encodeURIComponent(name)}&p=${page + 1}`
    : null;
  return grid(base, name, result, next);
}

async function search(base, q, page) {
  const query = q.trim().replace(/[()":]/g, ' ');
  const result = await searchDocs(`title:(${query}) OR subject:(${query})`, page);
  const next = page * ROWS < result.total ? `content:${base}/msx/archive/search?q=${encodeURIComponent(q)}&p=${page + 1}` : null;
  return grid(base, `Поиск: ${q}`, result, next);
}

function stripHtml(s) {
  return String(Array.isArray(s) ? s.join('\n') : s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .trim();
}

// Из списка файлов выбираем по одному mp4 на каждое видео; полная версия h.264 лучше урезанной 512kb.
function videoFiles(files) {
  const best = new Map();
  for (const f of files) {
    if (!/\.(mp4|m4v)$/i.test(f.name)) continue;
    const key = f.name.replace(/(_512kb)?(\.ia)?\.(mp4|m4v)$/i, '');
    const prev = best.get(key);
    if (!prev || (/_512kb\./i.test(prev.name) && !/_512kb\./i.test(f.name))) best.set(key, f);
  }
  return [...best.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function item(id) {
  const meta = await cached(`ia:m:${id}`, TTL, () => getJson(`${IA}/metadata/${encodeURIComponent(id)}`));
  const title = stripHtml(meta.metadata?.title) || id;
  const description = stripHtml(meta.metadata?.description).slice(0, 700);
  const files = videoFiles(meta.files || []);
  const fileUrl = (name) => `${IA}/download/${encodeURIComponent(id)}/${name.split('/').map(encodeURIComponent).join('/')}`;

  const buttons = files.slice(0, 60).map((f) => {
    const label = files.length === 1 ? 'Смотреть' : f.name.replace(/\.(mp4|m4v)$/i, '');
    return {
      type: 'button',
      icon: 'play-arrow',
      label,
      playerLabel: files.length === 1 ? title : `${title} · ${label}`,
      properties: VIDEO_PROPERTIES,
      action: 'video:' + fileUrl(f.name),
    };
  });
  if (!buttons.length) buttons.push({ type: 'button', icon: 'block', label: 'Нет видео в MP4, которое поддерживает ТВ', enable: false });

  // Сетка панели 8x6: на первой странице описание (4 строки) и 2 кнопки, дальше по 6 кнопок.
  const pages = [{
    items: [
      { type: 'space', layout: '0,0,8,4', headline: title, text: [meta.metadata?.year || meta.metadata?.date, description || 'Описания нет.'].filter(Boolean).join('{br}{br}') },
      ...buttons.slice(0, 2).map((b, i) => ({ ...b, layout: `0,${4 + i},8,1` })),
    ],
  }];
  for (let i = 2; i < buttons.length; i += 6) {
    pages.push({ items: buttons.slice(i, i + 6).map((b, j) => ({ ...b, layout: `0,${j},8,1` })) });
  }
  return { type: 'list', headline: title, pages };
}

module.exports = { root, list, search, item, videoFiles };
