const { Client, GatewayIntentBits, EmbedBuilder, SlashCommandBuilder, Events, PermissionFlagsBits } = require('discord.js');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: sleep } = require('node:timers/promises');
const { createScout, normalizeRoblox } = require('./scout');

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '1551941364181237842';
const AGE_DAYS = Math.max(1, Number(process.env.MAX_GAME_AGE_DAYS) || 60);
const INTERVAL = Math.max(3000, (Number(process.env.REQUEST_INTERVAL) || 5) * 1000);
const MIN_CCU = 20, MAX_CCU = 2000, MAX_VISITS = 1000000;
const BATCH_SIZE = 10, MAX_IDS = 300, MAX_PAGES = 30;
const WORDS = ['obby', 'simulator', 'tycoon', 'roleplay', 'horror', 'survival', 'adventure', 'building', 'pet', 'racing'];
const db = new DatabaseSync('roblox_discovery.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS games (game_id INTEGER PRIMARY KEY, keyword TEXT, name TEXT, players INTEGER, visits INTEGER, image TEXT);
  CREATE TABLE IF NOT EXISTS batches (batch_no INTEGER PRIMARY KEY, keyword TEXT, channel_id TEXT, game_count INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value INTEGER);
  CREATE TABLE IF NOT EXISTS creators (id INTEGER, type TEXT, PRIMARY KEY (id, type));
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
    const data = await getJson('https://thumbnails.roblox.com/v1/games',
      { universeIds: ids.join(','), size: '512x512', format: 'Png', isCircular: 'false' }, signal);
    return Object.fromEntries((data.data || []).filter(x => x.imageUrl).map(x => [x.targetId, x.imageUrl]));
  } catch (error) { if (signal?.aborted || error.rateLimited) throw error; console.warn('Thumbnails:', error.message); return {}; }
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
function embed(game, image) {
  const result = new EmbedBuilder().setColor(0x5865f2).setTitle((game.name || 'Roblox Game').slice(0, 256))
    .setURL(`https://www.roblox.com/games/${game.rootPlaceId || game.id}`)
    .addFields({ name: 'Players', value: (game.playing || 0).toLocaleString('en-US'), inline: true },
      { name: 'Visits', value: (game.visits || 0).toLocaleString('en-US'), inline: true });
  if (Number.isFinite(Date.parse(game.created)))
    result.addFields({ name: 'Created', value: new Date(game.created).toISOString().slice(0, 10), inline: true });
  if (game.score != null) {
    const growth = [];
    if (game.delta24 != null) growth.push('24h ' + (game.delta24 >= 0 ? '+' : '') + game.delta24);
    if (game.delta72 != null) growth.push('2–4d ' + (game.delta72 >= 0 ? '+' : '') + game.delta72);
    result.addFields(
      { name: 'Scout score', value: game.score + '/100', inline: true },
      { name: 'Age', value: game.ageDays + ' days', inline: true },
      { name: 'Growth', value: growth.join(' · ') || 'Not enough history', inline: false },
      { name: 'Sponsorship', value: game.adAt ? 'Scout observed Ad <t:' + Math.floor(game.adAt / 1000) + ':R>' : 'Unverified', inline: true },
      { name: 'Data', value: game.source === 'RoWatcher'
        ? '[RoWatcher](https://rowatcher.com/games/' + game.id + ') · <t:' + Math.floor(game.observedAt / 1000) + ':R>'
        : 'Roblox · <t:' + Math.floor(game.observedAt / 1000) + ':R>', inline: true },
      { name: 'Review', value: 'Playtest quality, originality and gameplay before submitting.' }
    );
  }
  const thumbnail = image || game.iconUrl;
  if (typeof thumbnail === 'string' && thumbnail.startsWith('https://')) result.setThumbnail(thumbnail);
  return result;
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
let publishQueue = Promise.resolve();
async function publish(guild, games, keyword, signal) {
  const run = async () => {
    let added = 0;
    const channels = new Set();
    const fresh = games.filter(g => !db.prepare('SELECT 1 FROM games WHERE game_id = ?').get(g.id)).slice(0, 5);
    for (let i = 0; i < fresh.length; i += 50) {
      const group = fresh.slice(i, i + 50);
      const missing = group.filter(g => !g.iconUrl).map(g => g.id);
      const images = missing.length ? await thumbnails(missing, signal) : {};
      for (const game of group) {
        if (signal?.aborted) throw new Error('Stopped');
        let batch = db.prepare('SELECT * FROM batches WHERE keyword = ? AND game_count < ? ORDER BY batch_no DESC LIMIT 1').get(keyword, BATCH_SIZE);
        let channel = batch && await guild.channels.fetch(batch.channel_id).catch(() => null);
        if (!channel) {
          const number = batch ? batch.batch_no : db.prepare("SELECT value FROM settings WHERE name = 'next_batch'").get().value;
          if (!batch) db.prepare("UPDATE settings SET value = ? WHERE name = 'next_batch'").run(number + 1);
          channel = await guild.channels.create({ name: `${keyword}-batch-${number}`, topic: `Roblox games | ${keyword} | Batch ${number}` });
          if (batch) db.prepare('UPDATE batches SET channel_id = ? WHERE batch_no = ?').run(channel.id, number);
          else db.prepare('INSERT INTO batches (batch_no, keyword, channel_id, game_count) VALUES (?, ?, ?, 0)').run(number, keyword, channel.id);
          batch = { batch_no: number };
        }
        await channel.send({ embeds: [embed(game, images[game.id])] });
        channels.add(channel.id);
        db.prepare('INSERT OR IGNORE INTO games (game_id, keyword, name, players, visits, image) VALUES (?, ?, ?, ?, ?, ?)')
          .run(game.id, keyword, game.name || '', game.playing || 0, game.visits || 0, images[game.id] || null);
        db.prepare('UPDATE batches SET game_count = game_count + 1 WHERE batch_no = ?').run(batch.batch_no);
        added++;
        await sleep(500, undefined, { signal });
      }
    }
    return { added, channels: [...channels] };
  };
  const result = publishQueue.then(run);
  publishQueue = result.catch(() => {});
  return result;
}

const commands = [
  new SlashCommandBuilder().setName('scan').setDescription('Find and publish promising new games'),
  new SlashCommandBuilder().setName('start').setDescription('Start automatic scouting'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop automatic discovery'),
  new SlashCommandBuilder().setName('game').setDescription('Look up a game by universe ID')
    .addStringOption(o => o.setName('universe_id').setDescription('Roblox universe ID').setRequired(true)),
  new SlashCommandBuilder().setName('scout-add').setDescription('Track a game you found while scouting')
    .addStringOption(o => o.setName('game').setDescription('Roblox game URL or universe ID').setRequired(true))
    .addBooleanOption(o => o.setName('ad_observed').setDescription('Did you personally see the Ad label?')),
  new SlashCommandBuilder().setName('about').setDescription('Show discovery settings')
].map(c => c.toJSON());
let automatic = null;
async function automaticSearch(guild, channel, controller) {
  const { signal } = controller;
  while (!signal.aborted) {
    try {
      const { games, batchKeyword } = await discover('scouting', signal);
      const { added, channels } = await publish(guild, games, batchKeyword, signal);
      if (added) await channel.send(`🔍 Scouting complete. New candidates: ${added}. Games: ${channels.map(id => `<#${id}>`).join(', ')}`);
    } catch (error) {
      if (signal.aborted) break;
      console.error('Automatic search:', error.message);
    }
    try { await sleep(1800000, undefined, { signal }); } catch { break; }
  }
}
client.once(Events.ClientReady, async ready => {
  console.log('Logged in as', ready.user.tag);
  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    await guild.commands.set(commands);
    console.log('Slash commands synced to', GUILD_ID);
  } catch (error) { console.error('Command sync failed. Check GUILD_ID and bot invite:', error.message); }
});
client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.guildId !== GUILD_ID) return await interaction.reply({ content: 'Use this command in the configured server.', ephemeral: true });
    if (interaction.commandName === 'about')
      return await interaction.reply(`Scouting • age ≤ ${AGE_DAYS} days • prefers 10–200 CCU and ≤200k visits • scans every 30 minutes. Use /scout-add to track a game and mark an observed Ad. Sponsorship and quality need human review.`);
    if (['start', 'stop', 'scan', 'scout-add'].includes(interaction.commandName) && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels))
      return await interaction.reply({ content: 'Manage Channels permission is required.', ephemeral: true });
    if (interaction.commandName === 'start') {
      if (automatic) return await interaction.reply('Automatic discovery is already running.');
      const controller = new AbortController();
      automatic = controller;
      automaticSearch(interaction.guild, interaction.channel, controller)
        .catch(error => console.error(error.message))
        .finally(() => { if (automatic === controller) automatic = null; });
      return await interaction.reply('✅ Automatic discovery started.');
    }
    if (interaction.commandName === 'stop') {
      if (!automatic) return await interaction.reply('Automatic discovery is not running.');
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
      const game = await scout.addManual(interaction.options.getString('game', true),
        interaction.options.getBoolean('ad_observed') || false);
      return await interaction.editReply(`Tracking ${game.name}. It will appear in scans if it meets the scouting filters.`);
    }
    if (interaction.commandName === 'game') {
      const id = interaction.options.getString('universe_id', true);
      if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return await interaction.editReply('Invalid universe ID.');
      const [game] = await details([id]);
      if (!game) return await interaction.editReply('Game not found.');
      rememberCreators([game]);
      const images = await thumbnails([id]);
      return await interaction.editReply({ embeds: [embed(game, images[id])] });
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
