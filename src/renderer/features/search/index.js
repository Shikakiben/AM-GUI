(function registerSearchFeature(){
  const namespace = window.features = window.features || {};

  let stateRef = null;
  let setAppList = () => {};
  let updatesPanel = null;
  let advancedPanel = null;
  let appsContainer = null;
  let refreshInstallUi = () => {};
  let categoriesApi = null;
  let exitDetailsView = null;
  let searchInput = null;
  let tabs = [];
  let tabAll = null;
  let debounceFn = null;
  let isSandboxed = () => false;
  let debounceDelay = 140;
  let translateFn = (key) => key;
  let iconMapOverride = null;

  let searchMode = false;
  let lastSearchValue = '';

  const normalizeCategoryName = (value) => (value && typeof value === 'string'
    ? value
    : (value ?? '')).toString().trim().toLowerCase();

  function resolveCategoryOverride(activeCategory) {
    if (!stateRef || !stateRef.categoryOverride) return null;
    const override = stateRef.categoryOverride;
    if (!override || !Array.isArray(override.apps)) return null;
    const expected = normalizeCategoryName(activeCategory);
    if (!expected) return null;
    const overrideName = normalizeCategoryName(override.name || override.label || override.category);
    if (overrideName && overrideName === expected) return override;
    if (override.norm && override.norm === expected) return override;
    return null;
  }

  function fallbackDebounce(fn, delay) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delay);
    };
  }

  function getDebounce() {
    if (typeof debounceFn === 'function') return debounceFn;
    const utils = window.utils || {};
    if (typeof utils.debounce === 'function') return utils.debounce;
    return fallbackDebounce;
  }

  function ensureArray(value) {
    if (Array.isArray(value)) return value;
    if (!value) return [];
    if (typeof value.forEach === 'function') return Array.from(value);
    return [];
  }

  function handleFocus() {
    searchMode = true;
    if (searchInput && lastSearchValue) {
      searchInput.value = lastSearchValue;
    }
    if (typeof exitDetailsView === 'function') {
      exitDetailsView();
    }
    if (stateRef && stateRef.activeCategory !== 'all') {
      stateRef.activeCategory = 'all';
      if (tabAll && !tabAll.classList.contains('active')) {
        tabAll.click();
      }
    }
    if (stateRef) {
      stateRef.categoryOverride = null;
    }
    if (categoriesApi && typeof categoriesApi.updateDropdownLabel === 'function') {
      categoriesApi.updateDropdownLabel(stateRef, translateFn, iconMapOverride);
    }
    applySearchInternal();
    // ensure banner visibility reacts immediately when the user focuses search
    try { updateBannerVisibility(); } catch(e) {}
    // If the user clicked into the search field and there's already a query,
    // hide the banner immediately (defensive: the focus may be briefly lost
    // during the tab switch flow, so force hiding here).
    try {
      const q = (searchInput && String(searchInput.value || '').trim()) || '';
      if (q.length) {
        const banner = document.getElementById('featuredBanner');
        if (banner) banner.hidden = true;
      }
    } catch (e) {}
  }

  function hidePanelsForNonApps() {
    if (updatesPanel) updatesPanel.hidden = true;
    if (advancedPanel) advancedPanel.hidden = true;
  }

  function showUpdatesPanel() {
    if (updatesPanel) updatesPanel.hidden = false;
    if (advancedPanel) advancedPanel.hidden = true;
  }

  function showAdvancedPanel() {
    if (advancedPanel) advancedPanel.hidden = false;
    if (updatesPanel) updatesPanel.hidden = true;
  }

  function resetSearchModeIfNeeded() {
    if (!searchMode) return;
    // If the user is currently focused on the search input, don't blur it — they are actively interacting
    if (searchInput && document.activeElement === searchInput) return;
    searchMode = false;
    if (searchInput) {
      lastSearchValue = searchInput.value || '';
      searchInput.blur();
    } else {
      lastSearchValue = '';
    }
  }

  function filterInstalled(base) {
    return base.filter(app => app && app.installed);
  }

  function filterByCategory(base, category) {
    return base.filter(app => app && app.category === category);
  }

  // Matching (issue #100): a query word must start a word of the app name or
  // of its short description. Plain substring matching made "ver" match
  // "server", "archiver" or "every", which flooded the results with apps that
  // had nothing to do with the query. Text is folded (case and accents) and
  // punctuation acts as a word separator, so "7-Zip" counts as "7 zip".
  const COMBINING_MARKS = /[\u0300-\u036f]/g;

  function foldText(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(COMBINING_MARKS, '')
      .toLowerCase();
  }

  function searchKey(value) {
    return foldText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // Lower score = better match:
  // 0 exact name, 1 name prefix, 2 every query word in the name,
  // 3 words split between name and description, 4 description only.
  // null means the app does not match.
  function scoreApp(data, words, queryKey) {
    const { nameKey, nameTokens, descTokens } = data;
    const inName = (word) => nameTokens.some((token) => token.startsWith(word));
    const inDesc = (word) => descTokens.some((token) => token.startsWith(word));
    if (!words.every((word) => inName(word) || inDesc(word))) return null;
    if (nameKey === queryKey) return 0;
    if (nameKey.startsWith(queryKey)) return 1;
    if (words.every(inName)) return 2;
    if (words.some(inName)) return 3;
    return 4;
  }

  // Folded name/description per app object. A search runs on every keystroke
  // (debounced) over ~9 000 apps: folding once per app keeps that cheap.
  // WeakMap so a refreshed app list is collected normally.
  const appSearchCache = new WeakMap();

  function appSearchData(app) {
    if (!app || typeof app !== 'object') {
      return { nameKey: '', nameTokens: [], descTokens: [] };
    }
    const cached = appSearchCache.get(app);
    if (cached) return cached;
    const nameKey = searchKey(app.name);
    const descKey = searchKey(app.desc);
    const data = {
      nameKey,
      nameTokens: nameKey ? nameKey.split(' ') : [],
      descTokens: descKey ? descKey.split(' ') : []
    };
    appSearchCache.set(app, data);
    return data;
  }

  // Filters and ranks apps for a query. Name matches always come before
  // description-only matches, so the app someone typed ("ver" -> vermouth)
  // is on the first screen even in a 9 000 app catalog.
  function matchApps(apps, query) {
    const list = Array.isArray(apps) ? apps : [];
    const queryKey = searchKey(query);
    if (!queryKey) return list.slice();
    const words = queryKey.split(' ');
    const scored = [];
    for (const app of list) {
      if (!app) continue;
      const data = appSearchData(app);
      const score = scoreApp(data, words, queryKey);
      if (score === null) continue;
      scored.push({ app, score, nameKey: data.nameKey });
    }
    // ASCII keys, not localeCompare: sorting thousands of results on a
    // single letter query is otherwise the slowest part of the search.
    scored.sort((a, b) => a.score - b.score
      || (a.nameKey < b.nameKey ? -1 : a.nameKey > b.nameKey ? 1 : 0));
    return scored.map((entry) => entry.app);
  }

  function filterByQuery(base) {
    if (!searchMode || !searchInput) return base;
    const trimmed = String(searchInput.value || '').trim();
    if (!trimmed) return base;
    return matchApps(base, trimmed);
  }

  function applySearchInternal() {
    if (!stateRef) return [];
    const allApps = Array.isArray(stateRef.allApps) ? stateRef.allApps : [];
    const activeCategory = stateRef.activeCategory || 'all';

    if (activeCategory === 'updates') {
      showUpdatesPanel();
      setAppList([]);
      if (appsContainer) appsContainer.innerHTML = '';
      stateRef.filtered = [];
      return [];
    }
    if (activeCategory === 'advanced') {
      showAdvancedPanel();
      setAppList([]);
      if (appsContainer) appsContainer.innerHTML = '';
      stateRef.filtered = [];
      return [];
    }

    hidePanelsForNonApps();

    let base = allApps;
    const override = resolveCategoryOverride(activeCategory);
    if (override) {
      resetSearchModeIfNeeded();
      base = Array.isArray(override.apps) ? override.apps : [];
    } else if (activeCategory === 'installed') {
      resetSearchModeIfNeeded();
      base = filterInstalled(allApps); // uses full allApps to include implied apps
    } else if (activeCategory === 'all') {
      // Catalog view: deduplicate by name, then apply a pure alphabetical sort.
      const byName = new Map();
      allApps.forEach(app => {
        if (!app || !app.name) return;
        const key = app.name.toLowerCase();
        if (!byName.has(key)) byName.set(key, app);
      });
      base = Array.from(byName.values()).sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), undefined, { sensitivity: 'base' }));
    } else if (activeCategory !== 'all') {
      resetSearchModeIfNeeded();
      base = filterByCategory(allApps, activeCategory);
    }

    const filtered = filterByQuery(base);
    let renderList = filtered;
    if (activeCategory === 'installed') {
      // Scope-based grouping (am mode): system vs user apps
      const hasScopeInfo = filtered.some(app => app && app.scope);
      if (hasScopeInfo) {
        const system = [];
        const user = [];
        const unknown = [];
        filtered.forEach(app => {
          if (app?.scope === 'system') system.push(app);
          else if (app?.scope === 'user') user.push(app);
          else unknown.push(app);
        });
        renderList = [];
        if (system.length) {
          renderList.push({ __section: 'system' });
          renderList.push(...system);
        }
        if (user.length) {
          renderList.push({ __section: 'user' });
          renderList.push(...user);
        }
        if (unknown.length) {
          renderList.push({ __section: 'others' });
          renderList.push(...unknown);
        }
      }
    }
    stateRef.filtered = filtered;
    setAppList(renderList);
    refreshInstallUi();
    return filtered;
  }

  function init(options = {}) {
    stateRef = options.state || {};
    setAppList = typeof options.setAppList === 'function' ? options.setAppList : () => {};
    updatesPanel = options.updatesPanel || null;
    advancedPanel = options.advancedPanel || null;
    appsContainer = options.appsContainer || null;
    refreshInstallUi = typeof options.refreshInstallUi === 'function' ? options.refreshInstallUi : () => {};
    categoriesApi = options.categoriesApi || null;
    exitDetailsView = typeof options.exitDetailsView === 'function' ? options.exitDetailsView : null;
    translateFn = typeof options.translate === 'function' ? options.translate : (key) => key;
    iconMapOverride = options.iconMap || null;
    searchInput = options.searchInput || document.getElementById('searchInput');
    tabs = ensureArray(options.tabs || document.querySelectorAll('.tab'));
    tabAll = tabs.find(tab => tab && tab.dataset && tab.dataset.category === 'all') || null;
    debounceFn = options.debounce || options.debounceFn || null;
    debounceDelay = typeof options.debounceDelay === 'number' ? options.debounceDelay : 140;
    isSandboxed = typeof options.isSandboxed === 'function' ? options.isSandboxed : () => false;

    function updateBannerVisibility() {
      try {
        const banner = document.getElementById('featuredBanner');
        if (!banner) return;
        const q = (searchInput && String(searchInput.value || '').trim()) || '';
        // Hide the banner only when the search is active OR the input is focused with non-empty query.
        // If the input simply holds previous text but isn't active, keep the banner visible.
        const shouldHideBecauseOfSearch = q.length && (searchMode === true || (searchInput && document.activeElement === searchInput));
        if (shouldHideBecauseOfSearch) {
          banner.hidden = true;
          return;
        }
        // otherwise follow normal rules (only visible on Applications tab and not in details-mode)
        banner.hidden = !(stateRef && (stateRef.activeCategory === 'all')) || document.body.classList.contains('details-mode');
      } catch (e) { /* defensive: ignore DOM issues */ }
    }

    if (searchInput) {
      searchInput.addEventListener('focus', handleFocus);
      const debouncer = getDebounce();
      const onInput = debouncer(() => { applySearchInternal(); updateBannerVisibility(); }, debounceDelay);
      searchInput.addEventListener('input', onInput);
      // ensure initial state
      updateBannerVisibility();
    }

    return Object.freeze({
      applySearch: () => applySearchInternal(),
      getSearchState: () => ({ searchMode, lastSearchValue }),
      resetSearch: () => { searchMode = false; lastSearchValue = ''; if (searchInput) { searchInput.value = ''; } try { const b = document.getElementById('featuredBanner'); if (b) b.hidden = !(stateRef && stateRef.activeCategory === 'all'); } catch(e){} }
    });
  }

  namespace.search = Object.freeze({ init, matchApps });
})();
