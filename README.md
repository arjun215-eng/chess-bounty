# Chess Bounty

Play chess against a rule-based AI for a **private USDC wager** on Arc testnet.
The purse wallet connects via **Dynamic**; the deposit, wager, and payout are
shielded by **Unlink**. Win and you get 2× back privately; lose and the house
keeps it.

> Testnet demo, not audited. Don't put real value behind it.

## How it works

1. Connect an existing EVM wallet through Dynamic (the "purse").
2. **Deposit** USDC into Unlink — a public deposit that creates a private balance.
3. **Stake & play**: your wager is privately transferred to the house's `unlink1`
   account. The server confirms by watching its own shielded balance rise.
4. The server is the **authoritative referee** — it owns the chess state and runs
   the AI, so a win/loss can't be forged by the client. On a terminal position it
   settles from the house's shielded float:
   - **win** → house privately transfers **2×** to you
   - **lose** → house keeps the wager
   - **draw** → wager refunded
5. **Withdraw** your shielded balance back to your wallet anytime.

What's public vs private follows Unlink's model: deposits are public (amount +
sender), but transfers between `unlink1` accounts hide sender, recipient, and
amount. The wager, payout, and refund are all shielded transfers — their on-chain
hashes prove the activity without revealing who or how much.

## The chess engine (`web/chess.js`)

A complete chess engine **and** AI in **437 lines / 17 KB with zero dependencies** —
no `chess.js` npm package, no Stockfish, no WASM. One ES module that runs
unchanged in the browser and in Node.

- **Provably correct move generation.** Validated by [perft](https://www.chessprogramming.org/Perft):
  it reproduces the known node counts *exactly* through depth 5 — **4,865,609
  positions** — which exercises castling, en passant, promotion, and check
  evasion. Run it yourself: `node web/chess.perft.mjs` (perft(5) in ~1.7s).
- **Real search**: negamax with **alpha-beta pruning**, a **quiescence search** so
  it doesn't hang pieces on captures, **MVV-LVA move ordering**, and evaluation
  from material values + **piece-square tables**.
- **Full rules**: legal move generation, check/checkmate/stalemate, the 50-move
  draw, underpromotion, and **absolute-pin detection** (used for the live tactical
  commentary in the activity log).
- **Three Elo tiers** (~800 / ~1400 / ~1900) from one engine, tuned by search
  depth + a blunder probability — no separate models.
- Powers the **server-side referee** (so wins can't be forged) and could drive the
  client too — same file, both sides.

## Stack (no frameworks — vanilla JS)

- **Server** (`server/`): Node, unix socket (or TCP). Static serving + JSON API +
  game refereeing + settlement. Holds the house wallet and a custodial Unlink
  client (`@unlink-xyz/sdk/admin` + `/client`). Games + sessions persist to disk
  so a restart never strands a wager.
- **Frontend** (`web/main.js`, bundled by esbuild → `web/dist/`): Dynamic headless
  connect → viem clients → Unlink `/browser` shielding. ASCII board, unicode
  pieces, drag-and-drop, chess-piece "rain" backdrop.

## Setup

Prereqs: Node 20+, and either `npm` or `bun`.

```bash
cp .env.example .env        # then fill in UNLINK_API_KEY + DYNAMIC_ENV_ID
npm install                 # or: bun install
npm run build               # bundles web/dist/bundle.js
PORT=8799 npm start         # local dev over TCP → http://localhost:8799
```

You need:
- An **Unlink** project + API key — https://dashboard.unlink.xyz
- A **Dynamic** environment id — https://app.dynamic.xyz — and in its dashboard:
  allowlist your origin under *Developers → Security → Allowed CORS Origin*, and
  enable an EVM chain + external-wallet connect.

### The house wallet

On first boot the server generates a fresh house wallet and writes it to
`data/house.json` (mode 600 — **back it up, never commit it**). It prints the
house **EVM address** to the log; send testnet USDC there
([Circle faucet](https://faucet.circle.com/)), then shield it into the float:

```bash
curl -X POST http://localhost:8799/api/house/fund \
  -H "x-admin-token: $(grep HOUSE_ADMIN_TOKEN .env | cut -d= -f2)"
```

The float is the shielded USDC the house pays winners from. The max accepted
wager scales with it (`min(MAX_STAKE_USDC, floor(float/4))`), and a start is
rejected if the float can't cover a 2× payout — so the house stays solvent.

## API (sketch)

`GET /api/config`, `GET /api/house` (player: `{funded, maxWager}`; full details
require `x-admin-token`), `GET|POST /api/session` (remember wallet),
`POST /api/unlink/register|authorization-token` (Unlink auth routes),
`POST /api/game/start|confirm-wager|move|resign`, `GET /api/game/active` (resume).

## What's NOT in this repo

`.env`, `data/` (the house wallet + runtime state), and build output are
gitignored. Provide your own credentials and house wallet.
