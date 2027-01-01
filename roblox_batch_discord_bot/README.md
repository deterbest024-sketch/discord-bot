# Roblox Batch Finder — Discord bot

This bot recreates the main workflow visible in your recordings: numbered `#batch-...` channels, a welcome/source header, and Roblox game entries with clickable game links, live CCU, visits, favorites, dates and thumbnails.

## Commands
- `/scan keyword count min_ccu max_ccu batch_number` — searches Roblox and publishes a batch. If used in a channel inside a category, it creates/reuses a `batch-N` channel in that category. If used outside a category, it posts in the current channel.
- `/game universe_id` — posts stats and thumbnail for one Roblox game.
- `/about` — describes the data source and limitations.

## Setup
1. Create an application and bot at https://discord.com/developers/applications.
2. Under **Bot**, create/reset the token. Never share it publicly.
3. Under **OAuth2 → URL Generator**, select `bot` and `applications.commands`. Give it **View Channels**, **Send Messages**, **Embed Links**, **Read Message History**, and **Manage Channels** if you want `/scan` to create batch channels.
4. Invite the bot to your server.
5. Install Python 3.10+ and run:
   ```bash
   python -m pip install -r requirements.txt
   ```
6. Set environment variables:
   - Windows PowerShell: `$env:DISCORD_TOKEN="YOUR_TOKEN"`
   - macOS/Linux: `export DISCORD_TOKEN="YOUR_TOKEN"`
   - Optional: set `GUILD_ID` to your test server ID for near-instant slash-command sync.
7. Start it:
   ```bash
   python bot.py
   ```

## Example
`/scan keyword: horror count: 5 min_ccu: 20 max_ccu: 50000 batch_number: 108`

## Notes
- Uses Roblox's public Games and Thumbnails endpoints. Roblox can change or rate-limit these endpoints; the bot reports an error rather than inventing data.
- Search ranking and fields depend on what Roblox exposes. The videos show some extra fields (for example creator-exchange/verification/age assessments and manually written reasons). Those are not consistently available from the public API, so this version does not fabricate them.
- Do not commit `.env` files or bot tokens.
