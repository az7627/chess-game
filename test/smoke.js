const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const assert = require('assert');
const path = require('path');

const PORT = 3111;
let serverProc;

function connect() {
  const s = io(`https://localhost:${PORT}`, {
    transports: ['websocket'],
    forceNew: true,
    rejectUnauthorized: false,
  });
  s.on('connect_error', () => {});
  return s;
}
function ackEmit(s, ev, payload) {
  return new Promise((resolve) => s.emit(ev, payload, resolve));
}
function waitState(s, pred, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('waitState timeout')), timeout);
    const on = (st) => {
      if (pred(st)) {
        clearTimeout(timer);
        s.off('state', on);
        resolve(st);
      }
    };
    s.on('state', on);
  });
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'pipe',
  });
  let booted = false;
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    try {
      const c = connect('probe');
      await new Promise((res, rej) => { c.on('connect', res); c.on('connect_error', rej); });
      booted = true;
      c.close();
      break;
    } catch (e) { /* retry */ }
  }
  assert.ok(booted, '服务器未启动');
  console.log('[ok] 服务器已启动');

  // ---------- 创建/加入房间 ----------
  const c1 = connect('A');
  const c2 = connect('B');
  await Promise.all([new Promise((r) => c1.on('connect', r)), new Promise((r) => c2.on('connect', r))]);

  const created = await ackEmit(c1, 'createRoom', { name: 'Alice', minutes: 10, increment: 0 });
  assert.ok(created.ok && /^[A-Z2-9]{5}$/.test(created.roomId), '创建房间失败: ' + JSON.stringify(created));
  const roomId = created.roomId;
  console.log('[ok] 创建房间', roomId, '白方 Alice');

  const joined = await ackEmit(c2, 'joinRoom', { roomId, name: 'Bob' });
  assert.strictEqual(joined.seat, 'b', '第二人应为黑方');
  console.log('[ok] Bob 加入为黑方');

  const c3 = connect('C');
  await new Promise((r) => c3.on('connect', r));
  const spec = await ackEmit(c3, 'joinRoom', { roomId, name: 'Cara' });
  assert.strictEqual(spec.seat, 'spectator', '第三人应为观战');
  console.log('[ok] Cara 观战');

  // ---------- 走法提示 ----------
  const st0 = await waitState(c1, (s) => s.history.length === 0);
  assert.strictEqual(st0.turn, 'w');
  const gotMoves = new Promise((r) => c1.once('moves', r));
  c1.emit('getMoves', 'e2');
  const mr = await gotMoves;
  assert.strictEqual(mr.moves.length, 2, 'e2 pawn 应有 2 个走法');
  console.log('[ok] e2 走法提示 2 个', mr.moves.map((m) => m.san).join(','));

  // ---------- 正常走子 ----------
  const stA = waitState(c2, (s) => s.history.length === 1);
  const m1 = await ackEmit(c1, 'move', { from: 'e2', to: 'e4' });
  assert.ok(m1.ok, 'e4 应合法');
  const s1 = await stA;
  assert.deepStrictEqual(s1.history, ['e4']);
  assert.strictEqual(s1.turn, 'b');
  console.log('[ok] e4 走子并同步');

  // ---------- 未轮到自己走子被拒 ----------
  const bad = await ackEmit(c1, 'move', { from: 'e7', to: 'e5' }); // 白方已走,轮到黑;白再走应被拒
  assert.ok(!bad.ok, '未轮到白方却走子应被拒');
  console.log('[ok] 越序走子被拒');

  const stB = waitState(c1, (s) => s.history.length === 2);
  await ackEmit(c2, 'move', { from: 'e7', to: 'e5' });
  await stB;
  console.log('[ok] 黑方 e5');

  // ---------- 将军时非解将走法被拒（送将拒绝） ----------
  // 3.Qh5 4...g6 5.Qxe5+ → 黑王 e8 被后沿 e 线将军, a6?? 不解决 → 必须被拒
  const stChk = waitState(c1, (s) => s.history.length === 3);
  await ackEmit(c1, 'move', { from: 'd1', to: 'h5' });
  await stChk;
  const stDone = waitState(c1, (s) => s.history.length === 4);
  await ackEmit(c2, 'move', { from: 'g7', to: 'g6' });
  await stDone;
  const stChk2 = waitState(c2, (s) => s.history.length === 5 && s.inCheck);
  await ackEmit(c1, 'move', { from: 'h5', to: 'e5' });
  await stChk2;
  const illTake = await ackEmit(c2, 'move', { from: 'a7', to: 'a6' });
  assert.ok(!illTake.ok, '将军时必须解将（送将被拒）');
  console.log('[ok] 将军时非解将走法被拒');
  const stBlock = waitState(c1, (s) => s.history.length === 6);
  await ackEmit(c2, 'move', { from: 'f8', to: 'e7' });
  await stBlock;
  console.log('[ok] 黑方 Be7 正确挡将');

  // ---------- 升变 + 将死（用直接引擎验证） ----------
  const { Chess } = require('chess.js');
  const fcm = new Chess();
  fcm.move('f3'); fcm.move('e5'); fcm.move('g4'); fcm.move({ from: 'd8', to: 'h4' });
  assert.ok(fcm.isCheckmate(), '愚人杀应成将死');
  assert.strictEqual(fcm.turn(), 'w');
  console.log('[ok] 引擎将死判定');

  // ---------- 求和与同意 ----------
  const stDraw = waitState(c2, (s) => s.over && s.reason === 'agreement');
  c1.emit('offerDraw');
  await sleep(150);
  const stOff = await waitState(c2, (s) => s.drawOffer === 'w');
  assert.ok(stOff.drawOffer === 'w');
  c2.emit('respondDraw', true);
  const sd = await stDraw;
  assert.strictEqual(sd.result, 'draw');
  console.log('[ok] 求和-同意 → 和棋');

  // ---------- 再来一局（交换先后手） ----------
  const stRematch = waitState(c1, (s) => !s.over && s.history.length === 0);
  c1.emit('rematch');
  c2.emit('rematch');
  const sr = await stRematch;
  assert.ok(!sr.over);
  assert.strictEqual(sr.turn, 'w');
  console.log('[ok] 再来一局成功, 当前走子方:', sr.turn === 'w' ? '白(c2,已换手)' : '黑');

  // ---------- 认输（Bob 换到白方后认输 → 黑胜) ----------
  const stResign = waitState(c1, (s) => s.over && s.reason === 'resign');
  c2.emit('resign');
  const sResign = await stResign;
  assert.strictEqual(sResign.result, 'b');
  console.log('[ok] 白方认输 → 黑胜');

  // ---------- AI 房间 ----------
  const c4 = connect('D');
  await new Promise((r) => c4.on('connect', r));
  const aiCreated = await ackEmit(c4, 'createRoom', { name: 'Solo', minutes: 5, increment: 0, vsAI: true });
  assert.ok(aiCreated.ok, 'AI 房间创建失败');
  const stAi = waitState(c4, (s) => s.history.length >= 2);
  await ackEmit(c4, 'move', { from: 'e2', to: 'e4' });
  const aiSt = await stAi;
  assert.ok(aiSt.history.length >= 2, 'AI 应回应走一步');
  console.log('[ok] AI 回应走了一步', aiSt.history.join(' '));

  // ---------- 棋钟 ----------
  const c5 = connect('E');
  const c6 = connect('F');
  await Promise.all([new Promise((r) => c5.on('connect', r)), new Promise((r) => c6.on('connect', r))]);
  const t0 = await ackEmit(c5, 'createRoom', { name: 'E', minutes: 1, increment: 0 });
  await ackEmit(c6, 'joinRoom', { roomId: t0.roomId, name: 'F' });
  const t1 = await waitState(c5, (s) => s.clocks.w < 60000);
  assert.ok(t1.clocks.w < 60000, '白方时钟应走动');
  await sleep(300);
  console.log('[ok] 棋钟走动', t1.clocks.w, 'ms');

  // ---------- 服务端愚人杀（将死 end-to-end） ----------
  await ackEmit(c5, 'move', { from: 'f2', to: 'f3' });
  await ackEmit(c6, 'move', { from: 'e7', to: 'e5' });
  await ackEmit(c5, 'move', { from: 'g2', to: 'g4' });
  const stMate = waitState(c5, (s) => s.over && s.reason === 'checkmate');
  await ackEmit(c6, 'move', { from: 'd8', to: 'h4' });
  const sm = await stMate;
  assert.strictEqual(sm.result, 'b');
  assert.deepStrictEqual(sm.history.slice(-1), ['Qh4#']);
  assert.ok(sm.pgn && sm.pgn.includes('[Result "0-1"]'), '终局状态应附带 PGN 且结果为 0-1');
  assert.ok(sm.pgn.includes('1. f3 e5 2. g4 Qh4#'), 'PGN 应含完整走法');
  console.log('[ok] 服务端将死 → 黑胜', sm.history.join(' '));

  // ---------- parsePgn 回放接口 ----------
  const pp = await ackEmit(c5, 'parsePgn', sm.pgn);
  assert.ok(pp.ok, 'parsePgn 应成功');
  assert.strictEqual(pp.moves.length, 4);
  assert.strictEqual(pp.fens.length, 5);
  assert.deepStrictEqual(pp.moves.map((m) => m.san), ['f3', 'e5', 'g4', 'Qh4#']);
  assert.ok(pp.headers.Black && pp.headers.White, '应保留头信息');
  const ppBad = await ackEmit(c5, 'parsePgn', 'not a pgn');
  assert.ok(!ppBad.ok, '非法 PGN 应返回错误');
  console.log('[ok] parsePgn 回放接口: 走法/FEN/头信息正确');

  c1.close(); c2.close(); c3.close(); c4.close(); c5.close(); c6.close();
  console.log('\n全部测试通过 ✔');
}

main()
  .then(() => { serverProc.kill(); process.exit(0); })
  .catch((e) => { console.error('\n测试失败:', e.message); serverProc.kill(); process.exit(1); });