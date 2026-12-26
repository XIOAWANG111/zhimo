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
  for (const [k, v] of Object.entries(extraFields || {})) fd.append(k, v);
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

// 主模型 429 限流时自动切到备用模型桶重试（turbo 与 large-v3 配额桶独立）
async function groqWhisper(wav) {
  const primary = process.env.GROQ_ASR_MODEL || 'whisper-large-v3-turbo';
  const backup = primary === 'whisper-large-v3-turbo' ? 'whisper-large-v3' : 'whisper-large-v3-turbo';
  const candidates = [primary, backup];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await postWhisper(GROQ_URL, process.env.GROQ_API_KEY, wav, candidates[i]);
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
async function openaiWhisper(wav) {
  const model = process.env.OPENAI_ASR_MODEL || 'whisper-1';
  return postWhisper('https://api.openai.com/v1/audio/transcriptions', process.env.OPENAI_API_KEY, wav, model);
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

async function recognize(pcm16, opts = {}) {
  const p = provider();
  const wav = pcm16ToWav(pcm16, opts.sampleRate || 16000);
  const cfReady = !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN);
  let text = '';
  let used = p;
  if (p === 'groq') {
    try {
      text = await groqWhisper(wav); // 内部已含 turbo↔large-v3 的 429 互切
    } catch (e) {
      // Groq 全桶限流/不可用时，自动切 Cloudflare Whisper 兜底（额度更大、独立配额）
      if (!cfReady) throw e;
      text = await cfWhisper(wav);
      used = 'cloudflare(fallback)';
    }
  } else if (p === 'openai') text = await openaiWhisper(wav);
  else if (p === 'cloudflare') text = await cfWhisper(wav);
  else if (p === 'azure') text = await azureStt(wav);
  else throw Object.assign(new Error('unknown ASR cloud provider: ' + p), { code: 'asr_unavailable' });
  return { text, confidence: null, provider: used };
}

module.exports = { recognize, configured, provider, pcm16ToWav };
