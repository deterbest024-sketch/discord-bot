// Scouting scores are screening heuristics. Ads and quality require human review.
const DAY = 86400000;
const PAGES = [10, 30, 40, 50];
const DAILY_LIMIT = 250;

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function timestamp(value) {
  if (!value) return NaN;
  const text = String(value);
  return Date.parse(/^\d{4}-\d\d-\d\dT/.test(text) && !/(Z|[+-]\d\d:\d\d)$/i.test(text) ? text + 'Z' : text);
}
function normalizeWatcher(g) {
  return {
    id: number(g.universeId), rootPlaceId: number(g.rootPlaceId),
    name: g.name, description: g.description || '', genre: g.genre || '',
    created: g.robloxCreatedAt, playing: number(g.playing), visits: number(g.visits),
    iconUrl: g.iconUrl, delta24: number(g.ccuDelta24h), percent24: number(g.ccuDeltaPercent24h),
    observedAt: timestamp(g.lastScraped), source: 'RoWatcher'
  };
}
function normalizeRoblox(g) {
  return {
    id: number(g.id), rootPlaceId: number(g.rootPlaceId), name: g.name,
    description: g.description || '', genre: g.genre || '', created: g.created,
    playing: number(g.playing), visits: number(g.visits), observedAt: Date.now(),
    source: 'Roblox'
  };
}

function scoreCandidate(g, { now = Date.now(), ageDays = 60, adAt = 0, delta72 = null } = {}) {
  const age = (now - timestamp(g.created)) / DAY;
  if (!Number.isSafeInteger(g.id) || g.id <= 0 || !Number.isFinite(age) || age < 0 || age > ageDays ||
      g.playing === null || g.visits === null || g.playing < 0 || g.visits < 0) return null;
  // Broad guardrails keep established hits out of the scouting feed.
  if (g.playing > 5000 || g.visits > 2000000) return null;
  const ad = adAt > 0 && now - adAt >= 0 && now - adAt <= 2 * DAY;
  const growing24 = g.delta24 != null && g.delta24 > 0;
  const growing72 = delta72 != null && delta72 > 0;
  if (!ad && !growing24 && !growing72) return null;
  const rapidGrowth = (growing24 && (g.delta24 >= 100 || (g.percent24 || 0) >= 20)) || (delta72 != null && delta72 >= 50);
  if (g.playing > 200 && !ad && !rapidGrowth) return null;
  let score = age <= 14 ? 30 : age <= 30 ? 23 : age <= 60 ? 16 : 8;
  score += g.playing >= 10 && g.playing <= 200 ? 25 : g.playing <= 2000 && g.playing >= 10 ? 12 : 2;
  score += g.visits <= 200000 ? 20 : g.visits <= 1000000 ? 9 : 2;
  if (growing24) score += 10 + Math.min(15, Math.log2(1 + g.delta24) * 2);
  if (growing72) score += 15;
  if (ad) score += 35;
  const concept = /simulator|tycoon|build|collect|farm|factory|craft|hatch|grow/i.test((g.name || '') + ' ' + (g.genre || ''));
  if (concept) score += 5;
  if (score < 45) return null;
  return { ...g, ageDays: Math.floor(age), score: Math.round(Math.min(100, score)), adAt: ad ? adAt : 0, delta72 };
}

function createScout({ db, getJson, details, ageDays = 60 }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scout_samples (
      game_id INTEGER, hour INTEGER, playing INTEGER, PRIMARY KEY (game_id, hour)
    );
    CREATE TABLE IF NOT EXISTS scout_manual (
      game_id INTEGER PRIMARY KEY, ad_at INTEGER DEFAULT 0, added_at INTEGER, game_json TEXT
    );
    CREATE TABLE IF NOT EXISTS scout_budget (day TEXT PRIMARY KEY, count INTEGER NOT NULL);
  `);
  const getSetting = name => db.prepare('SELECT value FROM settings WHERE name = ?').get(name)?.value || 0;
  const setSetting = (name, value) => db.prepare('INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)').run(name, value);
  function reserveRequest() {
    const day = new Date().toISOString().slice(0, 10);
    db.prepare('INSERT OR IGNORE INTO scout_budget (day, count) VALUES (?, 0)').run(day);
    const result = db.prepare('UPDATE scout_budget SET count = count + 1 WHERE day = ? AND count < ?').run(day, DAILY_LIMIT);
    if (!result.changes) throw new Error('RoWatcher daily request budget reached');
  }
  async function watcherCandidates(signal) {
    if (getSetting('rowatcher_blocked_until') > Date.now()) throw new Error('RoWatcher cooldown active');
    const all = [];
    // Alternate two pages and one page per scan to stay within the daily budget.
    const scan = getSetting('rowatcher_scan_count');
    const pageCount = scan % 2 === 0 ? 2 : 1;
    setSetting('rowatcher_scan_count', scan + 1);
    let cursor = getSetting('rowatcher_page_cursor') % PAGES.length;
    for (let i = 0; i < pageCount; i++) {
      const page = PAGES[cursor];
      try {
        reserveRequest();
        cursor = (cursor + 1) % PAGES.length;
        setSetting('rowatcher_page_cursor', cursor);
        const result = await getJson('https://rowatcher.com/api/v1/games', { sort: 'ccuDelta24h', page: String(page) }, signal);
        for (const g of result.data || []) {
          const normalized = normalizeWatcher(g);
          if (Number.isFinite(normalized.observedAt) && Date.now() - normalized.observedAt <= 2 * DAY)
            all.push(normalized);
        }
      } catch (error) {
        if (error.status === 429 || error.status === 403) {
          const midnight = new Date();
          midnight.setUTCHours(24, 0, 0, 0);
          setSetting('rowatcher_blocked_until', Math.max(midnight.getTime(), Date.now() + (error.retryAfterMs || 0)));
        }
        if (signal?.aborted) throw error;
        if (all.length) return { candidates: all, error: error.message };
        throw error;
      }
    }
    return { candidates: all, error: null };
  }
  function rank(candidates) {
    const now = Date.now(), unique = new Map();
    for (const g of candidates) {
      if (!g.id || g.playing === null || !Number.isFinite(g.observedAt) || g.observedAt > now + 300000) continue;
      const previous = unique.get(g.id);
      // Keep the recent provider snapshot when it supplies growth history.
      const recentWatcher = x => x.source === 'RoWatcher' && now - x.observedAt <= DAY && x.delta24 != null;
      if (!previous || (recentWatcher(g) && !recentWatcher(previous)) ||
          (!recentWatcher(previous) && g.observedAt > previous.observedAt) ||
          (recentWatcher(g) && recentWatcher(previous) && g.observedAt > previous.observedAt)) unique.set(g.id, g);
    }
    const insert = db.prepare('INSERT OR REPLACE INTO scout_samples (game_id, hour, playing) VALUES (?, ?, ?)');
    const historical = db.prepare(`SELECT playing FROM scout_samples WHERE game_id = ? AND hour BETWEEN ? AND ?
      ORDER BY ABS(hour - ?) LIMIT 1`);
    const manual = db.prepare('SELECT ad_at FROM scout_manual WHERE game_id = ?');
    const ranked = [];
    for (const g of unique.values()) {
      const hour = Math.floor(g.observedAt / 3600000);
      const old = historical.get(g.id, hour - 96, hour - 48, hour - 72);
      const delta72 = old ? g.playing - old.playing : null;
      insert.run(g.id, hour, g.playing);
      const result = scoreCandidate(g, { now, ageDays, adAt: manual.get(g.id)?.ad_at || 0, delta72 });
      if (result) ranked.push(result);
    }
    db.prepare('DELETE FROM scout_samples WHERE hour < ?').run(Math.floor((now - 8 * DAY) / 3600000));
    return ranked.sort((a, b) => b.score - a.score || a.ageDays - b.ageDays);
  }
  async function discover(signal) {
    let candidates = [], providerError = null;
    try {
      const result = await watcherCandidates(signal);
      candidates = result.candidates;
      providerError = result.error;
    }
    catch (error) { if (signal?.aborted) throw error; providerError = error.message; }
    const rows = db.prepare('SELECT game_json FROM scout_manual ORDER BY added_at DESC LIMIT 50').all();
    if (rows.length) {
      try {
        const ids = rows.map(row => JSON.parse(row.game_json).id);
        candidates.push(...(await details(ids, signal)).map(normalizeRoblox));
      } catch (error) {
        if (signal?.aborted) throw error;
        console.warn('Manual game refresh:', error.message);
      }
    }
    return { games: rank(candidates), providerError, examined: new Set(candidates.map(g => g.id)).size };
  }
  async function addManual(input, adObserved, signal) {
    let id;
    if (/^\d+$/.test(input)) id = number(input);
    else {
      let url;
      try { url = new URL(input); } catch { throw new Error('Enter a Roblox game URL or universe ID.'); }
      const match = url.pathname.match(/^\/games\/(\d+)(?:\/|$)/);
      if (url.protocol !== 'https:' || !['roblox.com', 'www.roblox.com'].includes(url.hostname) || !match)
        throw new Error('Enter a Roblox game URL or universe ID.');
      const result = await getJson('https://apis.roblox.com/universes/v1/places/' + match[1] + '/universe', {}, signal);
      id = number(result.universeId);
    }
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid universe ID.');
    const [game] = await details([id], signal);
    if (!game) throw new Error('Game not found.');
    const normalized = normalizeRoblox(game), now = Date.now();
    db.prepare(`INSERT INTO scout_manual (game_id, ad_at, added_at, game_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(game_id) DO UPDATE SET ad_at = CASE WHEN excluded.ad_at > 0 THEN excluded.ad_at ELSE scout_manual.ad_at END,
      added_at = excluded.added_at, game_json = excluded.game_json`)
      .run(id, adObserved ? now : 0, now, JSON.stringify(normalized));
    return normalized;
  }
  return { discover, addManual, rank };
}
module.exports = { createScout, scoreCandidate, normalizeWatcher, normalizeRoblox };
