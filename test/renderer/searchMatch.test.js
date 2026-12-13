// Search matching (issue #100): the catalog is searched with word prefixes and
// name matches are ranked before description matches. The old code used plain
// substrings ("ver" matched "server", "archiver", "every"), so the reporter saw
// apps that had nothing to do with the query.
//
// These tests load the real feature module in jsdom: the previous coverage in
// tiles.test.js re-implemented the filter, which is exactly why the bug slipped
// through.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const SEARCH_SRC = fs.readFileSync(path.join(ROOT, 'src/renderer/features/search/index.js'), 'utf8');

// A small catalog shaped like the real one: name + short PLA description.
const APPS = [
  { name: '12to11', desc: 'Run Wayland applications on an X server.' },
  { name: '7zip', desc: '7-Zip is a file archiver with a high compression ratio.' },
  { name: 'appversion', desc: 'Shows every app version, in sorted order.' },
  { name: 'avidemux', desc: 'Free video editor.' },
  { name: 'brave', desc: 'Privacy browser.' },
  { name: 'browseros', desc: 'A desktop built around the web.' },
  { name: 'cafe', desc: 'Local cafe finder.' },
  { name: 'café', desc: 'Café manager with an accent.' },
  { name: 'firefox', desc: 'Web browser.' },
  { name: 'gimp', desc: 'Image editor.' },
  { name: 'gimp-git', desc: 'Development build of GIMP.' },
  { name: 'veracrypt', desc: 'Disk encryption.' },
  { name: 'vermouth', desc: 'A cocktail recipe manager.' }
];

let dom = null;
let api = null;

function loadSearchModule() {
  dom = new JSDOM('<!DOCTYPE html><html><body><input id="searchInput" /></body></html>', {
    url: 'http://localhost',
    runScripts: 'dangerously'
  });
  dom.window.eval(SEARCH_SRC);
  return dom.window.features.search;
}

before(() => {
  api = loadSearchModule();
});

after(() => {
  if (dom) dom.window.close();
  dom = null;
});

const names = (apps) => Array.from(apps, (app) => app.name);

describe('search matching (issue #100)', () => {
  it('requires a word prefix, not a substring', () => {
    const result = names(api.matchApps(APPS, 'ver'));
    // "server" and "archiver" contain "ver" mid-word: they must not match.
    assert.ok(!result.includes('12to11'));
    assert.ok(!result.includes('7zip'));
    // The description "version" starts with "ver", so that app still matches.
    assert.ok(result.includes('appversion'));
  });

  it('ranks name matches before description-only matches', () => {
    const result = names(api.matchApps(APPS, 'ver'));
    assert.deepStrictEqual(result, ['veracrypt', 'vermouth', 'appversion']);
  });

  it('keeps description search useful', () => {
    const result = names(api.matchApps(APPS, 'browser'));
    assert.ok(result.includes('firefox'), 'firefox is found through its description');
    assert.ok(result.includes('brave'), 'brave is found through its description');
    assert.ok(result.includes('browseros'));
    // A name match comes first, even when alphabetical order would not.
    assert.strictEqual(result[0], 'browseros');
  });

  it('applies every query word (AND logic)', () => {
    assert.deepStrictEqual(names(api.matchApps(APPS, 'privacy browser')), ['brave']);
    assert.deepStrictEqual(names(api.matchApps(APPS, 'video editor')), ['avidemux']);
  });

  it('is case-insensitive', () => {
    assert.deepStrictEqual(names(api.matchApps(APPS, 'GIMP')), ['gimp', 'gimp-git']);
  });

  it('ignores accents', () => {
    const result = names(api.matchApps(APPS, 'cafe'));
    assert.ok(result.includes('cafe'));
    assert.ok(result.includes('café'));
  });

  it('puts an exact name first', () => {
    assert.strictEqual(names(api.matchApps(APPS, 'gimp'))[0], 'gimp');
  });

  it('returns the list unchanged for an empty query', () => {
    assert.deepStrictEqual(names(api.matchApps(APPS, '   ')), names(APPS));
  });

  it('skips null entries without crashing', () => {
    const veracrypt = APPS.find((app) => app.name === 'veracrypt');
    assert.deepStrictEqual(names(api.matchApps([null, veracrypt, undefined], 'vera')), ['veracrypt']);
  });
});

describe('search integration (real module, real input event)', () => {
  it('filters the rendered list and ranks it when the user types', () => {
    const window = dom.window;
    const state = { allApps: APPS, activeCategory: 'all', filtered: [], categoryOverride: null };
    const captured = { list: null };
    window.features.search.init({
      state,
      searchInput: window.document.getElementById('searchInput'),
      setAppList: (list) => { captured.list = list; },
      debounce: (fn) => fn,
      debounceDelay: 0
    });

    const input = window.document.getElementById('searchInput');
    input.focus();
    input.value = 'ver';
    input.dispatchEvent(new window.Event('input'));

    assert.ok(captured.list, 'the filtered list was rendered');
    assert.deepStrictEqual(names(captured.list), ['veracrypt', 'vermouth', 'appversion']);
    assert.deepStrictEqual(names(state.filtered), ['veracrypt', 'vermouth', 'appversion']);
  });
});
