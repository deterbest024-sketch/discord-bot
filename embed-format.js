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

function shortDescription(value) {
  return String(value || '').replace(/https?:\/\/\S+/gi, '').replace(/<[@#][^>]*>/g, '')
    .replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}
function dateLabel(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}
function rationale(game) {
  const reasons = [];
  if (game.delta24 > 0) {
    const previous = game.playing - game.delta24;
    const pct = previous > 0 ? ` (+${Math.round(game.delta24 / previous * 100)}%)` : '';
    reasons.push(`Players rose by ${game.delta24.toLocaleString('en-US')} in 24h${pct}.`);
  } else if (game.delta72 > 0) {
    reasons.push(`Local samples show ${game.delta72.toLocaleString('en-US')} more players over 2–4 days.`);
  }
  if (game.visits != null && game.visits <= 200000)
    reasons.push(`Still under 200K visits.`);
  if (game.ageDays != null && game.ageDays <= 30)
    reasons.push(`Created ${game.ageDays} days ago.`);
  return reasons.join(' ') || 'Review the game and its recent player history manually.';
}

function buildGameEmbed(game, { image, number } = {}) {
  const url = `https://www.roblox.com/games/${game.rootPlaceId || game.id}`;
  const name = (game.name || 'Roblox Game').slice(0, 240);
  const creator = game.creator;
  const owner = creator?.id && ['User', 'Group'].includes(creator.type)
    ? `[${markdownText(creator.name || String(creator.id))}](https://www.roblox.com/${creator.type === 'Group' ? 'communities' : 'users'}/${creator.id}${creator.type === 'User' ? '/profile' : ''})`
    : 'Owner information unavailable';
  const socials = socialLinks(game.description).filter(link => !link.startsWith('[Discord]'));
  const tier = game.score == null ? 'Game lookup'
    : game.playing >= 10 && game.playing <= 200 ? 'Small candidate' : 'Early growth candidate';
  const description = [`**${tier}** · [Play on Roblox](${url})`];
  if (game.source === 'RoWatcher') {
    const time = Number.isFinite(game.observedAt) ? ' · <t:' + Math.floor(game.observedAt / 1000) + ':R>' : '';
    description.push(`[Data: RoWatcher](https://rowatcher.com/games/${game.id})` + time);
  }
  const votes = game.votes;
  const voteTotal = votes && Number.isFinite(votes.upVotes) && Number.isFinite(votes.downVotes)
    ? votes.upVotes + votes.downVotes : null;
  const likes = voteTotal ? `${Math.round(votes.upVotes / voteTotal * 100)}% · ${votes.upVotes.toLocaleString('en-US')} / ${voteTotal.toLocaleString('en-US')}` : 'Unavailable';
  const genre = [game.genre_l1, game.genre_l2].filter(x => x && x !== 'All').join(' / ') ||
    (game.genre && game.genre !== 'All' ? game.genre : 'Unspecified');
  const dates = [dateLabel(game.created) && 'Created ' + dateLabel(game.created),
    dateLabel(game.updated) && 'Updated ' + dateLabel(game.updated)].filter(Boolean).join(' · ');
  const about = shortDescription(game.description);
  const fields = [
    { name: 'Players · CCU', value: (game.playing || 0).toLocaleString('en-US'), inline: true },
    { name: 'Visits', value: (game.visits || 0).toLocaleString('en-US'), inline: true },
    { name: 'Like ratio', value: likes, inline: true },
    { name: 'Creator', value: owner, inline: true },
    { name: 'Genre', value: markdownText(genre), inline: true },
    { name: 'Favorites', value: Number.isFinite(game.favoritedCount) ? game.favoritedCount.toLocaleString('en-US') : 'Unavailable', inline: true }
  ];
  if (dates) fields.push({ name: 'Dates', value: dates });
  if (about) fields.push({ name: 'Game description', value: markdownText(about) });
  if (game.score != null) fields.push({ name: 'Why this game?', value: rationale(game) });
  const contacts = game.contacts;
  const discord = (contacts?.results || []).map(item => {
    const source = ['creator profile', 'game social links', 'group social links'].includes(item.source)
      ? item.source : 'game description';
    if (item.status === 'valid') {
      const server = item.guild ? ' · ' + markdownText(item.guild.slice(0, 80)) : '';
      return `[Open Discord invite](https://discord.gg/${item.code}) · Valid${server} (from ${source})`;
    }
    if (item.status === 'invalid') return `Invite from ${source} is expired or invalid.`;
    return `[Discord invite](https://discord.gg/${item.code}) · Could not verify (from ${source})`;
  });
  fields.push({ name: 'Discord contact', value: discord.length ? discord.join('\n')
    : contacts?.incomplete ? 'No invite found in available sources. Some Roblox contact sources could not be checked.'
    : contacts ? 'No Discord invite found in the available public sources.' : 'Discord lookup unavailable.' });
  if (socials.length) fields.push({ name: 'Other links in game description', value: socials.join(' · ') });
  const result = {
    color: 0x5865f2, title: (number ? number + '. ' : '') + name, url,
    description: description.join('\n'), fields
  };
  const picture = image || game.iconUrl;
  if (typeof picture === 'string' && picture.startsWith('https://')) result.image = { url: picture };
  return result;
}
function buildScoutingReport({ added, channelCounts = [] }) {
  const destinations = channelCounts.map(({ id, count }) =>
    `• <#${id}> · **${count}** ${count === 1 ? 'game' : 'games'}`);
  return {
    color: 0x5865f2,
    title: '🔍 Scouting update',
    description: `Published **${added}** new ${added === 1 ? 'candidate' : 'candidates'}.`,
    fields: destinations.length ? [{ name: 'Batch channels', value: destinations.join('\n') }] : [],
    footer: { text: 'Roblox scouting · Review candidates before contacting creators' },
    timestamp: new Date().toISOString()
  };
}

function buildScoutStatus(state) {
  const statuses = {
    started: { color: 0x2ecc71, title: '✅ Automatic scouting started',
      description: 'New searches will run every **7 minutes**. Candidates will be posted in their batch channels.' },
    stopped: { color: 0xe74c3c, title: '🛑 Automatic scouting stopped',
      description: 'Automatic searches are paused. Use `/start` to resume scouting.' },
    running: { color: 0x3498db, title: '🔵 Automatic scouting is running',
      description: 'The scout is already active. Use `/status` to see its current phase.' },
    idle: { color: 0x95a5a6, title: '⏸️ Automatic scouting is stopped',
      description: 'Use `/start` to begin automatic scouting.' }
  };
  if (!statuses[state]) throw new Error('Unknown scout status');
  return { ...statuses[state], footer: { text: 'Roblox scouting' }, timestamp: new Date().toISOString() };
}

module.exports = { buildGameEmbed, socialLinks, buildScoutingReport, buildScoutStatus };
