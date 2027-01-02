const $ = (id) => document.getElementById(id);

// ==================== 语音验证 v3「严格模式」：两轮挑战 + 流式分片 + 本地 ASR + 声学/融合判定 ====================
let voicePassed = false;
let voiceSession = null; // { sessionId, mode:'strict'|'fallback', round, roundType, expiresAt, sentence, challengeCode }
let voiceV2Busy = false;
let voiceVerifyStarting = false; // 防重复点击：refresh/init 异步期间锁定开始按钮
let voiceMicLabel = '';
let voiceAttemptId = ''; // 每次录音尝试唯一 ID：配合 sessionId+round 做幂等，忽略晚到/重复响应
function newVoiceAttemptId() {
  try { return (crypto.randomUUID ? crypto.randomUUID() : '') || ('a' + Date.now() + '-' + Math.random().toString(36).slice(2)); }
  catch { return 'a' + Date.now() + '-' + Math.random().toString(36).slice(2); }
}

const VOICE_V2_MAX_MS = 15000;
const VOICE_V2_TARGET_RATE = 16000;
const VOICE_V2_CHUNK_SAMPLES = 4000; // 250ms @16k

const VOICE_REASON_TEXT = {
  no_speech: '没有检测到有效语音（本次不计次数）。请靠近麦克风、取下蓝牙耳机、关闭占用麦克风的 App 后重试；iPhone 请在弹窗中允许麦克风。',
  too_short: '说话时间太短，请完整读出整句（本次不计次数）。',
  text_mismatch: '识别内容与验证句不一致，请完整读出上方句子（按提示朗读）。',
  code_mismatch: '随机验证码未读对，请再读一次下方验证码（不需要重读承诺句）。',
  low_confidence: '识别置信度较低，请在安静环境下重录。',
  pitch_low: '音高未通过（低于 150Hz，疑似男声或发声异常），未通过。',
  pitch_borderline: '音高处于边界（可能为低音女声），已转人工复核。',
  male_voice_suspect: '音高与声道特征偏男性，已转人工复核（如确为低音女声，可在复核中说明）。',
  pitch_undetected: '未能稳定检出音高，请靠近麦克风、用正常音量重读（本次不计次数）。',
  pitch_unstable: '音高波动异常，已转人工复核。',
  monotone_pitch: '音高过于平直，已转人工复核。',
  formant_outlier: '共振峰/声道特征异常，已转人工复核。',
  cross_round_pitch_shift: '两轮音高差异异常（疑似变声或拼接），已转人工复核。',
  cross_round_formant_shift: '两轮共振峰差异异常（疑似变声），已转人工复核。',
  cross_round_energy_gap: '两轮音量差异过大，已转人工复核。',
  fast_upload: '上传时序异常（疑似非实时录音），已转人工复核。',
  single_big_chunk: '检测到整段上传，已转人工复核。',
  big_chunk: '分片过大（疑似非实时上传），已转人工复核。',
  few_chunks: '流式分片过少，已转人工复核。',
  high_freq_cut: '高频截断（疑似合成/重采样音频），已转人工复核。',
  spectrum_too_clean: '频谱过于干净（疑似合成音频），已转人工复核。',
  no_noise_floor: '缺少自然底噪（疑似生成/数字音频），已转人工复核。',
  clipping: '录音削波失真，已转人工复核。',
  energy_flat: '能量变化过于平直（疑似合成音频），已转人工复核。',
  no_natural_pause: '缺少自然停顿，已转人工复核。',
  spoof_high: '检测到疑似合成语音特征，已转人工复核。',
  spoof_borderline: '检测到疑似合成语音风险，已转人工复核。',
  spoof_suspect: '检测到疑似合成语音特征，已转人工复核。',
  virtual_mic: '检测到虚拟麦克风/虚拟声卡，已转人工复核。',
  automation_ua: '检测到自动化/模拟器环境，已转人工复核。',
  multi_account_same_device: '检测到同设备多账号，已转人工复核。',
  shared_device: '检测到同设备多账号风险，已转人工复核。',
  device_risk: '设备环境异常，已转人工复核。',
  extra_speech: '检测到朗读内容之外还有其他语音（疑似 AI 助手播报），已转人工复核。',

  fallback_review: '当前设备/浏览器降级为录音复核模式（不给高可信）：已提交人工复核。建议改用电脑桌面 Chrome/Edge + HTTPS 完成严格验证。',
  fallback_mode: '当前设备/浏览器降级为录音复核模式（不给高可信）：已提交人工复核。建议改用电脑桌面 Chrome/Edge + HTTPS 完成严格验证。',
  risk_signal: '检测到风险信号，已转人工复核。',
  asr_timeout: '语音识别服务暂时不可用，请再读一次下方验证码（本次不计次数）。',
  expired: '验证已超时，已刷新有效期，请重新朗读当前内容（本次不计次数）。',
  retry_exhausted: '验证次数已用完，请使用邀请码 / 好友担保，或联系人工审核。',
};

function escapeVoiceHtml(str) {
  return String(str || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
}

function deviceFingerprint() {
  try {
    const s = [
      navigator.userAgent,
      screen.width + 'x' + screen.height,
      screen.colorDepth,
      Intl.DateTimeFormat().resolvedOptions().timeZone || '',
      navigator.language || '',
      navigator.hardwareConcurrency || 0,
    ].join('|');
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  } catch { return ''; }
}

async function detectVirtualMic() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    return devs.some((d) => d.kind === 'audioinput' && /virtual|obs|vb-audio|cable|虚拟|loopback/i.test(d.label || ''));
  } catch { return false; }
}

function micErrorText(e) {
  // 推特/微信等内置浏览器通常不给网页麦克风权限，报错时直接引导跳系统浏览器，别让用户反复试
  if (typeof inAppName !== 'undefined' && inAppName) {
    return `「${inAppName}」内置浏览器不给网页麦克风权限，录音用不了。请点右上角「···」→「在浏览器打开」，或点上方「复制链接」粘贴到 Safari / Chrome 打开。`;
  }
  if (!e) return '无法访问麦克风';
  if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return '麦克风权限被拒绝，请在浏览器设置里允许麦克风后重试。';
  if (e.name === 'NotFoundError') return '未检测到麦克风设备。';
  if (e.name === 'NotReadableError') return '麦克风被其他应用占用，请关闭占用后重试。';
  return '无法访问麦克风，请检查权限或换系统浏览器。';
}

// ASR 对静音/噪声会幻觉出英文乱码（如 "Femba, orison."）：不含中文也不含数字的识别结果不当作「识别到」展示
function voiceTextLooksLikeSpeech(t) {
  t = String(t || '').trim();
  if (!t) return false;
  return /[一-鿿]/.test(t) || /\d/.test(t);
}

function voiceCapabilities() {
  const hasGum = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const AC = window.AudioContext || window.webkitAudioContext;
  const hasWorklet = !!(AC && AC.prototype && 'audioWorklet' in AC.prototype && window.AudioWorkletNode);
  const hasRecorder = typeof MediaRecorder !== 'undefined';
  return { hasGum, hasWorklet, hasRecorder };
}

function voiceIsMobileUA() {
  return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger|MQQBrowser|KAKAO/i.test(navigator.userAgent || '');
}
function voiceBrowserKind() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Chrome\//.test(ua) && !/OPR\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return 'safari';
  return 'other';
}
// 严格模式：只要支持 AudioWorklet 实时流式 + 安全上下文即可（含 iPhone Safari / 安卓 Chrome——手机是主力设备）
// 推特等内置浏览器：AudioWorklet 流式采集经常失败，但普通录音（MediaRecorder）能用，
// 改走降级录音模式提交人工复核（不自动放行），至少麦克风能用、能完成验证流程。
function detectClientMode() {
  if (typeof detectInApp === 'function' && detectInApp()) return 'fallback';
  const cap = voiceCapabilities();
  const strict = window.isSecureContext === true && cap.hasWorklet;
  return strict ? 'strict' : 'fallback';
}
function isVirtualMicLabel(label) {
  return /virtual|obs|vb-audio|cable|voicemod|loopback|soundflower|blackhole|虚拟/i.test(String(label || ''));
}

function stopTracks(stream) {
  try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch {}
}

async function getUserMediaCompat() {
  // 不约束 sampleRate：iOS Safari 对 sampleRate 约束有静音轨 bug；采集后反正统一重采样到 16k
  const tries = [
    { audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    { audio: true },
  ];
  let lastErr = null;
  for (const c of tries) {
    try { return await navigator.mediaDevices.getUserMedia(c); }
    catch (e) {
      lastErr = e;
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError')) throw e;
    }
  }
  throw lastErr || new Error('mic');
}

function voiceModeTipText(mode) { return ''; }

function applyVoiceRoundUI() {
  const s = voiceSession;
  if (!s) return;
  voiceModeTipEl().textContent = voiceModeTipText(s.mode);
  $('voiceStart').hidden = false;
  $('voiceStart').disabled = false;
  $('voiceRetry').hidden = true;
  $('voiceResult').innerHTML = '';
  if (s.roundType === 'repeat_code') {
    $('voiceScript').textContent = '第二轮：逐位清晰读出下方随机验证码（中文或英文读法都可以）';
    $('voiceCode').textContent = s.challengeCode || '----';
    $('challengeHint').classList.remove('hidden');
    $('voiceStart').textContent = '开始读验证码';
    $('voiceStatus').textContent = '';
  } else {
    $('voiceScript').textContent = s.sentence || '正在获取验证句…';
    $('challengeHint').classList.add('hidden'); // 第一轮只读句子，不显示验证码
    $('voiceStart').textContent = '开始朗读';
    $('voiceStatus').textContent = '';
  }
}
function voiceModeTipEl() {
  let el = $('voiceModeTip');
  if (!el) {
    el = document.createElement('p');
    el.className = 'tiny';
    el.id = 'voiceModeTip';
    const anchor = $('voiceFallbackHint');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(el, anchor);
  }
  return el;
}

async function initVoiceSessionV2(useRetry) {
  voiceSession = null;
  voiceV2Busy = false;
  $('voiceResult').innerHTML = '';
  $('challengeHint').classList.add('hidden');
  $('voiceScript').textContent = '正在获取验证内容…';
  $('voiceStatus').textContent = '正在准备验证…';
  $('voiceStart').disabled = true;
  $('voiceStart').hidden = false;
  $('voiceStart').textContent = '开始朗读';
  $('voiceRetry').hidden = true;
  let d = null;
  try {
    const r = await fetch(useRetry ? '/api/verification/voice/retry' : '/api/verification/voice/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceFp: deviceFingerprint(),
        virtualMic: await detectVirtualMic() || isVirtualMicLabel(voiceMicLabel),
        micLabel: voiceMicLabel,
        clientMode: detectClientMode(),
      }),
    });
    d = await r.json().catch(() => null);
    if (!r.ok || !d || !d.ok) {
      $('voiceScript').textContent = '——';
      if (d && d.reason === 'retry_exhausted') {
        $('voiceStatus').textContent = '验证次数已用完。';
        $('voiceResult').innerHTML = '<div class="bad">' + VOICE_REASON_TEXT.retry_exhausted + '</div>';
        $('voiceFallbackHint').textContent = '其他入口：邀请码 / 好友担保 / 人工审核。';
        $('voiceStart').hidden = true;
      } else {
        $('voiceStatus').textContent = (d && d.message) || '获取验证内容失败，请稍后重试。';
        $('voiceStart').disabled = false;
      }
      return false;
    }
  } catch {
    $('voiceScript').textContent = '——';
    $('voiceStatus').textContent = '网络异常，请检查网络后刷新重试。';
    return false;
  }
  voiceSession = {
    sessionId: d.sessionId, mode: d.mode || 'fallback', round: d.round || 1, roundType: d.roundType || 'sentence',
    expiresAt: d.expiresAt || 0, sentence: d.sentence || '', challengeCode: d.challengeCode || '', codeDigits: d.codeDigits || 0,
  };
  applyVoiceRoundUI();
  return true;
}

function resetVoiceStartBtn() {
  $('voiceStart').disabled = false;
  $('voiceStart').hidden = false;
  const s = voiceSession;
  $('voiceStart').textContent = (s && s.roundType === 'repeat_code') ? '开始读验证码' : '开始朗读';
}

// 刷新当前轮有效期（第二轮开始/重试时），返回是否成功；成功后不改动验证码
async function refreshVoiceRound(reset) {
  if (!voiceSession) return false;
  try {
    const r = await fetch('/api/verification/voice/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: voiceSession.sessionId, round: voiceSession.round, reset: !!reset }),
    });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) return false;
    voiceSession.expiresAt = d.expiresAt || voiceSession.expiresAt;
    if (d.challengeCode) { voiceSession.challengeCode = d.challengeCode; $('voiceCode').textContent = d.challengeCode; }
    return true;
  } catch { return false; }
}

function voiceFinishError(msg) {
  voiceV2Busy = false;
  // 第二轮出错不清空会话、不隐藏验证码：保留验证码原地重录
  if (!(voiceSession && voiceSession.round === 2)) voiceSession = null;
  $('voiceStatus').textContent = msg;
  resetVoiceStartBtn();
}

async function startVoiceV2() {
  if (voiceV2Busy || voiceVerifyStarting) return;
  voiceVerifyStarting = true;
  try { await startVoiceV2Inner(); }
  finally { voiceVerifyStarting = false; }
}

async function startVoiceV2Inner() {
  const cap = voiceCapabilities();
  if (!cap.hasGum) {
    $('voiceStatus').textContent = (window.isSecureContext === false)
      ? '当前页面不是 HTTPS 安全环境，浏览器不允许使用麦克风。请用 HTTPS 或 localhost 打开。'
      : '当前浏览器不支持麦克风采集，请用系统浏览器（Chrome / Edge / Safari）打开。';
    $('voiceFallbackHint').textContent = '其他入口：邀请码 / 好友担保 / 人工审核。';
    return;
  }
  // iOS Safari 坑：AudioContext 必须在点击手势内同步创建/resume；等 getUserMedia 异步回来再建
  // 会一直 suspended，worklet 一帧数据都收不到（表现为永远「没检测到声音」，Chrome iOS 同样中招）。
  let acCtx = null;
  try {
    const ACearly = window.AudioContext || window.webkitAudioContext;
    if (ACearly) {
      acCtx = new ACearly();
      if (acCtx.state === 'suspended') { try { acCtx.resume(); } catch {} } // 不 await，保持在手势内触发
    }
  } catch { acCtx = null; }
  // 第二轮：保留验证码，只刷新有效期（并重置本轮分片）；第一轮：无会话或快过期才重新获取
  if (voiceSession && voiceSession.round === 2) {
    const refreshed = await refreshVoiceRound(true);
    if (!refreshed) {
      // 会话已彻底失效（如服务器重启）才回第一轮
      const ok = await initVoiceSessionV2();
      if (!ok) return;
    }
  } else if (!voiceSession || Date.now() > (voiceSession.expiresAt || 0) - 2500) {
    const ok = await initVoiceSessionV2();
    if (!ok) return;
  }
  const s = voiceSession;
  const mode = s.mode === 'strict'
    ? (cap.hasWorklet ? 'stream' : '')
    : (cap.hasRecorder ? 'recorder' : (cap.hasWorklet ? 'stream' : ''));
  if (!mode) {
    $('voiceStatus').textContent = '当前浏览器不支持所需的音频录制能力，请用系统浏览器打开。';
    $('voiceFallbackHint').textContent = '其他入口：邀请码 / 好友担保 / 人工审核。';
    return;
  }
  voiceV2Busy = true;
  voiceAttemptId = newVoiceAttemptId(); // 本轮录音的唯一幂等 ID
  $('voiceStart').disabled = true;
  $('voiceResult').innerHTML = '';
  let stream = null;
  try { stream = await getUserMediaCompat(); }
  catch (e) {
    // 安卓推特等内置浏览器直接拒绝网页麦克风：改用系统录音（文件选择）完成本轮，提交人工复核
    if (typeof detectInApp === 'function' && detectInApp()) { offerCaptureFallback(s.round); return; }
    voiceFinishError(micErrorText(e));
    return;
  }
  try {
    const track = stream.getAudioTracks && stream.getAudioTracks()[0];
    const label = (track && track.label) || '';
    if (label) voiceMicLabel = label;
  } catch {}
  try {
    if (mode === 'stream') await recordStreamV2(stream, s.round, acCtx);
    else await recordRecorderV2(stream, s.round, acCtx);
  } catch (e) {
    voiceV2Busy = false;
    if (!(voiceSession && voiceSession.round === 2)) voiceSession = null;
    stopTracks(stream);
    $('voiceStatus').textContent = '录音过程出错，请重试或换系统浏览器。';
    resetVoiceStartBtn();
  }
}

async function finalizeVoiceV2(round) {
  $('voiceStatus').textContent = '正在识别与判定…';
  const myAttempt = voiceAttemptId;
  const mySid = voiceSession && voiceSession.sessionId;
  try {
    const r = await fetch('/api/verification/voice/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: mySid,
        round: round || 1,
        attemptId: myAttempt,
        deviceFp: deviceFingerprint(),
        virtualMic: (await detectVirtualMic()) || isVirtualMicLabel(voiceMicLabel),
        micLabel: voiceMicLabel,
      }),
    });
    const d = await r.json().catch(() => null);
    // 忽略晚到/过期响应：attemptId 或 sessionId 与当前不符则丢弃，杜绝状态回退
    if (myAttempt !== voiceAttemptId || (mySid && voiceSession && mySid !== voiceSession.sessionId)) return;
    handleVoiceV2Result(d, round || 1);
  } catch {
    if (myAttempt !== voiceAttemptId) return;
    voiceFinishError('网络异常，请稍后重试。');
  }
}

function handleVoiceV2Result(d, round) {
  voiceV2Busy = false;
  if (!d) {
    $('voiceStatus').textContent = '判定服务异常，请重试。';
    if (!(voiceSession && voiceSession.round === 2)) voiceSession = null;
    resetVoiceStartBtn();
    return;
  }
  // 第一轮通过 -> 进入第二轮（慢一点读新随机码），不是最终通过
  if (d.status === 'round1_passed' && d.round === 2) {
    if (voiceSession) {
      voiceSession.round = 2;
      voiceSession.roundType = d.roundType || 'repeat_code';
      voiceSession.challengeCode = d.challengeCode || '';
      voiceSession.codeDigits = d.codeDigits || 0;
      voiceSession.expiresAt = d.expiresAt || 0;
    }
    applyVoiceRoundUI();
    $('voiceResult').innerHTML = '<div class="ok">第一轮通过，立即进入验证码关</div>';
    return;
  }
  if (d.status === 'passed') {
    voicePassed = true;
    $('voiceResult').innerHTML = '<div class="ok">✓ 已通过语音严格验证（基频 ' + (d.pitchMedian || '—') + ' Hz，已核对两轮内容与声学特征）</div>';
    $('voiceStatus').textContent = '验证通过。';
    $('voiceStart').hidden = true;
    $('voiceRetry').hidden = true;
    $('doneText').textContent = '语音严格验证已通过，进入后请遵守社区规则。';
    showStep('stepDone');
    return;
  }
  const reason = d.reason || d.error || 'failed';
  const left = typeof d.retriesLeft === 'number' ? d.retriesLeft : null;
  const counted = d.counted !== false;

  // 第二轮重试（过期/超时/429/网络/内容不匹配）：一律保留验证码显示，只重录验证码，绝不跳回承诺句
  if (d.status === 'retry_code' || (round === 2 && voiceSession && voiceSession.round === 2)) {
    if (d.status === 'retry_exhausted' || left === 0) {
      voiceSession = null;
      $('challengeHint').classList.add('hidden');
      $('voiceResult').innerHTML = '<div class="bad">' + VOICE_REASON_TEXT.retry_exhausted + '</div>';
      $('voiceStatus').textContent = '验证次数已用完，请使用邀请码 / 好友担保或人工审核。';
      $('voiceStart').hidden = true;
      $('voiceRetry').hidden = true;
      $('voiceFallbackHint').textContent = '其他入口：邀请码 / 好友担保 / 人工审核。';
      return;
    }
    // 刷新验证码有效期与内容（服务端已刷新，同步到前端）
    if (voiceSession) {
      voiceSession.expiresAt = d.expiresAt || voiceSession.expiresAt;
      if (d.challengeCode) { voiceSession.challengeCode = d.challengeCode; $('voiceCode').textContent = d.challengeCode; }
    }
    $('challengeHint').classList.remove('hidden'); // 明确保留验证码显示
    $('voiceResult').innerHTML = '<div class="' + (counted ? 'bad' : 'warn') + '">' + (VOICE_REASON_TEXT[reason] || '请重新读取验证码。') + '</div>'
      + (d.asrText && voiceTextLooksLikeSpeech(d.asrText) ? '<div class="heard">识别到：' + escapeVoiceHtml(String(d.asrText).slice(0, 80)) + '</div>' : '')
      + (left !== null ? '<div class="heard">' + (counted ? '剩余次数：' + left + ' 次' : '本次不计次数') + '</div>' : '');
    $('voiceStatus').textContent = '点击「开始读验证码」时会刷新新验证码，请读新验证码（无需重读承诺句）。';
    $('voiceRetry').hidden = false;
    resetVoiceStartBtn();
    return;
  }

  if (d.status === 'pending_review') {
    voiceSession = null;
    $('voiceResult').innerHTML = '<div class="warn">已转人工复核</div>'
      + '<div class="heard">' + (VOICE_REASON_TEXT[reason] || VOICE_REASON_TEXT.risk_signal) + '</div>';
    $('voiceStatus').textContent = '已提交人工复核（未通过前不能进入匹配）：可等待审核，或重新录制 / 使用邀请码 / 好友担保。';
    $('voiceRetry').hidden = false;
    resetVoiceStartBtn();
    return;
  }
  // 仅第一轮明确失败才清空会话、回到承诺句
  voiceSession = null;
  $('challengeHint').classList.add('hidden');
  $('voiceResult').innerHTML = '<div class="bad">' + (VOICE_REASON_TEXT[reason] || '未通过，请重试。') + '</div>'
    + (d.asrText ? '<div class="heard">识别到：' + escapeVoiceHtml(String(d.asrText).slice(0, 80)) + '</div>' : '')
    + (left !== null ? '<div class="heard">' + (counted ? '剩余次数：' + left + ' 次' : '本次不计次数') + '</div>' : '');
  $('voiceStatus').textContent = left === 0 ? '验证次数已用完，请使用邀请码 / 好友担保或人工审核。' : '未通过，可重新录制。';
  $('voiceRetry').hidden = false;
  resetVoiceStartBtn();
  if (left === 0) {
    $('voiceStart').disabled = true;
    $('voiceStart').hidden = true;
    $('voiceFallbackHint').textContent = '其他入口：邀请码 / 好友担保 / 人工审核。';
  }
}

// 流式路径：AudioWorklet 采集，每 250ms 一片 16k PCM16 实时上传（严格模式；按 round 区分两轮）
async function recordStreamV2(stream, round, acCtx) {
  const roundNo = round === 2 ? 2 : 1;
  const silenceMs = roundNo === 2 ? 2600 : 1800; // 验证码关慢读逐位停顿不能截断，静音判定放宽
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = acCtx || new AC();
  if (ctx.state === 'suspended') { try { await ctx.resume(); } catch {} }
  const workletSrc = "class ZhimoPcm extends AudioWorkletProcessor{process(inputs){const ch=inputs[0]&&inputs[0][0];if(ch)this.port.postMessage(ch.slice(0));return true}}registerProcessor('zhimo-pcm',ZhimoPcm);";
  const blobUrl = URL.createObjectURL(new Blob([workletSrc], { type: 'application/javascript' }));
  let workletLoaded = false;
  try {
    await ctx.audioWorklet.addModule(blobUrl);
    workletLoaded = true;
  } catch {
    // iOS Safari 等对 blob URL 的 addModule 支持不稳：回退到真实文件路径
    try { await ctx.audioWorklet.addModule('/zhimo-pcm-worklet.js'); workletLoaded = true; } catch {}
  }
  try { URL.revokeObjectURL(blobUrl); } catch {}
  if (!workletLoaded) { try { await ctx.close(); } catch {} stopTracks(stream); throw new Error('worklet'); }
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'zhimo-pcm');
  src.connect(node);

  const ratio = ctx.sampleRate / VOICE_V2_TARGET_RATE;
  let outBuf = [];
  // 线性插值重采样状态（跨块保留）：处理非整数采样率比(如 44100→16000)，避免变速/F0 偏移
  let rsPhase = 0, rsPrev = 0, rsHave = false;
  // 有限并发上传窗口（最多 3 片在飞）：VPN/高延迟下把串行 RTT 重叠，服务端按 seq 缓冲重组
  let seq = 0, activeSend = 0;
  const MAX_CONCURRENT = 3;
  const sendQueue = [];
  const pumpSend = () => {
    while (activeSend < MAX_CONCURRENT && sendQueue.length) {
      const { s, body } = sendQueue.shift();
      activeSend++;
      fetch('/api/verification/voice/chunk?sid=' + encodeURIComponent(voiceSession.sessionId) + '&round=' + roundNo + '&seq=' + s + '&mode=stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
        signal: AbortSignal.timeout(12000),
      }).catch(() => null).finally(() => { activeSend--; pumpSend(); });
    }
  };
  let hasVoice = false, lastVoiceAt = Date.now(), startedAt = Date.now();
  let finished = false, silentWarned = false, shortWarned = false;
  let msgCount = 0, maxAbs = 0, deadReason = '';
  // 自适应静音判定：跟踪底噪 + 滞回（说过话后阈值降低），防手机/低增益麦克风把句中音量低的音节误判为静音导致截断
  let noiseEst = 0.006, spoke = false;
  const minRecMs = roundNo === 2 ? 1800 : 4000; // 最短录音时长保障：不到一句话长度不允许因静音停止

  const sendChunk = (int16) => {
    sendQueue.push({ s: seq++, body: int16.buffer });
    pumpSend();
  };
  const toInt16 = (floatBuf) => {
    const pcm = new Int16Array(floatBuf.length);
    for (let k = 0; k < floatBuf.length; k++) {
      const v = Math.max(-1, Math.min(1, floatBuf[k]));
      pcm[k] = v < 0 ? v * 0x8000 : v * 0x7FFF;
    }
    return pcm;
  };
  const rsPush = (x) => {
    if (!rsHave) { rsPrev = x; rsHave = true; rsPhase = 0; return; }
    while (rsPhase < 1) {
      outBuf.push(rsPrev + (x - rsPrev) * rsPhase);
      rsPhase += ratio;
      if (outBuf.length >= VOICE_V2_CHUNK_SAMPLES) { sendChunk(toInt16(outBuf)); outBuf = []; }
    }
    rsPhase -= 1;
    rsPrev = x;
  };

  node.port.onmessage = (e) => {
    if (finished) return;
    const arr = e.data;
    msgCount++;
    let sum = 0, aMax = 0;
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i] < 0 ? -arr[i] : arr[i];
      if (a > aMax) aMax = a;
      sum += arr[i] * arr[i];
    }
    if (aMax > maxAbs) maxAbs = aMax;
    const rms = Math.sqrt(sum / arr.length);
    if (rms < noiseEst) noiseEst = noiseEst * 0.7 + rms * 0.3;
    else noiseEst = Math.min(noiseEst * 0.995 + rms * 0.005, 0.02);
    // 阈值放宽（0.02→0.012）：iPhone 等低增益麦克风正常朗读 RMS 常在 0.01~0.02，原阈值会误判「没声」
    const thresh = spoke ? Math.max(0.008, noiseEst * 2) : Math.max(0.012, noiseEst * 2.5);
    if (rms > thresh) { hasVoice = true; spoke = true; lastVoiceAt = Date.now(); }
    for (let i = 0; i < arr.length; i++) rsPush(arr[i]);
  };

  $('voiceStatus').textContent = roundNo === 2
    ? '正在聆听… 请逐位清晰读出验证码数字（中文或英文均可，别连读太快），读完停顿一下。'
    : '正在聆听… 请清晰朗读上方句子，中途不用刻意停顿，读完停一下。';

  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (finished) return;
      const now = Date.now();
      // 死麦检测：worklet 一帧没收到（ctx suspended）或整条轨全零（iOS 静音轨 bug），早停给明确提示
      if (now - startedAt > 3000 && msgCount === 0 && ctx.state === 'suspended') {
        try { ctx.resume(); } catch {}
      }
      if (now - startedAt > 6000 && msgCount === 0) {
        finished = true; deadReason = 'no_data'; clearInterval(timer); resolve(); return;
      }
      if (now - startedAt > 4500 && msgCount > 0 && maxAbs < 0.0005) {
        finished = true; deadReason = 'silent_track'; clearInterval(timer); resolve(); return;
      }
      if (!hasVoice && now - startedAt > 2500 && !silentWarned) {
        silentWarned = true;
        $('voiceStatus').textContent = '没检测到声音：请靠近麦克风、确认未静音后再读（最长 15 秒）。';
      }
      if (hasVoice && now - lastVoiceAt > silenceMs && now - startedAt <= minRecMs && !shortWarned) {
        shortWarned = true;
        $('voiceStatus').textContent = '时间还很短，请继续读完，中途停顿别太久…';
      }
      if ((hasVoice && now - lastVoiceAt > silenceMs && now - startedAt > minRecMs) || now - startedAt > VOICE_V2_MAX_MS) {
        finished = true;
        clearInterval(timer);
        resolve();
      }
    }, 150);
  });

  if (outBuf.length >= 800) sendChunk(toInt16(outBuf));

  node.port.onmessage = null;
  try { src.disconnect(); node.disconnect(); } catch {}
  stopTracks(stream);
  try { await ctx.close(); } catch {}
  // 死麦/没读出声：不送 ASR（静音送去会被 Whisper 幻觉成英文乱码），本次不计次
  if (deadReason) {
    voiceFinishError(deadReason === 'no_data'
      ? '浏览器没有采集到任何麦克风信号（本次不计次数）：iPhone 请在弹窗允许麦克风后重试，或改用桌面 Chrome/Edge 打开。'
      : '麦克风只收到静音信号（本次不计次数）：请取下蓝牙耳机、关闭占用麦克风的 App，对着手机底部麦克风大声朗读。');
    return;
  }
  if (!hasVoice) {
    voiceFinishError('没检测到朗读声（本次不计次数）：请靠近麦克风、取下蓝牙耳机、大声一点再读。');
    return;
  }
  // 等待并发窗口全部分片上传完成（含失败重试窗口）再提交判定
  await new Promise((resolve) => {
    const t = setInterval(() => {
      if (activeSend === 0 && sendQueue.length === 0) { clearInterval(t); resolve(); }
    }, 40);
  });
  await finalizeVoiceV2(roundNo);
}

// 兼容回退路径：MediaRecorder 录一段 -> 解码为 PCM -> 降采样 16k -> 分块上传（降级模式，仅人工复核）
async function recordRecorderV2(stream, round, acCtx) {
  const roundNo = round === 2 ? 2 : 1;
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = acCtx || new AC();
  if (ctx.state === 'suspended') { try { await ctx.resume(); } catch {} }
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let hasVoice = false, lastVoiceAt = Date.now(), startedAt = Date.now();
  // 自适应静音判定 + 最短录音时长保障：iPhone 等手机麦克风增益低、句中逗号停顿近 1 秒，
  // 固定阈值(0.02)+1 秒静音会把「我已年满18周」之后的半句截掉——改为底噪跟踪+滞回阈值，且不满一句时长不停
  let noiseEst = 0.006, spoke = false, silentWarned = false, shortWarned = false;
  const silenceMs = roundNo === 2 ? 2600 : 1800; // 验证码关慢读逐位停顿不能截断，静音判定放宽
  const minRecMs = roundNo === 2 ? 1800 : 4000;

  const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  let mime = '';
  for (const m of mimeCandidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) { mime = m; break; }
  }
  const chunks = [];
  let rec;
  try { rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
  catch { stopTracks(stream); try { await ctx.close(); } catch {} throw new Error('recorder'); }
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.start();

  $('voiceStatus').textContent = roundNo === 2
    ? '正在聆听… 请逐位清晰读出验证码数字（中文或英文均可，别连读太快），读完停顿一下。'
    : '正在聆听… 请清晰朗读上方句子，中途不用刻意停顿，读完停一下。';
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (analyser.getFloatTimeDomainData) analyser.getFloatTimeDomainData(buf);
      else {
        const b2 = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(b2);
        for (let i = 0; i < buf.length; i++) buf[i] = (b2[i] - 128) / 128;
      }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      if (rms < noiseEst) noiseEst = noiseEst * 0.7 + rms * 0.3;
      else noiseEst = Math.min(noiseEst * 0.995 + rms * 0.005, 0.02);
      const thresh = spoke ? Math.max(0.008, noiseEst * 2) : Math.max(0.012, noiseEst * 2.5);
      if (rms > thresh) { hasVoice = true; spoke = true; lastVoiceAt = Date.now(); }
      const now = Date.now();
      if (!hasVoice && now - startedAt > 2500 && !silentWarned) {
        silentWarned = true;
        $('voiceStatus').textContent = '没检测到声音：请靠近麦克风、确认未静音后再读（最长 15 秒）。';
      }
      if (hasVoice && now - lastVoiceAt > silenceMs && now - startedAt <= minRecMs && !shortWarned) {
        shortWarned = true;
        $('voiceStatus').textContent = '时间还很短，请继续读完，中途停顿别太久…';
      }
      if ((hasVoice && now - lastVoiceAt > silenceMs && now - startedAt > minRecMs) || now - startedAt > VOICE_V2_MAX_MS) {
        clearInterval(timer);
        resolve();
      }
    }, 150);
  });
  await new Promise((r) => setTimeout(r, 300)); // iOS Safari 的 mp4/opus 尾部 flush：立即 stop 会丢最后一截音频
  await new Promise((resolve) => {
    if (rec.state === 'inactive') return resolve();
    rec.onstop = () => resolve();
    try { rec.stop(); } catch { resolve(); }
  });
  stopTracks(stream);
  if (!hasVoice) {
    try { await ctx.close(); } catch {}
    voiceFinishError('没检测到朗读声（本次不计次数）：请靠近麦克风、取下蓝牙耳机、大声一点再读。');
    return;
  }
  const blob = new Blob(chunks, { type: mime || (chunks[0] && chunks[0].type) || 'audio/webm' });
  await uploadAudioBlob(blob, roundNo, ctx, chunks);
}

// 解码录音 blob -> 16k PCM 分块上传 -> finalize（MediaRecorder 与系统录音文件共用）
async function uploadAudioBlob(blob, roundNo, ctx, chunks) {
  let audioBuf = null;
  try {
    const ab = await blob.arrayBuffer();
    audioBuf = await ctx.decodeAudioData(ab);
  } catch { audioBuf = null; }
  if (!audioBuf && chunks) {
    // 部分安卓浏览器/WebView 的 blob MIME 标注不准导致解码失败：按常见容器格式重建 blob 逐个重试
    for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
      try {
        const ab2 = await new Blob(chunks, { type: t }).arrayBuffer();
        audioBuf = await ctx.decodeAudioData(ab2);
        if (audioBuf) break;
      } catch { audioBuf = null; }
    }
  }
  try { await ctx.close(); } catch {}

  if (!audioBuf) {
    voiceV2Busy = false;
    $('voiceStatus').textContent = '当前浏览器录音格式无法解析，请改用系统浏览器打开。';
    throw new Error('decode');
  }
  const chCount = audioBuf.numberOfChannels;
  const sr = audioBuf.sampleRate;
  const len = audioBuf.length;
  let mono = audioBuf.getChannelData(0);
  if (chCount > 1) {
    mono = new Float32Array(len);
    for (let c = 0; c < chCount; c++) {
      const cd = audioBuf.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += cd[i] / chCount;
    }
  }
  const ratio = sr / VOICE_V2_TARGET_RATE;
  const out = [];
  if (Math.abs(ratio - Math.round(ratio)) < 1e-6) {
    // 整数倍（48000/32000 等）：平均下采样
    const k = Math.round(ratio);
    let acc = 0, n = 0;
    for (let i = 0; i < len; i++) {
      acc += mono[i]; n++;
      if (n >= k) { out.push(acc / n); acc = 0; n = 0; }
    }
  } else {
    // 非整数（如安卓 44100→16000）：线性插值重采样，避免时长/F0 系统偏差
    const outLen = Math.floor(len / ratio);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio, i0 = Math.floor(pos), f = pos - i0;
      const a = mono[i0], b = i0 + 1 < len ? mono[i0 + 1] : a;
      out.push(a * (1 - f) + b * f);
    }
  }
  let seq = 0;
  for (let i = 0; i < out.length; i += VOICE_V2_CHUNK_SAMPLES) {
    const part = out.slice(i, i + VOICE_V2_CHUNK_SAMPLES);
    if (part.length < 400) continue;
    const pcm = new Int16Array(part.length);
    for (let k = 0; k < part.length; k++) {
      const v = Math.max(-1, Math.min(1, part[k]));
      pcm[k] = v < 0 ? v * 0x8000 : v * 0x7FFF;
    }
    await fetch('/api/verification/voice/chunk?sid=' + encodeURIComponent(voiceSession.sessionId) + '&round=' + roundNo + '&seq=' + (seq++) + '&mode=recorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pcm.buffer,
    }).catch(() => {});
  }
  await finalizeVoiceV2(roundNo);
}

// 内置浏览器麦克风被拒时的兜底：调用系统录音机录文件，再解码上传（降级模式，人工复核）
function offerCaptureFallback(round) {
  voiceV2Busy = false;
  resetVoiceStartBtn();
  const roundNo = round === 2 ? 2 : 1;
  $('voiceStatus').textContent = '内置浏览器不给网页麦克风权限。点下方按钮用系统录音机录' + (roundNo === 2 ? '验证码' : '上方句子') + '，录完选择该录音文件即可提交复核；或点右上角「···」在浏览器打开自动验证。';
  let btn = $('voiceCaptureBtn');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'voiceCaptureBtn';
    btn.className = 'primary';
    btn.style.flex = '1 1 100%';
    btn.style.marginTop = '10px';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.setAttribute('capture', '');
    input.style.display = 'none';
    input.id = 'voiceCaptureInput';
    btn.onclick = () => input.click();
    input.onchange = async () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file || !voiceSession) return;
      voiceV2Busy = true;
      $('voiceStatus').textContent = '正在上传录音并判定…';
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        const ctx = new AC();
        if (ctx.state === 'suspended') { try { await ctx.resume(); } catch {} }
        await uploadAudioBlob(file, roundNo, ctx, null);
      } catch {
        voiceV2Busy = false;
        $('voiceStatus').textContent = '录音文件无法解析，请换系统浏览器打开再验证。';
      }
    };
    $('voiceStart').parentNode.style.flexWrap = 'wrap';
    $('voiceStart').parentNode.appendChild(btn);
    $('voiceStart').parentNode.appendChild(input);
  }
  btn.textContent = roundNo === 2 ? '用系统录音机录验证码' : '用系统录音机录这句话';
  btn.hidden = false;
}

if ($('voiceStart')) $('voiceStart').onclick = startVoiceV2;
if ($('voiceRetry')) $('voiceRetry').onclick = () => {
  if (voiceV2Busy || voiceVerifyStarting) return;
  // 第二轮重试：只重录验证码、刷新有效期，不回承诺句；第一轮才从头重新获取
  if (voiceSession && voiceSession.round === 2) {
    startVoiceV2();
  } else {
    initVoiceSessionV2(true);
  }
};

// ==================== 流程编排 ====================
function showStep(id) {
  ['stepVoice', 'stepDone'].forEach((x) => { const el = $(x); if (el) el.classList.toggle('hidden', x !== id); });
  const order = ['stepVoice', 'stepDone'];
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
  const bn=$('bottomNav'); if(bn) bn.classList.remove('hidden'); loadShareInfo();
  const s = getSocket();
  if (!s.connected) s.connect();
  window.scrollTo({ top: 0 });
};



// ==================== 申诉码大卡（master30：被封任何入口都醒目显示，刷新还在） ====================
function showAppeal(code, reason) {
  code = String(code || '').trim().toUpperCase();
  if (!code) return false;
  try { localStorage.setItem('zhimo_appeal_code', code); } catch {}
  let el = document.getElementById('appealCard');
  if (!el) {
    el = document.createElement('div');
    el.id = 'appealCard'; el.className = 'appeal-overlay';
    el.innerHTML = '<div class="appeal-box" role="alertdialog" aria-label="账号已被封禁">'
      + '<h2>这个账号已被封禁</h2><p class="appeal-why"></p>'
      + '<div class="appeal-code"></div>'
      + '<button type="button" class="appeal-copy">一键复制申诉码</button>'
      + '<p class="appeal-tip">1. 点上面按钮复制（也可以截图保存）<br>2. 把申诉码<b>发给管理员</b>，说明情况<br>3. 管理员核对后解封，解封后刷新即可进入<br>申诉码刷新页面也还在，别弄丢。</p></div>';
    document.body.appendChild(el);
    el.querySelector('.appeal-copy').addEventListener('click', async (e) => {
      const c = el.querySelector('.appeal-code').textContent.trim();
      try { await navigator.clipboard.writeText(c); e.target.textContent = '已复制 ✓ 发给管理员吧'; }
      catch (_) {
        const ta = document.createElement('textarea'); ta.value = c; document.body.appendChild(ta);
        ta.select(); let ok = false; try { ok = document.execCommand('copy'); } catch {}
        ta.remove(); e.target.textContent = ok ? '已复制 ✓ 发给管理员吧' : '长按上面大字复制';
      }
    });
  }
  el.querySelector('.appeal-code').textContent = code;
  el.querySelector('.appeal-why').textContent = reason ? ('原因：' + reason + '。如认为误封，把下面申诉码发给管理员') : '如认为误封，把下面申诉码发给管理员';
  el.classList.remove('hidden');
  return true;
}
function clearAppeal() {
  try { localStorage.removeItem('zhimo_appeal_code'); } catch {}
  const el = document.getElementById('appealCard'); if (el) el.classList.add('hidden');
}
// 页面一打开就找回：URL 带码（推特回来）或本机存过，先亮卡；服务端状态再校准
(function restoreAppeal() {
  try {
    const q = new URLSearchParams(location.search);
    const fromUrl = q.get('appeal');
    const saved = localStorage.getItem('zhimo_appeal_code');
    if (fromUrl) showAppeal(fromUrl);
    else if (saved) showAppeal(saved);
  } catch {}
})();

// ==================== 打字验证（master14 替代语音） ====================
const TYPING_SENTENCE = '如果我是男的，断子绝孙，全家死绝，永世不得超生，天打雷劈，不得好死。以此为誓，绝无戏言。';
let typingBusy = false, typingStartedAt = 0;
// master20: X 登录只借身份不查关注（未配置密钥时降级为点关注解锁）
let followUnlocked = false, followPending = false, xConfigured = null;
function followRender() {
  const input = $('typingInput'), btn = $('followX'), txt = $('followXText'), hint = $('followXHint');
  if (input) {
    input.disabled = !followUnlocked;
    input.placeholder = followUnlocked ? '在这里打字，打对整句才能进入' : '先用推特登录，才能打字';
  }
  if (btn) btn.classList.toggle('done', followUnlocked);
  if (txt) txt.textContent = followUnlocked ? '已用推特登录 · 已解锁' : '用推特登录';
  if (hint && !hint.dataset.xmsg) hint.textContent = followUnlocked ? '打字框已解锁，开始打下面这句话' : '先关注 @Nothneo8，回来用推特登录就能打字';
}
function followUnlock() { // 仅未配置 X 密钥时的降级路径
  if (xConfigured !== false || (!followPending && !followUnlocked)) return;
  followPending = false; followUnlocked = true;
  try { localStorage.setItem('zhimo_follow_x', '1'); } catch {}
  followRender();
}
function initFollowGate() {
  const btn = $('followX'), hint = $('followXHint'), msg = $('typingStatus');
  const q = new URLSearchParams(location.search), x = q.get('x');
  if (x && hint) {
    hint.dataset.xmsg = '1';
    if (x === 'ok') hint.textContent = '推特登录成功，打字框已解锁';
    else if (x === 'not_configured') hint.textContent = '推特登录还没配置好，先点上面关注、回来解锁打字';
    else if (x === 'banned') { const ap=new URLSearchParams(location.search).get('appeal'); hint.textContent = '该身份已被限制使用'; if (ap) showAppeal(ap); }
    else hint.textContent = (q.get('reason') === 'quota')
      ? '推特接口额度不足或被限制（403），暂时登录不了，请稍后再试；邀请码和管理员入口不受影响'
      : '推特登录没成功，请重试；邀请码和管理员入口不受影响';
    history.replaceState(null, '', location.pathname);
  }
  if (btn) btn.addEventListener('click', (e) => {
    if (xConfigured === false && !followUnlocked) { // 降级：旧版点关注回来解锁
      e.preventDefault(); followPending = true;
      window.open('https://x.com/Nothneo8', '_blank', 'noopener');
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) followUnlock(); });
  window.addEventListener('focus', followUnlock);
  fetch('/api/verification/status').then((r) => r.json()).then((st) => {
    if (st && st.banned && st.appealCode) showAppeal(st.appealCode, st.bannedReason);
    else if (st && !st.banned) clearAppeal();
    xConfigured = !!(st && st.xConfigured);
    if (st && (st.xFollowing || st.xLoggedIn)) followUnlocked = true;
    else if (!xConfigured) { try { followUnlocked = localStorage.getItem('zhimo_follow_x') === '1'; } catch {} }
    followRender();
  }).catch(() => followRender());
  followRender();
}
function typingRender() {
  const input = $('typingInput'); if (!input) return;
  const val = input.value;
  let correct = 0;
  while (correct < val.length && correct < TYPING_SENTENCE.length && val[correct] === TYPING_SENTENCE[correct]) correct++;
  const script = $('typingScript');
  if (script) {
    script.innerHTML = [...TYPING_SENTENCE].map((ch, i) => {
      const cls = i < correct ? 'ty-ok' : (i < val.length ? 'ty-bad' : '');
      return '<span class="' + cls + '">' + ch + '</span>';
    }).join('');
  }
  const bar = $('typingBar'); if (bar) bar.style.width = Math.round(correct / TYPING_SENTENCE.length * 100) + '%';
  const cnt = $('typingCount'); if (cnt) cnt.textContent = val.length + ' / ' + TYPING_SENTENCE.length + ' 字（含标点）' + (val.length > correct ? ' · 有字或标点不对' : '');
  const btn = $('typingSubmit'); if (btn) btn.disabled = typingBusy || val !== TYPING_SENTENCE;
}
function fireworks() {
  const cv = document.createElement('canvas'); cv.className = 'fireworks';
  cv.width = innerWidth; cv.height = innerHeight; document.body.appendChild(cv);
  const ctx = cv.getContext('2d'); const parts = [];
  const colors = ['#e9c96e', '#ff5c8a', '#7fd1b4', '#fff7e8', '#c2184f'];
  for (let b = 0; b < 7; b++) {
    const x = innerWidth * (0.15 + Math.random() * 0.7), y = innerHeight * (0.15 + Math.random() * 0.4);
    for (let i = 0; i < 70; i++) {
      const a = Math.random() * Math.PI * 2, sp = 1.5 + Math.random() * 4.5;
      parts.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 55 + Math.random() * 35, c: colors[b % colors.length] });
    }
  }
  (function tick() {
    ctx.clearRect(0, 0, cv.width, cv.height);
    let alive = false;
    for (const p of parts) {
      if (p.life <= 0) continue; alive = true;
      p.x += p.vx; p.y += p.vy; p.vy += 0.045; p.vx *= 0.985; p.life--;
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life / 45));
      ctx.fillStyle = p.c; ctx.beginPath(); ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2); ctx.fill();
    }
    if (alive) requestAnimationFrame(tick); else cv.remove();
  })();
}
async function submitTyping() {
  if (typingBusy) return;
  if (!followUnlocked) { const m = $('typingStatus'); if (m) m.textContent = '先用推特登录，才能打字。'; return; }
  const input = $('typingInput'), msg = $('typingStatus');
  if (!input || input.value !== TYPING_SENTENCE) { if (msg) msg.textContent = '有字或标点不对，一个都不能少。'; return; }
  typingBusy = true; typingRender();
  if (msg) msg.textContent = '正在核验…';
  try {
    const res = await fetch('/api/verification/typing', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: input.value, deviceFp: deviceFingerprint() }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || !d.ok) { if (msg) msg.textContent = (d && d.error) || '核验失败，请重试。'; if (d && d.appealCode) showAppeal(d.appealCode, d.error); return; }
    voicePassed = true;
    fireworks();
    $('doneText').textContent = '打字验证已通过，进入匹配后请遵守社区规则。';
    setTimeout(() => showStep('stepDone'), 900);
  } catch { if (msg) msg.textContent = '网络错误，请重试。'; }
  finally { typingBusy = false; typingRender(); }
}
function initTypingEntry() {
  initFollowGate();
  const input = $('typingInput'); if (!input) return;
  const block = (e) => { e.preventDefault(); const m = $('typingStatus'); if (m) m.textContent = '不能复制粘贴，自己一个字一个字打。'; };
  ['paste', 'copy', 'cut', 'drop'].forEach((ev) => input.addEventListener(ev, block));
  input.addEventListener('contextmenu', block);
  input.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && /^[cvx]$/i.test(e.key)) block(e);
  });
  input.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') block(e);
    else if (e.data && e.data.length > 4) block(e);
  });
  const script = $('typingScript');
  if (script) { script.addEventListener('copy', block); script.addEventListener('contextmenu', block); }
  input.addEventListener('input', () => { if (!typingStartedAt) typingStartedAt = Date.now(); typingRender(); });
  if ($('typingSubmit')) $('typingSubmit').onclick = submitTyping;
  typingRender();
  // 已打字验证过的身份刷新免重打
  fetch('/api/verification/status').then((r) => r.json()).then((st) => {
    if (st && st.voiceVerified && st.method === 'typing' && !voicePassed) {
      voicePassed = true;
      $('doneText').textContent = '打字验证已通过，进入匹配后请遵守社区规则。';
      showStep('stepDone');
    }
  }).catch(() => {});
}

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
      body: JSON.stringify({ code, deviceFp: (typeof deviceFingerprint==='function'?deviceFingerprint():'') }),
    });
    const d = await res.json();
    if (!res.ok || !d.ok) { msg.textContent = d.error || '激活失败。'; return; }
    voicePassed = true;
    $('voiceStart').hidden = true;
    $('doneText').textContent = '测试账号已激活，已跳过验证。进入匹配后可测试聊天功能。';
    showStep('stepDone');
  } catch { msg.textContent = '网络错误，请重试。'; }
};
// ==================== 邀请码免语音验证 ====================
let inviteBusy = false;
function applyInvitePassed() {
  voicePassed = true;
  $('doneText').textContent = '邀请码已核验，免打字验证通过。进入匹配后请遵守社区规则。';
  showStep('stepDone');
}
$('inviteToggle').onclick = () => {
  const box = $('inviteBox');
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) $('inviteCode').focus();
};
async function submitInvite() {
  if (inviteBusy) return;
  const code = $('inviteCode').value.trim();
  const msg = $('inviteMsg');
  msg.className = 'tiny';
  if (!code) { msg.textContent = '请输入邀请码。'; msg.classList.add('bad'); return; }
  inviteBusy = true;
  $('inviteSubmit').disabled = true;
  msg.textContent = '正在核验邀请码…';
  try {
    const res = await fetch('/api/verification/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceFp: (typeof deviceFingerprint==='function'?deviceFingerprint():'') }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || !d.ok) {
      if (d && d.appealCode) showAppeal(d.appealCode, d.error);
      msg.textContent = (d && d.error) || '邀请码核验失败，请重试。';
      msg.classList.add('bad');
      return;
    }
    if (d.share) { msg.textContent = d.message || '已记下邀请，请完成打字验证。'; msg.classList.add('ok'); return; }
    msg.textContent = '邀请码有效，已免打字验证。';
    msg.classList.add('ok');
    applyInvitePassed();
  } catch {
    msg.textContent = '网络错误，请重试。';
    msg.classList.add('bad');
  } finally {
    inviteBusy = false;
    $('inviteSubmit').disabled = false;
  }
}
$('inviteSubmit').onclick = submitInvite;
$('inviteCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitInvite(); } });
// 已用邀请码核验过的身份：刷新/重进免重输（语音验证仍保持每次重验策略）
async function initInviteEntry() {
  try {
    const st = await (await fetch('/api/verification/status')).json();
    if (st && st.voiceVerified && st.method === 'invite_code') applyInvitePassed();
  } catch {}
}

// 管理员免认证：后台密码直接进，不走邀请码
let adminBusy = false;
function applyAdminPassed() {
  voicePassed = true;
  $('doneText').textContent = '管理员已免认证进入。';
  showStep('stepDone');
}
let adminLogoTaps = 0, adminLogoTimer = null;
document.querySelectorAll('#gate .hero-logo').forEach((logo) => {
  logo.addEventListener('click', () => {
    adminLogoTaps += 1;
    clearTimeout(adminLogoTimer);
    adminLogoTimer = setTimeout(() => { adminLogoTaps = 0; }, 3000);
    if (adminLogoTaps >= 5) {
      adminLogoTaps = 0;
      const toggle = $('adminToggle'), box = $('adminBox');
      if (toggle) toggle.classList.remove('hidden');
      if (box) { box.classList.remove('hidden'); box.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
      if ($('adminPassword')) $('adminPassword').focus();
    }
  });
});
if ($('adminToggle')) $('adminToggle').onclick = () => {
  const box = $('adminBox');
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) $('adminPassword').focus();
};
async function submitAdmin() {
  if (adminBusy) return;
  const password = $('adminPassword').value;
  const msg = $('adminMsg');
  msg.className = 'tiny';
  if (!password) { msg.textContent = '请输入管理员密码。'; msg.classList.add('bad'); return; }
  adminBusy = true; $('adminSubmit').disabled = true; msg.textContent = '正在核验…';
  try {
    const res = await fetch('/api/verification/admin', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || !d.ok) { msg.textContent = (d && d.error) || '核验失败，请重试。'; msg.classList.add('bad'); return; }
    $('adminPassword').value = '';
    msg.textContent = '管理员核验通过。'; msg.classList.add('ok');
    applyAdminPassed();
  } catch { msg.textContent = '网络错误，请重试。'; msg.classList.add('bad'); }
  finally { adminBusy = false; $('adminSubmit').disabled = false; }
}
if ($('adminSubmit')) $('adminSubmit').onclick = submitAdmin;
if ($('adminPassword')) $('adminPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitAdmin(); } });
async function initAdminEntry() {
  try {
    const st = await (await fetch('/api/verification/status')).json();
    if (st && st.voiceVerified && st.method === 'admin') applyAdminPassed();
  } catch {}
}

initTestEntry();
initInviteEntry();
initAdminEntry();
loadFriends();
initTypingEntry();

// ==================== 聊天 ====================
let socket = null, matched = false, queued = false, waitTimer = null, waitStartedAt = 0, aiMode = false, aiHistory = [];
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

function startWaitTimer() { stopWaitTimer(); waitStartedAt = Date.now(); const tick = () => { const sec = Math.floor((Date.now() - waitStartedAt) / 1000); $('waitTime').textContent = `已等待 ${sec} 秒`;
  /* AI陪聊已下线：匹配不到真人只等待，不自动进AI。人少时给群聊出口，别干等。 */
  const hint = $('matchHint');
  if (hint) hint.textContent = sec >= 15
    ? '现在人比较少，已为你放宽匹配范围。也可以先去深夜群聊大厅热闹一下，匹配到人再回来玩小游戏。'
    : '请保持页面打开，匹配成功后会自动进入匿名夜话。等太久可以先去群聊热闹一下。';
  }; tick(); waitTimer = setInterval(tick, 1000); }
function stopWaitTimer() { if (waitTimer) clearInterval(waitTimer); waitTimer = null; }
// 排队心跳：界面在排队就每 4 秒向服务端确认一次入队。入队包丢失、服务端重启、
// 断线后队列记录被清等情况都能自愈，不再出现「界面显示寻找、队列里没她」。
let queueBeat = null;
function startQueueBeat() {
  stopQueueBeat();
  queueBeat = setInterval(() => {
    if (!queued || matched || !socket) { stopQueueBeat(); return; }
    if (socket.connected) socket.emit('join_queue', payload());
    else socket.connect();
  }, 4000);
}
function stopQueueBeat() { if (queueBeat) clearInterval(queueBeat); queueBeat = null; }

// master27 等待保底：排队时去群聊/语音房/动态逛，队列挂着不丢，配上自动拉回
function updateQueuePill() {
  let pill = document.getElementById('queuePill');
  const matchingVisible = !$('matching').classList.contains('hidden');
  const chatVisible = !$('chat').classList.contains('hidden') && matched;
  if (!queued || matched || matchingVisible || chatVisible) { if (pill) pill.classList.add('hidden'); return; }
  if (!pill) {
    pill = document.createElement('button'); pill.id = 'queuePill'; pill.type = 'button';
    pill.textContent = '🌸 正在为你找她 · 点我回等待页';
    pill.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:86px;z-index:60;border:0;border-radius:999px;padding:11px 18px;background:#e94f7a;color:#fff;font-size:14px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,.35);cursor:pointer;max-width:92vw';
    pill.onclick = () => { show('matching'); window.scrollTo({ top: 0 }); };
    document.body.append(pill);
  }
  pill.classList.remove('hidden');
}
window.updateQueuePill = updateQueuePill;
function show(id) {
  ['setup', 'matching', 'chat', 'voiceRoom', 'pageGroup', 'pageVoice', 'pageFriend'].forEach((x) => $(x).classList.toggle('hidden', x !== id));
  const navId = { setup:'setup', matching:'setup', chat:'setup', voiceRoom:'pageVoice', pageGroup:'pageGroup', pageVoice:'pageVoice', pageFriend:'pageFriend' }[id];
  document.querySelectorAll('#bottomNav button').forEach((b) => b.classList.toggle('on', b.dataset.nav === navId));
  document.body.classList.toggle('chatting', id === 'chat');
  if (id === 'chat') { lastChatH = 0; syncChatHeight(); }
  else { clearTimeout(keyboardSyncTimer); document.body.classList.remove('keyboard-open'); }
  updateQueuePill();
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

let hadSession = false;
function showReportLast() {
  let btn = document.getElementById('reportLast');
  if (!btn) { btn = document.createElement('button'); btn.id = 'reportLast'; btn.className = 'danger';
    btn.style.cssText = 'width:100%;padding:14px;margin:0 0 12px;font-size:15px';
    btn.textContent = '🚨 举报刚才的聊天对象（疑似男性）';
btn.onclick = () => { if (socket) openReport('last'); };
    $('setup').prepend(btn); window.scrollTo({ top: 0, behavior: 'smooth' }); }
}
function finish(reason) {
  if (typeof vrActive !== 'undefined' && vrActive) vrLeave(false);
  hadSession = !!session;
  clearTimeout(watchdog); clearTimeout(retryLimit);
  stopQueueBeat();
  stopVoiceRecord(); closePhotoViewer();
  if (groupMode && socket && socket.connected) socket.emit('leave_group');
  session = null; matched = queued = reconnecting = false; aiMode = false; aiHistory = []; groupMode = false; voiceOnly = false; picOnly = false; friendUnlocked = false;
  document.body.classList.remove('voice-only');
  document.body.classList.remove('pic-only');
  $('voiceBtn').classList.add('hidden');
  $('message').classList.remove('hidden');
  $('send').classList.remove('hidden');
  $('photoBtn').classList.remove('hidden');
  $('icebreaker').classList.remove('hidden');
  $('next').classList.remove('hidden'); $('end').classList.remove('hidden');
  $('report').classList.remove('hidden');
  $('leaveGroup').classList.add('hidden'); const gm2=$('groupMembers'); if(gm2) gm2.classList.add('hidden');
  $('gameBtn').classList.remove('hidden'); $('gameModal').classList.add('hidden'); currentGame = null;
  $('addFriend').classList.add('hidden'); showCtrlBar(false);
  stopWaitTimer();
  $('messages').replaceChildren(); $('message').value = '';
  $('report').disabled = false;
  $('addFriend').disabled = false;
  show('setup');
  if (hadSession) showReportLast();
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
  window.__zmSocket=null; socket = io({ autoConnect: false, tryAllTransports: true, transports: ['websocket', 'polling'],
    timeout: 10000, reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 800,
    reconnectionDelayMax: 3000 });
  window.__zmSocket=socket; socket.on('connect', () => { try{ socket.emit('topic_presence', payload()); }catch(e){}
    if (matched && session) {
      const previous = session, connection = socket.id;
      socket.timeout(10000).emit('resume_chat', { roomId: session.roomId, token: session.token }, (err, result) => {
        if (!socket.connected || connection !== socket.id || session !== previous) return;
        if (err || !result) { finish('原会话已结束或无法恢复，请重新匹配。'); return; } // 保留连接，不主动断开，便于立即重新匹配
        session = result; reconnecting = false; watch(); updatePresence();
      });
    } else if (vrActive && vrRoom) { const r = vrRoom; vrActive = false; vrJoin(r); }
    else if (queued) { socket.emit('join_queue', payload()); watch(); }
    else if (groupMode && groupTopic) {
      // 群聊切后台重连：按 anonId 认回原群成员槽位
      const connection = socket.id;
      socket.timeout(10000).emit('resume_group', { topic: groupTopic }, (err, result) => {
        if (!socket.connected || connection !== socket.id || !groupMode) return;
        if (!err && result && result.ok) { groupNick = result.nickname; groupCount = result.count; updatePresence(); }
        else { socket.emit('join_group', { topic: groupTopic }, (e2, r2) => {
          if (!groupMode || e2 || !r2 || !r2.ok) return;
          groupNick = r2.nickname; groupCount = r2.count; updatePresence();
        }); }
      });
    }
  });
  socket.on('connect_error', () => watch());
  socket.on('disconnect', (reason) => {
    // 只有服务端主动踢下线才结束会话；网络抖动/切后台冻结由 socket.io 自动重连 + resume_chat 恢复
    if (reason === 'io server disconnect' && (queued || matched)) finish('连接已断开，请重新匹配。');
  });
  socket.on('online_count', (data) => {
    if (!data || typeof data.online !== 'number') return;
    const el = $('onlineCount'); if (el) el.textContent = data.online;
    const so = $('sheOnline'); if (so) so.textContent = '她在线 · ' + data.online + ' 人'; 
    const sw = $('sheOnlineWait'); if (sw) sw.textContent = '她在线 · ' + data.online + ' 人';
  });
  socket.on('mode_counts', (d) => {
    if (!d) return;
    const set = (id, n) => { const el = $(id); if (el) { const b = el.querySelector('b'); if (b) b.textContent = n; } };
    set('mcMatching', d.matching || 0);
    set('mcChat', d.chat || 0);
    const g = d.group || {};
    set('mcGroup', (typeof d.groupTotal==='number' ? d.groupTotal : Object.values(g).reduce((a,n)=>a+(n||0),0)));
    set('mcVoiceGroup', g.voice || 0);
    set('mcPicGroup', g.pic || 0);
    set('mcVoiceRoom', d.voiceTotal || 0);
    set('mcFriend', d.friendChat || 0);
    const put=(id,n)=>{const e=$(id); if(e)e.textContent='她在线 · '+n;};
    const tp=d.topics||{}; put('cntTopicNormal',tp.normal||0); put('cntTopicRandom',tp.random||0); put('cntTopicAdult',tp.adult||0); put('cntTopicZiwei',tp.ziwei||0);
    if (typeof d.online==='number'){ const oc=$('onlineCount'); if(oc)oc.textContent=d.online; const so=$('sheOnline'); if(so)so.textContent='她在线 · '+d.online+' 人';  const sw=$('sheOnlineWait'); if(sw)sw.textContent='她在线 · '+d.online+' 人'; }
    const wc=$('waitCount'); if(wc)wc.textContent='等待匹配中 · '+(d.matching||0)+' 人';
    const wg=$('waitGroupCnt'); if(wg)wg.textContent=(g.random||0)+' 人';
    const wv=$('waitVoiceCnt'); if(wv)wv.textContent=(d.voiceTotal||0)+' 人';
    put('cntGroup',g.random||0); put('cntVoiceGroup',g.voice||0); put('cntPicGroup',g.pic||0);
    const vr=d.voiceRoom||{}; put('cntVrNight',vr.night||0); const saoEl=$('cntVrSao'); if(saoEl) saoEl.textContent=(vr.sao?('她在线 · '+vr.sao):'等你开口 · 0'); put('cntVrZiwei',vr.ziwei||0);
  });
  socket.on('queued', () => { if (!queued) return; reconnecting = false; watch(); $('statusText').textContent = '正在寻找在线用户…'; });
  socket.on('matched', (data) => {
    if (!queued && !data.friendRoom) { socket.emit('end_chat', { roomId: data.roomId }); return; }
    if (groupMode && socket.connected) socket.emit('leave_group');
    if (typeof vrActive !== 'undefined' && vrActive) vrLeave(false);
    socket.emit('voice26_leave');
    groupMode = false; voiceOnly = false; picOnly = false;
    session = data; session.online = true; queued = false; matched = true; aiMode = false; aiHistory = []; reconnecting = false; stopWaitTimer(); stopQueueBeat();
    friendUnlocked = false; $('addFriend').classList.add('hidden'); $('addFriend').disabled = false;
    const _pp=data.peerProfile||{nickname:data.peerNickname,badges:data.peerBadges};
    $('nickname').innerHTML = (_pp.nickname||data.peerNickname||'茉莉') + (window.zmBadges?(' '+window.zmBadges(_pp.badges||data.peerBadges)):'') + (_pp.displayId?(' <small>'+_pp.displayId+'</small>'):'');
    const _pa=document.querySelector('.peer-avatar'); if(_pa&&window.zmAvatar)_pa.outerHTML=window.zmAvatar(_pp,'peer-avatar');
    $('chatScope').textContent = data.scope || '匿名夜话';
    $('voiceBtn').classList.toggle('hidden', !data.voiceEnabled);
    $('next').classList.toggle('hidden', !!data.friendRoom); // 好友私聊不提供「换一个人」
    $('messages').replaceChildren(); $('message').value = '';
    addMessage('系统', data.friendRoom ? '好友私聊 · 聊天内容不保存' : data.scope, false, true);
    if (data.friendRoom) $('icebreaker').classList.add('hidden'); else showIcebreaker();
    const gm=$('groupMembers'); if(gm) gm.classList.add('hidden'); show('chat'); updatePresence(); watch(); showCtrlBar(true);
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
  socket.on('video', (data, ack) => {
    if (!matched || session.roomId !== data.roomId) return ack(false);
    addVideo(data.data, data.nickname, false, data.ttl);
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
  socket.on('voice_room_members', (d) => { if (vrActive && d.room === vrRoom) { vrMembers = d.members || []; vrRenderMembers(); } });
  socket.on('voice_signal', (d) => { if (d) vrOnSignal(d.from, d.data); });
  socket.on('friend_chat_invite', (d) => window.__friendInvite && window.__friendInvite(d));
  socket.on('friend_chat_declined', () => modal('好友私聊', '她现在不方便，稍后再邀请吧。'));
  socket.on('friend_presence', () => loadFriends());
  socket.on('friend_pinged', () => loadFriends());
  socket.on('friend_added', (data) => {
    if (!matched || !session || session.roomId !== data.roomId) return;
    addMessage('系统', data.nickname + ' 也把你加为好友了！', false, true);
  });

  socket.on('game_started', (data) => {
    if (!matched || !session || session.roomId !== data.roomId) return;
    currentGame = data; openGame(); renderGame(data, '选一个，等对方也选完一起揭晓');
    addMessage('系统', '🎮 ' + data.name + '：' + data.prompt, false, true);
  });
  socket.on('game_waiting', (data) => { if (currentGame && data.gameId === currentGame.gameId) $('gameStatus').textContent = '已提交，等对方…'; });
  socket.on('game_peer_answered', (data) => { if (currentGame && data.gameId === currentGame.gameId) $('gameStatus').textContent = '对方已经选好了，就差你啦'; });
  socket.on('game_result', (data) => {
    if (!matched || !session || session.roomId !== data.roomId) return;
    currentGame = data; openGame(); renderGame(data, '');
    $('gameStatus').textContent = '你选「' + data.options[data.mine] + '」· 对方选「' + data.options[data.peer] + '」— ' + data.verdict;
    $('gameAgain').classList.remove('hidden');
    addMessage('系统', '🎮 ' + data.name + '结果：你「' + data.options[data.mine] + '」/ 对方「' + data.options[data.peer] + '」，' + data.verdict, false, true);
  });
  socket.on('error_message', (data) => {
    finish();
    if (data && data.code === 'banned') {
      $('gate').classList.remove('hidden'); $('main').classList.add('hidden'); voicePassed = false;
      showAppeal(data.appealCode, data.message); return;
    }
    if (data && data.code === 'gate') {
      // 服务端验证记录失效（如 Render 重启清空数据）：回到验证门，给用户验证入口/测试入口
      $('gate').classList.remove('hidden');
      $('main').classList.add('hidden');
      voicePassed = false;
      showStep('stepVoice');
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
  socket.on('group_members', (data) => { if (groupMode && data.topic===groupTopic) renderGroupMembers(data.members); });
  socket.on('control_event', (data) => { onControlEvent(data); });
  socket.on('group_message', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addMessage(data.nickname, data.text, false);
    updatePresence();
  });
  socket.on('group_photo', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addPhoto(data.data, data.nickname, false, data.ttl);
  });
  socket.on('group_video', (data) => {
    if (!groupMode || data.topic !== groupTopic) return;
    addVideo(data.data, data.nickname, false, data.ttl);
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
  const keepQueue = queued && !matched;
  if (!keepQueue) finish();
  else { if (typeof vrActive !== 'undefined' && vrActive) vrLeave(false); }
  queued = keepQueue; groupMode = true; groupTopic = topic; groupCount = 1;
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
    if (err || !res || !res.ok) { modal('无法进入群聊', (res && res.message) || '连接失败，请重试。'); if (!queued) finish(); else { groupMode = false; show('matching'); } return; }
    groupNick = res.nickname; groupCount = res.count; renderGroupMembers(res.members);
    $('messages').replaceChildren();
    if (isVoice) addMessage('系统', '你已进入「语音群聊」，只能发语音和图片、不能发文字。', false, true);
    else if (isPic) addMessage('系统', '你已进入「美图群聊」，照片、语音、文字都能发。', false, true);
    else { addMessage('系统', '你已进入「' + res.scope + '」群聊，你是 ' + res.nickname + '。照片点击后即可查看。', false, true); showIcebreaker(); }
    updatePresence();
  });
  if (s.connected) doJoin(); else { s.connect(); s.once('connect', doJoin); }
}


// ---------- 语音房（WebRTC 点对点，服务端只转发信令，语音不保存） ----------
let vrActive = false, vrRoom = null, vrMyId = null, vrMembers = [], vrOnMic = false, vrMuted = false;
let vrStream = null, vrWantMic = false, vrAudioBlocked = false;
const vrPeers = new Map(); // socketId -> {pc, audio, polite, makingOffer, ignoreOffer, iceQueue}
const VR_ICE = { iceCandidatePoolSize: 4, iceServers: [
  { urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' },
] };
function vrConnText() {
  const el = $('vrConn'); if (!el || !vrActive) return;
  if (vrAudioBlocked) { el.textContent = '🔇 浏览器拦住了声音，点一下页面任意处开启声音'; return; }
  const states = [...vrPeers.values()].map((x) => x.pc.connectionState);
  const onMicOthers = vrMembers.filter((m) => m.id !== vrMyId && m.onMic).length;
  if (!onMicOthers && !vrOnMic) el.textContent = '旁听中：房里有人上麦后会自动连上他的声音';
  else if (states.includes('connected')) el.textContent = '✅ 语音已连接' + (onMicOthers ? '，能听见麦上的人' : '');
  else if (states.includes('failed')) el.textContent = '⚠ 语音连不上：请复制链接用系统浏览器打开，或换个网络再进房';
  else el.textContent = '⏳ 语音连接中…几秒还没声音就退出重进，或换系统浏览器';
}
function vrPlayAudio(audio) {
  audio.muted = false; audio.volume = 1;
  const pr = audio.play();
  if (pr && pr.catch) pr.catch(() => { vrAudioBlocked = true; vrConnText(); });
}

function vrRenderRooms(rooms) {
  const box = $('vrRooms'); box.replaceChildren();
  (rooms || []).forEach((r) => {
    const b = document.createElement('button');
    b.className = 'secondary group-entry';
    b.innerHTML = '';
    b.textContent = r.name + ' ';
    const sm = document.createElement('small');
    sm.textContent = r.count + ' 人在房 · ' + r.micCount + ' 人上麦' + (r.count >= r.max ? ' · 已满' : '');
    b.append(sm);
    b.disabled = r.count >= r.max;
    b.onclick = () => vrJoin(r.room);
    box.append(b);
  });
}
function vrOpenList() {
  const s = getSocket();
  if (!(queued && !matched)) finish();
  else if (groupMode && s.connected) { s.emit('leave_group'); groupMode = false; }
  show('voiceRoom');
  $('vrList').classList.remove('hidden'); $('vrRoom').classList.add('hidden');
  $('vrRooms').textContent = '正在加载语音房…';
  const load = () => s.timeout(10000).emit('voice_room_list', {}, (err, res) => {
    if (err || !res || !res.ok) { $('vrRooms').textContent = '语音房加载失败，请检查连接后重试。'; return; }
    vrRenderRooms(res.rooms);
  });
  if (s.connected) load(); else { s.connect(); s.once('connect', load); }
}
function vrJoin(room) {
  const s = getSocket();
  const doJoin = () => s.timeout(10000).emit('join_voice_room', { room }, (err, res) => {
    if (err || !res || !res.ok) { modal('进不了语音房', (res && res.message) || '连接失败，请重试。'); return; }
    // 重连/换房时旧连接全部作废（socketId 已变），但保留麦克风流和上麦意愿
    for (const id of [...vrPeers.keys()]) vrClosePeer(id);
    vrActive = true; vrRoom = res.room; vrMyId = res.myId; vrMembers = res.members || [];
    vrOnMic = false;
    $('vrName').textContent = res.name;
    $('vrList').classList.add('hidden'); $('vrRoom').classList.remove('hidden');
    show('voiceRoom'); vrRenderMembers(); vrUpdateMicBtn();
    if (vrWantMic && vrStream && vrStream.getAudioTracks().some((t) => t.readyState === 'live')) {
      s.timeout(10000).emit('voice_mic', { on: true }, (e2, r2) => {
        if (!e2 && r2 && r2.ok) { vrOnMic = true; vrUpdateMicBtn(); vrEnsureConnections(); }
      });
    } else { vrWantMic = false; vrStream = null; }
  });
  if (s.connected) doJoin(); else { s.connect(); s.once('connect', doJoin); }
}
function vrRenderMembers() {
  const box = $('vrMembers'); if (!box) return; box.replaceChildren();
  if (vrMembers.length<=1) { const e=document.createElement('div'); e.className='vr-empty'; e.textContent='房里只有你，等她进来一起说'; box.append(e); }
  vrMembers.forEach((m) => {
    const d = document.createElement('div');
    d.className = 'vr-member' + (m.onMic && !m.muted ? ' onmic' : '');
    const ava = document.createElement('div'); ava.innerHTML = window.zmAvatar ? window.zmAvatar(m) : '';
    const nm = document.createElement('div'); nm.innerHTML = (m.nickname||'茉莉') + (m.id === vrMyId ? '（你）' : '') + (window.zmBadges?(' '+window.zmBadges(m.badges)):'') + (m.displayId?(' <small>'+m.displayId+'</small>'):'');
    const st = document.createElement('small');
    st.textContent = m.onMic ? (m.muted ? '已闭麦' : '上麦中') : '旁听';
    d.append(ava, nm, st);
    if (m.id !== vrMyId) {
      const rb = document.createElement('button');
      rb.className = 'danger'; rb.textContent = '举报';
      rb.onclick = () => {
        if (!window.confirm('举报 ' + m.nickname + ' 疑似男性？')) return;
        getSocket().timeout(10000).emit('voice_report', { targetId: m.id }, (err, res) => {
          modal('举报', (!err && res && res.ok) ? '举报已提交，感谢反馈。' : ((res && res.message) || '举报失败，请重试。'));
        });
      };
      d.append(rb);
    }
    box.append(d);
  });
  // 房里有人走了就断开对应连接
  for (const id of [...vrPeers.keys()]) {
    if (!vrMembers.some((m) => m.id === id)) vrClosePeer(id);
  }
  vrEnsureConnections();
  vrConnText();
}
function vrUpdateMicBtn() {
  $('vrMic').textContent = vrOnMic ? '🎤 你正在说话 · 点我下麦' : '🎤 点我上麦说话'; $('vrMic').classList.toggle('onmic', vrOnMic && !vrMuted);
  $('vrMute').classList.toggle('hidden', !vrOnMic);
  $('vrMute').textContent = vrMuted ? '🔊 开麦' : '🔇 闭麦';
  $('vrStatus').textContent = vrOnMic ? (vrMuted ? '你已闭麦，大家听不见你' : '你已上麦，大家能听见你') : '你正在旁听，还没上麦';
}
function vrClosePeer(id) {
  const p = vrPeers.get(id); if (!p) return;
  try { p.pc.close(); } catch (_) {}
  if (p.audio) p.audio.remove();
  vrPeers.delete(id);
}
function vrAttachLocal(p) {
  if (!vrStream) return;
  const track = vrStream.getAudioTracks()[0];
  if (!track) return;
  const sender = p.pc.getSenders().find((sd) => sd.track && sd.track.kind === 'audio');
  if (sender) {
    const tr = p.pc.getTransceivers().find((t) => t.sender === sender);
    if (tr && tr.direction === 'recvonly') tr.direction = 'sendrecv';
    if (sender.track !== track) sender.replaceTrack(track).catch(() => {});
    return;
  }
  const emptyTr = p.pc.getTransceivers().find((t) => !t.sender.track);
  if (emptyTr) {
    if (emptyTr.direction === 'recvonly' || emptyTr.direction === 'inactive') emptyTr.direction = 'sendrecv';
    emptyTr.sender.replaceTrack(track).catch(() => { try { p.pc.addTrack(track, vrStream); } catch (_) {} });
    return;
  }
  try { p.pc.addTrack(track, vrStream); } catch (_) {}
}
function vrPeer(id) {
  let p = vrPeers.get(id);
  if (p) return p;
  const pc = new RTCPeerConnection(VR_ICE);
  const audio = document.createElement('audio');
  audio.autoplay = true; audio.playsInline = true; audio.setAttribute('playsinline', '');
  audio.style.display = 'none';
  document.body.append(audio);
  // 完美协商：id 小的一方 polite，撞 offer 时让行，避免两人同时上麦建连失败
  p = { pc, audio, polite: String(vrMyId) < String(id), makingOffer: false, ignoreOffer: false, iceQueue: [] };
  vrPeers.set(id, p);
  pc.ontrack = (e) => {
    const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    if (audio.srcObject !== stream) audio.srcObject = stream;
    vrPlayAudio(audio);
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && socket) socket.emit('voice_signal', { to: id, data: { ice: e.candidate } });
  };
  pc.onnegotiationneeded = async () => {
    try {
      p.makingOffer = true;
      await pc.setLocalDescription();
      if (socket) socket.emit('voice_signal', { to: id, data: { sdp: pc.localDescription } });
    } catch (_) {} finally { p.makingOffer = false; }
  };
  pc.onconnectionstatechange = () => {
    vrConnText();
    if (pc.connectionState === 'failed') { try { pc.restartIce(); } catch (_) {} }
  };
  pc.oniceconnectionstatechange = () => {
    vrConnText();
    if (pc.iceConnectionState === 'failed') { try { pc.restartIce(); } catch (_) {} }
  };
  if (vrOnMic) vrAttachLocal(p);
  return p;
}
// 谁该和谁建连：我上麦 -> 连所有人；对方上麦 -> 我主动连他（后进房也能听见先上麦的人）
function vrEnsureConnections() {
  if (!vrActive || typeof RTCPeerConnection === 'undefined') return;
  for (const m of vrMembers) {
    if (m.id === vrMyId) continue;
    if (!vrOnMic && !m.onMic) continue;
    const existed = vrPeers.has(m.id);
    const p = vrPeer(m.id);
    if (vrOnMic) vrAttachLocal(p);
    else if (!existed && !p.pc.getTransceivers().length) {
      // 纯旁听也要一条 recvonly 通道来发起 offer，对方答复时把他的麦带过来
      try { p.pc.addTransceiver('audio', { direction: 'recvonly' }); } catch (_) {}
    }
  }
}
async function vrOnSignal(from, data) {
  if (!vrActive || !data) return;
  const p = vrPeer(from);
  const pc = p.pc;
  try {
    if (data.sdp) {
      const offerCollision = data.sdp.type === 'offer' &&
        (p.makingOffer || pc.signalingState !== 'stable');
      p.ignoreOffer = !p.polite && offerCollision;
      if (p.ignoreOffer) return;
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      for (const c of p.iceQueue.splice(0)) { try { await pc.addIceCandidate(c); } catch (_) {} }
      if (data.sdp.type === 'offer') {
        if (vrOnMic) vrAttachLocal(p); // 答复前挂上自己的麦，对方才听得见
        await pc.setLocalDescription();
        if (socket) socket.emit('voice_signal', { to: from, data: { sdp: pc.localDescription } });
      }
    } else if (data.ice) {
      const cand = new RTCIceCandidate(data.ice);
      if (pc.remoteDescription) { try { await pc.addIceCandidate(cand); } catch (_) { if (!p.ignoreOffer) throw _; } }
      else p.iceQueue.push(cand); // ICE 先于 SDP 到达时排队，别丢
    }
  } catch (_) {}
}
async function vrToggleMic() {
  const s = getSocket();
  if (vrOnMic) { // 下麦：停发声，保留连接继续旁听
    vrWantMic = false;
    s.emit('voice_mic', { on: false });
    if (vrStream) { vrStream.getTracks().forEach((t) => t.stop()); vrStream = null; }
    for (const p of vrPeers.values()) p.pc.getSenders().forEach((sd) => { try { sd.replaceTrack(null); } catch (_) {} });
    vrOnMic = false; vrMuted = false; vrUpdateMicBtn(); return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof RTCPeerConnection === 'undefined') {
    $('vrRetry').classList.remove('hidden'); modal('麦克风打不开', '当前浏览器不支持语音房通话。按下面三步试，或复制链接用系统浏览器打开。');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (_) {
    $('vrRetry').classList.remove('hidden'); modal('麦克风打不开', '没拿到麦克风权限。按下面三步允许麦克风，再点再试一次。');
    return;
  }
  s.timeout(10000).emit('voice_mic', { on: true }, async (err, res) => {
    if (err || !res || !res.ok) {
      stream.getTracks().forEach((t) => t.stop());
      modal('上不了麦', (res && res.message) || '请稍后再试。');
      return;
    }
    vrStream = stream; vrOnMic = true; vrWantMic = true; vrMuted = false; vrUpdateMicBtn();
    vrEnsureConnections(); vrConnText();
  });
}
function vrLeave(goSetup = true) {
  if (socket && vrActive) socket.emit('leave_voice_room');
  vrActive = false; vrRoom = null; vrMembers = []; vrOnMic = false; vrWantMic = false; vrMuted = false;
  if (vrStream) { vrStream.getTracks().forEach((t) => t.stop()); vrStream = null; }
  for (const id of [...vrPeers.keys()]) vrClosePeer(id);
  if (goSetup) show('setup');
}

// ---------- 一对一小游戏 ----------
let currentGame = null;
function openGame() { $('gameModal').classList.remove('hidden'); }
function renderGame(data, status) {
  $('gameTypes').classList.add('hidden'); $('gamePlay').classList.remove('hidden');
  $('gameStage').textContent = data.type==='dice'?'🎲':data.type==='wheel'?'🎡':data.type==='rps'?'✊':'🎮'; $('gameName').textContent = data.name; $('gamePrompt').textContent = data.prompt;
  $('gameStatus').textContent = status || ''; $('gameAgain').classList.add('hidden');
  const box = $('gameOptions'); box.replaceChildren();
  data.options.forEach((opt, i) => {
    const b = document.createElement('button');
    b.className = 'secondary' + (data.mine === i ? ' picked' : ''); b.textContent = opt;
    b.onclick = () => {
      if (!socket || !currentGame) return;
      [...box.children].forEach((x) => x.classList.remove('picked')); b.classList.add('picked');
      socket.timeout(10000).emit('game_answer', { gameId: currentGame.gameId, choice: i }, (err, res) => {
        if (err || !res || !res.ok) $('gameStatus').textContent = (res && res.message) || '发送失败，请重试';
      });
    };
    box.append(b);
  });
}
function startGame(type) {
  if (!matched || groupMode || !socket) { modal('小游戏', '先在一对一聊天里匹配到人，再一起玩。'); return; }
  socket.timeout(10000).emit('game_start', { type }, (err, res) => {
    if (err || !res || !res.ok) modal('小游戏', (res && res.message) || '开局失败，请重试。');
  });
}
$('gameBtn').onclick = () => {
  if (!matched || groupMode) { modal('小游戏', '小游戏在一对一聊天里玩，先匹配到人。'); return; }
  $('gameTypes').classList.remove('hidden'); $('gamePlay').classList.add('hidden'); openGame();
};
let pendingGame=null;
document.querySelectorAll('#gameTypes button[data-game]').forEach((b) => { b.onclick = () => {
  pendingGame=b.dataset.game;
  let box=document.getElementById('gameConfirm');
  if(!box){ box=document.createElement('div'); box.id='gameConfirm'; $('gameTypes').append(box); }
  box.replaceChildren();
  const t=document.createElement('div'); t.textContent='开局「'+b.textContent.trim()+'」？对方会同时收到题目。'; box.append(t);
  const ok=document.createElement('button'); ok.className='primary'; ok.textContent='确认开局';
  ok.onclick=()=>{ box.replaceChildren(); if(pendingGame) startGame(pendingGame); pendingGame=null; };
  const no=document.createElement('button'); no.className='secondary'; no.textContent='取消';
  no.onclick=()=>{ pendingGame=null; box.replaceChildren(); };
  box.append(ok,no);
}; });
$('gameAgain').onclick = () => { if (currentGame) startGame(currentGame.type); };
$('gameClose').onclick = () => $('gameModal').classList.add('hidden');

const groupBtn=$('groupBtn'); if(groupBtn) groupBtn.onclick = () => joinGroup();
const voiceRoomBtn = $('voiceRoomBtn'); if (voiceRoomBtn) voiceRoomBtn.onclick = () => vrOpenList();
const waitVoiceBtn = $('waitVoiceBtn'); if (waitVoiceBtn) waitVoiceBtn.onclick = () => vrOpenList();
$('vrBack').onclick = () => show('pageVoice');
$('vrMic').onclick = () => vrToggleMic();
$('vrMute').onclick = () => { vrMuted = !vrMuted; if (vrStream) vrStream.getAudioTracks().forEach((t) => { t.enabled = !vrMuted; }); getSocket().emit('voice_mic', { muted: vrMuted }); vrUpdateMicBtn(); };
$('vrLeave').onclick = () => vrLeave(true);
$('voiceRoom').addEventListener('click', () => {
  if (!vrAudioBlocked) return;
  vrAudioBlocked = false;
  for (const p of vrPeers.values()) if (p.audio.srcObject) vrPlayAudio(p.audio);
  vrConnText();
});
const waitGroupBtn = $('waitGroupBtn'); if (waitGroupBtn) waitGroupBtn.onclick = () => { show('pageGroup'); window.scrollTo({ top: 0 }); };
const waitFeedBtn = $('waitFeedBtn'); if (waitFeedBtn) waitFeedBtn.onclick = () => { const b = document.querySelector('#bottomNav [data-nav="pageFeed"]'); if (b) b.click(); };
[['mcMatching', () => begin()], ['mcChat', () => begin()], ['mcGroup', () => joinGroup('random')],
 ['mcVoiceGroup', () => joinGroup('voice')], ['mcPicGroup', () => joinGroup('pic')],
 ['mcVoiceRoom', () => vrOpenList()], ['mcFriend', () => { const b = document.querySelector('#bottomNav [data-nav="pageFriend"]'); if (b) b.click(); }]]
 .forEach(([id, fn]) => { const b = $(id); if (b) b.onclick = fn; });
const voiceGroupBtn=$('voiceGroupBtn'); if(voiceGroupBtn) voiceGroupBtn.onclick = () => joinGroup('voice');
const picGroupBtn=$('picGroupBtn'); if(picGroupBtn) picGroupBtn.onclick = () => joinGroup('pic');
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
  finish(); queued = true; show('matching'); startWaitTimer(); startQueueBeat();
  $('statusText').textContent = '正在连接聊天服务…';
  watch();
  if (s.connected) s.emit(next ? 'next_match' : 'join_queue', { ...payload(), roomId });
  else s.connect();
}

$('start').onclick = () => begin();
// master36: 点卡直接匹配，不再弹匹配前选项
document.querySelectorAll('.topic-card').forEach((card)=>{ card.addEventListener('click',()=>{ const r=card.querySelector('input[name="topic"]'); if(r) r.checked=true; begin(); }); });
document.querySelectorAll('input[name="topic"]').forEach((r)=>r.addEventListener('change',()=>{ if(socket&&socket.connected) socket.emit('topic_presence', payload()); }));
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

// 限时视频：与照片同样点击查看后 10 秒焚毁，点击前遮罩看不到内容
function addVideo(data, nickname, me, ttl) {
  const b = document.createElement('div');
  b.className = 'bubble photo-msg' + (me ? ' me' : '');
  if (!me) {
    const label = document.createElement('div');
    label.className = 'vlabel';
    label.textContent = nickname + ' 发来一段视频';
    b.append(label);
  }
  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'photo-locked';
  thumb.innerHTML = '<span class="photo-lock-ico">🎬</span><span class="photo-lock-txt">点击查看视频</span>';
  const badge = document.createElement('span');
  badge.className = 'burn-badge';
  badge.textContent = '👆 点击查看';
  b.style.position = 'relative';
  thumb.onclick = () => {
    if (thumb.dataset.burned === '1' || !data) return;
    const vid = document.createElement('video');
    vid.src = data;
    vid.className = 'chat-photo chat-video';
    vid.controls = true;
    vid.playsInline = true;
    vid.setAttribute('playsinline', '');
    vid.autoplay = true;
    vid.onerror = () => { badge.textContent = '⚠ 格式不支持，点这里打开'; badge.style.cursor='pointer'; badge.onclick=()=>window.open(data,'_blank'); };
    vid.onclick = () => { if (vid.dataset.burned !== '1') vid.play().catch(() => {}); };
    thumb.replaceWith(vid);
    vid.play().catch(() => {});
    startBurn(vid, badge);
  };
  b.append(badge);
  b.append(thumb);
  $('messages').append(b);
  scrollChat();
  return b;
}

// 阅后即焚：点开后倒计时 10 秒，到点模糊销毁缩略图并关闭大图（重复点开不重置计时）
function startBurn(el, badge) {
  let left = 10;
  if (el.tagName === 'VIDEO') {
    // 视频按实际时长焚毁：播完才焚，播不完不截断；最长给 120 秒防挂着不播
    const burnNow = () => { if (el.dataset.burned === '1') return; el.dataset.burned = '1'; el.classList.add('burned');
      try { el.pause(); } catch {} el.removeAttribute('src'); try { el.load(); } catch {}
      if (badge) badge.textContent = '🕯 已焚毁'; };
    if (badge) badge.textContent = '播放完焚毁';
    el.addEventListener('ended', burnNow, { once: true });
    setTimeout(burnNow, 120000);
    return;
  }
  if (badge) badge.textContent = left + 's';
  const timer = setInterval(() => {
    if (document.hidden) return; // 退后台暂停倒计时，回来还能看
    left--;
    if (left <= 0) {
      clearInterval(timer);
      el.dataset.burned = '1';
      el.classList.add('burned');
      if (el.tagName === 'VIDEO') { try { el.pause(); } catch {} }
      el.removeAttribute('src');
      if (el.tagName === 'VIDEO') { try { el.load(); } catch {} }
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
photoInput.accept = 'image/*,video/*';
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
  const isVideo = (file.type || '').startsWith('video/');
  if (isVideo) {
    if (file.size > 12 * 1024 * 1024) { modal('视频过大', '请选择 12MB 以内的短视频。'); return; }
  } else if (file.size > 12 * 1024 * 1024) { modal('照片过大', '请选择 12MB 以内的图片。'); return; }
  if (!canSend()) return;
  const data = isVideo ? await blobToDataURL(file) : await compressImage(file);
  if (!data) { modal(isVideo ? '视频读取失败' : '照片读取失败', isVideo ? '请换一段视频重试。' : '请换一张图片重试。'); return; }
  if (isVideo && !String(data).startsWith('data:video/')) { modal('格式不支持', '请选择浏览器可播放的 mp4 / webm 视频。'); return; }
  if (!canSend()) return;
  {
    const bubble = isVideo ? addVideo(data, '我', true, 10) : addPhoto(data, '我', true, 10);
    const status = document.createElement('small');
    status.className = 'delivery'; status.textContent = '发送中…'; bubble.append(status);
    if (groupMode) {
      if (!socket.connected) { status.textContent = '未送达，请检查连接。'; return; }
      const ev = isVideo ? 'group_video' : 'group_photo';
      socket.timeout(25000).emit(ev, { data }, (err, result) => {
        if (!groupMode) return;
        if (!err && result && result.ok) status.remove();
        else status.textContent = (result && result.message) || '未送达，请检查连接。';
      });
      return;
    }
    const roomId = session.roomId;
    const ev = isVideo ? 'chat_video' : 'chat_photo';
    socket.timeout(25000).emit(ev, { roomId, data }, (err, result) => {
      if (roomId !== session.roomId) return;
      if (!err && result && result.ok) status.remove();
      else status.textContent = (result && result.message) || '未送达，请检查连接。';
    });
  }
};
$('photoBtn').onclick = () => {
  if (!canSend()) { modal('提示', '对方暂时离线，请稍后再试。'); return; }
  let menu = document.getElementById('mediaMenu');
  if (!menu) {
    menu = document.createElement('div'); menu.id = 'mediaMenu';
    menu.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;z-index:9999';
    menu.innerHTML = '<div style="background:#fff;width:100%;max-width:480px;border-radius:16px 16px 0 0;padding:16px;display:grid;gap:10px">'
      + '<button data-m="album" style="padding:14px;border-radius:10px;border:1px solid #ddd;background:#fff;font-size:15px">🖼 从相册选照片/视频</button>'
      + '<button data-m="camphoto" style="padding:14px;border-radius:10px;border:1px solid #ddd;background:#fff;font-size:15px">📷 拍照</button>'
      + '<button data-m="camvideo" style="padding:14px;border-radius:10px;border:1px solid #ddd;background:#fff;font-size:15px">🎬 拍视频</button>'
      + '<button data-m="cancel" style="padding:14px;border-radius:10px;border:none;background:#f3f3f3;font-size:15px">取消</button></div>';
    document.body.appendChild(menu);
    menu.addEventListener('click', (e) => {
      const m = e.target && e.target.dataset && e.target.dataset.m;
      if (!m && e.target !== menu) return;
      menu.style.display = 'none';
      if (!m || m === 'cancel') return;
      if (m === 'album') { photoInput.removeAttribute('capture'); photoInput.accept = 'image/*,video/*'; }
      if (m === 'camphoto') { photoInput.accept = 'image/*'; photoInput.setAttribute('capture', 'environment'); }
      if (m === 'camvideo') { photoInput.accept = 'video/*'; photoInput.setAttribute('capture', 'environment'); }
      photoInput.click();
    });
  }
  menu.style.display = 'flex';
};

function canSend() {
  if (aiMode) return true;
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
  if (aiMode) { finish('你已结束聊天。'); return; }
  if (socket && socket.connected && !reconnecting && session) socket.emit('end_chat', { roomId: session.roomId });
  else socket.disconnect();
  finish('你已结束聊天。');
};
$('next').onclick = () => { if (aiMode) { finish(); begin(true); return; } if (matched && socket.connected && !reconnecting) begin(true); };
$('report').onclick = () => { if (matched) openReport('chat'); };

window.addEventListener('beforeunload', () => { if (socket) socket.disconnect(); });
// 手机切后台会冻结定时器导致连接假死；切回前台时主动唤醒重连并刷新聊天视口状态。
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  // 验证门：切后台回来时若处于第二轮，刷新有效期并保留验证码（不因后台冻结导致过期跳回承诺句）
  if (voiceSession && voiceSession.round === 2 && !voiceV2Busy && !voicePassed) {
    refreshVoiceRound(false).then((ok) => {
      if (ok && $('challengeHint')) $('challengeHint').classList.remove('hidden');
    });
  }
  if (socket && !socket.connected && (queued || matched || groupMode)) socket.connect();
  else if (socket && socket.connected && queued && !matched) socket.emit('join_queue', payload());
  else if (socket && socket.connected && matched && session) {
    // 连接看似还在但后台可能已僵死，主动确认一次房间是否仍有效
    const connection = socket.id, previous = session;
    socket.timeout(8000).emit('resume_chat', { roomId: session.roomId, token: session.token }, (err, result) => {
      if (!socket.connected || connection !== socket.id || session !== previous) return;
      if (err || !result || !result.ok) healConnection();
    });
  } else if (socket && socket.connected && groupMode && groupTopic) {
    const connection = socket.id;
    socket.timeout(8000).emit('resume_group', { topic: groupTopic }, (err, result) => {
      if (!socket.connected || connection !== socket.id || !groupMode) return;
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
function showShare() { $('shareModal').classList.remove('hidden'); loadShareInfo(); }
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
  $('inappText').textContent = `你在「${inAppName}」内打开：可直接录音验证（提交人工复核）；想自动通过，请点右上角「···」→「在浏览器打开」，或复制链接到 Safari / Chrome 打开。`;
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
const friendsBtnEl=$('friendsBtn'); if(friendsBtnEl) friendsBtnEl.onclick = async () => {
  const list = await loadFriends();
  const box = $('friendList');
  box.replaceChildren();
  if (!list.length) {
    const e = document.createElement('div');
    e.className = 'friend-empty';
    e.textContent = '还没有好友，和对方聊满 10 句后就能互相添加啦。';
    box.append(e);
  } else {
    list.forEach((f) => { // 服务端已按在线优先、最近聊过排序
      const item = document.createElement('div');
      item.className = 'friend-item';
      const dot = document.createElement('span'); dot.textContent = f.online ? '🟢' : '⚪';
      const name = document.createElement('span'); name.className = 'fname';
      name.innerHTML = (window.zmAvatar?window.zmAvatar(f,'sm')+' ':'') + (f.nickname || '茉莉') + (window.zmBadges?(' '+window.zmBadges(f.badges)):'') + (f.displayId?(' <small>'+f.displayId+'</small>'):'') + (f.unreadPings ? ' · 👋' + f.unreadPings : '');
      const t = document.createElement('span'); t.className = 'ftime';
      t.textContent = f.online ? '在线' : (f.lastSeenAt ? '离线' : '');
      const chatBtn = document.createElement('button');
      chatBtn.className = 'secondary friend-chat-btn';
      chatBtn.textContent = f.online ? '💬 邀请私聊' : '👋 打招呼';
      chatBtn.onclick = () => f.online ? startFriendChat(f.anonId, chatBtn) : pingFriend(f.anonId, chatBtn);
      const delBtn = document.createElement('button');
      delBtn.className = 'secondary friend-chat-btn'; delBtn.textContent = '删除';
      delBtn.onclick = () => { if (confirm('删除这个好友？')) getSocket().emit('remove_friend', { friendAnonId: f.anonId }, () => renderFriendPage()); };
      item.append(dot, name, t, chatBtn, delBtn);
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
    if (res.invited) { modal('邀请已发出', res.message || '等她同意就进入私聊'); return; }
    $('friendsModal').classList.add('hidden');
  });
}
function pingFriend(friendAnonId, btn) {
  const s = getSocket();
  s.timeout(10000).emit('friend_ping', { friendAnonId }, (err, res) => {
    modal('打招呼', (!err && res && res.message) || '请稍后再试。');
  });
}
// 好友私聊邀请 / 上线提醒（在 socket 初始化处挂载，见 ensureSocket 内同名事件转发）
window.__friendInvite = (d) => {
  if (confirm('好友「' + (d.nickname||'') + '」邀请你私聊，接受吗？')) {
    getSocket().emit('friend_chat_reply', { inviteId: d.inviteId, accept: true });
    $('friendsModal').classList.add('hidden');
  } else getSocket().emit('friend_chat_reply', { inviteId: d.inviteId, accept: false });
};

// ===== 预览15：底部导航 / 分享邀请 / 操控 / 举报分类 / 群成员举报 =====
(function(){ const c=document.createElement('div'); c.className='candle'; document.body.append(c);
  for(let i=0;i<7;i++){ const p=document.createElement('div'); p.className='petal-fall'; const s=10+Math.random()*12;
    p.style.left=(8+Math.random()*84)+'vw';
    p.innerHTML='<svg width="'+s+'" height="'+s+'" viewBox="0 0 100 100"><ellipse cx="50" cy="50" rx="26" ry="46" fill="#faf5e9" opacity=".8"/></svg>';
    p.style.animationDuration=(11+Math.random()*9)+'s'; p.style.animationDelay=(-Math.random()*14)+'s'; document.body.append(p); } })();
let shareInfo=null;
async function loadShareInfo(){ try{ const r=await fetch('/api/share',{credentials:'same-origin'}); const d=await r.json();
  const box=$('shareInviteBox'); if(!box) return;
  if(!d.ok){ box.textContent='通过打字验证后，这里会出现你的专属邀请码。邀1位姐妹优先匹配，邀2位解锁操控模式。'; return; }
  shareInfo=d; const pct=Math.min(100,d.count/2*100);
  box.innerHTML='';
  const a=document.createElement('div'); a.textContent='你的姐妹专属邀请码（她仍要打字验证，封禁绕不过）'; box.append(a);
  const code=document.createElement('div'); code.className='code'; code.textContent=d.code; box.append(code);
  const pr=document.createElement('div'); pr.className='progress'; const bar=document.createElement('i'); bar.style.width=pct+'%'; pr.append(bar); box.append(pr);
  const st=document.createElement('div'); st.textContent='已邀请 '+d.count+' 位姐妹'+(d.controlUnlocked?' · 🎛️ 操控模式和茉莉头像框已解锁':d.priority?' · ⚡ 已优先匹配，再来 1 位，解锁操控模式和茉莉头像框':' · 邀1位优先匹配，邀2位解锁操控模式'); box.append(st);
  const cp=document.createElement('button'); cp.className='primary'; cp.textContent='复制邀请文案+邀请码';
  cp.onclick=()=>{ const t=SHARE_TEXT+' '+shareUrl()+' 邀请码：'+d.code+'（进来填邀请码，再完成打字验证）';
    if(navigator.clipboard) navigator.clipboard.writeText(t).then(()=>modal('已复制','发给姐妹吧。'),()=>fallbackCopy(t)); else fallbackCopy(t); };
  box.append(cp);
  const tg=$('ctrlToggle'); if(tg) tg.textContent=d.controlUnlocked?'🎛️ 操控':'🎛️ 操控 🔒';
 }catch{} }
document.querySelectorAll('#bottomNav button').forEach(b=>{ if(b.dataset.nav==='pageFeed') return; b.onclick=()=>{
  document.querySelectorAll('#bottomNav button').forEach(x=>x.classList.toggle('on',x===b));
  let id=b.dataset.nav; if(id==='pageFriend'){ renderFriendPage(); }
  if(id==='setup' && queued && !matched) id='matching';
  show(id); window.scrollTo({top:0}); }; });
document.querySelectorAll('[data-group]').forEach(b=>b.onclick=()=>joinGroup(b.dataset.group));
document.querySelectorAll('[data-vroom]').forEach(b=>b.onclick=()=>{ vrOpenList(); setTimeout(()=>vrJoin(b.dataset.vroom),350); });
const rulesLink=$('rulesLink'); if(rulesLink) rulesLink.onclick=()=>modal('平台规则','仅限成年女性。尊重姐妹，不骚扰、不外传聊天内容；疑似男性或违规者会被举报、复核，严重者封禁设备与 IP。');
const privacyLink=$('privacyLink'); if(privacyLink) privacyLink.onclick=()=>modal('隐私说明','匿名聊天。聊天照片仅供管理员复核、保存 3 天后清理；被举报的聊天记录保存 7 天。语音房语音不保存。');
const reportLink=$('reportLink'); if(reportLink) reportLink.onclick=()=>modal('举报与求助','一对一聊天结束后 30 分钟内可举报刚才的聊天对象；群聊里点成员、语音房内也可举报。后台会查看被举报聊天记录并处理；被举报2次自动封禁。');
async function renderFriendPage(){ const list=await loadFriends(); const box=$('friendPageList'); if(!box) return; box.replaceChildren();
  if(!list.length){ const e=document.createElement('div'); e.className='friend-card friend-empty-card'; e.textContent='还没有好友，和对方聊满 10 句后就能互相添加啦。'; box.append(e); return; }
  list.forEach(f=>{ const card=document.createElement('div'); card.className='friend-card';
    const row=document.createElement('div'); row.className='friend-row';
    const ava=document.createElement('div'); ava.className='friend-ava'+(f.online?'':' off'); ava.innerHTML=window.zmAvatar?window.zmAvatar(f):''; ava.style.background='transparent';
    if(f.online){ const dot=document.createElement('span'); dot.className='friend-dot'; ava.append(dot); }
    const mid=document.createElement('div'); mid.className='friend-mid';
    const nm=document.createElement('div'); nm.className='fname serif'; nm.innerHTML=(f.nickname||'茉莉')+(window.zmBadges?(' '+window.zmBadges(f.badges)):'')+(f.displayId?(' <small>'+f.displayId+'</small>'):'')+(f.unreadPings?' · 👋'+f.unreadPings:'');
    const st=document.createElement('div'); st.className='friend-st';
    if(f.online){ const b=document.createElement('b'); b.textContent='她在线'; st.append(b, document.createTextNode(' · 现在就能聊')); }
    else st.textContent='离线 · 可以打个招呼';
    mid.append(nm,st);
    const more=document.createElement('button'); more.className='friend-more'; more.textContent='···'; more.setAttribute('aria-label','更多');
    const del=document.createElement('button'); del.className='friend-del hidden'; del.textContent='删除好友';
    more.onclick=()=>del.classList.toggle('hidden');
    del.onclick=()=>{ if(confirm('删除这个好友？')) getSocket().emit('remove_friend',{friendAnonId:f.anonId},()=>renderFriendPage()); };
    row.append(ava,mid,more);
    const btn=document.createElement('button'); btn.className='fbtn'+(f.online?'':' greet');
    btn.textContent=f.online?'邀请她私聊':'打个招呼';
    btn.onclick=()=>f.online?startFriendChat(f.anonId,btn):pingFriend(f.anonId,btn);
    card.append(row,btn,del); box.append(card); }); }
// 举报分类
let reportCtx=null;
function openReport(kind,target){ reportCtx={kind,target};
  $('reportTarget').textContent=kind==='group'?('举报「'+(target&&target.nickname||'群成员')+'」，选择原因，后台会收到'):'选择原因，后台会收到。提交后本次聊天将结束。';
  $('reportModal').classList.remove('hidden'); }
$('reportCancel').onclick=()=>$('reportModal').classList.add('hidden');
document.querySelectorAll('.report-reasons button').forEach(b=>b.onclick=()=>{
  const reason=b.dataset.reason; $('reportModal').classList.add('hidden');
  if(!reportCtx) return;
  if(reportCtx.kind==='group'){ getSocket().timeout(10000).emit('group_report',{targetId:reportCtx.target.id,reason},(err,res)=>{
    modal('举报',(!err&&res&&res.ok)?'✅ 举报已提交，后台已收到。':((res&&res.message)||'举报失败，请重试。')); }); return; }
  if(reportCtx.kind==='last'){ getSocket().timeout(12000).emit('report_user',{reasonCode:reason},(err,res)=>{
    if(err||!res||!res.ok) return modal('未能确认举报结果',(res&&res.message)||'请检查连接后再试。');
    const btn=document.getElementById('reportLast'); if(btn)btn.remove(); modal('举报已提交','✅ 后台已收到，感谢反馈。'); }); return; }
  const roomId=session&&session.roomId;
  socket.timeout(12000).emit('report_user',{reasonCode:reason,roomId},(err,res)=>{
    if(err||!res||!res.ok) return modal('未能确认举报结果',(res&&res.message)||'请检查连接后再试。');
    finish(); modal('举报已提交','✅ 后台已收到，聊天已结束。'); });
});
function renderGroupMembers(members){ const box=$('groupMembers'); if(!box) return; box.replaceChildren();
  if(!groupMode||!Array.isArray(members)){ box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const lab=document.createElement('span'); lab.textContent='群成员（点她可举报）：'; box.append(lab);
  members.forEach(m=>{ if(typeof m==='string') m={nickname:m}; const b=document.createElement('button'); b.innerHTML=(window.zmAvatar?window.zmAvatar(m,'sm')+' ':'')+(m.nickname||'茉莉')+(window.zmBadges?(' '+window.zmBadges(m.badges)):'')+(m.displayId?(' '+m.displayId):'');
    b.onclick=()=>{ if(m.nickname===groupNick) return modal('提示','这是你自己。'); openReport('group',m); }; box.append(b); }); }
// 聊天顶部三按钮
$('reportTop').onclick=()=>{ if(groupMode) return modal('举报','点下方群成员名字就能举报她。'); if(matched) openReport('chat'); };
$('nextTop').onclick=()=>$('next').click();
$('endTop').onclick=()=>{ if(groupMode){ $('leaveGroup').click(); } else $('end').click(); };
// 操控模式（只在聊天里）
let ctrl={authorized:false,maxLevel:5,level:0,peerLink:null,stopped:false};
function showCtrlBar(on){ const bar=$('ctrlBar'); if(bar) bar.classList.toggle('hidden',!on);
  if(!on){ const p=$('ctrlPanel'); if(p)p.classList.add('hidden'); ctrl={authorized:false,maxLevel:5,level:0,peerLink:null,stopped:false}; }
  if(on) loadShareInfo(); }
function ctrlUnlocked(){ return !!(shareInfo&&shareInfo.controlUnlocked); }
function renderCtrl(){ const p=$('ctrlPanel'); p.replaceChildren();
  const h=document.createElement('div'); h.innerHTML='<b>🎛️ 操控模式</b>'; p.append(h);
  if(!ctrlUnlocked()){ const d=document.createElement('div');
    d.textContent='🔒 邀2位姐妹通过打字验证后解锁（已邀 '+((shareInfo&&shareInfo.count)||0)+'/2）。点右上角 💌 去邀请。';
    const b=document.createElement('button'); b.className='primary'; b.textContent='去邀请姐妹'; b.onclick=showShare; p.append(d,b); return; }
  const auth=document.createElement('label');
  const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=ctrl.authorized;
  cb.onchange=()=>{ ctrl.authorized=cb.checked; ctrl.stopped=false;
    getSocket().emit('control_event',{type:'auth',authorized:cb.checked,maxLevel:ctrl.maxLevel}); renderCtrl(); };
  auth.append(cb,document.createTextNode(' 我授权对方操控')); p.append(auth);
  const mx=document.createElement('div'); mx.textContent='最高档位上限：';
  const sel=document.createElement('select'); [1,2,3,4,5].forEach(n=>{ const o=document.createElement('option'); o.value=n; o.textContent=n+'档'; if(n===ctrl.maxLevel)o.selected=true; sel.append(o); });
  sel.onchange=()=>{ ctrl.maxLevel=Number(sel.value); renderCtrl(); }; mx.append(sel); p.append(mx);
  const cur=document.createElement('div'); cur.textContent='当前档位：'+ctrl.level+' / 上限 '+ctrl.maxLevel+(ctrl.stopped?'（已停止）':''); p.append(cur);
  const lv=document.createElement('div'); lv.className='lvls';
  [0,1,2,3,4,5].forEach(n=>{ const b=document.createElement('button'); b.textContent=n===0?'停':n;
    b.disabled=n>ctrl.maxLevel; if(n===ctrl.level)b.className='on';
    b.onclick=()=>{ getSocket().timeout(8000).emit('control_event',{type:'level',level:n},(err,res)=>{
      if(err||!res||!res.ok) return modal('操控',(res&&res.message)||'对方还没授权/发链接。');
      ctrl.level=res.level; renderCtrl(); }); };
    lv.append(b); });
  p.append(lv);
  const inp=document.createElement('input'); inp.type='text'; inp.placeholder='粘贴你的操控链接（玩具APP生成的链接）'; p.append(inp);
  const row=document.createElement('div'); row.className='rowbtns';
  const sendB=document.createElement('button'); sendB.className='primary'; sendB.textContent='发送操控链接给她';
  sendB.onclick=()=>{ if(!ctrl.authorized) return modal('操控','先打开授权，再发送链接。');
    const url=inp.value.trim(); if(!/^https:\/\//i.test(url)) return modal('操控','链接格式不对，要完整的 https 链接。');
    getSocket().timeout(8000).emit('control_event',{type:'link',url,maxLevel:ctrl.maxLevel},(err,res)=>{
      if(err||!res||!res.ok) return modal('操控',(res&&res.message)||'发送失败。');
      addMessage('系统','🎛️ 你已发送操控链接，对方点开就能在小窗里调档位。',false,true); inp.value=''; }); };
  const stopB=document.createElement('button'); stopB.className='danger'; stopB.textContent='■ 立刻停止';
  stopB.onclick=()=>{ ctrl.level=0; ctrl.stopped=false;
    getSocket().emit('control_event',{type:'stop'}); renderCtrl(); addMessage('系统','■ 已立刻停止，档位归零，可重新点档位。',false,true); };
  row.append(sendB,stopB); p.append(row);
  if(ctrl.peerLink){ const open=document.createElement('button'); open.className='primary'; open.textContent='🎛️ 在小窗开始操控';
    open.onclick=()=>window.open(ctrl.peerLink,'zhimo_ctrl','width=420,height=640,noopener'); p.append(open); }
}
$('ctrlToggle').onclick=()=>{ const p=$('ctrlPanel'); const open=p.classList.contains('hidden');
  p.classList.toggle('hidden',!open); if(open){ loadShareInfo().then(renderCtrl); renderCtrl(); } };
function onControlEvent(d){ if(!d) return;
  if(d.type==='link'){ ctrl.peerLink=d.url; ctrl.maxLevel=d.maxLevel||5; ctrl.stopped=false;
    const b=addMessage('她','🎛️ 她发来了操控链接，点操控面板里的「在小窗开始操控」，边聊边调档位。',false);
    $('ctrlPanel').classList.remove('hidden'); renderCtrl(); }
  else if(d.type==='level'){ ctrl.level=d.level; addMessage('系统','🎛️ 对方把档位调到 '+d.level+' 档。',false,true); renderCtrl(); }
  else if(d.type==='stop'){ ctrl.level=0; ctrl.stopped=false; addMessage('系统','■ 已立刻停止，档位归零，可重新点档位。',false,true); renderCtrl(); }
  else if(d.type==='auth'){ addMessage('系统',d.authorized?'🎛️ 对方已授权操控，上限 '+(d.maxLevel||5)+' 档。':'对方已关闭操控授权。',false,true); }
}


// master25: 关注先唤起推特APP，失败回退网页；复制链接备选
(function(){
  var url='https://x.com/Nothneo8';
  function copy(txt,btn){ var done=function(){ if(btn){var o=btn.textContent;btn.textContent='已复制，去推特APP粘贴打开';setTimeout(function(){btn.textContent=o;},2200);} };
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(done).catch(function(){fallback();});}else fallback();
    function fallback(){var i=document.createElement('input');i.value=txt;document.body.append(i);i.select();try{document.execCommand('copy');}catch(_){}i.remove();done();} }
  var fb=document.getElementById('followBtn');
  if(fb) fb.addEventListener('click',function(e){
    if(!/Android|iPhone|iPad/i.test(navigator.userAgent)) return;
    e.preventDefault();
    var t=Date.now(), went=false;
    document.addEventListener('visibilitychange',function(){if(document.hidden)went=true;},{once:true});
    location.href='twitter://user?screen_name=Nothneo8';
    setTimeout(function(){ if(!went&&Date.now()-t<2200) window.open(url,'_blank','noopener'); },1500);
  });
  var fc=document.getElementById('followCopy'); if(fc) fc.onclick=function(){copy(url,fc);};
  var rb=document.getElementById('vrRetryBtn'); if(rb) rb.onclick=function(){vrToggleMic();};
  var vc=document.getElementById('vrCopyLink'); if(vc) vc.onclick=function(){copy(location.origin+'/',vc);};
})();
