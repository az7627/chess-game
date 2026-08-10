import { Chess } from './vendor/chess.js';

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const socket = io({ path: window.CHESS_SOCKET_PATH || '/socket.io/' });
  const me = { roomId: null, seat: null, token: null, inRoom: false };
  let state = null;
  let prevFen = null;
  let pendingPromo = null;
  let mode = 'create';
  let replayMode = false;
  let replay = null;
  let orientationBase = 'w';
  let viewFlipped = false;
  let mirror = null; // 本地 chess.js 镜像：走法提示/落子/棋谱全部本地计算
  let pendingLocal = null; // 本地乐观走子 { from, to, promotion, prevFen }：防止权威 state 回退镜像

  // ---------- 棋盘视角 ----------
  function applyOrientation() {
    Board.setOrientation((orientationBase === 'b') !== viewFlipped);
    $('board-col').classList.toggle('flip-bars', orientationBase === 'b' && !replayMode);
  }

  function updateFlipBtn() {
    $('btn-flip').classList.toggle('hidden', !(replayMode || me.seat === 'spectator'));
  }

  // ---------- 本地会话 ----------
  function saveSession() {
    if (me.roomId && me.token) {
      localStorage.setItem('chess_session', JSON.stringify({ roomId: me.roomId, token: me.token }));
    }
  }
  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem('chess_session') || 'null');
    } catch (e) {
      return null;
    }
  }
  function clearSession() {
    localStorage.removeItem('chess_session');
  }

  // ---------- 提示 ----------
  let toastTimer;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function showError(msg) {
    const el = $('form-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function clearError() {
    const el = $('form-error');
    el.textContent = '';
    el.classList.add('hidden');
  }

  // 逐项渲染隔离：任何一项失败不影响其他 UI 更新（避免记谱/状态栏被冻结）
  function safeRender(fn, tag) {
    try {
      fn();
    } catch (e) {
      console.error('[chess] 渲染异常' + (tag ? ' (' + tag + ')' : '') + ':', e);
    }
  }

  function enterRoom(roomId, seat) {
    me.roomId = roomId;
    me.seat = seat;
    me.inRoom = true;
    prevFen = null;
    Board.clearSelection();
    $('room-code').textContent = roomId;
    $('room-info').textContent = seat === 'w' ? '（白方）' : seat === 'b' ? '（黑方）' : '（观战）';
    $('overlay').classList.add('hidden');
    $('game').classList.remove('hidden');
    const s = $('status');
    s.className = 'status';
    s.textContent = '已进入房间，等待对局状态…';
    orientationBase = seat === 'b' ? 'b' : 'w';
    viewFlipped = false;
    applyOrientation();
    updateFlipBtn();
    $('btn-leave').classList.remove('hidden');
  }

  // ---------- 退出房间 ----------
  function leaveToLobby() {
    me.inRoom = false;
    me.seat = null;
    me.roomId = null;
    me.token = null;
    state = null;
    prevFen = null;
    pendingPromo = null;
    mirror = null;
    pendingLocal = null;
    clearSession();
    Board.clearSelection();
    $('game').classList.add('hidden');
    $('overlay').classList.remove('hidden');
  }

  function handleEntry(res) {
    if (!res.ok) return showError(res.error || '进入失败');
    enterRoom(res.roomId, res.seat);
  }

  // ---------- 连接 ----------
  function setConn(ok) {
    const el = $('conn-status');
    el.textContent = ok ? '已连接' : '连接断开，重连中…';
    el.className = 'conn ' + (ok ? 'ok' : 'bad');
  }

  socket.on('connect', () => {
    setConn(true);
    if (me.inRoom) {
      socket.emit('rejoin', { roomId: me.roomId, token: me.token }, (res) => {
        if (res.ok) {
          me.seat = res.seat;
        } else {
          toast('房间已结束，请重新进入');
        }
      });
    } else {
      const saved = loadSession();
      if (saved) {
        socket.emit('rejoin', { roomId: saved.roomId, token: saved.token }, (res) => {
          if (res.ok) {
            me.token = saved.token;
            enterRoom(res.roomId, res.seat);
          } else {
            clearSession();
          }
        });
      }
    }
  });

  socket.on('disconnect', () => setConn(false));
  socket.on('notice', (text) => toast(text));

  // ---------- 状态同步 ----------
  socket.on('state', (st) => {
    if (replayMode) return;
    const wasOver = state && state.over;
    state = st;

    if (st.youAre != null && me.seat !== st.youAre) {
      me.seat = st.youAre;
      const info = $('room-info');
      info.textContent = st.youAre === 'w' ? '（白方）' : st.youAre === 'b' ? '（黑方）' : '（观战）';
      orientationBase = st.youAre === 'b' ? 'b' : 'w';
      viewFlipped = false;
      applyOrientation();
      updateFlipBtn();
    }
    if (st.yourToken) {
      me.token = st.yourToken;
      saveSession();
    }

    if (st.fen !== prevFen) {
      prevFen = st.fen;
      Board.clearSelection();
      safeRender(() => Board.applyFen(st.fen, st.turn, st.lastMove, st.inCheck && !st.over, true), 'state-applyFen');
    }
    try {
      mirror = new Chess(st.fen);
      if (pendingLocal && mirror.fen() === pendingLocal.prevFen) {
        // 服务端状态落后于本地乐观走子：在权威局面上重放该走子，防止镜像回退
        mirror.move({ from: pendingLocal.from, to: pendingLocal.to, promotion: pendingLocal.promotion });
      }
    } catch (e) {
      mirror = null;
    }

    safeRender(() => renderClock(st), 'clock');
    safeRender(() => renderPlayers(st), 'players');
    safeRender(() => renderStatus(st, wasOver), 'status');
    safeRender(() => renderHistory(st), 'history');
    safeRender(() => renderControls(st), 'controls');
  });

  // 对方走子轻量事件：本地镜像应用 + 本地计算动画/棋面
  socket.on('move', (mv) => {
    if (replayMode || !state || !mirror) return;
    const wasOver = state.over;
    let local;
    try {
      local = mirror.move({ from: mv.from, to: mv.to, promotion: mv.promotion || undefined });
    } catch (e) {
      console.error('[chess] 镜像失步，请求 resync:', e && e.message);
      socket.emit('resync'); // 镜像失步，请求权威状态
      return;
    }
    state.fen = mirror.fen();
    state.turn = mv.turn !== undefined ? mv.turn : mirror.turn();
    state.inCheck = mv.inCheck !== undefined ? mv.inCheck : mirror.isCheck();
    state.lastMove = { from: mv.from, to: mv.to, san: local.san, flags: mv.flags || '' };
    state.clocks = mv.clocks;
    state.drawOffer = mv.drawOffer; // 走子后服务端必为 null：同步复位求和 UI
    state.history = (state.history || []).concat(local.san);
    prevFen = state.fen;
    Board.clearSelection();
    safeRender(() => Board.applyFen(state.fen, state.turn, state.lastMove, state.inCheck, true), 'move-applyFen');
    safeRender(() => renderClock(state), 'clock');
    safeRender(() => renderStatus(state, wasOver), 'status');
    safeRender(() => renderHistory(state), 'history');
    safeRender(() => renderControls(state), 'controls');
  });

  // 棋钟轻量事件（每秒一次）
  socket.on('clock', (clk) => {
    if (replayMode || !state) return;
    state.clocks = clk.clocks;
    state.turn = clk.turn;
    safeRender(() => renderClock(state), 'clock');
    safeRender(() => renderStatus(state, false), 'status'); // 状态栏每秒自愈
  });

  function renderClock(st) {
    Clock.update($('clock-w'), st.clocks.w);
    Clock.update($('clock-b'), st.clocks.b);
    $('bar-white').classList.toggle('active', !st.over && st.turn === 'w');
    $('bar-black').classList.toggle('active', !st.over && st.turn === 'b');
  }

  function pText(key) {
    const p = state.players[key];
    if (!p.name) return '等待玩家…';
    if (state.vsAI && key === 'b') return p.name;
    return p.online ? p.name : p.name + '（已离线）';
  }

  function renderPlayers(st) {
    $('pname-w').textContent = pText('w');
    $('pname-b').textContent = pText('b');
  }

  function renderStatus(st, wasOver) {
    const el = $('status');
    el.className = 'status';
    let text;
    const isPlayer = me.seat === 'w' || me.seat === 'b';
    const opp = me.seat === 'w' ? 'b' : me.seat === 'b' ? 'w' : null;

    if (st.over) {
      el.classList.add(st.result === 'draw' ? 'draw' : st.result === me.seat ? 'win' : 'lose');
      text = resultText(st, isPlayer);
    } else if (opp && !st.players[opp].online) {
      text = st.players[opp].name ? '对方已断开连接，等待重连（计时暂停）…' : '等待对手加入房间…';
    } else if (me.seat === 'spectator') {
      text = st.inCheck ? '将军！对局进行中' : '对局进行中';
    } else if (me.seat === st.turn) {
      el.classList.add(st.inCheck ? 'check' : '');
      text = st.inCheck ? '将军！轮到你走棋' : '轮到你走棋';
    } else {
      el.classList.add(st.inCheck ? 'check' : '');
      text = st.inCheck ? '将军！等待对方走棋…' : '等待对方走棋…';
    }
    el.textContent = text;
  }

  function resultText(st, isPlayer) {
    const due = st.reasonText ? '（' + st.reasonText + '）' : '';
    if (st.result === 'draw') return (isPlayer ? '你' : '双方') + '和棋' + due;
    if (st.result === me.seat) return '你赢了！' + due;
    return st.result === 'w' ? '白方胜' + due : '黑方胜' + due;
  }

  function renderHistory(st) {
    const not = $('notation');
    const hist = st.history || [];
    if (!hist.length) {
      not.innerHTML = '<div style="color:#7e8896">—</div>';
      return;
    }
    let html = '';
    for (let i = 0; i < hist.length; i++) {
      if (i % 2 === 0) html += '<div class="row"><span class="num">' + (i / 2 + 1) + '.</span>';
      html += '<span class="mv' + (i === hist.length - 1 ? ' last-san' : '') + '">' + hist[i] + '</span>';
      if (i % 2 === 1) html += '</div>';
    }
    if (hist.length % 2 === 1) html += '</div>';
    not.innerHTML = html;
    not.scrollTop = not.scrollHeight;
  }

  function renderControls(st) {
    const isPlayer = me.seat === 'w' || me.seat === 'b';
    const drawBtn = $('btn-draw');
    drawBtn.disabled = !isPlayer || st.over || st.drawOffer === me.seat;
    drawBtn.textContent = st.drawOffer === me.seat ? '求和（等待回复）' : '求和';

    $('btn-resign').disabled = !isPlayer || st.over || (st.vsAI && me.seat === 'b');

    $('wait-draw').classList.toggle('hidden', !(isPlayer && st.drawOffer === me.seat));

    const overBox = $('over-box');
    $('draw-modal').classList.toggle(
      'hidden',
      !(isPlayer && !st.over && st.drawOffer && st.drawOffer !== me.seat)
    );
    if (st.over) {
      $('over-text').textContent = resultText(st, isPlayer);
      $('btn-rematch').style.display = isPlayer ? '' : 'none';
      const hasPgn = !!st.pgn;
      $('btn-copy-pgn').style.display = hasPgn ? '' : 'none';
      $('btn-download-pgn').style.display = hasPgn ? '' : 'none';
      overBox.classList.remove('hidden');
    } else {
      overBox.classList.add('hidden');
    }
  }

  // ---------- 走子交互 ----------
  Board.build();
  Board.onClick((sq) => {
    try {
      if (replayMode || !state || !mirror || state.over || !me.seat || me.seat === 'spectator') return;
      if (state.vsAI && me.seat === 'b') return;
      if (me.seat !== state.turn) {
        toast('还没轮到你走棋');
        return;
      }
      const opp = me.seat === 'w' ? 'b' : 'w';
      if (!state.players[opp].online) {
        toast('对方已断线，正在等待重连');
        return;
      }
      if (Board.selected === sq) {
        Board.clearSelection();
        return;
      }
      if (Board.selected && Board.targets.has(sq)) {
        attemptMove(Board.selected, sq);
        return;
      }
      // 本地引擎即时计算走法提示，零网络往返
      let moves = [];
      try {
        moves = mirror.moves({ square: sq, verbose: true });
      } catch (e) {
        moves = [];
      }
      if (!moves.length) {
        Board.clearSelection();
        return;
      }
      setTargets(sq, moves);
      console.log('[chess] 选中', sq, '→', moves.map((m) => m.to).join(','));
    } catch (e) {
      console.error('[chess] 点击处理异常:', e);
      toast('操作异常，请刷新重试');
    }
  });

  function setTargets(square, moves) {
    const map = new Map();
    for (const m of moves) {
      const flags = m.flags || '';
      map.set(m.to, {
        capture: !!m.captured || flags.includes('e'),
        promotion: !!m.promotion || flags.includes('p'),
        flags,
      });
    }
    Board.setState({ selected: square, targets: map });
  }

  function attemptMove(from, to) {
    const t = Board.targets.get(to);
    if (t && t.promotion) {
      pendingPromo = { from, to };
      showPromotion();
      return;
    }
    sendMove(from, to, null);
  }

  function sendMove(from, to, promotion) {
    const goodFen = prevFen;
    const goodLastMove = state.lastMove;
    let mv;
    try {
      mv = mirror.move({ from, to, promotion });
    } catch (e) {
      console.error('[chess] 本地落子异常:', e);
      toast('非法走法');
      return;
    }
    const localFen = mirror.fen();
    if (!Board.applyLocalMove(from, to, mv.flags, promotion)) {
      // 本地棋盘不同步：放弃乐观走子，请求权威状态
      console.error('[chess] 本地棋盘不同步: 缺少棋子', from);
      try {
        mirror.undo();
      } catch (e) { /* ignore */ }
      socket.emit('resync');
      toast('棋盘同步异常，已重新同步');
      return;
    }
    console.log('[chess] 走子', from + to, mv.san, '→ 已本地落子');
    state.fen = localFen;
    state.turn = mirror.turn();
    state.inCheck = mirror.isCheck();
    state.lastMove = { from, to, san: mv.san, flags: mv.flags };
    state.history = (state.history || []).concat(mv.san);
    prevFen = localFen;
    pendingLocal = { from, to, promotion, prevFen: goodFen };
    Board.clearSelection();
    safeRender(() => renderClock(state), 'clock');
    safeRender(() => renderStatus(state, false), 'status');
    safeRender(() => renderHistory(state), 'history');
    safeRender(() => renderControls(state), 'controls');
    socket.emit('move', { from, to, promotion }, (res) => {
      pendingLocal = null;
      if (res && !res.ok) {
        // 服务端校验失败：回滚本地镜像与棋盘，并请求权威状态兜底
        console.log('[chess] 服务端拒绝走子:', res.error);
        try {
          mirror.undo();
        } catch (e) { /* ignore */ }
        state.fen = goodFen;
        state.turn = mirror.turn();
        state.inCheck = mirror.isCheck();
        state.lastMove = goodLastMove;
        state.history = (state.history || []).slice(0, -1);
        prevFen = goodFen;
        Board.renderFen(goodFen, state.turn, goodLastMove, state.inCheck && !state.over);
        safeRender(() => renderClock(state), 'clock');
        safeRender(() => renderStatus(state, false), 'status');
        safeRender(() => renderHistory(state), 'history');
        socket.emit('resync');
        toast(res.error || '非法走法');
      }
    });
  }

  function showPromotion() {
    const color = state.turn;
    const glyphs = {
      w: { q: '♕', r: '♖', b: '♗', n: '♘' },
      b: { q: '♛', r: '♜', b: '♝', n: '♞' },
    };
    const box = $('promo-choices');
    box.innerHTML = '';
    for (const p of ['q', 'r', 'b', 'n']) {
      const btn = document.createElement('button');
      btn.className = 'btn';
      btn.textContent = glyphs[color][p];
      btn.addEventListener('click', () => {
        $('promo-overlay').classList.add('hidden');
        const { from, to } = pendingPromo;
        pendingPromo = null;
        sendMove(from, to, p);
      });
      box.appendChild(btn);
    }
    $('promo-overlay').classList.remove('hidden');
  }

  // ---------- PGN 回放 ----------
  const REPLAY_DELAY = 1200;

  function stopPlay() {
    if (!replay) return;
    if (replay.timer) {
      clearInterval(replay.timer);
      replay.timer = null;
    }
    replay.playing = false;
    $('rp-play').textContent = '▶';
  }

  function enterReplay(res) {
    replayMode = true;
    me.inRoom = false;
    me.seat = null;
    me.roomId = null;
    state = null;
    prevFen = null;
    mirror = null;
    pendingLocal = null;
    clearSession();
    replay = { moves: res.moves, fens: res.fens, headers: res.headers, step: 0, playing: false, timer: null };
    $('overlay').classList.add('hidden');
    $('game').classList.remove('hidden');
    $('game').classList.add('replay-mode');
    $('room-bar').classList.add('hidden');
    $('replay-bar').classList.remove('hidden');
    $('replay-title').textContent = (res.headers.White || '白方') + ' vs ' + (res.headers.Black || '黑方');
    $('btn-exit-replay').classList.remove('hidden');
    $('replay-controls').classList.remove('hidden');
    $('notation-title').textContent = '记谱（点击可跳转）';
    $('pname-w').textContent = res.headers.White || '白方';
    $('pname-b').textContent = res.headers.Black || '黑方';
    $('clock-w').textContent = '--:--';
    $('clock-b').textContent = '--:--';
    $('bar-white').classList.remove('active');
    $('bar-black').classList.remove('active');
    $('status').className = 'status';
    orientationBase = 'w';
    viewFlipped = false;
    applyOrientation();
    updateFlipBtn();
    $('btn-leave').classList.add('hidden');
    renderReplay();
  }

  function exitReplay() {
    stopPlay();
    replayMode = false;
    replay = null;
    me.inRoom = false;
    me.seat = null;
    me.roomId = null;
    clearSession();
    $('game').classList.remove('replay-mode');
    $('game').classList.add('hidden');
    $('replay-bar').classList.add('hidden');
    $('replay-controls').classList.add('hidden');
    $('btn-exit-replay').classList.add('hidden');
    $('btn-flip').classList.add('hidden');
    $('room-bar').classList.remove('hidden');
    $('notation-title').textContent = '记谱';
    $('overlay').classList.remove('hidden');
  }

  function renderReplay() {
    const mvs = replay.moves;
    const n = mvs.length;
    const step = replay.step;
    $('rp-step').textContent = step + ' / ' + n;
    const fen = replay.fens[step];
    const lastMove = step > 0 ? { from: mvs[step - 1].from, to: mvs[step - 1].to } : null;
    Board.renderFen(fen, fen.split(' ')[1], lastMove, step > 0 && mvs[step - 1].check);
    $('rp-first').disabled = step === 0;
    $('rp-prev').disabled = step === 0;
    const atEnd = step >= n;
    $('rp-next').disabled = atEnd;
    $('rp-last').disabled = atEnd;
    $('rp-play').disabled = atEnd;
    const st = $('status');
    st.className = 'status';
    st.textContent = step === 0 ? '回放：初始局面' : atEnd ? '回放：对局结束' : '回放中 · 第 ' + step + ' / ' + n + ' 步';
    renderReplayNotation();
  }

  function renderReplayNotation() {
    const not = $('notation');
    const mvs = replay.moves;
    if (!mvs.length) {
      not.innerHTML = '<div style="color:#7e8896">—</div>';
      return;
    }
    let html = '';
    for (let i = 0; i < mvs.length; i++) {
      if (i % 2 === 0) html += '<div class="row"><span class="num">' + (i / 2 + 1) + '.</span>';
      html += '<span class="mv replay-mv' + (i === replay.step - 1 ? ' current' : '') + '" data-i="' + i + '">' + mvs[i].san + '</span>';
      if (i % 2 === 1) html += '</div>';
    }
    if (mvs.length % 2 === 1) html += '</div>';
    not.innerHTML = html;
    not.scrollTop = not.scrollHeight;
    not.querySelectorAll('.replay-mv').forEach((el) => {
      el.addEventListener('click', () => {
        stopPlay();
        replay.step = +el.dataset.i + 1;
        renderReplay();
      });
    });
  }

  function replayNext() {
    if (replay.step < replay.moves.length) {
      replay.step++;
      renderReplay();
    }
  }

  // ---------- 按钮 ----------
  $('btn-leave').addEventListener('click', () => {
    if (window.confirm('确定退出当前房间吗？')) {
      socket.emit('leaveRoom');
      leaveToLobby();
    }
  });

  $('btn-flip').addEventListener('click', () => {
    viewFlipped = !viewFlipped;
    applyOrientation();
  });

  $('btn-exit-replay').addEventListener('click', exitReplay);

  $('rp-first').addEventListener('click', () => {
    stopPlay();
    replay.step = 0;
    renderReplay();
  });
  $('rp-prev').addEventListener('click', () => {
    stopPlay();
    if (replay.step > 0) {
      replay.step--;
      renderReplay();
    }
  });
  $('rp-next').addEventListener('click', () => {
    stopPlay();
    replayNext();
  });
  $('rp-last').addEventListener('click', () => {
    stopPlay();
    replay.step = replay.moves.length;
    renderReplay();
  });
  $('rp-play').addEventListener('click', () => {
    if (replay.playing) {
      stopPlay();
      return;
    }
    if (replay.step >= replay.moves.length) return;
    replay.playing = true;
    $('rp-play').textContent = '⏸';
    replay.timer = setInterval(() => {
      replayNext();
      if (replay.step >= replay.moves.length) stopPlay();
    }, REPLAY_DELAY);
  });

  $('btn-copy-pgn').addEventListener('click', async () => {
    if (!state || !state.pgn) return;
    try {
      await navigator.clipboard.writeText(state.pgn);
      toast('PGN 已复制到剪贴板');
    } catch (e) {
      toast('复制失败，请手动复制');
    }
  });

  $('btn-download-pgn').addEventListener('click', () => {
    if (!state || !state.pgn) return;
    const blob = new Blob([state.pgn], { type: 'application/x-chess-pgn' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'chess-' + (me.roomId || 'game') + '.pgn';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  });
  $('btn-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(me.roomId);
      toast('房间号已复制');
    } catch (e) {
      toast('复制失败，请手动复制');
    }
  });

  $('btn-resign').addEventListener('click', () => {
    if (window.confirm('确定认输吗？')) socket.emit('resign');
  });

  $('btn-draw').addEventListener('click', () => socket.emit('offerDraw'));
  $('btn-accept').addEventListener('click', () => socket.emit('respondDraw', true));
  $('btn-decline').addEventListener('click', () => socket.emit('respondDraw', false));
  $('btn-rematch').addEventListener('click', () => socket.emit('rematch'));

  // ---------- 入口表单 ----------
  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => {
      mode = t.dataset.mode;
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
      $('join-fields').classList.toggle('hidden', mode !== 'join');
      $('create-fields').classList.toggle('hidden', mode !== 'create');
      $('replay-fields').classList.toggle('hidden', mode !== 'replay');
      $('btn-submit').textContent = mode === 'create' ? '创建房间' : mode === 'join' ? '加入房间' : '开始回放';
      clearError();
    });
  });

  $('in-pgn-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $('in-pgn').value = String(reader.result || '');
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  $('entry-form').addEventListener('submit', (e) => {
    e.preventDefault();
    clearError();
    const name = $('in-name').value.trim();
    if (mode === 'replay') {
      const text = $('in-pgn').value.trim();
      if (!text) return showError('请粘贴 PGN 或选择文件');
      socket.emit('parsePgn', text, (res) => {
        if (!res || !res.ok) return showError((res && res.error) || 'PGN 解析失败');
        clearError();
        enterReplay(res);
      });
    } else if (mode === 'create') {
      socket.emit(
        'createRoom',
        {
          name,
          minutes: +$('in-minutes').value,
          increment: +$('in-increment').value,
          vsAI: $('in-ai').checked,
        },
        handleEntry
      );
    } else {
      const code = $('in-code').value.trim().toUpperCase();
      if (!code) return showError('请输入房间号');
      socket.emit('joinRoom', { roomId: code, name }, handleEntry);
    }
  });
})();