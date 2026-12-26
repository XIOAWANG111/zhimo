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
  return false;
}

async function postWhisper(url, apiKey, wav, model, extraFields) {
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  fd.append('model', model);
  fd.append('language', 'zh');
  fd.append('response_format', 'json');
  // temperature=0 取确定解码，显著减少数字串漏位/并位与同音错字
  fd.append('temperature', '0');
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

// 读快缓解：把送 ASR 的音频副本线性降速拉长（factor<1 表示拉长），让快读回到接近正常语速，
// 显著提升 Whisper 对连读/同音粘连的识别率。仅作用于 ASR 副本，F0 性别校验用原始 PCM 不受影响。
function slowdownPcm(pcm16, factor) {
  const n = Math.floor(pcm16.length / 2);
  if (!factor || factor >= 0.999 || n < 400) return pcm16;
  const outN = Math.floor(n / factor);
  const out = Buffer.alloc(outN * 2);
  for (let i = 0; i < outN; i++) {
    const p = i * factor;
    const i0 = Math.floor(p);
    const f = p - i0;
    const a = pcm16.readInt16LE(i0 * 2);
    const b = pcm16.readInt16LE(Math.min(i0 + 1, n - 1) * 2);
    let v = Math.round(a + (b - a) * f);
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
    out.writeInt16LE(v, i * 2);
  }
  return out;
}

// 主模型默认用完整版 large-v3（中文/数字串识别明显优于蒸馏 turbo）；429 时切备用模型桶重试
// 仅当显式设置 GROQ_ASR_MODEL 才覆盖默认
async function groqWhisper(wav, extraFields) {
  const primary = process.env.GROQ_ASR_MODEL || 'whisper-large-v3';
  const backup = primary === 'whisper-large-v3' ? 'whisper-large-v3-turbo' : 'whisper-large-v3';
  const candidates = [primary, backup];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await postWhisper(GROQ_URL, process.env.GROQ_API_KEY, wav, candidates[i], extraFields);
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
async function openaiWhisper(wav, extraFields) {
  const model = process.env.OPENAI_ASR_MODEL || 'whisper-1';
  return postWhisper('https://api.openai.com/v1/audio/transcriptions', process.env.OPENAI_API_KEY, wav, model, extraFields);
}
// Cloudflare Workers AI（@cf/openai/whisper）：multipart 上传并指定中文，减少语种误判
async function cfWhisper(wav) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/openai/whisper`;
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  fd.append('language', 'zh');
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
// Azure Speech：需 endpoint + key + deployment，未完整联调（占位，抛不可用）
async function azureStt() {
  throw Object.assign(new Error('azure provider 未实现，请用 groq/openai/cloudflare'), { code: 'asr_unavailable' });
}

// 仅作语言/数字格式偏置，绝不包含当轮验证码或承诺句答案，避免透题
const DEFAULT_PROMPT = '以下是一段简体中文普通话朗读，内容为身份承诺与逐位读出的数字（数字可能用中文或英文读出），请用简体中文转写，数字一律用阿拉伯数字表示。';

async function recognize(pcm16, opts = {}) {
  const p = provider();
  // 默认降速到 0.78x（拉长约 1.28 倍）缓解读快；ASR_SLOWDOWN=1 关闭
  const factor = opts.slowdown !== undefined ? opts.slowdown
    : (process.env.ASR_SLOWDOWN === '1' ? 1 : Number(process.env.ASR_SLOWDOWN || 0.78));
  const wav = pcm16ToWav(slowdownPcm(pcm16, factor), opts.sampleRate || 16000);
  const cfReady = !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN);
  const extraFields = { prompt: opts.prompt || DEFAULT_PROMPT };
  let text = '';
  let used = p;
  if (p === 'groq') {
    try {
      text = await groqWhisper(wav, extraFields); // 内部已含 large-v3↔turbo 的 429 互切
    } catch (e) {
      // Groq 全桶限流/不可用时，自动切 Cloudflare Whisper 兜底（额度更大、独立配额）
      if (!cfReady) throw e;
      text = await cfWhisper(wav);
      used = 'cloudflare(fallback)';
    }
  } else if (p === 'openai') text = await openaiWhisper(wav, extraFields);
  else if (p === 'cloudflare') text = await cfWhisper(wav);
  else if (p === 'azure') text = await azureStt(wav);
  else throw Object.assign(new Error('unknown ASR cloud provider: ' + p), { code: 'asr_unavailable' });
  return { text, confidence: null, provider: used };
}

module.exports = { recognize, configured, provider, pcm16ToWav };
