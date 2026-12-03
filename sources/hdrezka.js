// Источник HDRezka: каталог, поиск, фильмы и сериалы с выбором озвучки.
// Работа с сайтом — lib/hdrezka.js (порт HdRezkaApi). Ссылки на видео живут ограниченное время,
// поэтому в MSX уходит адрес /hdrezka/play на нашем сервере: он получает свежую ссылку и делает редирект.
const fs = require('fs');
const path = require('path');
const { cached } = require('../lib/cache');
const { HdRezka, pickVideo } = require('../lib/hdrezka');
const { VIDEO_PROPERTIES } = require('../lib/msx');

const SETTINGS_FILE = path.join(__dirname, '..', 'data', 'hdrezka.json');
const STATUS_FILE = path.join(__dirname, '..', 'data', 'hdrezka-status.json');
const QUALITIES = ['4K', '2K', '1080p Ultra', '1080p', '720p', '480p', '360p'];
const PREMIUM_QUALITIES = new Set(['4K', '2K', '1080p Ultra']);

const TTL_LIST = 30 * 60e3;
const TTL_PAGE = 3600e3;
const TTL_STREAM = 10 * 60e3;

const DEFAULT_SECTIONS = [
  { name: 'Новинки', path: '/new/', filter: 'last' },
  { name: 'Фильмы · новые', path: '/films/', filter: 'last' },
  { name: 'Фильмы · популярные', path: '/films/', filter: 'popular' },
  { name: 'Сериалы · новые', path: '/series/', filter: 'last' },
  { name: 'Сериалы · популярные', path: '/series/', filter: 'popular' },
  { name: 'Мультфильмы', path: '/cartoons/', filter: 'popular' },
  { name: 'Аниме', path: '/animation/', filter: 'popular' },
];

let cfg = {};
let client = null;
let loginPromise = null;

function setup(config = {}) {
  cfg = config;
  client = new HdRezka({
    origin: cfg.origin,
    userAgent: cfg.userAgent,
    cookies: cfg.cookies,
    translatorsPriority: cfg.translatorsPriority,
    translatorsNonPriority: cfg.translatorsNonPriority,
  });
  loginPromise = null;
}

// Вход по логину/паролю из config.json выполняется один раз при первом обращении.
async function rezka() {
  if (!client) setup({});
  if (cfg.login?.email && cfg.login?.password) {
    loginPromise ||= client.login(cfg.login.email, cfg.login.password).catch((err) => {
      loginPromise = null;
      throw err;
    });
    await loginPromise;
  }
  return client;
}

const enc = encodeURIComponent;

// Состояние, которое меняется с ТВ, хранится в data/hdrezka.json:
// { quality, searches: ['запрос', ...], watched: [{ url, name, image, t, tn, s, e, at }, ...] } (новые первыми).
const MAX_SEARCHES = 30;
const MAX_WATCHED = 40;

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function updateSettings(fn) {
  const state = loadSettings();
  fn(state);
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(state, null, 2));
}

function currentQuality() {
  return loadSettings().quality || cfg.quality || '1080p';
}

function rememberSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  updateSettings((s) => {
    s.searches = [q, ...(s.searches || []).filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, MAX_SEARCHES);
  });
}

// Вызывается при каждом запуске видео. Плеер повторно запрашивает адрес при перемотке, поэтому одинаковую запись не переписываем.
async function rememberWatched({ u, t, s, e, d }) {
  if (!u) return;
  const info = await getInfo(u);
  const entry = {
    url: info.url,
    name: info.name,
    image: info.thumbnail,
    year: info.releaseYear,
    t: Number(t),
    d: Boolean(d),
    tn: findTranslator(info, t, d)?.name || '',
    s: s ? Number(s) : null,
    e: e ? Number(e) : null,
  };
  const top = (loadSettings().watched || [])[0];
  if (top && top.url === entry.url && top.t === entry.t && Boolean(top.d) === entry.d && top.s === entry.s && top.e === entry.e) return;
  updateSettings((st) => {
    st.watched = [{ ...entry, at: new Date().toISOString() }, ...(st.watched || []).filter((w) => w.url !== entry.url)].slice(0, MAX_WATCHED);
  });
}

// --- Заблокированные в регионе фильмы ---
// В списках каталога сайт не говорит, что видео закрыто, это видно только на странице фильма.
// Поэтому после показа списка страницы его фильмов проверяются в фоне, а результат хранится
// в data/hdrezka-status.json: { "<url страницы>": { "r": 1 | 0, "at": <ms> } }. При следующем
// открытии списка у заблокированных карточек есть метка.
const STATUS_TTL = 7 * 24 * 3600e3;
const STATUS_MAX = 5000;
const CHECK_CONCURRENCY = 2;
const CHECK_PAUSE_ON_ERROR = 10 * 60e3;

let statusCache = null;
let statusSaveTimer = null;

function statuses() {
  if (!statusCache) {
    try {
      statusCache = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    } catch {
      statusCache = {};
    }
  }
  return statusCache;
}

function saveStatusesSoon() {
  if (statusSaveTimer) return;
  statusSaveTimer = setTimeout(() => {
    statusSaveTimer = null;
    const all = statuses();
    const keys = Object.keys(all);
    // Самые старые записи выкидываем, чтобы файл не рос бесконечно.
    if (keys.length > STATUS_MAX) {
      keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - STATUS_MAX).forEach((k) => delete all[k]);
    }
    try {
      fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
      fs.writeFileSync(STATUS_FILE, JSON.stringify(all));
    } catch (err) {
      console.error(new Date().toISOString(), 'hdrezka status', err.message);
    }
  }, 2000);
}

function recordStatus(info) {
  const all = statuses();
  const r = info.restricted ? 1 : 0;
  const prev = all[info.url];
  if (prev && prev.r === r && Date.now() - prev.at < STATUS_TTL / 2) return;
  all[info.url] = { r, at: Date.now() };
  saveStatusesSoon();
}

// true — заблокирован, false — доступен, undefined — ещё не проверяли (или проверка устарела).
function knownRestricted(pageUrl) {
  if (!client) return undefined;
  // Тот же ключ, что info.url в HdRezka.get().
  const st = statuses()[client.url(String(pageUrl).split('.html')[0] + '.html')];
  if (!st || Date.now() - st.at > STATUS_TTL) return undefined;
  return st.r === 1;
}

const checkQueue = [];
const checkQueued = new Set();
let checkWorkers = 0;
let checkPausedUntil = 0;

function queueChecks(urls) {
  for (const u of urls) {
    if (!u || checkQueued.has(u) || knownRestricted(u) !== undefined) continue;
    checkQueued.add(u);
    checkQueue.push(u);
  }
  while (checkWorkers < CHECK_CONCURRENCY && checkQueue.length) {
    checkWorkers++;
    runChecks().finally(() => { checkWorkers--; });
  }
}

async function runChecks() {
  while (checkQueue.length && Date.now() >= checkPausedUntil) {
    const u = checkQueue.shift();
    try {
      await getInfo(u);
    } catch (err) {
      // Капча или сайт недоступен: не долбим его дальше, остальное проверим в следующий раз.
      console.error(new Date().toISOString(), 'hdrezka check', err.message);
      checkPausedUntil = Date.now() + CHECK_PAUSE_ON_ERROR;
      checkQueue.splice(0).forEach((x) => checkQueued.delete(x));
    } finally {
      checkQueued.delete(u);
    }
  }
}

// Метка на карточке заблокированного фильма.
function restrictedMark(pageUrl) {
  return knownRestricted(pageUrl) ? { badge: 'Недоступно', badgeColor: 'msx-red' } : {};
}

// plural(5, ['запрос', 'запроса', 'запросов']) → '5 запросов'
function plural(n, [one, few, many]) {
  const m10 = n % 10;
  const m100 = n % 100;
  const word = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  return `${n} ${word}`;
}

function watchedLabel(w) {
  return [w.s ? `Сезон ${w.s}, серия ${w.e}` : null, w.tn].filter(Boolean).join(' · ');
}

function hasAccount() {
  return Boolean((cfg.login?.email && cfg.login?.password) || cfg.cookies?.dle_user_id);
}

// Панель выбора качества. Выбор пункта открывает эту же панель с параметром set, и отметка переезжает.
function quality(base, set) {
  if (set && QUALITIES.includes(set)) updateSettings((s) => { s.quality = set; });
  const current = currentQuality();
  const buttons = QUALITIES.map((q) => ({
    type: 'button',
    icon: q === current ? 'check' : 'blank',
    label: PREMIUM_QUALITIES.has(q) ? `${q} · премиум${hasAccount() ? '' : ' (нужен аккаунт)'}` : q,
    action: `panel:${base}/msx/hdrezka/quality?set=${enc(q)}`,
  }));
  return {
    type: 'list',
    headline: 'Качество HDRezka',
    pages: [{
      items: [
        { type: 'space', layout: '0,0,8,1', text: 'Берётся лучшее доступное качество, но не выше выбранного.' },
        ...buttons.slice(0, 5).map((b, i) => ({ ...b, layout: `0,${1 + i},8,1` })),
      ],
    }, {
      items: buttons.slice(5).map((b, i) => ({ ...b, layout: `0,${i},8,1` })),
    }],
  };
}

function root(base) {
  const searchAction = `content:request:interaction:${base}/msx/hdrezka/search?q={INPUT}|search:3|ru|Поиск на HDRezka@${base}/interaction/input.html`;
  return {
    type: 'pages',
    headline: 'HDRezka',
    template: { type: 'default', layout: '0,0,4,2', icon: 'msx-white-soft:theaters', color: 'msx-glass' },
    items: [
      { title: 'Поиск', titleFooter: 'фильмы, сериалы, аниме', icon: 'msx-white-soft:search', action: searchAction },
      { title: 'Недавно просмотренные', titleFooter: plural((loadSettings().watched || []).length, ['фильм или сериал', 'фильма или сериала', 'фильмов и сериалов']), icon: 'msx-white-soft:history', action: `content:${base}/msx/hdrezka/watched` },
      { title: 'История поиска', titleFooter: plural((loadSettings().searches || []).length, ['запрос', 'запроса', 'запросов']), icon: 'msx-white-soft:manage-search', action: `content:${base}/msx/hdrezka/searches` },
      { title: `Качество: ${currentQuality()}`, titleFooter: 'нажмите, чтобы изменить', icon: 'msx-white-soft:hd', action: `panel:${base}/msx/hdrezka/quality` },
      ...(cfg.sections || DEFAULT_SECTIONS).map((s) => ({
        title: s.name,
        action: `content:${base}/msx/hdrezka/list?path=${enc(s.path)}&f=${enc(s.filter || '')}&n=${enc(s.name)}`,
      })),
    ],
  };
}

// extra — добавка к адресу панели (например &sq=запрос, чтобы запомнить поиск при открытии фильма).
function grid(base, headline, items, nextAction, extra = '') {
  queueChecks(items.map((i) => i.url));
  const out = items.map((i) => ({
    title: i.title,
    titleFooter: i.info,
    image: i.image,
    ...restrictedMark(i.url),
    action: `panel:${base}/msx/hdrezka/item?u=${enc(i.url)}${extra}`,
  }));
  if (nextAction) out.push({ title: 'Ещё →', image: null, icon: 'msx-white-soft:navigate-next', action: nextAction });
  if (!out.length) out.push({ title: 'Ничего не найдено', image: null, icon: 'msx-white-soft:search-off' });
  return {
    type: 'pages',
    headline,
    template: { type: 'separate', layout: '0,0,2,4', imageFiller: 'cover', icon: 'msx-white-soft:movie', color: 'msx-glass' },
    items: out,
  };
}

async function list(base, path, filter, name, page) {
  if (!/^\/[\w/-]*$/.test(path)) throw new Error('Неверный раздел');
  const r = await rezka();
  const { items, hasNext } = await cached(`hr:l:${path}:${filter}:${page}`, TTL_LIST, () => r.browse(path, filter, page));
  const next = hasNext ? `content:${base}/msx/hdrezka/list?path=${enc(path)}&f=${enc(filter)}&n=${enc(name)}&p=${page + 1}` : null;
  return grid(base, page > 1 ? `${name} · стр. ${page}` : name, items, next);
}

async function search(base, q, page) {
  const r = await rezka();
  const { items, hasNext } = await cached(`hr:s:${q}:${page}`, TTL_LIST, () => r.search(q, page));
  const next = hasNext ? `content:${base}/msx/hdrezka/search?q=${enc(q)}&p=${page + 1}` : null;
  return grid(base, `Поиск: ${q}`, items, next, `&sq=${enc(q)}`);
}

function searches(base, clear) {
  if (clear) updateSettings((s) => { s.searches = []; });
  const list = loadSettings().searches || [];
  const items = list.map((q) => ({ title: q, action: `content:${base}/msx/hdrezka/search?q=${enc(q)}` }));
  items.push(list.length
    ? { title: 'Очистить историю', titleFooter: 'удалить все запросы', action: `content:${base}/msx/hdrezka/searches?clear=1` }
    : { title: 'История пуста', titleFooter: 'запрос сохраняется, когда из результатов открыли фильм' });
  return {
    type: 'pages',
    headline: 'История поиска',
    template: { type: 'default', layout: '0,0,4,1', color: 'msx-glass' },
    items,
  };
}

function watched(base, clear) {
  if (clear) updateSettings((s) => { s.watched = []; });
  const list = loadSettings().watched || [];
  const items = list.map((w) => ({
    title: w.name,
    titleFooter: watchedLabel(w),
    image: w.image,
    ...restrictedMark(w.url),
    action: `panel:${base}/msx/hdrezka/item?u=${enc(w.url)}`,
  }));
  items.push(list.length
    ? { title: 'Очистить список', image: null, icon: 'msx-white-soft:delete', action: `content:${base}/msx/hdrezka/watched?clear=1` }
    : { title: 'Пока ничего не смотрели', image: null, icon: 'msx-white-soft:history' });
  return {
    type: 'pages',
    headline: 'Недавно просмотренные',
    template: { type: 'separate', layout: '0,0,2,4', imageFiller: 'cover', icon: 'msx-white-soft:movie', color: 'msx-glass' },
    items,
  };
}

async function getInfo(url) {
  const r = await rezka();
  return cached(`hr:p:${r.url(url)}`, TTL_PAGE, async () => {
    const info = await r.get(url);
    recordStatus(info);
    return info;
  });
}

function playUrl(base, params) {
  return `${base}/hdrezka/play?${new URLSearchParams(params)}`;
}

// Флаги версии озвучки для адреса /hdrezka/play: d — режиссёрская, c — экранка, a — с рекламой.
function trFlags(t) {
  return { ...(t.director ? { d: 1 } : {}), ...(t.camrip ? { c: 1 } : {}), ...(t.ads ? { a: 1 } : {}) };
}

function findTranslator(info, id, director) {
  return info.translators.find((x) => x.id === Number(id) && Boolean(x.director) === Boolean(director))
    || info.translators.find((x) => x.id === Number(id));
}

// Панель фильма/сериала: описание и кнопки озвучек (у фильма — сразу воспроизведение, у сериала — список серий).
// Следующая серия после (s, e) в той же озвучке: дальше по сезону или первая серия следующего сезона.
async function nextEpisode(id, t, s, e) {
  const r = await rezka();
  const data = await cached(`hr:e:${id}:${t}`, TTL_LIST, () => r.getEpisodes(id, t));
  const inSeason = (data.episodes[s] || []).find((x) => x.episode > e);
  if (inSeason) return { s, e: inSeason.episode };
  const nextSeason = data.seasons.find((x) => x.season > s && (data.episodes[x.season] || []).length);
  return nextSeason ? { s: nextSeason.season, e: data.episodes[nextSeason.season][0].episode } : null;
}

// Кнопки «Продолжить» и «Следующая серия», если это уже смотрели.
async function continueButtons(base, info) {
  const w = (loadSettings().watched || []).find((x) => x.url === info.url);
  const tr = w && findTranslator(info, w.t, w.d);
  if (!tr) return [];
  const play = (s, e) => ({
    type: 'button',
    properties: VIDEO_PROPERTIES,
    playerLabel: s ? `${info.name} · S${s}E${e}` : `${info.name} · ${w.tn}`,
    action: 'video:' + playUrl(base, { id: info.id, t: w.t, ...(s ? { s, e } : trFlags(tr)), u: info.url }),
  });
  const buttons = [{ ...play(w.s, w.e), icon: 'replay', label: `Продолжить: ${watchedLabel(w)}` }];
  if (w.s) {
    const next = await nextEpisode(info.id, w.t, w.s, w.e).catch(() => null);
    if (next) buttons.push({ ...play(next.s, next.e), icon: 'skip-next', label: `Следующая: сезон ${next.s}, серия ${next.e}` });
  }
  return buttons;
}

async function item(base, url, sq) {
  const info = await getInfo(url);
  if (sq) rememberSearch(sq);
  const isSeries = info.type === 'tv_series';
  const details = [
    info.restricted ? `{col:msx-red}{ico:block} ${info.restricted}{col}` : null,
    [info.releaseYear, info.info['Страна'], info.info['Время']].filter(Boolean).join(' · '),
    info.info['Жанр'],
    info.rating ? `Рейтинг HDRezka: ${info.rating.value} (${info.rating.votes})` : info.info['Рейтинги'],
    info.description.slice(0, 600) || 'Описания нет.',
  ].filter(Boolean).join('{br}{br}');

  // Заблокированный в регионе фильм: вместо озвучек одна неактивная кнопка, остальные части франшизы оставляем.
  const buttons = info.restricted ? [] : info.translators.map((t) => {
    const label = t.premium ? `${t.name} · премиум` : t.name;
    return isSeries
      ? {
        type: 'button',
        icon: 'video-library',
        label,
        action: `content:${base}/msx/hdrezka/episodes?id=${info.id}&t=${t.id}&n=${enc(info.name)}&tn=${enc(t.name)}&u=${enc(info.url)}`,
      }
      : {
        type: 'button',
        icon: 'play-arrow',
        label,
        playerLabel: `${info.name} · ${t.name}`,
        properties: VIDEO_PROPERTIES,
        action: 'video:' + playUrl(base, { id: info.id, t: t.id, ...trFlags(t), u: info.url }),
      };
  });
  const parts = info.otherParts.filter((p) => !p.current && p.url).map((p) => ({
    type: 'button',
    icon: 'link',
    label: `Часть: ${p.title}${p.year ? ` (${p.year})` : ''}`,
    action: `panel:${base}/msx/hdrezka/item?u=${enc(p.url)}`,
  }));
  if (!buttons.length) {
    buttons.push({ type: 'button', icon: 'block', label: info.restricted ? 'Недоступно в вашем регионе' : 'Видео недоступно', enable: false });
  }

  // Сетка панели 8x6: на первой странице постер, описание и 2 кнопки, дальше по 6 кнопок.
  const all = [...(info.restricted ? [] : await continueButtons(base, info)), ...buttons, ...parts];
  const pages = [{
    items: [
      { type: 'space', layout: '0,0,2,4', image: info.thumbnail, imageFiller: 'height' },
      { type: 'space', layout: '2,0,6,4', headline: info.name, text: details },
      ...all.slice(0, 2).map((b, i) => ({ ...b, layout: `0,${4 + i},8,1` })),
    ],
  }];
  for (let i = 2; i < all.length; i += 6) {
    pages.push({ items: all.slice(i, i + 6).map((b, j) => ({ ...b, layout: `0,${j},8,1` })) });
  }
  return { type: 'list', headline: info.name, pages };
}

// Серии одной озвучки. Если сезонов несколько, сначала показываем выбор сезона.
async function episodes(base, id, t, name, tn, season, u) {
  const r = await rezka();
  const data = await cached(`hr:e:${id}:${t}`, TTL_LIST, () => r.getEpisodes(id, t));
  const template = { type: 'default', layout: '0,0,3,1', color: 'msx-glass' };
  const headline = `${name} · ${tn}`;

  if (!season && data.seasons.length > 1) {
    return {
      type: 'pages',
      headline,
      template,
      items: data.seasons.map((s) => ({
        title: s.title,
        titleFooter: `${(data.episodes[s.season] || []).length} серий`,
        action: `content:${base}/msx/hdrezka/episodes?id=${id}&t=${t}&n=${enc(name)}&tn=${enc(tn)}&s=${s.season}&u=${enc(u || '')}`,
      })),
    };
  }
  const s = season || data.seasons[0]?.season || 1;
  return {
    type: 'pages',
    headline: `${headline} · Сезон ${s}`,
    template: { ...template, icon: 'msx-white-soft:play-arrow' },
    items: (data.episodes[s] || []).map((e) => ({
      title: e.title,
      playerLabel: `${name} · S${s}E${e.episode}`,
      properties: VIDEO_PROPERTIES,
      action: 'video:' + playUrl(base, { id, t, s, e: e.episode, ...(u ? { u } : {}) }),
    })),
  };
}

// Свежая прямая ссылка на mp4 (или HLS) нужного качества — для редиректа плеера.
async function resolve({ id, t, s, e, q, u, d, c, a }) {
  if (!/^\d+$/.test(id) || !/^\d+$/.test(t)) throw new Error('Неверные параметры');
  const r = await rezka();
  const flags = { director: d === '1', camrip: c === '1', ads: a === '1' };
  const stream = await cached(`hr:v:${id}:${t}:${s || ''}:${e || ''}:${d || ''}${c || ''}${a || ''}`, TTL_STREAM, () =>
    r.getStream({ id, translatorId: t, season: s || null, episode: e || null, ...flags }));
  const video = pickVideo(stream, q || currentQuality(), { allowPremium: hasAccount() });
  if (!video) throw new Error('HDRezka: нет доступных ссылок на видео');
  // Запись в историю не должна задерживать или ломать воспроизведение.
  rememberWatched({ u, t, s, e, d: flags.director }).catch((err) => console.error(new Date().toISOString(), 'hdrezka history', err.message));
  return video;
}

module.exports = { setup, root, list, search, searches, watched, item, episodes, quality, resolve };
