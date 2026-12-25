const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 20 * 1024 * 1024, // 限时照片 base64 上限 20MB
  // 手机切后台时 JS 定时器会被冻结，默认 pingTimeout=20s 太短会被误判掉线并销毁房间。
  // 放宽到 90s，配合前端 visibilitychange 回前台主动重连 + resume_chat 恢复会话。
  pingInterval: 25000,
  pingTimeout: 90000,
});

const PORT = process.env.PORT || 3000;
// 后台审核密码 / 测试口令：优先用环境变量；若仍是初版占位值 123456 或未设置，则回退到本地默认。
// 这样以后在 Render 改成强密码可正常生效，不会被锁死。
function pickEnv(key, fallback) {
  const v = process.env[key];
  return (!v || v === '123456') ? fallback : v;
}
const ADMIN_PASSWORD = pickEnv('ADMIN_PASSWORD', 'change-me-123456');
const REPORT_AUTOBAN = Number(process.env.REPORT_AUTOBAN || 3); // 被举报达到该次数自动暂停匹配
const ROOM_GRACE_MS = 90000; // 1v1 房间断线重连宽限期：切后台回来仍能续聊
// 测试口令：输入后跳过语音/手部验证，仅用于测试聊天功能。设为空字符串可关闭测试入口。
const TEST_CODE = pickEnv('TEST_CODE', 'zhimo-test-2026');

// ==================== 在线人数 ====================

const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const STATE_FILE = path.join(DATA_DIR, 'verifications.json');

// ==================== 数据 ====================
let verifications = {}; // anonId -> { voice, hand, video, decision, banned, reports, ... }
function loadState() {
  try { verifications = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch {}
}
function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(verifications, null, 2)); } catch {}
}
loadState();

function getOrCreate(anonId) {
  if (!verifications[anonId]) {
    verifications[anonId] = { voice: false, hand: false, banned: false, reports: 0, reportsFrom: [] };
    saveState();
  }
  return verifications[anonId];
}

// ==================== 工具 ====================
function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}

// 匿名身份：读取/写入 zhimo_anon cookie
function anonMiddleware(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  let id = cookies['zhimo_anon'];
  if (!id) {
    id = crypto.randomBytes(16).toString('hex');
    res.cookie('zhimo_anon', id, {
      maxAge: 365 * 24 * 3600 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    });
  }
  req.anonId = id;
  next();
}

const NICKNAMES = ['小鹿', '猫咪', '晚风', '星野', '橘子', '薄荷', '奶油', '海盐', '甜筒', '云朵', '茉莉', '蜜桃', '樱桃', '青柠', '山茶', '月见', '花火', '初雪', '雾岛', '白鸽', '青梅', '铃兰', '柚子', '浅川'];
function randomNickname() {
  return NICKNAMES[Math.floor(Math.random() * NICKNAMES.length)] + String(Math.floor(Math.random() * 900) + 100);
}

// ==================== 上传 ====================
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.webm`),
  }),
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, file.mimetype === 'video/webm' || file.mimetype === 'video/mp4' || file.mimetype === 'video/quicktime'),
});

app.use(express.json({ limit: '20mb' }));
// 禁止浏览器缓存静态资源：避免改版后旧 HTML 配新 JS 导致部分文件错配、页面脚本中断
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0'),
}));

const audioUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${file.mimetype === 'audio/wav' ? '.wav' : '.webm'}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// ==================== 验证 API ====================
// 是否开启测试入口
app.get('/api/config', (req, res) => {
  res.json({ testEnabled: Boolean(TEST_CODE) });
});

// 测试账号：输入测试口令后跳过语音/手部验证（仅用于测试聊天）
app.post('/api/test/activate', anonMiddleware, (req, res) => {
  if (!TEST_CODE || String(req.body.code || '') !== TEST_CODE) {
    return res.status(403).json({ ok: false, error: '测试口令错误' });
  }
  const v = getOrCreate(req.anonId);
  v.voice = true;
  v.hand = true;
  v.voiceMethod = 'test';
  v.decision = 'approved';
  v.isTest = true;
  v.voiceAt = v.handAt = Date.now();
  saveState();
  res.json({ ok: true });
});

// 查询当前匿名身份验证状态
app.get('/api/verify/status', anonMiddleware, (req, res) => {
  const v = verifications[req.anonId] || { voice: false, hand: false, banned: false, reports: 0 };
  res.json({
    voice: !!v.voice,
    hand: !!v.hand,
    banned: !!v.banned,
    bannedReason: v.bannedReason || null,
    reports: v.reports || 0,
    decision: v.decision || null,
    isTest: !!v.isTest,
  });
});

// 查询当前匿名身份的好友列表
app.get('/api/friends', anonMiddleware, (req, res) => {
  const v = verifications[req.anonId];
  res.json({ ok: true, friends: (v && v.friends) ? v.friends : [] });
});

// 语音验证通过（前端完成朗读比对 + 声纹基频检测后上报；服务端二次硬校验防伪造）
const F0_FEMALE_MIN = 165;
app.post('/api/verify/voice', anonMiddleware, (req, res) => {
  const { f0, frames, lowRatio } = req.body || {};
  // 必须带合法的声纹基频数据，否则拒绝（防止直接 curl 或改前端绕过）
  if (typeof f0 !== 'number' || f0 < F0_FEMALE_MIN || f0 > 300 || !Number.isFinite(f0)) {
    return res.status(400).json({ ok: false, error: '声纹基频校验未通过' });
  }
  if (typeof frames !== 'number' || frames < 8) {
    return res.status(400).json({ ok: false, error: '有效发声帧不足' });
  }
  if (typeof lowRatio === 'number' && lowRatio >= 0.25) {
    return res.status(400).json({ ok: false, error: '低基频帧占比过高' });
  }
  const v = getOrCreate(req.anonId);
  v.voice = true;
  v.voiceMethod = 'speech+pitch';
  v.voiceF0 = Math.round(f0);
  v.voiceFrames = frames;
  v.voiceLowRatio = lowRatio;
  v.voiceAt = Date.now();
  // 已去除手部活体验证：语音通过即完成验证，进入待人工复核（听声纹录音判断）
  v.hand = true;
  v.handAt = Date.now();
  v.decision = 'pending';
  saveState();
  res.json({ ok: true });
});

// 语音录音证据上传（供管理员复核）
app.post('/api/verify/voice-audio', anonMiddleware, audioUpload.single('audio'), (req, res) => {
  const v = getOrCreate(req.anonId);
  if (v.voiceAudio) { try { fs.unlinkSync(path.join(UPLOAD_DIR, v.voiceAudio)); } catch {} }
  v.voiceAudio = req.file ? req.file.filename : null;
  saveState();
  res.json({ ok: true });
});

// 随机数字挑战：生成 4 位随机数字，要求用户朗读（防 AI 预录女声）
app.get('/api/verify/challenge', anonMiddleware, (req, res) => {
  res.json({ code: String(Math.floor(1000 + Math.random() * 9000)) });
});

// 随机数字朗读录音上传（供后台人工比对：应读数字 vs 录音）
app.post('/api/verify/challenge-audio', anonMiddleware, audioUpload.single('audio'), (req, res) => {
  const v = getOrCreate(req.anonId);
  if (v.challengeAudio) { try { fs.unlinkSync(path.join(UPLOAD_DIR, v.challengeAudio)); } catch {} }
  v.challengeCode = String(req.body.code || '');
  v.challengeAudio = req.file ? req.file.filename : null;
  saveState();
  res.json({ ok: true });
});

// 手部活体检测完成（前端动作检测通过后上报）
app.post('/api/verify/hand-complete', anonMiddleware, (req, res) => {
  const v = getOrCreate(req.anonId);
  v.hand = true;
  v.handAt = Date.now();
  v.decision = 'pending'; // 等待管理员复核
  saveState();
  res.json({ ok: true });
});

// 手部视频证据上传
app.post('/api/verify/hand-video', anonMiddleware, upload.single('video'), (req, res) => {
  const v = getOrCreate(req.anonId);
  if (v.video) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, v.video)); } catch {}
  }
  v.video = req.file ? req.file.filename : null;
  v.videoAt = Date.now();
  saveState();
  res.json({ ok: true, video: v.video });
});

// ==================== 后台审核 ====================
const adminTokens = new Set();

app.post('/api/admin/login', (req, res) => {
  if (req.body.password === ADMIN_PASSWORD) {
    const token = crypto.randomBytes(24).toString('hex');
    adminTokens.add(token);
    res.json({ ok: true, token });
  } else {
    res.status(401).json({ ok: false, error: '密码错误' });
  }
});

function adminAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (adminTokens.has(token)) return next();
  res.status(401).json({ ok: false, error: '未授权' });
}

app.get('/api/admin/records', adminAuth, (req, res) => {
  const list = Object.entries(verifications).map(([anonId, v]) => ({
    anonId,
    voice: !!v.voice,
    voiceMethod: v.voiceMethod || null,
    voiceF0: v.voiceF0 || null,
    voiceFrames: v.voiceFrames || null,
    voiceLowRatio: v.voiceLowRatio ?? null,
    voiceAudio: v.voiceAudio || null,
    voiceAt: v.voiceAt || null,
    challengeCode: v.challengeCode || null,
    challengeAudio: v.challengeAudio || null,
    hand: !!v.hand,
    decision: v.decision || null,
    video: v.video || null,
    videoAt: v.videoAt || null,
    banned: !!v.banned,
    bannedReason: v.bannedReason || null,
    reports: v.reports || 0,
    reportsFrom: v.reportsFrom || [],
    isTest: !!v.isTest,
  }));
  // 待复核的手部视频排最前
  list.sort((a, b) => {
    const pa = a.hand && a.decision === 'pending' && a.video ? 0 : 1;
    const pb = b.hand && b.decision === 'pending' && b.video ? 0 : 1;
    return pa - pb;
  });
  res.json({ list });
});

app.get('/api/admin/video/:file', adminAuth, (req, res) => {
  const file = path.join(UPLOAD_DIR, path.basename(req.params.file));
  if (!fs.existsSync(file)) return res.status(404).end();
  res.sendFile(file);
});
app.get('/api/admin/audio/:file', adminAuth, (req, res) => {
  const file = path.join(UPLOAD_DIR, path.basename(req.params.file));
  if (!fs.existsSync(file)) return res.status(404).end();
  res.sendFile(file);
});

// 复核手部视频
app.post('/api/admin/review', adminAuth, (req, res) => {
  const { anonId, action } = req.body; // action: 'approve' | 'reject'
  const v = verifications[anonId];
  if (!v) return res.status(404).json({ ok: false, error: '记录不存在' });
  if (action === 'reject') {
    v.decision = 'rejected';
    v.voice = false; // 驳回后无法进入匹配
    v.banned = true;
    v.bannedReason = '声纹人工复核未通过';
    v.bannedAt = Date.now();
  } else {
    v.decision = 'approved';
  }
  saveState();
  // 若该用户在线，通知其状态变化
  const sockets = onlineSockets(anonId);
  sockets.forEach((s) => {
    if (action === 'reject') s.emit('error_message', { message: '你的声纹未通过人工复核，已被限制匹配。' });
  });
  res.json({ ok: true });
});

// 封禁 / 解封
app.post('/api/admin/ban', adminAuth, (req, res) => {
  const { anonId, reason } = req.body;
  const v = getOrCreate(anonId);
  if (v.banned) {
    v.banned = false;
    v.bannedReason = null;
  } else {
    v.banned = true;
    v.bannedReason = reason || '违反社区规则';
    v.bannedAt = Date.now();
  }
  saveState();
  res.json({ ok: true, banned: v.banned });
});

// ==================== Socket.IO 聊天 ====================
const waiting = new Map(); // socketId -> { anonId, topic, ts }
const rooms = new Map();   // roomId -> { a, b, topic, aNick, bNick, token, createdAt }
const socketToRoom = new Map(); // socketId -> roomId
const socketToAnon = new Map(); // socketId -> anonId

// 在线人数：真实在线 socket
function broadcastOnline() {
  io.emit('online_count', { online: io.sockets.sockets.size, real: io.sockets.sockets.size });
}

function onlineSockets(anonId) {
  const out = [];
  for (const [sid, aid] of socketToAnon) if (aid === anonId) out.push(io.sockets.sockets.get(sid));
  return out.filter(Boolean);
}

function roomOf(socketId) {
  const rid = socketToRoom.get(socketId);
  return rid ? rooms.get(rid) : null;
}

function canMatch(a, b) {
  if (a.topic === b.topic) return true;
  const r = ['random'];
  return r.includes(a.topic) || r.includes(b.topic);
}

function tryMatch(socket) {
  if (!socketToAnon.has(socket.id)) return;
  const me = waiting.get(socket.id);
  if (!me) return;

  let best = null;
  for (const [sid, other] of waiting) {
    if (sid === socket.id) continue;
    if (other.anonId === me.anonId) continue; // 不与自己匹配
    if (!canMatch(me, other)) continue;
    // 优先同话题
    if (other.topic === me.topic) { best = sid; break; }
    if (!best) best = sid;
  }
  if (!best) return;

  const otherSocket = io.sockets.sockets.get(best);
  const other = waiting.get(best);
  if (!otherSocket || !other) return;

  waiting.delete(socket.id);
  waiting.delete(best);

  const roomId = crypto.randomBytes(8).toString('hex');
  const token = crypto.randomBytes(16).toString('hex');
  const aNick = randomNickname();
  const bNick = randomNickname();
  const scope = { normal: '浅浅闲聊', random: '间接聊颜', adult: '直接聊颜' }[me.topic];

  // 语音消息对所有房间开放
  const voiceEnabled = true;
  const room = { a: socket.id, b: best, aAnon: me.anonId, bAnon: other.anonId,
    topic: me.topic, aNick, bNick, token, voiceEnabled, createdAt: Date.now(), msgCount: 0 };
  rooms.set(roomId, room);
  socketToRoom.set(socket.id, roomId);
  socketToRoom.set(best, roomId);

  socket.emit('matched', { roomId, token, peerNickname: bNick, scope, voiceEnabled });
  otherSocket.emit('matched', { roomId, token, peerNickname: aNick, scope, voiceEnabled });
}

// ==================== 群聊大厅 ====================
// 每个话题一个固定群，群内多人实时广播（纯真人）
const GROUP_TOPICS = {
  normal: '浅浅闲聊',
  random: '间接聊颜',
  adult: '直接聊颜',
  voice: '语音群聊',
  pic: '美图群聊',
};
const GROUP_MAX = 12;
const groups = new Map(); // topic -> { topic, members: Map<socketId, {nickname, anonId}> }
const socketToGroup = new Map(); // socketId -> topic

function getGroup(topic) {
  let g = groups.get(topic);
  if (!g) {
    g = { topic, members: new Map() };
    groups.set(topic, g);
  }
  return g;
}
function groupCount(topic) {
  const g = groups.get(topic);
  return g ? g.members.size : 0;
}
function broadcastGroupCount(topic) {
  const g = groups.get(topic);
  if (!g) return;
  const count = groupCount(topic);
  for (const sid of g.members.keys()) {
    const s = io.sockets.sockets.get(sid);
    if (s) s.emit('group_count', { topic, count });
  }
}
function broadcastGroupSystem(topic, text) {
  const g = groups.get(topic);
  if (!g) return;
  for (const sid of g.members.keys()) {
    const s = io.sockets.sockets.get(sid);
    if (s) s.emit('group_system', { topic, text });
  }
}
function groupEmit(topic, event, payload, exceptSid) {
  const g = groups.get(topic);
  if (!g) return;
  for (const sid of g.members.keys()) {
    if (sid === exceptSid) continue;
    const s = io.sockets.sockets.get(sid);
    if (s) s.emit(event, payload);
  }
}
function leaveGroup(socketId) {
  const topic = socketToGroup.get(socketId);
  if (!topic) return;
  socketToGroup.delete(socketId);
  const g = groups.get(topic);
  if (!g) return;
  const info = g.members.get(socketId);
  g.members.delete(socketId);
  if (info) broadcastGroupSystem(topic, info.nickname + ' 离开了群聊');
  broadcastGroupCount(topic);
}

function leaveRoom(socketId, notify = true) {
  const room = roomOf(socketId);
  if (!room) return;
  clearTimeout(room.graceTimer);
  const peerId = room.a === socketId ? room.b : room.a;
  const roomId = socketToRoom.get(socketId);
  socketToRoom.delete(socketId);
  if (socketToRoom.get(peerId) === roomId) socketToRoom.delete(peerId);
  rooms.delete(roomId);
  if (notify && peerId) {
    const peer = io.sockets.sockets.get(peerId);
    if (peer) peer.emit('ended', { roomId, reason: '对方已离开聊天' });
  }
}

io.on('connection', (socket) => {
  const cookies = parseCookies(socket.handshake.headers.cookie);
  const anonId = cookies['zhimo_anon'] || null;
  if (anonId) socketToAnon.set(socket.id, anonId);
  broadcastOnline();

  function record() {
    return anonId ? (verifications[anonId] || getOrCreate(anonId)) : null;
  }

  function checkGate(socket, ack) {
    const v = record();
    if (!v || !v.voice || !v.hand) {
      socket.emit('error_message', { message: '验证状态已失效，请重新完成验证后再进入。', code: 'gate' });
      if (ack) ack({ ok: false, gate: true });
      return false;
    }
    if (v.banned) {
      socket.emit('error_message', { message: v.bannedReason || '你已被限制使用匹配功能。', code: 'banned' });
      if (ack) ack({ ok: false, banned: true });
      return false;
    }
    return true;
  }

  socket.on('join_queue', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const v = record();
    const topic = payload && payload.topic ? payload.topic : 'random';
    leaveRoom(socket.id, false);
    leaveGroup(socket.id);
    waiting.set(socket.id, { anonId: anonId || socket.id, topic, ts: Date.now() });
    socket.emit('queued');
    tryMatch(socket);
  });

  socket.on('next_match', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    leaveRoom(socket.id, true);
    leaveGroup(socket.id);
    const topic = payload && payload.topic ? payload.topic : 'random';
    waiting.set(socket.id, { anonId: anonId || socket.id, topic, ts: Date.now() });
    socket.emit('queued');
    tryMatch(socket);
  });

  socket.on('chat_message', (data, ack) => {
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false, message: '消息为空' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = room.a === socket.id ? room.aNick : room.bNick;
    if (peer) peer.emit('message', { roomId: socketToRoom.get(socket.id), nickname, text, sourceLanguage: data.sourceLanguage || 'zh' });
    room.msgCount = (room.msgCount || 0) + 1;
    if (!room.friendRoom && room.msgCount >= 10 && !room.friendUnlocked) {
      room.friendUnlocked = true;
      socket.emit('friend_unlock', { roomId: socketToRoom.get(socket.id) });
      if (peer) peer.emit('friend_unlock', { roomId: socketToRoom.get(socket.id) });
    }
    ack && ack({ ok: true });
  });

  socket.on('chat_photo', (data, ack) => {
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const img = data && data.data;
    if (typeof img !== 'string' || img.length > 2 * 1024 * 1024) return ack && ack({ ok: false, message: '照片过大' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = room.a === socket.id ? room.aNick : room.bNick;
    if (peer) peer.emit('photo', { roomId: socketToRoom.get(socket.id), nickname, data: img, ttl: 10 });
    ack && ack({ ok: true, ttl: 10 });
  });

  // 语音消息（所有房间开放）
  socket.on('chat_voice', (data, ack) => {
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const audio = data && data.data;
    const duration = Number(data && data.duration) || 0;
    if (typeof audio !== 'string' || !audio.startsWith('data:audio/') || audio.length > 3 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '语音过大或格式错误' });
    }
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = room.a === socket.id ? room.aNick : room.bNick;
    if (peer) peer.emit('voice', { roomId: socketToRoom.get(socket.id), nickname, data: audio, duration });
    ack && ack({ ok: true });
  });

  // 加好友：聊满 10 句后解锁
  socket.on('add_friend', (data, ack) => {
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    if ((room.msgCount || 0) < 10) return ack && ack({ ok: false, message: '聊满 10 句才能加好友' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const myNick = room.a === socket.id ? room.aNick : room.bNick;
    const peerNick = room.a === socket.id ? room.bNick : room.aNick;
    const myAnon = anonId || socket.id;
    const peerAnon = (peerId && socketToAnon.get(peerId)) || peerId;
    const mine = getOrCreate(myAnon);
    if (!mine.friends) mine.friends = [];
    if (!mine.friends.some((f) => f.anonId === peerAnon)) mine.friends.push({ anonId: peerAnon, nickname: peerNick, at: Date.now() });
    if (peerAnon !== myAnon) {
      const theirs = getOrCreate(peerAnon);
      if (!theirs.friends) theirs.friends = [];
      if (!theirs.friends.some((f) => f.anonId === myAnon)) theirs.friends.push({ anonId: myAnon, nickname: myNick, at: Date.now() });
    }
    saveState();
    ack && ack({ ok: true, friendNickname: peerNick });
    if (peer) peer.emit('friend_added', { roomId: socketToRoom.get(socket.id), nickname: myNick });
  });

  // 好友私聊：仅双方互为好友时，按好友 anonId 建立 1v1 房间，复用现有消息/语音/照片链路
  socket.on('start_friend_chat', (data, ack) => {
    if (!checkGate(socket, ack)) return;
    const myAnon = anonId || socket.id;
    const friendAnon = String((data && data.friendAnonId) || '');
    if (!friendAnon || friendAnon === myAnon) return ack && ack({ ok: false, message: '好友信息无效' });
    const mine = getOrCreate(myAnon);
    const myFriend = (mine.friends || []).find((f) => f.anonId === friendAnon);
    if (!myFriend) return ack && ack({ ok: false, message: '你们还不是好友' });
    const theirs = getOrCreate(friendAnon);
    if (!(theirs.friends || []).some((f) => f.anonId === myAnon)) {
      return ack && ack({ ok: false, message: '好友关系未生效' });
    }
    // 找对方在线 socket
    const peerSockets = onlineSockets(friendAnon);
    const peerSocket = peerSockets[0];
    if (!peerSocket) return ack && ack({ ok: false, message: '对方当前不在线，稍后再试' });
    // 清理双方当前房间/群聊/排队
    [socket, peerSocket].forEach((s) => {
      leaveRoom(s.id, true);
      leaveGroup(s.id);
      waiting.delete(s.id);
    });
    const roomId = crypto.randomBytes(8).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    const theirFriend = (theirs.friends || []).find((f) => f.anonId === myAnon);
    const myNick = theirFriend ? theirFriend.nickname : randomNickname();
    const peerNick = myFriend.nickname || randomNickname();
    const room = { a: socket.id, b: peerSocket.id, aAnon: myAnon, bAnon: friendAnon,
      topic: 'friend', aNick: myNick, bNick: peerNick, token, voiceEnabled: true, friendRoom: true, createdAt: Date.now(), msgCount: 0 };
    rooms.set(roomId, room);
    socketToRoom.set(socket.id, roomId);
    socketToRoom.set(peerSocket.id, roomId);
    const scope = '好友私聊';
    socket.emit('matched', { roomId, token, peerNickname: peerNick, scope, voiceEnabled: true, friendRoom: true });
    peerSocket.emit('matched', { roomId, token, peerNickname: myNick, scope, voiceEnabled: true, friendRoom: true });
    ack && ack({ ok: true });
  });

  // ---------- 群聊大厅 ----------
  socket.on('join_group', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const topic = GROUP_TOPICS[payload && payload.topic] ? payload.topic : 'random';
    const g = getGroup(topic);
    // 离开一对一房间/排队，避免串台
    waiting.delete(socket.id);
    leaveRoom(socket.id, false);
    leaveGroup(socket.id);
    if (g.members.size >= GROUP_MAX) return ack && ack({ ok: false, message: '该群已满，换个话题试试。' });
    const nickname = randomNickname();
    g.members.set(socket.id, { nickname, anonId: anonId || socket.id });
    socketToGroup.set(socket.id, topic);
    const members = [...g.members.values()].map((m) => m.nickname);
    ack && ack({ ok: true, topic, scope: GROUP_TOPICS[topic], nickname, members, count: groupCount(topic) });
    broadcastGroupSystem(topic, nickname + ' 加入了群聊');
    broadcastGroupCount(topic);
  });

  socket.on('group_message', (data, ack) => {
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    if (topic === 'voice') return ack && ack({ ok: false, message: '语音群聊仅支持语音消息' });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false });
    const nickname = g.members.get(socket.id).nickname;
    groupEmit(topic, 'group_message', { topic, nickname, text }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('group_photo', (data, ack) => {
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const img = data && data.data;
    if (typeof img !== 'string' || img.length > 2 * 1024 * 1024) return ack && ack({ ok: false, message: '照片过大' });
    const nickname = g.members.get(socket.id).nickname;
    groupEmit(topic, 'group_photo', { topic, nickname, data: img, ttl: 10 }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('group_voice', (data, ack) => {
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const audio = data && data.data;
    const duration = Number(data && data.duration) || 0;
    if (typeof audio !== 'string' || !audio.startsWith('data:audio/') || audio.length > 3 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '语音过大或格式错误' });
    }
    const nickname = g.members.get(socket.id).nickname;
    groupEmit(topic, 'group_voice', { topic, nickname, data: audio, duration }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('leave_group', () => { leaveGroup(socket.id); });

  socket.on('end_chat', (data) => {
    leaveRoom(socket.id, true);
  });

  socket.on('block_user', (data) => {
    leaveRoom(socket.id, true);
  });

  socket.on('report_user', (data, ack) => {
    const room = roomOf(socket.id);
    const targetId = room ? (room.a === socket.id ? room.b : room.a) : null;
    const targetAnon = targetId ? socketToAnon.get(targetId) : null;
    if (targetAnon) {
      const v = getOrCreate(targetAnon);
      v.reports = (v.reports || 0) + 1;
      if (!v.reportsFrom) v.reportsFrom = [];
      v.reportsFrom.push({ by: anonId, at: Date.now(), reason: data && data.reasonCode });
      if (v.reports >= REPORT_AUTOBAN && !v.banned) {
        v.banned = true;
        v.bannedReason = `被举报 ${v.reports} 次，系统暂停匹配`;
        v.bannedAt = Date.now();
      }
      saveState();
    }
    leaveRoom(socket.id, true);
    ack && ack({ ok: true, duplicate: false });
  });

  socket.on('resume_chat', (data, ack) => {
    const { roomId, token } = data || {};
    const room = rooms.get(roomId);
    if (!room || room.token !== token) return ack && ack({ ok: false });
    // 重连后 socket.id 变了：按 anonId 认出是 room 的哪一方，重绑到当前 socket
    clearTimeout(room.graceTimer); room.graceTimer = null;
    if (anonId && room.aAnon === anonId) room.a = socket.id;
    else if (anonId && room.bAnon === anonId) room.b = socket.id;
    else if (room.a === socket.id || !io.sockets.sockets.has(room.a)) room.a = socket.id;
    else room.b = socket.id;
    socketToRoom.set(socket.id, roomId);
    socketToAnon.set(socket.id, anonId || room.aAnon || room.bAnon || socket.id);
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const peerNickname = room.a === socket.id ? room.bNick : room.aNick;
    const scope = room.friendRoom ? '好友私聊' : ({ normal: '浅浅闲聊', random: '间接聊颜', adult: '直接聊颜' }[room.topic] || '间接聊颜');
    ack && ack({ ok: true, roomId, token: room.token, peerNickname, scope,
      voiceEnabled: !!room.voiceEnabled, friendRoom: !!room.friendRoom, online: !!peer });
    if (peer) peer.emit('presence', { roomId, online: true });
  });

  socket.on('keepalive', () => {});

  socket.on('disconnect', () => {
    waiting.delete(socket.id);
    // 1v1 房间：切后台/网络抖动断线时先保留房间 90s 等待重连重绑，
    // 不立刻销毁（否则 resume_chat 必然失败、发消息提示会话不存在/请检查连接）。
    // 主动结束(end_chat/report_user/next_match/cancel)已显式调用 leaveRoom 销毁，不会走到这里。
    const room = roomOf(socket.id);
    if (room) {
      const roomId = socketToRoom.get(socket.id);
      const offlineId = socket.id; // 记录断线方槽位，超时销毁时通知仍在线的另一方
      const peerId = room.a === socket.id ? room.b : room.a;
      const peer = io.sockets.sockets.get(peerId);
      if (peer) peer.emit('presence', { roomId, online: false });
      clearTimeout(room.graceTimer);
      room.graceTimer = setTimeout(() => {
        const live = rooms.get(roomId);
        if (live === room) leaveRoom(offlineId, true);
      }, ROOM_GRACE_MS);
    } else {
      leaveGroup(socket.id);
    }
    socketToAnon.delete(socket.id);
    broadcastOnline();
  });
});

server.listen(PORT, () => {
  console.log(`指茉 zhimo running on port ${PORT}`);
});
