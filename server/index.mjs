// Chess Bounty — server (Node, unix socket).
//
// Authoritative game server: it owns the chess state and the AI, so a win/loss
// can never be forged by the client. Settlement uses the house Unlink client to
// pay winners (2x) / refund draws (1x) from the shielded float; losing wagers
// stay with the house.
import http from 'node:http';
import { readFile, stat, unlink } from 'node:fs/promises';
import { existsSync, chmodSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, normalize, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadEnv, cfg, ROOT } from './env.mjs';
loadEnv();
const C = cfg();

import { createUnlinkAuthRoutes } from '@unlink-xyz/sdk/admin';
import {
  getHouse, ensureHouseRegistered, houseEvmUsdcBalance, houseShieldedUsdc,
  houseShieldedRaw, toUnits, fromUnits, shieldedUsdcOf,
} from './wallet.mjs';

// Effective max wager scales with the float: never accept a wager larger than
// a quarter of the current float, so even a win (net -wager) leaves float >= 3x.
function dynamicMaxWager(floatUsdc) {
  return Math.min(C.maxStakeUsdc, Math.floor(Number(floatUsdc) / 4));
}
import {
  initialState, legalMoves, makeMove, gameStatus, inCheck, chooseMove, glyph,
  algebraic, pinnedPieces, LEVELS,
} from '../web/chess.js';

const PIECE_NAMES = { 1: 'pawn', 2: 'knight', 3: 'bishop', 4: 'rook', 5: 'queen', 6: 'king' };
const nameOf = (code) => PIECE_NAMES[Math.abs(code)] || '';

const WEB = join(ROOT, 'web');
const DATA_DIR = join(ROOT, 'data');
const GAMES_FILE = join(DATA_DIR, 'games.json');
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json');
const games = new Map(); // gameId -> game
const sessions = new Map(); // sid -> { eoa, unlinkAddr, updatedAt }

function loadSessions() {
  if (!existsSync(SESSIONS_FILE)) return;
  try { for (const s of JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'))) sessions.set(s.sid, s); } catch {}
}
let sessTimer = null;
function persistSessions() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (sessTimer) return;
  sessTimer = setTimeout(() => {
    sessTimer = null;
    try { writeFileSync(SESSIONS_FILE, JSON.stringify([...sessions.values()])); } catch {}
  }, 150);
}

// ---------- persistence ----------
// Games (including the in-progress chess state) are written to disk so a server
// restart never strands a wager that was already transferred to the house.
function loadGames() {
  if (!existsSync(GAMES_FILE)) return;
  try {
    const arr = JSON.parse(readFileSync(GAMES_FILE, 'utf8'));
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    for (const g of arr) {
      // prune ancient finished games
      if (g.status !== 'awaiting_wager' && g.status !== 'active' && (g.updatedAt || g.createdAt || 0) < cutoff) continue;
      games.set(g.id, g);
    }
    console.log(`loaded ${games.size} persisted games`);
  } catch (e) { console.warn('games load failed:', e?.message || e); }
}
let persistTimer = null;
function persist() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try { writeFileSync(GAMES_FILE, JSON.stringify([...games.values()])); } catch (e) { console.warn('persist failed:', e?.message || e); }
  }, 150);
}

// ---------- cookies / session ----------
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// Ensure a session id; sets the cookie on the response if newly minted.
function ensureSid(req, res) {
  const existing = parseCookies(req).cb_sid;
  if (existing) return existing;
  const sid = randomUUID();
  res.setHeader('Set-Cookie', `cb_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`);
  return sid;
}

// ---------- helpers ----------
function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data);
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.map': 'application/json', '.woff2': 'font/woff2',
};

// Serialize a game's board + legal targets for the client UI.
function viewOf(game) {
  const s = game.state;
  const board = s.board.map((p) => (p ? { code: p, glyph: glyph(p) } : null));
  const legal = game.status === 'active'
    ? legalMoves(s).map((m) => ({ from: m.from, to: m.to, promo: m.promo }))
    : [];
  return {
    id: game.id,
    status: game.status,
    level: game.level,
    wager: game.wager,
    board,
    turn: s.turn === 1 ? 'w' : 'b',
    legal,
    captured: {
      player: (game.caps?.player || []).map((c) => ({ code: c, glyph: glyph(c) })),
      ai: (game.caps?.ai || []).map((c) => ({ code: c, glyph: glyph(c) })),
    },
    lastMove: game.lastMove || null,
    check: inCheck(s, s.turn),
    fullmove: s.full,
    moves: game.sanList,
    settlement: game.settlement || null,
    houseUnlinkAddress: game.houseUnlinkAddress,
  };
}

// Lightweight SAN-ish label for the move log.
function label(piece, m, captured) {
  const t = Math.abs(piece);
  const names = { 1: '', 2: 'N', 3: 'B', 4: 'R', 5: 'Q', 6: 'K' };
  if (m.flag === 'castleK') return 'O-O';
  if (m.flag === 'castleQ') return 'O-O-O';
  const cap = (captured || m.flag === 'ep') ? 'x' : '';
  const dest = algebraic(m.to);
  const promo = m.promo ? '=' + names[Math.abs(m.promo)] : '';
  if (t === 1) return (cap ? 'abcdefgh'[m.from & 7] : '') + cap + dest + promo;
  return names[t] + cap + dest;
}

// ---------- settlement ----------
async function settle(game, outcome) {
  // outcome: 'won' | 'lost' | 'draw'
  game.status = outcome;
  const h = await getHouse();
  try {
    if (outcome === 'won') {
      await ensureHouseRegistered();
      const need = BigInt(toUnits(game.wager * 2));
      const have = await houseShieldedRaw().catch(() => 0n);
      if (have < need) throw new Error(`house float ${have} < payout ${need} — fund the house`);
      const tx = await h.client.transfer({ recipientAddress: game.playerUnlink, token: C.usdc, amount: toUnits(game.wager * 2) });
      const conf = await tx.wait().catch(() => ({ status: 'submitted' }));
      game.settlement = { outcome, paid: game.wager * 2, txId: tx.txId, txHash: conf.txHash || tx.txHash || null, status: conf.status || 'submitted' };
    } else if (outcome === 'draw') {
      await ensureHouseRegistered();
      const tx = await h.client.transfer({ recipientAddress: game.playerUnlink, token: C.usdc, amount: toUnits(game.wager) });
      const conf = await tx.wait().catch(() => ({ status: 'submitted' }));
      game.settlement = { outcome, paid: game.wager, txId: tx.txId, txHash: conf.txHash || tx.txHash || null, status: conf.status || 'submitted' };
    } else {
      game.settlement = { outcome, paid: 0, note: 'house keeps the wager' };
    }
  } catch (e) {
    game.settlement = { outcome, paid: 0, error: String(e?.message || e) };
  }
  return game.settlement;
}

// terminal-status check after a move; returns the player-facing outcome or null
function outcomeAfterMove(game, moverWasPlayer) {
  const st = gameStatus(game.state);
  if (st === 'checkmate') return moverWasPlayer ? 'won' : 'lost';
  if (st === 'stalemate' || st === 'draw') return 'draw';
  return null;
}

// ---------- API routes ----------
const routesPromise = (async () => {
  const h = await getHouse();
  return createUnlinkAuthRoutes({
    admin: h.admin,
    // Demo: the player owns their own wallet-derived account; no app login.
    authenticate: async () => ({ ok: true }),
    authorizeUnlinkAddress: async () => true,
  });
})();

function touch(game) { game.updatedAt = Date.now(); persist(); }

async function handleApi(req, res, url) {
  const p = url.pathname;
  const sid = ensureSid(req, res);

  if (req.method === 'GET' && p === '/api/config') {
    return json(res, 200, {
      dynamicEnvId: C.dynamicEnvId,
      unlinkEnv: C.unlinkEnv,
      appId: C.appId,
      chainId: C.chainId,
      chainIdHex: '0x' + C.chainId.toString(16),
      usdc: C.usdc,
      usdcDecimals: C.usdcDecimals,
      publicRpcUrl: C.publicRpcUrl,
      minStakeUsdc: C.minStakeUsdc,
      maxStakeUsdc: C.maxStakeUsdc,
      levels: Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [k, v.label])),
      explorer: 'https://testnet.arcscan.app',
    });
  }

  if (req.method === 'GET' && p === '/api/house') {
    // Player-facing: only the derived max wager + a funded flag. The exact
    // shielded float and the public funding address are NOT exposed — the float
    // is a shielded balance, and the EVM address is operator-only. Full details
    // require the admin token.
    const shielded = await houseShieldedUsdc().catch(() => '0');
    const maxWager = Math.max(0, dynamicMaxWager(shielded));
    const base = { funded: maxWager >= C.minStakeUsdc, maxWager };
    const isAdmin = process.env.HOUSE_ADMIN_TOKEN && req.headers['x-admin-token'] === process.env.HOUSE_ADMIN_TOKEN;
    if (!isAdmin) return json(res, 200, base);
    const h = await getHouse();
    const evm = await houseEvmUsdcBalance().catch(() => 'err');
    return json(res, 200, { ...base, evmAddress: h.evmAddress, unlinkAddress: h.unlinkAddress, evmUsdc: evm, shieldedUsdc: shielded, registered: h.registered });
  }

  // Remember a connected wallet across reloads (server-side, keyed by cookie).
  if (p === '/api/session') {
    if (req.method === 'POST') {
      const body = await readBody(req);
      const eoa = String(body.eoa || ''); const unlinkAddr = String(body.unlinkAddr || '');
      if (!eoa || !unlinkAddr.startsWith('unlink1')) return json(res, 400, { error: 'eoa and unlinkAddr required' });
      sessions.set(sid, { sid, eoa, unlinkAddr, updatedAt: Date.now() });
      persistSessions();
      return json(res, 200, { ok: true });
    }
    // GET — return the remembered wallet + its shielded balance (admin read)
    const rec = sessions.get(sid);
    if (!rec) return json(res, 200, { connected: false });
    const shieldedUsdc = await shieldedUsdcOf(rec.unlinkAddr).catch(() => '0');
    return json(res, 200, { connected: true, eoa: rec.eoa, unlinkAddr: rec.unlinkAddr, shieldedUsdc });
  }
  if (req.method === 'POST' && p === '/api/session/logout') {
    sessions.delete(sid);
    persistSessions();
    res.setHeader('Set-Cookie', 'cb_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // Unlink browser-client backend routes.
  if (p === '/api/unlink/register' || p === '/api/unlink/authorization-token') {
    const routes = await routesPromise;
    const request = new Request('http://local' + p, {
      method: req.method,
      headers: { 'content-type': req.headers['content-type'] || 'application/json' },
      body: req.method === 'POST' ? Buffer.concat(await collect(req)) : undefined,
    });
    const response = p.endsWith('/register')
      ? await routes.register(request)
      : await routes.authorizationToken(request);
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }

  // Fund the shielded float: deposit (EVM USDC - gas reserve) into Unlink.
  // Guarded admin action — requires the x-admin-token header.
  if (req.method === 'POST' && p === '/api/house/fund') {
    const token = process.env.HOUSE_ADMIN_TOKEN || '';
    if (!token || req.headers['x-admin-token'] !== token) return json(res, 401, { error: 'unauthorized' });
    const h = await getHouse();
    await ensureHouseRegistered();
    const evmStr = await houseEvmUsdcBalance();
    const depositable = Math.max(0, Number(evmStr) - C.gasReserveUsdc);
    if (depositable <= 0) return json(res, 400, { error: `house EVM USDC ${evmStr} <= gas reserve ${C.gasReserveUsdc}; fund ${h.evmAddress}` });
    try {
      const tx = await h.client.depositWithApproval({ token: C.usdc, amount: toUnits(depositable) });
      const conf = await tx.wait().catch(() => ({ status: 'submitted' }));
      return json(res, 200, { deposited: depositable, txId: tx.txId, status: conf.status || 'submitted', shieldedUsdc: await houseShieldedUsdc() });
    } catch (e) {
      return json(res, 500, { error: String(e?.message || e) });
    }
  }

  if (req.method === 'POST' && p === '/api/game/start') {
    const body = await readBody(req);
    const level = LEVELS[body.level] ? body.level : 'medium';
    const wager = Number(body.wager);
    const playerUnlink = String(body.playerUnlink || '');
    if (!(wager >= C.minStakeUsdc)) return json(res, 400, { error: `minimum wager is ${C.minStakeUsdc} USDC` });
    if (!playerUnlink.startsWith('unlink1')) return json(res, 400, { error: 'valid playerUnlink address required' });
    const h = await getHouse();
    await ensureHouseRegistered();
    const houseBefore = await houseShieldedRaw().catch(() => 0n);
    // Dynamic cap: wager must be <= float/4, so even a win (net -wager) leaves
    // the float >= 3x and the house is always able to cover the 2x payout.
    const dynMax = dynamicMaxWager(fromUnits(houseBefore));
    if (dynMax < C.minStakeUsdc) {
      return json(res, 400, { error: 'house float too low for games right now — try again shortly' });
    }
    if (wager > dynMax) {
      return json(res, 400, { error: `max wager right now is ${dynMax} USDC (scales with the house float)` });
    }
    const game = {
      id: randomUUID(), level, wager, playerUnlink, sid,
      state: initialState(), status: 'awaiting_wager',
      houseUnlinkAddress: h.unlinkAddress, houseBefore: houseBefore.toString(),
      sanList: [], caps: { player: [], ai: [] }, lastMove: null, settlement: null,
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    games.set(game.id, game);
    persist();
    return json(res, 200, { ...viewOf(game), houseUnlinkAddress: h.unlinkAddress, wagerUnits: toUnits(wager) });
  }

  if (req.method === 'POST' && p === '/api/game/confirm-wager') {
    const body = await readBody(req);
    const game = games.get(body.gameId);
    if (!game) return json(res, 404, { error: 'unknown game' });
    if (game.status !== 'awaiting_wager') return json(res, 200, viewOf(game));
    const before = BigInt(game.houseBefore);
    const need = before + BigInt(toUnits(game.wager));
    const check = async () => {
      const now = await houseShieldedRaw().catch(() => before);
      if (now >= need) { game.status = 'active'; touch(game); return true; }
      return false;
    };
    // quick mode: a single balance read, no blocking poll. The client uses this
    // to detect an already-paid wager (fresh start or resume) before deciding to
    // transfer, so we never block 90s before the money has even moved.
    if (body.quick) { await check(); return json(res, 200, viewOf(game)); }
    // poll the house's own shielded balance for the incoming private transfer
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (await check()) return json(res, 200, viewOf(game));
      await sleep(2500);
    }
    return json(res, 408, { error: 'wager not detected yet; try again after the transfer confirms', ...viewOf(game) });
  }

  if (req.method === 'POST' && p === '/api/game/move') {
    const body = await readBody(req);
    const game = games.get(body.gameId);
    if (!game) return json(res, 404, { error: 'unknown game' });
    if (game.status !== 'active') return json(res, 400, { error: `game is ${game.status}` });
    const from = Number(body.from), to = Number(body.to);
    const promo = body.promo ? Math.abs(Number(body.promo)) : 0;
    const candidates = legalMoves(game.state).filter((m) => m.from === from && m.to === to);
    if (!candidates.length) return json(res, 400, { error: 'illegal move' });
    let chosen;
    if (candidates.length === 1) chosen = candidates[0];
    else chosen = candidates.find((m) => Math.abs(m.promo) === (promo || 5)) || candidates[0]; // default promote to queen

    const events = [];
    if (!game.caps) game.caps = { player: [], ai: [] };
    // player's move
    const playerCaptured = chosen.captured;
    game.sanList.push(label(chosen.piece, chosen, chosen.captured));
    makeMove(game.state, chosen);
    game.lastMove = { from: chosen.from, to: chosen.to };
    if (playerCaptured) {
      game.caps.player.push(playerCaptured);
      events.push(`you captured ${glyph(playerCaptured)} ${nameOf(playerCaptured)} on ${algebraic(chosen.to)}`);
    }

    let outcome = outcomeAfterMove(game, true);
    if (inCheck(game.state, -1) && outcome !== 'won') events.push('check to the opponent');

    let aiMove = null;
    if (!outcome) {
      const reply = chooseMove(game.state, game.level); // AI replies
      if (reply) {
        const aiCaptured = reply.captured;
        game.sanList.push(label(reply.piece, reply, reply.captured));
        makeMove(game.state, reply);
        aiMove = { from: reply.from, to: reply.to };
        game.lastMove = aiMove;
        if (aiCaptured) {
          game.caps.ai.push(aiCaptured);
          events.push(`opponent captured ${glyph(aiCaptured)} ${nameOf(aiCaptured)} on ${algebraic(reply.to)}`);
        }
        outcome = outcomeAfterMove(game, false);
        if (inCheck(game.state, 1) && outcome !== 'lost') events.push('you are in check');
      }
    }
    // pinned player pieces, now that it is the player's move again
    if (!outcome) {
      for (const pin of pinnedPieces(game.state, 1)) {
        events.push(`pinned: your ${glyph(pin.piece)} ${nameOf(pin.piece)} on ${algebraic(pin.square)}`);
      }
    }

    let settlement = null;
    if (outcome) settlement = await settle(game, outcome);
    touch(game);
    return json(res, 200, { ...viewOf(game), aiMove, settlement, events });
  }

  if (req.method === 'POST' && p === '/api/game/resign') {
    const body = await readBody(req);
    const game = games.get(body.gameId);
    if (!game) return json(res, 404, { error: 'unknown game' });
    if (game.status !== 'active') return json(res, 200, viewOf(game));
    const settlement = await settle(game, 'lost');
    touch(game);
    return json(res, 200, { ...viewOf(game), settlement });
  }

  // Resume: the player's most recent unfinished game, found by session cookie
  // or by their (deterministic) Unlink address. Prevents a closed window from
  // stranding a wager that was already moved to the house.
  if (req.method === 'GET' && p === '/api/game/active') {
    const playerUnlink = url.searchParams.get('playerUnlink') || '';
    let best = null;
    for (const g of games.values()) {
      if (g.status !== 'awaiting_wager' && g.status !== 'active') continue;
      if (g.sid === sid || (playerUnlink && g.playerUnlink === playerUnlink)) {
        if (!best || (g.updatedAt || g.createdAt) > (best.updatedAt || best.createdAt)) best = g;
      }
    }
    if (!best) return json(res, 200, { none: true });
    return json(res, 200, { ...viewOf(best), houseUnlinkAddress: best.houseUnlinkAddress, wagerUnits: toUnits(best.wager) });
  }

  if (req.method === 'GET' && p === '/api/game') {
    const id = url.searchParams.get('id');
    const game = games.get(id);
    if (!game) return json(res, 404, { error: 'unknown game' });
    return json(res, 200, viewOf(game));
  }

  return json(res, 404, { error: 'not found' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function collect(req) { const c = []; for await (const ch of req) c.push(ch); return c; }

// ---------- static serving ----------
async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const path = normalize(join(WEB, rel));
  if (!path.startsWith(WEB)) return json(res, 403, { error: 'forbidden' });
  try {
    const s = await stat(path);
    if (s.isDirectory()) throw new Error('dir');
    const data = await readFile(path);
    res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    // SPA-ish fallback to index.html for unknown non-API paths
    if (!rel.startsWith('/api') && !extname(rel)) {
      try { res.writeHead(200, { 'content-type': MIME['.html'] }); res.end(await readFile(join(WEB, 'index.html'))); return; } catch {}
    }
    json(res, 404, { error: 'not found' });
  }
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await serveStatic(req, res, url);
  } catch (e) {
    console.error('request error', e);
    json(res, 500, { error: String(e?.message || e) });
  }
});

async function main() {
  loadEnv();
  loadGames();
  loadSessions();
  const h = await getHouse();
  console.log('=================================================================');
  console.log(' Chess Bounty — house wallet');
  console.log('   EVM (fund this with USDC on Arc testnet):', h.evmAddress);
  console.log('   Unlink shielded float address:          ', h.unlinkAddress);
  console.log('=================================================================');
  // Best-effort: register the house Unlink account at boot.
  ensureHouseRegistered().then(() => console.log('house Unlink account registered'))
    .catch((e) => console.warn('house registration deferred:', e?.message || e));

  if (C.port) {
    server.listen(C.port, () => console.log(`listening on http://localhost:${C.port}`));
  } else {
    if (existsSync(C.socketPath)) await unlink(C.socketPath).catch(() => {});
    server.listen(C.socketPath, () => {
      try { chmodSync(C.socketPath, 0o660); } catch {}
      console.log(`listening on unix socket ${C.socketPath}`);
    });
  }
}
main().catch((e) => { console.error('fatal', e); process.exit(1); });
