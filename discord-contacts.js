function extractInvites(text) {
  const codes = new Set();
  const pattern = /(?<![a-z0-9_./@-])(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([a-z0-9_-]{2,100})(?![a-z0-9_-])/gi;
  for (const match of String(text || '').matchAll(pattern)) {
    codes.add(match[1]);
    if (codes.size >= 2) break;
  }
  return [...codes];
}

function parseInvite(value) {
  const match = String(value || '').trim().match(/^https:\/\/(?:discord\.gg|discord(?:app)?\.com\/invite)\/([a-z0-9_-]{2,100})\/?(?:\?[^#\s]*)?$/i);
  return match?.[1] || null;
}

function createContactFinder({ getJson, fetchInvite, getManualInvite = () => null, now = Date.now }) {
  const profiles = new Map(), invites = new Map(), socialLists = new Map();
  function cached(map, key) {
    const item = map.get(key);
    if (!item || item.until <= now()) { map.delete(key); return undefined; }
    return item.value;
  }
  function save(map, key, value, ttl) {
    if (map.size >= 500) map.delete(map.keys().next().value);
    map.set(key, { value, until: now() + ttl });
    return value;
  }
  async function profileDescription(creator, signal) {
    if (!Number.isSafeInteger(creator?.id) || !['User', 'Group'].includes(creator.type)) return null;
    const key = creator.type + ':' + creator.id;
    const hit = cached(profiles, key);
    if (hit !== undefined) return hit;
    const url = creator.type === 'Group' ? 'https://groups.roblox.com/v1/groups/' : 'https://users.roblox.com/v1/users/';
    try {
      const data = await getJson(url + creator.id, {}, signal);
      return save(profiles, key, { description: data.description || '' }, 6 * 3600000);
    } catch (error) {
      if (signal?.aborted) throw error;
      return save(profiles, key, null, 10 * 60000);
    }
  }
  async function check(code) {
    const hit = cached(invites, code);
    if (hit !== undefined) return hit;
    try {
      const invite = await fetchInvite(code);
      const result = invite.guild
        ? { status: 'valid', guild: invite.guild.name || null }
        : { status: 'invalid' };
      return save(invites, code, result, 30 * 60000);
    } catch (error) {
      const invalid = Number(error.code) === 10006;
      return save(invites, code, { status: invalid ? 'invalid' : 'unverified' }, invalid ? 30 * 60000 : 60000);
    }
  }
  async function socialDescriptions(url, signal) {
    const hit = cached(socialLists, url);
    if (hit !== undefined) return hit;
    try {
      const response = await getJson(url, {}, signal);
      const links = Array.isArray(response) ? response : response?.data || [];
      const text = links.filter(link => typeof link?.url === 'string').map(link => link.url).join('\n');
      return save(socialLists, url, text, 60 * 60000);
    } catch (error) {
      if (signal?.aborted) throw error;
      return save(socialLists, url, null, 10 * 60000);
    }
  }
  return async function findContacts(game, signal) {
    const results = [];
    const seen = new Set();
    async function inspect(description, source) {
      for (const code of extractInvites(description)) {
        if (seen.has(code) || results.length >= 4) continue;
        if (signal?.aborted) throw new Error('Stopped');
        seen.add(code);
        results.push({ code, source, ...await check(code) });
      }
    }
    const manual = getManualInvite(game.id);
    if (manual) await inspect('https://discord.gg/' + manual, 'scout-provided invite');
    await inspect(game.description, 'game description');
    let incomplete = false;
    if (!results.some(item => item.status === 'valid') && Number.isSafeInteger(game.id) && game.id > 0) {
      const links = await socialDescriptions(`https://games.roblox.com/v1/games/${game.id}/social-links/list`, signal);
      if (links === null) incomplete = true;
      else await inspect(links, 'game social links');
    }
    if (!results.some(item => item.status === 'valid')) {
      const profile = await profileDescription(game.creator, signal);
      if (profile) await inspect(profile.description, 'creator profile');
      else incomplete = true;
    }
    if (!results.some(item => item.status === 'valid') && game.creator?.type === 'Group' &&
        Number.isSafeInteger(game.creator.id) && game.creator.id > 0) {
      const links = await socialDescriptions(`https://groups.roblox.com/v1/groups/${game.creator.id}/social-links`, signal);
      if (links === null) incomplete = true;
      else await inspect(links, 'group social links');
    }
    const valid = results.filter(item => item.status === 'valid');
    return { results: (valid.length ? valid : results).slice(0, 2), incomplete };
  };
}
module.exports = { extractInvites, parseInvite, createContactFinder };
