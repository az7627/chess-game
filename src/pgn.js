const { Chess } = require('chess.js');

const MAX_LEN = 10000;

function parsePgn(text) {
  const src = String(text || '').trim();
  if (!src) return { ok: false, error: 'PGN 内容为空' };
  if (src.length > MAX_LEN) return { ok: false, error: 'PGN 过长（最多 10000 字符）' };

  let chess;
  try {
    chess = new Chess();
    chess.loadPgn(src);
  } catch (e) {
    return { ok: false, error: 'PGN 解析失败，请检查格式' };
  }

  const hist = chess.history({ verbose: true });
  if (!hist.length) return { ok: false, error: 'PGN 中没有有效走法' };

  const moves = [];
  const fens = [];
  const walker = new Chess();
  fens.push(walker.fen());
  for (const m of hist) {
    const mv = walker.move(m.san);
    moves.push({ san: mv.san, from: mv.from, to: mv.to, check: walker.isCheck() });
    fens.push(walker.fen());
  }

  const headers = {};
  const raw = chess.getHeaders();
  for (const key of Object.keys(raw)) {
    if (raw[key]) headers[key] = raw[key];
  }

  return { ok: true, headers, moves, fens, pgn: chess.pgn() };
}

module.exports = { parsePgn };
