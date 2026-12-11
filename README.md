# dream-server

The backend for [Dream](https://github.com/Immadominion/dream), a perps trading app on Solana built on Phoenix. Hono + TypeScript, Postgres through drizzle, tests in vitest.

It serves:

- `/v1/copy` and `/v1/broadcasters`: the copy engine (follow a wallet; leaders who broadcast their trades). On when `COPY_ENGINE_ENABLED=true`.
- `/v1/intel`: **Smart Copy**, new for the CoinGecko × Superteam Long Tail hackathon (built from 10 Dec 2026). Always on.
- `/v1/dreams`, `/v1/analytics`, `/v1/telegram`, `/health`.

## Run it

```bash
npm install
cp .env.example .env      # then fill in the keys below
npm run dev               # http://localhost:3002, migrations run at boot
npm test                  # vitest
```

Smart Copy needs, in `.env`:

| Variable | What for |
|---|---|
| `DATABASE_URL` | Postgres for the trader index |
| `COINGECKO_PRO_API_KEY` | CoinGecko Pro API (Analyst plan). Sent only as the `x-cg-pro-api-key` header, never to the app. |
| `HELIUS_API_KEY` | Reading Phoenix fills on chain to find traders, and the Seeker Genesis Token check |
| `ANTHROPIC_API_KEY` | Optional. Writes the plain-English "read" lines; without it a template writes them. Every number in a line is checked against the data before it is shown. |
| `INTEL_INDEXER_ENABLED` | `true` to keep the trader list fresh (every 5 minutes by default) |

## Smart Copy (`src/intel/`)

| Endpoint | Returns |
|---|---|
| `GET /v1/intel/traders?sort=pnl7d\|pnl30d\|winRate&limit=50&includeBots=false&seeker=false` | Traders found on chain and broadcasters, each with 7d and 30d PnL, win rate, trades, worst drop, open positions, person or bot, and the Seeker badge |
| `GET /v1/intel/wallet/:address` | A report card for any wallet: perps record, spot record on Solana, person or bot with reasons, three read lines |
| `GET /v1/intel/market/:symbol?side=long&sizeUsd=50&leverage=2` | "Before you copy": price and moves, daily swing, Phoenix funding, open interest and volume, funding on other venues, and for your size: funding per day, crowded or not, a suggested stop |

Every response carries `updatedAt` and `attribution: "Data by CoinGecko API"`.

### How it finds traders

The indexer reads recent transactions on Phoenix market accounts through Helius and keeps the signers of fills: those are Phoenix trader authorities. Each is scored from Phoenix's public API (state, PnL history, fills) and CoinGecko (spot record), then classified as a person, a bot or unclear from its fill rate, holding times, maker share and quoting pattern. Bots are hidden by default.

### How CoinGecko API is used

| Endpoint | Used for |
|---|---|
| `/onchain/wallets/{address}/pnl?networks=solana` | Spot record: realized and unrealized PnL, tokens, best and worst tokens |
| `/onchain/networks/solana/wallets/{address}/trades` | Spot swaps in 30 days, last trade, bot signals |
| `/derivatives/exchanges/phoenix?include_tickers=all` | Phoenix open interest, 24h volume, mark vs index (funding fallback) |
| `/derivatives/exchanges/{venue}?include_tickers=all` | Funding on other perp venues for the same coin |
| `/coins/markets?ids={id}&price_change_percentage=24h,7d` | Price, 24h and 7d move |
| `/coins/{id}/market_chart?days=7` | Daily swing (hourly volatility), which sets the suggested stop |

Phoenix markets map to CoinGecko through the `coinGeckoId` in Phoenix's market list. Answers are cached per endpoint, so one CoinGecko call serves many users.

### The rules in the numbers

- **Crowded**: your side pays at least 0.0025% an hour in funding (twice Phoenix's base rate).
- **Funding per day**: size × leverage × hourly rate × 24, signed so a cost is positive.
- **Suggested stop**: twice the daily swing, at least 1%, and never past 80% of the distance to liquidation.
- **Read lines** state facts only; no advice words, no numbers that aren't in the data.
