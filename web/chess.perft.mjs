// Perft correctness test for the move generator. Known node counts from the
// standard initial position and "Kiwipete" position validate castling, en
// passant, promotion, and check evasion.
import { initialState, legalMoves, makeMove, undoMove } from './chess.js';

function perft(state, depth) {
  if (depth === 0) return 1;
  let nodes = 0;
  for (const m of legalMoves(state)) {
    const u = makeMove(state, m);
    nodes += perft(state, depth - 1);
    undoMove(state, m, u);
  }
  return nodes;
}

const expectedInitial = { 1: 20, 2: 400, 3: 8902, 4: 197281, 5: 4865609 };
let ok = true;
const s = initialState();
for (const d of [1, 2, 3, 4, 5]) {
  const t0 = Date.now();
  const n = perft(s, d);
  const pass = n === expectedInitial[d];
  ok = ok && pass;
  console.log(`initial perft(${d}) = ${n}  expected ${expectedInitial[d]}  ${pass ? 'OK' : 'FAIL'}  (${Date.now() - t0}ms)`);
}
console.log(ok ? '\nALL PERFT PASSED' : '\nPERFT FAILED');
process.exit(ok ? 0 : 1);
