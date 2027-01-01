# Roblox scouting bot

Use Node.js 24 or newer. Install with `npm install` and run `npm start`.
Set `DISCORD_TOKEN` in the hosting environment. Set `GUILD_ID` to your server ID
if it differs from the default. Keep the token out of the repository.

## Discord commands

- `/scan` searches now and posts up to five previously unposted candidates.
- `/start` scans every 7 minutes. `/stop` stops it. Candidate batches are
  spaced by one minute.
- New channels use `<topic>-batch-<number>-<potential>`, such as
  `simulator-batch-12-high`. Games are grouped by detected topic and score.
  High means score 85 or above, medium 70–84, and low below 70.
  Unrecognized topics use `other`. Existing channels remain unchanged.
- `/scout-add game:<Roblox URL or universe ID> ad_observed:true` tracks a game
  you personally saw marked **Ad**. Omit the flag if you did not see an ad.
  Optionally provide `discord_invite` with a public invite you verified belongs
  to the game. It is saved for future game lookups and candidate embeds.
- `/game` looks up a universe ID. `/about` shows the current settings.

Scanning and tracking require Manage Channels permission. The bot also needs
permission to create channels, send messages and embed links.

## How candidates are selected

The bot looks for games created within 60 days, with 20–2,000 concurrent players
and 20,000–1,000,000 visits, inclusive. Smaller games within that range receive
a score preference. Candidates need recent growth or an observed ad. The age
limit can be changed with `MAX_GAME_AGE_DAYS`. Creation time is a proxy for
release date and can differ from the actual launch.

Growth data comes from [RoWatcher](https://rowatcher.com/) and locally stored
samples. Scans rotate through one page per scan. At seven-minute intervals
this uses about 206 requests per day before
manual scans or retries. The bot respects a daily request budget and pauses the provider after
rate limits. It can use Roblox Charts and tracked games when available.
Sponsorship is marked unverified unless a scout explicitly records seeing the
ad. An observed ad flag expires after 48 hours.

Scores are screening estimates. Playtest candidates and check originality,
quality, sponsorship and prior scout contact before submitting. The bot does
not play games or submit them to another bot. The SQLite database must remain
on persistent storage to retain history and deduplication.

Discord contact lookup checks the game description, public game social links,
creator description and public group social links when available. It checks
whether an invite resolves to a Discord server. Confirm the server belongs to
the creator before contacting anyone. Roblox may restrict some social links.
An invite provided by a scout can be saved with `/scout-add` when access to
Roblox social links is restricted.

Run `node --test scout.test.js` to check the screening logic.
