const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { scoreCandidate, createScout, normalizeWatcher } = require('./scout');
const DAY = 86400000;
const now = Date.now();
const base = { id: 123, name: 'Build a Farm', created: new Date(now - 10 * DAY).toISOString(),
  playing: 50, visits: 50000, delta24: 15 };

test('screens for young, small and growing games', () => {
  assert.ok(scoreCandidate(base, { now }));
  assert.equal(scoreCandidate({ ...base, created: new Date(now - 90 * DAY).toISOString() }, { now }), null);
  assert.equal(scoreCandidate({ ...base, delta24: 0 }, { now }), null);
  assert.ok(scoreCandidate({ ...base, playing: 900, delta24: 1 }, { now }));
  assert.ok(scoreCandidate({ ...base, playing: 900, delta24: 150 }, { now }));
  assert.ok(scoreCandidate({ ...base, delta24: 0 }, { now, adAt: now }));
  assert.equal(scoreCandidate({ ...base, visits: 3000000 }, { now }), null);
});

test('includes both ends of the CCU and visits ranges', () => {
  for (const [playing, visits] of [[20, 20000], [2000, 1000000], [100, 100000], [1500, 800000]])
    assert.ok(scoreCandidate({ ...base, playing, visits }, { now }));
  for (const [playing, visits] of [[19, 20000], [2001, 20000], [20, 19999], [20, 1000001]])
    assert.equal(scoreCandidate({ ...base, playing, visits }, { now }), null);
});

test('normalizes provider timestamps and metrics', () => {
  const g = normalizeWatcher({ universeId: 123, rootPlaceId: 456, robloxCreatedAt: base.created,
    lastScraped: new Date(now).toISOString(), playing: 50, visits: 50000, ccuDelta24h: 15 });
  assert.equal(g.id, 123);
  assert.equal(g.observedAt, now);
  assert.equal(g.delta24, 15);
});

test('tracks manually observed ads when the provider becomes unavailable', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (name TEXT PRIMARY KEY, value INTEGER)');
  let calls = 0;
  const scout = createScout({ db,
    getJson: async () => {
      if (++calls > 1) throw Object.assign(new Error('rate limited'), { status: 429 });
      return { data: [{ universeId: 123, rootPlaceId: 456, name: base.name,
        robloxCreatedAt: base.created, lastScraped: new Date(now).toISOString(),
        playing: 50, visits: 50000, ccuDelta24h: 15 }] };
    },
    details: async () => [{ ...base, created: base.created }]
  });
  await scout.addManual('123', true);
  const first = await scout.discover();
  assert.equal(first.games[0].source, 'RoWatcher');
  const result = await scout.discover();
  assert.equal(result.providerError, 'rate limited');
  assert.equal(result.games.length, 1);
  assert.ok(result.games[0].adAt);
  assert.equal(result.games[0].source, 'Roblox');
  assert.equal(db.prepare('SELECT count(*) AS n FROM scout_budget').get().n, 1);
  db.close();
});

test('rotates one provider page per seven-minute scan', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (name TEXT PRIMARY KEY, value INTEGER)');
  const pages = [];
  const scout = createScout({ db, getJson: async (_, params) => {
    pages.push(Number(params.page));
    return { data: [] };
  }, details: async () => [] });
  for (let i = 0; i < 4; i++) await scout.discover();
  assert.deepEqual(pages, [10, 30, 40, 50]);
  assert.equal(db.prepare('SELECT count FROM scout_budget').get().count, 4);
  db.close();
});
