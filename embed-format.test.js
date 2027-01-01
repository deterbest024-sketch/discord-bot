const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGameEmbed, socialLinks, buildScoutingReport, buildScoutStatus } = require('./embed-format');

test('formats scouting reports with channel counts and distinct statuses', () => {
  const report = buildScoutingReport({ added: 3, channelCounts: [{ id: '123', count: 2 }, { id: '456', count: 1 }] });
  assert.match(report.description, /3.*candidates/);
  assert.equal(report.fields[0].value, '• <#123> · **2** games\n• <#456> · **1** game');
  assert.notEqual(buildScoutStatus('started').color, buildScoutStatus('stopped').color);
  assert.match(buildScoutStatus('stopped').description, /\/start/);
});

test('formats a numbered game with a large image and owner link', () => {
  const e = buildGameEmbed({ id: 12, rootPlaceId: 34, name: 'Example', score: 80,
    playing: 167, visits: 11877643, source: 'RoWatcher',
    creator: { id: 56, type: 'Group', name: 'Studio' } }, { number: 1, image: 'https://example.com/image.png' });
  assert.equal(e.title, '1. Example');
  assert.equal(e.url, 'https://www.roblox.com/games/34');
  assert.equal(e.image.url, 'https://example.com/image.png');
  assert.match(e.description, /Small candidate/);
  assert.equal(e.fields.find(f => f.name === 'Visits').value, '11,877,643');
  assert.match(e.fields.find(f => f.name === 'Creator').value, /roblox.com\/communities\/56/);
});

test('only links supported social hosts from the public description', () => {
  assert.deepEqual(socialLinks('https://discord.gg/test https://discord.gg.evil.test/x https://youtube.com/@studio'),
    ['[Discord](https://discord.gg/test)', '[YouTube](https://youtube.com/@studio)']);
  const e = buildGameEmbed({ id: 12, name: 'Lookup' });
  assert.match(e.fields.find(f => f.name === 'Creator').value, /Owner information unavailable/);
  assert.match(e.description, /Game lookup/);
});

test('explains the observed growth and displays vote totals', () => {
  const e = buildGameEmbed({ id: 12, score: 80, playing: 50, delta24: 10, visits: 25000, ageDays: 7,
    votes: { upVotes: 90, downVotes: 10 }, genre_l1: 'Simulation', favoritedCount: 1200 });
  assert.match(e.fields.find(f => f.name === 'Why this game?').value, /10 in 24h \(\+25%\)/);
  assert.match(e.fields.find(f => f.name === 'Like ratio').value, /90% · 90 \/ 100/);
  assert.equal(e.fields.find(f => f.name === 'Favorites').value, '1,200');
});
