const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const express = require('express');
const { Server } = require('socket.io');
const { Rooms } = require('./src/rooms');
const { parsePgn } = require('./src/pgn');

const PORT = process.env.PORT || 443;
const KEY_PATH = process.env.KEY_PATH || path.join('C:', 'Users', 'a233d', 'Documents', 'cert', 'az7627.top.key');
const PEM_PATH = process.env.PEM_PATH || path.join('C:', 'Users', 'a233d', 'Documents', 'cert', 'az7627.top.pem');

const app = express();
let server;
if (process.env.HTTP === '1') {
  // 内部 HTTP 模式（如路由器 nginx 反向代理时）
  server = http.createServer(app);
} else {
  try {
    server = https.createServer(
      { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(PEM_PATH) },
      app
    );
  } catch (e) {
    console.error('证书加载失败，请检查证书路径:', e.message);
    process.exit(1);
  }
}
const io = new Server(server);
const rooms = new Rooms(io);

app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  res.setHeader('Clear-Site-Data', '"cache"');
  next();
});

io.on('connection', (socket) => {
  socket.on('createRoom', (payload, ack) => {
    const res = rooms.create(socket, payload || {});
    const room = rooms.getRoom(res.roomId);
    if (ack) ack(res);
    room.broadcastState();
    if (room.vsAI) room.scheduleAiMove();
  });

  socket.on('joinRoom', (payload, ack) => {
    const res = rooms.join(socket, payload || {});
    if (ack) ack(res);
    if (res.ok) rooms.getRoom(res.roomId).broadcastState();
  });

  socket.on('rejoin', (payload, ack) => {
    const res = rooms.rejoin(socket, payload || {});
    if (ack) ack(res);
    if (res.ok) rooms.getRoom(res.roomId).broadcastState();
  });

  socket.on('getMoves', (square) => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (!room) return;
    const seat = room.seatOf(socket.id);
    if (!seat || room.game.over || seat !== room.game.turn) {
      socket.emit('moves', { square, moves: [] });
      return;
    }
    socket.emit('moves', { square, moves: room.game.legalMoves(String(square)) });
  });

  socket.on('getAllMoves', (ack) => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (!room) {
      if (ack) ack({});
      return;
    }
    if (ack) ack(room.getAllMoves(socket));
  });

  socket.on('leaveRoom', () => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (!room) return;
    if (room.leaveRoom(socket)) rooms.rooms.delete(room.id);
  });

  socket.on('move', (payload, ack) => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (!room) {
      if (ack) ack({ ok: false, error: '房间不存在' });
      return;
    }
    const ok = room.makeMove(socket, payload || {});
    if (ack) ack(ok ? { ok: true } : { ok: false, error: '非法走法' });
  });

  socket.on('resign', () => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (room) room.resign(socket);
  });

  socket.on('offerDraw', () => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (room) room.offerDraw(socket);
  });

  socket.on('respondDraw', (accept) => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (room) room.respondDraw(socket, Boolean(accept));
  });

  socket.on('rematch', () => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (room) room.rematchRequest(socket);
  });

  socket.on('parsePgn', (payload, ack) => {
    if (ack) ack(parsePgn(payload));
  });

  socket.on('disconnect', () => {
    const room = rooms.getRoom(socket.data?.roomId);
    if (room) {
      room.removeSocket(socket.id);
      room.broadcastState();
    }
  });
});

// 统一计时钟
setInterval(() => rooms.tickAll(250), 250);

// 定期清理空房间
setInterval(() => rooms.prune(), 60 * 1000);

const HOST = process.env.HOST || undefined; // 默认监听所有网卡

server.listen(PORT, HOST, () => {
  const lanAddress = Object.values(require('os').networkInterfaces())
    .flat()
    .find((i) => i.family === 'IPv4' && !i.internal)?.address;
  console.log(`国际象棋已启动 (${process.env.HTTP === '1' ? 'HTTP' : 'HTTPS'}): ${HOST ? 'http://' + HOST : 'https://localhost'}:${PORT}`);
  if (lanAddress && !HOST) console.log(`局域网地址: https://${lanAddress}:${PORT}`);
});