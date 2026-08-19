const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const db = new Database('game.db');

db.exec(`CREATE TABLE IF NOT EXISTS players ( 
  id TEXT PRIMARY KEY, 
  username TEXT UNIQUE, 
  level INTEGER DEFAULT 1, 
  xp INTEGER DEFAULT 0, 
  allTimeScore INTEGER DEFAULT 0, 
  gamesPlayed INTEGER DEFAULT 0, 
  createdAt TEXT
)`);

db.exec(`CREATE TABLE IF NOT EXISTS sessions ( 
  id TEXT PRIMARY KEY, 
  playerId TEXT, 
  score INTEGER, 
  xp INTEGER, 
  duration INTEGER, 
  endedAt TEXT
)`);

const upsertPlayer = db.prepare(`INSERT OR REPLACE INTO players (id, username, level, xp, allTimeScore, gamesPlayed, createdAt)
VALUES (?, ?, ?, ?, COALESCE((SELECT allTimeScore FROM players WHERE username = ?), 0) + ?, COALESCE((SELECT gamesPlayed FROM players WHERE username = ?), 0) + 1, ?)`);
const insertSession = db.prepare(`INSERT INTO sessions (id, playerId, score, xp, duration, endedAt) VALUES (?, ?, ?, ?, ?, ?)`);
const getTopPlayers = db.prepare(`SELECT username, allTimeScore FROM players ORDER BY allTimeScore DESC LIMIT 10`);

const PORT = 3000;
const TICK_RATE = 50;
const WORLD_W = 3000;
const WORLD_H = 3000;
const MAX_ROOM = 10;
const BOT_COUNT = 5;
const SPEED = 4;
const ATTACK_RANGE = 60;
const ATTACK_DMG = 10;

class Player {
  constructor(id, username) {
    this.id = id;
    this.username = username;
    this.x = Math.random() * WORLD_W;
    this.y = Math.random() * WORLD_H;
    this.hp = 100;
    this.maxHp = 100;
    this.score = 0;
    this.xp = 0;
    this.level = 1;
    this.alive = true;
    this.speed = SPEED;
    this.inputBuffer = [];
    this.lastInput = { dx: 0, dy: 0, action: null };
    this.speedBoostUntil = 0;
    this.sessionStart = Date.now();
  }
}

class Bot {
  constructor(id) {
    this.id = id;
    this.name = 'Bot ' + id;
    this.x = Math.random() * WORLD_W;
    this.y = Math.random() * WORLD_H;
    this.hp = 100;
    this.maxHp = 100;
    this.score = 0;
    this.state = 'idle';
    this.stateTimer = 0;
    this.target = null;
    this.attackCooldown = 0;
    this.wanderDx = 0;
    this.wanderDy = 0;
  }

  update(players) {
    switch (this.state) {
      case 'idle':
        this.stateTimer++;
        if (this.stateTimer > 60) {
          this.state = 'wander';
          this.stateTimer = 0;
          this.wanderDx = (Math.random() * 4 - 2);
          this.wanderDy = (Math.random() * 4 - 2);
        }
        break;
      case 'wander':
        this.x += this.wanderDx;
        this.y += this.wanderDy;
        this.x = Math.max(0, Math.min(WORLD_W, this.x));
        this.y = Math.max(0, Math.min(WORLD_H, this.y));

        let closestPlayer = null;
        let closestDistance = 300;
        players.forEach(player => {
          if (player.alive) {
            const dist = Math.hypot(this.x - player.x, this.y - player.y);
            if (dist < closestDistance) {
              closestPlayer = player;
              closestDistance = dist;
            }
          }
        });

        if (closestPlayer) {
          this.target = closestPlayer;
          this.state = 'chase';
        }
        this.stateTimer++;
        if (this.stateTimer > 120) {
          this.wanderDx = (Math.random() * 4 - 2);
          this.wanderDy = (Math.random() * 4 - 2);
          this.stateTimer = 0;
        }
        break;
      case 'chase':
        if (!this.target || !this.target.alive) {
          this.state = 'idle';
          return;
        }
        const distToTarget = Math.hypot(this.x - this.target.x, this.y - this.target.y);
        if (distToTarget < ATTACK_RANGE) {
          this.state = 'attack';
        } else {
          const directionX = (this.target.x - this.x) / distToTarget;
          const directionY = (this.target.y - this.y) / distToTarget;
          this.x += directionX * 2; // speed of 2
          this.y += directionY * 2; // speed of 2
        }
        if (distToTarget > 400) this.state = 'idle';
        break;
      case 'attack':
        if (!this.target || !this.target.alive) {
          this.state = 'idle';
          return;
        }
        const attackDist = Math.hypot(this.x - this.target.x, this.y - this.target.y);
        if (attackDist > ATTACK_RANGE) {
          this.state = 'chase';
          return;
        }
        if (this.attackCooldown === 0) {
          this.target.hp = Math.max(0, this.target.hp - ATTACK_DMG);
          this.attackCooldown = 40;
          if (this.target.hp <= 0) {
            this.target.alive = false;
            this.target.score -= 10;
          }
        }
        if (this.attackCooldown > 0) {
          this.attackCooldown--;
        }
        if (this.hp < this.maxHp * 0.25) this.state = 'flee';
        break;
      case 'flee':
        let nearestPlayer = null;
        players.forEach(player => {
          if (player.alive) {
            const dist = Math.hypot(this.x - player.x, this.y - player.y);
            if (!nearestPlayer || dist < Math.hypot(this.x - nearestPlayer.x, this.y - nearestPlayer.y)) {
              nearestPlayer = player;
            }
          }
        });
        if (nearestPlayer) {
          const fleeX = this.x - nearestPlayer.x;
          const fleeY = this.y - nearestPlayer.y;
          const length = Math.hypot(fleeX, fleeY);
          if (length > 0) {
            this.x += (fleeX / length) * 3; // speed of 3
            this.y += (fleeY / length) * 3; // speed of 3
          }
        }
        this.stateTimer++;
        if (this.stateTimer > 200 || !nearestPlayer) this.state = 'idle';
        break;
    }
  }
}

class CollectibleManager {
  constructor() {
    this.collectibles = [];
  }

  spawnCollectibles() {
    if (this.collectibles.length < 20) {
      const id = Date.now() + Math.random().toString();
      const type = Math.random() < 0.5 ? 'health' : 'speed';
      const x = Math.random() * WORLD_W;
      const y = Math.random() * WORLD_H;
      this.collectibles.push({ id, type, x, y });
    }
  }

  checkPickups(player) {
    this.collectibles.forEach((collectible, index) => {
      const dist = Math.hypot(player.x - collectible.x, player.y - collectible.y);
      if (dist < 25) {
        if (collectible.type === 'health') {
          player.hp = Math.min(player.hp + 40, player.maxHp);
        } else if (collectible.type === 'speed') {
          player.speedBoostUntil = Date.now() + 10000;
        }
        player.score += 5;
        player.xp += 10;
        this.collectibles.splice(index, 1);
      }
    });
  }
}

class Room {
  constructor(id) {
    this.id = id;
    this.players = new Map();
    this.bots = [];
    this.collectibleMgr = new CollectibleManager();
    this.territories = [];
    this.gameTimer = 600;
    this.tickInterval = null;
  }

  addPlayer(player) {
    if (this.players.size >= MAX_ROOM) return false;
    this.players.set(player.id, player);
    return true;
  }

  removePlayer(playerId) {
    this.players.delete(playerId);
  }

  populateBots() {
    for (let i = 0; i < BOT_COUNT; i++) {
      this.bots.push(new Bot(i));
    }
  }

  startGameLoop(io) {
    if (this.tickInterval) return;
    this.populateBots();
    this.tickInterval = setInterval(() => this.gameLoop(io), TICK_RATE);
  }

  gameLoop(io) {
    this.gameTimer--;
    if (this.gameTimer <= 0) {
      this.players.forEach(player => savePlayerSession(player));
      io.to(this.id).emit('matchEnd', [...this.players.values()].map(p => ({ id: p.id, score: p.score })));
      clearInterval(this.tickInterval);
      this.tickInterval = null;
      return;
    }

    this.players.forEach(player => {
      if (player.inputBuffer.length > 0) {
        const input = player.inputBuffer.shift();
        player.x += input.dx * player.speed;
        player.y += input.dy * player.speed;
        player.x = Math.max(0, Math.min(WORLD_W, player.x));
        player.y = Math.max(0, Math.min(WORLD_H, player.y));
        player.speed = (Date.now() < player.speedBoostUntil) ? (SPEED * 1.5) : SPEED;
      }
    });

    this.bots.forEach(bot => bot.update(this.players));

    this.collectibleMgr.spawnCollectibles();
    this.players.forEach(player => this.collectibleMgr.checkPickups(player));

    this.bots.forEach(bot => {
      this.players.forEach(player => {
        if (Math.hypot(bot.x - player.x, bot.y - player.y) < 40 && bot.attackCooldown === 0) {
          player.hp -= ATTACK_DMG;
          bot.attackCooldown = 40;
          if (player.hp <= 0) {
            player.alive = false;
            player.score -= 10;
            io.to(this.id).emit('playerDied', { playerId: player.id });
          }
        }
      });
    });

    this.broadcastState(io);
  }

  broadcastState(io) {
    const state = {
      players: Array.from(this.players.values()).map(({ id, x, y, hp, maxHp, score, xp, level, alive }) => ({ id, x, y, hp, maxHp, score, xp, level, alive })),
      bots: this.bots.map(({ id, name, x, y, hp, maxHp }) => ({ id, name, x, y, hp, maxHp })),
      collectibles: this.collectibleMgr.collectibles,
      gameTimer: this.gameTimer,
    };
    io.to(this.id).emit('gameState', state);
  }
}

class RoomManager {
  constructor() {
    this.rooms = new Map();
  }

  findOrCreateRoom() {
    for (let room of this.rooms.values()) {
      if (room.players.size < MAX_ROOM) {
        return room;
      }
    }
    const newRoom = new Room(this.generateUniqueId());
    this.rooms.set(newRoom.id, newRoom);
    return newRoom;
  }

  generateUniqueId() {
    return 'room_' + Date.now() + Math.random().toString();
  }

  destroyRoom(room) {
    clearInterval(room.tickInterval);
    this.rooms.delete(room.id);
  }

  broadcastState(room, io) {
    const state = {
      players: Array.from(room.players.values()).map(player => ({
        id: player.id,
        x: player.x,
        y: player.y,
        hp: player.hp,
        maxHp: player.maxHp,
        score: player.score,
        xp: player.xp,
        level: player.level,
        alive: player.alive,
      })),
      bots: room.bots.map(bot => ({
        id: bot.id,
        name: bot.name,
        x: bot.x,
        y: bot.y,
        hp: bot.hp,
        maxHp: bot.maxHp,
      })),
      collectibles: room.collectibleMgr.collectibles,
      gameTimer: room.gameTimer,
    };
    io.to(room.id).emit('gameState', state);
  }
}

function savePlayerSession(player) {
  const duration = Math.floor((Date.now() - player.sessionStart) / 1000);
  upsertPlayer.run(player.id, player.username, player.level, player.xp, player.score, player.username, player.username, new Date().toISOString());
  insertSession.run(Date.now().toString(), player.id, player.score, player.xp, duration, new Date().toISOString());
}

function loadPlayerProfile(username) {
  return db.prepare('SELECT * FROM players WHERE username = ?').get(username);
}

function getGlobalLeaderboard() {
  return getTopPlayers.all();
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const roomManager = new RoomManager();

app.use(express.static('public'));

io.on('connection', (socket) => {
  socket.on('joinRoom', (payload) => {
    if (!payload.username) return;
    const profile = loadPlayerProfile(payload.username);
    const player = new Player(socket.id, payload.username);
    
    if (profile) {
      player.level = profile.level;
      player.xp = profile.xp;
    }

    const room = roomManager.findOrCreateRoom();
    room.addPlayer(player);
    socket.join(room.id);
    socket.currentRoomId = room.id;
    socket.currentPlayerId = socket.id;

    io.to(room.id).emit('roomJoined', {
      roomId: room.id,
      playerId: player.id,
      profile: { level: player.level, xp: player.xp, allTimeScore: profile ? profile.allTimeScore : 0 },
      leaderboard: getGlobalLeaderboard()
    });

    room.startGameLoop(io);
  });

  socket.on('playerInput', (input) => {
    const room = roomManager.rooms.get(socket.currentRoomId);
    if (!room) return;
    const player = room.players.get(socket.currentPlayerId);
    if (!player || !player.alive) return;
    player.inputBuffer.push(input);
  });

  socket.on('disconnect', () => {
    const room = roomManager.rooms.get(socket.currentRoomId);
    if (!room) return;
    const player = room.players.get(socket.currentPlayerId);
    if (player) {
      savePlayerSession(player);
      room.removePlayer(player.id);
      if (room.players.size === 0) {
        roomManager.destroyRoom(room);
      }
    }
  });

  socket.on('requestLeaderboard', () => {
    socket.emit('globalLeaderboard', getGlobalLeaderboard());
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
