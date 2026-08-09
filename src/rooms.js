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
    if (timeout || secChanged) this.broadcastState();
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
    }, 500);
  }

  _afterMove() {
    this.drawOffer = null;
    if (!this.game.over && this.vsAI && this.game.turn === 'b') this.scheduleAiMove();
    this.broadcastState();
  }

  makeMove(socket, { from, to, promotion }) {
    const seat = this.seatOf(socket.id);
    if (!seat || (this.vsAI && seat === 'b')) return false;
    if (this.game.over || this.paused) return false;
    if (!this.seats.w.online || !this.seats.b.online) return false; // 等对手时禁止走子
    if (seat !== this.game.turn) return false;
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) return false;
    const res = this.game.move(from, to, promotion);
    if (!res.ok) return false;
    this._afterMove();
    return true;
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