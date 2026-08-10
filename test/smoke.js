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
  return new Promise((resolve) => {
    if (payload === undefined) s.emit(ev, resolve);
    else s.emit(ev, payload, resolve);
  });
}
function waitEvent(s, ev, pred, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('waitEvent ' + ev + ' timeout')), timeout);
    const on = (p) => {
      if (pred(p)) {
        clearTimeout(timer);
        s.off(ev, on);
        resolve(p);
      }
    };
    s.on(ev, on);
  });
}
function waitState(s, pred, timeout = 5000) {
  return waitEvent(s, 'state', pred, timeout);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  // 防回归：点击走子必须依赖目标格判定与选中状态（曾因状态缺失导致完全无法走子）
  const mainSrc = require('fs').readFileSync(path.join(__dirname, '..', 'public', 'js', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('Board.selected && Board.targets.has(sq)'), 'main.js 必须包含目标格判定');
  assert.ok(mainSrc.includes('attemptMove(Board.selected, sq)'), 'main.js 必须通过 Board.selected 触发走子');
  console.log('[ok] 客户端走子状态防回归断言');

  // 防回归：棋盘渲染必须处理 to 格被吃子 + 同步样式类（曾导致对方棋子渲染成我方棋子）
  const boardSrc = require('fs').readFileSync(path.join(__dirname, '..', 'public', 'js', 'board.js'), 'utf8');
  assert.ok(boardSrc.includes('capturedAtTo'), 'board.js 必须处理 to 格被吃子');
  assert.ok(boardSrc.includes("el.className = 'piece ' + expected.color"), 'board.js 必须同步棋子样式类');
  console.log('[ok] 棋盘捕获渲染防回归断言');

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

  // ---------- 状态同步 ----------
  const st0 = await waitState(c1, (s) => s.history.length === 0);
  assert.strictEqual(st0.turn, 'w');
  console.log('[ok] 初始 state 同步');

  // ---------- 走子 → 轻量 move 事件（无 fen/san，转发给对手） ----------
  const mEvt1 = waitEvent(c2, 'move', (m) => m.from === 'e2' && m.to === 'e4');
  const m1 = await ackEmit(c1, 'move', { from: 'e2', to: 'e4' });
  assert.ok(m1.ok, 'e4 应合法');
  const s1 = await mEvt1;
  assert.strictEqual(s1.turn, 'b');
  assert.strictEqual(s1.flags, 'b');
  assert.ok(s1.clocks && typeof s1.clocks.w === 'number', '应携带棋钟');
  assert.ok(typeof s1.inCheck === 'boolean', '应携带权威 inCheck');
  assert.strictEqual(s1.drawOffer, null, '应携带 drawOffer 且走子后为 null');
  assert.ok(!('fen' in s1), '轻量事件不应含 fen');
  assert.ok(!('san' in s1), '轻量事件不应含 san');
  console.log('[ok] e4 move 事件转发，payload 约 60B');

  // ---------- 未轮到自己走子被拒 ----------
  const bad = await ackEmit(c1, 'move', { from: 'e7', to: 'e5' }); // 白方已走,轮到黑;白再走应被拒
  assert.ok(!bad.ok, '未轮到白方却走子应被拒');
  console.log('[ok] 越序走子被拒');

  const mEvt2 = waitEvent(c1, 'move', (m) => m.to === 'e5');
  await ackEmit(c2, 'move', { from: 'e7', to: 'e5' });
  await mEvt2;
  console.log('[ok] 黑方 e5');

  // ---------- 将军时非解将走法被拒（送将拒绝） ----------
  const mEvt3 = waitEvent(c2, 'move', (m) => m.to === 'h5'); // Qh5 由 c1 走，事件发给 c2
  await ackEmit(c1, 'move', { from: 'd1', to: 'h5' });
  await mEvt3;
  const mEvt4 = waitEvent(c1, 'move', (m) => m.to === 'g6');
  await ackEmit(c2, 'move', { from: 'g7', to: 'g6' });
  await mEvt4;
  const mChk = waitEvent(c2, 'move', (m) => m.to === 'e5');
  await ackEmit(c1, 'move', { from: 'h5', to: 'e5' });
  await mChk;
  const illTake = await ackEmit(c2, 'move', { from: 'a7', to: 'a6' });
  assert.ok(!illTake.ok, '将军时必须解将（送将被拒）');
  console.log('[ok] 将军时非解将走法被拒');
  const mEvt5 = waitEvent(c1, 'move', (m) => m.to === 'e7');
  await ackEmit(c2, 'move', { from: 'f8', to: 'e7' });
  await mEvt5;
  console.log('[ok] 黑方 Be7 正确挡将');

  // ---------- resync：客户端镜像失步时补发权威 state ----------
  const rs = waitState(c1, (s) => s.history.length === 6);
  c1.emit('resync');
  const srs = await rs;
  assert.strictEqual(srs.history.length, 6);
  console.log('[ok] resync 补发完整 state');

  // ---------- 求和与同意（state 广播 + 弹窗数据） ----------
  const stDraw = waitState(c2, (s) => s.over && s.reason === 'agreement');
  c1.emit('offerDraw');
  const stOff = await waitState(c2, (s) => s.drawOffer === 'w');
  assert.ok(stOff.drawOffer === 'w');
  console.log('[ok] 求和广播 drawOffer = w');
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
  console.log('[ok] 再来一局成功, 当前走子方: 白(c2,已换手)');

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
  const aiEvt = waitEvent(c4, 'move', (m) => m.to !== 'e4');
  await ackEmit(c4, 'move', { from: 'e2', to: 'e4' });
  const aiM = await aiEvt;
  assert.ok(aiM.from && aiM.to, 'AI 应回应一步: ' + aiM.from + aiM.to);
  console.log('[ok] AI 回应走了一步', aiM.from + aiM.to);

  // ---------- 棋钟（clock 轻量事件） ----------
  const c5 = connect('E');
  const c6 = connect('F');
  await Promise.all([new Promise((r) => c5.on('connect', r)), new Promise((r) => c6.on('connect', r))]);
  const t0 = await ackEmit(c5, 'createRoom', { name: 'E', minutes: 1, increment: 0 });
  await ackEmit(c6, 'joinRoom', { roomId: t0.roomId, name: 'F' });
  const clk = await waitEvent(c5, 'clock', (c) => c.clocks.w < 60000);
  assert.ok(clk.clocks.w < 60000, '白方时钟应走动');
  console.log('[ok] clock 事件走动', clk.clocks.w, 'ms');

  // ---------- 求和舞：求和→拒绝→对方求和→拒绝，之后仍可正常走子 ----------
  const dance1 = waitState(c5, (s) => s.drawOffer === 'w');
  c5.emit('offerDraw');
  await dance1;
  const dance2 = waitState(c5, (s) => s.drawOffer === null);
  c6.emit('respondDraw', false);
  await dance2;
  const dance3 = waitState(c5, (s) => s.drawOffer === 'b');
  c6.emit('offerDraw');
  await dance3;
  const dance4 = waitState(c5, (s) => s.drawOffer === null);
  c5.emit('respondDraw', false);
  const dEnd = await dance4;
  assert.strictEqual(dEnd.over, false, '拒绝求和不应终局');
  assert.strictEqual(dEnd.turn, 'w', '求和舞不应改变走子方');
  console.log('[ok] 求和舞后 drawOffer 复位、turn 不变');

  // 求和舞后立即验证走子仍正常（f3 愚人杀第一步）
  const afterDance = waitEvent(c6, 'move', (m) => m.from === 'f2' && m.to === 'f3');
  const aDance = await ackEmit(c5, 'move', { from: 'f2', to: 'f3' });
  assert.ok(aDance.ok, '求和舞后应可正常走子: ' + JSON.stringify(aDance));
  await afterDance;
  console.log('[ok] 求和舞后走子正常');

  // ---------- 服务端愚人杀（将死 → 终局广播完整 state，含 PGN；f3 已在求和舞用例中走出） ----------
  await ackEmit(c6, 'move', { from: 'e7', to: 'e5' });
  await ackEmit(c5, 'move', { from: 'g2', to: 'g4' });
  const stMate = waitState(c5, (s) => s.over && s.reason === 'checkmate');
  await ackEmit(c6, 'move', { from: 'd8', to: 'h4' });
  const sm = await stMate;
  assert.strictEqual(sm.result, 'b');
  assert.ok(sm.pgn && sm.pgn.includes('[Result "0-1"]'), '终局 state 应附带 PGN 且结果为 0-1');
  assert.ok(sm.pgn.includes('1. f3 e5 2. g4 Qh4#'), 'PGN 应含完整走法');
  console.log('[ok] 服务端将死 → 黑胜，终局广播完整 state');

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

  // ---------- 退出房间（释放座位 + 房间保留） ----------
  const c7 = connect('G');
  const c8 = connect('H');
  await Promise.all([new Promise((r) => c7.on('connect', r)), new Promise((r) => c8.on('connect', r))]);
  const l0 = await ackEmit(c7, 'createRoom', { name: 'LeaveA', minutes: 5, increment: 0 });
  const lj = await ackEmit(c8, 'joinRoom', { roomId: l0.roomId, name: 'StayB' });
  assert.strictEqual(lj.seat, 'b');
  const lSeatFree = waitState(c8, (s) => !s.players.w.online && s.players.w.name === '');
  c7.emit('leaveRoom');
  await lSeatFree;
  const c9 = connect('I');
  await new Promise((r) => c9.on('connect', r));
  const lj2 = await ackEmit(c9, 'joinRoom', { roomId: l0.roomId, name: 'NewW' });
  assert.strictEqual(lj2.seat, 'w', '退出的座位应可被新玩家补位');
  console.log('[ok] 退出房间后座位释放，新玩家补位为白方');

  // ---------- 退出后原 socket 不能残留 ----------
  const ghost = await ackEmit(c7, 'move', { from: 'e2', to: 'e4' });
  assert.ok(!ghost.ok && ghost.error === '房间不存在', '退出后走子应被拒: ' + JSON.stringify(ghost));
  console.log('[ok] 退出后原连接已与房间脱离');

  c1.close(); c2.close(); c3.close(); c4.close(); c5.close(); c6.close(); c7.close(); c8.close(); c9.close();
  console.log('\n全部测试通过 ✔');
}

main()
  .then(() => { serverProc.kill(); process.exit(0); })
  .catch((e) => { console.error('\n测试失败:', e.message); serverProc.kill(); process.exit(1); });
