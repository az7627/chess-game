(function () {
  const FILES = 'abcdefgh';
  const GLYPHS = {
    w: { k: '\u2654', q: '\u2655', r: '\u2656', b: '\u2657', n: '\u2658', p: '\u2659' },
    b: { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' },
  };
  const SLIDE_MS = 150;

  const boardEl = document.getElementById('board');
  const squares = {};
  let onClick = null;
  let isFlipped = false;
  const state = {
    fen: null,
    pieces: {},
    selected: null,
    targets: new Map(),
    lastMove: null,
    checkSquare: null,
    justLocal: null, // 本地乐观走子 { from, to }，等待服务端确认
  };

  function build(flipped) {
    boardEl.innerHTML = '';
    const fileOrder = flipped ? 'hgfedcba' : 'abcdefgh';
    for (let i = 0; i < 8; i++) {
      const rank = flipped ? i + 1 : 8 - i;
      for (let f = 0; f < 8; f++) {
        const file = fileOrder[f];
        const sq = file + rank;
        const div = document.createElement('div');
        div.className = 'square ' + ((FILES.indexOf(file) + rank) % 2 ? 'dark' : 'light');
        div.dataset.square = sq;
        div.addEventListener('click', () => onClick && onClick(sq));
        if (rank === (flipped ? 8 : 1)) {
          const coord = document.createElement('span');
          coord.className = 'coord file';
          coord.textContent = file;
          div.appendChild(coord);
        }
        if (f === 0) {
          const coord = document.createElement('span');
          coord.className = 'coord rank';
          coord.textContent = rank;
          div.appendChild(coord);
        }
        boardEl.appendChild(div);
        squares[sq] = div;
      }
    }
  }

  function setOrientation(flipped) {
    flipped = !!flipped;
    if (flipped === isFlipped) return;
    isFlipped = flipped;
    build(isFlipped);
    if (state.fen) {
      for (const sq in squares) {
        const el = squares[sq];
        el.innerHTML = '';
        const p = state.pieces[sq];
        if (p) el.appendChild(makePiece(p));
      }
      highlightLastCheck();
      renderOverlays();
    }
  }

  function fenToPieces(fen) {
    const placement = fen.split(' ')[0];
    const pieces = {};
    let f = 0;
    let rank = 8;
    for (const ch of placement) {
      if (ch === '/') {
        rank--;
        f = 0;
      } else if (ch >= '0' && ch <= '9') {
        f += parseInt(ch, 10);
      } else {
        const color = ch === ch.toUpperCase() ? 'w' : 'b';
        pieces[FILES[f] + rank] = { type: ch.toLowerCase(), color };
        f++;
      }
    }
    return pieces;
  }

  function findKing(pieces, color) {
    for (const sq in pieces) {
      if (pieces[sq].type === 'k' && pieces[sq].color === color) return sq;
    }
    return null;
  }

  function makePiece(p) {
    const span = document.createElement('span');
    span.className = 'piece ' + p.color;
    span.dataset.type = p.type;
    span.dataset.color = p.color;
    span.textContent = GLYPHS[p.color][p.type];
    return span;
  }

  function getPieceEl(sq) {
    const el = squares[sq];
    return el ? el.querySelector('.piece') : null;
  }

  function colOf(sq) {
    const c = FILES.indexOf(sq[0]);
    return isFlipped ? 7 - c : c;
  }

  function rowOf(sq) {
    const r = parseInt(sq[1], 10);
    return isFlipped ? r - 1 : 8 - r;
  }

  // ---------- 全量渲染（进入/重连/翻转/回放跳步/回滚） ----------
  function fullRender(fen, turnColor, lastMove, inCheck) {
    state.fen = fen;
    state.pieces = fenToPieces(fen);
    state.lastMove = lastMove || null;
    state.checkSquare = inCheck ? findKing(state.pieces, turnColor) : null;
    state.justLocal = null;
    for (const sq in squares) {
      const el = squares[sq];
      el.classList.remove('selected', 'legal', 'capture', 'last', 'check');
      const old = el.querySelector('.piece');
      if (old) old.remove();
      const p = state.pieces[sq];
      if (p) el.appendChild(makePiece(p));
    }
    highlightLastCheck();
  }

  function highlightLastCheck() {
    for (const sq in squares) squares[sq].classList.remove('last', 'check');
    if (state.lastMove) {
      if (squares[state.lastMove.from]) squares[state.lastMove.from].classList.add('last');
      if (squares[state.lastMove.to]) squares[state.lastMove.to].classList.add('last');
    }
    if (state.checkSquare && squares[state.checkSquare]) {
      squares[state.checkSquare].classList.add('check');
    }
  }

  function renderOverlays() {
    for (const sq in squares) {
      const el = squares[sq];
      el.classList.remove('selected', 'legal', 'capture');
      if (state.selected === sq) el.classList.add('selected');
      if (state.targets.has(sq)) {
        el.classList.add(state.targets.get(sq).capture ? 'capture' : 'legal');
      }
    }
  }

  // ---------- 动画 ----------
  function slide(el, from, to) {
    const size = squares[from].offsetWidth || 0;
    const tx = (colOf(to) - colOf(from)) * size;
    const ty = (rowOf(to) - rowOf(from)) * size;
    el.style.zIndex = '10';
    el.style.transition = 'transform ' + SLIDE_MS + 'ms ease';
    el.style.transform = 'translate(' + tx + 'px,' + ty + 'px)';
    setTimeout(() => {
      el.style.transition = 'none';
      if (squares[to]) squares[to].appendChild(el);
      el.style.transform = '';
      el.style.zIndex = '';
      requestAnimationFrame(() => {
        el.style.transition = '';
      });
    }, SLIDE_MS + 15);
  }

  function fadeOut(el, cb) {
    if (!el) {
      cb && cb();
      return;
    }
    el.style.transition = 'opacity 170ms ease';
    el.style.opacity = '0';
    setTimeout(() => {
      el.remove();
      cb && cb();
    }, 180);
  }

  // 按目标局面同步 DOM 棋子（无动画，仅修正差异）
  function syncPieces(newPieces) {
    for (const sq in squares) {
      const expected = newPieces[sq];
      const el = getPieceEl(sq);
      if (expected && el) {
        if (el.dataset.type !== expected.type || el.dataset.color !== expected.color) {
          el.dataset.type = expected.type;
          el.dataset.color = expected.color;
          el.textContent = GLYPHS[expected.color][expected.type];
          el.classList.remove('pop');
          void el.offsetWidth;
          el.classList.add('pop');
        }
      } else if (expected && !el) {
        squares[sq].appendChild(makePiece(expected));
      } else if (!expected && el) {
        el.remove();
      }
    }
  }

  // 服务端走子动画（含吃子/易位/升变/将军高亮）
  function animateMove(newPieces, lastMove, turnColor, inCheck) {
    const from = lastMove.from;
    const to = lastMove.to;
    const fl = lastMove.flags || '';
    const mover = state.pieces[from];
    const color = mover ? mover.color : (newPieces[to] || {}).color;
    const castleMoves = [];
    if (fl.includes('k')) castleMoves.push({ from: 'h' + from[1], to: 'f' + from[1] });
    if (fl.includes('q')) castleMoves.push({ from: 'a' + from[1], to: 'd' + from[1] });

    if (mover) {
      const el = getPieceEl(from);
      if (el) slide(el, from, to);
      delete state.pieces[from];
      state.pieces[to] = mover;
    }

    for (const sq in state.pieces) {
      if (
        !newPieces[sq] &&
        sq !== from &&
        sq !== to &&
        !castleMoves.some((c) => c.from === sq)
      ) {
        const el = getPieceEl(sq);
        delete state.pieces[sq];
        fadeOut(el);
      }
    }

    for (const c of castleMoves) {
      const el = getPieceEl(c.from);
      if (el) {
        slide(el, c.from, c.to);
        delete state.pieces[c.from];
        state.pieces[c.to] = { type: 'r', color };
      }
    }

    setTimeout(() => {
      state.pieces = newPieces;
      syncPieces(newPieces);
      state.lastMove = lastMove;
      state.checkSquare = inCheck ? findKing(newPieces, turnColor) : null;
      highlightLastCheck();
    }, SLIDE_MS + 30);
  }

  // 本地乐观走子：立即动画，等服务端确认后再校正
  function applyLocalMove(from, to, flags, promotion) {
    if (!state.fen || !state.pieces[from]) return false;
    const mover = state.pieces[from];
    const fl = flags || '';
    const color = mover.color;
    const castleMoves = [];
    if (fl.includes('k')) castleMoves.push({ from: 'h' + from[1], to: 'f' + from[1] });
    if (fl.includes('q')) castleMoves.push({ from: 'a' + from[1], to: 'd' + from[1] });

    const epSq = fl.includes('e') ? to[0] + from[1] : null;
    const capturedSq = state.pieces[to] ? to : epSq && state.pieces[epSq] ? epSq : null;
    if (capturedSq) {
      const el = getPieceEl(capturedSq);
      delete state.pieces[capturedSq];
      fadeOut(el);
    }

    const moverEl = getPieceEl(from);
    if (moverEl) slide(moverEl, from, to);
    delete state.pieces[from];
    state.pieces[to] = mover;
    if (promotion) mover.type = promotion;

    for (const c of castleMoves) {
      const el = getPieceEl(c.from);
      if (el) {
        slide(el, c.from, c.to);
        delete state.pieces[c.from];
        state.pieces[c.to] = { type: 'r', color };
      }
    }

    state.lastMove = { from, to };
    state.checkSquare = null;
    highlightLastCheck();
    state.justLocal = { from, to };
    setTimeout(() => syncPieces(state.pieces), SLIDE_MS + 30);
    return true;
  }

  // 权威局面接入：isLocal 为本地已乐观走出的走子（只校正不重播动画）
  function applyFen(fen, turnColor, lastMove, inCheck, animate) {
    if (state.fen === fen) return;
    state.fen = fen;
    const newPieces = fenToPieces(fen);
    const isLocal = !!(
      lastMove &&
      state.justLocal &&
      state.justLocal.from === lastMove.from &&
      state.justLocal.to === lastMove.to
    );
    state.justLocal = null;
    if (isLocal) {
      state.pieces = newPieces;
      state.lastMove = lastMove;
      state.checkSquare = inCheck ? findKing(newPieces, turnColor) : null;
      syncPieces(newPieces);
      highlightLastCheck();
      return;
    }
    if (animate && lastMove && state.pieces[lastMove.from]) {
      animateMove(newPieces, lastMove, turnColor, inCheck);
    } else {
      fullRender(fen, turnColor, lastMove, inCheck);
    }
  }

  window.Board = {
    build,
    setOrientation,
    onClick(fn) { onClick = fn; },
    setState(patch) {
      if ('selected' in patch) state.selected = patch.selected;
      if ('targets' in patch) state.targets = patch.targets;
      renderOverlays();
    },
    clearSelection() {
      state.selected = null;
      state.targets = new Map();
      renderOverlays();
    },
    applyFen,
    applyLocalMove,
    renderFen(fen, turnColor, lastMove, inCheck) {
      fullRender(fen, turnColor, lastMove, inCheck);
    },
    get selected() { return state.selected; },
    get targets() { return state.targets; },
  };
})();
