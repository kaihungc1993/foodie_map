/* One award vote per judge and item. Never use reviewer PR as a fallback. */
const Sweet = (() => {
  const palette = ['#918e98', '#e7a253', '#db713f', '#c64250', '#942657', '#551843'];
  const color = t => palette[t ?? 0];
  const groups = {
    '法式甜點': /法式甜點|法甜|patisserie|可麗露|馬卡龍|泡芙|聖多諾黑|達克瓦茲|費南雪|瑪德蓮|千層派|蒙布朗|巴黎布列斯特/,
    '可麗露': /可麗露/,
    '塔與派': /塔$|巧克力塔|檸檬塔|水果塔|千層派|水果派|蘋果派|檸檬派|蛋撻|蛋塔|tart/,
    '蛋糕': /蛋糕|戚風|提拉米蘇|千層(?!油糕)|慕斯|cake/,
    '巧克力': /巧克力(?!小籠包)|可可|chocolat/,
    '布丁': /布丁|布蕾|pudding/,
    '麵包': /麵包|可頌|吐司|貝果|司康|烘焙|bakery/,
    '餅乾': /餅乾|曲奇|cookie|沙布雷/,
    '冰品': /冰品|冰淇淋|雪酪|冰沙|剉冰|刨冰|霜淇淋|雪花冰|gelato|sorbet|冰店|冰$/,
    '台式甜點': /台式甜點|豆花|粉圓|粉粿|愛玉|湯圓|芋圓|麻糬|紅豆餅|仙草|鳳梨酥|蛋黃酥|綠豆椪|綠豆糕/,
    '和菓子': /和菓子|大福|羊羹|蕨餅|銅鑼燒|最中/,
    '咖啡廳': /咖啡廳|咖啡店|cafe|coffee/,
  };
  const rows = [];
  const tags = new Set(), excluded = new Set(), buckets = new Set();
  const dateTags = ['法式甜點', '可麗露', '蛋糕', '巧克力', '布丁', '咖啡廳'];
  const dateExcluded = ['台式甜點', '餅乾', '正餐為主'];
  // Gray sources are independent switches, not numeric award buckets.
  const graySources = new Map([[0, 'show-past'], [null, 'show-ig']]);
  const gray = new Set(graySources.keys());
  const extraGray = new Set();
  const graySelection = () => buckets.size ? extraGray : gray;
  function clearBuckets() {
    buckets.clear();
    extraGray.clear();
  }
  function onlyAwarded() {
    return !graySelection().has(null) && (cumulative || !graySelection().has(0));
  }
  const dateBuckets = [2, 3, 4, 5];
  function dateCategoriesSelected() {
    return tags.size === dateTags.length && dateTags.every(t => tags.has(t))
      && excluded.size === dateExcluded.length && dateExcluded.every(t => excluded.has(t));
  }
  function dateSelected() {
    return dateCategoriesSelected() && !cumulative && onlyAwarded()
      && buckets.size === dateBuckets.length && dateBuckets.every(t => buckets.has(t));
  }
  function applyDateAwards() {
    cumulative = false;
    clearBuckets();
    dateBuckets.forEach(t => buckets.add(t));
  }
  function clearTags() {
    tags.clear();
    excluded.clear();
  }
  function renderTags() {
    $('sweet-tag-help').hidden = !tags.size && !excluded.size;
    $('sweet-date').setAttribute('aria-pressed', dateSelected());
    for (const b of $('sweet-tags').children) {
      b.setAttribute('aria-pressed', tags.has(b.textContent));
      b.classList.toggle('excluded', excluded.has(b.textContent));
    }
    for (const o of $('sweet-exclude').options) o.disabled = excluded.has(o.value);
    const chips = $('sweet-excluded');
    chips.replaceChildren();
    for (const t of excluded) {
      const b = el('button', null, '排除 ' + t + ' ×');
      b.setAttribute('aria-label', '取消排除' + t);
      b.onclick = () => toggle(excluded, t);
      chips.append(b);
    }
  }
  let active = false, cumulative = false, years, latest;
  const key = s => normalizeSearch(s).normalize('NFD').replace(/[\u0300-\u036f\s·|.。-]/g, '')
    .replace(/canneles?|caneles?|可露麗|可麗蕾/g, '可麗露');
  const votes = items => (items || []).reduce((n, i) => n + i.judges.length, 0);
  const annual = (r, y) => votes(r.sweet?.years[y]);
  const total = r => years.reduce((n, y) => n + annual(r, y), 0);
  const score = r => cumulative ? total(r) : annual(r, latest);
  const tier = r => {
    if (!r.sweet) return null;
    const n = score(r);
    return cumulative ? [1, 2, 3, 5, 10].filter(x => n >= x).length : Math.min(5, n);
  };
  function label(r) {
    if (!r.sweet) return 'IG 食記';
    if (cumulative) return '累計 ' + total(r) + ' 甜';
    const y = years.find(y => annual(r, y));
    return y + ' · ' + annual(r, y) + ' 甜';
  }
  function source(id, text) {
    const a = el('a', null, text + ' ↗');
    a.href = 'https://500times.udn.com/wtimes/story/124537/' + id;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }
  function index(r) {
    const items = Object.values(r.sweet?.years || {}).flat();
    const terms = [r.name, ...(r.sweet?.aliases || []), r.sweet?.name, ...r.searchTags,
      ...items.map(i => i.name)].filter(Boolean).map(key);
    r.sweetTags = Object.keys(groups).filter(t => terms.some(s => groups[t].test(s)));
    // A nominated dessert can be part of a full restaurant menu. Keep
    // the venue type separate from its dishes and expose it as an exclusion.
    const mealFirst = r.sweet?.mealFirst ||
      r.categories?.some(c => ['火鍋','燒肉','牛排','熱炒','台菜','壽司','丼飯定食','拉麵','披薩','漢堡'].includes(c)) ||
      (!r.categories?.includes('咖啡廳') && r.categories?.includes('fine dining') && !r.categories.includes('法式甜點')) ||
      /咖[哩喱]|涮涮屋|燒肉專門店|小籠包專賣/.test(r.name);
    if (mealFirst) r.sweetTags.push('正餐為主');
    r.sweetText = key([...terms, ...r.sweetTags, r.searchText, r.address,
      ...items.flatMap(i => i.judges.map(j => j.name))].join('/'));
    rows.push(r);
  }
  const pricesSelected = new Set();
  const priceLabels = ['≤ 300', '301–500', '501–800', '801–1,200', '1,201+', '未知'];
  function priceBucket(amount) {
    return [300, 500, 800, 1200, Infinity].findIndex(limit => amount <= limit);
  }
  function initPrices(data) {
    if (!data) {
      $('sweet-price-hint').textContent = '單價資料尚未載入';
      $('sweet-clear-price').hidden = true;
      return;
    }
    for (const r of rows) {
      r.prices = data.venues[r.sweet?.id] || {};
      const known = Object.values(r.prices);
      r.priceGroups = new Set(known.length ? known.map(p => priceBucket(p.amount)) : [5]);
      r.awardNames = [...new Set(Object.values(r.sweet?.years || {}).flat().map(i => i.name))];
    }
    $('sweet-price-hint').textContent = '已查到 ' + Object.keys(data.venues).length +
      ' 家單價，可複選。未含飲料、低消及服務費。';
    priceLabels.forEach((text, i) => {
      const b = el('button', null, text);
      b.onclick = () => toggle(pricesSelected, i);
      $('sweet-prices').append(b);
    });
    $('sweet-clear-price').onclick = () => { pricesSelected.clear(); applyFilters(); };
  }
  function priceText(p) {
    return '$' + p.amount.toLocaleString('en-US') + ' · ' + p.source;
  }
  function snapshot() {
    return {dateVersion: 2, tags, excluded, buckets, pricesSelected, cumulative, gray, extraGray,
      q: $('sweet-q').value, closed: $('sweet-closed').checked};
  }
  function restore(state) {
    if (!state) return;
    const fill = (target, values, allowed) => {
      if (Array.isArray(values)) for (const v of values) if (allowed.includes(v)) target.add(v);
    };
    cumulative = state.cumulative === true;
    fill(tags, state.tags, Object.keys(groups));
    fill(excluded, state.excluded, [...Object.keys(groups), '正餐為主']);
    // Migrate the original two-exclusion date preset saved by installed apps.
    if (!state.gray && tags.size === dateTags.length && dateTags.every(t => tags.has(t))
        && excluded.size === 2 && excluded.has('台式甜點') && excluded.has('餅乾')) excluded.add('正餐為主');
    fill(buckets, state.buckets, [1,2,3,4,5]);
    if (Array.isArray(state.gray)) {
      gray.clear();
      fill(gray, state.gray, [0,null]);
      if (buckets.size) fill(extraGray, state.extraGray, [0,null]);
    } else if (buckets.size) {
      fill(extraGray, state.buckets, [0,null]);
    }
    // Upgrade the old annual preset once, preserving custom numeric filters.
    if (!state.dateVersion && !cumulative && !buckets.size && dateCategoriesSelected()) applyDateAwards();
    if ($('sweet-prices').childElementCount) fill(pricesSelected, state.pricesSelected, [...priceLabels.keys()]);
    $('sweet-q').value = typeof state.q === 'string' ? state.q : '';
    $('sweet-closed').checked = state.closed === true;
  }
  function init(data, prices, start, state) {
    if (!data) {
      $('sweet-mode').textContent = '甜點載入失敗';
      return;
    }
    years = Object.keys(data.editions).sort().reverse();
    latest = years[0];
    for (const y of years) $('award-sources').append(source(data.editions[y], y));
    for (const v of data.venues) {
      const ig = S.byId.get(v.igId) || S.byId.get(S.aliases[v.igId]);
      const r = ig || {id: v.id, name: v.name, reviews: {}, posts: [], searchTags: [], _hydrated: true};
      if (r.lat == null && v.lat != null) Object.assign(r, {lat: v.lat, lng: v.lng});
      r.address ||= v.address;
      r.sweet = v;
      if (!ig) S.byId.set(r.id, r);
      else S.aliases[v.id] = ig.id;
      index(r);
    }
    for (const r of S.restaurants) {
      if (!r.sweet && hasCuisine(r, ['甜點','法式甜點','冰品','麵包烘焙','咖啡廳'])) index(r);
    }
    initPrices(prices);
    $('sweet-mode').disabled = false;
    $('sweet-mode').onclick = () => switchMode(true);
    $('food-mode').onclick = () => switchMode(false);
    for (const [t,id] of graySources) $(id).onclick = () => toggle(graySelection(), t);
    $('sweet-latest').onclick = () => {
      const show = onlyAwarded();
      for (const t of graySources.keys()) {
        if (show) graySelection().add(t);
        else graySelection().delete(t);
      }
      applyFilters();
    };
    $('annual').textContent = latest + ' 年';
    $('annual').onclick = () => changePeriod(false);
    $('cumulative').onclick = () => changePeriod(true);
    $('sweet-q').oninput = applyFilters;
    $('sweet-closed').onchange = applyFilters;
    $('sweet-clear').onclick = () => { clearBuckets(); applyFilters(); };
    $('sweet-clear-tags').onclick = () => { clearTags(); applyFilters(); };
    $('sweet-date').onclick = () => {
      const enable = !dateSelected();
      clearTags();
      if (enable) {
        dateTags.forEach(t => tags.add(t));
        dateExcluded.forEach(t => excluded.add(t));
        applyDateAwards();
      } else {
        clearBuckets();
      }
      repaint();
    };
    $('sweet-exclude').onchange = e => {
      const t = e.target.value;
      if (!t) return;
      tags.delete(t);
      excluded.add(t);
      e.target.value = '';
      applyFilters();
    };
    $('sweet-reset').onclick = () => {
      $('sweet-q').value = '';
      $('sweet-closed').checked = false;
      $('unmapped').open = false;
      pricesSelected.clear();
      for (const t of graySources.keys()) gray.add(t);
      clearTags();
      changePeriod(false);
    };
    for (const t of Object.keys(groups)) {
      const b = el('button', null, t);
      $('sweet-exclude').add(new Option(t, t));
      b.onclick = () => {
        excluded.delete(t);
        toggle(tags, t);
      };
      $('sweet-tags').append(b);
    }
    $('sweet-exclude').add(new Option('正餐為主', '正餐為主'));
    restore(state);
    if (start) switchMode(true);
  }
  function repaint() {
    pinIcons.clear();
    for (const id of S.markers.keys()) S.dirtyIcons.add(id);
    applyFilters();
  }
  function switchMode(next) {
    if (next === active) return;
    closeDetail();
    active = next;
    $('filters').hidden = active;
    $('sweet-filters').hidden = !active;
    $('filter-toggle').setAttribute('aria-controls', active ? 'sweet-filters' : 'filters');
    $('food-mode').setAttribute('aria-pressed', !active);
    $('sweet-mode').setAttribute('aria-pressed', active);
    $('current-source').textContent = active ? '' : $('source-summary').textContent;
    const url = new URL(location.href);
    if (active) url.searchParams.set('mode', 'dessert');
    else url.searchParams.delete('mode');
    history.replaceState(null, '', url);
    repaint();
  }
  function changePeriod(next) {
    cumulative = next;
    clearBuckets();
    repaint();
  }
  function toggle(set, value) {
    if (set.has(value)) set.delete(value);
    else set.add(value);
    applyFilters();
  }
  // A search for an expensive cake must not match a cheaper pastry at the same shop.
  function matchingItems(r, query) {
    const dishTerms = query.filter(term => term && r.awardNames.some(name => key(name).includes(term)));
    return r.awardNames.filter(name => dishTerms.every(t => key(name).includes(t)));
  }
  function priceMatches(r, query) {
    if (!pricesSelected.size) return true;
    if (!r.awardNames.length || !query.some(Boolean)) {
      return [...pricesSelected].some(i => r.priceGroups.has(i));
    }
    const known = matchingItems(r, query).map(name => r.prices[name]).filter(Boolean);
    return known.length ? known.some(p => pricesSelected.has(priceBucket(p.amount))) : pricesSelected.has(5);
  }
  function candidatesForFilters() {
    const q = $('sweet-q').value.trim().split(/\s+/).map(key);
    return rows.filter(r => ($('sweet-closed').checked || r.business_status !== 'CLOSED_PERMANENTLY')
      && !r.sweetTags.some(t => excluded.has(t))
      && priceMatches(r, q)
      && (!tags.size || r.sweetTags.some(t => tags.has(t))) && q.every(term => r.sweetText.includes(term)));
  }
  function visible() {
    return candidatesForFilters().filter(r => {
      const t = tier(r);
      return graySources.has(t) ? graySelection().has(t) : !buckets.size || buckets.has(t);
    })
      .sort((a,b) => score(b)-score(a) || total(b)-total(a));
  }
  function renderScale() {
    Array.from($('sweet-prices').children).forEach((b,i) => b.setAttribute('aria-pressed', pricesSelected.has(i)));
    const counts = new Map();
    for (const r of candidatesForFilters()) {
      const t = tier(r);
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    $('annual').setAttribute('aria-pressed', !cumulative);
    $('cumulative').setAttribute('aria-pressed', cumulative);
    renderTags();
    $('sweet-latest').textContent = onlyAwarded() ? '顯示灰點' :
      (cumulative ? '只看歷屆入選' : '只看 ' + latest + ' 入選');
    $('show-past').hidden = cumulative;
    for (const [t,id] of graySources) {
      $(id).setAttribute('aria-pressed', graySelection().has(t));
      $(id).querySelector('small').textContent = (counts.get(t) || 0) + ' 家';
    }
    const scale = $('sweet-scale');
    const focused = document.activeElement?.dataset.bucket;
    scale.replaceChildren();

    function bucket(t, title) {
      const n = counts.get(t) || 0;
      const b = el('button');
      b.dataset.bucket = String(t);
      b.setAttribute('aria-pressed', buckets.has(t));
      const mark = el('i', '', t === 5 ? '★' : '●');
      mark.style.color = color(t);
      b.append(mark, el('span', null, title), el('small', null, n + ' 家'));
      b.onclick = () => {
        if (buckets.size === 1 && buckets.has(t)) extraGray.clear();
        toggle(buckets, t);
      };
      scale.append(b);
      if (focused === String(t)) b.focus({preventScroll:true});
    }
    const labels = cumulative ? ['1','2','3–4','5–9','10+'] : ['1','2','3','4','5+'];
    labels.forEach((v, i) => bucket(i + 1, v + ' 甜'));
  }
  function results(matches) {
    renderScale();
    const missing = matches.filter(r => r.lat == null);
    $('stat').textContent = '甜點 · ' + (cumulative ? '歷年累計' : latest) + '　地圖 ' + (matches.length - missing.length) + ' 家';
    if (S.selected && !matches.some(r => r.id === S.selected)) closeDetail();
    function list(box, subset) {
      box.replaceChildren();
      for (const r of subset) {
        const b = el('button', 'search-hit', r.name);
        b.append(el('small', null, label(r)));
        b.onclick = () => select(r.id, true);
        box.append(b);
      }
    }
    list($('sweet-results'), $('sweet-q').value.trim() ? matches : []);
    if (!matches.length) $('sweet-results').textContent = '沒有符合的店家，請調整篩選條件。';
    const extra = $('unmapped');
    extra.hidden = !missing.length;
    extra.firstElementChild.textContent = '未定位或線上品牌（' + missing.length + '）';
    list(extra.lastElementChild, missing);
  }
  function trend(r, y) {
    const now = annual(r, y), before = annual(r, y - 1);
    if (!now) return '未入選';
    if (!before) return years.some(p => p < y && annual(r,p)) ? '再次入選' : '首次入選';
    return now === before ? '持平' : (now > before ? '↑ ' : '↓ ') + Math.abs(now-before) + ' 甜';
  }
  function streak(r) {
    const firstGap = years.findIndex(y => !annual(r,y));
    const n = firstGap < 0 ? years.length : firstGap;
    return n > 1 ? ' · 連續 ' + n + ' 年入選' : '';
  }
  function card(r, box) {
    box.append(el('h4', null, r.name), el('div','sweet-caption',label(r) + streak(r)));
    if (!r.sweet) {
      box.append(el('div','hc-meta',Object.keys(r.reviews).map(a => '@' + a).join('、')));
      return;
    }
    const y = years.find(y => annual(r,y));
    const item = r.sweet.years[y][0];
    const query = $('sweet-q').value.trim().split(/\s+/).map(key);
    const candidates = r.prices ? matchingItems(r, query).filter(name => r.prices[name])
      .map(name => [name, r.prices[name]]) : [];
    const match = candidates.find(([name,p]) => pricesSelected.size
      ? pricesSelected.has(priceBucket(p.amount)) : name === item.name) || candidates[0];
    if (match && match[0] !== item.name) box.append(el('div','hc-meta',match[0] + ' ' + priceText(match[1])));
    box.append(el('div','hc-tagline',y + ' · ' + item.name + ' · ' + item.judges.length + ' 甜' +
        (match?.[0] === item.name ? ' · ' + priceText(match[1]) : '')),
      el('div','hc-meta',latest + ' 年 ' + trend(r,latest) + (cumulative ? '' : ' · 累計 ' + total(r) + ' 甜')));
  }
  function detail(r, d) {
    if (!r.sweet) {
      d.append(el('p','sweet-caption','IG 食記 · 尚無 500 甜入選紀錄'));
      return;
    }
    const panel = el('section','award-history');
    panel.append(el('div','sweet-caption','500 甜　歷年累計 ' + total(r) + ' 甜' + streak(r)));
    const max = Math.max(...years.map(y => annual(r,y)));
    for (const y of years) {
      const n = annual(r,y);
      const line = el('div','award-year');
      const bar = el('span','award-track'), fill = el('i');
      fill.style.width = (100*n/max) + '%';
      bar.append(fill);
      line.append(el('b',null,y),bar,el('strong',null,n ? n + ' 甜' : '—'),el('span',null,trend(r,y)));
      panel.append(line);
      for (const item of r.sweet.years[y] || []) {
        const details = el('details','award-item');
        const summary = el('summary',null,item.name);
        const price = r.prices?.[item.name];
        if (price) {
          const link = el('a','item-price',priceText(price) + ' ↗');
          link.href = price.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.title = '查價日期 ' + price.checked + (price.note ? ' · ' + price.note : '');
          summary.append(link);
          if (price.note) details.append(el('small',null,price.note));
        }
        summary.append(el('span',null,item.judges.length + ' 甜'));
        details.prepend(summary);
        for (const j of item.judges) details.append(source(j.article,j.name));
        panel.append(details);
      }
    }
    if (Object.keys(r.prices || {}).length) {
      panel.append(el('small',null,'單價僅供參考，可能與現場不同。點價格查看來源。'));
    } else panel.append(el('small',null,'尚無可核對的單份售價。'));
    panel.append(el('small',null,'展開品項查看推薦評審，點姓名閱讀原文。'));
    if (r.sweet.chain) panel.append(el('small',null,'品牌入選，地標僅供參考。'));
    d.append(panel);
  }
  return {init, snapshot, get active() { return active; }, includes:r => rows.includes(r), visible, results, label, color, tier, card, detail,
    priority: r => r.sweet ? 1 + score(r) * 30 + total(r) : 0};
})();
