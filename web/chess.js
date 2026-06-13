// chess.js — self-contained chess engine + AI (ESM; runs in browser and Node).
// Board: flat array[64], index = row*8 + col. row 0 = rank 1 (white home),
// row 7 = rank 8 (black home). col 0 = file a. White pieces are positive
// integers, black negative; abs value is the piece type.

export const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
export const WHITE = 1, BLACK = -1;

const GLYPHS = {
  1: '♙', 2: '♘', 3: '♗', 4: '♖', 5: '♕', 6: '♔',
  '-1': '♟', '-2': '♞', '-3': '♝', '-4': '♜', '-5': '♛', '-6': '♚',
};
export function glyph(piece) { return piece ? GLYPHS[piece] : ''; }

const sq = (r, c) => r * 8 + c;
const rowOf = (s) => s >> 3;
const colOf = (s) => s & 7;
const onBoard = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;
export const colorOf = (p) => (p > 0 ? WHITE : p < 0 ? BLACK : 0);

export function algebraic(s) {
  return 'abcdefgh'[colOf(s)] + (rowOf(s) + 1);
}

// ---- initial position --------------------------------------------------
export function initialState() {
  const b = new Array(64).fill(0);
  const back = [ROOK, KNIGHT, BISHOP, QUEEN, KING, BISHOP, KNIGHT, ROOK];
  for (let c = 0; c < 8; c++) {
    b[sq(0, c)] = back[c];        // white back rank
    b[sq(1, c)] = PAWN;           // white pawns
    b[sq(6, c)] = -PAWN;          // black pawns
    b[sq(7, c)] = -back[c];       // black back rank
  }
  return {
    board: b,
    turn: WHITE,
    castle: { wk: true, wq: true, bk: true, bq: true },
    ep: -1,           // en-passant target square, or -1
    half: 0,          // halfmove clock
    full: 1,
  };
}

export function cloneState(s) {
  return {
    board: s.board.slice(),
    turn: s.turn,
    castle: { ...s.castle },
    ep: s.ep,
    half: s.half,
    full: s.full,
  };
}

// ---- attack detection --------------------------------------------------
const KNIGHT_D = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const KING_D = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const BISHOP_D = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ROOK_D = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// Is square `s` attacked by side `by` (WHITE/BLACK)?
export function isAttacked(board, s, by) {
  const r = rowOf(s), c = colOf(s);
  // pawns: a white pawn on (r-1,c±1) attacks s; black pawn on (r+1,c±1).
  const pr = by === WHITE ? r - 1 : r + 1;
  for (const dc of [-1, 1]) {
    if (onBoard(pr, c + dc) && board[sq(pr, c + dc)] === by * PAWN) return true;
  }
  for (const [dr, dc] of KNIGHT_D) {
    if (onBoard(r + dr, c + dc) && board[sq(r + dr, c + dc)] === by * KNIGHT) return true;
  }
  for (const [dr, dc] of KING_D) {
    if (onBoard(r + dr, c + dc) && board[sq(r + dr, c + dc)] === by * KING) return true;
  }
  // bishops / queens (diagonal)
  for (const [dr, dc] of BISHOP_D) {
    let nr = r + dr, nc = c + dc;
    while (onBoard(nr, nc)) {
      const p = board[sq(nr, nc)];
      if (p !== 0) {
        if (p === by * BISHOP || p === by * QUEEN) return true;
        break;
      }
      nr += dr; nc += dc;
    }
  }
  // rooks / queens (orthogonal)
  for (const [dr, dc] of ROOK_D) {
    let nr = r + dr, nc = c + dc;
    while (onBoard(nr, nc)) {
      const p = board[sq(nr, nc)];
      if (p !== 0) {
        if (p === by * ROOK || p === by * QUEEN) return true;
        break;
      }
      nr += dr; nc += dc;
    }
  }
  return false;
}

export function kingSquare(board, color) {
  for (let s = 0; s < 64; s++) if (board[s] === color * KING) return s;
  return -1;
}

export function inCheck(state, color) {
  const ks = kingSquare(state.board, color);
  return ks >= 0 && isAttacked(state.board, ks, -color);
}

// Absolutely-pinned pieces for `color`: a friendly piece that is the only thing
// between its own king and an enemy slider on that line.
export function pinnedPieces(state, color) {
  const b = state.board;
  const ks = kingSquare(b, color);
  if (ks < 0) return [];
  const kr = rowOf(ks), kc = colOf(ks);
  const out = [];
  const scan = (dirs, types) => {
    for (const [dr, dc] of dirs) {
      let nr = kr + dr, nc = kc + dc, found = -1;
      while (onBoard(nr, nc)) {
        const p = b[sq(nr, nc)];
        if (p !== 0) {
          if (colorOf(p) === color) { if (found >= 0) break; found = sq(nr, nc); }
          else { if (found >= 0 && types.includes(Math.abs(p))) out.push({ square: found, piece: b[found] }); break; }
        }
        nr += dr; nc += dc;
      }
    }
  };
  scan(ROOK_D, [ROOK, QUEEN]);
  scan(BISHOP_D, [BISHOP, QUEEN]);
  return out;
}

// ---- pseudo-legal move generation -------------------------------------
// move = { from, to, piece, captured, promo, flag }
// flag: '' | 'double' | 'ep' | 'castleK' | 'castleQ'
function pushPawnMoves(list, board, from, color) {
  const r = rowOf(from), c = colOf(from);
  const dir = color === WHITE ? 1 : -1;
  const startRow = color === WHITE ? 1 : 6;
  const promoRow = color === WHITE ? 7 : 0;
  const r1 = r + dir;
  if (onBoard(r1, c) && board[sq(r1, c)] === 0) {
    addPawn(list, from, sq(r1, c), color, 0, promoRow, '');
    if (r === startRow && board[sq(r + 2 * dir, c)] === 0) {
      list.push({ from, to: sq(r + 2 * dir, c), piece: color * PAWN, captured: 0, promo: 0, flag: 'double' });
    }
  }
  for (const dc of [-1, 1]) {
    const nr = r1, nc = c + dc;
    if (!onBoard(nr, nc)) continue;
    const t = board[sq(nr, nc)];
    if (t !== 0 && colorOf(t) === -color) {
      addPawn(list, from, sq(nr, nc), color, t, promoRow, '');
    }
  }
}
function addPawn(list, from, to, color, captured, promoRow, flag) {
  if (rowOf(to) === promoRow) {
    for (const pr of [QUEEN, ROOK, BISHOP, KNIGHT]) {
      list.push({ from, to, piece: color * PAWN, captured, promo: color * pr, flag });
    }
  } else {
    list.push({ from, to, piece: color * PAWN, captured, promo: 0, flag });
  }
}

function pushStep(list, board, from, color, dirs, sliding) {
  const r = rowOf(from), c = colOf(from);
  const piece = board[from];
  for (const [dr, dc] of dirs) {
    let nr = r + dr, nc = c + dc;
    while (onBoard(nr, nc)) {
      const t = board[sq(nr, nc)];
      if (t === 0) {
        list.push({ from, to: sq(nr, nc), piece, captured: 0, promo: 0, flag: '' });
      } else {
        if (colorOf(t) === -color) list.push({ from, to: sq(nr, nc), piece, captured: t, promo: 0, flag: '' });
        break;
      }
      if (!sliding) break;
      nr += dr; nc += dc;
    }
  }
}

export function pseudoMoves(state) {
  const { board, turn: color } = state;
  const list = [];
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (p === 0 || colorOf(p) !== color) continue;
    const t = Math.abs(p);
    if (t === PAWN) pushPawnMoves(list, board, s, color);
    else if (t === KNIGHT) pushStep(list, board, s, color, KNIGHT_D, false);
    else if (t === BISHOP) pushStep(list, board, s, color, BISHOP_D, true);
    else if (t === ROOK) pushStep(list, board, s, color, ROOK_D, true);
    else if (t === QUEEN) pushStep(list, board, s, color, KING_D, true);
    else if (t === KING) pushStep(list, board, s, color, KING_D, false);
  }
  // en passant
  if (state.ep >= 0) {
    const er = rowOf(state.ep), ec = colOf(state.ep);
    const pr = color === WHITE ? er - 1 : er + 1;
    for (const dc of [-1, 1]) {
      if (!onBoard(pr, ec + dc)) continue;
      if (board[sq(pr, ec + dc)] === color * PAWN) {
        list.push({ from: sq(pr, ec + dc), to: state.ep, piece: color * PAWN, captured: -color * PAWN, promo: 0, flag: 'ep' });
      }
    }
  }
  // castling
  const homeRow = color === WHITE ? 0 : 7;
  const kSq = sq(homeRow, 4);
  if (board[kSq] === color * KING && !isAttacked(board, kSq, -color)) {
    const canK = color === WHITE ? state.castle.wk : state.castle.bk;
    const canQ = color === WHITE ? state.castle.wq : state.castle.bq;
    if (canK && board[sq(homeRow, 5)] === 0 && board[sq(homeRow, 6)] === 0 &&
        board[sq(homeRow, 7)] === color * ROOK &&
        !isAttacked(board, sq(homeRow, 5), -color) && !isAttacked(board, sq(homeRow, 6), -color)) {
      list.push({ from: kSq, to: sq(homeRow, 6), piece: color * KING, captured: 0, promo: 0, flag: 'castleK' });
    }
    if (canQ && board[sq(homeRow, 3)] === 0 && board[sq(homeRow, 2)] === 0 && board[sq(homeRow, 1)] === 0 &&
        board[sq(homeRow, 0)] === color * ROOK &&
        !isAttacked(board, sq(homeRow, 3), -color) && !isAttacked(board, sq(homeRow, 2), -color)) {
      list.push({ from: kSq, to: sq(homeRow, 2), piece: color * KING, captured: 0, promo: 0, flag: 'castleQ' });
    }
  }
  return list;
}

// ---- make / undo -------------------------------------------------------
export function makeMove(state, m) {
  const b = state.board;
  const undo = {
    captured: m.captured, ep: state.ep, castle: { ...state.castle },
    half: state.half, full: state.full,
    capSquare: -1, capPiece: 0,
  };
  const color = colorOf(m.piece);
  // move piece
  b[m.to] = m.promo ? m.promo : m.piece;
  b[m.from] = 0;
  // en-passant capture removes pawn behind target
  if (m.flag === 'ep') {
    const capSq = sq(rowOf(m.from), colOf(m.to));
    undo.capSquare = capSq; undo.capPiece = b[capSq];
    b[capSq] = 0;
  }
  // castling: move the rook too
  if (m.flag === 'castleK') {
    const hr = rowOf(m.from);
    b[sq(hr, 5)] = b[sq(hr, 7)]; b[sq(hr, 7)] = 0;
  } else if (m.flag === 'castleQ') {
    const hr = rowOf(m.from);
    b[sq(hr, 3)] = b[sq(hr, 0)]; b[sq(hr, 0)] = 0;
  }
  // update castling rights
  const c = state.castle;
  if (m.piece === WHITE * KING) { c.wk = false; c.wq = false; }
  if (m.piece === BLACK * KING) { c.bk = false; c.bq = false; }
  if (m.from === sq(0, 0) || m.to === sq(0, 0)) c.wq = false;
  if (m.from === sq(0, 7) || m.to === sq(0, 7)) c.wk = false;
  if (m.from === sq(7, 0) || m.to === sq(7, 0)) c.bq = false;
  if (m.from === sq(7, 7) || m.to === sq(7, 7)) c.bk = false;
  // en-passant target
  state.ep = m.flag === 'double' ? sq((rowOf(m.from) + rowOf(m.to)) / 2, colOf(m.from)) : -1;
  // clocks
  state.half = (m.captured || Math.abs(m.piece) === PAWN) ? 0 : state.half + 1;
  if (color === BLACK) state.full += 1;
  state.turn = -color;
  return undo;
}

export function undoMove(state, m, undo) {
  const b = state.board;
  const color = colorOf(m.piece);
  b[m.from] = m.piece;
  b[m.to] = m.captured && m.flag !== 'ep' ? m.captured : 0;
  if (m.flag === 'ep') {
    b[m.to] = 0;
    b[undo.capSquare] = undo.capPiece;
  }
  if (m.flag === 'castleK') {
    const hr = rowOf(m.from);
    b[sq(hr, 7)] = b[sq(hr, 5)]; b[sq(hr, 5)] = 0;
  } else if (m.flag === 'castleQ') {
    const hr = rowOf(m.from);
    b[sq(hr, 0)] = b[sq(hr, 3)]; b[sq(hr, 3)] = 0;
  }
  state.ep = undo.ep;
  state.castle = undo.castle;
  state.half = undo.half;
  state.full = undo.full;
  state.turn = color;
}

// ---- legal moves -------------------------------------------------------
export function legalMoves(state) {
  const color = state.turn;
  const out = [];
  for (const m of pseudoMoves(state)) {
    const u = makeMove(state, m);
    if (!isAttacked(state.board, kingSquare(state.board, color), -color)) out.push(m);
    undoMove(state, m, u);
  }
  return out;
}

export function moveKey(m) {
  return algebraic(m.from) + algebraic(m.to) + (m.promo ? 'nbrq'[[KNIGHT, BISHOP, ROOK, QUEEN].indexOf(Math.abs(m.promo))] : '');
}

// game status: 'playing' | 'checkmate' | 'stalemate' | 'draw'
export function gameStatus(state) {
  const moves = legalMoves(state);
  if (moves.length === 0) return inCheck(state, state.turn) ? 'checkmate' : 'stalemate';
  if (state.half >= 100) return 'draw';
  return 'playing';
}

// ---- evaluation --------------------------------------------------------
const VAL = { 1: 100, 2: 320, 3: 330, 4: 500, 5: 900, 6: 20000 };
// piece-square tables from white's perspective, row 0 = rank 1.
const PST = {
  1: [ 0, 0, 0, 0, 0, 0, 0, 0,  5, 10, 10,-20,-20, 10, 10, 5,  5, -5,-10, 0, 0,-10, -5, 5,  0, 0, 0, 20, 20, 0, 0, 0,  5, 5, 10, 25, 25, 10, 5, 5,  10, 10, 20, 30, 30, 20, 10, 10,  50, 50, 50, 50, 50, 50, 50, 50,  0, 0, 0, 0, 0, 0, 0, 0 ],
  2: [ -50,-40,-30,-30,-30,-30,-40,-50, -40,-20, 0, 5, 5, 0,-20,-40, -30, 5, 10, 15, 15, 10, 5,-30, -30, 0, 15, 20, 20, 15, 0,-30, -30, 5, 15, 20, 20, 15, 5,-30, -30, 0, 10, 15, 15, 10, 0,-30, -40,-20, 0, 0, 0, 0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50 ],
  3: [ -20,-10,-10,-10,-10,-10,-10,-20, -10, 5, 0, 0, 0, 0, 5,-10, -10, 10, 10, 10, 10, 10, 10,-10, -10, 0, 10, 10, 10, 10, 0,-10, -10, 5, 5, 10, 10, 5, 5,-10, -10, 0, 5, 10, 10, 5, 0,-10, -10, 0, 0, 0, 0, 0, 0,-10, -20,-10,-10,-10,-10,-10,-10,-20 ],
  4: [ 0, 0, 0, 5, 5, 0, 0, 0, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 5, 10, 10, 10, 10, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0 ],
  5: [ -20,-10,-10, -5, -5,-10,-10,-20, -10, 0, 5, 0, 0, 0, 0,-10, -10, 5, 5, 5, 5, 5, 0,-10, 0, 0, 5, 5, 5, 5, 0, -5, -5, 0, 5, 5, 5, 5, 0, -5, -10, 0, 5, 5, 5, 5, 0,-10, -10, 0, 0, 0, 0, 0, 0,-10, -20,-10,-10, -5, -5,-10,-10,-20 ],
  6: [ 20, 30, 10, 0, 0, 10, 30, 20, 20, 20, 0, 0, 0, 0, 20, 20, -10,-20,-20,-20,-20,-20,-20,-10, -20,-30,-30,-40,-40,-30,-30,-20, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30 ],
};

// score from the perspective of `state.turn` (positive = good for side to move).
export function evaluate(state) {
  const b = state.board;
  let score = 0;
  for (let s = 0; s < 64; s++) {
    const p = b[s];
    if (p === 0) continue;
    const t = Math.abs(p);
    const color = colorOf(p);
    const pstIdx = color === WHITE ? s : (7 - rowOf(s)) * 8 + colOf(s);
    const v = VAL[t] + PST[t][pstIdx];
    score += color === WHITE ? v : -v;
  }
  return state.turn === WHITE ? score : -score;
}

// ---- search (negamax + alpha-beta + quiescence) -----------------------
function orderMoves(moves) {
  // MVV-LVA-ish: captures first, by captured value, then promotions.
  return moves.sort((a, b) => {
    const ca = (a.captured ? VAL[Math.abs(a.captured)] * 10 - VAL[Math.abs(a.piece)] : 0) + (a.promo ? VAL[Math.abs(a.promo)] : 0);
    const cb = (b.captured ? VAL[Math.abs(b.captured)] * 10 - VAL[Math.abs(b.piece)] : 0) + (b.promo ? VAL[Math.abs(b.promo)] : 0);
    return cb - ca;
  });
}

function quiesce(state, alpha, beta) {
  let stand = evaluate(state);
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  const caps = orderMoves(pseudoMoves(state).filter((m) => m.captured || m.promo));
  const color = state.turn;
  for (const m of caps) {
    const u = makeMove(state, m);
    if (isAttacked(state.board, kingSquare(state.board, color), -color)) { undoMove(state, m, u); continue; }
    const score = -quiesce(state, -beta, -alpha);
    undoMove(state, m, u);
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

function negamax(state, depth, alpha, beta, useQuies) {
  if (depth === 0) return useQuies ? quiesce(state, alpha, beta) : evaluate(state);
  const color = state.turn;
  const moves = orderMoves(pseudoMoves(state));
  let legal = 0;
  let best = -Infinity;
  for (const m of moves) {
    const u = makeMove(state, m);
    if (isAttacked(state.board, kingSquare(state.board, color), -color)) { undoMove(state, m, u); continue; }
    legal++;
    const score = -negamax(state, depth - 1, -beta, -alpha, useQuies);
    undoMove(state, m, u);
    if (score > best) best = score;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  if (legal === 0) {
    // checkmate or stalemate
    return inCheck(state, color) ? -30000 + (10 - depth) : 0;
  }
  return best;
}

// Difficulty presets. blunder = chance of playing a random legal move.
export const LEVELS = {
  low:    { depth: 2, quies: false, blunder: 0.30, label: 'Low (~800)' },
  medium: { depth: 3, quies: true,  blunder: 0.08, label: 'Medium (~1400)' },
  high:   { depth: 4, quies: true,  blunder: 0.00, label: 'High (~1900)' },
};

// Pick a move for the side to move. `rng` defaults to Math.random.
export function chooseMove(state, level = 'medium', rng = Math.random) {
  const cfg = LEVELS[level] || LEVELS.medium;
  const moves = legalMoves(state);
  if (moves.length === 0) return null;
  // blunder: occasionally play a random legal move (capped so it isn't suicidal at high tiers)
  if (cfg.blunder > 0 && rng() < cfg.blunder) {
    return moves[Math.floor(rng() * moves.length)];
  }
  const ordered = orderMoves(moves);
  let best = null, bestScore = -Infinity;
  const scored = [];
  for (const m of ordered) {
    const u = makeMove(state, m);
    const score = -negamax(state, cfg.depth - 1, -Infinity, Infinity, cfg.quies);
    undoMove(state, m, u);
    scored.push({ m, score });
    if (score > bestScore) { bestScore = score; best = m; }
  }
  // at low tier, pick randomly among near-best to feel less robotic
  if (level === 'low') {
    const near = scored.filter((x) => x.score >= bestScore - 40);
    return near[Math.floor(rng() * near.length)].m;
  }
  return best;
}
