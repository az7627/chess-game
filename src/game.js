const { Chess } = require('chess.js');

class Game {
  constructor({ minutes = 10, increment = 0 } = {}) {
    this.minutes = minutes;
    this.increment = increment;
    this.reset();
  }

  reset() {
    this.chess = new Chess();
    this.time = { w: this.minutes * 60 * 1000, b: this.minutes * 60 * 1000 };
    this.over = false;
    this.result = null; // 'w' | 'b' | 'draw'
    this.reason = null; // checkmate | resign | timeout | stalemate | threefold | fifty | insufficient | agreement
    this.lastMove = null;
  }

  get turn() {
    return this.chess.turn();
  }

  get history() {
    return this.chess.history();
  }

  get fen() {
    return this.chess.fen();
  }

  get inCheck() {
    return this.chess.isCheck();
  }

  legalMoves(square) {
    if (this.over || !/^[a-h][1-8]$/.test(square)) return [];
    return this.chess.moves({ square, verbose: true }).map((m) => ({
      from: m.from,
      to: m.to,
      san: m.san,
      flags: m.flags,
      captured: m.captured,
      promotion: m.promotion,
      piece: m.piece,
    }));
  }

  getPgn(whiteName, blackName) {
    if (!this.chess.history().length) return null;
    const c = this.chess;
    const d = new Date();
    const date = d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0');
    c.setHeader('White', whiteName);
    c.setHeader('Black', blackName);
    c.setHeader('Date', date);
    c.setHeader(
      'Result',
      this.over
        ? this.result === 'w' ? '1-0' : this.result === 'b' ? '0-1' : '1/2-1/2'
        : '*'
    );
    return c.pgn();
  }

  move(from, to, promotion) {
    if (this.over) return { ok: false, error: '棋局已结束' };
    const cleanPromotion = ['q', 'r', 'b', 'n'].includes(promotion) ? promotion : undefined;
    try {
      const mv = this.chess.move({ from, to, promotion: cleanPromotion });
      this.lastMove = { from: mv.from, to: mv.to, san: mv.san, flags: mv.flags, promotion: mv.promotion };
      this.time[mv.color] += this.increment * 1000;
      this._checkEnd();
      return { ok: true, move: mv };
    } catch (e) {
      return { ok: false, error: '非法走法' };
    }
  }

  resign(color) {
    if (this.over) return { ok: false, error: '棋局已结束' };
    this._setOver(color === 'w' ? 'b' : 'w', 'resign');
    return { ok: true };
  }

  drawByAgreement() {
    if (this.over) return { ok: false, error: '棋局已结束' };
    this._setOver('draw', 'agreement');
    return { ok: true };
  }

  // 扣除当前走子方的时间，返回 true 表示超时判负
  tick(dt) {
    if (this.over) return false;
    const turn = this.chess.turn();
    this.time[turn] -= dt;
    if (this.time[turn] <= 0) {
      this.time[turn] = 0;
      const winner = turn === 'w' ? 'b' : 'w';
      if (this.chess.isInsufficientMaterial()) {
        this._setOver('draw', 'timeout_insufficient');
      } else {
        this._setOver(winner, 'timeout');
      }
      return true;
    }
    return false;
  }

  _checkEnd() {
    const c = this.chess;
    if (c.isCheckmate()) return this._setOver(c.turn() === 'w' ? 'b' : 'w', 'checkmate');
    if (c.isStalemate()) return this._setOver('draw', 'stalemate');
    if (c.isThreefoldRepetition()) return this._setOver('draw', 'threefold');
    if (c.isInsufficientMaterial()) return this._setOver('draw', 'insufficient');
    if (c.isDraw()) return this._setOver('draw', 'fifty');
  }

  _setOver(result, reason) {
    this.over = true;
    this.result = result;
    this.reason = reason;
  }
}

module.exports = Game;
