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
let pitchPcm = [], voiceSampleRate = 48000;
let vadHasSpeech = false, vadSilentSince = 0;

async function startPitchCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no media');
  const AC = window.AudioContext || window.webkitAudioContext;
  // iOS Safari 要求 AudioContext 在用户手势栈内创建并 resume，否则保持 suspended 采到全静音。
  // voiceRecognize 由点击直接调用，此处同步开头仍在手势栈内。
  pitchCtx = AC ? new AC() : null;
  if (pitchCtx && pitchCtx.state === 'suspended') pitchCtx.resume().catch(() => {});
  const tries = [{ audio: true }, { audio: { echoCancellation: true, noiseSuppression: true } }, { audio: {} }];
  let lastErr = null;
  for (const c of tries) {
    try { pitchStream = await withTimeout(navigator.mediaDevices.getUserMedia(c), 8000); break; }
    catch (e) { lastErr = e; if (e && e.name === 'NotAllowedError') throw e; }
  }
  if (!pitchStream) throw lastErr || new Error('mic');
  // 授权后再补一次 resume（幂等），确保音频上下文处于 running
  if (pitchCtx) { try { await withTimeout(pitchCtx.resume(), 3000); } catch {} }
  const src = pitchCtx.createMediaStreamSource(pitchStream);
  const analyser = pitchCtx.createAnalyser();
  analyser.fftSize = 2048;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const byteBuf = new Uint8Array(analyser.fftSize);
  pitchSamples = [];
  pitchPcm = [];
  voiceSampleRate = pitchCtx.sampleRate;
  vadHasSpeech = false;
  vadSilentSince = Date.now();
  pitchTimer = setInterval(() => {
    // 旧版 iOS Safari 只有 getByteTimeDomainData，做兼容降级
    if (analyser.getFloatTimeDomainData) analyser.getFloatTimeDomainData(buf);
    else {
      analyser.getByteTimeDomainData(byteBuf);
      for (let i = 0; i < buf.length; i++) buf[i] = (byteBuf[i] - 128) / 128;
    }
    for (let i = 0; i < buf.length; i++) pitchPcm.push(buf[i]);
    let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    if (Math.sqrt(sum / buf.length) > 0.02) { vadHasSpeech = true; vadSilentSince = Date.now(); }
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
  let blob = null, name = 'voice.webm';
  if (audioChunks.length) {
    blob = new Blob(audioChunks, { type: audioChunks[0].type || 'audio/webm' });
  } else if (pitchPcm.length) {
    blob = encodeWav(pitchPcm, voiceSampleRate);
    name = 'voice.wav';
  }
  if (!blob) return;
  const fd = new FormData();
  fd.append('audio', blob, name);
  try { await fetch('/api/verify/voice-audio', { method: 'POST', body: fd }); } catch {}
}

async function voiceRecognize() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('voiceStatus').textContent = '当前浏览器不支持麦克风采集，请用 Chrome / Edge / Safari 打开。';
    return;
  }
  $('voiceStatus').textContent = '正在采集声纹并聆听，请一次性完整朗读…';
  $('voiceStart').disabled = true;
  $('voiceStart').textContent = '请朗读…';
  $('voiceResult').innerHTML = '';

  try { await startPitchCapture(); }
  catch (e) {
    $('voiceStatus').textContent = e && e.name === 'NotAllowedError'
      ? '麦克风被拒绝或无法访问，请允许麦克风权限后重试。'
      : '麦克风被拒绝或无法访问，请允许麦克风权限后重试。';
    resetVoiceBtn();
    return;
  }

  // 声音停止即自动判定：VAD 检测到"说过话 + 静音超阈值"就收尾，最大 15 秒兜底
  const MAX_MS = 15000, SILENCE_MS = 1200;
  const startedAt = Date.now();
  $('voiceStatus').textContent = '请完整朗读下方句子，读完停顿一下即自动判定…';

  let finalizing = false;
  const finish = async () => {
    if (finalizing) return;
    finalizing = true;
    stopPitchCapture();
    const pitch = summarizePitch(pitchSamples);
    const detail = `声纹基频 ${pitch.f0 || '—'} Hz（女声线 ≥${F0_FEMALE_MIN}Hz，有效帧 ${pitch.frames}）`;
    if (pitch.ok) {
      await uploadVoiceAudio();
      onVoicePass(pitch);
    } else {
      const why = pitch.frames === 0
        ? '没有采集到任何声音：麦克风可能被系统暂停或被其他应用占用。请再试一次；若连续出现，请换 Chrome / Edge / Safari 打开。'
        : pitch.reason;
      $('voiceResult').innerHTML = `<div class="bad">${why}</div><div class="heard">${detail}</div>`;
      $('voiceStatus').textContent = '未通过，请重新朗读。';
      resetVoiceBtn();
      $('voiceRetry').hidden = false;
    }
  };
  const poll = setInterval(() => {
    if (finalizing) return;
    const silentFor = Date.now() - vadSilentSince;
    if ((vadHasSpeech && silentFor > SILENCE_MS) || (Date.now() - startedAt) > MAX_MS) {
      clearInterval(poll);
      finish();
    }
  }, 200);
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
  startChallenge();
}

$('voiceStart').onclick = voiceRecognize;
$('voiceRetry').onclick = voiceRecognize;

// ==================== 随机数字朗读验证（第二层，防 AI 预录/乱读） ====================
let challengeCode = '', challengeRetries = 0;
async function nextChallenge() {
  try {
    const d = await (await fetch('/api/verify/challenge')).json();
    challengeCode = d.code || '';
  } catch { challengeCode = String(Math.floor(1000 + Math.random() * 9000)); }
  $('challengeCode').textContent = challengeCode;
}

async function startChallenge() {
  challengeRetries = 0;
  await nextChallenge();
  $('challengeResult').innerHTML = '';
  showStep('stepChallenge');
  challengeRecognize(); // 数字显示即自动开始 3 秒倒计时
}

function hasVoiceActivity(pcm) {
  if (!pcm || pcm.length < 200) return false;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length) > 0.015;
}

function challengeRecognize() {
  $('challengeResult').innerHTML = '';
  startPitchCapture().then(() => {
    let left = 3;
    $('challengeStatus').textContent = '剩余 ' + left + ' 秒，请朗读上方数字…';
    const countdown = setInterval(() => {
      left--;
      if (left > 0) $('challengeStatus').textContent = '剩余 ' + left + ' 秒，请朗读上方数字…';
    }, 1000);
    setTimeout(() => {
      clearInterval(countdown);
      stopPitchCapture();
      let fail = null;
      if (!hasVoiceActivity(pitchPcm)) fail = '没有检测到声音';
      else {
        const pitch = summarizePitch(pitchSamples);
        if (!pitch.ok) fail = pitch.reason || '声音判定未通过';
      }
      if (fail) {
        challengeRetries++;
        if (challengeRetries >= 5) {
          $('challengeResult').innerHTML = '<div class="bad">多次未通过，请返回重新验证。</div>';
          showStep('stepVoice');
          resetVoiceBtn();
          return;
        }
        $('challengeResult').innerHTML = '<div class="bad">' + fail + '，数字已刷新，请继续朗读。</div>';
        $('challengeStatus').textContent = '数字已刷新，请立即朗读…';
        nextChallenge().then(() => challengeRecognize());
        return;
      }
      let blob = null, name = 'challenge.webm';
      if (audioChunks.length) blob = new Blob(audioChunks, { type: audioChunks[0].type || 'audio/webm' });
      else if (pitchPcm.length) { blob = encodeWav(pitchPcm, voiceSampleRate); name = 'challenge.wav'; }
      if (blob) {
        const fd = new FormData();
        fd.append('audio', blob, name);
        fd.append('code', challengeCode);
        fetch('/api/verify/challenge-audio', { method: 'POST', body: fd }).catch(() => {});
      }
      $('challengeResult').innerHTML = '<div class="ok">✓ 数字朗读已提交</div>';
      $('challengeStatus').textContent = '验证完成。';
      showStep('stepDone');
    }, 3000);
  }).catch(() => {
    $('challengeStatus').textContent = '麦克风被拒绝或无法访问，请允许权限后重试。';
  });
}

// ==================== 流程编排 ====================
function showStep(id) {
  ['stepVoice', 'stepChallenge', 'stepDone'].forEach((x) => $(x).classList.toggle('hidden', x !== id));
  const order = ['stepVoice', 'stepChallenge', 'stepDone'];
  const idx = order.indexOf(id);
  document.querySelectorAll('#gateSteps .step-pill').forEach((p) => {
    const i = order.indexOf(p.dataset.step);
    p.classList.toggle('active', i === idx);
    p.classList.toggle('done', i < idx);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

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
  // 已改为每次重新进入都要重新验证：不再因历史验证记录跳过验证门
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
    $('doneText').textContent = '测试账号已激活，已跳过语音验证。进入匹配后可测试聊天功能。';
    showStep('stepDone');
  } catch { msg.textContent = '网络错误，请重试。'; }
};
initTestEntry();
loadFriends();

// ==================== 聊天 ====================
let socket = null, matched = false, queued = false, waitTimer = null, waitStartedAt = 0;
let session = null, reconnecting = false, watchdog, retryLimit;
let groupMode = false, groupTopic = 'random', groupCount = 1, groupNick = '';
let voiceOnly = false, picOnly = false;
let friendUnlocked = false;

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
  if (id === 'chat') { lastChatH = 0; syncChatHeight(); }
  else { clearTimeout(keyboardSyncTimer); document.body.classList.remove('keyboard-open'); }
}

// 手机软键盘聊天适配（跨浏览器稳健方案）：
// 1) 布局完全交给 CSS：聊天页 position:fixed; inset:0 + flex 列，viewport 用
//    interactive-widget=resizes-content，键盘弹起时浏览器原生收缩布局视口，
//    输入栏贴键盘、消息区 flex:1 占满剩余——不靠 JS 猜任何绝对高度，避免各浏览器
//    visualViewport 语义差异导致的撑爆/留白/聊天区不可见；
// 2) JS 只负责切 keyboard-open 类（折叠破冰/快捷栏、压缩头部）与滚底；
// 3) 键盘判定用「输入框聚焦 && 可视高度较基线下降」或「innerHeight-vh>120」，
//    focus 时主动同步，兼容不触发 resize 的 WebView；rAF 节流 + 8px 阈值。
let lastChatH = 0, chatResizeRaf = 0, keyboardTimer = 0, keyboardSyncTimer = 0;
let msgFocused = false, baseVh = 0;
const debugEl = location.search.includes('debug') ? (() => {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;top:0;left:0;z-index:99999;background:rgba(0,0,0,.85);color:#0f0;font:11px monospace;padding:4px 6px;white-space:pre;pointer-events:none';
  document.body.appendChild(d); return d;
})() : null;
function applyChatHeight(force) {
  if (!document.body.classList.contains('chatting')) return;
  const vv = window.visualViewport;
  const vh = Math.round(vv ? vv.height : window.innerHeight);
  const ih = window.innerHeight;
  const off = vv ? Math.round(vv.offsetTop || 0) : 0;
  if (!baseVh || (!document.body.classList.contains('keyboard-open') && vh > baseVh)) baseVh = vh;
  const keyboard = (msgFocused && (baseVh - vh > 100 || ih - vh > 60)) || (ih - vh > 120);
  const wasKeyboard = document.body.classList.contains('keyboard-open');
  document.body.classList.toggle('keyboard-open', keyboard);
  // 布局高度交给 CSS(fixed inset:0 + flex) 与 viewport interactive-widget=resizes-content，
  // JS 只负责切 keyboard-open 类（折叠破冰/快捷栏、压缩头部），不再设任何绝对高度。
  if (debugEl) debugEl.textContent = `vh=${vh} ih=${ih} off=${off} base=${baseVh} kb=${keyboard} focus=${msgFocused}`;
  if (!force && Math.abs(vh - lastChatH) < 8) return;
  lastChatH = vh;
  if (keyboard && !wasKeyboard) {
    clearTimeout(keyboardTimer);
    keyboardTimer = setTimeout(scrollChat, 260);
    // 键盘弹起动画期间多次强制重算，取最终稳定可视高度
    clearTimeout(keyboardSyncTimer);
    keyboardSyncTimer = setTimeout(() => applyChatHeight(true), 300);
    setTimeout(() => applyChatHeight(true), 600);
    setTimeout(() => applyChatHeight(true), 1000);
  }
}
function syncChatHeight() {
  if (!document.body.classList.contains('chatting')) return;
  if (chatResizeRaf) return;
  chatResizeRaf = requestAnimationFrame(() => { chatResizeRaf = 0; applyChatHeight(false); });
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncChatHeight);
  window.visualViewport.addEventListener('scroll', syncChatHeight);
}
window.addEventListener('resize', syncChatHeight);

function updatePresence() {
  if (groupMode) {
    const ok = socket && socket.connected;
    const gm = { normal: '浅浅闲聊', random: '间接聊颜', adult: '直接聊颜', voice: '语音群聊', pic: '美图群聊' };
    $('nickname').textContent = ((voiceOnly || picOnly) ? '' : '群聊大厅 · ') + (gm[groupTopic] || '群聊');
    $('presence').textContent = ok ? ('群内 ' + Math.max(1, groupCount) + ' 人在线') : '正在重连…';
    $('presence').classList.remove('away');
    $('send').disabled = !ok;
    $('voiceBtn').disabled = !ok;
    return;
  }
  const ready = socket && socket.connected && !reconnecting;
  const online = session && session.online;
  $('presence').textContent = !ready ? '本机连接中断，正在重连…' : (online ? '对方在线' : '对方暂时离线，等待重连…');
  $('presence').classList.toggle('away', !ready || !online);
  const can = ready && online;
  $('send').disabled = !can;
  $('voiceBtn').disabled = !can;
  $('next').disabled = !ready;
}

function finish(reason) {
  clearTimeout(watchdog); clearTimeout(retryLimit);
  stopVoiceRecord(); closePhotoViewer();
  if (groupMode && socket && socket.connected) socket.emit('leave_group');
  session = null; matched = queued = reconnecting = false; groupMode = false; voiceOnly = false; picOnly = false; friendUnlocked = false;
  document.body.classList.remove('voice-only');
  document.body.classList.remove('pic-only');
  $('voiceBtn').classList.add('hidden');
  $('message').classList.remove('hidden');
  $('send').classList.remove('hidden');
  $('photoBtn').classList.remove('hidden');
  $('icebreaker').classList.remove('hidden');
  $('next').classList.remove('hidden'); $('end').classList.remove('hidden');
  $('report').classList.remove('hidden');
  $('leaveGroup').classList.add('hidden');
  $('addFriend').classList.add('hidden');
  stopWaitTimer();
  $('messages').replaceChildren(); $('message').value = '';
  $('report').disabled = false;
  $('addFriend').disabled = false;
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

// 发送失败/切前台探活失败时主动重连：服务端会保留房间 90s 并按 anonId 重绑 socket。
let healing = false;
function healConnection() {
  if (!socket || healing) return;
  healing = true;
  setTimeout(() => { healing = false; }, 3000);
  socket.disconnect(); // 手动 disconnect 会停掉自动重连，随后显式重连走全新 connect -> resume_chat
  setTimeout(() => socket.connect(), 80);
}

function getSocket() {
  if (socket) return socket;
  // 显式重连策略：无限次重连 + 快速退避，配合服务端 90s 心跳容忍，切后台回前台能自动恢复
  socket = io({ autoConnect: false, tryAllTransports: true, transports: ['websocket', 'polling'],
    timeout: 10000, reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 800,
    reconnectionDelayMax: 3000 });
  socket.on('connect', () => {
    if (matched && session) {
      const previous = session, connection = socket.id;
      socket.timeout(10000).emit('resume_chat', { roomId: session.roomId, token: session.token }, (err, result) => {
        if (!socket.connected || connection !== socket.id || session !== previous) return;
        if (err || !result) { finish('原会话已结束或无法恢复，请重新匹配。'); return; } // 保留连接，不主动断开，便于立即重新匹配
        session = result; reconnecting = false; watch(); updatePresence();
      });
    } else if (queued) { socket.emit('join_queue', payload()); watch(); }
  });
  socket.on('connect_error', () => watch());
  socket.on('disconnect', (reason) => {
    // 只有服务端主动踢下线才结束会话；网络抖动/切后台冻结由 socket.io 自动重连 + resume_chat 恢复
    if (reason === 'io server disconnect' && (queued || matched)) finish('连接已断开，请重新匹配。');
  });
  socket.on('online_count', (data) => {
    const el = $('onlineCount');
    if (el && data && typeof data.online === 'number') el.textContent = data.online;
  });
  socket.on('queued', () => { if (!queued) return; reconnecting = false; watch(); $('statusText').textContent = '正在寻找在线用户…'; });
  socket.on('matched', (data) => {
    if (!queued && !data.friendRoom) { socket.emit('end_chat', { roomId: data.roomId }); return; }
    session = data; session.online = true; queued = false; matched = true; reconnecting = false; stopWaitTimer();
    friendUnlocked = false; $('addFriend').classList.add('hidden'); $('addFriend').disabled = false;
    $('nickname').textContent = data.peerNickname || '匿名用户';
    $('chatScope').textContent = data.scope || '匿名夜话';
    $('voiceBtn').classList.toggle('hidden', !data.voiceEnabled);
    $('next').classList.toggle('hidden', !!data.friendRoom); // 好友私聊不提供「换一个人」
    $('messages').replaceChildren(); $('message').value = '';
    addMessage('系统', data.friendRoom ? '好友私聊 · 聊天内容不保存' : data.scope, false, true);
    if (data.friendRoom) $('icebreaker').classList.add('hidden'); else showIcebreaker();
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
  socket.on('presence', (data) => { if (session && session.roomId === data.roomId) { session.online = data.online; updatePresence(); } });
  socket.on('friend_unlock', (data) => {
    if (!matched || !session || session.roomId !== data.roomId) return;
    friendUnlocked = true;
    $('addFriend').classList.remove('hidden');
    addMessage('系统', '你们已经聊了 10 句以上，可以互相加好友了。', false, true);
  });
  socket.on('friend_added', (data) => {
    if (!matched || !session || session.roomId !== data.roomId) return;
    addMessage('系统', data.nickname + ' 也把你加为好友了！', false, true);
  });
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

function joinGroup(forceTopic) {
  const s = getSocket(), topic = forceTopic || payload().topic;
  const isVoice = topic === 'voice', isPic = topic === 'pic';
  finish(); queued = false; groupMode = true; groupTopic = topic; groupCount = 1;
  voiceOnly = isVoice; picOnly = isPic;
  const nameMap = { normal: '浅浅闲聊', random: '间接聊颜', adult: '直接聊颜', voice: '语音群聊', pic: '美图群聊' };
  $('nickname').textContent = ((isVoice || isPic) ? '' : '群聊大厅 · ') + nameMap[topic];
  $('chatScope').textContent = (isVoice || isPic) ? nameMap[topic] : '群聊';
  $('messages').replaceChildren(); $('message').value = '';
  // 文字输入 + 发送：只有语音群隐藏（美图群允许文字）
  $('message').classList.toggle('hidden', isVoice);
  $('send').classList.toggle('hidden', isVoice);
  // 语音按钮：所有群都显示（美图群也允许语音）
  $('voiceBtn').classList.remove('hidden');
  // 照片按钮：所有群都显示（语音群也允许图片）
  $('photoBtn').classList.remove('hidden');
  // 破冰话题：只有语音群隐藏
  $('icebreaker').classList.toggle('hidden', isVoice);
  document.body.classList.toggle('voice-only', isVoice);
  document.body.classList.toggle('pic-only', isPic);
  $('next').classList.add('hidden'); $('end').classList.add('hidden');
  $('report').classList.add('hidden');
  $('leaveGroup').classList.remove('hidden');
  $('addFriend').classList.add('hidden');
  addMessage('系统', isVoice ? '正在进入语音群聊…' : isPic ? '正在进入美图群聊…' : '正在进入群聊大厅…', false, true);
  show('chat');
  const doJoin = () => s.timeout(10000).emit('join_group', { topic }, (err, res) => {
    if (!groupMode) return;
    if (err || !res || !res.ok) { modal('无法进入群聊', (res && res.message) || '连接失败，请重试。'); finish(); return; }
    groupNick = res.nickname; groupCount = res.count;
    $('messages').replaceChildren();
    if (isVoice) addMessage('系统', '你已进入「语音群聊」，只能发语音和图片、不能发文字。', false, true);
    else if (isPic) addMessage('系统', '你已进入「美图群聊」，照片、语音、文字都能发。', false, true);
    else { addMessage('系统', '你已进入「' + res.scope + '」群聊，你是 ' + res.nickname + '。照片点击后即可查看。', false, true); showIcebreaker(); }
    updatePresence();
  });
  if (s.connected) doJoin(); else { s.connect(); s.once('connect', doJoin); }
}
$('groupBtn').onclick = () => joinGroup();
$('voiceGroupBtn').onclick = () => joinGroup('voice');
$('picGroupBtn').onclick = () => joinGroup('pic');
$('leaveGroup').onclick = () => { finish(); };
$('addFriend').onclick = () => {
  if (!matched || !friendUnlocked || !socket) return;
  socket.timeout(10000).emit('add_friend', { roomId: session.roomId }, (err, res) => {
    if (err || !res || !res.ok) { modal('无法加好友', (res && res.message) || '请稍后再试。'); return; }
    $('addFriend').disabled = true;
    addMessage('系统', '你已添加「' + res.friendNickname + '」为好友。', false, true);
  });
};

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
let photoViewerSrc = null;
let burnTimer = null;
function addPhoto(data, nickname, me, ttl) {
  const b = document.createElement('div');
  b.className = 'bubble photo-msg' + (me ? ' me' : '');
  if (!me) {
    const label = document.createElement('div');
    label.className = 'vlabel';
    label.textContent = nickname + ' 发来一张照片';
    b.append(label);
  }
  // 点击前不加载真实图片：遮罩占位看不到内容；点开后解锁并开始 10 秒阅后即焚
  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'photo-locked';
  thumb.innerHTML = '<span class="photo-lock-ico">🔒</span><span class="photo-lock-txt">点击查看照片</span>';
  const badge = document.createElement('span');
  badge.className = 'burn-badge';
  badge.textContent = '👆 点击查看';
  b.style.position = 'relative';
  thumb.onclick = () => {
    if (thumb.dataset.burned === '1' || !data) return;
    const img = document.createElement('img');
    img.src = data;
    img.className = 'chat-photo';
    img.alt = '照片';
    img.onclick = () => { if (img.dataset.burned !== '1') openPhotoViewer(data); };
    thumb.replaceWith(img);
    openPhotoViewer(data);
    startBurn(img, badge);
  };
  b.append(badge);
  b.append(thumb);
  $('messages').append(b);
  scrollChat();
  return b;
}

// 阅后即焚：点开后倒计时 10 秒，到点模糊销毁缩略图并关闭大图（重复点开不重置计时）
function startBurn(img, badge) {
  let left = 10;
  if (badge) badge.textContent = left + 's';
  const timer = setInterval(() => {
    left--;
    if (left <= 0) {
      clearInterval(timer);
      img.dataset.burned = '1';
      img.classList.add('burned');
      img.removeAttribute('src');
      if (badge) badge.textContent = '🕯 已焚毁';
      closePhotoViewer();
    } else if (badge) {
      badge.textContent = left + 's';
    }
  }, 1000);
}

function openPhotoViewer(data) {
  photoViewerSrc = data;
  $('pvImg').src = data;
  $('photoViewer').classList.remove('hidden');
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
let voiceInitWatchdog = null;
const VOICE_MAX_SEC = 60;
const MIC_TIMEOUT_MS = 8000;
const INIT_TIMEOUT_MS = 3000;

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
  $('voiceTip').textContent = '正在录音… 再点一下 🎙 结束发送';
  const autoStop = setTimeout(() => { if (voiceRec || wavProc) stopVoiceRecord(true); }, VOICE_MAX_SEC * 1000);
  // 初始化看门狗：3 秒内必须进入录音态（voiceRec 或 wavProc 建立），否则复位并提示，防 resume/初始化卡死
  clearTimeout(voiceInitWatchdog);
  voiceInitWatchdog = setTimeout(() => {
    if (!voiceRec && !wavProc) {
      stopVoiceRecord(false);
      modal('无法录音', '录音初始化超时，这个浏览器可能不支持网页录音。请点右上角「···」→「在浏览器打开」，用 Edge / Chrome / Safari 再试。');
    }
  }, INIT_TIMEOUT_MS);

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
      voiceRec.start(1000); // 每 1s 收集一次，保证 ondataavailable 持续触发
      clearTimeout(voiceInitWatchdog);
      return;
    } catch { voiceRec = null; }
  }
  // WAV 降级（无需 MediaRecorder）：必须 resume AudioContext，否则采到全静音
  try {
    wavCtx = new AC();
    if (wavCtx.state === 'suspended') await withTimeout(wavCtx.resume(), INIT_TIMEOUT_MS);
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
    clearTimeout(voiceInitWatchdog);
    // 若 resume 期间用户已松手，立即停
    if (voicePendingStop) { voicePendingStop = false; stopVoiceRecord(true); }
  } catch {
    clearTimeout(autoStop);
    clearTimeout(voiceInitWatchdog);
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
// 点击式录音：点一下开始（首次会弹授权，授权后自动开始），再点一下结束并发送。
// 不用"按住说话"，因为首次授权弹窗会让按住→松开的时序失效，导致录不上。
function toggleVoiceRecord() {
  if (voiceRec && voiceRec.state === 'recording') { stopVoiceRecord(true); return; }
  if (wavProc) { stopVoiceRecord(true); return; }
  startVoiceRecord();
}
const vb = $('voiceBtn');
vb.addEventListener('click', toggleVoiceRecord);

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
  return matched && socket && socket.connected && !reconnecting && session && session.online;
}
function send() {
  const text = $('message').value.trim();
  if (!text || !canSend()) return;
  const bubble = addMessage('我', text, true);
  const status = document.createElement('small');
  status.className = 'delivery'; status.textContent = '发送中…'; bubble.append(status);
  $('message').value = '';
  $('icebreaker').classList.add('hidden'); // 发出第一句话后隐藏开场白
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
    else {
      status.textContent = (result && result.message) || '连接不稳，正在恢复…';
      healConnection(); // 会话失效/超时时主动重连并按 anonId 重绑房间
    }
  });
}
$('send').onclick = send;
$('message').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) send(); });
// 聚焦即标记键盘态并主动重算高度（部分 WebView 键盘弹起不触发 resize）
$('message').addEventListener('focus', () => {
  if (!document.body.classList.contains('chatting')) return;
  msgFocused = true; lastChatH = 0; syncChatHeight();
  setTimeout(() => applyChatHeight(true), 350);
  setTimeout(() => applyChatHeight(true), 700);
  scrollChat();
});
// 失焦立即恢复高度（不等 visualViewport 慢吞吞的事件），消除键盘下滑迟钝
$('message').addEventListener('blur', () => {
  requestAnimationFrame(() => {
    if (!document.body.classList.contains('chatting')) return;
    if (document.activeElement === $('message')) return; // 仍在输入，不恢复
    msgFocused = false;
    clearTimeout(keyboardTimer); clearTimeout(keyboardSyncTimer);
    document.body.classList.remove('keyboard-open');
    lastChatH = 0;
    scrollChat();
  });
});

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

window.addEventListener('beforeunload', () => { if (socket) socket.disconnect(); });
// 手机切后台会冻结定时器导致连接假死；切回前台时主动唤醒重连并刷新聊天视口状态。
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (socket && !socket.connected && (queued || matched || groupMode)) socket.connect();
  else if (socket && socket.connected && matched && session) {
    // 连接看似还在但后台可能已僵死，主动确认一次房间是否仍有效
    const connection = socket.id, previous = session;
    socket.timeout(8000).emit('resume_chat', { roomId: session.roomId, token: session.token }, (err, result) => {
      if (!socket.connected || connection !== socket.id || session !== previous) return;
      if (err || !result || !result.ok) healConnection();
    });
  }
  if (document.body.classList.contains('chatting')) syncChatHeight();
});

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
  if (/QQ\//i.test(ua) && !/MQQBrowser/i.test(ua)) return 'QQ';
  if (/Weibo/i.test(ua)) return '微博';
  if (/Douyin|aweme/i.test(ua)) return '抖音';
  if (/AlipayClient/i.test(ua)) return '支付宝';
  if (/DingTalk/i.test(ua)) return '钉钉';
  if (/Instagram|FBAN|FBAV/i.test(ua)) return 'Instagram / Facebook';
  // UC / 夸克 / 百度 / QQ浏览器 等是完整第三方浏览器，能正常录音，不拦截
  return null;
}
const inAppName = detectInApp();
if (inAppName) {
  $('inappText').textContent = `你在「${inAppName}」内打开，可点 🎙 试录音；若系统不给麦克风权限，点右上角「···」→「在浏览器打开」即可。`;
  $('inappBanner').classList.remove('hidden');
}
$('inappClose').onclick = () => $('inappBanner').classList.add('hidden');
$('inappCopy').onclick = () => {
  const u = shareUrl();
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(u).then(() => modal('链接已复制', '把它粘贴到系统浏览器（Safari / Chrome）打开，就能正常录音了。'), () => fallbackCopy(u));
  } else fallbackCopy(u);
};

// ==================== 我的好友列表 ====================
async function loadFriends() {
  try {
    const r = await fetch('/api/friends', { credentials: 'same-origin' });
    const d = await r.json();
    const list = (d && d.friends) ? d.friends : [];
    const countEl = $('friendCount');
    if (countEl) countEl.textContent = String(list.length);
    return list;
  } catch { return []; }
}
$('friendsBtn').onclick = async () => {
  const list = await loadFriends();
  const box = $('friendList');
  box.replaceChildren();
  if (!list.length) {
    const e = document.createElement('div');
    e.className = 'friend-empty';
    e.textContent = '还没有好友，和对方聊满 10 句后就能互相添加啦。';
    box.append(e);
  } else {
    list.slice().reverse().forEach((f) => {
      const item = document.createElement('div');
      item.className = 'friend-item';
      const fav = document.createElement('span'); fav.className = 'fav'; fav.textContent = '💛';
      const name = document.createElement('span'); name.className = 'fname'; name.textContent = f.nickname || '匿名用户';
      const t = document.createElement('span'); t.className = 'ftime';
      t.textContent = f.at ? new Date(f.at).toLocaleDateString('zh-CN') : '';
      const chatBtn = document.createElement('button');
      chatBtn.className = 'secondary friend-chat-btn'; chatBtn.textContent = '💬 私聊';
      chatBtn.onclick = () => startFriendChat(f.anonId, chatBtn);
      item.append(fav, name, t, chatBtn);
      box.append(item);
    });
  }
  $('friendsModal').classList.remove('hidden');
};
$('friendsClose').onclick = () => $('friendsModal').classList.add('hidden');

// 从好友列表发起私聊：复用现有房间与消息链路，聊天内容不落盘
function startFriendChat(friendAnonId, btn) {
  const s = getSocket();
  if (!s.connected) {
    modal('连接中', '正在连接聊天服务，请稍后再点一次私聊。');
    s.connect();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '连接中…'; }
  s.timeout(10000).emit('start_friend_chat', { friendAnonId }, (err, res) => {
    if (btn) { btn.disabled = false; btn.textContent = '💬 私聊'; }
    if (err || !res || !res.ok) {
      modal('无法开始私聊', (res && res.message) || '请稍后再试。');
      return;
    }
    $('friendsModal').classList.add('hidden');
  });
}
