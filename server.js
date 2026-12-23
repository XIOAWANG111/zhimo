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
// 测试口令：输入后跳过语音/手部验证，仅用于测试聊天功能。设为空字符串可关闭测试入口。
const TEST_CODE = pickEnv('TEST_CODE', 'zhimo-test-2026');

// ==================== 陪聊机器人 / 在线人数 ====================
const BOT_POOL = 8;        // 常驻虚拟在线人数基数（机器人兜底，营造人气，配合「在线人数」显示）
const BOT_TIMEOUT = 8000;  // 等待真人超过 8 秒未匹配，则自动接入陪聊机器人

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
app.use(express.static(path.join(__dirname, 'public')));

const audioUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.webm`),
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
  // 已去除手部活体验证：语音通过即完成全部验证
  v.hand = true;
  v.handAt = Date.now();
  v.decision = 'approved';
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
    v.hand = false; // 驳回后无法进入匹配
    v.banned = true;
    v.bannedReason = '手部视频人工复核未通过';
    v.bannedAt = Date.now();
  } else {
    v.decision = 'approved';
  }
  saveState();
  // 若该用户在线，通知其状态变化
  const sockets = onlineSockets(anonId);
  sockets.forEach((s) => {
    if (action === 'reject') s.emit('error_message', { message: '你的手部视频未通过人工复核，已被限制匹配。' });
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
const botTimeout = new Map();   // socketId -> 机器人接入定时器

// 在线人数：真实在线 socket + 常驻虚拟机器人基数
function broadcastOnline() {
  const real = io.sockets.sockets.size;
  io.emit('online_count', { online: real + BOT_POOL, real });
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
  clearBotTimer(socket.id);
  clearBotTimer(best);

  const roomId = crypto.randomBytes(8).toString('hex');
  const token = crypto.randomBytes(16).toString('hex');
  const aNick = randomNickname();
  const bNick = randomNickname();
  const scope = { normal: '普通聊天，不希望涉及成人话题', random: '随缘聊天，成人话题需双方同意', adult: '成人话题（18+）' }[me.topic];

  // 语音消息对所有房间开放
  const voiceEnabled = true;
  const room = { a: socket.id, b: best, topic: me.topic, aNick, bNick, token, voiceEnabled, createdAt: Date.now() };
  rooms.set(roomId, room);
  socketToRoom.set(socket.id, roomId);
  socketToRoom.set(best, roomId);

  socket.emit('matched', { roomId, token, peerNickname: bNick, scope, voiceEnabled });
  otherSocket.emit('matched', { roomId, token, peerNickname: aNick, scope, voiceEnabled });
}

// ==================== 陪聊机器人 ====================
const BOT_NICK_PREFIX = ['小鹿', '茉莉', '晚风', '蜜桃', '青柠', '樱桃', '山茶', '云朵', '初雪', '铃兰', '柚子', '海盐', '白鸽', '青梅', '月见', '花火'];
function randomBotNick() {
  return BOT_NICK_PREFIX[Math.floor(Math.random() * BOT_NICK_PREFIX.length)] + String(Math.floor(Math.random() * 900) + 100);
}
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// 机器人回复库（规则 + 随机，模拟温柔女性网友，得体不露骨）
const BOT_REPLIES = {
  greet: ['嗨～你来啦 🌙', '在呢，刚忙完躺下，你呢？', '你好呀，今晚想聊点什么？', '哈喽～第一次来这个站吗？', 'hi，我正想找人说话呢', '晚上好呀，这个点还没睡呢'],
  bot: ['哈哈我当然是真人呀，怎么会是机器人', '你见过这么会聊天的机器人吗～', '我是真人啦，只是用了匿名昵称', '放心，是个活人，不然谁陪你熬夜呀'],
  gender: ['当然是女生呀，不然怎么进得来这个站', '我是女生呀，你呢？', '这个站不都是女生吗哈哈'],
  where: ['我在南方的城市，你呢？', '坐标就不细说啦，反正是个爱下雨的地方～', '我在二线城市，普普通通的生活', '我们可能隔得挺远的，但不妨碍聊天呀'],
  age: ['我呀，二十出头，你呢？', '反正是能进这个站的年纪啦哈哈', '快 30 了，单身，所以来这儿逛逛', '你猜猜看？猜对了有奖励'],
  body: ['身高体重嘛……保密，反正不矮也不胖哈哈', '长相就见仁见智啦，我觉得自己还行', '比起外表，我更在意聊不聊得来'],
  zodiac: ['我狮子座，你呢？', '你猜我什么星座？猜对告诉你', '我不太信星座，不过挺好玩'],
  love: ['单身，一个人久了偶尔会想找人说话', '感情这事儿随缘吧，你呢？', '谈过，现在一个人，觉得这样也挺自在', '我不急，想等一个真正懂我的人'],
  type: ['我喜欢温柔、真诚的人，不要太会来事', '聊得来最重要，别的都是加分项', '我喜欢有分寸感的人，你呢？'],
  ex: ['过去的事就让它过去啦，向前看～', '不想提前任，聊点开心的吧', '分开说明不合适，现在一个人挺好'],
  hobby: ['喜欢听歌、看电影，最近在追一部老剧', '周末喜欢窝在家里，偶尔出门走走', '我喜欢做饭，最近在学烘焙～', '平时画画、拍照，记录生活的小瞬间', '爱运动，也爱躺着，很矛盾吧哈哈'],
  work: ['普通上班族，朝九晚五', '还在读书，最近有点忙', '做设计相关的工作，你呢？', '刚下班，累得只想躺着'],
  food: ['刚吃过啦，你呢，吃了吗？', '还没吃，突然有点饿，你推荐点什么？', '随便对付了一口，晚上不想吃太撑'],
  sleep: ['还没呢，夜猫子体质哈哈', '快了，聊会儿就去睡', '我一般一点左右睡，你是不是也熬夜？'],
  doing: ['刚洗完澡，正躺着刷手机呢', '在发呆，想找个人说说话', '刚忙完手头的事，你呢？'],
  music: ['最近在循环一首很安静的歌，你呢喜欢听什么？', '我听得很杂，好听的都听', '最近单曲循环《难却》，你呢？'],
  movie: ['最近在追一部老剧，越看越上头', '我不怎么看新剧，喜欢重温经典', '你有推荐的吗？我剧荒了'],
  game: ['我不太玩游戏，手残哈哈', '偶尔玩玩休闲小游戏，你呢？', '游戏我不太懂，你玩什么呀？'],
  name: ['名字不重要啦，匿名聊天不就是为了这个嘛', '就叫我现在的昵称好啦', '你叫我「她」就行啦'],
  mood: ['抱抱你，会好起来的', '我懂那种感觉，说出来会好一点', '别难过啦，跟我说说发生什么了？', '压力大的时候就深呼吸，你已经很努力了'],
  praise: ['谢谢你呀，你也很会聊天', '被夸得有点不好意思了～', '你这么说我要飘了哈哈'],
  contact: ['联系方式先不给啦，匿名聊天更安全～', '加微信就算啦，在这儿聊也挺好的', '我们就在这儿聊吧，更自在～'],
  photo: ['照片呀……我有点害羞，先聊熟了再说', '我不太习惯发照片，聊得来比较重要', '等我们熟悉一点再看好不好'],
  voicevideo: ['我现在不方便语音呢，打字聊吧', '晚点环境安静了再语音好不好', '文字聊天更放松，先这样聊着'],
  meet: ['见面还是太快啦，先多了解了解', '先在网上聊熟吧，见面的事以后再说', '我不太敢随便见面呢，抱歉啦'],
  adult: ['这么直接呀……不过我喜欢坦诚的人', '在这里说这些，突然有点害羞了', '你是个很有趣的人，想多了解你一点', '夜深了，说点大胆的也没关系，但我有分寸哦'],
  bye: ['晚安，早点休息呀 🌙', '下次再聊，拜拜～', '和你聊天很开心，再见啦'],
  fallback: ['你继续说，我听着呢～', '嗯嗯，然后呢？', '我懂你的意思，还有呢？', '说说你最近过得怎么样呀？', '你喜欢什么样的天气？', '最近单曲循环的歌是什么？', '深夜的时候，你最容易想起什么？', '今天有没有什么开心的小事？', '我刚刚在发呆，你呢在干嘛？'],
};

function botReply(text, topic) {
  const t = String(text || '').trim().toLowerCase();
  const has = (...ks) => ks.some((k) => t.includes(k));
  // 告别优先
  if (has('再见', '拜拜', '拜', '回聊', '下次', '走啦', '下了', '88', 'bye', '晚安', '睡了', '去睡')) return pick(BOT_REPLIES.bye);
  // 身份质疑（真人吗/机器人吗）——自然否认
  if (has('机器人', '人工智能', '不是真人', '假人', '程序', '脚本', '虚拟', '你是不是真人', '真人吗', '真人么', '你是真的吗', '是ai吗', '是ai么')) return pick(BOT_REPLIES.bot);
  // 男女
  if (has('你是男', '你是女', '男的', '女的', '男生', '女生', '是男的', '是女的', '男的吗', '女的吗')) return pick(BOT_REPLIES.gender);
  // 问候
  if (has('你好', '您好', '嗨', '哈喽', 'hello', 'hi', '在吗', '在么', '晚上好', '早上好', '下午好', 'hey', '早', '来了')) return pick(BOT_REPLIES.greet);
  // 吃了吗
  if (has('吃了吗', '吃了没', '吃饭', '吃了什么', '吃什么', '晚饭', '宵夜', '夜宵', '饿')) return pick(BOT_REPLIES.food);
  // 睡了吗
  if (has('睡了吗', '睡了没', '几点睡', '还不睡', '熬夜', '睡不着', '困')) return pick(BOT_REPLIES.sleep);
  // 在干嘛
  if (has('在干嘛', '在干什么', '在做什么', '干嘛呢', '干什么呢', '做什么呢', '现在干嘛', '忙什么')) return pick(BOT_REPLIES.doing);
  // 地区
  if (has('哪里', '哪的', '哪人', '城市', '地区', '坐标', '哪儿', '哪个省', '哪里人', '在哪个', '什么城市')) return pick(BOT_REPLIES.where);
  // 年龄
  if (has('多大', '几岁', '年龄', '年纪', '多大了', '岁数')) return pick(BOT_REPLIES.age);
  // 身高体重长相
  if (has('身高', '体重', '多重', '多高', '长什么样', '长相', '漂亮吗', '好看吗', '身材')) return pick(BOT_REPLIES.body);
  // 星座
  if (has('星座', '什么座', '狮子', '水瓶', '双鱼', '白羊', '金牛', '双子', '巨蟹', '处女', '天秤', '天蝎', '射手', '摩羯')) return pick(BOT_REPLIES.zodiac);
  // 前任
  if (has('前任', '前女友', '前男友', 'ex', '分手', '分了')) return pick(BOT_REPLIES.ex);
  // 喜欢类型
  if (has('喜欢什么', '喜欢哪种', '喜欢什么样', '喜欢啥', '理想型', '择偶', '什么类型')) return pick(BOT_REPLIES.type);
  // 感情状态
  if (has('单身', '对象', '男朋友', '女朋友', '恋爱', '感情', '结婚', '脱单', '有对象', '处对象')) return pick(BOT_REPLIES.love);
  // 听歌/音乐
  if (has('听什么歌', '听歌', '音乐', '单曲循环', '歌单', '唱歌', '什么歌')) return pick(BOT_REPLIES.music);
  // 追剧/电影
  if (has('追剧', '看剧', '电视剧', '电影', '剧荒', '什么剧', '看什么')) return pick(BOT_REPLIES.movie);
  // 游戏
  if (has('游戏', '打游戏', '王者', '吃鸡', '原神', '开黑', '网游', '手游')) return pick(BOT_REPLIES.game);
  // 加联系方式
  if (has('加微信', '微信', '加个v', '加个微信', '加qq', 'qq号', '联系方式', '电话', '手机号', '加好友')) return pick(BOT_REPLIES.contact);
  // 换照片
  if (has('发照片', '看照片', '换照片', '爆照', '自拍', '照片给我', '看看你')) return pick(BOT_REPLIES.photo);
  // 语音/视频
  if (has('语音', '连麦', '视频', '打电话', '电话', '听听声音', '发语音', '开视频')) return pick(BOT_REPLIES.voicevideo);
  // 见面/约
  if (has('见面', '奔现', '约吗', '约你', '出来', '现实见', '线下')) return pick(BOT_REPLIES.meet);
  // 名字/称呼
  if (has('名字', '叫什么', '怎么称呼', '称呼', '昵称', '你是谁', '贵姓')) return pick(BOT_REPLIES.name);
  // 情绪安慰
  if (has('难过', '伤心', '不开心', 'emo', '烦', '累', '压力', '委屈', '哭', '低落', '郁闷', '崩溃')) return pick(BOT_REPLIES.mood);
  // 夸赞
  if (has('好看', '漂亮', '可爱', '美', '温柔', '声音好听', '声音')) return pick(BOT_REPLIES.praise);
  // 爱好
  if (has('爱好', '兴趣', '平时', '干嘛', '干什么', '做什么', '工作', '上班', '学生', '职业', '读书', '学习')) return pick(BOT_REPLIES.hobby);
  // 18+ 撩拨（仅成人话题房间触发亲密词汇）
  if (topic === 'adult' && has('想', '喜欢', '爱', '亲', '抱', '约', '撩', '色', '吻')) return pick(BOT_REPLIES.adult);
  return pick(BOT_REPLIES.fallback);
}

function botGreeting(topic) {
  if (topic === 'adult') return pick(['嗨，这么晚还来 18+ 区呀～', '欢迎来成人话题区，想聊点什么？', '夜猫子，我们是一类人呢']);
  return pick(BOT_REPLIES.greet);
}

// 等待超时后接入陪聊机器人
function matchBot(socket) {
  const me = waiting.get(socket.id);
  if (!me) return;
  waiting.delete(socket.id);
  clearBotTimer(socket.id);
  const roomId = crypto.randomBytes(8).toString('hex');
  const token = crypto.randomBytes(16).toString('hex');
  const aNick = randomNickname();
  const bNick = randomBotNick();
  const scope = { normal: '普通聊天，不希望涉及成人话题', random: '随缘聊天，成人话题需双方同意', adult: '成人话题（18+）' }[me.topic];
  const voiceEnabled = true;
  const room = { a: socket.id, b: null, topic: me.topic, aNick, bNick, token, voiceEnabled, isBot: true, botId: crypto.randomBytes(4).toString('hex'), createdAt: Date.now() };
  rooms.set(roomId, room);
  socketToRoom.set(socket.id, roomId);
  socket.emit('matched', { roomId, token, peerNickname: bNick, scope, voiceEnabled, isBot: true });
  // 机器人延迟开场白
  setTimeout(() => {
    if (socket.connected && socketToRoom.get(socket.id) === roomId) {
      socket.emit('message', { roomId, nickname: bNick, text: botGreeting(me.topic) });
    }
  }, 800);
}

function scheduleBot(socket) {
  const timer = setTimeout(() => { if (waiting.has(socket.id)) matchBot(socket); }, BOT_TIMEOUT);
  botTimeout.set(socket.id, timer);
}
function clearBotTimer(socketId) {
  const t = botTimeout.get(socketId);
  if (t) { clearTimeout(t); botTimeout.delete(socketId); }
}

// 机器人回复（延迟模拟打字）
function botRespond(socket, room, text) {
  const reply = botReply(text, room.topic);
  const delay = 700 + Math.random() * 1100;
  const roomId = socketToRoom.get(socket.id);
  setTimeout(() => {
    if (!socket.connected) return;
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.emit('message', { roomId, nickname: room.bNick, text: reply });
  }, delay);
}

// ==================== 群聊大厅 ====================
// 每个话题一个固定群，群内多人实时广播；配一个常驻机器人营造人气、兜底回复
const GROUP_TOPICS = {
  normal: '浅浅闲聊',
  random: '随缘夜话',
  adult: '成人话题 18+',
};
const GROUP_MAX = 12;
const groups = new Map(); // topic -> { topic, members: Map<socketId, {nickname, anonId}>, botNick, botTimer }
const socketToGroup = new Map(); // socketId -> topic

function getGroup(topic) {
  let g = groups.get(topic);
  if (!g) {
    g = { topic, members: new Map(), botNick: randomBotNick(), botTimer: null };
    groups.set(topic, g);
  }
  return g;
}
function groupCount(topic) {
  const g = groups.get(topic);
  return g ? g.members.size + 1 : 1; // +1 群内机器人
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
function scheduleGroupBot(topic) {
  const g = groups.get(topic);
  if (!g) return;
  clearTimeout(g.botTimer);
  // 群里有真人时，机器人偶尔冒泡说话，避免冷场
  g.botTimer = setTimeout(() => {
    const cur = groups.get(topic);
    if (!cur || cur.members.size === 0) return;
    const lines = [
      '大家今晚都在聊什么呀～',
      '潜水好久了，来冒个泡 🌙',
      '有没有想聊的话题，我起个头？',
      '深夜还醒着的小伙伴，举个手～',
    ];
    groupEmit(topic, 'group_message', { topic, nickname: cur.botNick, text: pick(lines), bot: true });
    scheduleGroupBot(topic);
  }, 28000 + Math.random() * 22000);
}
function groupBotReply(topic, text) {
  const g = groups.get(topic);
  if (!g) return;
  const reply = botReply(text, topic);
  const delay = 700 + Math.random() * 1200;
  setTimeout(() => {
    const cur = groups.get(topic);
    if (!cur || cur.members.size === 0) return;
    groupEmit(topic, 'group_message', { topic, nickname: cur.botNick, text: reply, bot: true });
  }, delay);
}
function leaveGroup(socketId) {
  const topic = socketToGroup.get(socketId);
  if (!topic) return;
  socketToGroup.delete(socketId);
  const g = groups.get(topic);
  if (!g) return;
  const info = g.members.get(socketId);
  g.members.delete(socketId);
  if (g.members.size === 0) clearTimeout(g.botTimer);
  else if (info) broadcastGroupSystem(topic, info.nickname + ' 离开了群聊');
  broadcastGroupCount(topic);
}

function leaveRoom(socketId, notify = true) {
  const room = roomOf(socketId);
  if (!room) return;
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
    scheduleBot(socket);
    socket.emit('queued');
    tryMatch(socket);
  });

  socket.on('next_match', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    leaveRoom(socket.id, true);
    leaveGroup(socket.id);
    const topic = payload && payload.topic ? payload.topic : 'random';
    waiting.set(socket.id, { anonId: anonId || socket.id, topic, ts: Date.now() });
    scheduleBot(socket);
    socket.emit('queued');
    tryMatch(socket);
  });

  socket.on('chat_message', (data, ack) => {
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false, message: '消息为空' });
    if (room.isBot) { ack && ack({ ok: true }); botRespond(socket, room, text); return; }
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = room.a === socket.id ? room.aNick : room.bNick;
    if (peer) peer.emit('message', { roomId: socketToRoom.get(socket.id), nickname, text, sourceLanguage: data.sourceLanguage || 'zh' });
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

  // ---------- 群聊大厅 ----------
  socket.on('join_group', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const topic = GROUP_TOPICS[payload && payload.topic] ? payload.topic : 'random';
    const g = getGroup(topic);
    // 离开一对一房间/排队，避免串台
    waiting.delete(socket.id);
    clearBotTimer(socket.id);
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
    scheduleGroupBot(topic);
  });

  socket.on('group_message', (data, ack) => {
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false });
    const nickname = g.members.get(socket.id).nickname;
    groupEmit(topic, 'group_message', { topic, nickname, text }, socket.id);
    ack && ack({ ok: true });
    groupBotReply(topic, text);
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
    socketToRoom.set(socket.id, roomId);
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const peerNickname = room.a === socket.id ? room.bNick : room.aNick;
    const scope = { normal: '普通聊天', random: '随缘聊天', adult: '成人话题（18+）' }[room.topic] || '随缘聊天';
    ack && ack({ ok: true, roomId, token: room.token, peerNickname, scope, voiceEnabled: !!room.voiceEnabled, online: room.isBot ? true : !!peer, isBot: !!room.isBot });
    if (peer) peer.emit('presence', { roomId, online: true });
  });

  socket.on('keepalive', () => {});

  socket.on('disconnect', () => {
    waiting.delete(socket.id);
    clearBotTimer(socket.id);
    leaveRoom(socket.id, true);
    leaveGroup(socket.id);
    socketToAnon.delete(socket.id);
    broadcastOnline();
  });
});

server.listen(PORT, () => {
  console.log(`指茉 zhimo running on port ${PORT}`);
});
