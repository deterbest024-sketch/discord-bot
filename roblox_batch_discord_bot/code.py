

import os
import asyncio
import uuid
import sqlite3
import aiohttp
import discord

from discord.ext import commands

# =====================================
# SETTINGS
# =====================================

TOKEN = os.getenv("DISCORD_TOKEN")
GUILD_ID = 1551941364181237842

MIN_CCU = 20
MAX_CCU = 2000

MIN_VISITS = 20000
MAX_VISITS = 1000000

SEARCH_INTERVAL = 60

MAX_GAMES_PER_KEYWORD = 1000
MAX_SEARCH_PAGES = 150
BATCH_SIZE = 10

DATABASE = "roblox_discovery.db"

SEARCH_WORDS = [
    "obby",
    "simulator",
    "tycoon",
    "roleplay",
    "horror",
    "survival",
    "adventure",
    "building",
    "pet",
    "racing"
]

ROBLOX_API = "https://games.roblox.com/v1"
THUMB_API = "https://thumbnails.roblox.com/v1"
SEARCH_API = "https://apis.roblox.com/search-api/omni-search"

intents = discord.Intents.default()
bot = commands.Bot(command_prefix="!", intents=intents)

auto_task = None
search_index = 0

db = sqlite3.connect(DATABASE)
db.row_factory = sqlite3.Row

db.execute("""
CREATE TABLE IF NOT EXISTS games (
    game_id INTEGER PRIMARY KEY,
    keyword TEXT,
    name TEXT,
    players INTEGER,
    visits INTEGER,
    image TEXT
)
""")

db.execute("""
CREATE TABLE IF NOT EXISTS batches (
    batch_no INTEGER PRIMARY KEY,
    keyword TEXT,
    channel_id TEXT,
    game_count INTEGER DEFAULT 0
)
""")

db.execute("""
CREATE TABLE IF NOT EXISTS settings (
    name TEXT PRIMARY KEY,
    value INTEGER
)
""")

db.execute("""
INSERT OR IGNORE INTO settings (name, value)
VALUES ('next_batch', 1)
""")

db.commit()


# =====================================
# DATABASE
# =====================================

def game_is_saved(game_id):
    result = db.execute(
        "SELECT game_id FROM games WHERE game_id = ?",
        (game_id,)
    ).fetchone()

    return result is not None


def get_next_batch_number():
    result = db.execute(
        "SELECT value FROM settings WHERE name = 'next_batch'"
    ).fetchone()

    return result["value"]


def allocate_batch_number():
    number = get_next_batch_number()

    db.execute(
        "UPDATE settings SET value = ? WHERE name = 'next_batch'",
        (number + 1,)
    )

    db.commit()
    return number


def get_open_batch(keyword):
    return db.execute("""
        SELECT * FROM batches
        WHERE keyword = ? AND game_count < ?
        ORDER BY batch_no DESC
        LIMIT 1
    """, (keyword, BATCH_SIZE)).fetchone()


def save_game(game, keyword):
    db.execute("""
        INSERT OR IGNORE INTO games
        (game_id, keyword, name, players, visits, image)
        VALUES (?, ?, ?, ?, ?, ?)
    """, (
        game["id"],
        keyword,
        game.get("name", "Roblox Game"),
        game.get("playing") or 0,
        game.get("visits") or 0,
        game.get("image")
    ))

    db.commit()


# =====================================
# HTTP REQUESTS
# =====================================

async def get_json(session, url, params=None):
    for attempt in range(8):
        try:
            async with session.get(
                url,
                params=params,
                timeout=aiohttp.ClientTimeout(total=40)
            ) as response:

                if response.status == 429:
                    wait = response.headers.get("Retry-After", "10")

                    try:
                        wait = float(wait)
                    except ValueError:
                        wait = 10

                    wait = min(max(wait, 5), 120)

                    print(f"Rate limited. Waiting {wait} seconds.")
                    await asyncio.sleep(wait + 1)
                    continue

                if response.status >= 500:
                    await asyncio.sleep(3 * (attempt + 1))
                    continue

                response.raise_for_status()
                return await response.json(content_type=None)

        except asyncio.CancelledError:
            raise

        except Exception:
            if attempt == 7:
                raise

            await asyncio.sleep(3 * (attempt + 1))

    return {}


# =====================================
# GAME DETAILS
# =====================================

async def get_game_details(session, ids):
    if not ids:
        return {}

    data = await get_json(
        session,
        f"{ROBLOX_API}/games",
        {"universeIds": ",".join(map(str, ids))}
    )

    return {
        int(game["id"]): game
        for game in data.get("data", [])
    }


# =====================================
# THUMBNAILS
# =====================================

async def get_thumbnails(session, ids):
    results = {}

    for i in range(0, len(ids), 50):
        batch = ids[i:i + 50]

        try:
            data = await get_json(
                session,
                f"{THUMB_API}/games",
                {
                    "universeIds": ",".join(map(str, batch)),
                    "size": "512x512",
                    "format": "Png",
                    "isCircular": "false"
                }
            )

            for item in data.get("data", []):
                if item.get("imageUrl"):
                    results[int(item["targetId"])] = item["imageUrl"]

        except Exception as exc:
            print("Thumbnail error:", repr(exc))

    return results


# =====================================
# SEARCH RESULT COLLECTION
# =====================================

def collect_ids(obj, universe_ids, place_ids):
    if isinstance(obj, dict):

        for key, value in obj.items():

            if key.lower() == "universeid":
                try:
                    universe_ids.add(int(value))
                except (ValueError, TypeError):
                    pass

            elif key.lower() in ("placeid", "rootplaceid"):
                try:
                    place_ids.add(int(value))
                except (ValueError, TypeError):
                    pass

            collect_ids(value, universe_ids, place_ids)

    elif isinstance(obj, list):

        for item in obj:
            collect_ids(item, universe_ids, place_ids)


# =====================================
# PLACE CONVERSION
# =====================================

async def convert_place(session, place_id, semaphore):
    async with semaphore:
        try:
            result = await get_json(
                session,
                f"https://apis.roblox.com/universes/v1/places/{place_id}/universe"
            )

            universe_id = result.get("universeId")

            if universe_id:
                return int(universe_id)

        except Exception as exc:
            print("Place conversion error:", repr(exc))

    return None


# =====================================
# ROBLOX SEARCH
# =====================================

async def search_roblox(session, keyword):

    universe_ids = set()
    place_ids = set()

    session_id = str(uuid.uuid4())
    page_token = ""

    print(f"\nStarting search: {keyword}")
    print(f"Target: {MAX_GAMES_PER_KEYWORD} games")

    for page in range(MAX_SEARCH_PAGES):

        if len(universe_ids) >= MAX_GAMES_PER_KEYWORD:
            break

        params = {
            "searchQuery": keyword,
            "sessionId": session_id,
            "pageToken": page_token,
            "pageType": "Game"
        }

        try:
            data = await get_json(
                session,
                SEARCH_API,
                params
            )

        except Exception as exc:
            print(f"Search failed on page {page + 1}: {exc}")
            break

        if not isinstance(data, dict):
            break

        old_count = len(universe_ids) + len(place_ids)

        collect_ids(data, universe_ids, place_ids)

        new_count = len(universe_ids) + len(place_ids)

        print(
            f"Page {page + 1}: "
            f"{len(universe_ids)} universe IDs, "
            f"{len(place_ids)} place IDs"
        )

        # Roblox pagination token is read directly.
        next_token = data.get("nextPageToken")

        if not next_token:
            print("No nextPageToken returned by Roblox.")
            break

        if next_token == page_token:
            print("Repeated page token. Stopping.")
            break

        if new_count == old_count:
            print("No new IDs on this page.")

        page_token = next_token

        await asyncio.sleep(1.5)

    # Convert place IDs.
    remaining = max(
        0,
        MAX_GAMES_PER_KEYWORD - len(universe_ids)
    )

    places = list(place_ids)[:remaining]

    if places:
        print(f"Converting {len(places)} place IDs...")

        semaphore = asyncio.Semaphore(3)

        converted = await asyncio.gather(
            *[
                convert_place(session, place, semaphore)
                for place in places
            ]
        )

        for universe_id in converted:
            if universe_id:
                universe_ids.add(universe_id)

    result = list(universe_ids)[:MAX_GAMES_PER_KEYWORD]

    print(f"Collected {len(result)} unique IDs for {keyword}")

    return result


# =====================================
# FILTER GAMES
# =====================================

async def discover_games(session, keyword):

    ids = await search_roblox(session, keyword)

    print(f"Checking {len(ids)} games...")

    matching = []

    for i in range(0, len(ids), 50):

        batch = ids[i:i + 50]

        try:
            details = await get_game_details(session, batch)

        except Exception as exc:
            print("Details error:", repr(exc))
            continue

        for game in details.values():

            players = game.get("playing") or 0
            visits = game.get("visits") or 0

            if (
                MIN_CCU <= players <= MAX_CCU
                and MIN_VISITS <= visits <= MAX_VISITS
            ):
                matching.append(game)

        print(
            f"Checked {min(i + 50, len(ids))}/{len(ids)} games"
        )

    matching.sort(
        key=lambda game: game.get("playing") or 0,
        reverse=True
    )

    images = await get_thumbnails(
        session,
        [game["id"] for game in matching]
    )

    for game in matching:
        game["image"] = images.get(game["id"])

    print(f"Matching games: {len(matching)}")

    return matching


# =====================================
# GAME EMBED
# =====================================

def game_embed(game):

    game_id = game["id"]

    embed = discord.Embed(
        title=game.get("name", "Roblox Game"),
        url=f"https://www.roblox.com/games/{game_id}",
        color=discord.Color.blurple()
    )

    embed.add_field(
        name="Players",
        value=f"{game.get('playing') or 0:,}",
        inline=True
    )

    embed.add_field(
        name="Visits",
        value=f"{game.get('visits') or 0:,}",
        inline=True
    )

    if game.get("image"):
        embed.set_thumbnail(url=game["image"])

    return embed


# =====================================
# BATCH CHANNELS
# =====================================

async def get_or_create_batch(guild, keyword):

    batch = get_open_batch(keyword)

    if batch:

        channel = guild.get_channel(int(batch["channel_id"]))

        if channel is None:
            try:
                channel = await bot.fetch_channel(
                    int(batch["channel_id"])
                )
            except Exception:
                channel = None

        if channel:
            return batch, channel

        # Channel was deleted. Recreate it with the same number.
        number = batch["batch_no"]

        channel = await guild.create_text_channel(
            name=f"{keyword}-batch-{number}",
            topic=f"Roblox games | Topic: {keyword} | Batch {number} | Maximum 10 games"
        )

        db.execute(
            "UPDATE batches SET channel_id = ? WHERE batch_no = ?",
            (str(channel.id), number)
        )
        db.commit()

        return batch, channel

    # Allocate the next GLOBAL batch number.
    number = allocate_batch_number()

    channel = await guild.create_text_channel(
        name=f"{keyword}-batch-{number}",
        topic=f"Roblox games | Topic: {keyword} | Batch {number} | Maximum 10 games"
    )

    db.execute("""
        INSERT INTO batches
        (batch_no, keyword, channel_id, game_count)
        VALUES (?, ?, ?, 0)
    """, (
        number,
        keyword,
        str(channel.id)
    ))

    db.commit()

    print(f"Created batch channel: {keyword}-batch-{number}")

    return get_open_batch(keyword), channel


# =====================================
# SAVE GAMES INTO BATCHES
# =====================================

async def publish_games(guild, games, keyword):

    added = 0

    for game in games:

        game_id = int(game["id"])

        # Global duplicate protection.
        if game_is_saved(game_id):
            continue

        try:
            batch, channel = await get_or_create_batch(
                guild,
                keyword
            )

            await channel.send(embed=game_embed(game))

            save_game(game, keyword)

            db.execute("""
                UPDATE batches
                SET game_count = game_count + 1
                WHERE batch_no = ?
            """, (batch["batch_no"],))

            db.commit()

            added += 1

            print(
                f"Saved game {game_id} "
                f"in batch {batch['batch_no']}"
            )

            await asyncio.sleep(0.5)

        except discord.Forbidden:
            print("Missing permission to create or send in channels.")
            break

        except discord.HTTPException as exc:
            print("Discord error:", repr(exc))
            await asyncio.sleep(3)

        except Exception as exc:
            print("Batch error:", repr(exc))

    return added


# =====================================
# AUTOMATIC SEARCH
# =====================================

async def automatic_search(guild, status_channel):

    global search_index

    headers = {
        "User-Agent": "DiscordRobloxDiscoveryBot/3.0"
    }

    await status_channel.send(
        "🔎 **Roblox discovery started!**\n"
        f"Target: {MAX_GAMES_PER_KEYWORD:,} games per keyword\n"
        f"Maximum games per batch channel: {BATCH_SIZE}\n"
        f"CCU: {MIN_CCU:,}–{MAX_CCU:,}\n"
        f"Visits: {MIN_VISITS:,}–{MAX_VISITS:,}"
    )

    async with aiohttp.ClientSession(headers=headers) as session:

        while True:

            try:

                keyword = SEARCH_WORDS[
                    search_index % len(SEARCH_WORDS)
                ]

                search_index += 1

                print(f"\nAutomatic search: {keyword}")

                games = await discover_games(
                    session,
                    keyword
                )

                added = await publish_games(
                    guild,
                    games,
                    keyword
                )

                await status_channel.send(
                    f"🔍 **{keyword} search complete**\n"
                    f"Matching games: {len(games)}\n"
                    f"New games saved: {added}"
                )

            except asyncio.CancelledError:
                raise

            except discord.Forbidden:
                print("Discord permissions missing.")
                await status_channel.send(
                    "⚠️ I don't have permission to create channels or send messages."
                )

            except Exception as exc:

                print("Automatic search error:", repr(exc))

                try:
                    await status_channel.send(
                        f"⚠️ Search failed: `{str(exc)[:200]}`"
                    )
                except Exception:
                    pass

            await asyncio.sleep(SEARCH_INTERVAL)


# =====================================
# /SCAN
# =====================================

@bot.tree.command(
    name="scan",
    description="Search Roblox obby games once."
)
async def scan(interaction: discord.Interaction):

    await interaction.response.defer(thinking=True)

    try:

        async with aiohttp.ClientSession() as session:
            games = await discover_games(session, "obby")

        added = await publish_games(
            interaction.guild,
            games,
            "obby"
        )

        await interaction.followup.send(
            f"Scan complete!\n"
            f"Matching games: {len(games)}\n"
            f"New games saved: {added}"
        )

    except Exception as exc:
        await interaction.followup.send(
            f"Scan failed: `{str(exc)[:200]}`"
        )


# =====================================
# /START
# =====================================

@bot.tree.command(
    name="start",
    description="Start automatic Roblox discovery."
)
async def start(interaction: discord.Interaction):

    global auto_task

    if auto_task and not auto_task.done():
        await interaction.response.send_message(
            "Automatic searching is already running.",
            ephemeral=True
        )
        return

    auto_task = asyncio.create_task(
        automatic_search(
            interaction.guild,
            interaction.channel
        )
    )

    await interaction.response.send_message(
        "✅ Automatic discovery started!"
    )


# =====================================
# /STOP
# =====================================

@bot.tree.command(
    name="stop",
    description="Stop automatic Roblox discovery."
)
async def stop(interaction: discord.Interaction):

    global auto_task

    if not auto_task or auto_task.done():
        await interaction.response.send_message(
            "Automatic searching is not running.",
            ephemeral=True
        )
        return

    auto_task.cancel()
    auto_task = None

    await interaction.response.send_message(
        "🛑 Automatic discovery stopped."
    )


# =====================================
# /GAME
# =====================================

@bot.tree.command(
    name="game",
    description="Look up a Roblox game by universe ID."
)
async def game(
    interaction: discord.Interaction,
    universe_id: str
):

    await interaction.response.defer(thinking=True)

    try:

        game_id = int(universe_id)

        async with aiohttp.ClientSession() as session:

            details = await get_game_details(
                session,
                [game_id]
            )

            found = details.get(game_id)

            if not found:
                await interaction.followup.send(
                    "Game not found."
                )
                return

            images = await get_thumbnails(
                session,
                [game_id]
            )

            found["image"] = images.get(game_id)

        await interaction.followup.send(
            embed=game_embed(found)
        )

    except Exception as exc:
        await interaction.followup.send(
            f"Could not load game: `{str(exc)[:200]}`",
            ephemeral=True
        )


# =====================================
# /ABOUT
# =====================================

@bot.tree.command(
    name="about",
    description="Information about the bot."
)
async def about(interaction: discord.Interaction):

    await interaction.response.send_message(
        "**Roblox Game Discovery Bot**\n\n"
        "`/start` — Start searching.\n"
        "`/stop` — Stop searching.\n"
        "`/scan` — Scan obby games.\n"
        "`/game` — Look up a game.\n"
        "`/about` — Bot information.\n\n"
        f"Batch size: **{BATCH_SIZE} games**\n"
        f"Target per keyword: **{MAX_GAMES_PER_KEYWORD:,}**\n"
        f"CCU: **{MIN_CCU:,}–{MAX_CCU:,}**\n"
        f"Visits: **{MIN_VISITS:,}–{MAX_VISITS:,}**\n"
        f"Search interval: **{SEARCH_INTERVAL} seconds**\n"
        "Batch numbering: **Global and sequential**"
    )


# =====================================
# BOT STARTUP
# =====================================

@bot.event
async def on_ready():

    try:

        guild = discord.Object(id=GUILD_ID)

        bot.tree.copy_global_to(guild=guild)

        synced = await bot.tree.sync(guild=guild)

        print(f"Logged in as {bot.user}")
        print(f"Synced {len(synced)} commands.")

        print("Database ready.")
        print(f"Next global batch number: {get_next_batch_number()}")

    except Exception as exc:
        print("Startup error:", repr(exc))


if not TOKEN:
    raise RuntimeError(
        "Set DISCORD_TOKEN in your hosting environment variables."
    )

bot.run(TOKEN)