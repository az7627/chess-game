const { Chess } = require('chess.js');

const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

function chooseAiMove(chess) {
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;

  let best = null;
  let bestScore = -Infinity;
  for (const m of moves) {
    let score = (Math.random() - 0.5) * 30;
    if (m.captured) score += PIECE_VALUES[m.captured];
    if (m.promotion) score += PIECE_VALUES[m.promotion];
    score += avoidRecapturePenalty(chess, m);
    if (m.flags.includes('k') || m.flags.includes('q')) score += 5;
    if (m.san.includes('+')) score += 15;
    if (m.san.endsWith('#')) score += 100000;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return best;
}

// 走完这步后，若己方棋子将落入对方势力范围并被吃回，则惩罚
function avoidRecapturePenalty(chess, move) {
  try {
    const clone = new Chess(chess.fen());
    clone.move({ from: move.from, to: move.to, promotion: move.promotion });
    for (const e of clone.moves({ verbose: true })) {
      if (e.to === move.to) return -PIECE_VALUES[move.piece] * 0.7;
    }
  } catch (e) {
    // ignore
  }
  return 0;
}

module.exports = { chooseAiMove };