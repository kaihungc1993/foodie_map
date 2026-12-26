/* Foodie Map — static site. All data is pre-baked at build time; the only
   network calls made from the browser are the Google Maps JS bundle and, when
   you save a note, the GitHub Contents API. */

const S = {
  config: null,
  restaurants: [],
  notes: {},          // committed notes, as loaded from notes.json
  drafts: {},         // unsaved edits, mirrored to localStorage
  markers: new Map(),
  byId: new Map(),       // id -> restaurant, so hot loops never scan the array
  onMap: new Map(),      // id -> currently attached, to avoid redundant setMap
  dirtyIcons: new Set(), // markers needing a repaint once they are on screen
  labels: null,
  map: null,
  selected: null,
  accounts: [],       // per-reviewer scale, from restaurants.json
  source: null,       // single account, or ALL for a combined scale
  sources: new Set(), // empty means all accounts
  view: new Map(),    // active reviewer summary by venue
  filters: { preset: null, excluded: new Set(), minPR: null, upperPrice: false, q: '', tiers: new Set(), cats: new Set(), budgets: new Set(),
             currency: 'TWD', meals: new Set(), showClosed: false, recommendations: 0 },
};

const BUDGET_STOPS = {
  TWD: [0, 500, 1000, 1500, 2000, 3000, 6000, 8000],
  JPY: [0, 1000, 3000, 5000, 10000, 20000, 30000, 50000],
  USD: [0, 20, 40, 60, 100, 150, 200, 300],
  HKD: [0, 100, 200, 400, 600, 800, 1500, 2000],
  KRW: [0, 10000, 20000, 40000, 60000, 100000, 200000, 300000],
};
const CURRENCY_LABELS = { TWD: 'NT$', JPY: 'JP¥', USD: 'US$', HKD: 'HK$', KRW: '₩' };
const LOCAL_PREVIEW = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

const DRAFT_KEY = 'foodiemap.drafts';
const TOKEN_KEY = 'foodiemap.ghtoken';
const SOURCE_KEY = 'foodiemap.source';
const $ = (id) => document.getElementById(id);

/* ---------- helpers ---------- */

// Raw reviewer tiers and cross-reviewer percentiles share the same colour ramp.
const TIER_RAMP = ['--r-low', '--r43', '--r44', '--r45'];

function accountMeta(username) {
  const who = username || S.source;
  if (who === ALL) return S.combinedMeta;
  return S.accounts.find((a) => a.username === who) || null;
}

const ALL = '__all__';   // the combined view: every reviewer's restaurants at once

const VERY_GOOD_PR = 75;
const COMBINED_CUTS = [25, 50, VERY_GOOD_PR, 90];
const COMBINED_TIERS = COMBINED_CUTS.length + 1;

function reviewOf(r) {
  return S.view.get(r.id);
}

function scoreText(rev) {
  if (rev?.rating == null) return rev?.pendingCount ? '待校準' : '未評分';
  return S.source === ALL ? 'PR ' + rev.rating : rawRating(rev.rating, S.source);
}

// Recompute only when the selected authors change. Every display and filter
// reads the same tier, price and PR, including venues with no numeric rating.
function rebuildView() {
  S.view.clear();
  let pending = false;
  S.source = S.sources.size === 1 ? [...S.sources][0] : ALL;
  for (const r of S.restaurants) {
    if (S.source !== ALL) {
      const rev = r.reviews[S.source];
      if (rev) S.view.set(r.id, rev.rating_derived ? { ...rev, rating: null, tier: null } : rev);
      continue;
    }
    const authors = Object.keys(r.reviews).filter(name => !S.sources.size || S.sources.has(name));
    const reviews = authors.map(name => r.reviews[name]);
    if (!reviews.length) continue;
    const rated = reviews.filter(v => v.pr != null && !v.rating_derived);
    const pendingCount = reviews.filter(v => v.rating != null && !v.rating_derived && v.pr == null).length;
    if (pendingCount) pending = true;
    let pr = r.map_pr;
    if (S.sources.size || pr === undefined) {
      pr = rated.length ? rated.reduce((sum, v) => sum + v.pr, 0) / rated.length : null;
    }
    const ordered = reviews.sort((a, b) => (b.last_visit || '').localeCompare(a.last_visit || ''));
    const price = ordered.find(v => v.price_min != null);
    S.view.set(r.id, {
      rating: pr == null ? null : Math.floor(pr),
      tier: pr == null ? null : COMBINED_CUTS.filter(c => pr >= c).length,
      last_visit: ordered[0].last_visit,
      price_min: price?.price_min,
      price_max: price?.price_max,
      currency: price?.currency || r.currency,
      reviewCount: reviews.length,
      soleAuthor: authors.length === 1 ? authors[0] : null,
      ratedCount: rated.length,
      pendingCount,
    });
  }
  S.combinedMeta = {
    username: ALL, label: '全部', restaurant_count: S.view.size,
    cuts: COMBINED_CUTS, labels: ['較低', '普通', '不錯', '很好', '愛店'],
    hints: ['綜合 PR 為各博主評分百分位的平均。',
      ...(pending ? ['未評分含待校準的原分，兩者都不計入 PR。'] : [])],
  };
}

function tierCount(username) {
  const who = username || S.source;
  if (who === ALL) return COMBINED_TIERS;
  const meta = S.accounts.find((a) => a.username === who);
  return meta ? (meta.cuts || []).length + 1 : 1;
}

/* Colour for tier `i` of `n`: the bottom always recedes to grey, the top is
   always the star, and any middle tiers walk up the blue ramp. */
function tierVar(i, n) {
  if (i == null) return '--r-none';
  if (i >= n - 1) return '--r-star';
  if (i === 0) return '--r-low';
  const mid = TIER_RAMP.slice(1);
  return mid[Math.min(mid.length - 1, i - 1)] || '--r44';
}

const cssVar = (name) =>
  getComputedStyle(document.body).getPropertyValue(name).trim() || '#9a958c';

function tierOf(r) {
  if (Sweet.active) return Sweet.tier(r);
  return reviewOf(r)?.tier ?? null;
}

const ratingClass = r => {
  const t = tierOf(r);
  const n = tierCount();
  if (t == null) return 't-none';
  return t >= n - 1 ? 't-star' : t === 0 ? 't-low' : `t-mid${t}`;
};
const ratingColor = r => cssVar(tierVar(tierOf(r), tierCount()));

// For a bare number — a post row, or the other reviewer's score in the panel.
function tierForRating(rating, username) {
  const meta = accountMeta(username);
  if (rating == null || !meta?.cuts?.length) return null;
  return (meta.cuts || []).reduce((t, c) => t + (rating >= c ? 1 : 0), 0);
}
function ratingClassFor(rating, username) {
  const t = tierForRating(rating, username);
  const n = tierCount(username);
  if (t == null) return 't-none';
  return t >= n - 1 ? 't-star' : t === 0 ? 't-low' : `t-mid${t}`;
}

// Five-point star, outer radius 10, centred on the anchor point.
const STAR_PATH =
  'M0.00,-10.00L2.59,-3.56L9.51,-3.09L4.18,1.36L5.88,8.09' +
  'L0.00,4.40L-5.88,8.09L-4.18,1.36L-9.51,-3.09L-2.59,-3.56Z';

// The Tainan roundup grades Michelin-style, with the rubric printed in the post.
// Kept separate from the 0-5 rating: two stars there is high praise, not a 2.0.
const GUIDE_STAR_TEXT = { 1: '值得駐足', 2: '值得繞道前往', 3: '值得專程造訪' };

function guideStarLabel(r) {
  if (!r.guide_stars) return null;
  return `${'★'.repeat(r.guide_stars)} ${GUIDE_STAR_TEXT[r.guide_stars] || ''}`.trim();
}

function mealLabel(r) {
  if (r.serves_lunch == null) return '營業時間不明';
  if (r.serves_lunch && r.serves_dinner) return '午餐・晚餐';
  if (r.serves_dinner) return '只做晚餐';
  if (r.serves_lunch) return '只做午餐';
  return '午晚餐皆無';
}

function priceLabel(rev, currency) {
  if (rev?.price_min == null) return null;
  const code = rev.currency || currency;
  const unit = CURRENCY_LABELS[code] || (code ? code + ' ' : '');
  const lo = rev.price_min.toLocaleString('en-US');
  const hi = rev.price_max ?? rev.price_min;
  return unit + (hi === rev.price_min ? lo : lo + '–' + hi.toLocaleString('en-US'));
}

function budgetKey(r, rev) {
  const { currency } = S.filters;
  const code = rev.currency || r.currency;
  if (code && code !== currency) return null;
  if (rev.price_min == null) return 'none';
  if (!code) return null;
  // A ceiling includes the exact boundary and uses the high end of a range.
  if (S.filters.upperPrice) {
    const high = rev.price_max ?? rev.price_min;
    return Math.max(0, BUDGET_STOPS[currency].findLastIndex(stop => high > stop));
  }
  const midpoint = (rev.price_min + (rev.price_max ?? rev.price_min)) / 2;
  return BUDGET_STOPS[currency].findLastIndex(stop => midpoint >= stop);
}

const fmtDate = (iso) => (iso ? iso.slice(0, 10) : '');

/* One reviewer scores in tenths, the other in quarter steps. Rounding to one
   decimal turns his 3.75 into 3.8 and collapses two of his tiers into one, so
   the second decimal is kept whenever it carries information. */
const fmtRating = (v) =>
  v == null ? '' : (Math.round(v * 100) % 10 === 0 ? v.toFixed(1) : v.toFixed(2));

function rawRating(value, name) {
  if (value == null) return '';
  const scale = accountMeta(name)?.rating_scale;
  return fmtRating(value) + (scale ? '/' + scale : '');
}

function mapsUrl(r) {
  // place_id gives an exact match; the address is the fallback when geocoding
  // returned coordinates but no id.
  if (r.place_id) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      r.name || '')}&query_place_id=${encodeURIComponent(r.place_id)}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    r.address || r.name || '')}`;
}

const noteText = (id) => (id in S.drafts ? S.drafts[id] : (S.notes[id]?.text ?? ''));
const hasNote = (id) => noteText(id).trim().length > 0;

/* ---------- filtering ---------- */

const tagAliases = {
  '壽司': ['握壽司', '鮨', '寿司', 'sushi'],
  '串燒': ['串串', '烤串'],
  '燒鳥': ['焼き鳥', '焼鳥', 'yakitori'],
  '生蠔': ['生牡蠣', 'raw oyster'],
  '法餐': ['法式料理', 'french cuisine'],
  '粵菜港式': ['粵式', '廣東菜', '粵菜', '港式', 'cantonese'],
  '日本料理': ['日料', '日式料理'],
  '中菜': ['中式', '中華料理'],
  '螃蟹': ['蟹料理'],
  'buffet': ['自助餐'],
  '無菜單料理': ['omakase'],
};

function normalizeSearch(value) {
  return value.normalize('NFKC').toLowerCase().replaceAll('臺', '台').replaceAll('中南飯館', '忠南飯館');
}

function indexRestaurant(r) {
  const tags = new Set([...r.categories, ...(r.tags || [])]);
  for (const [tag, aliases] of Object.entries(tagAliases)) {
    if (aliases.some(alias => tags.has(alias))) tags.add(tag);
  }
  if (tags.has('燒鳥')) tags.add('串燒');
  if (tags.has('粵菜港式') || tags.has('川菜')) tags.add('中菜');
  if (r.rice_refills) tags.add('可續飯');
  r.searchTags = [...tags];
  const terms = r.searchTags.flatMap(tag => [tag, ...(tagAliases[tag] || [])]);
  r.searchText = normalizeSearch([r.name, ...(r.aka || []), r.location_tag, r.address, ...terms].join(' '));
}

const hasCuisine = (r, tags) => tags.some(tag => r.categories.includes(tag));
// Every preset is a recipe for the same controls available in manual mode.
const presets = {
  date: { label: '精緻約會', max: 6000, pr: VERY_GOOD_PR, cats: ['fine dining'] },
  casual: { label: '千元好店', max: 1000, pr: 50, exclude: ['純甜點咖啡店'] },
  tea: {
    label: '下午茶', pr: 30, cats: ['咖啡廳', '甜點', '冰品'],
    exclude: ['精緻餐', '無菜單', '正餐為主'],
  },
  family: {
    label: '家庭四人', max: 1500,
    cats: ['台菜', '中菜', '川菜', '粵菜港式', '熱炒', '火鍋', '燒肉', 'buffet', '可續飯'],
    exclude: ['精緻餐', '無菜單', '固定套餐', '個人簡餐', '壽司', '咖啡廳', '燒鳥'],
  },
};
const exclusions = {
  '精緻餐': r => hasCuisine(r, ['fine dining']),
  '無菜單': r => hasCuisine(r, ['無菜單料理']) || /omakase|無菜單|懷石/i.test(r.name),
  '固定套餐': r => r.fixed_menu || /套餐限定/.test(r.name),
  '個人簡餐': r => hasCuisine(r, ['拉麵', '丼飯定食']) ||
    (hasCuisine(r, ['小吃']) && !hasCuisine(r, ['熱炒', '火鍋', 'buffet']) && !r.rice_refills),
  '燒鳥': r => r.searchTags.includes('燒鳥') || /焼とり|燒鳥|焼き?鳥/.test(r.name),
  '純甜點咖啡店': dessertOnly,
  '正餐為主': r => !hasCuisine(r, ['咖啡廳']) && !dessertOnly(r),
};
function exclusionKey(tag) {
  return { 'fine dining': '精緻餐', '無菜單料理': '無菜單' }[tag] || tag;
}

function renderExclusions() {
  const box = $('excluded');
  box.replaceChildren();
  for (const tag of S.filters.excluded) {
    const button = el('button', null, '排除 ' + tag + ' ×');
    button.type = 'button';
    button.setAttribute('aria-label', '取消排除' + tag);
    button.addEventListener('click', () => {
      S.filters.excluded.delete(tag);
      renderExclusions();
      applyFilters();
    });
    box.append(button);
  }
  for (const option of $('exclude').options) option.disabled = S.filters.excluded.has(option.value);
}
function dessertOnly(r) {
  return hasCuisine(r, ['咖啡廳', '甜點', '冰品', '麵包烘焙']) &&
    r.categories.every(c => ['咖啡廳', '甜點', '冰品', '麵包烘焙', '米其林', '早午餐'].includes(c));
}

function setMinimumPR(pr) {
  const f = S.filters;
  f.minPR = pr;
  f.tiers = new Set(liveTiers().filter(k => pr == null || S.source !== ALL ||
    (k !== 'none' && (COMBINED_CUTS[Number(k)] ?? 101) > pr)));
  syncTierButtons();
}

function setPreset(key) {
  const f = S.filters;
  const preset = presets[key];
  f.preset = key;
  f.excluded = new Set(preset?.exclude || []);
  renderExclusions();
  for (const b of $('presets').children) {
    b.setAttribute('aria-pressed', String(b.dataset.key === key));
  }
  $('preset-reset').hidden = !key;
  f.cats = new Set(preset?.cats || []);
  for (const b of document.querySelectorAll('.cat')) {
    b.setAttribute('aria-pressed', String(f.cats.has(b.dataset.category)));
  }
  updateCatCount();
  f.upperPrice = !!preset?.max;
  f.budgets.clear();
  if (preset?.max) {
    f.currency = $('currency').value = 'TWD';
    BUDGET_STOPS.TWD.forEach((stop, i) => {
      if (stop < preset.max) f.budgets.add(i);
    });
  }
  renderBudgets();
  setMinimumPR(preset?.pr ?? null);
}

function syncPresetNote() {
  const f = S.filters;
  const parts = [];
  if (f.preset) {
    const indices = [...f.budgets].sort((a, b) => a - b);
    const stops = BUDGET_STOPS[f.currency];
    if (!indices.length) parts.push('不限預算');
    else if (indices.every((v, i) => v === i) && stops[indices.length]) {
      const amount = CURRENCY_LABELS[f.currency] + stops[indices.length].toLocaleString('en-US');
      parts.push(f.upperPrice ? '人均 ' + amount + ' 內' : '人均中點低於 ' + amount);
    } else parts.push('預算已選 ' + indices.length + ' 個區間');
    if (f.cats.size) parts.push(f.cats.size === 1 ? [...f.cats][0] : '已選 ' + f.cats.size + ' 類');
    if (f.minPR != null) parts.push('PR ≥ ' + f.minPR);
    else if (f.tiers.size < liveTiers().length) parts.push('評分已自訂');
    if (f.excluded.size) parts.push('排除 ' + f.excluded.size + ' 類');
    if (f.cats.has('可續飯')) parts.push('可續飯優先');
  }
  $('preset-note').textContent = parts.join(' · ');
}

function visible() {
  if (Sweet.active) return Sweet.visible();
  const { q, tiers, cats, budgets, recommendations } = S.filters;
  const terms = normalizeSearch(q.trim()).split(/\s+/).filter(Boolean);
  return S.restaurants.filter((r) => {
    const rev = reviewOf(r);

    if (!rev || (r.recommendation_count ?? 0) < recommendations) return false;
    const pr = S.source === ALL ? rev.rating : rev.pr;
    if (S.filters.minPR != null && (pr == null || pr < S.filters.minPR)) return false;
    for (const tag of S.filters.excluded) {
      if (exclusions[tag] ? exclusions[tag](r) : r.searchTags.includes(tag)) return false;
    }
    if (!tiers.has(String(rev.tier ?? 'none'))) return false;
    if (cats.size && !r.searchTags.some(c => cats.has(c))) return false;
    if (!S.filters.showClosed && r.business_status === 'CLOSED_PERMANENTLY') return false;

    // Meal filters are AND: picking both asks for somewhere open at both sittings.
    // Places whose hours Google does not know cannot satisfy either.
    for (const meal of S.filters.meals) {
      const flag = meal === 'lunch' ? r.serves_lunch : r.serves_dinner;
      if (flag !== true) return false;
    }

    if (budgets.size && !budgets.has(budgetKey(r, rev))) return false;
    return terms.every(term => r.searchText.includes(term));
  });
}

function applyFilters() {
  Launch.persist();
  if (!Sweet.active) syncPresetNote();
  const rows = visible();
  if (!Sweet.active && S.filters.cats.has('可續飯')) {
    rows.sort((a, b) => Number(!!b.rice_refills) - Number(!!a.rice_refills) ||
      (b.map_pr ?? -1) - (a.map_pr ?? -1));
  }
  const shown = new Set(rows.map((r) => r.id));

  /* Only the markers that actually changed state are touched. setMap on all 705
     costs ~270ms on a mid-range phone, and it was running on every keystroke in
     the search box; most filter changes flip a handful of pins. */
  for (const [id, marker] of S.markers) {
    const on = shown.has(id);
    if (on === S.onMap.get(id)) continue;
    if (on && S.dirtyIcons.has(id)) refreshMarker(id);
    marker.setMap(on ? S.map : null);
    S.onMap.set(id, on);
  }
  // A marker that stayed visible across a source switch still needs repainting.
  if (S.dirtyIcons.size) {
    for (const id of [...S.dirtyIcons]) if (S.onMap.get(id)) refreshMarker(id);
  }
  syncLabels();
  hideCard();
  if (Sweet.active) return Sweet.results(rows);
  renderStat(rows.length);
  renderResults(rows);
}

// Results outside the viewport or awaiting geocoding remain accessible.
// Only build the visible page, even when thousands of venues match.
function renderResults(rows) {
  const results = $('search-results');
  results.replaceChildren();
  const searching = !!S.filters.q.trim();
  if (S.filters.preset && !searching) return;
  const pageSize = 20;
  let cursor = 0;
  const more = el('button', 'linkish');
  more.type = 'button';
  const addPage = size => {
    more.remove();
    for (const r of rows.slice(cursor, cursor + size)) {
      const hit = el('button', 'search-hit');
      const name = (r.name || '未命名') + (r.lat == null ? '（未定位）' : '');
      const rice = S.filters.cats.has('可續飯') && r.rice_refills ? ' · 可續飯' : '';
      hit.append(el('span', null, name + rice), el('small', null, scoreText(reviewOf(r))));
      hit.addEventListener('click', () => select(r.id, true));
      results.append(hit);
      cursor++;
    }
    if (cursor < rows.length) {
      more.textContent = cursor ? '更多結果（還有 ' + (rows.length - cursor) + ' 間）' : '查看餐廳清單';
      results.append(more);
    }
  };
  more.addEventListener('click', () => addPage(pageSize));
  addPage(searching ? 5 : 0);
}

/* Repaint one marker for the current reviewer. Deferred until the marker is on
   screen: switching source used to setIcon on all 705 at once, which is 100ms of
   blocked main thread for pins the viewer cannot see. */
function refreshMarker(id) {
  const m = S.markers.get(id);
  const r = S.byId.get(id);
  if (!m || !r) return;
  m.setIcon(markerIcon(r));
  m.setTitle(markerTitle(r));
  m.setZIndex(Sweet.active ? Sweet.priority(r) : null);
  S.dirtyIcons.delete(id);
}

/* ---------- header stat ---------- */

function renderStat(shownCount) {
  const meta = accountMeta();
  const total = meta ? meta.restaurant_count : S.restaurants.length;
  const box = $('stat');
  box.textContent = '';
  if (shownCount === total) {
    box.append(document.createTextNode(`目前有 ${total} 間餐廳`));
    return;
  }
  if (shownCount === 0) {
    // An empty map with no explanation reads as breakage. Name the cause and
    // offer the way out.
    box.append(el('span', 'empty', '沒有符合的餐廳'));
    const why = activeFilterNames();
    if (why.length) box.append(el('span', 'dim', `（${why.join('、')}）`));
    const reset = el('button', 'linkish', '清除所有篩選');
    reset.type = 'button';
    reset.addEventListener('click', resetAllFilters);
    box.append(reset);
    return;
  }
  box.append(document.createTextNode(`符合 ${shownCount} 間`));
  box.append(el('span', 'dim', ` / 共 ${total} 間`));
}

function activeFilterNames() {
  const f = S.filters;
  const names = [];
  if (f.preset) names.push(presets[f.preset].label);
  if (f.q.trim()) names.push('搜尋');
  if (f.tiers.size < liveTiers().length) names.push('評分');
  if (f.budgets.size) names.push('預算');
  if (f.recommendations) names.push('推薦人數');
  if (f.meals.size) names.push('用餐時段');
  if (f.cats.size || f.excluded.size) names.push('分類');
  return names;
}

function resetAllFilters() {
  setPreset(null);
  const f = S.filters;
  f.q = '';
  $('search').value = '';
  liveTiers().forEach((k) => f.tiers.add(k));
  syncTierButtons();
  f.cats.clear();
  document.querySelectorAll('.cat').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  updateCatCount();
  f.meals.clear();
  document.querySelectorAll('.meal').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  $('meal-note').textContent = '';
  f.showClosed = false;
  $('show-closed').checked = false;
  f.budgets.clear();
  f.recommendations = 0;
  S.sources.clear();
  updateSources();
}

/* ---------- lazily-loaded post detail ---------- */

/* Full captions and dish lists are ~63% of the data and are only read when a
   detail panel opens, so they live in their own file and are fetched the first
   time one is needed rather than on first paint. */
let postsPromise = null;
function loadPosts() {
  if (!postsPromise) {
    postsPromise = fetch('data/posts.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  }
  return postsPromise;
}

async function hydratePosts(r) {
  if (r._hydrated) return true;
  const heavy = await loadPosts();
  for (const p of r.posts) Object.assign(p, heavy[p.id] || {});
  r._hydrated = true;
  return true;
}

/* ---------- detail panel ---------- */

function select(id, pan) {
  hideCard();
  S.selected = id;
  const r = S.byId.get(id) || S.restaurants.find((x) => x.id === id);
  if (!r) return;
  const u = new URL(location.href);
  u.searchParams.set('r', id);
  history.replaceState(null, '', u);
  renderDetail(r);
  if (pan && S.map && r.lat != null) {
    S.map.panTo({ lat: r.lat, lng: r.lng });
    if (S.map.getZoom() < 15) S.map.setZoom(16);
  }
}

function closeDetail() {
  S.selected = null;
  const u = new URL(location.href);
  u.searchParams.delete('r');
  history.replaceState(null, '', u);
  $('detail').hidden = true;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function renderDetail(r) {
  // Draw with what is already loaded, then redraw once the captions and dish
  // lists arrive — the panel should never wait on a fetch to appear.
  if (!r._hydrated) {
    hydratePosts(r).then(() => {
      if (S.selected === r.id) renderDetail(r);
    });
  }
  const d = $('detail');
  d.hidden = false;
  d.scrollTop = 0;
  d.textContent = '';

  const close = el('button', 'close', '×');
  close.setAttribute('aria-label', '關閉');
  close.addEventListener('click', closeDetail);
  d.append(close, el('h2', null, r.name || '(無店名)'));
  if (r.business_status === 'CLOSED_PERMANENTLY') {
    d.append(el('p', 'closed-banner', 'Google 標示這家店已歇業。貼文保留下來作為紀錄。'));
  }
  if (r.business_status === 'CLOSED_TEMPORARILY') d.append(el('p', 'closed-banner', '暫時停業'));
  if (r.from_roundup) {
    d.append(el('p', 'badge',
      '這家餐廳曾出現在合輯貼文中。'));
  }
  if (r.aka && r.aka.length) {
    d.append(el('p', 'aka', `原名 ${r.aka.join('、')}`));
  }
  if (!Sweet.active) {
    const rev = reviewOf(r) || {};
    if (rev.tagline) d.append(el('p', 'tagline', rev.tagline));

    const stats = el('div', 'stats');
    const stat = (label, value) => {
      const s = el('div', 'stat');
      s.append(el('b', null, label), document.createTextNode(value));
      return s;
    };
    stats.append(
      stat(S.source === ALL ? '綜合評分' : accountMeta().label, scoreText(rev)),
      ...(S.source === ALL ? [stat('參與評分', rev.ratedCount + ' 位')]
        : [stat('造訪次數', rev.visits == null ? '—' : rev.visits + ' 次')]),
      ...(rev.pendingCount ? [stat('待校準', rev.pendingCount + ' 位')] : []),
      stat('全部博主推薦', (r.recommendation_count || 0) + ' 位'),
      stat('人均預算', priceLabel(rev, r.currency) || '—'),
      stat('最近一次', fmtDate(rev.last_visit) || '—'),
      stat('用餐時段', mealLabel(r)),
      ...(guideStarLabel(r) ? [stat('合輯評級', guideStarLabel(r))] : []),
      stat('每週公休', r.closed_days == null ? '—'
           : r.closed_days === 0 ? '無' : `${r.closed_days} 天`),
    );
    d.append(stats);
  } else Sweet.detail(r, d);

  const detailTags = Sweet.active ? r.sweetTags : r.searchTags;
  if (detailTags.length) {
    const chips = el('div', 'chips');
    detailTags.forEach((c) => chips.append(el('span', 'chip', c)));
    d.append(chips);
  }

  d.append(el('div', 'addr', r.address || '（尚未取得地址）'));
  // One reviewer writes the phone number into his captions; Google's phone field
  // is an Enterprise-tier lookup we do not make, so this is the only source.
  const phone = r.posts.map((p) => (p.extras || {}).phone).find(Boolean)
    || Object.values(r.reviews || {}).map((v) => (v.extras || {}).phone).find(Boolean);
  if (phone) {
    const row = el('div', 'addr');
    const link = el('a', null, phone);
    link.href = `tel:${phone.replace(/[^\d+]/g, '')}`;
    row.append(link);
    d.append(row);
  }
  const row = el('div', 'btn-row');
  const gm = el('a', 'primary', '在 Google 地圖開啟');
  gm.href = mapsUrl(r);
  gm.target = '_blank';
  gm.rel = 'noopener';
  if (!Sweet.active || r.lat != null) row.append(gm);
  if (r.posts[0]?.url) {
    const ig = el('a', 'ghost', '最新貼文');
    ig.href = r.posts[0].url;
    ig.target = '_blank';
    ig.rel = 'noopener';
    row.append(ig);
  }
  d.append(row);

  if (!Sweet.active) {
    const table = el('table', 'review-table');
    table.append(el('caption', null, '全部食記 · ' + Object.keys(r.reviews).length + ' 位博主'));
    const headers = el('tr');
    for (const title of ['博主', '原分', 'PR', '推薦', '人均']) {
      const cell = el('th', null, title);
      cell.scope = 'col';
      headers.append(cell);
    }
    table.append(headers);
    for (const [name, v] of Object.entries(r.reviews)) {
      const tr = el('tr');
      const author = el('th');
      author.scope = 'row';
      const link = el('a', null, accountMeta(name)?.label || name);
      link.href = accountMeta(name)?.url || 'https://www.instagram.com/' + encodeURIComponent(name) + '/';
      link.target = '_blank';
      link.rel = 'noopener';
      link.title = '@' + name;
      author.append(link);
      const recommendation = v.recommendation_source === 'percentile' ? '高分'
        : v.recommendation == null ? '—' : v.recommendation ? '明推' : '不推';
      const raw = v.rating_derived ? null : v.rating;
      const pr = v.pr == null ? (raw == null ? '—' : '待校準') : String(Math.floor(v.pr));
      tr.append(author, el('td', null, rawRating(raw, name) || '—'),
        el('td', null, pr),
        el('td', null, recommendation), el('td', null, priceLabel(v, r.currency) || '—'));
      table.append(tr);
    }
    d.append(table);
  }

  /* --- personal note --- */
  d.append(el('div', 'section-title', '我的筆記'));
  const ta = el('textarea');
  ta.id = 'note';
  ta.value = noteText(r.id);
  ta.placeholder = '想點什麼、跟誰去、訂位電話…';
  d.append(ta);

  const nrow = el('div', 'btn-row');
  const save = el('button', 'primary', '儲存筆記');
  const status = el('span', null, '');
  status.id = 'note-status';
  nrow.append(save, status);
  d.append(nrow);

  ta.addEventListener('input', () => {
    S.drafts[r.id] = ta.value;
    localStorage.setItem(DRAFT_KEY, JSON.stringify(S.drafts));
    status.className = '';
    status.textContent = LOCAL_PREVIEW ? '已暫存於此瀏覽器' : '尚未儲存';
  });
  if (LOCAL_PREVIEW) {
    save.hidden = true;
    status.textContent = '預覽模式，筆記僅保存在此瀏覽器。';
  } else {
    save.addEventListener('click', () => saveNote(r.id, ta.value, save, status));
  }

  if (S.notes[r.id]?.updated) {
    d.append(el('div', 'post-date', `上次儲存 ${fmtDate(S.notes[r.id].updated)}`));
  }

  if (!r.posts.length) return;
  /* --- posts --- */
  d.append(el('div', 'section-title', `貼文（${r.posts.length}）`));
  for (const p of r.posts) {
    const box = el('div', 'post');
    const head = el('div', 'post-head');
    const left = el('span', 'post-date', fmtDate(p.timestamp));
    if ((r.accounts || []).length > 1 && p.source_account) {
      const meta = accountMeta(p.source_account);
      left.append(el('span', 'post-who', `　@${meta ? meta.label : p.source_account}`));
    }
    const right = el('span', `score ${ratingClassFor(p.rating, p.source_account)}`,
      p.rating == null ? '' : `${rawRating(p.rating, p.source_account)}${p.visits ? ` · ${p.visits}訪` : ''}`);
    head.append(left);
    if (!Sweet.active) head.append(right);
    box.append(head);

    if (p.roundup) {
      box.append(el('div', 'post-roundup',
        `合輯：${p.roundup_title || ''}${p.visits ? ` · ${p.visits}訪` : ''}`));
    }
    if (p.tagline) box.append(el('p', 'post-tagline', p.tagline));

    if (p.dishes?.length) {
      const ul = el('ul', 'dishes');
      for (const dish of p.dishes) {
        const li = el('li', dish.favourite ? 'fav' : null, dish.name);
        ul.append(li);
      }
      box.append(ul);
    }

    if (p.caption) {
      const det = el('details');
      // A roundup caption covers several restaurants, so say so before opening it.
      det.append(el('summary', null, p.roundup ? '完整合輯貼文（含其他餐廳）' : '完整貼文內容'));
      det.append(el('p', 'caption', p.caption));
      box.append(det);
    }

    if (p.url) {
      const a = el('a', null, 'Instagram 原文 ↗');
      a.href = p.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.style.fontSize = '12.5px';
      box.append(a);
    }
    d.append(box);
  }
}

/* ---------- notes: commit to GitHub ---------- */

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

function askToken() {
  const { owner, name } = S.config.repo;
  $('token-repo').textContent = `${owner}/${name}`;
  $('token-modal').hidden = false;
  $('token-input').value = '';
  $('token-input').focus();
  return new Promise((resolve) => {
    const done = (val) => {
      $('token-modal').hidden = true;
      $('token-save').onclick = null;
      $('token-cancel').onclick = null;
      resolve(val);
    };
    $('token-save').onclick = () => {
      const v = $('token-input').value.trim();
      if (!v) return;
      localStorage.setItem(TOKEN_KEY, v);
      done(v);
    };
    $('token-cancel').onclick = () => done('');
  });
}

async function gh(path, token, options = {}) {
  const { owner, name } = S.config.repo;
  const res = await fetch(`https://api.github.com/repos/${owner}/${name}/contents/${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  return res;
}

async function saveNote(id, text, btn, status) {
  let token = getToken();
  if (!token) token = await askToken();
  if (!token) return;

  const { notesPath, branch } = S.config.repo;
  btn.disabled = true;
  status.className = '';
  status.textContent = '儲存中…';

  try {
    // Re-read before writing: another device may have saved a note since this
    // page loaded, and a blind PUT would drop it.
    const cur = await gh(notesPath, token);
    let sha, remote = {};
    if (cur.status === 200) {
      const j = await cur.json();
      sha = j.sha;
      remote = JSON.parse(b64decode(j.content) || '{}');
    } else if (cur.status !== 404) {
      throw new Error(`讀取 notes.json 失敗（${cur.status}）`);
    }

    const trimmed = text.trim();
    if (trimmed) {
      remote[id] = { text: trimmed, updated: new Date().toISOString() };
    } else {
      delete remote[id];
    }

    const body = {
      message: `notes: update ${id}`,
      content: b64encode(JSON.stringify(remote, null, 2) + '\n'),
      branch,
      ...(sha ? { sha } : {}),
    };
    const put = await gh(notesPath, token, { method: 'PUT', body: JSON.stringify(body) });

    if (put.status === 401 || put.status === 403) {
      localStorage.removeItem(TOKEN_KEY);
      throw new Error('Token 無效或權限不足，已清除，請重新輸入');
    }
    if (put.status === 409) throw new Error('版本衝突，請再按一次儲存');
    if (!put.ok) throw new Error(`儲存失敗（${put.status}）`);

    S.notes = remote;
    delete S.drafts[id];
    localStorage.setItem(DRAFT_KEY, JSON.stringify(S.drafts));
    status.textContent = '已儲存到 GitHub';
  } catch (err) {
    status.className = 'err';
    status.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

/* ---------- hover card ---------- */

const CARD_W = 268, CARD_GAP = 16;

function showCard(r, ev) {
  const box = $('hovercard');
  box.textContent = '';

  if (Sweet.active) {
    Sweet.card(r, box);
    box.hidden = false;
    return moveCard(ev);
  }
  const top = el('div', 'hc-top');
  top.append(el('h4', null, r.name || '(無店名)'));
  const rev = reviewOf(r) || {};
  const score = el('span', `hc-score ${ratingClass(r)}`);
  score.append(document.createTextNode(scoreText(rev)));
  if (rev.visits != null) score.append(el('span', 'hc-visits', ` / ${rev.visits}訪`));
  top.append(score);
  box.append(top);

  const username = S.source === ALL ? rev.soleAuthor : S.source;
  let author = username ? accountMeta(username)?.label || username : rev.reviewCount + ' 位博主';
  if (S.source !== ALL && rev.pr != null) author += ' · PR ' + Math.floor(rev.pr);
  if (username && rev.pendingCount) {
    author += ' · 原分 ' + rawRating(r.reviews[username].rating, username);
  }
  box.append(el('div', 'hc-who', author + ' · 共 ' + (r.recommendation_count || 0) + ' 位推薦'));
  if (r.business_status === 'CLOSED_TEMPORARILY') box.append(el('div', 'hc-closed', '暫時停業'));
  if (r.business_status === 'CLOSED_PERMANENTLY') {
    box.append(el('div', 'hc-closed', '已歇業'));
  }
  const gs = guideStarLabel(r);
  if (gs) box.append(el('div', 'hc-guide', gs));
  if (r.from_roundup && rev.rating == null && !gs) {
    box.append(el('div', 'hc-badge', '合輯提及 · 無評分'));
  }

  if (r.rice_refills) box.append(el('div', 'hc-badge', '食記提到可續飯'));
  if (rev.tagline) box.append(el('p', 'hc-tagline', rev.tagline));

  const meta = el('div', 'hc-meta');
  const bits = [priceLabel(rev, r.currency), fmtDate(rev.last_visit)].filter(Boolean);
  bits.forEach((b) => meta.append(el('span', null, b)));
  meta.append(el('span', 'hc-meals', mealLabel(r)));
  box.append(meta);

  if (r.searchTags.length) {
    const chips = el('div', 'hc-chips');
    r.searchTags.slice(0, 4).forEach((c) => chips.append(el('span', 'hc-chip', c)));
    box.append(chips);
  }

  if (hasNote(r.id)) box.append(el('div', 'hc-note', '✎ 有筆記'));

  box.hidden = false;
  moveCard(ev);
}

function moveCard(ev) {
  const box = $('hovercard');
  if (box.hidden || !ev) return;
  const h = box.offsetHeight || 130;
  // Flip to the other side of the cursor near the right edge. When the detail
  // panel is open its left edge is the real boundary, not the window's.
  const panel = $('detail');
  const limit = panel.hidden
    ? window.innerWidth - 8
    : panel.getBoundingClientRect().left - 8;
  let x = ev.clientX + CARD_GAP;
  if (x + CARD_W > limit) x = ev.clientX - CARD_W - CARD_GAP;
  let y = ev.clientY + CARD_GAP;
  if (y + h > window.innerHeight - 8) y = ev.clientY - h - CARD_GAP;
  box.style.left = `${Math.max(8, x)}px`;
  box.style.top = `${Math.max(8, y)}px`;
}

function hideCard() {
  $('hovercard').hidden = true;
}

/* ---------- map ---------- */

// Maps creates a separate canvas per Symbol even with optimized enabled.
// Shared PNGs let the raster map batch pins into its tile canvases.
const pinIcons = new Map();

function markerIcon(r) {
  const t = tierOf(r);
  if (pinIcons.has(t)) return pinIcons.get(t);
  const star = Sweet.active ? t === 5 : t != null && t >= tierCount() - 1;
  const low = t == null || t === 0;
  const size = star ? 24 : low ? 12 : 16;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size * 3;
  const ctx = canvas.getContext('2d');
  ctx.scale(3, 3);
  ctx.translate(size / 2, size / 2);
  const path = new Path2D(star ? STAR_PATH : '');
  if (star) ctx.scale(1.07, 1.07);
  else path.arc(0, 0, low ? 4.8 : 6.5, 0, Math.PI * 2);
  ctx.fillStyle = Sweet.active ? Sweet.color(t) : ratingColor(r);
  ctx.globalAlpha = star ? 1 : low ? 0.8 : 0.95;
  ctx.fill(path);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = cssVar('--bg');
  ctx.lineJoin = 'round';
  ctx.lineWidth = star ? 1.5 : 1.8;
  ctx.stroke(path);
  const icon = {
    url: canvas.toDataURL(),
    scaledSize: new google.maps.Size(size, size),
    anchor: new google.maps.Point(size / 2, size / 2),
    labelOrigin: new google.maps.Point(size / 2, size / 2),
  };
  pinIcons.set(t, icon);
  return icon;
}

function markerTitle(r) {
  if (Sweet.active) return r.name + " · " + Sweet.label(r);
  return r.name + ' · ' + scoreText(reviewOf(r));
}

/* A muted basemap. Google's default styling puts a coloured icon on every
   restaurant in Taipei, which is exactly what our own pins have to compete
   with — so desaturate the base, lighten it, and turn off the business POIs
   entirely. Inline `styles` only works on a map with no mapId, which is why we
   don't set one. */
function mapStyles(dark) {
  const base = dark
    ? [
        { elementType: 'geometry', stylers: [{ color: '#22222a' }] },
        { elementType: 'labels.text.fill', stylers: [{ color: '#7f7f8c' }] },
        { elementType: 'labels.text.stroke', stylers: [{ color: '#17171a' }] },
        { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#2c2c35' }] },
        { featureType: 'road.arterial', elementType: 'geometry', stylers: [{ color: '#32323d' }] },
        { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#1b2430' }] },
        { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#1f2620' }] },
      ]
    : [
        { elementType: 'geometry', stylers: [{ saturation: -70 }, { lightness: 35 }] },
        { elementType: 'labels.text.fill', stylers: [{ color: '#9c968c' }] },
        { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }, { weight: 3 }] },
        { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
        { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#e8eef2' }] },
        { featureType: 'landscape', elementType: 'geometry', stylers: [{ color: '#f6f5f2' }] },
      ];

  return base.concat([
    // The main source of visual noise: Google's own restaurant/shop pins.
    { featureType: 'poi.business', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  ]);
}

const LABEL_ZOOM = 14;
const NAME_ZOOM = 16;

// Use container coordinates throughout. Maps can rebase its internal panes
// after a pan without firing another idle event. Track one geographic anchor
// during motion, then measure and resolve collisions only at rest.
function installLabels() {
  const overlay = new google.maps.OverlayView();
  const layer = el('div', 'pin-labels');
  const state = S.labels = { overlay, layer, anchor: null };
  function moveLayer() {
    if (!state.anchor) return;
    const pt = overlay.getProjection()?.fromLatLngToContainerPixel(state.anchor.position);
    if (!pt) return;
    layer.style.transform = `translate3d(${pt.x - state.anchor.x}px,${pt.y - state.anchor.y}px,0)`;
  }
  overlay.onAdd = () => $('map-wrap').append(layer);
  overlay.onRemove = () => layer.remove();
  overlay.draw = moveLayer;
  S.map.addListener('bounds_changed', moveLayer);
  S.map.addListener('zoom_changed', () => {
    state.anchor = null;
    layer.replaceChildren();
  });
  S.map.addListener('idle', syncLabels);
  overlay.setMap(S.map);
}

function syncLabels() {
  if (!S.labels) return;
  const { layer, overlay } = S.labels;
  const zoom = S.map.getZoom();
  const showNames = zoom >= NAME_ZOOM;
  // Reviewers use different scales. Only show numbers for a single source.
  const showScores = !Sweet.active && zoom >= LABEL_ZOOM && S.source !== ALL;
  S.labels.anchor = null;
  layer.style.transform = '';
  layer.replaceChildren();
  if (!showNames && !showScores) return;
  const bounds = S.map.getBounds();
  const projection = overlay.getProjection();
  if (!bounds || !projection) return;

  const position = S.map.getCenter();
  const center = projection.fromLatLngToContainerPixel(position);
  S.labels.anchor = { position, x: center.x, y: center.y };
  const halfWidth = $('map').clientWidth / 2;
  const bottom = center.y + $('map').clientHeight / 2;
  const pins = [];
  const fragment = document.createDocumentFragment();
  for (const [id, marker] of S.markers) {
    if (!S.onMap.get(id) || !bounds.contains(marker.getPosition())) continue;
    const row = S.byId.get(id);
    const { x, y } = projection.fromLatLngToContainerPixel(marker.getPosition());
    const tier = tierOf(row);
    const rating = reviewOf(row)?.rating;
    const radius = marker.getIcon().scaledSize.width / 2;
    const pin = { x, y, radius, priority: Sweet.active ? Sweet.priority(row) : tier ?? -1, rating: showScores ? rating : null };
    if (showScores && rating != null && tier !== 0) {
      pin.score = el('span', 'pin-score', scoreText(reviewOf(row)));
      fragment.append(pin.score);
    }
    if (showNames && row.name) {
      pin.name = el('span', 'pin-name', row.name);
      pin.name.dataset.venue = row.id;
      fragment.append(pin.name);
    }
    pins.push(pin);
  }

  // Batch all text measurements before writing positions. This accounts for
  // CJK, Latin fonts and the actual wrapping of long names on each device.
  layer.append(fragment);
  const sizes = new Map();
  for (const node of layer.children) {
    sizes.set(node, { w: node.offsetWidth, h: node.offsetHeight });
  }
  pins.sort((a, b) => b.priority - a.priority || (b.rating ?? -1) - (a.rating ?? -1));
  const occupied = pins.map(({ x, y, radius }) =>
    ({ x, y, w: radius * 2, h: radius * 2 }));

  // Reserve scores first so a long name cannot displace a nearby score.
  for (const key of ['score', 'name']) {
    for (const pin of pins) {
      const node = pin[key];
      if (!node) continue;
      const { w, h } = sizes.get(node);
      const x = pin.x;
      const top = pin.y + pin.radius + 4 + (pin.scoreHeight || 0);
      const y = top + h / 2;
      const clipped = Math.abs(x - center.x) + w / 2 + 4 > halfWidth || top + h > bottom - 24;
      const collides = occupied.some(b => Math.abs(x - b.x) < (w + b.w) / 2 + 4 &&
                                           Math.abs(y - b.y) < (h + b.h) / 2 + 3);
      if (clipped || collides) {
        node.remove();
        continue;
      }
      occupied.push({ x, y, w, h });
      node.style.left = x + 'px';
      node.style.top = top + 'px';
      if (key === 'score') pin.scoreHeight = h + 3;
    }
  }
}

function initMap() {
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  S.map = new google.maps.Map($('map'), {
    center: { lat: 25.038, lng: 121.547 },   // Taipei
    zoom: 13,
    ...Launch.viewport(),
    gestureHandling: 'greedy',
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: false,
    styles: mapStyles(dark.matches),
  });
  dark.addEventListener('change', (e) => {
    S.map.setOptions({ styles: mapStyles(e.matches) });
    pinIcons.clear();
    for (const id of S.markers.keys()) S.dirtyIcons.add(id);
    applyFilters();
  });
  S.map.addListener('idle', Launch.persist);
  installLabels();

  for (const r of S.byId.values()) {
    if (r.lat == null) continue;
    const m = new google.maps.Marker({
      position: { lat: r.lat, lng: r.lng },
      map: null,     // attached by applyFilters; see below
      title: markerTitle(r),
      zIndex: Sweet.active ? Sweet.priority(r) : undefined,
      icon: markerIcon(r),
      optimized: true,
    });
    S.onMap.set(r.id, false);
    m.addListener('click', () => select(r.id, true));
    m.addListener('mouseover', (e) => {
      m.setZIndex(1000);          // lift the hovered pin above its neighbours
      showCard(r, e.domEvent);
    });
    m.addListener('mousemove', (e) => moveCard(e.domEvent));
    m.addListener('mouseout', () => {
      m.setZIndex(Sweet.active ? Sweet.priority(r) : null);
      hideCard();
    });
    S.markers.set(r.id, m);
  }
  applyFilters();

  if (S.selected) {
    const r = S.byId.get(S.selected);
    if (r?.lat != null) { S.map.setCenter({ lat: r.lat, lng: r.lng }); S.map.setZoom(16); }
  }
}

function loadMaps(key) {
  return new Promise((resolve, reject) => {
    window.__initMap = () => resolve();
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}` +
            `&callback=__initMap&loading=async&language=zh-TW&region=TW`;
    s.async = true;
    s.onerror = () => reject(new Error('Google Maps 載入失敗'));
    document.head.append(s);
  });
}

/* ---------- filter wiring ---------- */

// Shared 24×24 line icons keep the compact controls legible in both themes.
const frequentTags = {
  '壽司': 'M3 13q0-6 9-6t9 6H3Zm2 0v4q0 2 3 2h8q3 0 3-2v-4M8 12l3-5m3 5 3-4',
  '燒鳥': 'M3 21 21 3M5 13l4 5 4-4-5-5-4 4Zm7-7 5 5 3-3-5-5-3 3Z',
  '生蠔': 'M6 6Q3 7 3 13t7 7q8 2 9-5l2-9q0-4-6-3L6 6Zm2 5q-3 4 2 5t5-3q0-5-7-2Z',
  '貝類': 'M8 20 2 11Q1 4 12 3q11 1 10 8l-6 9H8ZM6 8l4 11m2-13v13m6-11-4 11',
  '燒肉': 'M4 13Q0 7 7 5q8-3 13 5t-4 9Q7 20 4 13Zm4-3a2 2 0 1 0 4 0 2 2 0 0 0-4 0Zm7 1 2 3m-5 0 1 2',
  '螃蟹': 'M6 14a6 4 0 1 0 12 0 6 4 0 1 0-12 0Zm0-2L2 9V5l3 2 2-3v4L5 10m13 2 4-3V5l-3 2-2-3v4l2 2M6 14H2m5 2-4 3m15-5h4m-5 2 4 3',
  '日本料理': 'M3 11h18q-2 8-9 8t-9-8Zm6 10h6M9 10l9-8m-5 8 9-6',
  '中菜': 'M2 16h20M4 16q0-9 8-9t8 9M10 4h4m-2 0v3M6 20h12',
  '粵菜港式': 'M3 10q9-5 18 0v7q-9 5-18 0v-7Zm0 0q9 5 18 0M8 5V3m4 2V2m4 3V3',
  '法餐': 'M4 3v5q0 3 3 3t3-3V3M7 3v18m12 0V3q-5 2-5 10h5',
  '火鍋': 'M4 11h16v4q0 5-5 5H9q-5 0-5-5v-4Zm0 2H1m19 0h3M7 8q-2-2 0-5m5 5q-2-2 0-5m5 5q-2-2 0-5',
  '甜點': 'M4 11h16v9H4Zm0 3q2 3 4 0t4 0 4 0 4 0M4 11l10-6 6 6M12 6a2 2 0 1 0 0-4 2 2 0 1 0 0 4Z',
};

function renderCategories(cats) {
  const box = $('categories');

  const available = new Set(S.restaurants.flatMap(r => r.searchTags));
  const sections = [
    ['台菜與中式', ['台菜','川菜','熱炒','小吃']],
    ['日式與燒烤', ['串燒','地雞','爐端燒','居酒屋','天婦羅','鰻魚','丼飯定食','拉麵','鐵板燒','燒烤']],
    ['異國料理', ['義式','西班牙菜','美式','牛排','披薩','漢堡','泰式','韓式','南洋菜','印度菜','中東菜']],
    ['海鮮與食材', ['海鮮','牡蠣','海膽','帝王蟹','水煮蟹','白子','生白子','水果']],
    ['咖啡與點心', ['早午餐','咖啡廳','法式甜點','麵包烘焙','冰品']],
    ['用餐方式與特色', []],
  ];
  const options = new Set([...Object.keys(frequentTags), ...sections.flatMap(([, tags]) => tags), ...cats, ...available]);
  const groups = sections.map(([title]) => {
    const group = el('section', 'cat-group');
    group.append(el('h3', null, title), el('div', 'cat-grid'));
    return group;
  });
  for (const tag of Object.keys(exclusions)) $('exclude').append(new Option(tag, tag));
  for (const c of options) {
    if (!available.has(c)) continue;
    const label = { '日本料理': '日料', '中菜': '中式', '粵菜港式': '粵式' }[c] || c;
    if (Object.entries(tagAliases).some(([key, list]) => list.includes(c) && available.has(key))) continue;
    if (!Object.hasOwn(exclusions, exclusionKey(c))) $('exclude').append(new Option(label, c));
    const b = el('button', 'cat');
    if (frequentTags[c]) {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(icon.namespaceURI, 'path');
      path.setAttribute('d', frequentTags[c]);
      icon.append(path);
      b.append(icon);
    }
    b.append(document.createTextNode(label));
    b.type = 'button';
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      if (S.filters.cats.has(c)) S.filters.cats.delete(c);
      else {
        S.filters.cats.add(c);
        if (S.filters.excluded.delete(exclusionKey(c))) renderExclusions();
      }
      b.setAttribute('aria-pressed', String(S.filters.cats.has(c)));
      updateCatCount();
      applyFilters();
    });
    b.dataset.category = c;
    if (frequentTags[c]) box.append(b);
    else {
      const i = sections.findIndex(([, tags]) => tags.includes(c));
      groups.at(i).lastElementChild.append(b);
    }
  }
  for (const group of groups) if (group.lastElementChild.childElementCount) box.append(group);

}

function updateCatCount() {
  const n = S.filters.cats.size;
  $('cat-count').textContent = n ? '已選 ' + n : '';
}

const liveTiers = () => [...$('rating-legend').querySelectorAll('.lg:enabled')].map(b => b.dataset.tier);

function renderSources() {
  const box = $('sources');
  for (const a of [{ username: ALL, label: '全部', restaurant_count: S.restaurants.length }, ...S.accounts]) {
    const b = el('button', 'source');
    b.type = 'button';
    b.dataset.account = a.username;
    b.append(el('span', null, a.label), el('small', null, a.restaurant_count + ' 家'));
    b.title = a.username;
    b.addEventListener('click', () => {
      if (a.username === ALL) S.sources.clear();
      else if (S.sources.has(a.username)) S.sources.delete(a.username);
      else S.sources.add(a.username);
      if (S.sources.size === S.accounts.length && S.accounts.length > 1) S.sources.clear();
      updateSources();
    });
    box.append(b);
  }
}

function updateSources() {
  rebuildView();
  try { localStorage.setItem(SOURCE_KEY, [...S.sources].join(',')); } catch { /* private mode */ }
  for (const b of document.querySelectorAll('.source')) {
    const name = b.dataset.account;
    b.setAttribute('aria-pressed', String(name === ALL ? !S.sources.size : S.sources.has(name)));
  }
  const summary = S.source !== ALL ? accountMeta().label :
    (S.sources.size ? '已選 ' + S.sources.size + ' 位' : '全部 ' + S.accounts.length + ' 位');
  $('current-source').textContent = summary;
  $('source-summary').textContent = summary;
  renderRatingLegend();
  if (S.filters.minPR != null) setMinimumPR(S.filters.minPR);
  renderBudgets();
  syncRecommendations();
  if (S.selected) {
    if (!S.view.has(S.selected)) closeDetail();
    else select(S.selected, false);
  }
  for (const id of S.markers.keys()) S.dirtyIcons.add(id);
  pinIcons.clear();
  applyFilters();
}

function renderBudgets() {
  const box = $('budgets');
  box.replaceChildren();
  const { currency } = S.filters;
  $('budget-quick').hidden = currency !== 'TWD';
  const stops = BUDGET_STOPS[currency];
  const counts = new Map();
  for (const r of S.restaurants) {
    const rev = reviewOf(r);
    if (!rev || (!S.filters.showClosed && r.business_status === 'CLOSED_PERMANENTLY')) continue;
    const key = budgetKey(r, rev);
    if (key !== null) counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const key of [...stops.keys(), 'none']) {
    const name = key === 'none' ? '未標價' : key === stops.length - 1
      ? (S.filters.upperPrice ? '>' + stops[key] : stops[key] + '+') : stops[key] + '–' + stops[key + 1];
    const b = el('button', 'budget');
    b.dataset.key = key;
    b.append(el('span', null, name), el('small', null, (counts.get(key) || 0) + ' 家'));
    b.setAttribute('aria-pressed', String(S.filters.budgets.has(key)));
    b.addEventListener('click', () => {
      const set = S.filters.budgets;
      if (set.has(key)) set.delete(key);
      else set.add(key);
      b.setAttribute('aria-pressed', String(set.has(key)));
      applyFilters();
    });
    box.append(b);
  }
  $('price-basis').value = S.filters.upperPrice ? 'high' : 'mid';
  $('budget-bounds').textContent = S.filters.upperPrice ? '含上限，不含下限' : '含下限，不含上限';
}

function syncRecommendations() {
  for (const b of $('recommendations').children) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.minimum) === S.filters.recommendations));
  }
}

function renderRatingLegend() {
  const box = $('rating-legend');
  if (!box) return;
  box.textContent = '';
  const meta = accountMeta();
  const n = tierCount();

  const counts = {};
  const ranks = new Map();
  for (const r of S.restaurants) {
    const rev = reviewOf(r);
    if (!rev || (!S.filters.showClosed && r.business_status === 'CLOSED_PERMANENTLY')) continue;
    const k = rev.tier == null ? 'none' : String(rev.tier);
    counts[k] = (counts[k] || 0) + 1;
    if (S.source !== ALL && rev.pr != null) {
      const pr = Math.floor(rev.pr);
      const [lo, hi] = ranks.get(k) || [pr, pr];
      ranks.set(k, [Math.min(lo, pr), Math.max(hi, pr)]);
    }
  }

  const cells = [];
  for (let i = 0; i < n; i++) {
    const label = (meta && meta.labels && meta.labels[i]) ||
      (i === 0 ? '最低' : i === n - 1 ? '最高' : String(i));
    cells.push([String(i), label, i >= n - 1]);
  }
  cells.push(['none', '未評分', false]);

  // Combined PR has fixed boundaries. Individual scores can have gaps or ties,
  // so put their observed ranks at the center of each button instead.
  const combined = S.source === ALL;
  const hasRanks = combined ? Object.keys(counts).some(k => k !== 'none') : ranks.size > 0;
  $('rating-unit').hidden = !hasRanks;
  const axis = el('div', combined ? 'pr-axis' : 'pr-axis personal');
  axis.setAttribute('aria-hidden', 'true');
  if (hasRanks) box.append(axis);
  S.filters.tiers = new Set();
  for (const [key, label, isTop] of cells) {
    // Keep the combined axis stable even when a range has no matches.
    if (!counts[key] && !(combined && hasRanks && key !== 'none')) continue;
    const count = counts[key] || 0;
    if (count) S.filters.tiers.add(key);

    const lg = el('button', 'lg');
    lg.type = 'button';
    lg.dataset.tier = key;
    const topNote = isTop && meta && meta.top_label ? ` ${meta.top_label}` : '';
    const i = Number(key);
    const range = S.source === ALL
      ? [COMBINED_CUTS[i - 1] ?? 0, (COMBINED_CUTS[i] ?? 101) - 1]
      : ranks.get(key);
    const prText = key === 'none' || !range ? '—'
      : 'PR ' + (range[0] === range[1] ? range[0] : range.join('–'));
    if (key !== 'none') {
      const tick = el('span', 'pr-tick', combined ? String(range[0]) : prText.replace('PR ', ''));
      axis.append(tick);
    }
    lg.disabled = !count;
    lg.title = [label + topNote, prText, count + ' 家'].join(' · ');
    lg.setAttribute('aria-label', lg.title);

    const sw = el('div', 'sw' + (isTop ? ' star' : ''));
    if (isTop) sw.textContent = '\u2605';
    else sw.style.background = `var(${key === 'none' ? '--r-none'
      : tierVar(Number(key), n)})`;

    lg.append(sw, el('span', 'lb', label.replace(/(\d)\s*–\s*(\d)/g, '$1–$2')), el('span', 'ct', count + ' 家'));
    lg.addEventListener('click', () => {
      S.filters.minPR = null;
      if (S.filters.tiers.has(key)) S.filters.tiers.delete(key);
      else S.filters.tiers.add(key);
      // Turning the last tier off would empty the map with no way back but reset,
      // so the final selected tier stays on.
      if (S.filters.tiers.size === 0) S.filters.tiers.add(key);
      syncTierButtons();
      applyFilters();
    });
    box.append(lg);
  }
  box.style.gridTemplateColumns = 'repeat(' + box.querySelectorAll('.lg').length + ', minmax(0, 1fr))';
  axis.style.gridColumn = '1 / span ' + axis.childElementCount;
  if (combined && hasRanks) axis.append(el('span', 'pr-end', '100'));
  // The scale's own vocabulary belongs to whoever wrote it — 4.3 願意再訪 is
  // born2eat's phrase and means nothing on the other reviewer's scale.
  const noRatings = !!counts.none && Object.keys(counts).length === 1;
  box.hidden = noRatings;
  const hints = $('rating-hints');
  if (hints) {
    hints.textContent = '';
    if (S.source !== ALL && noRatings) hints.textContent = '目前沒有可用的數字評分。';
    else {
      if (S.source !== ALL && ranks.size) hints.append(el('span', null, '依原分篩選，PR 顯示各級實際百分位。'));
      for (const h of meta?.hints || []) hints.append(el('span', null, h));
    }
  }
  syncTierButtons();
}

function syncTierButtons() {
  $('pr-floor').value = S.filters.minPR ?? '';
  $('pr-floor').hidden = $('rating-legend').hidden && S.filters.minPR == null;
  $('rating-reset').hidden = $('pr-floor').hidden;
  for (const b of $('rating-legend').querySelectorAll('.lg')) {
    b.setAttribute('aria-pressed', String(S.filters.tiers.has(b.dataset.tier)));
  }
  const off = liveTiers().length - S.filters.tiers.size;
  $('rating-count').textContent = off > 0 ? `已篩掉 ${off} 級` : '';
}

function wireFilters() {
  for (const [key, preset] of Object.entries(presets)) {
    const button = el('button', 'recommendation', preset.label);
    button.type = 'button';
    button.dataset.key = key;
    button.addEventListener('click', () => {
      setPreset(S.filters.preset === key ? null : key);
      applyFilters();
    });
    $('presets').append(button);
  }
  $('exclude').addEventListener('change', e => {
    if (!e.target.value) return;
    S.filters.excluded.add(e.target.value);
    for (const button of document.querySelectorAll('.cat[aria-pressed=true]')) {
      if (exclusionKey(button.dataset.category) !== e.target.value) continue;
      S.filters.cats.delete(button.dataset.category);
      button.setAttribute('aria-pressed', 'false');
    }
    updateCatCount();
    e.target.value = '';
    renderExclusions();
    applyFilters();
  });
  $('price-basis').addEventListener('change', e => {
    S.filters.upperPrice = e.target.value === 'high';
    renderBudgets();
    applyFilters();
  });
  $('pr-floor').addEventListener('change', e => {
    setMinimumPR(e.target.value ? Number(e.target.value) : null);
    applyFilters();
  });
  $('preset-reset').addEventListener('click', () => { setPreset(null); applyFilters(); });
  const toggle = $('filter-toggle');
  toggle?.addEventListener('click', () => {
    const expanded = $('sidebar').classList.toggle('expanded');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '收合' : '篩選';
  });

  // Typing is the one filter that fires continuously, so it settles first.
  let searchTimer = null;
  $('search').addEventListener('input', (e) => {
    S.filters.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applyFilters, 140);
  });

  $('rating-reset').addEventListener('click', () => {
    S.filters.minPR = null;
    liveTiers().forEach((k) => S.filters.tiers.add(k));
    syncTierButtons();
    applyFilters();
  });

  const maxRecommendations = S.restaurants.reduce((max, r) => Math.max(max, r.recommendation_count || 0), 0);
  for (let minimum = 0; minimum <= Math.min(maxRecommendations, 3); minimum++) {
    const b = el('button', 'recommendation', minimum ? minimum + ' 位以上' : '不限');
    b.dataset.minimum = minimum;
    b.addEventListener('click', () => {
      S.filters.recommendations = minimum;
      syncRecommendations();
      applyFilters();
    });
    $('recommendations').append(b);
  }

  $('recommendations').parentElement.hidden = maxRecommendations === 0;
  const currencies = new Set(['TWD']);
  for (const r of S.restaurants) {
    currencies.add(r.currency);
    for (const v of Object.values(r.reviews)) currencies.add(v.currency);
  }
  for (const code of Object.keys(BUDGET_STOPS)) {
    if (currencies.has(code)) $('currency').append(new Option(code, code));
  }
  $('currency').addEventListener('change', e => {
    S.filters.upperPrice = false;
    S.filters.currency = e.target.value;
    S.filters.budgets.clear();
    renderBudgets();
    applyFilters();
  });
  $('budget-quick').addEventListener('click', () => {
    S.filters.upperPrice = false;
    const stops = BUDGET_STOPS.TWD;
    S.filters.budgets = new Set([...stops.keys()].filter(i => stops[i] >= 1000 && stops[i] < 3000));
    renderBudgets();
    applyFilters();
  });
  $('budget-reset').addEventListener('click', () => {
    S.filters.budgets.clear();
    renderBudgets();
    applyFilters();
  });

  const mealNote = $('meal-note');
  const syncMeals = () => {
    for (const b of document.querySelectorAll('.meal')) {
      b.setAttribute('aria-pressed', String(S.filters.meals.has(b.dataset.meal)));
    }
    const unknown = S.restaurants.filter((r) => r.serves_lunch == null).length;
    mealNote.textContent =
      S.filters.meals.size && unknown ? `${unknown} 家 Google 沒有營業時間，不列入` : '';
    applyFilters();
  };
  for (const b of document.querySelectorAll('.meal')) {
    b.addEventListener('click', () => {
      const m = b.dataset.meal;
      if (S.filters.meals.has(m)) S.filters.meals.delete(m);
      else S.filters.meals.add(m);
      syncMeals();
    });
  }
  $('meal-reset').addEventListener('click', () => { S.filters.meals.clear(); syncMeals(); });

  $('show-closed').addEventListener('change', e => {
    const selected = S.filters.tiers;
    const narrowed = selected.size < liveTiers().length;
    S.filters.showClosed = e.target.checked;
    renderRatingLegend();
    if (S.filters.minPR != null) setMinimumPR(S.filters.minPR);
    else if (narrowed) {
      const retained = liveTiers().filter(t => selected.has(t));
      if (retained.length) S.filters.tiers = new Set(retained);
      syncTierButtons();
    }
    renderBudgets();
    applyFilters();
  });

  $('cat-reset').addEventListener('click', () => {
    S.filters.excluded.clear();
    renderExclusions();
    S.filters.cats.clear();
    document.querySelectorAll('.cat').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    updateCatCount();
    applyFilters();
  });

  $('token-forget').addEventListener('click', () => {
    localStorage.removeItem(TOKEN_KEY);
    $('token-modal').hidden = true;
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('token-modal').hidden) $('token-modal').hidden = true;
    else if (!$('detail').hidden) closeDetail();
  });
}

/* ---------- boot ---------- */

async function main() {
  const [config, data, notes, prices, sweets] = await Promise.all([
    fetch('data/config.json', { cache: 'no-cache' }).then((r) => r.json()),
    fetch('data/restaurants.json', { cache: 'no-cache' }).then((r) => r.json()),
    fetch('data/notes.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    fetch('data/sweet-prices.json', { cache: 'no-cache' }).then(r => r.json()).catch(() => null),
    fetch('data/sweets.json', { cache: 'no-cache' }).then(r => r.json()).catch(() => null),
  ]);

  S.config = config;
  S.restaurants = data.restaurants;
  S.accounts = data.accounts || [];
  S.aliases = data.id_aliases || {};
  S.notes = notes || {};

  // Retired ids still resolve. A restaurant known only from a roundup gains a
  // real post and moves to a better id; the note filed under the old one has to
  // follow it rather than disappear.
  for (const [oldId, newId] of Object.entries(S.aliases)) {
    if (S.notes[oldId] && !S.notes[newId]) S.notes[newId] = S.notes[oldId];
  }

  for (const r of S.restaurants) {
    S.byId.set(r.id, r);
    indexRestaurant(r);
  }

  const stored = (() => { try { return localStorage.getItem(SOURCE_KEY); } catch { return null; } })();
  S.sources = new Set((stored || '').split(',').filter(name => S.accounts.some(a => a.username === name)));

  try {
    S.drafts = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
  } catch { S.drafts = {}; }

  wireFilters();
  renderSources();
  renderCategories(data.categories);
  updateSources();

  const params = new URLSearchParams(location.search);
  const asked = params.get('r');
  Launch.restoreFood();
  Sweet.init(sweets, prices, Launch.dessert, Launch.sweets);
  Launch.start();
  const r = S.byId.get(asked) || S.byId.get(S.aliases[asked]);
  if (r && (Sweet.active ? Sweet.includes(r) : S.restaurants.includes(r))) {
    if (!Sweet.active && !reviewOf(r)) { S.sources.clear(); updateSources(); }
    select(r.id, false);
  }

  try {
    await loadMaps(config.mapsBrowserKey);
    initMap();
  } catch (err) {
    $('map').hidden = true;
    const box = $('map-error');
    box.hidden = false;
    box.textContent = `${err.message}。請確認 Google Maps 金鑰的 referrer 限制包含目前網域。`;
  }
}

main().catch(err => {
  console.error('Foodie Map initialization failed', err);
  $('map').hidden = true;
  $('map-error').hidden = false;
  $('map-error').textContent = '餐廳資料載入失敗，請重新整理。';
});
