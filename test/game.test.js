const assert = require('assert');
const Game = require('../src/game');

async function main() {
  // 1. 王走入被攻击格（禁止送将）
  const g1 = new Game({ minutes: 10 });
  g1.chess.load('4r3/8/8/8/3K4/8/8/4k3 w - - 0 1'); // 黑车 e8, 白王 d4, 黑王 e1
  const bad = g1.move('d4', 'e4'); // e4 在 e 线被车攻击
  assert.ok(!bad.ok, '王走入被攻击格必须拒绝');
  const ok = g1.move('d4', 'c4');
  assert.ok(ok.ok, '王走到安全格应允许');
  console.log('[ok] 王不能走入被攻击格');

  // 2. 逼和（困毙）判和
  const g2 = new Game({ minutes: 10 });
  g2.chess.load('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  assert.ok(g2.chess.isStalemate(), '应为逼和局面');
  g2._checkEnd();
  assert.strictEqual(g2.result, 'draw');
  assert.strictEqual(g2.reason, 'stalemate');
  console.log('[2] 困毙判和棋');

  // 3. 将死
  const g3 = new Game({ minutes: 10 });
  g3.move('f2', 'f3');
  g3.move('e7', 'e5');
  g3.move('g2', 'g4');
  g3.move('d8', 'h4');
  assert.ok(g3.over, '愚人杀应终局');
  assert.strictEqual(g3.result, 'b');
  assert.strictEqual(g3.reason, 'checkmate');
  console.log('[3] 将死 → 黑胜');

  // 4. 将军时只能解将
  const g4 = new Game({ minutes: 10 });
  g4.chess.load('3k3r/8/3Q4/8/8/8/8/7K b - - 0 1'); // 黑王 d8 被白后 d6 沿 d 线将军
  assert.ok(g4.inCheck, '黑方应处于将军');
  const still = g4.move('h8', 'h7'); // 挪车不解决将军
  assert.ok(!still.ok, '将军时必须解将');
  const good = g4.move('d8', 'c8'); // 王走出解将
  assert.ok(good.ok, '解将走法应被允许');
  console.log('[4] 将军时非解将走法被拒');

  // 5. 超时判负 + 子力不足改判和
  const g5 = new Game({ minutes: 1 });
  g5.time.w = 200;
  const timed = g5.tick(300);
  assert.ok(timed && g5.over, '超时触发终局');
  assert.strictEqual(g5.result, 'b');
  assert.strictEqual(g5.reason, 'timeout');
  console.log('[5] 超时判负');

  const g6 = new Game({ minutes: 1 });
  g6.chess.load('k7/8/8/8/8/8/8/K7 w - - 0 1'); // 仅两王, 超时 → 和
  g6.time.w = 5;
  g6.tick(500);
  assert.strictEqual(g6.reason, 'timeout_insufficient');
  assert.strictEqual(g6.result, 'draw');
  console.log('[6] 超时但子力不足 → 和棋');

  // 7. 认输
  const g7 = new Game({ minutes: 10 });
  g7.resign('w');
  assert.strictEqual(g7.result, 'b');
  assert.strictEqual(g7.reason, 'resign');
  console.log('[7] 认输 → 对方胜');

  // 8. 走法提示只含合法格
  const g8 = new Game({ minutes: 10 });
  const ms = g8.legalMoves('e2');
  assert.deepStrictEqual(ms.map((m) => m.to).sort(), ['e3', 'e4']);
  console.log('[8] e2 走法提示 = e3,e4');

  // 9. PGN 生成（头信息 + 走法 + 结果）
  const g9 = new Game({ minutes: 10 });
  g9.move('e2', 'e4');
  g9.move('e7', 'e5');
  g9.move('g1', 'f3');
  const pgn = g9.getPgn('小明', 'AI 对手');
  assert.ok(pgn.includes('[White "小明"]'), 'PGN 应含白方名');
  assert.ok(pgn.includes('[Black "AI 对手"]'), 'PGN 应含黑方名');
  assert.ok(pgn.includes('[Date "'), 'PGN 应含日期');
  assert.ok(pgn.includes('1. e4 e5 2. Nf3'), 'PGN 应含走法');
  assert.ok(pgn.trimEnd().endsWith('*'), '未结束对局结果应为 *');
  const g9b = new Game({ minutes: 10 });
  assert.strictEqual(g9b.getPgn('w', 'b'), null, '无走子时 PGN 应为 null');
  console.log('[9] PGN 生成: 头信息/走法/结果正确');

  // 10. PGN 解析回放（parsePgn 往返）
  const { parsePgn } = require('../src/pgn');
  const res = parsePgn(pgn);
  assert.ok(res.ok, 'PGN 应可解析');
  assert.strictEqual(res.moves.length, 3);
  assert.strictEqual(res.fens.length, 4);
  assert.strictEqual(res.fens[0].split(' ')[0], 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');
  assert.strictEqual(res.moves[2].san, 'Nf3');
  assert.strictEqual(res.headers.White, '小明');
  assert.ok(!parsePgn('').ok, '空内容应失败');
  assert.ok(!parsePgn('garbage 1. e4 e9').ok, '非法 PGN 应失败');
  const res2 = parsePgn(res.pgn);
  assert.ok(res2.ok && res2.moves.length === 3, '标准化 PGN 应可再次解析');
  console.log('[10] PGN 解析回放: 走法/FEN/头信息正确');

  console.log('\nGame 单元测试全部通过 ✔');
}

main().catch((e) => {
  console.error('测试失败:', e.message);
  process.exit(1);
});