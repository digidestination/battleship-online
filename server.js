const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

const BASE_PATH = process.env.BASE_PATH || '';
const SOCKET_PATH = `${BASE_PATH}/socket.io`;

// Serve static + index
app.use(BASE_PATH, express.static(path.join(__dirname, 'public')));
if (BASE_PATH) {
  app.get(BASE_PATH, (req, res) => {
    const qIndex = req.originalUrl.indexOf('?');
    const q = qIndex !== -1 ? req.originalUrl.slice(qIndex) : '';
    res.redirect(BASE_PATH + '/' + q); // preserve query (?room=####)
  });
  app.get(BASE_PATH + '/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
} else {
  app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
}

// Health
app.get('/health', (_req, res) => res.json({ ok: true }));
if (BASE_PATH) app.get(BASE_PATH + '/health', (_req, res) => res.json({ ok: true }));

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET','POST'] },
  path: SOCKET_PATH
});

io.engine.on('connection_error', (err) => {
  console.log('ENGINE connection_error:', { code: err.code, message: err.message, req: { url: err.req?.url, headers: err.req?.headers } });
});

// In-memory room state
const rooms = new Map();
function getOpponent(room, socketId) { return room.order.find(id => id !== socketId); }
function roomExists(code) { return rooms.has(code); }
function generateUniqueCode() {
  for (let i=0; i<10000; i++) {
    const code = String(Math.floor(1000 + Math.random()*9000));
    if (!roomExists(code)) return code;
  }
  return null;
}

io.on('connection', socket => {
  // Create a new, unused 4-digit room code
  socket.on('createRoom', (ack) => {
    const code = generateUniqueCode();
    if (!code) return ack && ack({ ok:false, error:'No codes available' });
    rooms.set(code, { players: {}, order: [], ready: new Set(), turn: 0, started: false });
    ack && ack({ ok:true, code });
  });

  socket.on('join', ({ roomCode, name }, ack) => {
    roomCode = String(roomCode || '').trim();
    if (!roomCode) return ack && ack({ ok: false, error: 'Room code required' });

    let room = rooms.get(roomCode);
    if (!room) {
      room = { players: {}, order: [], ready: new Set(), turn: 0, started: false };
      rooms.set(roomCode, room);
    }
    if (room.order.length >= 2) return ack && ack({ ok: false, error: 'Room is full' });

    room.players[socket.id] = { name: (name || 'Player').slice(0, 20) };
    room.order.push(socket.id);
    socket.join(roomCode);

    io.to(roomCode).emit('players', room.order.map(id => ({ id, name: room.players[id]?.name || 'Player' })));
    ack && ack({ ok: true, you: socket.id, orderIndex: room.order.length - 1 });
  });

  socket.on('ready', ({ roomCode }, ack) => {
    const room = rooms.get(roomCode);
    if (!room || !room.players[socket.id]) return;
    room.ready.add(socket.id);
    io.to(roomCode).emit('readyState', Array.from(room.ready));
    if (!room.started && room.order.length === 2 && room.ready.size === 2) {
      room.started = true;
      room.turn = 1; // second player (opponent) starts
      io.to(roomCode).emit('start', { starter: room.order[room.turn] });
      io.to(roomCode).emit('turn', { current: room.order[room.turn] });
    }
    ack && ack({ ok: true });
  });

  socket.on('attack', ({ roomCode, x, y }) => {
    const room = rooms.get(roomCode);
    if (!room || !room.started) return;
    const currentPlayerId = room.order[room.turn];
    if (socket.id !== currentPlayerId) return;
    const oppId = getOpponent(room, socket.id);
    if (!oppId) return;
    io.to(oppId).emit('incomingAttack', { x, y, from: socket.id });
  });

  socket.on('attackResult', ({ roomCode, x, y, result }) => {
    const room = rooms.get(roomCode);
    if (!room || !room.started) return;
    const oppId = getOpponent(room, socket.id);
    if (!oppId) return;
    io.to(oppId).emit('attackResult', { x, y, result });

    if (result !== 'hit' && result !== 'sunk') {
      room.turn = room.turn === 0 ? 1 : 0;
    }

    if (result === 'win') {
      io.to(roomCode).emit('gameOver', { winner: oppId });
      room.started = false;
      room.ready.clear();
    } else {
      io.to(roomCode).emit('turn', { current: room.order[room.turn] });
    }
  });

  socket.on('chat', ({ roomCode, message }) => {
    if (!roomCode || !message) return;
    io.to(roomCode).emit('chat', { from: socket.id, message: String(message).slice(0, 300) });
  });

  socket.on('disconnect', () => {
    for (const [code, room] of rooms) {
      const idx = room.order.indexOf(socket.id);
      if (idx !== -1) {
        delete room.players[socket.id];
        room.order.splice(idx, 1);
        room.ready.delete(socket.id);
        room.started = false;
        io.to(code).emit('players', room.order.map(id => ({ id, name: room.players[id]?.name || 'Player' })));
        io.to(code).emit('system', 'Opponent disconnected.');
        if (room.order.length === 0 && room.ready.size === 0) rooms.delete(code);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Battleship server listening on ${PORT} (BASE_PATH=${BASE_PATH} SOCKET_PATH=${SOCKET_PATH})`);
});
