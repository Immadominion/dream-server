# dream-server

The backend for [Dream](https://github.com/Immadominion/dream), a perps trading app on Solana built on Phoenix. Hono + TypeScript, Postgres through drizzle, tests in vitest.

It serves:

- `/v1/agents`: **Dream Agents**, new for the CoinGecko × Superteam Long Tail hackathon (built from 10 Dec 2026). Practice-first automated perps agents (Rider, Scout, Carry) alongside Shadow (copy trading).
- `/v1/intel`: **Smart Copy**, new for Long Tail (built from 10 Dec 2026). On-chain Phoenix trader discovery, bot vs. person classification, wallet report cards, and "Before you copy" market checks. Always on.
- `/v1/copy` and `/v1/broadcasters`: the copy engine (follow a wallet; leaders who broadcast their trades). On when `COPY_ENGINE_ENABLED=true`.
- `/v1/rpc`: allowlisted Solana JSON-RPC proxy so the mobile app never ships an RPC API key in the APK.
- `/v1/dreams`, `/v1/analytics`, `/v1/telegram`, `/health`.

## Run it

```bash
npm install
cp .env.example .env      # then fill in the keys below
npm run dev               # http://localhost:3002, migrations run at boot
npm test                  # vitest
```

Key environment variables in `.env`:

| Variable | What for |
|---|---|
| `DATABASE_URL` | Postgres for the trader index, copy engine, and agents |
| `COINGECKO_PRO_API_KEY` | CoinGecko Pro API (Analyst plan). Sent only as the `x-cg-pro-api-key` header, never to the app. |
| `HELIUS_API_KEY` | On-chain Phoenix trader indexer, Seeker Genesis Token (SGT) check, and `/v1/rpc` proxy |
| `ANTHROPIC_API_KEY` | Optional. Writes the plain-English "read" lines and agent updates; without it a deterministic template writes them. Every number is verified against source data. |
| `INTEL_INDEXER_ENABLED` | `true` to keep the trader list fresh (runs every 10 minutes in production, serially paced to avoid Phoenix 429s) |
| `AGENT_ENGINE_ENABLED` | `true` to run the Dream Agents engine (practice mode works without live signing) |
| `AGENT_LIVE_ENABLED` | `true` to allow live-eligible agents (currently Rider, which has a positive multi-year post-fee record) to place real Phoenix orders |
| `COPY_ENGINE_ENABLED` | `true` to run the copy-trading orchestrator |
| `PRIVY_PHOENIX_POLICY_ID` | Privy policy ID restricting the server signer to Phoenix-only transactions (checked at registration and before every signature) |

## Dream Agents (`src/agents/`)

| Endpoint | Returns |
|---|---|
| `GET /v1/agents/roster` | Public roster (Rider, Scout, Carry, Shadow) with written rules, traits, backtest equity curve, and live eligibility |
| `GET /v1/agents` | Authenticated user's active and past agents with stats, open positions, and latest event |
| `POST /v1/agents` | Hire an agent in `practice` or `live` mode (budget, risk 1–5, duration, confirm-before-trade) |
| `PATCH /v1/agents/:id` | Update budget, risk, duration, or confirmation mode |
| `POST /v1/agents/:id/pause \| /resume \| /stop` | Control an agent's lifecycle (optional `closePositions` on stop) |
| `GET /v1/agents/:id/events` | Paginated activity timeline explaining every scan, entry, exit, or skip |
| `POST /v1/agents/:id/proposals/:eventId/approve \| /decline` | Approve or decline pending trades when confirm mode is on |

Live money actions require single-use, body-bound `v1` wallet signatures (`X-Wallet-Auth: v1`). Every server-signed transaction passes `assertSafePhoenixTransaction` (only Phoenix, Flight, and ComputeBudget instructions, with the wallet owner as sole signer and fee payer).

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
| `/derivatives/exchanges/phoenix?include_tickers=all` | Phoenix open interest, 24h volume, mark vs index (funding fallback), and busiest markets for Agents |
| `/derivatives/exchanges/{venue}?include_tickers=all` | Funding on other perp venues for the same coin |
| `/coins/markets?ids={id}&price_change_percentage=24h,7d` | Price, 24h and 7d move |
| `/coins/{id}/market_chart?days=7` | Daily swing (hourly volatility), which sets the suggested stop |
| `/search/trending`, `/coins/top_gainers_losers` | Markets watched by the Scout agent (intersected with Phoenix perp markets) |
| `/coins/{id}/ohlc/range` | Multi-year BTC, ETH, and SOL daily candles (Feb 2018 – Dec 2026) powering Rider's post-fee backtest record and equity curve |

Phoenix markets map to CoinGecko through the `coinGeckoId` in Phoenix's market list. Answers are cached per endpoint, so one CoinGecko call serves many users.

### The rules in the numbers

- **Crowded**: your side pays at least 0.0025% an hour in funding (twice Phoenix's base rate).
- **Funding per day**: size × leverage × hourly rate × 24, signed so a cost is positive.
- **Suggested stop**: twice the daily swing, at least 1%, and never past 80% of the distance to liquidation.
- **Read lines** state facts only; no advice words, no numbers that aren't in the data.
