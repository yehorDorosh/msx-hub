// Клиент HDRezka: порт Python-библиотеки HdRezkaApi (https://github.com/SuperZombi/HdRezkaApi) на Node.js без зависимостей.
// Вместо BeautifulSoup — точечные регулярные выражения под разметку сайта.
//
// Отличия от оригинала:
// - User-Agent по умолчанию не браузерный: на браузерный сайт отвечает антибот-проверкой (Anubis), которую без JS не пройти.
// - getStream принимает id поста и озвучки напрямую, чтобы не загружать страницу повторно.
// - кроме mp4 сохраняются и HLS-ссылки (stream.hls) как запасной вариант.

const DEFAULT_ORIGIN = 'https://rezka.ag';
const DEFAULT_USER_AGENT = 'msx-hub/1.0';
const DEFAULT_COOKIES = { hdmbbs: '1' };
const DEFAULT_TRANSLATORS_PRIORITY = [56, 105, 111]; // Дубляж, StudioBand, HDrezka Studio
const DEFAULT_TRANSLATORS_NON_PRIORITY = [238]; // Оригинал + субтитры

class HdRezkaError extends Error {}
class LoginRequiredError extends HdRezkaError {
  constructor() { super('HDRezka: для этой страницы нужен вход в аккаунт'); }
}
class LoginFailed extends HdRezkaError {}
class CaptchaError extends HdRezkaError {
  constructor() { super('HDRezka: сайт показал проверку на бота (капчу)'); }
}
class FetchFailed extends HdRezkaError {
  constructor(msg) { super(msg || 'HDRezka: не удалось получить ссылку на видео'); }
}

// --- HTML-хелперы ---

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&laquo;/g, '«').replace(/&raquo;/g, '»').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&hellip;/g, '…')
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function text(html) {
  return decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).replace(/[ \t]+/g, ' ').trim();
}

function attr(tag, name) {
  const m = String(tag || '').match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i'));
  return m ? decodeEntities(m[1]) : null;
}

// Внутренность первого элемента с классом cls (без учёта вложенных таких же тегов — для наших мест хватает).
function inner(html, cls, tag = '[a-z0-9]+') {
  const re = new RegExp(`<(${tag})\\b[^>]*class="(?:[^"]*\\s)?${cls}(?:\\s[^"]*)?"[^>]*>([\\s\\S]*?)</\\1>`, 'i');
  const m = html.match(re);
  return m ? m[2] : null;
}

// Кусок HTML от элемента с классом cls до следующего такого же (для повторяющихся карточек).
function chunks(html, cls) {
  const re = new RegExp(`<[a-z]+\\b[^>]*class="(?:[^"]*\\s)?${cls}(?:\\s[^"]*)?"`, 'gi');
  const starts = [...html.matchAll(re)].map((m) => m.index);
  return starts.map((s, i) => html.slice(s, starts[i + 1] ?? html.length));
}

function pageTitle(html) {
  const m = html.match(/<title>([^<]*)<\/title>/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

function categoryFromPath(pathname) {
  const cat = pathname.replace(/^\/+/, '').split('/')[0];
  return { films: 'film', series: 'series', cartoons: 'cartoon', animation: 'anime' }[cat] || cat;
}

function sortTranslators(translators, priority = DEFAULT_TRANSLATORS_PRIORITY, nonPriority = DEFAULT_TRANSLATORS_NON_PRIORITY) {
  const prior = new Map();
  (priority || []).forEach((id, i) => prior.set(Number(id), i + 1));
  const max = prior.size + 1;
  (nonPriority || []).forEach((id, i) => { if (!prior.has(Number(id))) prior.set(Number(id), max + i + 1); });
  return [...translators].sort((a, b) => (prior.get(a.id) ?? max) - (prior.get(b.id) ?? max));
}

// Ссылки в ответе бывают «замусорены»: #h + base64 со вставками закодированных комбинаций @#!^$.
function clearTrash(data) {
  if (!String(data).startsWith('#')) return data;
  const trash = ['@', '#', '!', '^', '$'];
  const codes = [];
  const product = (prefix, n) => {
    if (!n) return codes.push(Buffer.from(prefix, 'utf8').toString('base64'));
    for (const c of trash) product(prefix + c, n - 1);
  };
  product('', 2);
  product('', 3);
  let s = data.replaceAll('#h', '').split('//_//').join('');
  for (const c of codes) s = s.replaceAll(c, '');
  if (!/^[A-Za-z0-9+/=]*$/.test(s)) return s;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'base64'));
  } catch {
    return s;
  }
}

function qualityRank(label) {
  const l = String(label).toLowerCase();
  const n = /4k/.test(l) ? 2160 : /2k/.test(l) ? 1440 : Number((l.match(/(\d+)p/) || [])[1]) || 0;
  return n + (/ultra/.test(l) ? 0.5 : 0);
}

function parseStream(r, meta) {
  const videos = {};
  const hls = {};
  const premium = [];
  for (const part of clearTrash(r.url).split(/,(?=\[)/)) {
    const m = part.match(/^\[([\s\S]*?)\]([\s\S]*)$/);
    if (!m) continue;
    const quality = text(m[1]);
    // Премиум-качество без аккаунта отдаётся заглушкой на несколько секунд.
    if (/pjs-prem-quality|prem-icon/.test(m[1])) premium.push(quality);
    const links = m[2].split(' or ').map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s));
    const mp4 = links.filter((s) => s.endsWith('.mp4'));
    const m3u8 = links.filter((s) => s.endsWith('.m3u8'));
    if (mp4.length) videos[quality] = mp4;
    if (m3u8.length) hls[quality] = m3u8;
  }
  const subtitles = [];
  if (r.subtitle) {
    for (const part of String(r.subtitle).split(/,(?=\[)/)) {
      const m = part.match(/^\[([^\]]*)\](.*)$/);
      if (m) subtitles.push({ title: m[1], code: (r.subtitle_lns || {})[m[1]] || m[1], link: m[2] });
    }
  }
  return {
    ...meta,
    videos,
    hls,
    subtitles,
    premium,
    qualities: Object.keys({ ...videos, ...hls }).sort((a, b) => qualityRank(a) - qualityRank(b)),
  };
}

// Лучшая ссылка не выше preferred (например '1080p'); если таких нет — самая низкая из доступных.
// Премиум-качества берутся только при allowPremium (вход в аккаунт с премиумом).
function pickVideo(stream, preferred = '1080p', { allowPremium = false } = {}) {
  const limit = qualityRank(preferred) || Infinity;
  const skip = new Set(allowPremium ? [] : stream.premium || []);
  const pick = (map) => {
    const qs = Object.keys(map).filter((q) => !skip.has(q)).sort((a, b) => qualityRank(b) - qualityRank(a));
    const q = qs.find((x) => qualityRank(x) <= limit) || qs[qs.length - 1];
    return q ? { quality: q, url: map[q][0] } : null;
  };
  return pick(stream.videos) || pick(stream.hls);
}

class HdRezka {
  constructor({ origin = DEFAULT_ORIGIN, userAgent = DEFAULT_USER_AGENT, headers = {}, cookies = {}, translatorsPriority, translatorsNonPriority } = {}) {
    this.origin = new URL(origin).origin;
    this.headers = { 'User-Agent': userAgent, ...headers };
    this.cookies = { ...DEFAULT_COOKIES, ...cookies };
    this.translatorsPriority = translatorsPriority || DEFAULT_TRANSLATORS_PRIORITY;
    this.translatorsNonPriority = translatorsNonPriority || DEFAULT_TRANSLATORS_NON_PRIORITY;
  }

  static makeCookies(userId, passwordHash) {
    return { dle_user_id: String(userId), dle_password: passwordHash };
  }

  // Любую ссылку (с другого зеркала) переводим на настроенный origin.
  url(pathOrUrl) {
    const u = new URL(pathOrUrl, this.origin);
    return this.origin + u.pathname + u.search;
  }

  async request(pathOrUrl, { form, params } = {}) {
    const url = new URL(this.url(pathOrUrl));
    for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      headers: {
        ...this.headers,
        Cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' } : {}),
      },
      body: form ? new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])) : undefined,
      redirect: 'follow',
    });
    if (!res.ok) throw new HdRezkaError(`HDRezka: HTTP ${res.status} ${res.statusText}`);
    return res;
  }

  async html(pathOrUrl, params) {
    const html = await (await this.request(pathOrUrl, { params })).text();
    const title = pageTitle(html);
    if (title === 'Sign In') throw new LoginRequiredError();
    if (title === 'Verify' || /не бот|anubis_challenge/i.test(title + html.slice(0, 3000))) throw new CaptchaError();
    return html;
  }

  async ajax(path, form) {
    const res = await this.request(path, { form });
    const raw = await res.text();
    try {
      return { data: JSON.parse(raw), res };
    } catch {
      throw new HdRezkaError('HDRezka: неожиданный ответ сервера (не JSON)');
    }
  }

  async login(email, password) {
    const { data, res } = await this.ajax('/ajax/login/', { login_name: email, login_password: password });
    if (!data.success) throw new LoginFailed(data.message || 'HDRezka: не удалось войти');
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
    return true;
  }

  // --- Поиск и каталог ---

  async fastSearch(query) {
    const html = await (await this.request('/engine/ajax/search.php', { form: { q: query } })).text();
    return [...html.matchAll(/<li>\s*<a href="([^"]+)">([\s\S]*?)<\/a>\s*<\/li>/g)].map(([, url, body]) => {
      const rating = text(inner(body, 'rating') || '');
      return { title: text(inner(body, 'enty') || ''), url, rating: rating ? Number(rating) : null };
    });
  }

  // Полный поиск с постерами, page с 1. Возвращает { items, hasNext }.
  search(query, page = 1) {
    return this.listing('/search/', { do: 'search', subaction: 'search', q: query, page });
  }

  // Раздел каталога: path '/films/', '/series/', '/cartoons/', '/animation/' или '/new/'; filter: last | popular | watching | soon.
  browse(path, filter, page = 1) {
    const p = path.replace(/\/?$/, '/') + (page > 1 ? `page/${page}/` : '');
    return this.listing(p, filter ? { filter } : {});
  }

  async listing(path, params) {
    const html = await this.html(path, params);
    const items = chunks(html, 'b-content__inline_item').map((c) => {
      const link = inner(c, 'b-content__inline_item-link') || '';
      const a = link.match(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
      const img = (inner(c, 'b-content__inline_item-cover') || '').match(/<img\b[^>]*>/);
      const cat = c.match(/class="cat ([^"]+)"/);
      const info = link.match(/<div>([^<]*)/);
      return {
        title: a ? text(a[2]) : '',
        url: a ? a[1] : attr(c.match(/^<[^>]*>/)[0], 'data-url'),
        image: img ? attr(img[0], 'src') : null,
        info: info ? text(info[1]) : '',
        category: cat ? categoryFromPath(cat[1].split(' ')[0]) : null,
      };
    }).filter((i) => i.url);
    const nav = inner(html, 'b-navigation') || '';
    const hasNext = /class="b-navigation__next/.test(nav) && /<a[^>]*>\s*<span class="b-navigation__next/.test(nav);
    return { items, hasNext };
  }

  // --- Страница фильма/сериала (аналог свойств HdRezkaApi) ---

  async get(pageUrl) {
    const url = this.url(String(pageUrl).split('.html')[0] + '.html');
    const html = await this.html(url);

    const metaType = (html.match(/property="og:type"\s+content="([^"]+)"/) || [])[1] || '';
    const type = metaType === 'video.tv_series' ? 'tv_series' : metaType === 'video.movie' ? 'movie' : metaType;
    const id = Number(
      attr((html.match(/<[^>]*id="post_id"[^>]*>/) || [])[0], 'value')
      || attr((html.match(/<[^>]*id="send-video-issue"[^>]*>/) || [])[0], 'data-id')
      || attr((html.match(/<[^>]*id="user-favorites-holder"[^>]*>/) || [])[0], 'data-post_id')
      || new URL(url).pathname.split('/').pop().split('-')[0],
    );

    const names = text(inner(html, 'b-post__title') || '').split('/').map((s) => s.trim()).filter(Boolean);
    const origNames = text(inner(html, 'b-post__origtitle') || '').split('/').map((s) => s.trim()).filter(Boolean);
    const cover = inner(html, 'b-sidecover') || '';
    const infoTable = (html.match(/class="b-post__info"[\s\S]*?<\/table>/) || [''])[0];
    const year = (infoTable.match(/href="[^"]*\/year\/(\d{4})/) || [])[1];

    const ratingBlock = (html.match(/class="b-post__rating"[\s\S]{0,3000}?class="votes"[\s\S]*?<\/span>\s*\)?/) || [''])[0];
    const ratingValue = (ratingBlock.match(/class="num"[^>]*>([\d.]+)</) || [])[1];
    const ratingVotes = (ratingBlock.match(/class="votes"[^>]*>\(?(?:<[^>]*>)?(\d+)/) || [])[1];

    return {
      url,
      id,
      type,
      category: categoryFromPath(new URL(url).pathname),
      name: names[0] || '',
      names,
      origName: origNames[origNames.length - 1] || null,
      origNames,
      description: text(inner(html, 'b-post__description_text') || ''),
      thumbnail: attr((cover.match(/<img\b[^>]*>/) || [])[0], 'src'),
      thumbnailHQ: attr((cover.match(/<a\b[^>]*>/) || [])[0], 'href'),
      releaseYear: year ? Number(year) : null,
      info: this.parseInfo(infoTable),
      rating: ratingValue ? { value: Number(ratingValue), votes: Number(ratingVotes) || 0 } : null,
      // Видео, закрытое правообладателем в регионе зрителя: сайт показывает вместо плеера
      // «К сожалению, это видео не доступно в вашем регионе», а get_cdn_series отдаёт url: false.
      restricted: /class="b-player__restricted__block_message"/.test(html) ? 'Видео не доступно в вашем регионе' : null,
      translators: this.parseTranslators(html, infoTable, type),
      otherParts: this.parseOtherParts(html, url),
    };
  }

  // Таблица «Дата выхода / Страна / Жанр / ...» как { 'Жанр': 'Фантастика, Боевик', ... }.
  parseInfo(infoTable) {
    const out = {};
    for (const [, row] of infoTable.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => text(m[1]));
      if (tds.length === 2 && tds[0]) out[tds[0].replace(/:$/, '')] = tds[1].replace(/\s+/g, ' ');
    }
    return out;
  }

  parseTranslators(html, infoTable, type) {
    const list = [];
    const block = (html.match(/id="translators-list"[\s\S]*?<\/ul>/) || [''])[0];
    // У одной озвучки бывает две версии с одним id: обычная и режиссёрская (data-director="1"), это разные видео.
    // Флаги camrip/ads/director сайт передаёт в get_movie; без is_director=1 режиссёрская-only озвучка
    // отвечает «Время сессии истекло», а у остальных приходит обычная версия вместо режиссёрской.
    const same = (a, b) => a.id === b.id && a.camrip === b.camrip && a.ads === b.ads && a.director === b.director;
    for (const [li] of block.matchAll(/<li\b[\s\S]*?<\/li>/g)) {
      const tag = li.match(/<[^>]*data-translator_id="[^"]*"[^>]*>/)?.[0];
      const t = {
        id: Number(attr(tag, 'data-translator_id')),
        camrip: attr(tag, 'data-camrip') === '1',
        ads: attr(tag, 'data-ads') === '1',
        director: attr(tag, 'data-director') === '1',
      };
      if (!t.id || list.some((x) => same(x, t))) continue; // на странице список продублирован
      let name = text(li);
      const lang = attr((li.match(/<img\b[^>]*>/) || [])[0], 'title');
      if (lang && !name.includes(lang)) name += ` (${lang})`;
      if (t.director && !/реж/i.test(name)) name += ' (реж. версия)';
      list.push({ ...t, name, premium: /b-prem_translator/.test(li) });
    }
    if (!list.length) {
      // Одна озвучка: списка нет, id берём из вызова плеера, название из таблицы информации.
      // Фильм: initCDNMoviesEvents(id, translator, camrip, ads, director, ...); сериал: initCDNSeriesEvents(id, translator, ...).
      const fn = type === 'tv_series' ? 'initCDNSeriesEvents' : 'initCDNMoviesEvents';
      const m = html.match(new RegExp(`sof\\.tv\\.${fn}\\(\\s*\\d+\\s*,\\s*(\\d+)\\s*,\\s*(\\w+)\\s*,\\s*(\\w+)\\s*,\\s*(\\w+)`));
      const row = [...infoTable.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].find((r) => /переводе/.test(r[1]));
      const name = row ? text([...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].pop()?.[1]) : null;
      const flag = (v) => type !== 'tv_series' && (v === '1' || v === 'true');
      if (m) list.push({ id: Number(m[1]), camrip: flag(m[2]), ads: flag(m[3]), director: flag(m[4]), name: name || 'Оригинал', premium: false });
    }
    return sortTranslators(list, this.translatorsPriority, this.translatorsNonPriority);
  }

  parseOtherParts(html, url) {
    return chunks(html, 'b-post__partcontent_item').map((c) => {
      const head = c.match(/^<[^>]*>/)[0];
      const current = /\bcurrent\b/.test(attr(head, 'class') || '');
      const title = text((c.match(/class="td title"[^>]*>([\s\S]*?)<\/div>/) || [])[1]);
      const year = text((c.match(/class="td year"[^>]*>([^<]*)/) || [])[1]);
      return { title, year, url: current ? url : attr(head, 'data-url'), current };
    });
  }

  // --- Сериалы ---

  // Сезоны и серии для одной озвучки: { seasons: [{ season, title }], episodes: { [season]: [{ episode, title }] } }.
  async getEpisodes(id, translatorId) {
    const { data } = await this.ajax('/ajax/get_cdn_series/', { id, translator_id: translatorId, action: 'get_episodes' });
    if (!data.success) throw new FetchFailed(data.message || 'HDRezka: не удалось получить список серий');
    const seasons = [...String(data.seasons || '').matchAll(/<li\b[^>]*data-tab_id="(\d+)"[^>]*>([\s\S]*?)<\/li>/g)]
      .map(([, s, t]) => ({ season: Number(s), title: text(t) }));
    const episodes = {};
    for (const [, tag, body] of String(data.episodes || '').matchAll(/<li\b([^>]*class="b-simple_episode__item[^>]*)>([\s\S]*?)<\/li>/g)) {
      const s = Number(attr(tag, 'data-season_id'));
      (episodes[s] ||= []).push({ episode: Number(attr(tag, 'data-episode_id')), title: text(body) });
    }
    if (!seasons.length) for (const s of Object.keys(episodes)) seasons.push({ season: Number(s), title: `Сезон ${s}` });
    return { seasons, episodes };
  }

  // Аналог seriesInfo: серии по всем озвучкам (по запросу на каждую — медленно, используйте getEpisodes где можно).
  async seriesInfo(info) {
    const out = [];
    for (const tr of info.translators) {
      try {
        out.push({ translator: tr, ...(await this.getEpisodes(info.id, tr.id)) });
      } catch { /* у озвучки нет серий */ }
    }
    return out;
  }

  // --- Ссылки на видео ---

  // Фильм: getStream({ id, translatorId, camrip, ads, director }) — флаги из translators;
  // серия: getStream({ id, translatorId, season, episode }).
  async getStream({ id, translatorId, season, episode, camrip = false, ads = false, director = false }) {
    const flag = (v) => (v ? 1 : 0);
    const form = season && episode
      ? { id, translator_id: translatorId, season, episode, action: 'get_stream' }
      : { id, translator_id: translatorId, is_camrip: flag(camrip), is_ads: flag(ads), is_director: flag(director), action: 'get_movie' };
    const { data } = await this.ajax('/ajax/get_cdn_series/', form);
    if (data.success && data.url === false && !data.message) throw new FetchFailed('HDRezka: видео не доступно в вашем регионе');
    if (!data.success || !data.url) throw new FetchFailed(data.message ? `HDRezka: ${data.message}` : undefined);
    return parseStream(data, { id: Number(id), translatorId: Number(translatorId), director: Boolean(director), season: season ? Number(season) : null, episode: episode ? Number(episode) : null });
  }
}

module.exports = {
  HdRezka,
  HdRezkaError,
  LoginRequiredError,
  LoginFailed,
  CaptchaError,
  FetchFailed,
  clearTrash,
  sortTranslators,
  pickVideo,
  qualityRank,
};
