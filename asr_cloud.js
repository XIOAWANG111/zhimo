// 境外 ASR 多 Provider（可替换）：groq | openai | cloudflare | azure
// 原则：音频仅在内存处理、境外第三方零保留（短日志），隐私说明已写明境外第三方处理。
// 环境变量：
//   ASR_CLOUD_PROVIDER = groq(默认) | openai | cloudflare | azure
//   GROQ_API_KEY / GROQ_ASR_MODEL(默认 whisper-large-v3)
//   OPENAI_API_KEY / OPENAI_ASR_MODEL(默认 whisper-1)
//   CF_ACCOUNT_ID + CF_API_TOKEN（Cloudflare Workers AI）
//   AZURE_ENDPOINT + AZURE_API_KEY + AZURE_DEPLOYMENT（Azure Speech）
// 输入：16k 单声道 PCM16 Buffer；输出：{ text, confidence }
// 失败：抛错，code 为 'asr_unavailable' | 'asr_timeout'
'use strict';
const crypto = require('crypto');

function pcm16ToWav(pcm16, sampleRate) {
  const n = pcm16.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + n, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);   // PCM
  header.writeUInt16LE(1, 22);   // 单声道
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // 字节率
  header.writeUInt16LE(2, 32);   // 块对齐
  header.writeUInt16LE(16, 34);  // 位深
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(n, 40);
  return Buffer.concat([header, pcm16]);
}

function provider() {
  return (process.env.ASR_CLOUD_PROVIDER || 'groq').toLowerCase();
}
function configured() {
  const p = provider();
  if (p === 'groq') return !!process.env.GROQ_API_KEY;
  if (p === 'openai') return !!process.env.OPENAI_API_KEY;
  if (p === 'cloudflare') return !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN);
  if (p === 'azure') return !!(process.env.AZURE_ENDPOINT && process.env.AZURE_API_KEY && process.env.AZURE_DEPLOYMENT);
  if (p === 'qwen') return !!process.env.DASHSCOPE_API_KEY;
  return false;
}

async function postWhisper(url, apiKey, wav, model, extraFields, language) {
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  fd.append('model', model);
  // language 为空 = 不指定、由 Whisper 自动判语种。验证码关中英文读法都合法，
  // 强制 zh 会把英文读数转写得更不稳定（省略号/空转写）；承诺句则固定 zh。
  if (language) fd.append('language', language);
  fd.append('response_format', 'json');
  // temperature=0 取确定解码，显著减少数字串漏位/并位与同音错字
  if (!extraFields || extraFields.temperature === undefined) fd.append('temperature', '0');
  for (const [k, v] of Object.entries(extraFields || {})) {
    if (v !== undefined && v !== null && v !== '') fd.append(k, v);
  }
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + apiKey },
      body: fd,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new Error('cloud ASR network error'), { code: 'asr_timeout' });
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw Object.assign(new Error('cloud ASR http ' + resp.status + ' ' + body.slice(0, 120)), { code: 'asr_unavailable' });
  }
  const json = await resp.json().catch(() => null);
  const text = (json && json.text) ? String(json.text) : '';
  return text.trim();
}

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- ASR 前预处理（仅作用于送 ASR 的副本，F0 校验用原始 PCM 不受影响）----------
// 录音里有点击开始到开口的首静音 + 读完等判定的尾静音（各 1 秒以上），且前端关了
// autoGainControl，手机麦录音常偏小声。短数字串夹在长静音里、音量又低，是 Whisper
// 输出省略号/空转写的主要诱因。这里做：去直流 -> 裁首尾静音（留 250ms 填充）-> 响度归一。
function preparePcmForAsr(pcm16, sampleRate) {
  const sr = sampleRate || 16000;
  const n = Math.floor(pcm16.length / 2);
  if (n < 400) return pcm16;
  const x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) { x[i] = pcm16.readInt16LE(i * 2) / 32768; mean += x[i]; }
  mean /= n;
  for (let i = 0; i < n; i++) x[i] -= mean;

  const frameLen = Math.max(160, Math.floor(sr * 0.02)); // 20ms
  const frames = [];
  for (let off = 0; off + frameLen <= n; off += frameLen) {
    let s = 0;
    for (let i = 0; i < frameLen; i++) s += x[off + i] * x[off + i];
    frames.push(Math.sqrt(s / frameLen));
  }
  if (!frames.length) return pcm16;
  const sorted = [...frames].sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] || 0;
  const peakFrame = sorted[sorted.length - 1] || 0;
  if (peakFrame <= 0) return pcm16;
  // 阈值既要高于底噪，也不能高到把低增益录音的正常音节全裁掉
  const thresh = Math.min(Math.max(0.008, noiseFloor * 3, peakFrame * 0.08), peakFrame * 0.35);
  let first = frames.findIndex((r) => r > thresh);
  let last = frames.length - 1;
  while (last > 0 && frames[last] <= thresh) last--;
  if (first < 0) first = 0;
  const pad = Math.floor(sr * 0.25);
  const start = Math.max(0, first * frameLen - pad);
  const end = Math.min(n, (last + 1) * frameLen + pad);

  // 响度归一：只放大偏小声的录音（目标活动段 RMS≈0.10，上限 10 倍且不削波），不压正常音量
  let s = 0, peak = 0, cnt = 0;
  for (let i = first * frameLen; i < Math.min(n, (last + 1) * frameLen); i++) {
    s += x[i] * x[i]; cnt++;
    const a = Math.abs(x[i]); if (a > peak) peak = a;
  }
  const activeRms = cnt ? Math.sqrt(s / cnt) : 0;
  let gain = 1;
  if (activeRms > 0 && activeRms < 0.10) gain = Math.min(0.10 / activeRms, 10);
  if (peak > 0 && peak * gain > 0.95) gain = 0.95 / peak;

  const out = Buffer.alloc((end - start) * 2);
  let hpPrevIn = 0, hpPrevOut = 0;
  const hpAlpha = 0.97; // 约 80Hz 高通，去手机握持/风噪低频隆隆声
  for (let i = start; i < end; i++) {
    const hp = hpAlpha * (hpPrevOut + x[i] - hpPrevIn);
    hpPrevIn = x[i]; hpPrevOut = hp;
    let y = hp * gain;
    y = Math.tanh(y * 1.6) / Math.tanh(1.6); // 软压缩：强音节压一点、弱音节相对抬升
    let v = Math.round(y * 32767);
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
    out.writeInt16LE(v, (i - start) * 2);
  }
  return out;
}

// 读快缓解：WSOLA 变速不变调（factor<1 表示拉长）。旧实现是线性重采样，降速的同时
// 把音高/共振峰一起压低（0.68 倍速≈音高降到 68%），中文声调变形反而更难识别。
function timeStretchPcm(pcm16, factor) {
  const n = Math.floor(pcm16.length / 2);
  if (!factor || factor >= 0.999 || n < 2048) return pcm16;
  const f = Math.max(0.5, factor);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = pcm16.readInt16LE(i * 2) / 32768;
  const win = 1024, synHop = 256, overlap = win - synHop;
  const hann = new Float32Array(win);
  for (let i = 0; i < win; i++) hann[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (win - 1)));
  const outLen = Math.floor(n / f);
  const out = new Float32Array(outLen + win);
  const norm = new Float32Array(outLen + win);
  for (let synPos = 0; synPos + win <= out.length; synPos += synHop) {
    const expected = Math.round(synPos * f);
    let anaPos = Math.min(expected, Math.max(0, n - win));
    if (synPos > 0) {
      // 在期望位置附近找与已合成重叠段波形最相似的起点，避免拼接处相位抵消
      const cmpLen = Math.min(512, overlap);
      let best = -Infinity;
      const lo = Math.max(0, expected - synHop), hi = Math.min(n - win, expected + synHop);
      for (let cand = lo; cand <= hi; cand += 4) {
        let s = 0;
        for (let i = 0; i < cmpLen; i++) s += x[cand + i] * out[synPos + i];
        if (s > best) { best = s; anaPos = cand; }
      }
    }
    for (let i = 0; i < win; i++) {
      out[synPos + i] += x[anaPos + i] * hann[i];
      norm[synPos + i] += hann[i];
    }
    if (anaPos + win >= n) break;
  }
  const buf = Buffer.alloc(outLen * 2);
  for (let i = 0; i < outLen; i++) {
    const v = norm[i] > 0.2 ? out[i] / norm[i] : out[i];
    let s16 = Math.round(v * 32767);
    if (s16 > 32767) s16 = 32767; else if (s16 < -32768) s16 = -32768;
    buf.writeInt16LE(s16, i * 2);
  }
  return buf;
}

// 主模型默认用完整版 large-v3（中文/数字串识别明显优于蒸馏 turbo）；429 时切备用模型桶重试
// 仅当显式设置 GROQ_ASR_MODEL 才覆盖默认
async function groqWhisper(wav, extraFields, language) {
  const primary = process.env.GROQ_ASR_MODEL || 'whisper-large-v3';
  const backup = primary === 'whisper-large-v3' ? 'whisper-large-v3-turbo' : 'whisper-large-v3';
  const candidates = [primary, backup];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await postWhisper(GROQ_URL, process.env.GROQ_API_KEY, wav, candidates[i], extraFields, language);
    } catch (e) {
      lastErr = e;
      const isRateLimit = /429|rate limit/i.test(e.message || '');
      if (!isRateLimit || i === candidates.length - 1) throw e;
      // 短暂退避后切备用模型桶，避免瞬时连打；总耗时仍远低于 submit 超时
      await sleep(300);
    }
  }
  throw lastErr;
}
async function openaiWhisper(wav, extraFields, language) {
  const model = process.env.OPENAI_ASR_MODEL || 'whisper-1';
  return postWhisper('https://api.openai.com/v1/audio/transcriptions', process.env.OPENAI_API_KEY, wav, model, extraFields, language);
}
// Cloudflare Workers AI（@cf/openai/whisper）：multipart 上传；language 为空时不指定、自动判语种
async function cfWhisper(wav, language) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/openai/whisper`;
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  if (language) fd.append('language', language);
  let resp;
  try {
    resp = await fetch(base, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token },
      body: fd,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new Error('cloudflare ASR network error'), { code: 'asr_timeout' });
  }
  const json = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw Object.assign(new Error('cloudflare ASR ' + (json && json.errors && json.errors[0] ? json.errors[0].message : resp.status)), { code: 'asr_unavailable' });
  }
  const text = json && json.result ? String(json.result.text || '') : '';
  return text.trim();
}
// Qwen3-ASR-Flash（阿里通义，中文 CER 约为 Whisper 的 1/3）：DashScope OpenAI 兼容接口
// 环境变量：DASHSCOPE_API_KEY；DASHSCOPE_BASE_URL 默认新加坡国际站（境外处理，与隐私说明一致）
async function qwenAsr(wav, language) {
  const base = (process.env.DASHSCOPE_BASE_URL || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');
  const body = {
    model: process.env.QWEN_ASR_MODEL || 'qwen3-asr-flash',
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + wav.toString('base64') } }] }],
    stream: false,
    asr_options: { enable_itn: true, ...(language ? { language } : {}) },
  };
  let resp;
  try {
    resp = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + process.env.DASHSCOPE_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw Object.assign(new Error('qwen ASR network error'), { code: 'asr_timeout' });
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw Object.assign(new Error('qwen ASR http ' + resp.status + ' ' + t.slice(0, 120)), { code: 'asr_unavailable' });
  }
  const json = await resp.json().catch(() => null);
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) return content.map((c) => (c && c.text) || '').join('').trim();
  return '';
}

// Azure Speech：需 endpoint + key + deployment，未完整联调（占位，抛不可用）
async function azureStt() {
  throw Object.assign(new Error('azure provider 未实现，请用 groq/openai/cloudflare'), { code: 'asr_unavailable' });
}

// 仅作语言/格式偏置，绝不包含当轮验证码、示例数字串或承诺句答案，避免透题/照抄。
// Whisper 的 prompt 是「上文」而非指令，长指令句对短音频反而容易诱发省略号/幻觉，保持简短。
const DEFAULT_PROMPT = '简体中文普通话朗读，数字用阿拉伯数字表示。';

async function recognize(pcm16, opts = {}) {
  const p = provider();
  // 默认降速到 0.78x（拉长约 1.28 倍）缓解读快；ASR_SLOWDOWN=1 关闭
  const factor = opts.slowdown !== undefined ? opts.slowdown
    : (process.env.ASR_SLOWDOWN === '1' ? 1 : Number(process.env.ASR_SLOWDOWN || 0.78));
  const sampleRate = opts.sampleRate || 16000;
  // 先裁静音+响度归一，再变速不变调；opts.language='' 表示自动判语种，未传默认 zh
  const language = opts.language !== undefined ? opts.language : 'zh';
  const prepared = preparePcmForAsr(pcm16, sampleRate);
  const wav = pcm16ToWav(timeStretchPcm(prepared, factor), sampleRate);
  const cfReady = !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN);
  const extraFields = { prompt: opts.prompt || DEFAULT_PROMPT, ...(opts.temperature !== undefined ? { temperature: String(opts.temperature) } : {}) };
  let text = '';
  let used = p;
  if (p === 'groq') {
    try {
      text = await groqWhisper(wav, extraFields, language); // 内部已含 large-v3↔turbo 的 429 互切
    } catch (e) {
      // Groq 全桶限流/不可用时，依次切 Qwen3-ASR / Cloudflare Whisper 兜底（独立配额）
      if (process.env.DASHSCOPE_API_KEY) { text = await qwenAsr(wav, language); used = 'qwen(fallback)'; }
      else if (cfReady) { text = await cfWhisper(wav, language); used = 'cloudflare(fallback)'; }
      else throw e;
    }
  } else if (p === 'openai') text = await openaiWhisper(wav, extraFields, language);
  else if (p === 'cloudflare') text = await cfWhisper(wav, language);
  else if (p === 'qwen') text = await qwenAsr(wav, language);
  else if (p === 'azure') text = await azureStt(wav);
  else throw Object.assign(new Error('unknown ASR cloud provider: ' + p), { code: 'asr_unavailable' });
  return { text, confidence: null, provider: used };
}

module.exports = {
  recognize, configured, provider, pcm16ToWav,
  _internal: { preparePcmForAsr, timeStretchPcm },
};
