(function () {
  const FILES = 'abcdefgh';
  const GLYPHS = {
    w: { k: '\u2654', q: '\u2655', r: '\u2656', b: '\u2657', n: '\u2658', p: '\u2659' },
    b: { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' },
  };

  const boardEl = document.getElementById('board');
  const squares = {};
  let onClick = null;
  let isFlipped = false;
  let state = {
    fen: null,
    selected: null,
    targets: new Map(),
    lastMove: null,
    checkSquare: null,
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
    render();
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

  function render() {
    if (!state.fen) return;
    const pieces = fenToPieces(state.fen);
    for (const sq in squares) {
      const el = squares[sq];
      el.classList.remove('selected', 'last', 'legal', 'capture', 'check');
      el.innerHTML = '';
      const p = pieces[sq];
      if (state.lastMove && (sq === state.lastMove.from || sq === state.lastMove.to)) {
        el.classList.add('last');
      }
      if (state.selected === sq) el.classList.add('selected');
      if (state.checkSquare === sq) el.classList.add('check');
      if (state.targets.has(sq)) {
        el.classList.add(state.targets.get(sq).capture ? 'capture' : 'legal');
      }
      if (p) {
        const span = document.createElement('span');
        span.className = 'piece ' + p.color;
        span.textContent = GLYPHS[p.color][p.type];
        el.appendChild(span);
      }
    }
  }

  window.Board = {
    build,
    setOrientation,
    onClick(fn) { onClick = fn; },
    setState(patch) {
      Object.assign(state, patch);
      render();
    },
    clearSelection() {
      state.selected = null;
      state.targets = new Map();
      render();
    },
    get selected() { return state.selected; },
    get targets() { return state.targets; },
    renderFen(fen, turnColor, lastMove, inCheck) {
      state.fen = fen;
      state.lastMove = lastMove || null;
      state.checkSquare = inCheck ? findKing(fenToPieces(fen), turnColor) : null;
      render();
    },
  };
})();