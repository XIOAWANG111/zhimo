// 可插拔持久化层：配置了 UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN 时，
// 用 Upstash Redis（REST，零依赖）持久化；未配置时完全退回本地文件。
// 用 Upstash 而非 Supabase/Neon 的原因：Redis 常驻不因闲置暂停，免费层够用小站。
'use strict';
const URL = process.env.UPSTASH_REDIS_REST_URL || '';
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const ENABLED = !!(URL && TOKEN);

function enabled() { return ENABLED; }

// Upstash REST pipeline：一次请求执行单条命令，避免 URL 编码/body 解析歧义
async function cmd(...args) {
  const r = await fetch(URL.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify([args]),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('upstash http ' + r.status + ' ' + t.slice(0, 160)); }
  const j = await r.json();
  // /pipeline 返回数组：[{result:...} 或 {error:...}]
  const first = (Array.isArray(j) ? j[0] : j);
  if (first && first.error) throw new Error('upstash error: ' + first.error);
  return (first && 'result' in first) ? first.result : null;
}

async function loadStrict(key) {
  if (!ENABLED) return null;
  const raw = await cmd('GET', key);
  return raw ? JSON.parse(raw) : null;
}

async function load(key) {
  if (!ENABLED) return null;
  try {
    const raw = await cmd('GET', key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    console.error('[persist] load ' + key + ' failed:', e.message);
    return null;
  }
}

// 串行写穿队列：保证后写不被先写覆盖（同一进程内），失败只记日志不影响主流程
let chain = Promise.resolve();
function save(key, obj) {
  if (!ENABLED) return chain;
  const payload = JSON.stringify(obj);
  const p = chain.then(() => cmd('SET', key, payload)).catch((e) => {
    console.error('[persist] save ' + key + ' failed:', e.message);
  });
  chain = p;
  return p;
}

function saveEx(key, obj, ttlSec) {
  if (!ENABLED) return chain;
  const payload = JSON.stringify(obj);
  const p = chain.then(() => cmd('SET', key, payload, 'EX', String(ttlSec))).catch((e) => {
    console.error('[persist] saveEx ' + key + ' failed:', e.message);
  });
  chain = p;
  return p;
}

// 严格写：失败抛错（调用方据此报错/回滚），不像 save 那样只记日志假装成功
async function cmdRetry(...args) {
  try { return await cmd(...args); }
  catch (e) { await new Promise(r => setTimeout(r, 600)); return cmd(...args); }
}
function saveStrict(key, obj) {
  if (!ENABLED) return Promise.reject(new Error('persist disabled'));
  return cmdRetry('SET', key, JSON.stringify(obj));
}

// 每条记录一个 hash field：新旧实例交替时只写自己改的那条，
// 不会像整表 SET 那样把对方刚生成的记录整表覆盖掉。失败抛错。
function hsetMany(key, fields) {
  if (!ENABLED) return Promise.reject(new Error('persist disabled'));
  const args = ['HSET', key];
  for (const [f, v] of Object.entries(fields)) args.push(f, JSON.stringify(v));
  if (args.length === 2) return Promise.resolve(0);
  return cmdRetry(...args);
}

async function hgetall(key) {
  if (!ENABLED) return null;
  const r = await cmd('HGETALL', key);
  if (!r) return null;
  const out = {};
  if (Array.isArray(r)) {
    for (let i = 0; i + 1 < r.length; i += 2) {
      try { out[r[i]] = JSON.parse(r[i + 1]); } catch { out[r[i]] = r[i + 1]; }
    }
  } else if (typeof r === 'object') {
    for (const [f, v] of Object.entries(r)) {
      try { out[f] = typeof v === 'string' ? JSON.parse(v) : v; } catch { out[f] = v; }
    }
  }
  return out;
}

// 按 pattern 扫描删除（只用于 zhimo:photo:* / zhimo:audio:* 等媒体键，绝不碰封禁/邀请码键）
async function scanDelete(pattern) {
  if (!ENABLED) return 0;
  let cursor = '0', deleted = 0;
  do {
    const r = await cmdRetry('SCAN', cursor, 'MATCH', pattern, 'COUNT', '200');
    cursor = String((r && r[0]) || '0');
    const keys = (r && r[1]) || [];
    if (keys.length) deleted += Number(await cmdRetry('DEL', ...keys)) || 0;
  } while (cursor !== '0');
  return deleted;
}
function delKey(key) {
  if (!ENABLED) return Promise.resolve(0);
  return cmdRetry('DEL', key);
}

module.exports = { enabled, load, loadStrict, save, saveEx, saveStrict, hsetMany, hgetall, scanDelete, delKey };
