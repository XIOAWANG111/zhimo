const $ = (id) => document.getElementById(id);

// ==================== 语音验证 ====================
const VOICE_TARGET = '我已年满18周岁，是喜欢女性的女性；我同意遵守社区规则，并已阅读隐私说明';
const VOICE_TARGET_NORM = normalize(VOICE_TARGET);

function normalize(s) {
  return (s || '').replace(/[\s，。；、！？,.!?;:：""''“”‘’()（）]/g, '').toLowerCase();
}
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[m][n];
}
function similarity(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  return 1 - levenshtein(a, b) / Math.max(m, n);
}

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let voicePassed = false;

// ---------- 声纹基频（F0）采集：YIN 算法 ----------
// 成年女性基频约 165–255Hz，成年男性约 85–155Hz；取 165Hz 为通过线，宁可误拒不可误放
const F0_FEMALE_MIN = 165;
const F0_YIN_THRESHOLD = 0.15;

function yinF0(buf, sampleRate) {
  const N = buf.length;
  const half = Math.floor(N / 2);
  const minLag = Math.floor(sampleRate / 300); // 上限 300Hz
  const maxLag = Math.min(Math.floor(sampleRate / 75), half - 1); // 下限 75Hz
  if (maxLag <= minLag) return null;
  let rms = 0;
  for (let i = 0; i < N; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / N);
  if (rms < 0.015) return null; // 静音帧

  const diff = new Float32Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let s = 0;
    for (let j = 0; j < half; j++) { const d = buf[j] - buf[j + tau]; s += d * d; }
    diff[tau] = s;
  }
  const cmnd = new Float32Array(maxLag + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    running += diff[tau];
    cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
  }
  let tauEst = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmnd[tau] < F0_YIN_THRESHOLD) {
      while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) tau++;
      tauEst = tau;
      break;
    }
  }
  if (tauEst === -1) return null;
  const s0 = cmnd[tauEst - 1], s1 = cmnd[tauEst], s2 = cmnd[tauEst + 1] ?? s1;
  const denom = 2 * (2 * s1 - s2 - s0);
  const delta = denom !== 0 ? (s2 - s0) / denom : 0;
  const f0 = sampleRate / (tauEst + delta);
  return (f0 >= 75 && f0 <= 300) ? f0 : null;
}

let pitchCtx = null, pitchStream = null, pitchTimer = null, pitchSamples = [], audioRecorder = null, audioChunks = [];

async function startPitchCapture() {
  pitchStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  pitchCtx = new (window.AudioContext || window.webkitAudioContext)();
  const src = pitchCtx.createMediaStreamSource(pitchStream);
  const analyser = pitchCtx.createAnalyser();
  analyser.fftSize = 2048;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  pitchSamples = [];
  pitchTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const f0 = yinF0(buf, pitchCtx.sampleRate);
    if (f0) pitchSamples.push(f0);
  }, 40);
  // 录一份音频证据供后台复核
  audioChunks = [];
  try {
    audioRecorder = new MediaRecorder(pitchStream);
    audioRecorder.ondataavailable = (e) => { if (e.data && e.data.size) audioChunks.push(e.data); };
    audioRecorder.start();
  } catch { audioRecorder = null; }
}

function stopPitchCapture() {
  clearInterval(pitchTimer); pitchTimer = null;
  if (audioRecorder && audioRecorder.state !== 'inactive') audioRecorder.stop();
  if (pitchStream) { pitchStream.getTracks().forEach((t) => t.stop()); pitchStream = null; }
  if (pitchCtx) { pitchCtx.close().catch(() => {}); pitchCtx = null; }
}

function summarizePitch(samples) {
  if (samples.length < 8) return { ok: false, f0: 0, frames: samples.length, reason: '有效发声帧太少，请靠近麦克风清晰朗读' };
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const lowRatio = samples.filter((x) => x < 150).length / samples.length;
  const pass = median >= F0_FEMALE_MIN && lowRatio < 0.25;
  return { ok: pass, f0: Math.round(median), frames: samples.length, lowRatio: Number(lowRatio.toFixed(2)), reason: pass ? '' : '声纹音高判定未通过（疑似男声或发声异常）' };
}

async function uploadVoiceAudio() {
  if (!audioChunks.length) return;
  const blob = new Blob(audioChunks, { type: audioChunks[0].type || 'audio/webm' });
  const fd = new FormData();
  fd.append('audio', blob, 'voice.webm');
  try { await fetch('/api/verify/voice-audio', { method: 'POST', body: fd }); } catch {}
}

async function voiceRecognize() {
  if (!SR) {
    $('voiceStatus').textContent = '当前浏览器不支持语音识别，请使用 Chrome / Edge 并允许麦克风后重试。';
    return;
  }
  $('voiceStatus').textContent = '正在采集声纹并聆听，请一次性完整朗读…';
  $('voiceStart').disabled = true;
  $('voiceStart').textContent = '请朗读…';
  $('voiceResult').innerHTML = '';

  try { await startPitchCapture(); }
  catch (e) {
    $('voiceStatus').textContent = '麦克风被拒绝或无法访问，请允许麦克风权限后重试。';
    resetVoiceBtn();
    return;
  }

  const rec = new SR();
  rec.lang = 'zh-CN';
  rec.interimResults = true;
  rec.continuous = false;
  let finalText = '', running = false;

  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += t; else interim += t;
    }
    $('voiceResult').innerHTML = `<div class="heard">已识别：${(finalText + interim) || '…'}</div>`;
  };
  rec.onerror = (e) => {
    if (running) return;
    running = true;
    stopPitchCapture();
    $('voiceStatus').textContent = e.error === 'no-speech' ? '未听到声音，请靠近麦克风重试。' : '识别出错：' + e.error;
    resetVoiceBtn();
  };
  rec.onend = async () => {
    if (voicePassed || running) return;
    running = true;
    stopPitchCapture();
    const pitch = summarizePitch(pitchSamples);
    const norm = normalize(finalText);
    const sim = similarity(norm, VOICE_TARGET_NORM);
    const hasFemale = norm.includes('女性');
    const hasKey = norm.includes('隐私') || norm.includes('社区');
    const textOk = sim >= 0.55 && hasFemale && hasKey;
    const detail = `声纹基频 ${pitch.f0 || '—'} Hz（女声线 ≥${F0_FEMALE_MIN}Hz，有效帧 ${pitch.frames}）· 朗读相似度 ${Math.round(sim * 100)}%`;

    if (pitch.ok && textOk) {
      await uploadVoiceAudio();
      onVoicePass(pitch);
    } else {
      const why = !pitch.ok ? pitch.reason : '朗读内容不符，请完整清晰朗读指定文字。';
      $('voiceResult').innerHTML += `<div class="bad">${why}</div><div class="heard">${detail}</div>`;
      $('voiceStatus').textContent = '未通过，请重新朗读。';
      resetVoiceBtn();
      $('voiceRetry').hidden = false;
    }
  };
  rec.start();
}

function resetVoiceBtn() {
  $('voiceStart').disabled = false;
  $('voiceStart').textContent = '开始朗读';
}

async function onVoicePass(pitch) {
  voicePassed = true;
  $('voiceResult').innerHTML = `<div class="ok">✓ 语音与声纹验证通过（基频 ${pitch.f0} Hz）</div>`;
  $('voiceStatus').textContent = '语音验证通过。';
  $('voiceStart').hidden = true;
  $('voiceRetry').hidden = true;
  try {
    await fetch('/api/verify/voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'speech+pitch', f0: pitch.f0, frames: pitch.frames, lowRatio: pitch.lowRatio }),
    });
  } catch {}
  showStep('stepHand');
  setTimeout(() => window.HandVerify && window.HandVerify.prepare(), 100);
}

$('voiceStart').onclick = voiceRecognize;
$('voiceRetry').onclick = voiceRecognize;

// ==================== 流程编排 ====================
function showStep(id) {
  ['stepVoice', 'stepHand', 'stepDone'].forEach((x) => $(x).classList.toggle('hidden', x !== id));
  const order = ['stepVoice', 'stepHand', 'stepDone'];
  const idx = order.indexOf(id);
  document.querySelectorAll('#gateSteps .step-pill').forEach((p) => {
    const i = order.indexOf(p.dataset.step);
    p.classList.toggle('active', i === idx);
    p.classList.toggle('done', i < idx);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// 手部活体完成后由 hand.js 调用
window.handVerified = async function () {
  try {
    await fetch('/api/verify/hand-complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  } catch {}
  showStep('stepDone');
};

$('enterBtn').onclick = () => {
  $('gate').classList.add('hidden');
  $('main').classList.remove('hidden');
  const s = getSocket();
  if (!s.connected) s.connect();
  window.scrollTo({ top: 0 });
};

// ==================== 测试入口 ====================
async function initTestEntry() {
  try {
    const cfg = await (await fetch('/api/config')).json();
    if (cfg.testEnabled) $('testEntry').classList.remove('hidden');
  } catch {}
  // 若当前浏览器已通过验证（含测试账号），直接跳到完成页
  try {
    const s = await (await fetch('/api/verify/status', { cache: 'no-store' })).json();
    if (s.voice && s.hand && !s.banned) {
      $('voiceStart').hidden = true;
      $('doneText').textContent = s.isTest
        ? '当前为测试账号，已跳过验证。进入匹配后可测试聊天功能。'
        : '你已完成验证，可直接进入匹配。';
      showStep('stepDone');
    }
  } catch {}
}
$('testToggle').onclick = () => $('testBox').classList.toggle('hidden');
$('testActivate').onclick = async () => {
  const code = $('testCode').value.trim();
  const msg = $('testMsg');
  if (!code) { msg.textContent = '请输入测试口令。'; return; }
  try {
    const res = await fetch('/api/test/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const d = await res.json();
    if (!res.ok || !d.ok) { msg.textContent = d.error || '激活失败。'; return; }
    voicePassed = true;
    $('voiceStart').hidden = true;
    $('doneText').textContent = '测试账号已激活，已跳过语音与手部验证。进入匹配后可测试聊天功能。';
    showStep('stepDone');
  } catch { msg.textContent = '网络错误，请重试。'; }
};
initTestEntry();

// ==================== 聊天 ====================
let socket = null, matched = false, queued = false, waitTimer = null, waitStartedAt = 0;
let session = null, reconnecting = false, watchdog, retryLimit;
let groupMode = false, groupTopic = 'random', groupCount = 1, groupNick = '';

function modal(t, m) {
  $('modalTitle').textContent = t;
  $('modalText').textContent = m;
  $('modal').classList.remove('hidden');
}
$('modalClose').onclick = () => $('modal').classList.add('hidden');

function startWaitTimer() { stopWaitTimer(); waitStartedAt = Date.now(); const tick = () => { $('waitTime').textContent = `已等待 ${Math.floor((Date.now() - waitStartedAt) / 1000)} 秒`; }; tick(); waitTimer = setInterval(tick, 1000); }
function stopWaitTimer() { if (waitTimer) clearInterval(waitTimer); waitTimer = null; }

function show(id) {
  ['setup', 'matching', 'chat'].forEach((x) => $(x).classList.toggle('hidden', x !== id));
  document.body.classList.toggle('chatting', id === 'chat');
}

function updatePresence() {
  if (groupMode) {
    const ok = socket && socket.connected;
    $('nickname').textContent = '群聊大厅 · ' + (groupTopic === 'adult' ? '成人话题 18+' : groupTopic === 'normal' ? '浅浅闲聊' : '随缘夜话');
    $('presence').textContent = ok ? ('群内 ' + Math.max(1, groupCount) + ' 人在线') : '正在重连…';
    $('presence').classList.remove('away');
    $('send').disabled = !ok;
    $('voiceBtn').disabled = !ok;
    return;
  }
  const ready = socket && socket.connected && !reconnecting;
  const online = session && (session.isBot || session.online); // 机器人房间永不算掉线
  $('presence').textContent = !ready ? '本机连接中断，正在重连…' : (online ? '对方在线' : '对方暂时离线，等待重连…');
  $('presence').classList.toggle('away', !ready || !online);
  const can = ready && online;
  $('send').disabled = !can;
  $('voiceBtn').disabled = !can;
  $('next').disabled = $('block').disabled = !ready;
}

function finish(reason) {
  clearTimeout(watchdog); clearTimeout(retryLimit);
  stopVoiceRecord(); closePhotoViewer();
  if (groupMode && socket && socket.connected) socket.emit('leave_group');
  session = null; matched = queued = reconnecting = false; groupMode = false;
  $('voiceBtn').classList.add('hidden');
  $('next').classList.remove('hidden'); $('end').classList.remove('hidden');
  $('report').classList.remove('hidden'); $('block').classList.remove('hidden');
  $('leaveGroup').classList.add('hidden');
  stopWaitTimer();
  $('messages').replaceChildren(); $('message').value = '';
  $('report').disabled = false;
  show('setup');
  if (reason) modal('聊天已结束', reason);
}

function watch() {
  clearTimeout(watchdog);
  // 仅用于排队等待时的提示；真正的断线交给 socket.io 的 disconnect/重连机制处理
  watchdog = setTimeout(() => {
    if (queued && !matched) {
      $('statusText').textContent = '连接可能不稳，请稍候…';
    }
  }, 20000);
}

function payload() {
  return { topic: document.querySelector('input[name="topic"]:checked').value };
}

function getSocket() {
  if (socket) return socket;
  socket = io({ autoConnect: false, tryAllTransports: true, transports: ['websocket', 'polling'], timeout: 10000, reconnectionDelayMax: 3000 });
  socket.on('connect', () => {
    if (matched && session) {
      const previous = session, connection = socket.id;
      socket.timeout(10000).emit('resume_chat', { roomId: session.roomId, token: session.token }, (err, result) => {
        if (!socket.connected || connection !== socket.id || session !== previous) return;
        if (err || !result) { finish('原会话已结束或无法恢复，请重新匹配。'); socket.disconnect(); return; }
        session = result; reconnecting = false; watch(); updatePresence();
      });
    } else if (queued) { socket.emit('join_queue', payload()); watch(); }
  });
  socket.on('connect_error', () => watch());
  socket.on('disconnect', (reason) => { if (reason === 'io server disconnect' && (queued || matched)) finish('连接已断开，请重新匹配。'); });
  socket.on('online_count', (data) => {
    const el = $('onlineCount');
    if (el && data && typeof data.online === 'number') el.textContent = data.online;
  });
  socket.on('queued', () => { if (!queued) return; reconnecting = false; watch(); $('statusText').textContent = '正在寻找在线用户…'; });
  socket.on('matched', (data) => {
    if (!queued) { socket.emit('end_chat', { roomId: data.roomId }); return; }
    session = data; session.online = true; queued = false; matched = true; reconnecting = false; stopWaitTimer();
    $('nickname').textContent = data.peerNickname || '匿名用户';
    $('chatScope').textContent = data.scope || '匿名夜话';
    $('voiceBtn').classList.toggle('hidden', !data.voiceEnabled);
    $('messages').replaceChildren(); $('message').value = '';
    addMessage('系统', data.scope, false, true);
    showIcebreaker();
    show('chat'); updatePresence(); watch();
  });
  socket.on('message', (data, ack) => {
    if (!matched || session.roomId !== data.roomId) return ack(false);
    addMessage(data.nickname, data.text, false);
    if (session) { session.online = true; updatePresence(); }
    watch();
    ack(true);
  });
  socket.on('voice', (data, ack) => {
    if (!matched || session.roomId !== data.roomId) return ack(false);
    addVoice(data.data, data.nickname, data.duration, false);
    if (session) { session.online = true; updatePresence(); }
    watch();
    ack(true);
  });
  socket.on('photo', (data, ack) => {
    if (!matched || session.roomId !== data.roomId) return ack(false);
    addPhoto(data.data, data.nickname, false, data.ttl);
    if (session) { session.online = true; updatePresence(); }
    watch();
    ack(true);
  });
  socket.on('ended', (data) => { if (data.roomId === session.roomId) finish(data.reason); });
  socket.on('presence', (data) => { if (session && !session.isBot && session.roomId === data.roomId) { session.online = data.online; updatePresence(); } });
  socket.on('error_message', (data) => {
    finish();
    if (data && data.code === 'gate') {
      // 服务端验证记录失效（如 Render 重启清空数据）：回到验证门，给用户验证入口/测试入口
      $('gate').classList.remove('hidden');
      $('main').classList.add('hidden');
      voicePassed = false;
      $('voiceStart').hidden = false;
      $('voiceRetry').hidden = true;
      initTestEntry();
      modal('需要重新验证', data.message);
    } else {
      modal('提示', data.message);
    }
  });

  // ---------- 群聊事件 ----------
  socket.on('group_count', (data) => {
    if (groupMode && data.topic === groupTopic) { groupCount = data.count; updatePresence(); }
  });
  socket.on('group_system', (data) => {
    if (groupMode && data.topic === groupTopic) addMessage('系统', data.text, false, true);
  });
  socket.on('group_message', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addMessage(data.nickname, data.text, false);
    updatePresence();
  });
  socket.on('group_photo', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addPhoto(data.data, data.nickname, false, data.ttl);
  });
  socket.on('group_voice', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addVoice(data.data, data.nickname, data.duration, false);
  });
  return socket;
}

function joinGroup() {
  const s = getSocket(), topic = payload().topic;
  finish(); queued = false; groupMode = true; groupTopic = topic; groupCount = 1;
  $('nickname').textContent = '群聊大厅 · ' + { normal: '浅浅闲聊', random: '随缘夜话', adult: '成人话题 18+' }[topic];
  $('chatScope').textContent = '群聊';
  $('messages').replaceChildren(); $('message').value = '';
  $('voiceBtn').classList.remove('hidden');
  $('next').classList.add('hidden'); $('end').classList.add('hidden');
  $('report').classList.add('hidden'); $('block').classList.add('hidden');
  $('leaveGroup').classList.remove('hidden');
  addMessage('系统', '正在进入群聊大厅…', false, true);
  show('chat');
  const doJoin = () => s.timeout(10000).emit('join_group', { topic }, (err, res) => {
    if (!groupMode) return;
    if (err || !res || !res.ok) { modal('无法进入群聊', (res && res.message) || '连接失败，请重试。'); finish(); return; }
    groupNick = res.nickname; groupCount = res.count;
    $('messages').replaceChildren();
    addMessage('系统', '你已进入「' + res.scope + '」群聊，你是 ' + res.nickname + '。照片点击后可见，10 秒后焚毁。', false, true);
    showIcebreaker(); updatePresence();
  });
  if (s.connected) doJoin(); else { s.connect(); s.once('connect', doJoin); }
}
$('groupBtn').onclick = joinGroup;
$('leaveGroup').onclick = () => { finish(); };

function begin(next = false) {
  const s = getSocket(), roomId = session && session.roomId;
  finish(); queued = true; show('matching'); startWaitTimer();
  $('statusText').textContent = '正在连接聊天服务…';
  watch();
  if (s.connected) s.emit(next ? 'next_match' : 'join_queue', { ...payload(), roomId });
  else s.connect();
}

$('start').onclick = () => begin();
$('cancel').onclick = () => { finish(); if (socket) socket.disconnect(); };

function scrollChat() {
  const m = $('messages');
  if (m) m.scrollTop = m.scrollHeight;
}

function addMessage(nickname, text, me, sys) {
  const b = document.createElement('div');
  b.className = 'bubble' + (sys ? ' sys' : (me ? ' me' : ''));
  b.textContent = sys ? text : (me ? text : (nickname + '：' + text));
  $('messages').append(b);
  scrollChat();
  return b;
}
function addVoice(data, nickname, duration, me) {
  const b = document.createElement('div');
  b.className = 'bubble voice-msg' + (me ? ' me' : '');
  if (!me) {
    const label = document.createElement('div');
    label.className = 'vlabel';
    label.textContent = nickname + ' 发来一段语音';
    b.append(label);
  }
  const audio = document.createElement('audio');
  audio.controls = true;
  audio.src = data;
  b.append(audio);
  $('messages').append(b);
  scrollChat();
  return b;
}
let photoViewerSrc = null; // 当前全屏预览的照片 src，焚毁时同步销毁
let burnTimer = null;      // 点击查看后启动的焚毁计时器
function addPhoto(data, nickname, me, ttl) {
  const b = document.createElement('div');
  b.className = 'bubble photo-msg' + (me ? ' me' : '');
  if (!me) {
    const label = document.createElement('div');
    label.className = 'vlabel';
    label.textContent = nickname + ' 发来一张照片';
    b.append(label);
  }
  // 点击前不加载真实图片：用遮罩占位块，完全看不到照片内容
  let cachedData = data;
  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'photo-locked';
  thumb.dataset.burned = '';
  thumb.innerHTML = '<span class="photo-lock-ico">🔒</span><span class="photo-lock-txt">点击查看照片</span>';
  const badge = document.createElement('span');
  badge.className = 'burn-badge';
  badge.textContent = '👆 点击查看';
  b.style.position = 'relative';
  thumb.onclick = () => {
    if (thumb.dataset.burned === '1' || !cachedData || photoViewerSrc === cachedData) return;
    openPhotoViewer(cachedData, thumb, badge, () => { cachedData = null; });
  };
  b.append(badge);
  b.append(thumb);
  $('messages').append(b);
  scrollChat();
  return b;
}

function openPhotoViewer(data, thumb, badge, onBurn) {
  photoViewerSrc = data;
  $('pvImg').src = data;
  $('photoViewer').classList.remove('hidden');
  // 点开后才开始 10 秒阅后即焚，到点销毁占位块并关闭大图
  clearInterval(burnTimer);
  let left = 10;
  if (badge) badge.textContent = '10s';
  burnTimer = setInterval(() => {
    left--;
    if (left <= 0) {
      clearInterval(burnTimer); burnTimer = null;
      if (thumb) { thumb.dataset.burned = '1'; thumb.classList.add('burned'); thumb.innerHTML = '🕯 已焚毁'; }
      if (badge) badge.textContent = '🕯 已焚毁';
      if (onBurn) onBurn();
      closePhotoViewer();
    } else if (badge) {
      badge.textContent = left + 's';
    }
  }, 1000);
}
function closePhotoViewer() {
  photoViewerSrc = null;
  $('pvImg').removeAttribute('src');
  $('photoViewer').classList.add('hidden');
}
$('pvClose').onclick = closePhotoViewer;
$('photoViewer').onclick = (e) => { if (e.target === $('photoViewer') || e.target === $('pvImg')) closePhotoViewer(); };

// ---------- 语音消息录制（含推特/内置浏览器兼容） ----------
let voiceRec = null, voiceChunks = [], voiceStartedAt = 0, voiceStream = null;
let wavCtx = null, wavProc = null, wavPcm = [], wavGain = null;
let voiceStarting = false, voicePendingStop = false, voiceLevelCtx = null, voicePeak = 0;
const VOICE_MAX_SEC = 60;
const MIC_TIMEOUT_MS = 8000;

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('mic timeout'), { name: 'TimeoutError' })), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

// WAV 降级：某些 WebView 有麦克风但无 MediaRecorder，直接用 AudioContext 采 PCM 编码 WAV
function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const s = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  s(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); s(8, 'WAVE');
  s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); o += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// 多组约束依次尝试，兼容对 audio constraints 挑剔的 WebView
async function getMicStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
  const tries = [{ audio: true }, { audio: { echoCancellation: true, noiseSuppression: true } }, { audio: {} }];
  for (const c of tries) {
    try { return await withTimeout(navigator.mediaDevices.getUserMedia(c), MIC_TIMEOUT_MS); }
    catch (e) { if (e && (e.name === 'NotAllowedError' || e.name === 'TimeoutError')) throw e; }
  }
  return null;
}

async function startVoiceRecord() {
  if (voiceRec && voiceRec.state === 'recording') return;
  if (wavProc || voiceStarting) return;
  if (!canSend()) { modal('提示', '对方暂时离线，请稍后再试。'); return; }
  voiceStarting = true;
  voicePendingStop = false;
  voiceStartedAt = 0;
  voicePeak = 0;
  // 不再因"内置浏览器"提前劝退，直接尝试拿麦克风（带超时，防卡死）
  let stream;
  try { stream = await getMicStream(); }
  catch (e) {
    voiceStarting = false;
    if (voicePendingStop) { voicePendingStop = false; return; }
    modal('无法录音', e && e.name === 'NotAllowedError'
      ? '麦克风权限被拒绝。请允许麦克风后重试；若是在推特内打开，可点右上角「···」→「在浏览器打开」再试。'
      : e && e.name === 'TimeoutError'
      ? '麦克风响应超时，这个浏览器可能不支持网页录音。请点右上角「···」→「在浏览器打开」，用 Edge / Chrome / Safari 打开再录。'
      : '无法获取麦克风，请确认允许权限后重试。');
    return;
  }
  voiceStarting = false;
  if (!stream) {
    modal('无法录音', '这个内置浏览器没有向网页开放麦克风（iOS 推特等 App 的系统限制，网页无法强制开启）。请点右上角「···」→「在浏览器打开」，用 Safari / Chrome / Edge 打开即可录音。');
    return;
  }
  // 竞态：等待授权期间用户已经松手 → 立即释放，不进入录音
  if (voicePendingStop) { voicePendingStop = false; stream.getTracks().forEach((t) => t.stop()); return; }

  voiceStream = stream;
  voiceStartedAt = Date.now();
  $('voiceBtn').classList.add('recording');
  $('voiceTip').classList.remove('hidden');
  $('voiceTip').textContent = '正在录音… 松开 🎙 发送';
  const autoStop = setTimeout(() => { if (voiceRec || wavProc) stopVoiceRecord(true); }, VOICE_MAX_SEC * 1000);

  // 音量监测（判断是不是采到了静音，安卓部分浏览器会录出全静音）
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    try {
      voiceLevelCtx = new AC();
      const lvlSrc = voiceLevelCtx.createMediaStreamSource(stream);
      const an = voiceLevelCtx.createAnalyser();
      an.fftSize = 512;
      lvlSrc.connect(an);
      if (voiceLevelCtx.state === 'suspended') voiceLevelCtx.resume().catch(() => {});
      const buf = new Uint8Array(an.fftSize);
      const tick = () => {
        if (!voiceStream) return;
        an.getByteTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) { const d = Math.abs(buf[i] - 128); if (d > voicePeak) voicePeak = d; }
        requestAnimationFrame(tick);
      };
      tick();
    } catch { voiceLevelCtx = null; }
  }

  // 优先 MediaRecorder
  if (window.MediaRecorder) {
    try {
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
      voiceRec = mime ? new MediaRecorder(voiceStream, { mimeType: mime }) : new MediaRecorder(voiceStream);
      voiceChunks = [];
      voiceRec.ondataavailable = (e) => { if (e.data && e.data.size) voiceChunks.push(e.data); };
      voiceRec.onstop = () => { clearTimeout(autoStop); sendVoice(); };
      voiceRec.start();
      return;
    } catch { voiceRec = null; }
  }
  // WAV 降级（无需 MediaRecorder）：必须 resume AudioContext，否则采到全静音
  try {
    wavCtx = new AC();
    if (wavCtx.state === 'suspended') await wavCtx.resume();
    const src = wavCtx.createMediaStreamSource(stream);
    wavProc = wavCtx.createScriptProcessor(4096, 1, 1);
    wavGain = wavCtx.createGain(); wavGain.gain.value = 0; // 静音输出，避免回声/外放
    wavPcm = [];
    const step = Math.max(1, Math.floor(wavCtx.sampleRate / 16000)); // 降采样到 ~16kHz，控制体积
    wavProc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < d.length; i += step) wavPcm.push(d[i]);
    };
    src.connect(wavProc); wavProc.connect(wavGain); wavGain.connect(wavCtx.destination);
    // 若 resume 期间用户已松手，立即停
    if (voicePendingStop) { voicePendingStop = false; stopVoiceRecord(true); }
  } catch {
    clearTimeout(autoStop);
    stopVoiceRecord(false);
    modal('无法录音', '该浏览器无法采集音频，请点右上角「···」→「在浏览器打开」，用 Edge / Chrome / Safari 后重试。');
  }
}

const SILENT_PEAK = 2; // Analyser 字节振幅阈值，低于此视为没采到声音
function stopVoiceRecord(send = false) {
  if (voiceStarting) { voicePendingStop = send; return; } // 还在等麦克风授权，标记松手意图
  const tooQuiet = voicePeak < SILENT_PEAK;
  if (voiceRec && voiceRec.state === 'recording') {
    if (!send) { voiceRec.onstop = null; voiceChunks = []; }
    voiceRec.stop();
  }
  if (wavProc) {
    const pcm = wavPcm.slice();
    const rate = Math.max(8000, Math.min(16000, wavCtx ? wavCtx.sampleRate : 16000));
    try { wavProc.disconnect(); } catch {}
    wavProc = null; wavPcm = [];
    if (wavGain) { try { wavGain.disconnect(); } catch {} wavGain = null; }
    if (wavCtx) { wavCtx.close().catch(() => {}); wavCtx = null; }
    if (send && pcm.length && !tooQuiet) {
      blobToDataURL(encodeWav(pcm, rate)).then((d) => sendVoiceData(d, Math.max(1, Math.round((Date.now() - voiceStartedAt) / 1000))));
    }
  }
  if (voiceLevelCtx) { voiceLevelCtx.close().catch(() => {}); voiceLevelCtx = null; }
  if (voiceStream) { voiceStream.getTracks().forEach((t) => t.stop()); voiceStream = null; }
  voiceRec = null;
  $('voiceBtn').classList.remove('recording');
  $('voiceTip').classList.add('hidden');
  if (send && tooQuiet) {
    modal('没录到声音', '麦克风已连接但没检测到声音。可能是该浏览器录音无声，或麦克风被静音/未授权。建议点右上角「···」→「在浏览器打开」，用 Edge / Chrome / Safari 再试。');
  }
}

async function sendVoice() {
  const tooQuiet = voicePeak < SILENT_PEAK;
  if (!voiceChunks.length) { voiceChunks = []; return; }
  const duration = Math.max(1, Math.round((Date.now() - voiceStartedAt) / 1000));
  const type = voiceChunks[0] && voiceChunks[0].type || 'audio/webm';
  const data = await blobToDataURL(new Blob(voiceChunks, { type }));
  voiceChunks = [];
  if (tooQuiet) {
    modal('没录到声音', '麦克风已连接但没检测到声音。可能是该浏览器录音无声，建议点右上角「···」→「在浏览器打开」，用 Edge / Chrome / Safari 再试。');
    return;
  }
  sendVoiceData(data, duration);
}

function sendVoiceData(data, duration) {
  const bubble = addVoice(data, '我', duration, true);
  const status = document.createElement('small');
  status.className = 'delivery'; status.textContent = '发送中…'; bubble.append(status);
  if (groupMode) {
    if (!socket.connected) { status.textContent = '未送达，请检查连接。'; return; }
    socket.timeout(12000).emit('group_voice', { data, duration }, (err, result) => {
      if (!groupMode) return;
      if (!err && result && result.ok) status.remove();
      else status.textContent = (result && result.message) || '未送达，请检查连接。';
    });
    return;
  }
  if (!session || !matched) return;
  const roomId = session.roomId;
  socket.timeout(12000).emit('chat_voice', { roomId, data, duration }, (err, result) => {
    if (roomId !== session.roomId) return;
    if (!err && result && result.ok) status.remove();
    else status.textContent = (result && result.message) || '未送达，请检查连接。';
  });
}
// 按住说话：按下开始录音，松开发送（兼容 pointer / touch / mouse，适配各类 WebView）
let voiceDownAt = 0;
function voicePressStart(e) {
  if (voiceDownAt) return; // 防止 pointer 与 touch 双触发
  if (e && e.cancelable) e.preventDefault();
  voiceDownAt = Date.now();
  startVoiceRecord();
}
function voicePressEnd() {
  if (!voiceDownAt) return;
  voiceDownAt = 0;
  // 录音太短（<400ms）视为误触，取消不发送
  if (voiceStartedAt && Date.now() - voiceStartedAt < 400) { stopVoiceRecord(false); return; }
  stopVoiceRecord(true);
}
function voicePressCancel() { voiceDownAt = 0; stopVoiceRecord(false); }
const vb = $('voiceBtn');
if (window.PointerEvent) {
  vb.addEventListener('pointerdown', voicePressStart);
  vb.addEventListener('pointerup', voicePressEnd);
  vb.addEventListener('pointercancel', voicePressCancel);
} else {
  vb.addEventListener('touchstart', voicePressStart, { passive: false });
  vb.addEventListener('touchend', voicePressEnd);
  vb.addEventListener('touchcancel', voicePressCancel);
  vb.addEventListener('mousedown', voicePressStart);
  vb.addEventListener('mouseup', voicePressEnd);
}

// ---------- 照片消息 ----------
const photoInput = document.createElement('input');
photoInput.type = 'file';
photoInput.accept = 'image/*';
photoInput.style.display = 'none';
document.body.appendChild(photoInput);
// 发送前压缩照片：最长边 1000px / JPEG 0.72，体积从几 MB 压到 ~100KB，消除传输延迟
function compressImage(file) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onerror = () => resolve(null);
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(fr.result);
      img.onload = () => {
        try {
          const max = 1000;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(c.toDataURL('image/jpeg', 0.72));
        } catch { resolve(fr.result); }
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
photoInput.onchange = async () => {
  const file = photoInput.files && photoInput.files[0];
  photoInput.value = '';
  if (!file) return;
  if (file.size > 12 * 1024 * 1024) { modal('照片过大', '请选择 12MB 以内的图片。'); return; }
  if (!canSend()) return;
  const data = await compressImage(file);
  if (!data) { modal('照片读取失败', '请换一张图片重试。'); return; }
  if (!canSend()) return;
  {
    const bubble = addPhoto(data, '我', true, 10);
    const status = document.createElement('small');
    status.className = 'delivery'; status.textContent = '发送中…'; bubble.append(status);
    if (groupMode) {
      if (!socket.connected) { status.textContent = '未送达，请检查连接。'; return; }
      socket.timeout(12000).emit('group_photo', { data }, (err, result) => {
        if (!groupMode) return;
        if (!err && result && result.ok) status.remove();
        else status.textContent = (result && result.message) || '未送达，请检查连接。';
      });
      return;
    }
    const roomId = session.roomId;
    socket.timeout(12000).emit('chat_photo', { roomId, data }, (err, result) => {
      if (roomId !== session.roomId) return;
      if (!err && result && result.ok) status.remove();
      else status.textContent = (result && result.message) || '未送达，请检查连接。';
    });
  }
};
$('photoBtn').onclick = () => { if (canSend()) photoInput.click(); else modal('提示', '对方暂时离线，请稍后再试。'); };

function canSend() {
  if (groupMode) return socket && socket.connected;
  return matched && socket && socket.connected && !reconnecting && session && (session.isBot || session.online);
}
function send() {
  const text = $('message').value.trim();
  if (!text || !canSend()) return;
  const bubble = addMessage('我', text, true);
  const status = document.createElement('small');
  status.className = 'delivery'; status.textContent = '发送中…'; bubble.append(status);
  $('message').value = '';
  if (groupMode) {
    if (!socket.connected) { status.textContent = '未送达，请检查连接。'; return; }
    socket.timeout(9000).emit('group_message', { text }, (err, result) => {
      if (!groupMode) return;
      if (!err && result && result.ok) status.remove();
      else status.textContent = (result && result.message) || '未确认送达，请检查连接。';
    });
    return;
  }
  const roomId = session.roomId;
  socket.timeout(9000).emit('chat_message', { roomId, text }, (err, result) => {
    if (roomId !== session.roomId) return;
    if (!err && result && result.ok) status.remove();
    else status.textContent = (result && result.message) || '未确认送达，请检查连接。';
  });
}
$('send').onclick = send;
$('message').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) send(); });

$('end').onclick = () => {
  if (!window.confirm('确定结束这次聊天吗？结束后将无法找回对方。')) return;
  if (socket.connected && !reconnecting) socket.emit('end_chat', { roomId: session.roomId });
  else socket.disconnect();
  finish('你已结束聊天。');
};
$('next').onclick = () => { if (matched && socket.connected && !reconnecting) begin(true); };
$('report').onclick = () => {
  if (!matched || $('report').disabled) return;
  if (!socket.connected || reconnecting) return modal('连接中断', '请在连接恢复后重试。');
  if (!window.confirm('举报对方疑似男性？提交后本次聊天将结束。')) return;
  $('report').disabled = true;
  const roomId = session.roomId;
  socket.timeout(12000).emit('report_user', { reasonCode: 'ineligible', roomId }, (err, result) => {
    if (session.roomId !== roomId) return;
    $('report').disabled = false;
    if (err || !result || !result.ok) { modal('未能确认举报结果', '请检查连接后再试。'); return; }
    finish();
    modal('举报已提交', '感谢反馈，聊天已结束。');
  });
};
$('block').onclick = () => { if (socket.connected && session && !reconnecting) { socket.emit('block_user', { roomId: session.roomId }); finish('你已拉黑对方并结束聊天。'); } };

window.addEventListener('beforeunload', () => { if (socket) socket.disconnect(); });

// ==================== 破冰话题（参考匿名聊天站） ====================
const ICEBREAKERS = [
  '最近有什么让你开心的小事吗？',
  '你喜欢什么样的天气？',
  '如果现在能去任何地方，你想去哪儿？',
  '最近单曲循环的歌是什么？',
  '深夜的时候，你最容易想起什么？',
  '有没有一直想做但还没做的事？',
  '你是个怎样的人呀？',
  '今天过得怎么样？',
];
function showIcebreaker() {
  const el = $('ibText');
  if (!el) return;
  el.textContent = ICEBREAKERS[Math.floor(Math.random() * ICEBREAKERS.length)];
  $('icebreaker').classList.remove('hidden');
}
$('ibText').onclick = () => {
  $('message').value = $('ibText').textContent;
  $('message').focus();
};

// ==================== 分享本站 ====================
const SHARE_TEXT = '指茉 · 匿名遇见同频的她｜深夜来一场只属于成年女性的匿名夜话';
const shareUrl = () => location.origin + '/';

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); modal('已复制', '链接和文案已复制，去粘贴分享吧。'); }
  catch { modal('复制失败', '请手动复制：' + text); }
  document.body.removeChild(ta);
}
function copyShare() {
  const text = SHARE_TEXT + ' ' + shareUrl();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => modal('已复制', '链接和文案已复制，去粘贴分享吧。'), () => fallbackCopy(text));
  } else fallbackCopy(text);
}
function showShare() {
  if (navigator.share) {
    navigator.share({ title: '指茉 · 匿名夜话', text: SHARE_TEXT, url: shareUrl() }).catch(() => {});
    return;
  }
  $('shareModal').classList.remove('hidden');
}
document.querySelectorAll('.share-btn').forEach((b) => { b.onclick = showShare; });
$('shareCopy').onclick = copyShare;
$('shareX').onclick = () => window.open('https://twitter.com/intent/tweet?text=' + encodeURIComponent(SHARE_TEXT) + '&url=' + encodeURIComponent(shareUrl()), '_blank', 'noopener');
$('shareWeibo').onclick = () => window.open('https://service.weibo.com/share/share.php?title=' + encodeURIComponent(SHARE_TEXT) + '&url=' + encodeURIComponent(shareUrl()), '_blank', 'noopener');
$('shareQzone').onclick = () => window.open('https://sns.qzone.qq.com/cgi-bin/qzshare/cgi_qzshare_onekey?title=' + encodeURIComponent(SHARE_TEXT) + '&url=' + encodeURIComponent(shareUrl()), '_blank', 'noopener');
$('shareClose').onclick = () => $('shareModal').classList.add('hidden');

// ==================== 内置浏览器检测（推特/微信/QQ 等无法稳定录音） ====================
// 这些 App 的内置 WebView 普遍禁用或限制 getUserMedia / MediaRecorder，导致录音用不了
function detectInApp() {
  const ua = navigator.userAgent || '';
  if (/Twitter|FxiOS\/|TwitterAndroid/i.test(ua)) return 'X（推特）';
  if (/MicroMessenger/i.test(ua)) return '微信';
  if (/QQ\//i.test(ua) || /MQQBrowser/i.test(ua)) return 'QQ';
  if (/Weibo/i.test(ua)) return '微博';
  if (/Douyin|aweme|ByteLocale/i.test(ua)) return '抖音';
  if (/AlipayClient/i.test(ua)) return '支付宝';
  if (/DingTalk/i.test(ua)) return '钉钉';
  if (/Instagram|FBAN|FBAV/i.test(ua)) return 'Instagram / Facebook';
  if (/UCBrowser|Quark|baiduboxapp/i.test(ua)) return '内置浏览器';
  return null;
}
const inAppName = detectInApp();
if (inAppName) {
  $('inappText').textContent = `你在「${inAppName}」内打开，可直接按住 🎙 试录音；若系统不给麦克风权限，点右上角「···」→「在浏览器打开」即可。`;
  $('inappBanner').classList.remove('hidden');
}
$('inappClose').onclick = () => $('inappBanner').classList.add('hidden');
$('inappCopy').onclick = () => {
  const u = shareUrl();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(u).then(() => modal('链接已复制', '把它粘贴到系统浏览器（Safari / Chrome）打开，就能正常录音了。'), () => fallbackCopy(u));
  } else fallbackCopy(u);
};
