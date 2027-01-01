const { Client, GatewayIntentBits, EmbedBuilder, SlashCommandBuilder, Events, PermissionFlagsBits } = require('discord.js');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: sleep } = require('node:timers/promises');
const { createScout, normalizeRoblox } = require('./scout');
const { buildGameEmbed } = require('./embed-format');
const { createContactFinder, parseInvite } = require('./discord-contacts');
const { drainRound, BATCH_DELAY_MS } = require('./scout-round');
const { batchCategory } = require('./batch-category');

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '1551941364181237842';
const AGE_DAYS = Math.max(1, Number(process.env.MAX_GAME_AGE_DAYS) || 60);
const INTERVAL = Math.max(3000, (Number(process.env.REQUEST_INTERVAL) || 5) * 1000);
const SEARCH_INTERVAL_MS = 7 * 60 * 1000;
const BATCH_SIZE = 10, MAX_IDS = 300, MAX_PAGES = 30;
const WORDS = ['obby', 'simulator', 'tycoon', 'roleplay', 'horror', 'survival', 'adventure', 'building', 'pet', 'racing'];
const db = new DatabaseSync('roblox_discovery.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS games (game_id INTEGER PRIMARY KEY, keyword TEXT, name TEXT, players INTEGER, visits INTEGER, image TEXT);
  CREATE TABLE IF NOT EXISTS batches (batch_no INTEGER PRIMARY KEY, keyword TEXT, channel_id TEXT, game_count INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value INTEGER);
  CREATE TABLE IF NOT EXISTS creators (id INTEGER, type TEXT, PRIMARY KEY (id, type));
  CREATE TABLE IF NOT EXISTS game_contacts (game_id INTEGER PRIMARY KEY, invite_code TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS scout_runtime (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, channel_id TEXT NOT NULL);
  INSERT OR IGNORE INTO settings (name, value) VALUES ('next_batch', 1);
`);

// One queue for all Roblox requests, including manual and automatic scans.
let queue = Promise.resolve(), nextRequest = 0, rateLimitStreak = 0;
let searchBlockedUntil = 0, searchFailures = 0;
const SEARCH_PATH = '/search-api/omni-search';
const CHART_PATH = '/explore-api/v1/get-sorts';
let chartBlockedUntil = 0, chartCacheUntil = 0, chartIds = [];
function searchCooldownError() {
  const error = new Error('Roblox search is cooling down');
  error.rateLimited = true;
  error.permanent = true;
  return error;
}
function retryDelay(value, fallback) {
  if (!value) return fallback;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : fallback;
}
function getJson(url, params = {}, signal) {
  const run = async () => {
    const target = new URL(url);
    if (target.pathname === SEARCH_PATH && Date.now() < searchBlockedUntil) throw searchCooldownError();
    if (target.pathname === CHART_PATH && Date.now() < chartBlockedUntil) throw searchCooldownError();
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(Math.max(0, nextRequest - Date.now()), undefined, { signal });
      try {
        const timeout = AbortSignal.timeout(40000);
        const response = await fetch(target, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if (target.hostname === 'rowatcher.com' && [403, 429].includes(response.status)) {
          const error = new Error('RoWatcher HTTP ' + response.status);
          error.status = response.status;
          error.permanent = true;
          error.retryAfterMs = retryDelay(response.headers.get('retry-after'), 0);
          await response.body?.cancel();
          throw error;
        }
        if (response.status === 429 && target.pathname === CHART_PATH) {
          chartBlockedUntil = Date.now() + Math.max(900000, retryDelay(response.headers.get('retry-after'), 0));
          await response.body?.cancel();
          console.log('Roblox Charts HTTP 429. Paused for at least 15 minutes.');
          throw searchCooldownError();
        }
        if (response.status === 429 && target.pathname === SEARCH_PATH) {
          searchFailures++;
          const delay = Math.max(Math.min(3600000, 900000 * 2 ** Math.min(searchFailures - 1, 2)),
            retryDelay(response.headers.get('retry-after'), 0));
          searchBlockedUntil = Date.now() + delay + Math.random() * 1000;
          await response.body?.cancel();
          console.log(`Roblox search HTTP 429. Paused for ${Math.ceil((searchBlockedUntil - Date.now()) / 1000)}s; using Charts.`);
          throw searchCooldownError();
        }
        if (response.status === 400 && target.pathname === SEARCH_PATH) {
          searchBlockedUntil = Date.now() + 900000;
          await response.body?.cancel();
          console.log('Roblox search HTTP 400. Pausing search for 15 minutes; using Charts.');
          throw searchCooldownError();
        }
        if (response.status === 429 || response.status >= 500) {
          if (response.status === 429) rateLimitStreak++;
          const minimum = response.status === 429
            ? Math.min(900000, 60000 * 2 ** Math.min(rateLimitStreak - 1, 4))
            : 3000 * 2 ** attempt;
          const delay = Math.max(minimum, retryDelay(response.headers.get('retry-after'), minimum));
          nextRequest = Date.now() + Math.max(INTERVAL, delay) + Math.random() * 1000;
          await response.body?.cancel();
          console.log(`Roblox HTTP ${response.status} at ${target.hostname}${target.pathname}. Cooldown: ${Math.ceil((nextRequest - Date.now()) / 1000)}s`);
          if (attempt >= 2) {
            const error = new Error(`Roblox HTTP ${response.status}; cooldown active`);
            error.permanent = true;
            error.rateLimited = response.status === 429;
            throw error;
          }
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`Roblox HTTP ${response.status}`);
          error.permanent = true;
          throw error;
        }
        const data = await response.json();
        if (target.pathname === SEARCH_PATH) searchFailures = 0;
        rateLimitStreak = 0;
        return data;
      } catch (error) {
        if (signal?.aborted || error.permanent || attempt === 4) throw error;
        nextRequest = Math.max(nextRequest, Date.now() + 3000 * 2 ** attempt);
      } finally {
        nextRequest = Math.max(nextRequest, Date.now() + INTERVAL);
      }
    }
  };
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}
function collectIds(obj, universes, places) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { for (const item of obj) collectIds(item, universes, places); return; }
  const entries = Object.entries(obj);
  const hasUniverse = entries.some(([k, v]) => k.toLowerCase() === 'universeid' && Number(v) > 0);
  for (const [key, value] of entries) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) {
      if (key.toLowerCase() === 'universeid') universes.add(id);
      else if (!hasUniverse && ['placeid', 'rootplaceid'].includes(key.toLowerCase())) places.add(id);
    }
    if (typeof value === 'object') collectIds(value, universes, places);
  }
}
async function search(keyword, signal) {
  if (Date.now() < searchBlockedUntil) throw searchCooldownError();
  const universes = new Set(), places = new Set(), sessionId = require('node:crypto').randomUUID();
  let token = '';
  for (let page = 0; page < MAX_PAGES && universes.size < MAX_IDS; page++) {
    let data;
    try {
      data = await getJson('https://apis.roblox.com/search-api/omni-search',
        { searchQuery: keyword, sessionId, pageToken: token, pageType: 'Game' }, signal);
    } catch (error) {
      if (page > 0 && !signal?.aborted && (universes.size || places.size)) break;
      throw error;
    }
    collectIds(data, universes, places);
    if (!data.nextPageToken || data.nextPageToken === token) break;
    token = data.nextPageToken;
  }
  for (const place of places) {
    if (universes.size >= MAX_IDS) break;
    try {
      const data = await getJson(`https://apis.roblox.com/universes/v1/places/${place}/universe`, {}, signal);
      if (data.universeId) universes.add(Number(data.universeId));
    } catch (error) { if (signal?.aborted || error.rateLimited) throw error; console.warn('Place lookup:', error.message); }
  }
  return [...universes].slice(0, MAX_IDS);
}
// Public universe IDs used to seed creator discovery when search is unavailable.
const SEED_UNIVERSES = [703124385, 9826773514, 3439336249, 10766009412, 6183826828, 8670559025, 12060141, 2761859108];
function rememberCreators(games) {
  const insert = db.prepare('INSERT OR IGNORE INTO creators (id, type) VALUES (?, ?)');
  for (const game of games) {
    const c = game.creator;
    if (Number.isSafeInteger(c?.id) && ['User', 'Group'].includes(c.type)) insert.run(c.id, c.type);
  }
}
async function creatorCandidates(keyword, signal) {
  let creators = db.prepare('SELECT * FROM creators ORDER BY id, type').all();
  if (!creators.length) {
    rememberCreators(await details(SEED_UNIVERSES, signal));
    creators = db.prepare('SELECT * FROM creators ORDER BY id, type').all();
  }
  if (!creators.length) throw new Error('No public creators available for fallback');
  const offset = db.prepare("SELECT value FROM settings WHERE name = 'creator_offset'").get()?.value || 0;
  db.prepare("INSERT OR REPLACE INTO settings (name, value) VALUES ('creator_offset', ?)").run((offset + 3) % creators.length);
  const ids = new Set();
  for (let i = 0; i < Math.min(3, creators.length); i++) {
    const creator = creators[(offset + i) % creators.length];
    const url = creator.type === 'Group'
      ? `https://games.roblox.com/v2/groups/${creator.id}/gamesV2`
      : `https://games.roblox.com/v2/users/${creator.id}/games`;
    const data = await getJson(url, { accessFilter: 'Public', limit: 50, sortOrder: 'Desc' }, signal);
    for (const game of data.data || []) if (Number.isSafeInteger(game.id)) ids.add(game.id);
  }
  return [...ids];
}
async function chartCandidates(signal) {
  if (Date.now() < chartCacheUntil) return chartIds;
  const data = await getJson('https://apis.roblox.com/explore-api/v1/get-sorts',
    { sessionId: require('node:crypto').randomUUID(), device: 'computer' }, signal);
  const ids = new Set();
  for (const sort of data.sorts || []) {
    if (!['up-and-coming', 'top-trending'].includes(sort.sortId)) continue;
    for (const game of sort.games || []) if (Number.isSafeInteger(game.universeId)) ids.add(game.universeId);
  }
  chartIds = [...ids];
  chartCacheUntil = Date.now() + 600000;
  return chartIds;
}
async function details(ids, signal) {
  if (!ids.length) return [];
  const data = await getJson('https://games.roblox.com/v1/games', { universeIds: ids.join(',') }, signal);
  return data.data || [];
}
async function thumbnails(ids, signal) {
  if (!ids.length) return {};
  try {
    const data = await getJson('https://thumbnails.roblox.com/v1/games/multiget/thumbnails',
      { universeIds: ids.join(','), countPerUniverse: '1', defaults: 'true', size: '768x432', format: 'Png', isCircular: 'false' }, signal);
    return Object.fromEntries((data.data || []).filter(x => x.thumbnails?.some(t => t.imageUrl))
      .map(x => [x.universeId, x.thumbnails.find(t => t.imageUrl).imageUrl]));
  } catch (error) { if (signal?.aborted) throw error; console.warn('Thumbnails:', error.message); return {}; }
}
async function gameVotes(ids, signal) {
  if (!ids.length) return {};
  try {
    const result = await getJson('https://games.roblox.com/v1/games/votes', { universeIds: ids.join(',') }, signal);
    return Object.fromEntries((result.data || []).map(v => [v.id, v]));
  } catch (error) { if (signal?.aborted) throw error; console.warn('Game votes:', error.message); return {}; }
}
const scout = createScout({ db, getJson, details, ageDays: AGE_DAYS });
async function discover(keyword, signal) {
  const result = await scout.discover(signal);
  if (result.providerError) console.warn(result.providerError);
  if (!result.games.length && result.providerError && !signal?.aborted) {
    try {
      const ids = await chartCandidates(signal), candidates = [];
      for (let i = 0; i < ids.length; i += 50)
        candidates.push(...(await details(ids.slice(i, i + 50), signal)).map(normalizeRoblox));
      result.games = scout.rank(candidates);
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn('Charts fallback:', error.message);
    }
  }
  return { ...result, batchKeyword: 'scouting' };
}
function embed(game, image, number) {
  return new EmbedBuilder(buildGameEmbed(game, { image, number }));
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const findContacts = createContactFinder({ getJson, fetchInvite: code => client.fetchInvite(code),
  getManualInvite: id => db.prepare('SELECT invite_code FROM game_contacts WHERE game_id = ?').get(id)?.invite_code });
let publishQueue = Promise.resolve();
async function publish(guild, games, keyword, signal, skipped = new Set()) {
  const run = async () => {
    let added = 0;
    const channels = new Set();
    const fresh = games.filter(g => !skipped.has(g.id) && !db.prepare('SELECT 1 FROM games WHERE game_id = ?').get(g.id)).slice(0, 5);
    for (let i = 0; i < fresh.length; i += 50) {
      const group = fresh.slice(i, i + 50);
      const ids = group.map(g => g.id);
      let metadata = {};
      try { metadata = Object.fromEntries((await details(ids, signal)).map(g => [g.id, g])); }
      catch (error) { if (signal?.aborted) throw error; console.warn('Game metadata:', error.message); }
      const images = await thumbnails(ids, signal);
      const votes = await gameVotes(ids, signal);
      for (const game of group) {
        if (signal?.aborted) throw new Error('Stopped');
        try {
        const info = metadata[game.id] || {};
        const category = batchCategory({ ...game, genre_l1: info.genre_l1, genre_l2: info.genre_l2 });
        let batch = db.prepare('SELECT * FROM batches WHERE keyword = ? AND game_count < ? ORDER BY batch_no DESC LIMIT 1').get(category.key, BATCH_SIZE);
        let channel = batch && await guild.channels.fetch(batch.channel_id).catch(() => null);
        if (!channel) {
          const number = batch ? batch.batch_no : db.prepare("SELECT value FROM settings WHERE name = 'next_batch'").get().value;
          if (!batch) db.prepare("UPDATE settings SET value = ? WHERE name = 'next_batch'").run(number + 1);
          channel = await guild.channels.create({ name: `${category.topic}-batch-${number}-${category.potential}`,
            topic: `Roblox games | ${category.topic} | Batch ${number} | ${category.potential} potential` });
          if (batch) db.prepare('UPDATE batches SET channel_id = ? WHERE batch_no = ?').run(channel.id, number);
          else db.prepare('INSERT INTO batches (batch_no, keyword, channel_id, game_count) VALUES (?, ?, ?, 0)').run(number, category.key, channel.id);
          batch = { batch_no: number };
        }
        const displayGame = { ...game, creator: info.creator, description: info.description || game.description,
          rootPlaceId: info.rootPlaceId || game.rootPlaceId, updated: info.updated,
          genre_l1: info.genre_l1, genre_l2: info.genre_l2, favoritedCount: info.favoritedCount,
          votes: votes[game.id] };
        displayGame.contacts = await findContacts(displayGame, signal);
        await channel.send({ embeds: [embed(displayGame, images[game.id], (batch.game_count || 0) + 1)] });
        channels.add(channel.id);
        db.prepare('INSERT OR IGNORE INTO games (game_id, keyword, name, players, visits, image) VALUES (?, ?, ?, ?, ?, ?)')
          .run(game.id, keyword, game.name || '', game.playing || 0, game.visits || 0, images[game.id] || null);
        db.prepare('UPDATE batches SET game_count = game_count + 1 WHERE batch_no = ?').run(batch.batch_no);
        added++;
        } catch (error) {
          if (signal?.aborted) throw error;
          console.error('Could not publish game', game.id, error.message);
          continue;
        }
        await sleep(500, undefined, { signal });
      }
    }
    return { added, channels: [...channels], attempted: fresh.map(g => g.id) };
  };
  const result = publishQueue.then(run);
  publishQueue = result.catch(() => {});
  return result;
}

const commands = [
  new SlashCommandBuilder().setName('scan').setDescription('Find and publish promising new games'),
  new SlashCommandBuilder().setName('start').setDescription('Start automatic scouting'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop automatic discovery'),
  new SlashCommandBuilder().setName('status').setDescription('Show automatic scouting status'),
  new SlashCommandBuilder().setName('game').setDescription('Look up a game by universe ID')
    .addStringOption(o => o.setName('universe_id').setDescription('Roblox universe ID').setRequired(true)),
  new SlashCommandBuilder().setName('scout-add').setDescription('Track a game you found while scouting')
    .addStringOption(o => o.setName('game').setDescription('Roblox game URL or universe ID').setRequired(true))
    .addBooleanOption(o => o.setName('ad_observed').setDescription('Did you personally see the Ad label?'))
    .addStringOption(o => o.setName('discord_invite').setDescription('Public Discord invite you verified belongs to this game')),
  new SlashCommandBuilder().setName('about').setDescription('Show discovery settings')
].map(c => c.toJSON());
let automatic = null;
let scoutPhase = 'Stopped', nextActionAt = null, lastRound = null;
async function automaticSearch(guild, channel, controller) {
  const { signal } = controller;
  while (!signal.aborted) {
    const started = Date.now();
    scoutPhase = 'Searching';
    nextActionAt = null;
    console.log('Scouting round started.');
    try {
      const { games, batchKeyword } = await discover('scouting', signal);
      scoutPhase = 'Publishing candidates';
      const result = await drainRound({
        signal,
        publishBatch: skipped => {
          scoutPhase = 'Publishing candidates';
          nextActionAt = null;
          return publish(guild, games, batchKeyword, signal, skipped);
        },
        onBatch: async ({ added, channels }) => {
          if (added) await channel.send(`🔍 Scouting batch. New candidates: ${added}. Games: ${channels.map(id => `<#${id}>`).join(', ')}`)
            .catch(error => console.warn('Scouting report:', error.message));
          scoutPhase = 'Waiting between batches';
          nextActionAt = Date.now() + BATCH_DELAY_MS;
        }
      });
      lastRound = { at: Date.now(), posted: result.posted };
      console.log(`Scouting round complete. Matches: ${games.length}, posted: ${result.posted}.`);
    } catch (error) {
      if (signal.aborted) break;
      console.error('Automatic search:', error.message);
    }
    scoutPhase = 'Waiting for next search';
    nextActionAt = Math.max(started + SEARCH_INTERVAL_MS, Date.now() + 60000);
    try { await sleep(nextActionAt - Date.now(), undefined, { signal }); } catch { break; }
  }
}
function startAutomatic(guild, channel) {
  if (automatic) return false;
  const controller = new AbortController();
  automatic = controller;
  automaticSearch(guild, channel, controller)
    .catch(error => console.error('Scouting stopped:', error.message))
    .finally(() => {
      if (automatic === controller) {
        automatic = null;
        scoutPhase = 'Stopped';
        nextActionAt = null;
      }
    });
  return true;
}
function saveAutomatic(enabled, channelId) {
  db.prepare('INSERT OR REPLACE INTO scout_runtime (id, enabled, channel_id) VALUES (1, ?, ?)').run(enabled ? 1 : 0, channelId);
}
client.once(Events.ClientReady, async ready => {
  console.log('Logged in as', ready.user.tag);
  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    await guild.commands.set(commands);
    console.log('Slash commands synced to', GUILD_ID);
  } catch (error) { console.error('Command sync failed. Check GUILD_ID and bot invite:', error.message); }
  const saved = db.prepare('SELECT enabled, channel_id FROM scout_runtime WHERE id = 1').get();
  if (saved?.enabled) {
    try {
      const guild = await client.guilds.fetch(GUILD_ID);
      const channel = await guild.channels.fetch(saved.channel_id);
      if (!channel || typeof channel.send !== 'function') throw new Error('Report channel is unavailable');
      startAutomatic(guild, channel);
      console.log('Automatic scouting resumed.');
    } catch (error) { console.error('Could not resume scouting:', error.message); }
  }
});
client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.guildId !== GUILD_ID) return await interaction.reply({ content: 'Use this command in the configured server.', ephemeral: true });
    if (interaction.commandName === 'about')
      return await interaction.reply(`Scouting • age ≤ ${AGE_DAYS} days • 20–2,000 CCU and 20,000–1,000,000 visits • scans every 7 minutes. Smaller games receive a score preference. Use /scout-add to track a game and mark an observed Ad. Sponsorship and quality need human review.`);
    if (interaction.commandName === 'status') {
      const next = nextActionAt ? ` · Next action <t:${Math.floor(nextActionAt / 1000)}:R>` : '';
      const last = lastRound ? ` · Last round: ${lastRound.posted} posted <t:${Math.floor(lastRound.at / 1000)}:R>` : '';
      return await interaction.reply({ content: `Scouting: ${scoutPhase}${next}${last}`, ephemeral: true });
    }
    if (['start', 'stop', 'scan', 'scout-add'].includes(interaction.commandName) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels))
      return await interaction.reply({ content: 'Manage Channels permission is required.', ephemeral: true });
    if (interaction.commandName === 'start') {
      if (automatic) return await interaction.reply('Automatic discovery is already running.');
      saveAutomatic(true, interaction.channelId);
      startAutomatic(interaction.guild, interaction.channel);
      return await interaction.reply('✅ Automatic discovery started.');
    }
    if (interaction.commandName === 'stop') {
      if (!automatic) return await interaction.reply('Automatic discovery is not running.');
      saveAutomatic(false, interaction.channelId);
      automatic.abort();
      return await interaction.reply('🛑 Automatic discovery stopped.');
    }
    await interaction.deferReply();
    if (interaction.commandName === 'scan') {
      const { games, batchKeyword, examined, providerError } = await discover('scouting');
      const { added, channels } = await publish(interaction.guild, games, batchKeyword);
      return await interaction.editReply(`Scan complete. Examined: ${examined}, matches: ${games.length}, new: ${added}.` +
        (channels.length ? ` Games: ${channels.map(id => `<#${id}>`).join(', ')}.` : '') +
        (providerError ? ` RoWatcher unavailable: ${providerError.slice(0, 100)}. Used available fallback data.` : ''));
    }
    if (interaction.commandName === 'scout-add') {
      const invite = interaction.options.getString('discord_invite');
      const code = invite ? parseInvite(invite) : null;
      if (invite && !code) return await interaction.editReply('Enter a valid https://discord.gg/ or https://discord.com/invite/ URL.');
      if (code) {
        const resolved = await client.fetchInvite(code);
        if (!resolved.guild) return await interaction.editReply('This invite does not point to a server.');
      }
      const game = await scout.addManual(interaction.options.getString('game', true),
        interaction.options.getBoolean('ad_observed') || false);
      if (code) db.prepare('INSERT OR REPLACE INTO game_contacts (game_id, invite_code) VALUES (?, ?)').run(game.id, code);
      return await interaction.editReply(`Tracking ${game.name}. It will appear in scans if it meets the scouting filters.` +
        (code ? ' Discord invite saved for future lookups.' : ''));
    }
    if (interaction.commandName === 'game') {
      const id = interaction.options.getString('universe_id', true);
      if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return await interaction.editReply('Invalid universe ID.');
      const [game] = await details([id]);
      if (!game) return await interaction.editReply('Game not found.');
      rememberCreators([game]);
      const images = await thumbnails([id]);
      const votes = await gameVotes([id]);
      const contacts = await findContacts(game);
      return await interaction.editReply({ embeds: [embed({ ...game, votes: votes[id], contacts }, images[id])] });
    }
  } catch (error) {
    console.error('Command error:', error.message);
    const message = `Command failed: ${error.message.slice(0, 180)}`;
    if (interaction.deferred || interaction.replied) await interaction.editReply(message).catch(() => {});
    else await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
  }
});
if (!TOKEN) { console.error('Set DISCORD_TOKEN in hosting environment variables.'); process.exit(1); }
client.login(TOKEN).catch(error => { console.error('Discord login failed:', error.message); process.exit(1); });
