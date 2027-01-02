const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { Server } = require('socket.io');
const persist = require('./persist');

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
const REPORT_AUTOBAN = (() => { const n = Number(process.env.REPORT_AUTOBAN); return Number.isFinite(n) && n >= 1 ? Math.min(2, Math.floor(n)) : 2; })(); // 被举报达到该次数自动封禁（环境变量写错也不能让自动封禁失效）
const ROOM_GRACE_MS = 90000; // 1v1 房间断线重连宽限期：切后台回来仍能续聊
// 测试入口：仅开发/内网或显式 SKIP_VERIFY=true 时启用；生产（NODE_ENV=production）默认关闭。
const IS_PROD = process.env.NODE_ENV === 'production';
const SKIP_VERIFY = process.env.SKIP_VERIFY === 'true' || (!IS_PROD && process.env.SKIP_VERIFY !== 'false');
const TEST_CODE = SKIP_VERIFY ? pickEnv('TEST_CODE', 'zhimo-test-2026') : '';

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
let persistHealth={ok:!persist.enabled(),degraded:false,lastError:null,lastOkAt:null,lastFailAt:null};
function notePersistOk(){persistHealth={ok:true,degraded:false,lastError:null,lastOkAt:Date.now(),lastFailAt:persistHealth.lastFailAt};}
function notePersistFail(e){persistHealth={ok:false,degraded:true,lastError:String(e&&e.message||e).slice(0,200),lastOkAt:persistHealth.lastOkAt,lastFailAt:Date.now()};console.error('[persist] degraded:',persistHealth.lastError);}
function mergeRecord(cur,rec){
  if(!cur)return rec; if(!rec||typeof rec!=='object')return cur;
  const union=(a,b,key)=>{const seen=new Set((a||[]).map(key));return [...(a||[]),...((b||[]).filter(x=>x&&!seen.has(key(x))))];};
  cur.photos=union(cur.photos,rec.photos,x=>x.file);
  cur.reportsFrom=union(cur.reportsFrom,rec.reportsFrom,x=>(x.anonId||'')+'@'+(x.at||0));
  cur.reportTranscripts=union(cur.reportTranscripts,rec.reportTranscripts,x=>x.at);
  cur.friends=union(cur.friends,rec.friends,x=>x.anonId);
  cur.reports=Math.max(cur.reports||0,rec.reports||0,cur.reportsFrom.length);
  cur.invitedCount=Math.max(cur.invitedCount||0,rec.invitedCount||0);
  cur.voice=!!(cur.voice||rec.voice); cur.hand=!!(cur.hand||rec.hand);
  if(!cur.xUserId&&rec.xUserId){cur.xUserId=rec.xUserId;cur.xUsername=rec.xUsername||cur.xUsername;}
  if(!cur.appealCode&&rec.appealCode)cur.appealCode=rec.appealCode;
  if(rec.m26&&!cur.m26)cur.m26=rec.m26; else if(rec.m26&&cur.m26){for(const k of ['verifiedGirl','streamer'])if(rec.m26[k]&&rec.m26[k].status==='approved')cur.m26[k]=rec.m26[k]; if(!cur.m26.recoveryHash&&rec.m26.recoveryHash)cur.m26.recoveryHash=rec.m26.recoveryHash; const cp=cur.m26.profile||{},rp=rec.m26.profile||{}; if(rp.nickname&&(!cp.nickname||(rp.updatedAt||0)>(cp.updatedAt||0)))cur.m26.profile=rp; if(cur.m26.profile&&cur.m26.profile.nickname)cur.m26.nick=cur.m26.profile.nickname;}
  cur.lastSeenAt=Math.max(cur.lastSeenAt||0,rec.lastSeenAt||0)||cur.lastSeenAt;
  const rt=Math.max(rec.bannedAt||0,rec.unbannedAt||0),ct=Math.max(cur.bannedAt||0,cur.unbannedAt||0);
  if(rt>ct){cur.banned=!!rec.banned;cur.bannedReason=rec.bannedReason||null;cur.bannedAt=rec.bannedAt||null;cur.unbannedAt=rec.unbannedAt||null;if(rec.appealCode)cur.appealCode=rec.appealCode;if(!cur.banned)cur.appealCode=null;}
  return cur;
}
function mergeVerifications(cloud){if(!cloud||typeof cloud!=='object')return;for(const[id,rec]of Object.entries(cloud))verifications[id]=mergeRecord(verifications[id],rec);}
let cloudSaveTimer=null,cloudSavePending=false,cloudSaving=false;
async function saveState(){
  try{fs.writeFileSync(STATE_FILE,JSON.stringify(verifications,null,2));}catch{}
  if(!persist.enabled())return{persisted:false,local:true};
  if(cloudSaveTimer||cloudSaving){cloudSavePending=true;return{persisted:false,queued:true};}
  cloudSaveTimer=setTimeout(()=>{cloudSaveTimer=null;if(cloudSavePending){cloudSavePending=false;saveState();}},10000);
  cloudSaving=true;
  try{
    const cv=await persist.loadStrict('zhimo:verifications'); // 读失败抛错：绝不把失败当空表覆盖云端
    mergeVerifications(cv);
    await persist.saveStrict('zhimo:verifications',verifications);
    notePersistOk(); return{persisted:true};
  }catch(e){notePersistFail(e);cloudSavePending=true;return{persisted:false,error:persistHealth.lastError};}
  finally{cloudSaving=false;}
}
loadState();

// ==================== 邀请码（站长发放，凭码免语音验证） ====================
const INVITES_FILE = path.join(DATA_DIR, 'invites.json');
let invites = {}; // code -> { createdAt, expiresAt, maxUses, uses, usedBy[], note, revoked }
function loadInvites() {
  try { invites = JSON.parse(fs.readFileSync(INVITES_FILE, 'utf8')) || {}; } catch {}
}
function mergeInvites(cloud) {
  if (!cloud || typeof cloud !== 'object') return;
  for (const [code, rec] of Object.entries(cloud)) {
    if (!rec || typeof rec !== 'object') continue;
    const cur = invites[code];
    if (!cur) { invites[code] = rec; continue; }
    cur.revoked = !!(cur.revoked || rec.revoked);
    cur.uses = Math.max(Number(cur.uses||0), Number(rec.uses||0));
    const seen = new Set((cur.usedBy||[]).map(u=>u.anonId));
    cur.usedBy = [...(cur.usedBy||[]), ...((rec.usedBy||[]).filter(u=>u&&!seen.has(u.anonId)))];
    cur.uses = Math.max(cur.uses, cur.usedBy.length);
  }
}
const INVITES_HASH = 'zhimo:invites:hash'; // 每码一条记录；旧整表 zhimo:invites 只读合并迁移，不再整表写
async function refreshInvitesStrict() {
  if (!persist.enabled()) return false;
  // 任一读取失败直接抛错：绝不能把失败当云端为空，随后整表覆盖（master3 漏了这条）
  const [legacy, hash] = await Promise.all([persist.loadStrict('zhimo:invites'), persist.hgetall(INVITES_HASH)]);
  mergeInvites(legacy);
  mergeInvites(hash);
  return true;
}
async function refreshInvites() {
  try { return await refreshInvitesStrict(); } catch (e) { console.error('[persist] refresh invites failed:', e.message); return false; }
}
// changed: 本次改动的码（只写这几条到云端）；不传则全量补写（启动迁移用）
async function saveInvites(changed) {
  const cloud = await refreshInvitesStrict(); // 读失败抛错，调用方回滚并报错，不假装保存成功
  try { fs.writeFileSync(INVITES_FILE, JSON.stringify(invites, null, 2)); } catch {}
  if (!cloud) return;
  const codes = Array.isArray(changed) && changed.length ? changed : Object.keys(invites);
  const fields = {};
  for (const c of codes) if (invites[c]) fields[c] = invites[c];
  try { await persist.hsetMany(INVITES_HASH, fields); } // 写失败抛错
  catch (e) {
    // hash 写不进时退回旧整表 SET（读取时两边都会合并），别让生成直接失败
    console.error('[persist] invites hash write failed, fallback to whole-table:', e.message);
    await persist.saveStrict('zhimo:invites', invites);
  }
}
loadInvites();

// 启动同步：若配置了云持久化，先从云拉取覆盖本地内存，再开始监听端口；
// 云为空但本地有数据时反向推上去（首次迁移）。失败只记日志，退回本地文件模式。
let bannedDevices = { fps: {}, ips: {}, xIds: {} };
function saveBannedDevices() { /* 不再整表写 bannedDevices：旧实例会覆盖新封禁；单条封禁只写 BANS_HASH */ }
const BANS_HASH = 'zhimo:bans:hash'; // 每条封禁一条云记录，整表写失败/被覆盖也不丢单条封禁
// 立即把被封者踢出排队/一对一/群聊/语音房并断开连接（此前封禁只拦下一次匹配，房内照样能聊）
function kickBanned(anonId) {
  let kicked = 0;
  for (const [sid, w] of [...waiting]) if (w.anonId === anonId) waiting.delete(sid);
  for (const [topic, g] of groups) {
    let changed = false;
    for (const [sid, m] of [...g.members]) if (m.anonId === anonId) { g.members.delete(sid); socketToGroup.delete(sid); changed = true; }
    clearTimeout(g.graceTimers.get(anonId)); g.graceTimers.delete(anonId);
    if (changed) broadcastGroupCount(topic);
  }
  for (const [room, members] of voiceRooms) {
    let changed = false;
    for (const [sid, m] of [...members]) if (m.anonId === anonId) { members.delete(sid); socketToVoiceRoom.delete(sid); changed = true; }
    if (changed) broadcastVoiceRoom(room);
  }
  for (const [rid, room] of [...rooms]) {
    if (room.aAnon === anonId) leaveRoom(room.a, true);
    else if (room.bAnon === anonId) leaveRoom(room.b, true);
  }
  for (const sock of onlineSockets(anonId)) {
    kicked++;
    waiting.delete(sock.id); leaveVoiceRoom(sock.id); leaveGroup(sock.id); leaveRoom(sock.id, true);
    try { sock.emit('error_message', { message: '你已被封禁，无法继续使用。申诉码：' + ensureAppealCode(anonId), code: 'banned', appealCode: ensureAppealCode(anonId) }); } catch (_) {}
    setTimeout(() => { try { sock.disconnect(true); } catch (_) {} }, 300);
  }
  return kicked;
}
// 统一封禁：身份 + 设备指纹 + IP 一起封（自动封禁此前只封身份，换个身份就回来；
// 后台封禁此前取 voiceSession.ip，而实际存的是 voiceSession.device.ip，IP 从没封上）
function genAppealCode(){const A='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';const p=n=>Array.from(crypto.randomBytes(n)).map(b=>A[b%A.length]).join('');let c;do{c='ZM-AP-'+p(4)+'-'+p(4);}while(Object.values(verifications).some(v=>v&&v.appealCode===c));return c;}
function ensureAppealCode(anonId){const v=getOrCreate(anonId);if(!v.appealCode)v.appealCode=genAppealCode();return v.appealCode;}
function bannedAnonFor(anonId,fp,ip,xId){if(anonId&&verifications[anonId]&&verifications[anonId].banned)return anonId;if(fp&&bannedDevices.fps[fp])return bannedDevices.fps[fp];if(ip&&bannedDevices.ips[ip])return bannedDevices.ips[ip];if(xId&&bannedDevices.xIds&&bannedDevices.xIds[String(xId)])return bannedDevices.xIds[String(xId)];return null;}
function appealFor(anonId,fp,ip,xId){const id=bannedAnonFor(anonId,fp,ip,xId);return id?ensureAppealCode(id):null;}
async function applyBan(anonId, reason) {
  const v = getOrCreate(anonId);
  v.banned = true; v.bannedReason = reason || '违反社区规则'; v.bannedAt = Date.now(); v.unbannedAt = null; v.appealCode = genAppealCode();
  const fps = new Set(), ips = new Set();
  const dev = (v.voiceSession && v.voiceSession.device) || {};
  if (dev.fp) fps.add(String(dev.fp).slice(0, 64));
  if (v.lastFp) fps.add(v.lastFp);
  if (dev.ip) ips.add(dev.ip);
  if (v.voiceSession && v.voiceSession.ip) ips.add(v.voiceSession.ip);
  if (v.lastIp) ips.add(v.lastIp);
  for (const sock of onlineSockets(anonId)) { const ip = socketIpOf(sock); if (ip) ips.add(ip); }
  for (const fp of fps) bannedDevices.fps[fp] = anonId;
  for (const ip of ips) bannedDevices.ips[ip] = anonId;
  const xIds = new Set();
  if (v.xUserId) xIds.add(String(v.xUserId));
  if (!bannedDevices.xIds) bannedDevices.xIds = {};
  for (const xid of xIds) bannedDevices.xIds[xid] = anonId;
  const kicked = kickBanned(anonId);
  saveBannedDevices(); saveState();
  let persisted = false, persistError = null;
  if (persist.enabled()) {
    try { await persist.hsetMany(BANS_HASH, { [anonId]: { banned: true, reason: v.bannedReason, bannedAt: v.bannedAt, appealCode: v.appealCode, fps: [...fps], ips: [...ips], xIds: [...xIds] } }); persisted = true; }
    catch (e) { persistError = e.message; console.error('[ban] persist failed:', e.message); }
  }
  return { banned: true, appealCode: v.appealCode, deviceBanned: fps.size > 0, ipBanned: ips.size > 0, xBanned: xIds.size > 0, kicked, persisted, persistError };
}
async function applyUnban(anonId) {
  const v = getOrCreate(anonId);
  v.banned = false; v.bannedReason = null; v.unbannedAt = Date.now(); v.lastAppealCode = v.appealCode || v.lastAppealCode || null; v.appealCode = null; v.reports = 0; v.reportsFrom = [];
  for (const k of Object.keys(bannedDevices.fps)) if (bannedDevices.fps[k] === anonId) delete bannedDevices.fps[k];
  for (const k of Object.keys(bannedDevices.ips)) if (bannedDevices.ips[k] === anonId) delete bannedDevices.ips[k];
  if (!bannedDevices.xIds) bannedDevices.xIds = {};
  for (const k of Object.keys(bannedDevices.xIds)) if (bannedDevices.xIds[k] === anonId) delete bannedDevices.xIds[k];
  saveBannedDevices(); saveState();
  let persisted = false, persistError = null;
  if (persist.enabled()) {
    try { await persist.hsetMany(BANS_HASH, { [anonId]: { banned: false, unbannedAt: v.unbannedAt, appealCode: null, fps: [], ips: [], xIds: [] } }); persisted = true; }
    catch (e) { persistError = e.message; console.error('[ban] persist failed:', e.message); }
  }
  return { banned: false, persisted, persistError };
}
async function syncFromCloud() {
  if (!persist.enabled()) return;
  // 读取失败绝不能当作云端为空去覆盖（曾导致邀请码更新后失效）
  const loadSafe = async (k) => { try { return { ok:true, v: await persist.loadStrict(k) }; } catch(e){ console.error('[persist] sync '+k+' failed:', e.message); return { ok:false, v:null }; } };
  const [rv, rb] = await Promise.all([loadSafe('zhimo:verifications'), loadSafe('zhimo:bannedDevices')]);
  const cv=rv.v, cb=rb.v;
  if (cb && typeof cb === 'object') { Object.assign(bannedDevices.fps, cb.fps||{}); Object.assign(bannedDevices.ips, cb.ips||{}); Object.assign(bannedDevices.xIds, cb.xIds||{}); }
  if (cv && typeof cv === 'object') mergeVerifications(cv); else if (!rv.ok) notePersistFail(new Error('sync verifications read failed')); if(!rb.ok) notePersistFail(new Error('sync bannedDevices read failed'));
  // 合并单条封禁记录（墓碑解封不被旧整表复活）
  try {
    const bansHash = await persist.hgetall(BANS_HASH);
    if (bansHash) for (const [id, rec] of Object.entries(bansHash)) {
      if (!rec || typeof rec !== 'object') continue;
      if (rec.banned) {
        const v = verifications[id] || (verifications[id] = { voice: false, hand: false, banned: false, reports: 0, reportsFrom: [] });
        if (!v.unbannedAt || (rec.bannedAt || 0) >= v.unbannedAt) { v.banned = true; v.bannedReason = rec.reason || v.bannedReason || '违反社区规则'; v.bannedAt = rec.bannedAt || v.bannedAt || Date.now(); if(rec.appealCode) v.appealCode=rec.appealCode; }
        (rec.fps || []).forEach((fp) => { bannedDevices.fps[fp] = id; });
        (rec.ips || []).forEach((ip) => { bannedDevices.ips[ip] = id; });
        if (!bannedDevices.xIds) bannedDevices.xIds = {};
        (rec.xIds || []).forEach((xid) => { bannedDevices.xIds[String(xid)] = id; });
        if (v.banned && v.xUserId) bannedDevices.xIds[String(v.xUserId)] = id;
      } else if (rec.unbannedAt) {
        const v = verifications[id];
        if (v && rec.unbannedAt >= (v.bannedAt || 0)) { v.banned = false; v.bannedReason = null; v.unbannedAt = rec.unbannedAt; v.appealCode = null; }
        for (const k of Object.keys(bannedDevices.fps)) if (bannedDevices.fps[k] === id) delete bannedDevices.fps[k];
        for (const k of Object.keys(bannedDevices.ips)) if (bannedDevices.ips[k] === id) delete bannedDevices.ips[k];
        if (!bannedDevices.xIds) bannedDevices.xIds = {};
        for (const k of Object.keys(bannedDevices.xIds)) if (bannedDevices.xIds[k] === id) delete bannedDevices.xIds[k];
      }
    }
  } catch (e) { console.error('[persist] sync bans failed:', e.message); }
  // 邀请码：合并旧整表 + 每码记录，再全量补写到 hash 完成迁移；读失败不写任何东西
  try { await saveInvites(); } catch (e) { console.error('[persist] sync invites failed, kept local only:', e.message); }
  try { await cleanupOldData(false); } catch (e) { console.error('[cleanup] failed:', e.message); lastCleanup = { ok:false, error: String(e.message||e).slice(0,160) }; }
  console.log('[persist] Upstash enabled, verifications=' + Object.keys(verifications).length + ', invites=' + Object.keys(invites).length);
}


// ==================== 一次性清理旧数据腾 Upstash 额度（master10） ====================
// 站长要求：之前的照片/录音/旧验证记录全删，只保留封禁（举报与邀请码一并保留）。
let lastCleanup = null;
async function cleanupOldData(force) {
  if (!persist.enabled()) return { ok:false, error:'persist disabled' };
  if (!force) {
    let marker; try{marker=await persist.loadStrict('zhimo:purge:master10');}catch(e){notePersistFail(e);lastCleanup={skipped:true,error:'marker read failed, cleanup skipped: '+e.message};return lastCleanup;}
    if (marker) { lastCleanup = { skipped:true, at: marker.at || null }; return lastCleanup; }
  }
  const before = Object.keys(verifications).length;
  const bannedBefore = Object.values(verifications).filter(v=>v&&v.banned).length;
  const photosDeleted = await persist.scanDelete('zhimo:photo:*');
  const audiosDeleted = await persist.scanDelete('zhimo:audio:*');
  await persist.delKey('zhimo:sessions').catch(()=>{});
  let kept = 0;
  for (const [id, v] of Object.entries(verifications)) {
    if (v && (v.banned || (v.reports||0) > 0)) {
      v.photos = []; v.voiceAudio = null; v.challengeAudio = null; v.video = null;
      v.reportTranscripts = (v.reportTranscripts||[]).filter(x=>Date.now()-x.at < 7*24*3600*1000);
      kept++;
    } else delete verifications[id];
  }
  // 直写修剪后的整表（不走 saveState 的照片合并，防已删照片引用被云端旧数据合并回来）
  await persist.saveStrict('zhimo:verifications', verifications);
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(verifications, null, 2)); } catch {}
  lastCleanup = { ok:true, at: Date.now(), verificationsBefore: before, kept, bannedKept: bannedBefore,
    invitesKept: Object.keys(invites).length, photosDeleted, audiosDeleted };
  await persist.saveStrict('zhimo:purge:master10', { at: lastCleanup.at }).catch(()=>{});
  console.log('[cleanup] ' + JSON.stringify(lastCleanup));
  return lastCleanup;
}

// 去掉易混淆字符 I/O/0/1，方便口头传达与手抄
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genInviteCode() {
  const pick = (n) => Array.from(crypto.randomBytes(n)).map((b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');
  return 'ZM-' + pick(4) + '-' + pick(4);
}
function normalizeInviteCode(s) {
  return String(s || '').trim().toUpperCase().replace(/\s+/g, '');
}
function inviteState(code) {
  const it = invites[code];
  if (!it) return { ok: false, error: '邀请码不存在' };
  if (it.revoked) return { ok: false, error: '邀请码已被吊销' };
  if (it.expiresAt && Date.now() > it.expiresAt) return { ok: false, error: '邀请码已过期' };
  if (it.maxUses > 0 && Number(it.uses || 0) >= it.maxUses) return { ok: false, error: '邀请码使用次数已用完' };
  return { ok: true, it };
}
// 分享邀请：专属码不免验证，只记录邀请关系；被邀者通过语音验证后才计奖励
function shareInfo(v){ const c=Number(v&&v.invitedCount||0); return {code:v&&v.shareCode||null,count:c,priority:c>=1,controlUnlocked:c>=2}; }
function ensureShareCode(anonId){ const v=getOrCreate(anonId); if(!v.shareCode){ let code; do{ code='ZM-S'+genInviteCode().slice(3); }while(Object.values(verifications).some(x=>x&&x.shareCode===code)||invites[code]); v.shareCode=code; saveState(); } return v; }
function creditShareInvite(anonId){ try{ const v=verifications[anonId]; if(!v||v.inviteCredited||!v.invitedBy||v.invitedBy===anonId) return; if(v.trust_level!=='high'&&v.trust_level!=='typing') return; const inv=verifications[v.invitedBy]; if(!inv||inv.banned) return; v.inviteCredited=true; inv.invitedCount=Number(inv.invitedCount||0)+1; saveState(); }catch(_){} }
// 防暴力猜码：同一匿名身份 1 小时内最多 10 次尝试
const inviteTries = new Map();
const INVITE_TRY_LIMIT = 10;
const INVITE_TRY_WINDOW_MS = 3600000;

// ==================== GeoIP：中国大陆 IP 门槛（境外托管 + 国内用户需国际网络访问） ====================
const BLOCK_CN = process.env.BLOCK_CN !== 'false'; // 默认开启；BLOCK_CN=false 关闭（本地调试）
const CN_CIDR_FILE = path.join(DATA_DIR, 'cn-cidr.txt');
let cnRanges = []; // [[start,end], ...] 升序
function ipToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return -1;
  let n = 0;
  for (const p of parts) {
    const v = parseInt(p, 10);
    if (isNaN(v) || v < 0 || v > 255) return -1;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}
function loadCnRanges() {
  try {
    if (!fs.existsSync(CN_CIDR_FILE)) return;
    const ranges = [];
    for (const line of fs.readFileSync(CN_CIDR_FILE, 'utf8').split('\n')) {
      const cidr = line.trim();
      if (!cidr || cidr.startsWith('#')) continue;
      const sp = cidr.split('/');
      if (sp.length !== 2) continue;
      const ip = ipToInt(sp[0]);
      const bits = parseInt(sp[1], 10);
      if (ip === -1 || isNaN(bits)) continue;
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      const start = (ip & mask) >>> 0;
      const end = (start | (~mask >>> 0)) >>> 0;
      ranges.push([start, end]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    cnRanges = ranges;
  } catch {}
}
function isChinaIp(ipStr) {
  if (!cnRanges.length || !ipStr) return false;
  const m = String(ipStr).match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  if (!m) return false;
  const ip = ipToInt(m[1]);
  if (ip === -1) return false;
  const o = (ip >>> 24) & 255;
  if (o === 10 || o === 127 || o === 0) return false; // 私网/回环
  if (o === 172 && (((ip >>> 16) & 255) >= 16 && ((ip >>> 16) & 255) <= 31)) return false;
  if (o === 192 && ((ip >>> 16) & 255) === 168) return false;
  if (o === 169 && ((ip >>> 16) & 255) === 254) return false;
  let lo = 0, hi = cnRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = cnRanges[mid][0], e = cnRanges[mid][1];
    if (ip < s) hi = mid - 1;
    else if (ip > e) lo = mid + 1;
    else return true;
  }
  return false;
}
loadCnRanges();

function getOrCreate(anonId) {
  if (!verifications[anonId]) {
    verifications[anonId] = { voice: false, hand: false, banned: false, reports: 0, reportsFrom: [] };
    saveState();
  }
  return verifications[anonId];
}

const createVoiceVerify = require('./voiceverify');
const voiceVerify = createVoiceVerify({ verifications, saveState, getOrCreate, dataDir: DATA_DIR });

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

// 中国大陆 IP 拒绝：境外托管形成访问门槛，国内用户需国际网络（VPN）访问；不承诺能检测 VPN。
app.use((req, res, next) => {
  if (BLOCK_CN && cnRanges.length && isChinaIp(clientIp(req))) {
    return res.status(451).type('text/plain; charset=utf-8')
      .send('本站仅面向国际网络环境访问。当前网络被识别为中国大陆直连，请通过合规的国际网络接入后重试。');
  }
  next();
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
  res.json({ testEnabled: Boolean(SKIP_VERIFY && TEST_CODE) });
});

// 测试账号：输入测试口令后跳过语音/手部验证（仅用于测试聊天）
// AI 陪聊已下线：不提供公开 AI 接口，避免冒充真人及占用语音识别额度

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
    appealCode: v.banned ? ensureAppealCode(req.anonId) : null,
    reports: v.reports || 0,
    decision: v.decision || null,
    isTest: !!v.isTest,
  });
});

app.get('/api/share', anonMiddleware, (req,res)=>{ const v=verifications[req.anonId]; if(!v||!v.voice||!v.hand||v.banned) return res.status(403).json({ok:false,error:'通过验证后才能邀请姐妹'}); const vv=ensureShareCode(req.anonId); res.json({ok:true,...shareInfo(vv)}); });
// 查询当前匿名身份的好友列表
app.get('/api/friends', anonMiddleware, (req, res) => {
  const v = verifications[req.anonId];
  const list = ((v && v.friends) || []).map((f) => {
    const fv = verifications[f.anonId] || {};
    const pp = (typeof features26!=='undefined'&&features26&&features26.profileOf)?features26.profileOf(f.anonId,f.nickname):null;
    return { ...f, nickname: pp?pp.nickname:f.nickname, avatarChar:pp&&pp.avatarChar, avatarColor:pp&&pp.avatarColor, avatarIcon:pp&&pp.avatarIcon, avatarUrl:pp&&pp.avatarUrl, displayId:pp&&pp.displayId, badges:pp&&pp.badges, online: onlineSockets(f.anonId).length > 0,
      lastSeenAt: fv.lastSeenAt || null,
      unreadPings: (fv.friendPings && fv.friendPings[req.anonId]) || 0 };
  }).sort((a,b)=> (b.online-a.online) || ((b.lastChatAt||b.at||0)-(a.lastChatAt||a.at||0)));
  // 打开列表即清掉好友给我的招呼计数（只存计数不存内容）
  if (v && v.friendPings && Object.keys(v.friendPings).length) { v.friendPings = {}; saveState(); }
  res.json({ ok: true, friends: list });
});

// ==================== 语音验证 v3 严格模式：两轮挑战 + 流式 PCM + 本地 ASR/声学/融合判定 ====================
function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
}
function socketIpOf(socket) {
  try { return String(((socket.handshake.headers['x-forwarded-for'] || '').split(',')[0]) || socket.handshake.address || '').trim(); } catch (_) { return ''; }
}
function isSecureReq(req) {
  const hostName = String(req.headers.host || '').toLowerCase().split(':')[0];
  const localhost = hostName === 'localhost' || hostName === '127.0.0.1' || hostName === '[::1]' || hostName === '::1' || hostName.endsWith('.localhost');
  return { secure: Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https'), localhost };
}
app.post('/api/verification/voice/init', anonMiddleware, (req, res) => {
  const fp = req.body && typeof req.body.deviceFp === 'string' ? req.body.deviceFp.slice(0, 64) : '';
  if ((fp && bannedDevices.fps[fp]) || bannedDevices.ips[clientIp(req)]) {
    return res.status(403).json({ ok: false, error: '该设备已被限制使用', appealCode: appealFor(req.anonId, fp, clientIp(req), null) });
  }
  const vv0 = verifications[req.anonId];
  if (vv0 && vv0.banned) return res.status(403).json({ ok: false, error: vv0.bannedReason || '你已被封禁', appealCode: ensureAppealCode(req.anonId) });
  if (vv0) { if (fp) vv0.lastFp = fp; vv0.lastIp = clientIp(req); }
  const out = voiceVerify.init(req.anonId, req.body || {}, { ip: clientIp(req), ua: req.headers['user-agent'] || '', ...isSecureReq(req) });
  res.status(out.status).json(out.body);
});
app.post('/api/verification/voice/retry', anonMiddleware, (req, res) => {
  const fp = req.body && typeof req.body.deviceFp === 'string' ? req.body.deviceFp.slice(0, 64) : '';
  if ((fp && bannedDevices.fps[fp]) || bannedDevices.ips[clientIp(req)]) {
    return res.status(403).json({ ok: false, error: '该设备已被限制使用', appealCode: appealFor(req.anonId, fp, clientIp(req), null) });
  }
  const vv0 = verifications[req.anonId];
  if (vv0 && vv0.banned) return res.status(403).json({ ok: false, error: vv0.bannedReason || '你已被封禁', appealCode: ensureAppealCode(req.anonId) });
  if (vv0) { if (fp) vv0.lastFp = fp; vv0.lastIp = clientIp(req); }
  const out = voiceVerify.init(req.anonId, req.body || {}, { ip: clientIp(req), ua: req.headers['user-agent'] || '', ...isSecureReq(req) });
  res.status(out.status).json(out.body);
});
app.post('/api/verification/voice/chunk', anonMiddleware,
  express.raw({ type: 'application/octet-stream', limit: '64kb' }),
  (req, res) => {
    const sid = String(req.query.sid || '');
    const seq = Number(req.query.seq);
    const mode = req.query.mode ? String(req.query.mode) : null;
    const round = Number(req.query.round) || null;
    const out = voiceVerify.addChunk(req.anonId, sid, seq, req.body, mode, round);
    res.status(out.status).json(out.body);
  });
app.post('/api/verification/voice/submit', anonMiddleware, async (req, res) => {
  const body = req.body || {};
  const out = await voiceVerify.submit(req.anonId, String(body.sessionId || ''), {
    round: Number(body.round) || 1,
    attemptId: body.attemptId,
    fp: body.deviceFp, ua: req.headers['user-agent'] || '',
    virtualMic: body.virtualMic, micLabel: body.micLabel,
  });
  // 记录最近一次验证结果，后台能看到没过的原因
  try { const v = getOrCreate(req.anonId); const b = out.body || {};
    v.lastVoiceAt = Date.now();
    if (b.ok || b.status === 'passed') { v.lastFailReason = null; }
    else if (b.reason || b.status) { v.lastFailReason = b.reason || b.status; v.lastFailMessage = b.message || null; }
    saveState(); if (b.ok || b.status === 'passed') creditShareInvite(req.anonId);
  } catch (_) {}
  res.status(out.status).json(out.body);
});
app.post('/api/verification/voice/refresh', anonMiddleware, (req, res) => {
  const body = req.body || {};
  const out = voiceVerify.refresh(req.anonId, String(body.sessionId || ''), {
    round: Number(body.round) || 1,
    reset: Boolean(body.reset),
  });
  res.status(out.status).json(out.body);
});
app.get('/api/verification/status', anonMiddleware, (req, res) => {
  const st = voiceVerify.status(req.anonId) || {};
  const v = verifications[req.anonId];
  st.xConfigured = xConfigured();
  st.xFollowing = !!(v && (v.xFollowing || v.xLoggedIn));
  st.xLoggedIn = !!(v && (v.xLoggedIn || v.xFollowing));
  st.xUsername = (v && v.xUsername) || null;
  if (v && v.voice && v.hand && !v.banned && ['admin','typing','invite_code'].includes(v.voice_verified_method)) {
    st.voiceVerified = true; st.method = v.voice_verified_method;
  }
  // master30: 刷新也要能找回申诉码——身份/设备/IP 任一被封都下发
  st.appealCode = appealFor(req.anonId, null, clientIp(req), null);
  st.banned = !!st.appealCode;
  st.bannedReason = st.banned ? ((v && v.bannedReason) || '违反社区规则') : null;
  res.json(st);
});


// ==================== X 推特登录借身份（OAuth2 PKCE，master19 起不查关注） ====================
// 环境变量：X_CLIENT_ID / X_CLIENT_SECRET / X_BEARER_TOKEN（在 Railway 填，不要写死）
// 未配置时降级为点关注解锁；配置后只借身份（id/username），登录成功即解锁打字，不查关注。
const X_REDIRECT_URI = process.env.X_REDIRECT_URI || 'https://zhimo.dpdns.org/api/auth/x/callback';
function xConfigured() { return !!(process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET); }
const xAuthStates = new Map(); // state -> {anonId, verifier, expiresAt}
async function xFetch(url, token) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const body = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error('X API ' + r.status); e.status = r.status; e.body = body; throw e; }
  return body;
}
app.get('/api/auth/x/start', anonMiddleware, (req, res) => {
  if (!xConfigured()) return res.redirect('/?x=not_configured');
  const v = verifications[req.anonId];
  if (v && v.banned) return res.redirect('/?x=banned&appeal=' + encodeURIComponent(appealFor(req.anonId,null,clientIp(req),typeof meId!=='undefined'?meId:null) || ''));
  const state = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  xAuthStates.set(state, { anonId: req.anonId, verifier, expiresAt: Date.now() + 10 * 60000 });
  const q = new URLSearchParams({ response_type: 'code', client_id: process.env.X_CLIENT_ID,
    redirect_uri: X_REDIRECT_URI, scope: 'tweet.read users.read',
    state, code_challenge: challenge, code_challenge_method: 'S256' });
  res.redirect('https://twitter.com/i/oauth2/authorize?' + q.toString());
});
app.get('/api/auth/x/callback', anonMiddleware, async (req, res) => {
  const fail = (reason) => res.redirect('/?x=error&reason=' + encodeURIComponent(reason));
  if (!xConfigured()) return res.redirect('/?x=not_configured');
  const state = String(req.query.state || ''), code = String(req.query.code || '');
  const rec = xAuthStates.get(state); xAuthStates.delete(state);
  if (!code || !rec || rec.expiresAt < Date.now()) return fail('state'); // 内置浏览器 cookie 可能对不上，以随机 state 记录的身份为准
  try {
    const basic = Buffer.from(process.env.X_CLIENT_ID + ':' + process.env.X_CLIENT_SECRET).toString('base64');
    const tr = await fetch('https://api.x.com/2/oauth2/token', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + basic },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: X_REDIRECT_URI, code_verifier: rec.verifier }) });
    const tok = await tr.json().catch(() => null);
    if (!tr.ok || !tok || !tok.access_token) { console.error('[x-auth] token', tr.status); return fail(tr.status === 403 || tr.status === 429 ? 'quota' : 'token'); }
    const me = await xFetch('https://api.x.com/2/users/me', tok.access_token);
    const meId = me && me.data && me.data.id, meName = (me && me.data && me.data.username) || '';
    if (!meId) return fail('me');
    if (bannedDevices.xIds && bannedDevices.xIds[String(meId)]) return res.redirect('/?x=banned&appeal=' + encodeURIComponent(appealFor(req.anonId,null,clientIp(req),typeof meId!=='undefined'?meId:null) || ''));
    const v = getOrCreate(rec.anonId);
    const vCur = req.anonId !== rec.anonId ? getOrCreate(req.anonId) : v;
    if (v.banned || vCur.banned) return res.redirect('/?x=banned&appeal=' + encodeURIComponent(appealFor(req.anonId,null,clientIp(req),typeof meId!=='undefined'?meId:null) || ''));
    for (const vv of [v, vCur]) { vv.xUserId = String(meId); vv.xUsername = meName; vv.xFollowing = true; vv.xLoggedIn = true; vv.xCheckedAt = Date.now(); }
    saveState();
    if (req.anonId !== rec.anonId) res.cookie('zhimo_anon', rec.anonId, { maxAge: 365 * 24 * 3600 * 1000, httpOnly: true, sameSite: 'lax', secure: req.secure || req.headers['x-forwarded-proto'] === 'https' });
    return res.redirect('/?x=ok');
  } catch (e) {
    console.error('[x-auth]', e.status || '', e.message);
    return fail(e.status === 403 || e.status === 429 ? 'quota' : 'api');
  }
});

// 打字验证（master14 起替代语音）：整句一字不差、标点不能少；查封禁设备/IP，限频防脚本
const TYPING_SENTENCE = '如果我是男的，断子绝孙，全家死绝，永世不得超生，天打雷劈，不得好死。以此为誓，绝无戏言。';
const typingTries = new Map();
app.post('/api/verification/typing', anonMiddleware, (req, res) => {
  const now = Date.now();
  let rec = typingTries.get(req.anonId);
  if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + 3600000 }; typingTries.set(req.anonId, rec); }
  if (rec.count >= 30) return res.status(429).json({ ok: false, error: '尝试过于频繁，请稍后再试' });
  const fp = req.body && typeof req.body.deviceFp === 'string' ? req.body.deviceFp.slice(0, 64) : '';
  if ((fp && bannedDevices.fps[fp]) || bannedDevices.ips[clientIp(req)]) return res.status(403).json({ ok: false, error: '该设备已被限制使用', appealCode: appealFor(req.anonId, fp, clientIp(req), null) });
  const v = getOrCreate(req.anonId);
  if (v.banned) return res.status(403).json({ ok: false, error: v.bannedReason || '你已被封禁', appealCode: ensureAppealCode(req.anonId) });
  if (xConfigured() && !(v.xFollowing || v.xLoggedIn)) return res.status(403).json({ ok: false, error: '先用推特登录，登录后才能打字' });
  if (fp) v.lastFp = fp; v.lastIp = clientIp(req);
  const text = String((req.body && req.body.text) || '');
  if (text !== TYPING_SENTENCE) { rec.count++; return res.status(400).json({ ok: false, error: '有字或标点不对，一个都不能少，请对照整句重打' }); }
  v.voice = true; v.hand = true; v.decision = 'approved';
  v.trust_level = 'typing'; v.voiceMethod = 'typing'; v.voice_verified_method = 'typing';
  v.voiceAt = v.handAt = v.voice_verified_at = now;
  v.voiceReviewPending = false; v.voiceReviewReason = null; v.voiceAttempts = 0;
  saveState();
  creditShareInvite(req.anonId);
  res.json({ ok: true, trustLevel: 'typing', method: 'typing' });
});

// 凭邀请码免语音验证：站长发放的码视为已授权，直接放行（信任级别 invite，低于语音严格验证 high）
app.post('/api/verification/invite', anonMiddleware, async (req, res) => {
  await refreshInvites();
  const code = normalizeInviteCode(req.body && req.body.code);
  if (!code) return res.status(400).json({ ok: false, error: '请输入邀请码' });
  const now = Date.now();
  let rec = inviteTries.get(req.anonId);
  if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + INVITE_TRY_WINDOW_MS }; inviteTries.set(req.anonId, rec); }
  if (rec.count >= INVITE_TRY_LIMIT) {
    return res.status(429).json({ ok: false, error: '尝试过于频繁，请 1 小时后再试' });
  }
  rec.count++;
  const fp = req.body && typeof req.body.deviceFp === 'string' ? req.body.deviceFp.slice(0,64) : '';
  if ((fp && bannedDevices.fps[fp]) || bannedDevices.ips[clientIp(req)]) return res.status(403).json({ ok:false, error:'该设备已被限制使用，邀请码不能绕过', appealCode: appealFor(req.anonId, fp, clientIp(req), null) });
  { const vv1 = getOrCreate(req.anonId); if (fp) vv1.lastFp = fp; vv1.lastIp = clientIp(req); }
  const it = invites[code];
  if (!it) { // 分享专属码：不免验证、不绕封，只记邀请关系
    const entry = Object.entries(verifications).find(([,x])=>x&&x.shareCode===code);
    if (!entry) return res.status(403).json({ ok: false, error: '邀请码不存在' });
    const [inviterId, inviter] = entry; const v0 = getOrCreate(req.anonId);
    if (v0.banned) return res.status(403).json({ ok:false, error:'该身份已被暂停，邀请码不能绕过', appealCode: ensureAppealCode(req.anonId) });
    if (inviterId === req.anonId) return res.status(400).json({ ok:false, error:'不能邀请自己' });
    if (inviter.banned) return res.status(403).json({ ok:false, error:'邀请码无效' });
    if (!v0.inviteCredited && !v0.invitedBy) { v0.invitedBy = inviterId; v0.invitedAt = now; saveState(); }
    return res.json({ ok:true, share:true, needVoice:true, message:'已记下姐妹邀请，请完成打字验证，验证照常进行' });
  }
  const v = getOrCreate(req.anonId);
  if (v.banned) return res.status(403).json({ ok: false, error: '该身份已被暂停匹配，无法使用邀请码', appealCode: ensureAppealCode(req.anonId) });
  if (!Array.isArray(it.usedBy)) it.usedBy = [];
  // 幂等优先：本身份已凭此码通过过，直接恢复免验证（不重复计次，也不受此后用尽/过期/吊销影响）
  const already = it.usedBy.some((u) => u.anonId === req.anonId);
  if (!already) {
    const st = inviteState(code);
    if (!st.ok) return res.status(403).json({ ok: false, error: st.error });
    it.uses = Number(it.uses || 0) + 1;
    it.usedBy.push({ anonId: req.anonId, at: now });
    try { await saveInvites([code]); } catch (e) {
      it.uses = Math.max(0, Number(it.uses || 0) - 1);
      it.usedBy = it.usedBy.filter((u) => u.anonId !== req.anonId);
      console.error('[persist] invite use save failed:', e.message);
      return res.status(500).json({ ok: false, error: '邀请码保存失败，请稍后重试' });
    }
  }
  v.voice = true;
  v.hand = true;
  v.decision = 'approved';
  v.trust_level = 'invite';
  v.voiceMethod = 'invite';
  v.voice_verified_method = 'invite_code';
  v.voiceAt = v.handAt = v.voice_verified_at = now;
  v.inviteCode = code;
  v.voiceReviewPending = false;
  v.voiceReviewReason = null;
  v.voiceAttempts = 0;
  saveState();
  res.json({ ok: true, trustLevel: 'invite', method: 'invite_code' });
});

// 管理员免认证：输后台密码直接进站，不走邀请码、不写云端邀请码（Upstash 额度满也不受影响）
const adminEntryTries = new Map();
app.post('/api/verification/admin', anonMiddleware, (req, res) => {
  const now = Date.now();
  let rec = adminEntryTries.get(req.anonId);
  if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + 3600000 }; adminEntryTries.set(req.anonId, rec); }
  if (rec.count >= 10) return res.status(429).json({ ok: false, error: '尝试过于频繁，请 1 小时后再试' });
  const pw = String((req.body && req.body.password) || '');
  const a = Buffer.from(pw), b = Buffer.from(String(ADMIN_PASSWORD || ''));
  const okPw = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  if (!okPw) { rec.count++; return res.status(401).json({ ok: false, error: '管理员密码错误' }); }
  const v = getOrCreate(req.anonId);
  v.voice = true; v.hand = true; v.decision = 'approved';
  v.trust_level = 'admin'; v.voiceMethod = 'admin'; v.voice_verified_method = 'admin';
  v.isAdmin = true; v.banned = false; v.bannedReason = null;
  v.voiceAt = v.handAt = v.voice_verified_at = now;
  v.voiceReviewPending = false; v.voiceReviewReason = null; v.voiceAttempts = 0;
  saveState(); // 只存本地/节流云写，云额度满也不阻塞进入
  res.json({ ok: true, trustLevel: 'admin', method: 'admin' });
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

// ==================== 邀请码管理（站长） ====================
// 生成：count 数量(1~50)、maxUses 每码可用次数(0=不限)、ttlDays 有效天数(0=永久)、note 备注
app.post('/api/admin/invites', adminAuth, async (req, res) => {
  if (IS_PROD && !persist.enabled()) return res.status(500).json({ ok: false, error: '云端存储未配置，邀请码更新后会失效，已阻止生成' });
  await refreshInvites();
  const b = req.body || {};
  const count = Math.min(50, Math.max(1, Number(b.count) || 1));
  const maxUses = Math.max(0, Number(b.maxUses === undefined ? 1 : b.maxUses) || 0);
  const ttlDays = Math.max(0, Number(b.ttlDays === undefined ? 7 : b.ttlDays) || 0);
  const note = String(b.note || '').slice(0, 120);
  const now = Date.now();
  const codes = [];
  for (let i = 0; i < count; i++) {
    let code;
    do { code = genInviteCode(); } while (invites[code]);
    invites[code] = {
      createdAt: now, expiresAt: ttlDays > 0 ? now + ttlDays * 86400000 : 0,
      maxUses, uses: 0, usedBy: [], note, revoked: false,
    };
    codes.push(code);
  }
  try { await saveInvites(codes); } catch (e) {
    for (const c of codes) delete invites[c];
    console.error('[persist] invite create save failed:', e.message);
    return res.status(500).json({ ok: false, error: '邀请码保存到云端失败，未生成，请重试（' + String(e.message || e).slice(0, 160) + '）' });
  }
  res.json({ ok: true, codes, maxUses, cloud: persist.enabled(), expiresAt: ttlDays > 0 ? now + ttlDays * 86400000 : 0 });
});

app.get('/api/admin/persist', adminAuth, (req, res) => {
  res.json({ ok: true, cloud: persist.enabled(), backend: persist.enabled() ? 'upstash-redis' : 'local-file',
    verifications: Object.keys(verifications).length, invites: Object.keys(invites).length, lastCleanup, persistHealth, reportAutoban: REPORT_AUTOBAN });
});
app.post('/api/admin/cleanup-old', adminAuth, async (req, res) => {
  try { res.json(await cleanupOldData(true)); }
  catch (e) { res.status(500).json({ ok:false, error: String(e.message||e).slice(0,200) }); }
});

app.get('/api/admin/invites', adminAuth, async (req, res) => {
  await refreshInvites();
  const list = Object.entries(invites).map(([code, it]) => {
    const st = inviteState(code);
    return {
      code, createdAt: it.createdAt, expiresAt: it.expiresAt || 0,
      maxUses: it.maxUses, uses: Number(it.uses || 0),
      usedBy: (it.usedBy || []).map((u) => ({ anonId: u.anonId, at: u.at })),
      note: it.note || '', revoked: !!it.revoked,
      state: st.ok ? 'active' : (it.revoked ? 'revoked' : (it.expiresAt && Date.now() > it.expiresAt ? 'expired' : 'used_up')),
    };
  }).sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, invites: list });
});

app.post('/api/admin/invites/revoke', adminAuth, async (req, res) => {
  await refreshInvites();
  const code = normalizeInviteCode(req.body && req.body.code);
  if (!invites[code]) return res.status(404).json({ ok: false, error: '邀请码不存在' });
  const wasRevoked = !!invites[code].revoked;
  invites[code].revoked = true;
  try { await saveInvites([code]); } catch (e) {
    invites[code].revoked = wasRevoked;
    return res.status(500).json({ ok: false, error: '吊销保存失败，请重试' });
  }
  res.json({ ok: true });
});

app.get('/api/admin/records', adminAuth, (req, res) => {
  const list = Object.entries(verifications).map(([anonId, v]) => ({
    anonId,
    voice: !!v.voice,
    voiceMethod: v.voiceMethod || null,
    inviteCode: v.inviteCode || null,
    voiceVerifiedAt: v.voice_verified_at || null,
    voiceVerifiedMethod: v.voice_verified_method || null,
    trustLevel: v.trust_level || null,
    spoofScore: v.spoof_score ?? null,
    riskFlags: v.risk_flags || [],
    voiceReviewPending: !!v.voiceReviewPending,
    voiceReviewReason: v.voiceReviewReason || null,
    voiceReviewRisk: v.voiceReviewRisk ?? null,
    voiceSession: v.voiceSession || null,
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
    appealCode: v.banned ? ensureAppealCode(anonId) : null,
    reports: v.reports || 0,
    reportsFrom: v.reportsFrom || [],
    reportTranscripts: (v.reportTranscripts || []).filter((x) => Date.now() - x.at < 7 * 24 * 3600 * 1000),
    photos: (v.photos || []).filter((x) => Date.now() - x.at < 3 * 24 * 3600 * 1000),
    lastFailReason: v.lastFailReason || null,
    lastFailMessage: v.lastFailMessage || null,
    lastVoiceAt: v.lastVoiceAt || null,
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
app.get('/api/admin/photo/:file', adminAuth, async (req, res) => {
  const name = path.basename(req.params.file);
  const file = path.join(UPLOAD_DIR, name);
  if (fs.existsSync(file)) return res.sendFile(file);
  // Render 部署会清空本地磁盘，照片本体存 Redis 兜底
  const saved = await persist.load('zhimo:photo:' + name);
  if (!saved || !saved.b64) return res.status(404).end();
  res.type(saved.mime || 'image/jpeg').send(Buffer.from(saved.b64, 'base64'));
});
app.get('/api/admin/audio/:file', adminAuth, async (req, res) => {
  const name = path.basename(req.params.file);
  const file = path.join(UPLOAD_DIR, name);
  if (fs.existsSync(file)) return res.sendFile(file);
  const saved = await persist.load('zhimo:audio:' + name);
  if (!saved || !saved.b64) return res.status(404).end();
  res.type('audio/wav').send(Buffer.from(saved.b64, 'base64'));
});

// 复核语音验证（严格模式）：通过=人工放行；驳回只取消本次准入，不自动永久封禁（封禁走 /api/admin/ban）
app.post('/api/admin/review', adminAuth, (req, res) => {
  const { anonId, action } = req.body; // action: 'approve' | 'reject'
  const v = verifications[anonId];
  if (!v) return res.status(404).json({ ok: false, error: '记录不存在' });
  if (action === 'reject') {
    v.decision = 'rejected';
    v.voice = false;
    v.hand = false;
    v.voiceReviewPending = false;
    v.voiceReviewReason = v.voiceReviewReason || 'manual_reject';
    v.rejectedAt = Date.now();
    // 不自动 banned：高风险只限制权限（需重新验证/邀请/担保），管理员可另行封禁
  } else {
    v.decision = 'approved';
    v.voice = true;
    v.hand = true;
    v.trust_level = 'manual';
    v.voice_verified_at = Date.now();
    v.voice_verified_method = 'manual_review';
    v.voiceReviewPending = false;
    v.voiceReviewReason = null;
    v.voiceAt = Date.now();
  }
  saveState();
  // 若该用户在线，通知其状态变化
  const sockets = onlineSockets(anonId);
  sockets.forEach((s) => {
    if (action === 'reject') s.emit('error_message', { message: '你的语音验证人工复核未通过，请重新完成语音验证或使用邀请码/好友担保。' });
  });
  res.json({ ok: true });
});

// 封禁 / 解封：按调用方给的明确目标状态执行。后台传 unban/banned 时绝不翻转——
// 此前后台点「封禁」服务器却 toggle，已被自动封禁的人点封禁反而被解封。
app.post('/api/admin/ban', adminAuth, async (req, res) => {
  const { anonId, reason } = req.body || {};
  if (!anonId) return res.status(400).json({ ok: false, error: '缺少用户' });
  const v = getOrCreate(anonId);
  const target = typeof req.body.banned === 'boolean' ? req.body.banned
    : (typeof req.body.unban === 'boolean' ? !req.body.unban : !v.banned);
  const out = target ? await applyBan(anonId, reason) : await applyUnban(anonId);
  res.json({ ok: true, ...out });
});

app.post('/api/admin/unban-by-appeal', adminAuth, async (req, res) => {
  const code = String((req.body||{}).appealCode||'').trim().toUpperCase().replace(/\s+/g,'');
  if (!code) return res.status(400).json({ ok:false, error:'缺少申诉码' });
  const entry = Object.entries(verifications).find(([,v])=>v&&v.banned&&String(v.appealCode||'').toUpperCase()===code);
  if (!entry) return res.status(404).json({ ok:false, error:'申诉码不存在或已解封' });
  const out = await applyUnban(entry[0]);
  res.json({ ok:true, anonId: entry[0], ...out });
});
// ==================== Socket.IO 聊天 ====================
const waiting = new Map(); // socketId -> { anonId, topic, ts }
const rooms = new Map();   // roomId -> { a, b, topic, aNick, bNick, token, createdAt }
const socketToRoom = new Map(); // socketId -> roomId
const socketToAnon = new Map(); // socketId -> anonId
const socketTopic = new Map(); // socketId -> topic (master36 四卡真实人数)
const lastPeerByAnon = new Map();
const lastTranscriptByAnon = new Map();
const pendingFriendInvites = new Map(); // inviteId -> {fromAnon,toAnon,fromSocketId,at} // anonId -> {lines, at} 被举报时供复核 // anonId -> {peerAnon, at} 聊天结束后也能举报

// 在线人数：真实在线 socket
function broadcastOnline() { broadcastModeCounts(); } // master26: 只发已验证去重人数，验证前不展示
// 各模式实时人数（只发给验证通过的连接，验证前不展示）
function modeCounts() {
  let chat = 0, friendChat = 0;
  for (const rid of new Set(socketToRoom.values())) {
    const r = rooms.get(rid); if (!r) continue;
    if (r.friendRoom) friendChat += 2; else chat += 2;
  }
  const group = {};
  let groupTotal = 0;
  for (const t of Object.keys(GROUP_TOPICS)) { group[t] = groupCount(t); groupTotal += group[t]; }
  const voiceRoom = {};
  let voiceTotal = 0, voiceMic = 0;
  for (const [k, m] of voiceRooms) {
    voiceRoom[k] = m.size; voiceTotal += m.size;
    voiceMic += [...m.values()].filter((x) => x.onMic).length;
  }
  const topics = { normal: 0, random: 0, adult: 0, ziwei: 0 };
  const onlineAnon=new Set();
  for(const [sid,aid] of socketToAnon){const v=verifications[aid]; if(!v||!v.voice||!v.hand||v.banned||onlineAnon.has(aid)) continue; onlineAnon.add(aid);
    let tp=socketTopic.get(sid); const w=waiting.get(sid); if(w&&w.topic in topics) tp=w.topic;
    const rid=socketToRoom.get(sid); const r=rid?rooms.get(rid):null; if(r&&!r.friendRoom&&r.topic in topics) tp=r.topic;
    if(!(tp in topics)) tp='normal'; topics[tp]+=1; }
  return { online: onlineAnon.size, matching: waiting.size, chat, friendChat, topics,
    group, groupTotal, voiceRoom, voiceTotal, voiceMic };
}
function broadcastModeCounts() {
  const data = modeCounts();
  for (const [sid, sock] of io.sockets.sockets) {
    const aid = socketToAnon.get(sid);
    const v = aid && verifications[aid];
    if (v && v.voice && v.hand && !v.banned) sock.emit('mode_counts', data);
  }
}
setInterval(broadcastModeCounts, 1000).unref?.();

function onlineSockets(anonId) {
  const out = [];
  for (const [sid, aid] of socketToAnon) if (aid === anonId) out.push(io.sockets.sockets.get(sid));
  return out.filter(Boolean);
}

function roomOf(socketId) {
  const rid = socketToRoom.get(socketId);
  return rid ? rooms.get(rid) : null;
}

const PREF_ORDER = { normal: 0, random: 1, adult: 2, ziwei: 3 };
const PREF_NAMES = { normal: '浅浅闲聊', random: '暧昧拉扯', adult: '直接聊骚', ziwei: '紫薇着急版' };
function normPref(topic) { return PREF_ORDER[topic] !== undefined ? topic : 'random'; }
function canMatch(a, b) {
  // 合并池：四档只是氛围偏好，所有人同一个池，先配到真人
  return true;
}
// 定期重试匹配：等待放宽后能自动配上，不用用户重新点
setInterval(() => {
  for (const sid of [...waiting.keys()]) {
    const sock = io.sockets.sockets.get(sid);
    if (sock) tryMatch(sock);
  }
}, 5000);

function tryMatch(socket) {
  if (!socketToAnon.has(socket.id)) return;
  const me = waiting.get(socket.id);
  if (!me) return;
  const myRec = verifications[me.anonId];
  if (myRec && myRec.banned) { waiting.delete(socket.id); socket.emit('error_message', { message: myRec.bannedReason || '你已被封禁', code: 'banned' }); return; }

  let best = null, bestScore = -1;
  for (const [sid, other] of waiting) {
    if (sid === socket.id) continue;
    if (!io.sockets.sockets.get(sid)) { waiting.delete(sid); continue; } // 幽灵排队（断线未清）直接剔除，别配给死连接
    if (other.anonId === me.anonId) continue;
    const ov = verifications[other.anonId];
    if (ov && ov.banned) { waiting.delete(sid); continue; }
    if (!canMatch(me, other)) continue;
    const dist = Math.abs((PREF_ORDER[normPref(other.topic)] ?? 1) - (PREF_ORDER[normPref(me.topic)] ?? 1));
    const score = (other.priority?4:0) + (3-dist)*2 + Math.min(1,(Date.now()-other.ts)/60000); // 偏好越相近越优先，其次等得久/优先匹配
    if (score > bestScore) { bestScore = score; best = sid; }
  }
  if (!best) return;

  const otherSocket = io.sockets.sockets.get(best);
  const other = waiting.get(best);
  if (!otherSocket || !other) return;

  waiting.delete(socket.id);
  waiting.delete(best);

  const roomId = crypto.randomBytes(8).toString('hex');
  const token = crypto.randomBytes(16).toString('hex');
  const aNick = profOf(me.anonId).nickname;
  const bNick = profOf(other.anonId).nickname;
  const myPref = normPref(me.topic), peerPref = normPref(other.topic);
  const scope = myPref === peerPref ? PREF_NAMES[myPref] : ('你偏好' + PREF_NAMES[myPref] + ' · 她偏好' + PREF_NAMES[peerPref]);
  const peerScope = myPref === peerPref ? scope : ('你偏好' + PREF_NAMES[peerPref] + ' · 她偏好' + PREF_NAMES[myPref]);

  // 语音消息对所有房间开放
  const voiceEnabled = true;
  const room = { a: socket.id, b: best, aAnon: me.anonId, bAnon: other.anonId,
    topic: myPref, aTopic: myPref, bTopic: peerPref, aNick, bNick, token, voiceEnabled, createdAt: Date.now(), msgCount: 0 };
  rooms.set(roomId, room);
  socketToRoom.set(socket.id, roomId);
  socketToRoom.set(best, roomId);

  socket.emit('matched', { roomId, token, peerNickname: bNick, scope, topic: myPref, peerTopic: peerPref, voiceEnabled, peerBadges: features26?features26.badgeOf(other.anonId):undefined, peerProfile: profOf(other.anonId), peerAgreement: (verifications[other.anonId]||{}).m26?.agreement||null }); if(features26&&features26.recordEncounter)features26.recordEncounter(me.anonId,other.anonId,aNick,bNick);
  otherSocket.emit('matched', { roomId, token, peerNickname: aNick, scope: peerScope, topic: peerPref, peerTopic: myPref, voiceEnabled, peerBadges: features26?features26.badgeOf(me.anonId):undefined, peerProfile: profOf(me.anonId), peerAgreement: (verifications[me.anonId]||{}).m26?.agreement||null });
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
    g = { topic, members: new Map(), graceTimers: new Map() };
    groups.set(topic, g);
  }
  return g;
}
function groupCount(topic) {
  const g = groups.get(topic);
  return g ? [...g.members.values()].filter((m) => !m.offline).length : 0;
}
function broadcastGroupCount(topic) { broadcastModeCounts();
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
  if (info) {
    clearTimeout(g.graceTimers.get(info.anonId));
    g.graceTimers.delete(info.anonId);
    broadcastGroupSystem(topic, info.nickname + ' 离开了群聊');
  }
  broadcastGroupCount(topic);
}

function leaveRoom(socketId, notify = true) {
  const room = roomOf(socketId);
  if (!room) return;
  // 记录双方为最近聊天对象，结束后30分钟内可举报
  if (room.aAnon && room.bAnon) {
    lastPeerByAnon.set(room.aAnon, { peerAnon: room.bAnon, at: Date.now() });
    lastPeerByAnon.set(room.bAnon, { peerAnon: room.aAnon, at: Date.now() });
    if (room.transcript && room.transcript.length) {
      lastTranscriptByAnon.set(room.aAnon, { lines: room.transcript, at: Date.now() });
      lastTranscriptByAnon.set(room.bAnon, { lines: room.transcript, at: Date.now() });
    }
  }
  clearTimeout(room.graceTimer);
  const peerId = room.a === socketId ? room.b : room.a;
  const roomId = socketToRoom.get(socketId);
  socketToRoom.delete(socketId);
  if (socketToRoom.get(peerId) === roomId) socketToRoom.delete(peerId);
  rooms.delete(roomId); if(typeof features26!=='undefined'&&features26&&features26.closeSpectate)features26.closeSpectate(roomId,'ended');
  if (notify && peerId) {
    const peer = io.sockets.sockets.get(peerId);
    if (peer) peer.emit('ended', { roomId, reason: '对方已离开聊天' });
  }
}

// 聊天照片保存3天供举报复核（页面已明示），到期自动清理
function saveChatPhoto(anonId, dataUrl) {
  try {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/.exec(dataUrl || '');
    if (!m || !anonId) return;
    const file = 'photo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + m[1].replace('jpeg', 'jpg');
    fs.writeFileSync(path.join(UPLOAD_DIR, file), Buffer.from(m[2], 'base64'));
    persist.saveEx('zhimo:photo:' + file, { b64: m[2], mime: 'image/' + m[1] }, 3 * 24 * 3600);
    const v = getOrCreate(anonId);
    v.photos = (v.photos || []).filter((x) => Date.now() - x.at < 3 * 24 * 3600 * 1000);
    v.photos.push({ file, at: Date.now() });
    if (v.photos.length > 30) v.photos = v.photos.slice(-30);
    saveState();
  } catch (_) {}
}

// ==================== 一对一小游戏（默契大考验 / 谁更可能 / 真心话） ====================
const GAME_DEFS = {
  sync: { name: '深夜默契', items: [
    ['被撩到湿了的时候？', '装没事', '主动贴上去'], ['更喜欢对方摸哪？', '腰', '大腿'],
    ['亲密时更吃？', '在耳边喘', '咬耳朵'], ['更想被怎样弄？', '慢慢磨', '狠一点'],
    ['穿给她看选？', '蕾丝内衣', '只穿她的衬衫'], ['心动时更想？', '被抱紧', '被牵手'],
    ['更吃哪一套？', '温柔体贴', '霸道强势'], ['被夸时更心动？', '夸声音好听', '夸身材好'],
  ] },
  likely: { name: '谁更骚', items: [
    '谁更可能先忍不住把手伸进去？', '谁叫得更好听？', '谁更可能先心动？', '谁更可能把对方撩到脸红腿软？',
    '谁更可能深夜发暧昧消息？', '谁更可能先说想你？', '谁更可能主动抱抱？', '谁更可能先表白？',
  ] },
  truth: { name: '深夜真心话', items: [
    '你最敏感、一碰就软的地方是哪？', '你自慰时最常想谁、想什么画面？', '你做过最骚的梦，梦里谁对你做了什么？',
    '你最想被她怎样弄到求饶？', '你身上哪里最想被亲、被咬？', '你湿得最快的一次是因为什么？',
    '你最喜欢被怎样撩？', '你觉得自己最性感的瞬间是什么时候？',
  ] },
  dice: { name: '骰子任务', items: ['两人各掷一次，点数小的做任务'] },
  wheel: { name: '惩罚转盘', items: ['两人各转一次，转到什么做什么'] },
  rps: { name: '猜拳定主导', items: ['出拳吧，赢的人当主人'] },
  master: { name: '谁是主人', items: [
    '谁更可能把对方调教得听话？', '谁更可能先下命令？', '谁更可能让对方求饶？',
    '谁更可能惩罚不听话的那个？', '谁更可能把对方按住？', '谁更可能先忍不住靠近？',
  ] },
  control: { name: '主导二选一', items: [
    ['更喜欢？', '掌控她', '被她掌控'], ['被管着的时候？', '更兴奋', '想反抗'],
    ['更喜欢？', '被她按住', '把她按住'], ['被命令“不许动”时？', '更兴奋', '偏要动'],
    ['更喜欢？', '乖乖听话', '故意惹她'], ['求饶还是嘴硬？', '求饶', '嘴硬到底'],
  ] },
};
function gamePayload(room, forId) {
  const g = room.game; if (!g) return null;
  return { roomId: socketToRoom.get(forId), gameId: g.id, type: g.type, name: GAME_DEFS[g.type].name,
    prompt: g.prompt, options: g.options, mine: g.answers[forId] ?? null,
    peerAnswered: !!g.answers[forId === room.a ? room.b : room.a] };
}

// ==================== 语音房（WebRTC 点对点，服务端只做信令，语音不保存） ====================
const VOICE_ROOMS = { night: '🌙 深夜语音房', sao: '🎙 语音骚话房', ziwei: '💦 紫薇互助语音房' };
const VOICE_ROOM_MAX = 8, VOICE_MIC_MAX = 4;
const voiceRooms = new Map(Object.keys(VOICE_ROOMS).map((k) => [k, new Map()]));
const voiceRoomMeta = new Map(Object.entries(VOICE_ROOMS).map(([k,name])=>[k,{room:k,name,ownerAnon:null,official:true,topic:'random',max:VOICE_ROOM_MAX,allowListen:true,requireApproval:false,approvedMic:new Set(),createdAt:Date.now()}]));
function voiceRoomName(room){const m=voiceRoomMeta.get(room);return m?m.name:(VOICE_ROOMS[room]||'语音房');}
function voiceRoomList(){return [...voiceRoomMeta.values()].map(m=>{const ms=voiceMembers(m.room);const owner=[...voiceRooms.get(m.room).entries()].find(([,x])=>x.anonId===m.ownerAnon);return{room:m.room,id:m.room,name:m.name,title:m.name,count:ms.length,micCount:ms.filter(x=>x.onMic).length,max:m.max||VOICE_ROOM_MAX,capacity:m.max||VOICE_ROOM_MAX,official:!!m.official,topic:m.topic,mood:m.topic,allowListen:m.allowListen!==false,requireApproval:!!m.requireApproval,needApprove:!!m.requireApproval,ownerAnon:m.ownerAnon,hostId:owner?owner[0]:null,hostNickname:m.ownerAnon?profOf(m.ownerAnon,owner&&owner[1].nickname).nickname:'官方房',hostProfile:m.ownerAnon?profOf(m.ownerAnon):null,hostBadges:features26?features26.badgeOf(m.ownerAnon):undefined,members:ms};});}
const socketToVoiceRoom = new Map();
function voiceMembers(room) {
  return [...(voiceRooms.get(room) || new Map()).entries()].map(([id, m]) => { const pp=profOf(m.anonId,m.nickname); return { id, nickname: pp.nickname, avatarChar:pp.avatarChar, avatarColor:pp.avatarColor, avatarIcon:pp.avatarIcon, avatarUrl:pp.avatarUrl||null, displayId:pp.displayId, onMic: !!m.onMic, muted: !!m.muted, badges: pp.badges, isOwner: !!(voiceRoomMeta.get(room)&&voiceRoomMeta.get(room).ownerAnon===m.anonId) }; });
}
function broadcastVoiceRoom(room) {
  const members = voiceMembers(room);
  for (const sid of (voiceRooms.get(room) || new Map()).keys()) {
    const s = io.sockets.sockets.get(sid);
    if (s) { s.emit('voice_room_members', { room, members }); const meta=voiceRoomMeta.get(room); const owner=meta?[...(voiceRooms.get(room)||new Map()).entries()].find(([,x])=>x.anonId===meta.ownerAnon):null; s.emit('voice26_members',{roomId:room,members,room:{id:room,allowListen:meta?meta.allowListen!==false:true,hostId:owner?owner[0]:null}}); }
  }
}
function leaveVoiceRoom(socketId) {
  const room = socketToVoiceRoom.get(socketId);
  if (!room) return;
  socketToVoiceRoom.delete(socketId);
  const m = voiceRooms.get(room);
  if (m) m.delete(socketId);
  broadcastVoiceRoom(room);
  const meta=voiceRoomMeta.get(room);
  if(meta&&!meta.official&&m&&m.size===0){voiceRooms.delete(room);voiceRoomMeta.delete(room);}
  broadcastModeCounts();
}

let features26=null;
async function xCheckStreamer(v){
  const token=process.env.X_BEARER_TOKEN; if(!token||!v||!v.xUserId) return {ok:false,error:'X接口未配置'};
  const r=await fetch('https://api.x.com/2/users/'+encodeURIComponent(v.xUserId)+'?user.fields=public_metrics,protected',{headers:{Authorization:'Bearer '+token}});
  const d=await r.json().catch(()=>null);
  if(!r.ok||!d||!d.data) return {ok:false,error:'X接口'+r.status+((d&&d.detail)?':'+d.detail:'')};
  const pm=d.data.public_metrics||{};
  return {ok:true,followers:Number(pm.followers_count)||0,tweets:Number(pm.tweet_count)||0,protected:!!d.data.protected};
}
function profOf(anonId,fallback){ if(features26&&features26.profileOf) return features26.profileOf(anonId,fallback); const nick=fallback&&fallback!=='匿名用户'?fallback:randomNickname(); return {nickname:nick,nick,avatarChar:[...nick][0],avatarColor:'#e75480',displayId:'#----',badges:{verifiedGirl:false,streamer:false}}; }
try{features26=require('./features26').init({app,io,verifications,getOrCreate,saveState,persist,adminAuth,anonMiddleware,rooms,socketToRoom,socketToAnon,onlineSockets,randomNickname,broadcastModeCounts,voiceRoomMeta,voiceRooms,xCheckStreamer});}catch(e){console.error('[features26] init failed',e);}
io.on('connection', (socket) => {
  const cookies = parseCookies(socket.handshake.headers.cookie);
  const anonId = cookies['zhimo_anon'] || null;
  if (anonId) socketToAnon.set(socket.id, anonId);
  broadcastOnline();
  if (anonId) { const r0 = getOrCreate(anonId); r0.lastSeenAt = Date.now();
    const ip0 = socketIpOf(socket); if (ip0) r0.lastIp = ip0;
    if (r0.banned || (ip0 && bannedDevices.ips[ip0])) socket.emit('error_message', { message: r0.bannedReason || '你已被封禁，无法继续使用。', code: 'banned' });
    (r0.friends||[]).forEach(f=>onlineSockets(f.anonId).forEach(s2=>s2.emit('friend_presence',{anonId,online:true}))); }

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
    if (v.banned || bannedDevices.ips[socketIpOf(socket)]) {
      socket.emit('error_message', { message: v.bannedReason || '你已被封禁，无法继续使用。', code: 'banned' });
      if (ack) ack({ ok: false, banned: true });
      return false;
    }
    return true;
  }

  // 房内动作也查封禁：被封后不能靠已在房间/群/语音房里继续发消息上麦
  function bannedGuard(ack) {
    const v = record();
    if ((v && v.banned) || bannedDevices.ips[socketIpOf(socket)]) {
      socket.emit('error_message', { message: (v && v.bannedReason) || '你已被封禁，无法继续使用。', code: 'banned' });
      if (ack) ack({ ok: false, banned: true, message: '你已被封禁' });
      waiting.delete(socket.id); leaveVoiceRoom(socket.id); leaveGroup(socket.id); leaveRoom(socket.id, true);
      setTimeout(() => { try { socket.disconnect(true); } catch (_) {} }, 300);
      return true;
    }
    return false;
  }

  if(features26&&features26.handleVoiceSocket)features26.handleVoiceSocket(socket,{anonId,checkGate,bannedGuard,record});
  socket.on('join_queue', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    // 已配上在房内时忽略排队心跳的迟到包，别把刚配好的聊天拆掉（换人走 next_match）
    if (socketToRoom.has(socket.id)) { if (ack) ack({ ok: true, matched: true }); return; }
    const topic = normPref(payload && payload.topic);
    const prev = waiting.get(socket.id);
    // master27 等待保底：已在队列的心跳不踢出正在逛的群聊/语音房；首次入队才离开旧房间
    if (!prev) { leaveGroup(socket.id); leaveVoiceRoom(socket.id); if(features26&&features26.rotateRandomNick)features26.rotateRandomNick(anonId); } // 没改过名每次匹配随机，改过的固定
    // 同一身份旧标签页/旧连接的排队记录清掉，只留当前连接，避免幽灵占位
    for (const [sid, w] of [...waiting]) if (sid !== socket.id && w.anonId === (anonId || socket.id)) waiting.delete(sid);
    waiting.set(socket.id, { anonId: anonId || socket.id, topic, ts: prev ? prev.ts : Date.now(), priority: Number((record()||{}).invitedCount||0)>=1 });
    socket.emit('queued', { waiting: waiting.size });
    if (ack) ack({ ok: true, waiting: waiting.size });
    tryMatch(socket);
  });

  socket.on('next_match', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    if(features26&&features26.rotateRandomNick)features26.rotateRandomNick(anonId);
    leaveRoom(socket.id, true);
    leaveGroup(socket.id);
    leaveVoiceRoom(socket.id);
    const topic = normPref(payload && payload.topic);
    for (const [sid, w] of [...waiting]) if (sid !== socket.id && w.anonId === (anonId || socket.id)) waiting.delete(sid);
    waiting.set(socket.id, { anonId: anonId || socket.id, topic, ts: Date.now(), priority: Number((record()||{}).invitedCount||0)>=1 });
    socket.emit('queued', { waiting: waiting.size });
    if (ack) ack({ ok: true, waiting: waiting.size });
    tryMatch(socket);
  });

  socket.on('chat_message', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false, message: '消息为空' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = profOf(anonId, room.a === socket.id ? room.aNick : room.bNick).nickname;
    room.transcript = room.transcript || [];
    room.transcript.push({ who: anonId, nick: nickname, text, at: Date.now() });
    if (room.transcript.length > 100) room.transcript = room.transcript.slice(-100);
    if (peer) peer.emit('message', { roomId: socketToRoom.get(socket.id), nickname, text, sourceLanguage: data.sourceLanguage || 'zh' }); if(features26&&features26.onChatMessage)features26.onChatMessage(room,socket,text,'text');
    room.msgCount = (room.msgCount || 0) + 1;
    if (!room.friendRoom && room.msgCount >= 10 && !room.friendUnlocked) {
      room.friendUnlocked = true;
      socket.emit('friend_unlock', { roomId: socketToRoom.get(socket.id) });
      if (peer) peer.emit('friend_unlock', { roomId: socketToRoom.get(socket.id) });
    }
    ack && ack({ ok: true });
  });

  socket.on('chat_photo', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const img = data && data.data;
    if (typeof img !== 'string' || img.length > 2 * 1024 * 1024) return ack && ack({ ok: false, message: '照片过大' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = profOf(anonId, room.a === socket.id ? room.aNick : room.bNick).nickname;
    saveChatPhoto(anonId, img);
    if (!peer || !peer.connected) return ack && ack({ ok: false, message: '对方暂时离线，照片未送达，回来再发' });
    peer.emit('photo', { roomId: socketToRoom.get(socket.id), nickname, data: img, ttl: 10 });
    ack && ack({ ok: true, ttl: 10 });
  });

  // 限时视频消息（阅后即焚，仅内存转发不落盘；base64 走 socket，上限 12MB 字符）
  socket.on('chat_video', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const vid = data && data.data;
    if (typeof vid !== 'string' || !vid.startsWith('data:video/') || vid.length > 17 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '视频过大或格式错误' });
    }
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = profOf(anonId, room.a === socket.id ? room.aNick : room.bNick).nickname;
    if (!peer || !peer.connected) return ack && ack({ ok: false, message: '对方暂时离线，视频未送达，回来再发' });
    peer.emit('video', { roomId: socketToRoom.get(socket.id), nickname, data: vid, ttl: 10 });
    ack && ack({ ok: true, ttl: 10 });
  });

  // 语音消息（所有房间开放）
  socket.on('chat_voice', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    const audio = data && data.data;
    const duration = Number(data && data.duration) || 0;
    if (typeof audio !== 'string' || !audio.startsWith('data:audio/') || audio.length > 3 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '语音过大或格式错误' });
    }
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const nickname = profOf(anonId, room.a === socket.id ? room.aNick : room.bNick).nickname;
    if (peer) peer.emit('voice', { roomId: socketToRoom.get(socket.id), nickname, data: audio, duration });
    ack && ack({ ok: true });
  });


  socket.on('game_start', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '先匹配到人才能玩小游戏' });
    const type = GAME_DEFS[data && data.type] ? data.type : 'sync';
    const items = GAME_DEFS[type].items;
    const item = items[Math.floor(Math.random() * items.length)];
    const prompt = Array.isArray(item) ? item[0] : item;
    const options = type === 'dice' ? ['🎲 掷骰子'] : type === 'wheel' ? ['🎡 转转盘'] : type === 'rps' ? ['✊ 石头', '✌️ 剪刀', '🖐️ 布'] : Array.isArray(item) ? [item[1], item[2]] : ((type === 'likely' || type === 'master') ? ['我', '对方'] : ['认真回答', '跳过这题']);
    room.game = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), type, prompt, options, answers: {} };
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    socket.emit('game_started', gamePayload(room, socket.id));
    if (peer) peer.emit('game_started', gamePayload(room, peerId));
    ack && ack({ ok: true });
  });

  socket.on('game_answer', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room || !room.game || room.game.id !== (data && data.gameId)) return ack && ack({ ok: false, message: '这一题已经结束了' });
    const choice = Number(data && data.choice);
    if (!Number.isInteger(choice) || choice < 0 || choice >= room.game.options.length) return ack && ack({ ok: false, message: '选项不对' });
    room.game.answers[socket.id] = choice;
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const mine = room.game.answers[socket.id], theirs = room.game.answers[peerId];
    if (theirs === undefined) {
      socket.emit('game_waiting', gamePayload(room, socket.id));
      if (peer) peer.emit('game_peer_answered', gamePayload(room, peerId));
      return ack && ack({ ok: true, waiting: true });
    }
    const g = room.game;
    const agree = (g.type === 'likely' || g.type === 'master') ? (mine === 0) !== (theirs === 0) : mine === theirs;
    let verdict = g.type === 'truth' ? '聊聊这题吧，答案在聊天里说' : (agree ? '默契满分，你们选到了一起' : '想法不一样，正好聊聊为什么');
    let labels = g.options;
    if (g.type === 'dice') {
      const tasks = {1:'发语音喘给对方听',2:'说出自己最敏感的地方',3:'叫对方主人并求饶',4:'描述自己现在穿什么内衣',5:'说出最想被对方怎样弄',6:'发一张照片或一段视频给赢家'};
      const a = 1 + Math.floor(Math.random() * 6), b = 1 + Math.floor(Math.random() * 6);
      g.rolls = { [socket.id]: a, [peerId]: b };
      labels = ['🎲 ' + a + ' 点', '🎲 ' + b + ' 点'];
      verdict = a === b ? '平局，再掷一次' : '点数小的做任务：' + tasks[Math.min(a, b)];
      g.resultLabels = { [socket.id]: ['🎲 ' + a + ' 点', '🎲 ' + b + ' 点'], [peerId]: ['🎲 ' + b + ' 点', '🎲 ' + a + ' 点'] };
    } else if (g.type === 'wheel') {
      const pool = ['罚发语音喘息','罚叫主人求饶','罚说最骚的幻想','罚描述身体最敏感处','罚学高潮时的声音','罚说想被怎样调教','罚发一句露骨骚话','罚发一张照片','罚发一段视频','免罚'];
      const a = pool[Math.floor(Math.random() * pool.length)], b = pool[Math.floor(Math.random() * pool.length)];
      verdict = '转到什么做什么，不许赖';
      g.resultLabels = { [socket.id]: ['🎡 ' + a, '🎡 ' + b], [peerId]: ['🎡 ' + b, '🎡 ' + a] };
    } else if (g.type === 'rps') {
      verdict = mine === theirs ? '平局，再来一拳' : (((mine - theirs + 3) % 3 === 2) ? '你赢了，你当主人，对方听话一轮' : '你输了，乖乖听话一轮');
      g.rpsVerdict = { [socket.id]: verdict, [peerId]: mine === theirs ? '平局，再来一拳' : (((theirs - mine + 3) % 3 === 2) ? '你赢了，你当主人，对方听话一轮' : '你输了，乖乖听话一轮') };
    }
    const mk = (forId, my, th) => ({ roomId: socketToRoom.get(forId), gameId: g.id, type: g.type, name: GAME_DEFS[g.type].name,
      prompt: g.prompt, options: g.resultLabels ? g.resultLabels[forId] : g.options, mine: g.resultLabels ? 0 : my, peer: g.resultLabels ? 1 : th, agree, verdict: g.rpsVerdict ? g.rpsVerdict[forId] : verdict });
    socket.emit('game_result', mk(socket.id, mine, theirs));
    if (peer) peer.emit('game_result', mk(peerId, theirs, mine));
    if(features26&&features26.onChatMessage)features26.onChatMessage(room,socket,'🎮 '+GAME_DEFS[g.type].name+'：'+g.prompt,'game'); room.game = null;
    ack && ack({ ok: true });
  });

  // 加好友：聊满 10 句后解锁
  socket.on('add_friend', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id);
    if (!room) return ack && ack({ ok: false, message: '会话不存在' });
    if ((room.msgCount || 0) < 10) return ack && ack({ ok: false, message: '聊满 10 句才能加好友' });
    const peerId = room.a === socket.id ? room.b : room.a;
    const peer = io.sockets.sockets.get(peerId);
    const myNick = profOf(anonId, room.a === socket.id ? room.aNick : room.bNick).nickname;
    const peerNick = profOf(socketToAnon.get(peerId), room.a === socket.id ? room.bNick : room.aNick).nickname;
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
    if (peer) peer.emit('friend_added', { roomId: socketToRoom.get(socket.id), nickname: myNick, profile: profOf(myAnon) });
  });

  // 好友私聊：先发邀请，对方同意才建房，不再把对方从当前聊天/群聊硬拉走
  socket.on('start_friend_chat', (data, ack) => {
    if (!checkGate(socket, ack)) return;
    const myAnon = anonId || socket.id;
    const friendAnon = String((data && data.friendAnonId) || '');
    if (!friendAnon || friendAnon === myAnon) return ack && ack({ ok: false, message: '好友信息无效' });
    const mine = getOrCreate(myAnon);
    const myFriend = (mine.friends || []).find((f) => f.anonId === friendAnon);
    if (!myFriend) return ack && ack({ ok: false, message: '你们还不是好友' });
    const theirs = getOrCreate(friendAnon);
    if (!(theirs.friends || []).some((f) => f.anonId === myAnon)) return ack && ack({ ok: false, message: '好友关系未生效' });
    const peerSocket = onlineSockets(friendAnon)[0];
    if (!peerSocket) return ack && ack({ ok: false, offline: true, message: '对方不在线，可以先打个招呼，她上线就能看到' });
    const inviteId = crypto.randomBytes(8).toString('hex');
    pendingFriendInvites.set(inviteId, { fromAnon: myAnon, toAnon: friendAnon, fromSocketId: socket.id, at: Date.now() });
    setTimeout(() => pendingFriendInvites.delete(inviteId), 60000);
    const myNickForPeer = profOf(myAnon, ((theirs.friends||[]).find(f=>f.anonId===myAnon)||{}).nickname).nickname;
    peerSocket.emit('friend_chat_invite', { inviteId, nickname: myNickForPeer, profile: profOf(myAnon) });
    ack && ack({ ok: true, invited: true, message: '邀请已发出，等她同意' });
  });
  socket.on('friend_chat_reply', (data, ack) => {
    if (!checkGate(socket, ack)) return;
    const inv = pendingFriendInvites.get(String(data && data.inviteId || ''));
    if (!inv || inv.toAnon !== (anonId || socket.id)) return ack && ack({ ok: false, message: '邀请已过期' });
    pendingFriendInvites.delete(String(data.inviteId));
    const fromSocket = io.sockets.sockets.get(inv.fromSocketId);
    if (!data.accept) { if (fromSocket) fromSocket.emit('friend_chat_declined', {}); return ack && ack({ ok: true }); }
    if (!fromSocket) return ack && ack({ ok: false, message: '对方已离开' });
    const mine = getOrCreate(inv.fromAnon), theirs = getOrCreate(inv.toAnon);
    const myFriend = (mine.friends||[]).find(f=>f.anonId===inv.toAnon);
    const theirFriend = (theirs.friends||[]).find(f=>f.anonId===inv.fromAnon);
    if (!myFriend || !theirFriend) return ack && ack({ ok: false, message: '好友关系未生效' });
    [fromSocket, socket].forEach((s2) => { leaveRoom(s2.id, true); leaveGroup(s2.id); waiting.delete(s2.id); });
    const roomId = crypto.randomBytes(8).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    const room = { a: fromSocket.id, b: socket.id, aAnon: inv.fromAnon, bAnon: inv.toAnon,
      topic: 'friend', aNick: profOf(inv.fromAnon,theirFriend.nickname).nickname, bNick: profOf(inv.toAnon,myFriend.nickname).nickname, token, voiceEnabled: true, friendRoom: true, createdAt: Date.now(), msgCount: 0 };
    rooms.set(roomId, room); socketToRoom.set(fromSocket.id, roomId); socketToRoom.set(socket.id, roomId);
    myFriend.lastChatAt = theirFriend.lastChatAt = Date.now(); saveState();
    fromSocket.emit('matched', { roomId, token, peerNickname: profOf(inv.toAnon,myFriend.nickname).nickname, peerProfile: profOf(inv.toAnon), peerBadges: profOf(inv.toAnon).badges, scope: '好友私聊', voiceEnabled: true, friendRoom: true });
    socket.emit('matched', { roomId, token, peerNickname: profOf(inv.fromAnon,theirFriend.nickname).nickname, peerProfile: profOf(inv.fromAnon), peerBadges: profOf(inv.fromAnon).badges, scope: '好友私聊', voiceEnabled: true, friendRoom: true });
    ack && ack({ ok: true });
  });
  // 离线打招呼：只存计数不存内容，对方打开好友列表即清
  socket.on('friend_ping', (data, ack) => {
    if (!checkGate(socket, ack)) return;
    const myAnon = anonId || socket.id;
    const friendAnon = String((data && data.friendAnonId) || '');
    const mine = getOrCreate(myAnon);
    if (!(mine.friends||[]).some(f=>f.anonId===friendAnon)) return ack && ack({ ok:false, message:'你们还不是好友' });
    const theirs = getOrCreate(friendAnon);
    theirs.friendPings = theirs.friendPings || {};
    theirs.friendPings[myAnon] = Math.min(99, (theirs.friendPings[myAnon]||0)+1);
    saveState();
    onlineSockets(friendAnon).forEach(s2=>s2.emit('friend_pinged',{}));
    ack && ack({ ok:true, message:'招呼已送到，她上线打开好友就能看到' });
  });
  socket.on('remove_friend', (data, ack) => {
    const myAnon = anonId || socket.id;
    const friendAnon = String((data && data.friendAnonId) || '');
    const mine = getOrCreate(myAnon);
    mine.friends = (mine.friends||[]).filter(f=>f.anonId!==friendAnon);
    const theirs = verifications[friendAnon];
    if (theirs) theirs.friends = (theirs.friends||[]).filter(f=>f.anonId!==myAnon);
    saveState(); ack && ack({ ok:true });
  });

  // ---------- 群聊大厅 ----------
  socket.on('join_group', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const topic = GROUP_TOPICS[payload && payload.topic] ? payload.topic : 'random';
    const g = getGroup(topic);
    // 离开一对一房间，避免串台；master27：排队中逛群聊保留队列，配上自动拉回
    leaveRoom(socket.id, false);
    leaveGroup(socket.id);
    leaveVoiceRoom(socket.id);
    if (groupCount(topic) >= GROUP_MAX) return ack && ack({ ok: false, message: '该群已满，换个话题试试。' });
    const myAnon = anonId || socket.id;
    const nickname = profOf(myAnon).nickname;
    clearTimeout(g.graceTimers.get(myAnon));
    g.graceTimers.delete(myAnon);
    g.members.set(socket.id, { nickname, anonId: myAnon, offline: false });
    socketToGroup.set(socket.id, topic);
    const members = [...g.members.entries()].map(([sid,m]) => { const pp=profOf(m.anonId,m.nickname); return { id: sid, nickname: pp.nickname, avatarChar:pp.avatarChar, avatarColor:pp.avatarColor, avatarIcon:pp.avatarIcon, avatarUrl:pp.avatarUrl||null, displayId:pp.displayId, badges:pp.badges }; });
    ack && ack({ ok: true, topic, scope: GROUP_TOPICS[topic], nickname, members, count: groupCount(topic) });
    broadcastGroupSystem(topic, nickname + ' 加入了群聊'); groupEmit(topic,'group_members',{topic,members:[...g.members.entries()].map(([sid,m])=>{const pp=profOf(m.anonId,m.nickname);return{id:sid,nickname:pp.nickname,avatarChar:pp.avatarChar,avatarColor:pp.avatarColor, avatarIcon:pp.avatarIcon, avatarUrl:pp.avatarUrl||null,displayId:pp.displayId,badges:pp.badges}})});
    broadcastGroupCount(topic);
  });

  socket.on('group_message', (data, ack) => {
    if (bannedGuard(ack)) return;
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    if (topic === 'voice') return ack && ack({ ok: false, message: '语音群聊仅支持语音消息' });
    const text = String(data && data.text || '').slice(0, 1000);
    if (!text.trim()) return ack && ack({ ok: false });
    const _gp=profOf(g.members.get(socket.id).anonId,g.members.get(socket.id).nickname); const nickname=_gp.nickname;
    groupEmit(topic, 'group_message', { topic, nickname, avatarChar:_gp.avatarChar, avatarColor:_gp.avatarColor, avatarIcon:_gp.avatarIcon, avatarUrl:_gp.avatarUrl||null, avatarUrl:_gp.avatarUrl||null, displayId:_gp.displayId, badges:_gp.badges, text }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('group_photo', (data, ack) => {
    if (bannedGuard(ack)) return;
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const img = data && data.data;
    if (typeof img !== 'string' || img.length > 2 * 1024 * 1024) return ack && ack({ ok: false, message: '照片过大' });
    const _gp=profOf(g.members.get(socket.id).anonId,g.members.get(socket.id).nickname); const nickname=_gp.nickname;
    saveChatPhoto(anonId, img);
    groupEmit(topic, 'group_photo', { topic, nickname, avatarChar:_gp.avatarChar, avatarColor:_gp.avatarColor, avatarIcon:_gp.avatarIcon, avatarUrl:_gp.avatarUrl||null, avatarUrl:_gp.avatarUrl||null, displayId:_gp.displayId, badges:_gp.badges, data: img, ttl: 10 }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('group_video', (data, ack) => {
    if (bannedGuard(ack)) return;
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const vid = data && data.data;
    if (typeof vid !== 'string' || !vid.startsWith('data:video/') || vid.length > 17 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '视频过大或格式错误' });
    }
    const _gp=profOf(g.members.get(socket.id).anonId,g.members.get(socket.id).nickname); const nickname=_gp.nickname;
    groupEmit(topic, 'group_video', { topic, nickname, avatarChar:_gp.avatarChar, avatarColor:_gp.avatarColor, avatarIcon:_gp.avatarIcon, avatarUrl:_gp.avatarUrl||null, avatarUrl:_gp.avatarUrl||null, displayId:_gp.displayId, badges:_gp.badges, data: vid, ttl: 10 }, socket.id);
    ack && ack({ ok: true });
  });

  socket.on('group_voice', (data, ack) => {
    if (bannedGuard(ack)) return;
    const topic = socketToGroup.get(socket.id);
    const g = groups.get(topic);
    if (!g || !g.members.has(socket.id)) return ack && ack({ ok: false });
    const audio = data && data.data;
    const duration = Number(data && data.duration) || 0;
    if (typeof audio !== 'string' || !audio.startsWith('data:audio/') || audio.length > 3 * 1024 * 1024) {
      return ack && ack({ ok: false, message: '语音过大或格式错误' });
    }
    const _gp=profOf(g.members.get(socket.id).anonId,g.members.get(socket.id).nickname); const nickname=_gp.nickname;
    groupEmit(topic, 'group_voice', { topic, nickname, avatarChar:_gp.avatarChar, avatarColor:_gp.avatarColor, avatarIcon:_gp.avatarIcon, avatarUrl:_gp.avatarUrl||null, avatarUrl:_gp.avatarUrl||null, displayId:_gp.displayId, badges:_gp.badges, data: audio, duration }, socket.id);
    ack && ack({ ok: true });
  });


  // ---------- 语音房 ----------
  socket.on('voice_room_list', (data, ack) => { if (!checkGate(socket, ack)) return; ack && ack({ ok:true, rooms: voiceRoomList() }); });
  socket.on('voice26_list', (data, ack) => { if (!checkGate(socket, ack)) return; ack && ack({ ok:true, rooms: voiceRoomList() }); });
  socket.on('voice26_create', (data, ack) => {
    if (!checkGate(socket, ack)) return;
    const name=String(data&&(data.name||data.title)||'').trim().slice(0,24)||'姐妹的语音房';
    const room='u'+crypto.randomBytes(5).toString('hex');
    const meta={room,name,ownerAnon:anonId,official:false,topic:String(data&&(data.mood||data.topic)||'暧昧拉扯').slice(0,20),max:[2,4,8].includes(Number(data&&(data.max||data.capacity)))?Number(data.max||data.capacity):8,allowListen:!(data&&data.allowListen===false),requireApproval:!(data&&(data.requireApproval===false||data.needApprove===false)),approvedMic:new Set([anonId]),createdAt:Date.now()};
    voiceRooms.set(room,new Map()); voiceRoomMeta.set(room,meta); leaveVoiceRoom(socket.id); voiceRooms.get(room).set(socket.id,{anonId:anonId||socket.id,nickname:profOf(anonId||socket.id).nickname,onMic:false,muted:false}); socketToVoiceRoom.set(socket.id,room); broadcastModeCounts();
    ack && ack({ok:true,room:{id:room,roomId:room,name,title:name,mood:meta.topic,capacity:meta.max,allowListen:meta.allowListen,needApprove:meta.requireApproval,hostId:socket.id},roomId:room,myId:socket.id,members:voiceMembers(room),invite:'/?room26='+room});
  });
  socket.on('voice26_approve_mic', (data, ack) => {
    const room=socketToVoiceRoom.get(socket.id); const meta=room&&voiceRoomMeta.get(room);
    if(!meta||meta.ownerAnon!==anonId) return ack&&ack({ok:false,message:'只有房主能同意上麦'});
    const target=io.sockets.sockets.get(data&&data.targetId); const tm=target&&voiceRooms.get(room).get(target.id);
    if(!tm) return ack&&ack({ok:false,message:'她不在房里'});
    if(data.approve){meta.approvedMic.add(tm.anonId); target.emit('voice26_mic_approved',{roomId:room}); const tm2=voiceRooms.get(room).get(target.id); if(tm2){tm2.onMic=true;tm2.muted=true;} broadcastVoiceRoom(room);} else target.emit('voice26_mic_rejected',{roomId:room});
    ack&&ack({ok:true});
  });
  socket.on('voice26_kick', (data, ack) => {
    const room=socketToVoiceRoom.get(socket.id); const meta=room&&voiceRoomMeta.get(room);
    if(!meta||meta.ownerAnon!==anonId) return ack&&ack({ok:false,message:'只有房主能踢人'});
    const target=io.sockets.sockets.get(data&&data.targetId); if(!target||socketToVoiceRoom.get(target.id)!==room) return ack&&ack({ok:false});
    target.emit('voice26_kicked',{roomId:room,message:'房主请你离开了这间房'}); leaveVoiceRoom(target.id); ack&&ack({ok:true});
  });
  socket.on('voice26_toggle_listen', (data, ack) => {
    const room=socketToVoiceRoom.get(socket.id); const meta=room&&voiceRoomMeta.get(room);
    if(!meta||meta.ownerAnon!==anonId) return ack&&ack({ok:false,message:'只有房主能改旁听'});
    meta.allowListen=!!(data&&(data.allow!==undefined?data.allow:data.allowListen)); broadcastVoiceRoom(room); ack&&ack({ok:true,allowListen:meta.allowListen});
  });
  socket.on('voice26_close', (data, ack) => {
    const room=socketToVoiceRoom.get(socket.id); const meta=room&&voiceRoomMeta.get(room);
    if(!meta||meta.ownerAnon!==anonId) return ack&&ack({ok:false,message:'只有房主能关房'});
    for(const sid of [...voiceRooms.get(room).keys()]){const t=io.sockets.sockets.get(sid); if(t)t.emit('voice26_closed',{roomId:room,message:'房主关房了'}); leaveVoiceRoom(sid);}
    voiceRooms.delete(room); voiceRoomMeta.delete(room); broadcastModeCounts(); ack&&ack({ok:true});
  });
  socket.on('voice26_join', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const room=voiceRoomMeta.has(payload&&(payload.roomId||payload.id))?(payload.roomId||payload.id):null;
    if(!room) return ack&&ack({ok:false,message:'房间不存在或已关闭'});
    const meta=voiceRoomMeta.get(room), members=voiceRooms.get(room);
    const already=socketToVoiceRoom.get(socket.id)===room;
    if(!already&&members.size>=(meta.max||VOICE_ROOM_MAX)) return ack&&ack({ok:false,message:'房间满了'});
    if(!already&&meta.allowListen===false&&meta.ownerAnon!==anonId&&!(payload&&payload.invite)) return ack&&ack({ok:false,message:'这间房没开放旁听，需要邀请链接'});
    leaveRoom(socket.id,false); leaveGroup(socket.id);
    if(!already){leaveVoiceRoom(socket.id);members.set(socket.id,{anonId:anonId||socket.id,nickname:profOf(anonId||socket.id).nickname,onMic:false,muted:false});socketToVoiceRoom.set(socket.id,room);}
    const me=members.get(socket.id); const owner=[...members.entries()].find(([,x])=>x.anonId===meta.ownerAnon);
    ack&&ack({ok:true,room:{id:room,roomId:room,name:meta.name,title:meta.name,mood:meta.topic,capacity:meta.max,allowListen:meta.allowListen!==false,needApprove:!!meta.requireApproval,hostId:owner?owner[0]:null},roomId:room,myId:socket.id,members:voiceMembers(room)});
    broadcastVoiceRoom(room);
  });
  socket.on('voice26_leave', (data, ack) => { leaveVoiceRoom(socket.id); ack&&ack({ok:true}); });
  socket.on('voice26_apply_mic', (data, ack) => {
    if(bannedGuard(ack))return;
    const room=socketToVoiceRoom.get(socket.id); const members=room&&voiceRooms.get(room); const me=members&&members.get(socket.id);
    if(!me) return ack&&ack({ok:false,message:'先进入语音房'});
    if(data&&data.on===false){me.onMic=false;me.muted=false;broadcastVoiceRoom(room);return ack&&ack({ok:true,onMic:false});}
    if(data&&data.muted!==undefined&&me.onMic){me.muted=!!data.muted;broadcastVoiceRoom(room);return ack&&ack({ok:true,onMic:true,muted:me.muted});}
    const meta=voiceRoomMeta.get(room);
    if(meta&&meta.requireApproval&&meta.ownerAnon&&meta.ownerAnon!==anonId&&!meta.approvedMic.has(anonId)){
      me.micPending=true;
      for(const s2 of onlineSockets(meta.ownerAnon)) if(socketToVoiceRoom.get(s2.id)===room) s2.emit('voice26_mic_request',{roomId:room,id:socket.id,nickname:profOf(me.anonId,me.nickname).nickname,profile:profOf(me.anonId)});
      return ack&&ack({ok:true,pending:true,message:'已申请上麦，等房主同意'});
    }
    const micCount=[...members.values()].filter(m=>m.onMic).length;
    if(!me.onMic&&micCount>=VOICE_MIC_MAX) return ack&&ack({ok:false,message:'麦上已经有4个人了'});
    me.onMic=true;me.muted=true;broadcastVoiceRoom(room);ack&&ack({ok:true,onMic:true,muted:true});
  });
  socket.on('join_voice_room', (payload, ack) => {
    if (!checkGate(socket, ack)) return;
    const room = voiceRoomMeta.has(payload && payload.room) ? payload.room : 'night'; const meta=voiceRoomMeta.get(room);
    const members = voiceRooms.get(room);
    const already = socketToVoiceRoom.get(socket.id) === room;
    if (!already && members.size >= (meta.max||VOICE_ROOM_MAX)) return ack && ack({ ok: false, message: '这个语音房满了，换一间试试。' }); if(!already&&meta.allowListen===false&&meta.ownerAnon!==anonId) return ack&&ack({ok:false,message:'这间房没开放旁听'});
    leaveRoom(socket.id, false);
    leaveGroup(socket.id);
    if (!already) {
      leaveVoiceRoom(socket.id);
      members.set(socket.id, { anonId: anonId || socket.id, nickname: profOf(anonId||socket.id).nickname, onMic: false, muted: false });
      socketToVoiceRoom.set(socket.id, room);
    }
    const me = members.get(socket.id);
    ack && ack({ ok: true, room, name: voiceRoomName(room), nickname: me.nickname, myId: socket.id, members: voiceMembers(room), isOwner: meta.ownerAnon===anonId, requireApproval: !!meta.requireApproval, allowListen: meta.allowListen!==false });
    broadcastVoiceRoom(room);
  });
  socket.on('leave_voice_room', () => leaveVoiceRoom(socket.id));
  socket.on('voice_mic', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = socketToVoiceRoom.get(socket.id);
    const members = room && voiceRooms.get(room);
    const me = members && members.get(socket.id);
    if (!me) return ack && ack({ ok: false, message: '先进入语音房' });
    if (data && data.on) {
      const meta=voiceRoomMeta.get(room);
      if(meta&&meta.requireApproval&&meta.ownerAnon&&meta.ownerAnon!==anonId&&!meta.approvedMic.has(anonId)){
        me.micPending=true;
        for(const s2 of onlineSockets(meta.ownerAnon)) if(socketToVoiceRoom.get(s2.id)===room) s2.emit('voice_mic_request',{room,targetId:socket.id,nickname:profOf(me.anonId,me.nickname).nickname,profile:profOf(me.anonId)});
        broadcastVoiceRoom(room);
        return ack&&ack({ok:false,pending:true,message:'已申请上麦，等房主同意'});
      }
      const micCount = [...members.values()].filter((m) => m.onMic).length;
      if (!me.onMic && micCount >= VOICE_MIC_MAX) return ack && ack({ ok: false, message: '麦上已经有4个人了，先旁听一会儿。' });
      me.onMic = true; me.muted = false;
    } else if (data && data.muted !== undefined && me.onMic) {
      me.muted = !!data.muted;
    } else { me.onMic = false; me.muted = false; }
    broadcastVoiceRoom(room);
    ack && ack({ ok: true, onMic: me.onMic, muted: me.muted });
  });
  socket.on('voice_signal', (data) => {
    if (bannedGuard(null)) return;
    const room = socketToVoiceRoom.get(socket.id);
    if (!room || !data || !data.to) return;
    if (socketToVoiceRoom.get(data.to) !== room) return; // 只允许同房信令
    const peer = io.sockets.sockets.get(data.to);
    if (peer) peer.emit('voice_signal', { from: socket.id, data: data.data });
  });
  socket.on('voice_report', (data, ack) => {
    const room = socketToVoiceRoom.get(socket.id);
    const members = room && voiceRooms.get(room);
    const target = members && data && members.get(data.targetId);
    if (!target || target.anonId === (anonId || socket.id)) return ack && ack({ ok: false, message: '举报对象不在房内' });
    const v = getOrCreate(target.anonId);
    if (!v.reportsFrom) v.reportsFrom = [];
    const dup = v.reportsFrom.some((x) => x.by === anonId && Date.now() - x.at < 30 * 60 * 1000);
    let autobanned = false;
    if (!dup) {
      v.reports = (v.reports || 0) + 1;
      v.reportsFrom.push({ by: anonId, at: Date.now(), reason: 'voice_room' });
      if (v.reports >= REPORT_AUTOBAN) { autobanned = true; applyBan(target.anonId, '被举报 ' + v.reports + ' 次，系统封禁').catch(() => {}); }
      saveState();
    }
    ack && ack({ ok: true, duplicate: dup, banned: autobanned || !!v.banned, reports: v.reports || 0 });
  });

  socket.on('group_report', (data, ack) => {
    const topic = socketToGroup.get(socket.id); const g = groups.get(topic);
    const target = g && data && g.members.get(data.targetId);
    if (!target || target.anonId === anonId) return ack && ack({ ok:false, message:'举报对象不在群里' });
    const reason = ['suspect_male','harassment','ads','other'].includes(data.reason) ? data.reason : 'other';
    const v = getOrCreate(target.anonId); if (!v.reportsFrom) v.reportsFrom=[];
    const dup = v.reportsFrom.some(x=>x.by===anonId && Date.now()-x.at<30*60*1000);
    let autobanned = false;
    if (!dup) { v.reports=(v.reports||0)+1; v.reportsFrom.push({by:anonId,at:Date.now(),reason:'group_'+reason});
      if (v.reports>=REPORT_AUTOBAN){ autobanned=true; applyBan(target.anonId, '被举报 '+v.reports+' 次，系统封禁').catch(()=>{}); } saveState(); }
    ack && ack({ ok:true, duplicate:dup, banned:autobanned || !!v.banned, reports:v.reports||0 });
  });
  // 操控模式：只在聊天房间内转发状态；链接只发给对方，不落盘
  socket.on('control_event', (data, ack) => {
    if (bannedGuard(ack)) return;
    const room = roomOf(socket.id); if (!room) return ack && ack({ok:false,message:'不在聊天中'});
    const me = record(); const unlocked = Number(me&&me.invitedCount||0)>=2 || (me&&me.isTest) || (me&&me.isAdmin);
    const type = data && data.type;
    if (type==='link' || type==='level') { if (!unlocked && type==='link') return ack && ack({ok:false,message:'邀2位姐妹通过打字验证后解锁操控'}); }
    let payload = { type, from: socket.id };
    if (type==='link') { const url=String(data.url||'').slice(0,500); if(!/^https:\/\//i.test(url)) return ack && ack({ok:false,message:'链接格式不对'}); payload.url=url; payload.maxLevel=Math.min(5,Math.max(1,Number(data.maxLevel)||5)); room.control={owner:socket.id,maxLevel:payload.maxLevel,level:0,active:true}; }
    else if (type==='level') { const c=room.control; if(!c||!c.active) return ack && ack({ok:false,message:'对方还没授权'}); if(c.owner===socket.id) return ack && ack({ok:false,message:'等对方操控'}); const lv=Math.min(c.maxLevel,Math.max(0,Number(data.level)||0)); c.level=lv; payload.level=lv; }
    else if (type==='stop') { if(room.control) room.control.level=0; payload.level=0; }
    else if (type==='auth') { payload.authorized=!!data.authorized; payload.maxLevel=Math.min(5,Math.max(1,Number(data.maxLevel)||5)); if(!payload.authorized && room.control) room.control.active=false; }
    else return ack && ack({ok:false});
    const peerId = room.a===socket.id?room.b:room.a; const peer=io.sockets.sockets.get(peerId);
    if (peer) peer.emit('control_event', payload);
    ack && ack({ ok:true, level: payload.level });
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
    let targetAnon = targetId ? socketToAnon.get(targetId) : null;
    if (!targetAnon && anonId) { const lp = lastPeerByAnon.get(anonId);
      if (lp && Date.now() - lp.at < 30 * 60 * 1000) targetAnon = lp.peerAnon; }
    if (targetAnon) {
      const v = getOrCreate(targetAnon);
      if (!v.reportsFrom) v.reportsFrom = [];
      if ((v.reportsFrom || []).some((x) => x.by === anonId && Date.now() - x.at < 30 * 60 * 1000)) { leaveRoom(socket.id, true); ack && ack({ ok: true, duplicate: true }); return; }
      v.reports = (v.reports || 0) + 1;
      v.reportsFrom.push({ by: anonId, at: Date.now(), reason: ['suspect_male','harassment','ads','other','ineligible','ineligible_after_end'].includes(data&&data.reasonCode)?data.reasonCode:'other' });
      const tr = (room && room.transcript && room.transcript.length) ? room.transcript
        : ((lastTranscriptByAnon.get(anonId) || {}).lines || null);
      if (tr) { v.reportTranscripts = (v.reportTranscripts || []).filter((x) => Date.now() - x.at < 7 * 24 * 3600 * 1000);
        v.reportTranscripts.push({ at: Date.now(), by: anonId, lines: tr.slice(-100) }); }
      if (v.reports >= REPORT_AUTOBAN) {
        applyBan(targetAnon, '被举报 ' + v.reports + ' 次，系统封禁').catch(() => {});
      }
      saveState();
    }
    const found = !!targetAnon;
    leaveRoom(socket.id, true);
    ack && ack(found ? { ok: true, duplicate: false } : { ok: false, message: '没找到要举报的聊天对象' });
  });

  socket.on('resume_chat', (data, ack) => {
    if (bannedGuard(ack)) return;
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
    const peerAnon28 = room.a === socket.id ? room.bAnon : room.aAnon; const peerNickname = profOf(peerAnon28, room.a === socket.id ? room.bNick : room.aNick).nickname;
    const scope = room.friendRoom ? '好友私聊' : ({ normal: '浅浅闲聊', random: '间接聊颜', adult: '直接聊颜' }[room.topic] || '间接聊颜');
    ack && ack({ ok: true, roomId, token: room.token, peerNickname, peerProfile: profOf(peerAnon28), peerBadges: profOf(peerAnon28).badges, scope,
      voiceEnabled: !!room.voiceEnabled, friendRoom: !!room.friendRoom, online: !!peer });
    if (peer) peer.emit('presence', { roomId, online: true });
  });

  // 群聊重连恢复：按 anonId 认回成员槽位，重绑新 socket.id，取消宽限销毁
  socket.on('resume_group', (data, ack) => {
    if (bannedGuard(ack)) return;
    const topic = data && data.topic;
    if (!GROUP_TOPICS[topic]) return ack && ack({ ok: false });
    const g = groups.get(topic);
    if (!g) return ack && ack({ ok: false });
    let foundKey = null, info = null;
    for (const [sid, m] of g.members.entries()) {
      if (anonId && m.anonId === anonId) { foundKey = sid; info = m; break; }
    }
    if (!info) return ack && ack({ ok: false });
    clearTimeout(g.graceTimers.get(info.anonId));
    g.graceTimers.delete(info.anonId);
    if (foundKey !== socket.id) {
      g.members.delete(foundKey);
      socketToGroup.delete(foundKey);
    }
    info.offline = false;
    g.members.set(socket.id, info);
    socketToGroup.set(socket.id, topic);
    ack && ack({ ok: true, topic, scope: GROUP_TOPICS[topic], nickname: profOf(info.anonId,info.nickname).nickname, count: groupCount(topic) });
    broadcastGroupCount(topic);
  });

  socket.on('keepalive', () => {});
  socket.on('topic_presence', (d) => { const tp=d&&d.topic; if(['normal','random','adult','ziwei'].includes(tp)){ socketTopic.set(socket.id,tp); broadcastModeCounts(); } });

  socket.on('disconnect', () => {
    socketTopic.delete(socket.id);
    leaveVoiceRoom(socket.id);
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
      // 群聊同样给 90s 宽限：标记离线保留成员槽位，等 resume_group 按 anonId 重绑，
      // 不立刻广播离开/销毁，切后台回来还在原群。
      const topic = socketToGroup.get(socket.id);
      const g = topic ? groups.get(topic) : null;
      const info = g ? g.members.get(socket.id) : null;
      socketToGroup.delete(socket.id);
      if (info) {
        info.offline = true;
        const anon = info.anonId;
        clearTimeout(g.graceTimers.get(anon));
        g.graceTimers.set(anon, setTimeout(() => {
          const live = groups.get(topic);
          if (!live) return;
          for (const [sid, m] of live.members.entries()) {
            if (m.anonId === anon) {
              live.members.delete(sid);
              socketToGroup.delete(sid);
              broadcastGroupSystem(topic, m.nickname + ' 离开了群聊');
              broadcastGroupCount(topic);
              break;
            }
          }
          live.graceTimers.delete(anon);
        }, ROOM_GRACE_MS));
        broadcastGroupCount(topic);
      }
    }
    if (anonId && onlineSockets(anonId).length <= 1) { const r1 = verifications[anonId]; if (r1) { r1.lastSeenAt = Date.now();
      (r1.friends||[]).forEach(f=>onlineSockets(f.anonId).forEach(s2=>s2.emit('friend_presence',{anonId,online:false}))); } }
    socketToAnon.delete(socket.id);
    broadcastOnline();
  });
});

syncFromCloud().finally(() => {
  server.listen(PORT, () => {
    console.log(`指茉 zhimo running on port ${PORT}`);
  });
});
