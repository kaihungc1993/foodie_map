/* Installed launches remember filters on this device. Ordinary links still
   work in a clean view, without inheriting a private search or budget. */
const Launch = (() => {
  const params = new URLSearchParams(location.search);
  const installed = params.get('app') === '1' || matchMedia('(display-mode: standalone)').matches
    || navigator.standalone === true;
  const storageKey = 'foodiemap.launch.v1';
  const date = params.get('mode') === 'dessert' && params.get('preset') === 'date';
  let saved = {}, ready = false;
  if (installed) {
    try { saved = JSON.parse(localStorage.getItem(storageKey)) || {}; } catch { /* storage disabled */ }
    if (typeof saved !== "object" || Array.isArray(saved)) saved = {};
  }
  const dessert = params.get('mode') === 'dessert' || !!params.get('r')?.startsWith('sweet-')
    || (!params.has('mode') && !params.has('r') && saved.dessert === true);

  function viewport() {
    const {lat, lng, zoom} = saved.map || {};
    if (![lat, lng, zoom].every(Number.isFinite) || Math.abs(lat) > 90 ||
        Math.abs(lng) > 180 || zoom < 0 || zoom > 23) return {};
    return {center: {lat, lng}, zoom};
  }

  function persist() {
    if (!ready) return;
    const center = S.map?.getCenter();
    if (center) saved.map = {...center.toJSON(), zoom: S.map.getZoom()};
    saved.dessert = Sweet.active;
    saved.food = {...S.filters, tiers: S.filters.tiers.size === liveTiers().length ? null : S.filters.tiers,
      sources: [...S.sources]};
    if (!$('sweet-mode').disabled) saved.sweets = Sweet.snapshot();
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved, (_, v) => v instanceof Set ? [...v] : v));
    } catch { /* continue without persistence */ }
  }

  function restoreFood() {
    const f = saved.food;
    if (!f || typeof f !== 'object') return;
    const valid = (values, options) => new Set(Array.isArray(values) ? values.filter(v => options.includes(v)) : []);
    const state = S.filters;
    if (Array.isArray(f.sources)) S.sources = valid(f.sources, S.accounts.map(a => a.username));
    state.showClosed = $('show-closed').checked = f.showClosed === true;
    updateSources();
    setPreset(Object.hasOwn(presets, f.preset) ? f.preset : null);
    state.q = $('search').value = typeof f.q === 'string' ? f.q : '';
    const cats = [...document.querySelectorAll('.cat')];
    state.cats = valid(f.cats, cats.map(b => b.dataset.category));
    for (const b of cats) b.setAttribute('aria-pressed', state.cats.has(b.dataset.category));
    updateCatCount();
    state.excluded = valid(f.excluded, [...$('exclude').options].map(o => o.value).filter(Boolean));
    renderExclusions();
    if (Object.hasOwn(BUDGET_STOPS, f.currency) && [...$('currency').options].some(o => o.value === f.currency)) {
      state.currency = $('currency').value = f.currency;
    }
    state.upperPrice = f.upperPrice === true;
    state.budgets = valid(f.budgets, [...BUDGET_STOPS[state.currency].keys(), 'none']);
    renderBudgets();
    if ([25,30,50,75,90].includes(f.minPR)) setMinimumPR(f.minPR);
    else {
      setMinimumPR(null);
      const tiers = valid(f.tiers, liveTiers());
      if (tiers.size) state.tiers = tiers;
      syncTierButtons();
    }
    if (Number.isInteger(f.recommendations) && f.recommendations >= 0 &&
        f.recommendations < $('recommendations').childElementCount) state.recommendations = f.recommendations;
    syncRecommendations();
    for (const b of document.querySelectorAll('.meal')) {
      if (Array.isArray(f.meals) && f.meals.includes(b.dataset.meal)) b.click();
    }
    applyFilters();
  }

  function start() {
    if (date && Sweet.active) {
      $('sweet-date').click();
      // Consume the instruction once so a reload keeps later manual edits.
      const url = new URL(location.href);
      url.searchParams.delete('preset');
      history.replaceState(null, '', url);
    }
    if (!installed) return;
    ready = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) persist();
    });
    window.addEventListener('pagehide', persist);
    persist();
  }
  return {dessert, viewport, restoreFood, sweets: date ? null : saved.sweets, persist, start};
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', {scope: './', updateViaCache: 'none'})
    .catch(error => console.warn('Unable to register Foodie Map worker', error));
}
