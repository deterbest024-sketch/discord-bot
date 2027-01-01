const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGameEmbed, socialLinks } = require('./embed-format');

test('formats a numbered game with a large image and owner link', () => {
  const e = buildGameEmbed({ id: 12, rootPlaceId: 34, name: 'Example', score: 80,
    playing: 167, visits: 11877643, source: 'RoWatcher',
    creator: { id: 56, type: 'Group', name: 'Studio' } }, { number: 1, image: 'https://example.com/image.png' });
  assert.equal(e.title, '1. Example');
  assert.equal(e.url, 'https://www.roblox.com/games/34');
  assert.equal(e.image.url, 'https://example.com/image.png');
  assert.match(e.description, /Matches filters/);
  assert.match(e.description, /11,877,643/);
  assert.match(e.fields[0].value, /roblox.com\/communities\/56/);
});

test('only links supported social hosts from the public description', () => {
  assert.deepEqual(socialLinks('https://discord.gg/test https://discord.gg.evil.test/x https://youtube.com/@studio'),
    ['[Discord](https://discord.gg/test)', '[YouTube](https://youtube.com/@studio)']);
  const e = buildGameEmbed({ id: 12, name: 'Lookup' });
  assert.match(e.fields[0].value, /Owner information unavailable/);
  assert.match(e.description, /Game lookup/);
});
