'use strict';

/**
 * SPACE RUNNER 3D — 실시간 멀티플레이 서버
 *
 *  - Express : public/ 정적 파일, GET /health, GET|POST /api/room/new
 *  - ws      : 같은 HTTP 서버의 업그레이드(/ws 또는 /)로 연결, 방 단위 15Hz 스냅샷 브로드캐스트
 *  - 의존성 최소화: express, ws 두 개뿐이며 빌드 단계가 없습니다.
 *
 * 프로토콜(JSON, 짧은 키로 페이로드 절약)
 *  클라이언트 → 서버
 *    { type:'join',  room, name, color }                       방 입장(이미 입장 중이면 방 이동)
 *    { type:'state', x, y, rotZ, rotX, boosting, shield, hull,
 *                    score, stage, distance, alive }           내 로켓 상태 (~15Hz)
 *    { type:'ping',  t }                                       접속 유지(5초) / RTT
 *    { type:'leave' }                                          방 퇴장(로비로)
 *  서버 → 클라이언트
 *    { type:'hello', tickMs, maxPlayers, rooms, players }      연결 직후 서버 정보
 *    { type:'welcome', id, room, roomSeed, name, color,
 *      tickMs, maxPlayers, players:[...] }                     입장 완료(방 시드 + 현재 인원)
 *    { type:'snap', room, seed, p:[ P... ] }                   방 전체 스냅샷 (~15Hz, 변화 시)
 *        P = { i:id, n:name, c:color, x, y, rz, rx, b:boosting(0/1), s:shield,
 *              hu:hull, sc:score, st:stage, al:alive(0/1), d:distance }
 *    { type:'event', kind:'join'|'leave'|'crash', id, name, color, x?, y? }
 *    { type:'error', code, message }                           ROOM_FULL / SERVER_FULL
 *    { type:'timeout' }                                        앱 ping이 끊겨 방에서 제외됨
 *    { type:'pong', t } / { type:'left' }
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

/* ------------------------------------------------------------------ */
/* 설정                                                                */
/* ------------------------------------------------------------------ */
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const TICK_MS = 66;                      // ~15Hz 방 스냅샷 브로드캐스트
const MAX_PLAYERS_PER_ROOM = 24;
const MAX_ROOMS = 500;                   // 동시 활성 방 상한(남용 방지)
const MAX_ROOM_CODE_LEN = 12;
const MAX_NAME_LEN = 16;
const MAX_PAYLOAD_BYTES = 4096;
const WS_HEARTBEAT_MS = 15000;           // ws 프로토콜 ping 주기(죽은 소켓 정리)
const PLAYER_TIMEOUT_MS = 30000;         // 앱 ping이 이만큼 없으면 stale 플레이어 제거
const STALE_SWEEP_MS = 5000;
const SNAPSHOT_HEARTBEAT_MS = 1000;      // 변화가 없어도 1초에 한 번은 스냅샷 전송
const MSG_BUCKET_CAPACITY = 150;         // 소켓별 메시지 토큰 버킷
const MSG_REFILL_PER_SEC = 60;
const STATE_MIN_INTERVAL_MS = 16;        // state 메시지 최소 간격
const CREATE_ROOM_LIMIT_PER_MIN = 30;    // IP별 새 방 코드 발급 제한
const ROOM_CODE_TTL_MS = 30 * 60 * 1000;

const DEFAULT_ROOM = 'MAIN';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 I/O/0/1 제외

// 밝고 구분하기 쉬운 네온 팔레트 (미선택 시 덜 쓰인 색을 자동 배정)
const NEON_PALETTE = [
  '#4be7ff', '#ff5ea8', '#9dff5a', '#ffd45a',
  '#b478ff', '#ff8a42', '#5a8cff', '#45ffc8',
  '#ff6b6b', '#7ce8ff', '#ff9de2', '#c4ff5a',
  '#ffb347', '#8f7bff', '#3dffb0', '#f4e04d',
];

/* ------------------------------------------------------------------ */
/* 상태                                                                */
/* ------------------------------------------------------------------ */
/** @type {Map<string, Room>} */
const rooms = new Map();

/**
 * @typedef {Object} Player
 * @property {string} id
 * @property {string} name
 * @property {string} color
 * @property {number} score
 * @property {number} stage
 * @property {number} hull
 * @property {number} distance
 * @property {number} x
 * @property {number} y
 * @property {number} rotZ
 * @property {number} rotX
 * @property {boolean} boosting
 * @property {number} shield
 * @property {boolean} alive
 * @property {number} lastSeen
 * @property {number} joinedAt
 * @property {WebSocket} _ws
 *
 * @typedef {Object} Room
 * @property {string} code
 * @property {number} seed
 * @property {number} createdAt
 * @property {Map<string, Player>} players
 * @property {string} lastSnapJson
 * @property {number} lastSentAt
 */

/* ------------------------------------------------------------------ */
/* 유틸                                                                */
/* ------------------------------------------------------------------ */
const nowMs = () => Date.now();
const round2 = (n) => Math.round(n * 100) / 100;

function toNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 방 코드: 영숫자만 남겨 대문자로, 최대 12자. 비면 기본 방(MAIN). */
function sanitizeRoomCode(raw) {
  const s = String(raw == null ? '' : raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, MAX_ROOM_CODE_LEN);
  return s || DEFAULT_ROOM;
}

/** 닉네임: 제어/보이지 않는 문자 제거, < > 제거, 공백 정리, 16 코드포인트 제한. */
function sanitizeName(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '');
  s = s.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  const cps = Array.from(s);
  if (cps.length > MAX_NAME_LEN) s = cps.slice(0, MAX_NAME_LEN).join('').trim();
  return s;
}

/** 방 안에서 닉네임이 겹치면 " 2" 같은 꼬리표를 붙여 구분. 빈 이름은 파일럿N. */
function uniqueName(room, base) {
  const taken = new Set();
  for (const p of room.players.values()) taken.add(p.name);

  if (!base) {
    let n = room.players.size + 1;
    let candidate;
    do {
      candidate = `파일럿${n++}`;
    } while (taken.has(candidate));
    return candidate;
  }
  if (!taken.has(base)) return base;

  for (let i = 2; i < 10000; i++) {
    const suffix = ` ${i}`;
    const cps = Array.from(base);
    const trimmed = cps.slice(0, Math.max(1, MAX_NAME_LEN - suffix.length)).join('').trim();
    const next = trimmed + suffix;
    if (!taken.has(next)) return next;
  }
  return base;
}

/** #rrggbb 형식만 허용 (그 외는 null). */
function sanitizeColor(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(raw.trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

/** 플레이어가 색을 고르지 않았으면 방에서 가장 덜 쓰인 네온 색 배정. */
function pickColor(room, preferred) {
  const explicit = sanitizeColor(preferred);
  if (explicit) return explicit;

  const counts = new Map();
  for (const p of room.players.values()) counts.set(p.color, (counts.get(p.color) || 0) + 1);

  const offset = room.seed % NEON_PALETTE.length;
  let best = NEON_PALETTE[0];
  let bestCount = Infinity;
  for (let i = 0; i < NEON_PALETTE.length; i++) {
    const c = NEON_PALETTE[(i + offset) % NEON_PALETTE.length];
    const n = counts.get(c) || 0;
    if (n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}

function totalPlayers() {
  let n = 0;
  for (const room of rooms.values()) n += room.players.size;
  return n;
}

/** @returns {Room} */
function getOrCreateRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = {
      code,
      seed: crypto.randomInt(1, 0x7fffffff),
      createdAt: nowMs(),
      players: new Map(),
      lastSnapJson: '',
      lastSentAt: 0,
    };
    rooms.set(code, room);
  }
  return room;
}

function snapshotPlayers(room) {
  const arr = [];
  for (const p of room.players.values()) {
    arr.push({
      i: p.id,
      n: p.name,
      c: p.color,
      x: p.x,
      y: p.y,
      rz: p.rotZ,
      rx: p.rotX,
      b: p.boosting ? 1 : 0,
      s: p.shield,
      hu: p.hull,
      sc: p.score,
      st: p.stage,
      al: p.alive ? 1 : 0,
      d: p.distance,
    });
  }
  return arr;
}

function buildSnapshot(room) {
  return JSON.stringify({
    type: 'snap',
    room: room.code,
    seed: room.seed,
    p: snapshotPlayers(room),
  });
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */
function send(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  } catch (err) {
    /* 소켓이 닫히는 중이면 무시 */
  }
}

function broadcastEvent(room, evt, excludeWs) {
  const json = JSON.stringify(evt);
  for (const player of room.players.values()) {
    const ws = player._ws;
    if (!ws || ws === excludeWs || ws.readyState !== WebSocket.OPEN) continue;
    if (ws.bufferedAmount > 128 * 1024) continue;
    try {
      ws.send(json);
    } catch (err) {
      /* ignore */
    }
  }
}

function broadcastSnapshot(room, force) {
  if (room.players.size === 0) return;
  const json = buildSnapshot(room);
  const t = nowMs();
  if (!force && json === room.lastSnapJson && t - room.lastSentAt < SNAPSHOT_HEARTBEAT_MS) return;
  room.lastSnapJson = json;
  room.lastSentAt = t;
  for (const player of room.players.values()) {
    const ws = player._ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) continue;
    if (ws.bufferedAmount > 256 * 1024) continue; // 느린 클라이언트 보호
    try {
      ws.send(json);
    } catch (err) {
      /* ignore */
    }
  }
}

function takeToken(meta) {
  const t = nowMs();
  const elapsed = (t - meta.tokensAt) / 1000;
  if (elapsed > 0) {
    meta.tokens = Math.min(MSG_BUCKET_CAPACITY, meta.tokens + elapsed * MSG_REFILL_PER_SEC);
    meta.tokensAt = t;
  }
  if (meta.tokens < 1) return false;
  meta.tokens -= 1;
  return true;
}

function touchPlayer(ws) {
  const meta = ws.meta;
  if (!meta || !meta.playerId) return;
  const room = rooms.get(meta.roomCode);
  if (!room) return;
  const p = room.players.get(meta.playerId);
  if (p) p.lastSeen = nowMs();
}

/** 현재 방에서 플레이어를 제거하고 (남아 있다면) 퇴장 이벤트/스냅샷을 보낸다. */
function removePlayerFromCurrentRoom(ws, announce) {
  const meta = ws.meta;
  if (!meta || !meta.playerId) return;
  const roomCode = meta.roomCode;
  const id = meta.playerId;
  meta.playerId = null;
  meta.roomCode = null;

  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.players.get(id);
  if (!player) return;

  room.players.delete(id);

  if (room.players.size === 0) {
    rooms.delete(room.code);
    return;
  }

  if (announce) {
    broadcastEvent(room, {
      type: 'event',
      kind: 'leave',
      id,
      name: player.name,
      color: player.color,
    });
  }
  room.lastSnapJson = '';
  broadcastSnapshot(room, true);
}

function handleJoin(ws, msg) {
  // 이미 어떤 방에 있었으면 먼저 정리(방 이동)
  removePlayerFromCurrentRoom(ws, true);

  const code = sanitizeRoomCode(msg.room);
  if (!rooms.has(code) && rooms.size >= MAX_ROOMS) {
    send(ws, {
      type: 'error',
      code: 'SERVER_FULL',
      message: '현재 열 수 있는 방이 가득 찼습니다. 잠시 후 다시 시도해 주세요.',
    });
    return;
  }

  const room = getOrCreateRoom(code);
  if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
    send(ws, {
      type: 'error',
      code: 'ROOM_FULL',
      message: `방 ${room.code} 인원이 가득 찼습니다 (최대 ${MAX_PLAYERS_PER_ROOM}명). 다른 방 코드로 참전해 주세요.`,
    });
    if (room.players.size === 0) rooms.delete(room.code);
    return;
  }

  const id = crypto.randomBytes(5).toString('hex');
  const name = uniqueName(room, sanitizeName(msg.name));
  const color = pickColor(room, msg.color);
  const t = nowMs();

  /** @type {Player} */
  const player = {
    id,
    name,
    color,
    score: 0,
    stage: 0,
    hull: 100,
    distance: 0,
    x: 0,
    y: 0,
    rotZ: 0,
    rotX: 0,
    boosting: false,
    shield: 100,
    alive: true,
    lastSeen: t,
    joinedAt: t,
    _ws: ws,
  };
  room.players.set(id, player);

  ws.meta.playerId = id;
  ws.meta.roomCode = room.code;
  ws.meta.lastStateAt = 0;

  send(ws, {
    type: 'welcome',
    id,
    room: room.code,
    roomSeed: room.seed,
    name,
    color,
    tickMs: TICK_MS,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
    players: snapshotPlayers(room),
  });

  broadcastEvent(
    room,
    { type: 'event', kind: 'join', id, name, color },
    ws
  );
  broadcastSnapshot(room, true);

  console.log(`[join] room=${room.code} name=${JSON.stringify(name)} id=${id} players=${room.players.size}`);
}

function handleState(ws, msg) {
  const meta = ws.meta;
  if (!meta || !meta.playerId) return;
  const room = rooms.get(meta.roomCode);
  if (!room) {
    meta.playerId = null;
    meta.roomCode = null;
    return;
  }
  const p = room.players.get(meta.playerId);
  if (!p) {
    meta.playerId = null;
    meta.roomCode = null;
    return;
  }

  const t = nowMs();
  if (t - meta.lastStateAt < STATE_MIN_INTERVAL_MS) return;
  meta.lastStateAt = t;

  p.x = round2(toNum(msg.x, -12, 12, p.x));
  p.y = round2(toNum(msg.y, -7.5, 7.5, p.y));
  p.rotZ = round2(toNum(msg.rotZ, -6.3, 6.3, p.rotZ));
  p.rotX = round2(toNum(msg.rotX, -6.3, 6.3, p.rotX));
  p.boosting = msg.boosting === true;
  p.shield = Math.round(toNum(msg.shield, 0, 100, p.shield));
  p.hull = Math.round(toNum(msg.hull, 0, 100, p.hull));
  p.score = Math.round(toNum(msg.score, 0, 1e9, p.score));
  p.stage = Math.round(toNum(msg.stage, 0, 4, p.stage));
  p.distance = Math.round(toNum(msg.distance, 0, 1e8, p.distance));

  const wasAlive = p.alive;
  if (msg.alive !== undefined) p.alive = msg.alive === true;
  p.lastSeen = t;

  if (wasAlive && !p.alive) {
    broadcastEvent(room, {
      type: 'event',
      kind: 'crash',
      id: p.id,
      name: p.name,
      color: p.color,
      x: p.x,
      y: p.y,
    });
  }
}

function handleLeave(ws) {
  removePlayerFromCurrentRoom(ws, true);
  send(ws, { type: 'left' });
}

function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'ping':
      touchPlayer(ws);
      send(ws, { type: 'pong', t: msg.t });
      break;
    case 'join':
      handleJoin(ws, msg);
      break;
    case 'state':
      handleState(ws, msg);
      break;
    case 'leave':
      handleLeave(ws);
      break;
    default:
      break;
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.meta = {
    playerId: null,
    roomCode: null,
    tokens: MSG_BUCKET_CAPACITY,
    tokensAt: nowMs(),
    lastStateAt: 0,
  };

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    if (!takeToken(ws.meta)) {
      try { ws.close(1008, 'rate limit'); } catch (err) { /* ignore */ }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch (err) {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    handleMessage(ws, msg);
  });
  ws.on('close', () => {
    removePlayerFromCurrentRoom(ws, true);
  });

  send(ws, {
    type: 'hello',
    tickMs: TICK_MS,
    maxPlayers: MAX_PLAYERS_PER_ROOM,
    rooms: rooms.size,
    players: totalPlayers(),
  });
});

/* ------------------------------------------------------------------ */
/* 주기 작업: 스냅샷 틱 / 하트비트 / stale 정리 / 예약 코드 정리        */
/* ------------------------------------------------------------------ */
const tickTimer = setInterval(() => {
  for (const room of rooms.values()) {
    if (room.players.size === 0) {
      rooms.delete(room.code);
      continue;
    }
    broadcastSnapshot(room, false);
  }
}, TICK_MS);

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (err) { /* ignore */ }
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (err) { /* ignore */ }
  }
}, WS_HEARTBEAT_MS);

const sweepTimer = setInterval(() => {
  const t = nowMs();
  for (const room of rooms.values()) {
    for (const player of Array.from(room.players.values())) {
      if (t - player.lastSeen > PLAYER_TIMEOUT_MS) {
        const ws = player._ws;
        if (ws && ws.meta && ws.meta.playerId === player.id) {
          removePlayerFromCurrentRoom(ws, true);
          send(ws, { type: 'timeout' });
        } else {
          room.players.delete(player.id);
          if (room.players.size === 0) rooms.delete(room.code);
        }
        console.log(`[stale] room=${room.code} id=${player.id} 제거`);
      }
    }
  }
}, STALE_SWEEP_MS);

/* ------------------------------------------------------------------ */
/* HTTP (Express)                                                      */
/* ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

app.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, rooms: rooms.size, players: totalPlayers() });
});

/** 발급된 새 방 코드가 곧바로 다시 뽑히지 않도록 잠시 예약해 둔다. */
const reservedCodes = new Map();

function randomRoomCode() {
  const t = nowMs();
  for (let attempt = 0; attempt < 64; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(0, CODE_CHARS.length)];
    if (rooms.has(code)) continue;
    const exp = reservedCodes.get(code);
    if (exp && exp > t) continue;
    reservedCodes.set(code, t + ROOM_CODE_TTL_MS);
    return code;
  }
  return 'R' + crypto.randomBytes(5).toString('hex').toUpperCase();
}

const roomCreateBuckets = new Map();
function allowRoomCreate(ip) {
  const t = nowMs();
  let b = roomCreateBuckets.get(ip);
  if (!b || t > b.resetAt) {
    b = { count: 0, resetAt: t + 60000 };
    roomCreateBuckets.set(ip, b);
  }
  b.count += 1;
  return b.count <= CREATE_ROOM_LIMIT_PER_MIN;
}

function handleNewRoom(req, res) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRoomCreate(ip)) {
    res.status(429).json({ ok: false, error: 'RATE_LIMITED', message: '잠시 후 다시 시도해 주세요.' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, room: randomRoomCode() });
}

app.get('/api/room/new', handleNewRoom);
app.post('/api/room/new', handleNewRoom);

app.use(
  express.static(PUBLIC_DIR, {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (/\.(mp3|js|css|png|jpg|jpeg|svg|ico|webp)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  })
);

app.use((req, res) => {
  res.status(404).type('text/plain; charset=utf-8').send('404 Not Found');
});

/* ------------------------------------------------------------------ */
/* HTTP 서버 + WebSocket 업그레이드                                    */
/* ------------------------------------------------------------------ */
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (err) {
    socket.destroy();
    return;
  }
  // "/ws" 와 루트("/") 모두 허용
  if (pathname !== '/ws' && pathname !== '/ws/' && pathname !== '/') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[space-runner] 실시간 멀티플레이 서버 실행 중 → http://localhost:${PORT} (/health, /ws)`);
});

/* ------------------------------------------------------------------ */
/* 정리 타이머 + 우아한 종료                                            */
/* ------------------------------------------------------------------ */
const cleanupTimer = setInterval(() => {
  const t = nowMs();
  for (const [ip, b] of roomCreateBuckets) if (t > b.resetAt) roomCreateBuckets.delete(ip);
  for (const [code, exp] of reservedCodes) if (t > exp) reservedCodes.delete(code);
}, 60000);
cleanupTimer.unref();

const timers = [tickTimer, heartbeatTimer, sweepTimer, cleanupTimer];

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[space-runner] ${signal} 수신 — 서버를 종료합니다.`);
  for (const timer of timers) clearInterval(timer);
  for (const ws of wss.clients) {
    try { ws.close(1001, 'server shutting down'); } catch (err) { /* ignore */ }
  }
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
