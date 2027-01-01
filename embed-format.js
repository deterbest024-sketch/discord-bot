function markdownText(value) {
  return String(value).replace(/[\\`*_~|\[\]]/g, '\\$&');
}

function socialLinks(description) {
  const links = new Map();
  for (const match of String(description || '').matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[.,;!?]+$/, ''));
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      const label = host === 'discord.gg' || (host === 'discord.com' && url.pathname.startsWith('/invite/')) ? 'Discord'
        : ['x.com', 'twitter.com'].includes(host) ? 'X'
        : ['youtube.com', 'youtu.be'].includes(host) ? 'YouTube'
        : host === 'twitch.tv' ? 'Twitch' : host === 'guilded.gg' ? 'Guilded' : null;
      if (label && url.href.length <= 160 && url.protocol === 'https:' && !url.username && !url.password && !links.has(label))
        links.set(label, url.href.replace(/[()]/g, c => c === '(' ? '%28' : '%29'));
    } catch {}
  }
  return [...links].map(([label, url]) => `[${label}](${url})`);
}

function buildGameEmbed(game, { image, number } = {}) {
  const url = `https://www.roblox.com/games/${game.rootPlaceId || game.id}`;
  const name = (game.name || 'Roblox Game').slice(0, 240);
  const creator = game.creator;
  const owner = creator?.id && ['User', 'Group'].includes(creator.type)
    ? `[${markdownText(creator.name || String(creator.id))}](https://www.roblox.com/${creator.type === 'Group' ? 'communities' : 'users'}/${creator.id}${creator.type === 'User' ? '/profile' : ''})`
    : 'Owner information unavailable';
  const socials = socialLinks(game.description);
  const description = [
    `**Status:** ${game.score != null ? 'Matches filters' : 'Game lookup'}`,
    `**Players:** ${(game.playing || 0).toLocaleString('en-US')}`,
    `**Visits:** ${(game.visits || 0).toLocaleString('en-US')}`,
    '', `[Play on Roblox](${url})`
  ];
  if (game.source === 'RoWatcher') {
    const time = Number.isFinite(game.observedAt) ? ' · <t:' + Math.floor(game.observedAt / 1000) + ':R>' : '';
    description.push(`[Data: RoWatcher](https://rowatcher.com/games/${game.id})` + time);
  }
  const result = {
    color: 0x5865f2, title: (number ? number + '. ' : '') + name, url,
    description: description.join('\n'),
    fields: [{ name: 'Owner / Social contacts', value: owner + '\n' +
      (socials.length ? 'Links in game description: ' + socials.join(' · ')
        : 'No social links found in the available game description. Check the Roblox page for additional links.') }]
  };
  const picture = image || game.iconUrl;
  if (typeof picture === 'string' && picture.startsWith('https://')) result.image = { url: picture };
  return result;
}
module.exports = { buildGameEmbed, socialLinks };
