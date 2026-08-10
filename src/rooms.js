const crypto = require('crypto');
const Game = require('./game');
const { chooseAiMove } = require('./ai');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉易混淆字符
const CODE_LENGTH = 5;
const REASON_TEXT = {
  checkmate: '将死',
  resign: '认输',
  timeout: '超时',
  timeout_insufficient: '超时（对方子力不足，判和）',
  stalemate: '逼和（困毙）',
  threefold: '三次重复局面',
  fifty: '50 回合规则',
  insufficient: '子力不足',
  agreement: '双方同意和棋',
};

function cleanName(name) {
  const s = String(name || '').trim().slice(0, 12);
  return s || '棋手';
}

class Room {
  constructor(io, id, { minutes, increment, vsAI }) {
    this.io = io;
    this.id = id;
    this.minutes = minutes;
    this.increment = increment;
    this.vsAI = vsAI;
    this.game = new Game({ minutes, increment });
    this.seats = {
      w: { name: '', token: null, socketId: null, online: false },
      b: { name: '', token: null, socketId: null, online: false },
    };
    this.spectators = new Map(); // socketId -> name
    this.drawOffer = null; // 'w' | 'b'
    this.rematch = { w: false, b: false };
    this.paused = false;
    this.aiTimer = null;
    this.lastActive = Date.now();

    if (vsAI) {
      this.seats.b.name = 'AI 对手';
      this.seats.b.online = true;
    }
  }

  getState() {
    const g = this.game;
    return {
      roomId: this.id,
      fen: g.fen,
      turn: g.turn,
      inCheck: g.inCheck,
      over: g.over,
      result: g.result,
      reason: g.reason,
      reasonText: g.reason ? REASON_TEXT[g.reason] : null,
      history: g.history,
      lastMove: g.lastMove,
      pgn: g.over ? g.getPgn(this.seats.w.name || '棋手', this.seats.b.name || '棋手') : null,
      clocks: { w: g.time.w, b: g.time.b },
      minutes: this.minutes,
      increment: this.increment,
      vsAI: this.vsAI,
      players: {
        w: { name: this.seats.w.name, online: this.seats.w.online },
        b: { name: this.seats.b.name, online: this.seats.b.online },
      },
      drawOffer: this.drawOffer,
      rematch: { ...this.rematch },
      spectatorCount: this.spectators.size,
    };
  }

  broadcastState() {
    this.lastActive = Date.now();
    const state = this.getState();
    const emit = (socketId, seat) => {
      if (!socketId) return;
      const s = this.io.sockets.sockets.get(socketId);
      if (s) s.emit('state', { ...state, youAre: seat, yourToken: this.seats[seat]?.token });
    };
    emit(this.seats.w.socketId, 'w');
    emit(this.seats.b.socketId, 'b');
    for (const sid of this.spectators.keys()) {
      const s = this.io.sockets.sockets.get(sid);
      if (s) s.emit('state', { ...state, youAre: 'spectator', yourToken: null });
    }
  }

  broadcastEvent(event, payload) {
    const ids = [];
    if (this.seats.w.socketId) ids.push(this.seats.w.socketId);
    if (this.seats.b.socketId) ids.push(this.seats.b.socketId);
    for (const sid of this.spectators.keys()) ids.push(sid);
    for (const sid of ids) {
      const s = this.io.sockets.sockets.get(sid);
      if (s) s.emit(event, payload);
    }
  }

  // 每次走子只广播轻量事件（替代完整 state）
  broadcastClock() {
    this.lastActive = Date.now();
    this.broadcastEvent('clock', {
      clocks: { w: this.game.time.w, b: this.game.time.b },
      turn: this.game.turn,
    });
  }

  notice(socketId, text) {
    const s = this.io.sockets.sockets.get(socketId);
    if (s) s.emit('notice', text);
  }

  seatOf(socketId) {
    if (this.seats.w.socketId === socketId) return 'w';
    if (this.seats.b.socketId === socketId) return 'b';
    return null;
  }

  addPlayer(socket, color, name) {
    const seat = this.seats[color];
    seat.name = name;
    seat.token = crypto.randomBytes(8).toString('hex');
    seat.socketId = socket.id;
    seat.online = true;
    this.drawOffer = null;
    this.paused = false;
    socket.data = socket.data || {};
    socket.data.roomId = this.id;
  }

  addSpectator(socket, name) {
    this.spectators.set(socket.id, name);
    socket.data = socket.data || {};
    socket.data.roomId = this.id;
  }

  removeSocket(socketId) {
    const seat = this.seatOf(socketId);
    if (seat) {
      this.seats[seat].socketId = null;
      this.seats[seat].online = this.vsAI && seat === 'b';
      if (this.game.over) {
        // 对局结束离开，不暂停
      } else if (this.vsAI && seat === 'w') {
        this.paused = true;
      } else if (!this.vsAI) {
        this.paused = true;
      }
    } else {
      this.spectators.delete(socketId);
    }
    const s = this.io.sockets.sockets.get(socketId);
    if (s) s.data.roomId = undefined;
  }

  rejoin(socket, token) {
    for (const color of ['w', 'b']) {
      const seat = this.seats[color];
      if (seat.token && seat.token === token) {
        seat.socketId = socket.id;
        seat.online = true;
        this.paused = false;
        this.drawOffer = null; // 重连后旧的求和请求作废
        socket.data = socket.data || {};
        socket.data.roomId = this.id;
        if (this.vsAI && this.game.turn === 'b') this.scheduleAiMove();
        return color;
      }
    }
    return null;
  }

  tick(dt) {
    if (this.paused || this.game.over) return;
    if (!this.seats.w.online || !this.seats.b.online) return; // 等对手加入/断线时暂停计时
    const before = { w: this.game.time.w, b: this.game.time.b };
    const timeout = this.game.tick(dt);
    const secChanged =
      Math.floor(before.w / 1000) !== Math.floor(this.game.time.w / 1000) ||
      Math.floor(before.b / 1000) !== Math.floor(this.game.time.b / 1000);
    if (timeout) this.broadcastState();
    else if (secChanged) this.broadcastClock();
  }

  scheduleAiMove() {
    if (!this.vsAI || this.game.over || this.game.turn !== 'b' || this.aiTimer) return;
    this.aiTimer = setTimeout(() => {
      this.aiTimer = null;
      if (!this.vsAI || this.game.over || this.paused || this.game.turn !== 'b') return;
      const move = chooseAiMove(this.game.chess);
      if (!move) return;
      this.game.move(move.from, move.to, move.promotion);
      this._afterMove();
      this.broadcastAfterMove(null);
    }, 500);
  }

  _afterMove() {
    this.drawOffer = null;
    if (!this.game.over && this.vsAI && this.game.turn === 'b') this.scheduleAiMove();
  }

  // 校验+落子（防作弊：chess.js 权威校验），不广播；由 server 先 ACK 再调用 broadcastAfterMove
  makeMove(socket, { from, to, promotion }) {
    const seat = this.seatOf(socket.id);
    if (!seat || (this.vsAI && seat === 'b')) return { ok: false, error: '无权走子' };
    if (this.game.over || this.paused) return { ok: false, error: '棋局已结束' };
    if (!this.seats.w.online || !this.seats.b.online) return { ok: false, error: '对手未就绪' };
    if (seat !== this.game.turn) return { ok: false, error: '未轮到你走棋' };
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) return { ok: false, error: '非法走法' };
    const res = this.game.move(from, to, promotion);
    if (!res.ok) return { ok: false, error: '非法走法' };
    this._afterMove();
    return { ok: true };
  }

  // 走子后的广播：终局 → 完整 state（含 PGN/结果）；普通走子 → 轻量 move 事件（跳过走子方本人）
  broadcastAfterMove(moverSocket) {
    const g = this.game;
    if (g.over) {
      this.broadcastState();
      return;
    }
    const lm = g.lastMove;
    const payload = {
      from: lm.from,
      to: lm.to,
      promotion: lm.promotion || undefined,
      flags: lm.flags,
      turn: g.turn,
      inCheck: g.inCheck,
      clocks: { w: g.time.w, b: g.time.b },
      drawOffer: this.drawOffer,
    };
    const ids = [];
    if (this.seats.w.socketId) ids.push(this.seats.w.socketId);
    if (this.seats.b.socketId) ids.push(this.seats.b.socketId);
    for (const sid of this.spectators.keys()) ids.push(sid);
    for (const sid of ids) {
      if (moverSocket && sid === moverSocket.id) continue;
      const s = this.io.sockets.sockets.get(sid);
      if (s) s.emit('move', payload);
    }
  }

  // 客户端镜像失步时单独补发权威状态
  sendStateTo(socket) {
    const seat = this.seatOf(socket.id);
    const youAre = seat || (this.spectators.has(socket.id) ? 'spectator' : null);
    socket.emit('state', {
      ...this.getState(),
      youAre,
      yourToken: seat ? this.seats[seat]?.token : null,
    });
  }

  resign(socket) {
    const seat = this.seatOf(socket.id);
    if (!seat || this.game.over) return;
    this.game.resign(seat);
    this.drawOffer = null;
    this.broadcastState();
  }

  offerDraw(socket) {
    const seat = this.seatOf(socket.id);
    if (!seat || this.game.over || this.drawOffer) return;
    this.drawOffer = seat;
    this.notice(this.seats[seat === 'w' ? 'b' : 'w'].socketId, '对方提出了求和');
    this.broadcastState();
  }

  respondDraw(socket, accept) {
    const seat = this.seatOf(socket.id);
    if (!seat || this.game.over || !this.drawOffer || this.drawOffer === seat) return;
    const offerer = this.drawOffer;
    this.drawOffer = null;
    if (accept) {
      this.game.drawByAgreement();
      this.notice(this.seats[offerer].socketId, '对方同意了求和');
    } else {
      this.notice(this.seats[offerer].socketId, '对方拒绝了求和');
    }
    this.broadcastState();
  }

  rematchRequest(socket) {
    const seat = this.seatOf(socket.id);
    if (!seat || !this.game.over) return;
    this.rematch[seat] = true;
    const ready = this.vsAI ? this.rematch.w : this.rematch.w && this.rematch.b;
    if (ready) this.startRematch();
    this.broadcastState();
  }

  startRematch() {
    if (this.vsAI) {
      this.game.reset();
    } else {
      const tmp = this.seats.w;
      this.seats.w = this.seats.b;
      this.seats.b = tmp;
      this.game.reset();
    }
    this.drawOffer = null;
    this.rematch = { w: false, b: false };
    this.paused = false;
    this._afterMove();
    this.broadcastState();
  }

  // 主动退出房间：释放座位（新玩家可补位），返回 true 表示房间已无人可删
  leaveRoom(socket) {
    const seat = this.seatOf(socket.id);
    if (seat) {
      const s = this.seats[seat];
      s.socketId = null;
      s.online = false;
      s.name = '';
      s.token = null;
      if (!this.game.over) {
        if (this.vsAI) {
          this.paused = seat === 'w';
          if (this.aiTimer) {
            clearTimeout(this.aiTimer);
            this.aiTimer = null;
          }
        } else {
          this.paused = true;
        }
      }
    } else {
      this.spectators.delete(socket.id);
    }
    socket.data = socket.data || {};
    socket.data.roomId = undefined;
    this.drawOffer = null;
    this.rematch = { w: false, b: false };
    this.broadcastState();
    const hasHuman = this.vsAI ? this.seats.w.online : this.seats.w.online || this.seats.b.online;
    return !hasHuman && this.spectators.size === 0;
  }
}

class Rooms {
  constructor(io) {
    this.io = io;
    this.rooms = new Map();
  }

  newRoomCode() {
    let code = '';
    do {
      code = '';
      for (let i = 0; i < CODE_LENGTH; i++) {
        code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      }
    } while (this.rooms.has(code));
    return code;
  }

  create(socket, { name, minutes, increment, vsAI }) {
    const room = new Room(this.io, this.newRoomCode(), {
      minutes: Math.min(60, Math.max(1, Math.round(Number(minutes) || 10))),
      increment: Math.min(60, Math.max(0, Math.round(Number(increment) || 0))),
      vsAI: Boolean(vsAI),
    });
    room.addPlayer(socket, 'w', cleanName(name));
    this.rooms.set(room.id, room);
    return { ok: true, roomId: room.id, seat: 'w' };
  }

  join(socket, { roomId, name }) {
    const room = this.rooms.get(String(roomId || '').trim().toUpperCase());
    if (!room) return { ok: false, error: '房间不存在，请检查房间号' };
    if (room.vsAI) return { ok: false, error: '该房间是人机房间，无法加入' };
    const whiteOnline = !!room.seats.w.socketId;
    const blackOnline = !!room.seats.b.socketId;
    if (whiteOnline && blackOnline) {
      room.addSpectator(socket, cleanName(name));
      return { ok: true, roomId: room.id, seat: 'spectator' };
    }
    const color = whiteOnline ? 'b' : 'w';
    room.addPlayer(socket, color, cleanName(name));
    return { ok: true, roomId: room.id, seat: color };
  }

  rejoin(socket, { roomId, token }) {
    const room = this.rooms.get(String(roomId || '').trim().toUpperCase());
    if (!room) return { ok: false, error: '房间不存在' };
    const color = room.rejoin(socket, token);
    if (!color) return { ok: false, error: '身份校验失败' };
    return { ok: true, roomId: room.id, seat: color };
  }

  getRoom(roomId) {
    return this.rooms.get(String(roomId || '').trim().toUpperCase());
  }

  tickAll(dt) {
    for (const room of this.rooms.values()) room.tick(dt);
  }

  prune() {
    const now = Date.now();
    for (const [id, room] of this.rooms) {
      const playersOnline = room.seats.w.online || room.seats.b.online;
      const hasSpectators = room.spectators.size > 0;
      if (!playersOnline && !hasSpectators && (room.game.over || now - room.lastActive > 10 * 60 * 1000)) {
        if (room.aiTimer) clearTimeout(room.aiTimer);
        this.rooms.delete(id);
      }
    }
  }
}

module.exports = { Rooms, Room };