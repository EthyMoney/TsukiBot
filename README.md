TsukiBot  &nbsp; [![Discord Bots](https://discordbots.org/api/widget/status/506918730790600704.svg)](https://discordbots.org/bot/506918730790600704) [![Discord Bots](https://discordbots.org/api/widget/servers/506918730790600704.svg)](https://discordbots.org/bot/506918730790600704)
=======
### Welcome to the official GitHub repository for the ultimate all-in-one cryptocurrency bot for Discord! All features and code used in the production instance of TsukiBot is housed and maintained right here in this repo. If you have any questions, issues, suggestions, or just want to chat with us, feel free to join the TsukiBot discord server [here](https://discord.gg/VWNUbR5).

---

Read the [command guide](common/commands.md) or run `/help` to see the features available on your instance.



## Main Features:
+ Simple and detailed crypto prices, with ticker autocomplete as you type
+ Sampled price alerts with DM delivery and retries
+ Portfolio valuations with price coverage, historical changes and optional cost basis
+ Recurring scheduled market posts in any channel
+ Customizable personal coin watch lists
+ TradingView charts with one-click timeframe switching
+ Perpetual swap funding rates across Binance, Bybit, OKX, and BitMEX
+ Coin market stats, all-time highs, and side-by-side coin comparisons
+ Coin info and descriptions
+ Currency conversion tools
+ Global crypto market stats
+ Trending coins on CoinGecko
+ Specific price pairs from exchanges
+ Coin price movement heat maps
+ Traditional stocks prices
+ ETH gas fees tracking
+ Ethereum address balances lookup
+ Language translations
+ Server tags for saving links
+ Market fear/greed index ratings
+ Biggest gainer and loser coin prices
+ Metrics for trending coins and bot usage
+ Private alert history, portfolio CSV export and data deletion

<br>

## Running your own instance

Start with the [testing and upgrade guide](docs/testing.md). Run `npm ci` and `npm test` to check the bot offline. Use a separate Discord application and database for `npm run dev`.

For Docker, configure `common/keys.api`, set distinct `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_PASSWORD` values in `.env`, then run `docker compose up -d --build`. Existing databases need the migration in the guide before switching to the new restricted login.

For a local install, use the latest Node 26 LTS (minimum 26.13.0) and PostgreSQL 16. See the [configuration guide](docs/How%20to%20set%20up%20keys%20file.txt). Register commands with `npm run deploy` after checking the application and `ownerGuild`, then run `npm start`.

- Chromium runs sandboxed under an unprivileged account. Set `CHROME_PATH` when automatic discovery fails. Charts and heatmaps depend on a working browser.
- CoinGecko refreshes the first `CG_MAX_PAGES` pages every 30 minutes by default. Smaller assets are fetched on demand. `/usage credits` estimates usage from recorded attempts. Check the provider account for billed usage.
- `/usage` registers in the owner guild. Application and team owners can authorize aggregate reporting with `botAdmins` and sensitive reports with `dataAdmins`. The local dashboard uses one-time sign-in codes. Use `/usage health` to check prerequisites and the delivery queue.
- `/privacy` explains stored data and deletion. Set `usage.retentionDays` to enable automatic event expiry. Review older logs and exports separately.
+ `npm test` runs the unit test suite.

<br>

## More of a visual person? Check out the screenshot gallery:
<blockquote class="imgur-embed-pub" lang="en" data-id="a/EhZ8sQw"  ><a href="//imgur.com/a/EhZ8sQw">TsukiBot Demo</a></blockquote>
<br>

## Free Forever
Wanna know a little secret? We don't operate on advertising, referrals, or commissions whatsoever. We operate solely on donations from kind users like yourself! If you like TsukiBot and want to show support for this effort, you can do so with a generous donation :)

ETH & ERC20 donations to: `0x169381506870283cbABC52034E4ECc123f3FAD02` are greatly appreciated and help support future development!
<br><br>

---

Let's keep in touch! Join our support Discord server where you can get help, report problems, and make suggestions for future updates and features!<br>
Join the support server here: [discord.gg/TsukiBot](https://discord.gg/VWNUbR5)
<br><br>


[![Discord Bots](https://discordbots.org/api/widget/506918730790600704.svg)](https://discordbots.org/bot/506918730790600704)
