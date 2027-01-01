const test = require('node:test');
const assert = require('node:assert/strict');
const { extractInvites, parseInvite, createContactFinder } = require('./discord-contacts');
const { buildGameEmbed } = require('./embed-format');

test('extracts genuine Discord invite hosts and deduplicates codes', () => {
  assert.deepEqual(extractInvites('https://discord.gg/AbC discord.com/invite/AbC https://evil.test/discord.gg/fake discord.gg.evil.test/no'),
    ['AbC']);
  assert.deepEqual(extractInvites('[Join](https://discordapp.com/invite/hello-123)'), ['hello-123']);
});

test('accepts only Discord invite URLs for scout-provided contacts', () => {
  assert.equal(parseInvite('https://discord.gg/duwcGCrvU9'), 'duwcGCrvU9');
  assert.equal(parseInvite('https://discord.com/invite/abc?x=1'), 'abc');
  assert.equal(parseInvite('https://discord.gg.evil.test/abc'), null);
  assert.equal(parseInvite('https://evil.test/discord.gg/abc'), null);
});

test('uses a saved scout-provided invite when Roblox sources are blocked', async () => {
  const find = createContactFinder({
    getManualInvite: id => id === 123 ? 'duwcGCrvU9' : null,
    getJson: async () => { throw new Error('Unauthorized'); },
    fetchInvite: async () => ({ guild: { name: 'Maze House' } })
  });
  const game = { id: 123, creator: { id: 456, type: 'Group' } };
  const contacts = await find(game);
  assert.equal(contacts.results[0].source, 'scout-provided invite');
  assert.match(buildGameEmbed({ ...game, contacts }).fields.find(f => f.name === 'Discord contact').value, /scout-provided invite/);
});

test('falls back to the creator profile and caches verified invites', async () => {
  let profileCalls = 0, inviteCalls = 0;
  const find = createContactFinder({
    getJson: async url => {
      if (url.includes('/social-links')) return { data: [] };
      profileCalls++; assert.match(url, /groups.roblox.com/); return { description: 'discord.gg/good' };
    },
    fetchInvite: async code => {
      inviteCalls++;
      if (code === 'bad') throw Object.assign(new Error('Unknown Invite'), { code: 10006 });
      return { guild: { name: 'Studio' } };
    }
  });
  const game = { id: 1, description: 'discord.gg/bad', creator: { id: 2, type: 'Group' } };
  const result = await find(game);
  assert.deepEqual(result.results, [{ code: 'good', source: 'creator profile', status: 'valid', guild: 'Studio' }]);
  await find(game);
  assert.equal(profileCalls, 1);
  assert.equal(inviteCalls, 2);
  const e = buildGameEmbed({ ...game, contacts: result });
  assert.match(e.fields.find(f => f.name === 'Discord contact').value, /discord.gg\/good/);
});

test('checks game and group social links and labels their source', async () => {
  const calls = [];
  const find = createContactFinder({
    getJson: async url => {
      calls.push(url);
      if (url.includes('/games/')) return { data: [{ url: 'https://youtube.com/example' }] };
      if (url.endsWith('/social-links')) return { data: [{ url: 'https://discord.gg/studio' }] };
      return { description: '' };
    },
    fetchInvite: async () => ({ guild: { name: 'Studio' } })
  });
  const game = { id: 123, creator: { id: 456, type: 'Group' } };
  const contacts = await find(game);
  assert.equal(contacts.results[0].source, 'group social links');
  assert.match(buildGameEmbed({ ...game, contacts }).fields.find(f => f.name === 'Discord contact').value, /group social links/);
  await find(game);
  assert.equal(calls.length, 3);
});

test('distinguishes verification failures from invalid invites and missing profiles', async () => {
  const find = createContactFinder({ getJson: async () => { throw new Error('offline'); },
    fetchInvite: async () => { throw new Error('offline'); } });
  const result = await find({ description: 'discord.gg/test', creator: { id: 2, type: 'User' } });
  assert.equal(result.results[0].status, 'unverified');
  assert.equal(result.incomplete, true);
});
