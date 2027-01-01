'use strict';
/**
 * 指茉 master26 后端新模块（自洽，server 只需 init + 几个钩子，见文件尾注释）
 *
 * 数据：
 *  - verifications[anonId].m26 = { recoveryHash, recoveryCreatedAt, sync:{enabled,consentAt,consentVersion,disabledAt},
 *      verifiedGirl:{status,appliedAt,reviewedAt,note}, streamer:{status,platform,link,xUsername,appliedAt,reviewedAt,note},
 *      encounters:[{peerAnonId,nick,topic,at,count}], agreement:{...}|null, nick, updatedAt }
 *    恢复码明文永不落盘/不记日志，只存 sha256 哈希；生成时返回一次。
 *  - 动态帖子独立存 persist key `zhimo:posts26` + 本地内存，不进 verifications，不污染用户列表。
 *  - m26 云备份：persist.hsetMany('zhimo:m26:hash', {anonId: m26})（无 hsetMany 时 saveStrict('zhimo:m26:'+anonId)），
 *    启动时合并回 verifications。整表 zhimo:verifications 仍由 server 的 saveState 负责（它先读云合并再写，本模块不整表直写，
 *    避免旧实例覆盖封禁/举报）。所有云写结果都以 {persisted,error} 如实返回，失败不假装成功。
 */
const crypto = require('crypto');

const POSTS_KEY = 'zhimo:posts26';
const M26_HASH = 'zhimo:m26:hash';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 个无歧义字符
const POST_TOPICS = ['找搭子', '深夜树洞', '主播开播', '日常'];
const AGREEMENT_STYLES = ['慢慢聊', '暧昧拉扯', '直接一点'];
const AGREEMENT_LEVELS = ['只打字', '可以语音', '可以小游戏'];
const VOICE_TOPICS = ['浅浅闲聊', '暧昧拉扯', '直接聊骚', '紫薇着急版'];
const SYNC_CONSENT_VERSION = 1;
const MAX_POSTS_KEPT = 500;
const MAX_ENCOUNTERS = 100;

const now = () => Date.now();
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update('zhimo-recovery:' + code, 'utf8').digest('hex');
}
function normalizeRecoveryCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  // 接受 ZMXXXXXXXXXXXX / 带横线 / 只贴后面 12 位
  const body = s.startsWith('ZM') ? s.slice(2) : s;
  if (!/^[A-Z0-9]{12}$/.test(body)) return null;
  if ([...body].some((c) => !CODE_ALPHABET.includes(c))) return null;
  return 'ZM-' + body.slice(0, 4) + '-' + body.slice(4, 8) + '-' + body.slice(8, 12);
}
function genRecoveryCode() {
  const bytes = crypto.randomBytes(12);
  const body = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return 'ZM-' + body.slice(0, 4) + '-' + body.slice(4, 8) + '-' + body.slice(8, 12);
}
function safeEqualHex(a, b) {
  try {
    const ba = Buffer.from(String(a || ''), 'hex');
    const bb = Buffer.from(String(b || ''), 'hex');
    return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  } catch (_) { return false; }
}
function validHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u : null;
  } catch (_) { return null; }
}

function init(ctx) {
  ctx = ctx || {};
  const app = ctx.app;
  const io = ctx.io || null;
  const verifications = ctx.verifications || {};
  const getOrCreate = typeof ctx.getOrCreate === 'function'
    ? ctx.getOrCreate
    : (anonId) => (verifications[anonId] || (verifications[anonId] = { voice: false, hand: false, banned: false, reports: 0, reportsFrom: [] }));
  const saveState = typeof ctx.saveState === 'function' ? ctx.saveState : async () => ({ persisted: false, local: true });
  const persist = ctx.persist || {};
  const adminAuth = typeof ctx.adminAuth === 'function'
    ? ctx.adminAuth
    : (req, res) => res.status(401).json({ ok: false, error: '未授权' });
  const anonMiddleware = typeof ctx.anonMiddleware === 'function'
    ? ctx.anonMiddleware
    : (req, res, next) => {
        const m = /(?:^|;\s*)zhimo_anon=([^;]+)/.exec(req.headers.cookie || '');
        req.anonId = m ? decodeURIComponent(m[1]) : crypto.randomBytes(16).toString('hex');
        next();
      };
  const rooms = ctx.rooms instanceof Map ? ctx.rooms : new Map();
  const socketToRoom = ctx.socketToRoom instanceof Map ? ctx.socketToRoom : new Map();
  const socketToAnon = ctx.socketToAnon instanceof Map ? ctx.socketToAnon : new Map();
  const onlineSockets = typeof ctx.onlineSockets === 'function' ? ctx.onlineSockets : () => [];
  const randomNickname = typeof ctx.randomNickname === 'function'
    ? ctx.randomNickname
    : () => '她' + String(Math.floor(Math.random() * 900) + 100);
  const xCheckStreamer = typeof ctx.xCheckStreamer === 'function' ? ctx.xCheckStreamer : null;
  const broadcastModeCounts = typeof ctx.broadcastModeCounts === 'function' ? ctx.broadcastModeCounts : () => {};

  const cloudEnabled = () => { try { return !!(persist.enabled && persist.enabled()); } catch (_) { return false; } };

  // ---------- m26 基础 ----------
  function ensureM26(anonId) {
    const v = getOrCreate(anonId);
    if (!isObj(v.m26)) v.m26 = {};
    const m = v.m26;
    if (!('recoveryHash' in m)) m.recoveryHash = null;
    if (!isObj(m.sync)) m.sync = { enabled: false, consentAt: null, consentVersion: null, disabledAt: null };
    if (!isObj(m.verifiedGirl)) m.verifiedGirl = { status: 'none' };
    if (!isObj(m.streamer)) m.streamer = { status: 'none', platform: null, link: null, xUsername: null };
    if (!Array.isArray(m.encounters)) m.encounters = [];
    if (!('agreement' in m)) m.agreement = null;
    if (!isObj(m.profile)) m.profile = {};
    if (!Array.isArray(m.following)) m.following = [];
    if (!Array.isArray(m.friendRequests)) m.friendRequests = [];
    return m;
  }
  function peekM26(anonId) {
    const v = verifications[anonId];
    return (v && isObj(v.m26)) ? v.m26 : null;
  }
  function isVerified(anonId) {
    const v = verifications[anonId];
    return !!(v && v.voice && v.hand && !v.banned);
  }
  function badgeOf(anonId) {
    const v = verifications[anonId];
    // 封禁时不显示牌子；字段保留，解封后自动恢复，不用重新申请
    if (!v || v.banned) return { verifiedGirl: false, streamer: false };
    const m = isObj(v.m26) ? v.m26 : {};
    return {
      verifiedGirl: !!(m.verifiedGirl && m.verifiedGirl.status === 'approved'),
      streamer: !!(m.streamer && m.streamer.status === 'approved'),
    };
  }
  const NICK_A=['小茉莉','蜜桃乌龙','雪梨汤','晚风信','星野梦','橘子汽水','薄荷糖','奶油卷','海盐芝士','云朵软','樱桃酒','青柠片','山茶花','月见草','花火夜','初雪融','雾岛听','白鸽信','青梅酒','铃兰开','柚子茶','浅川流','小鹿撞','猫咪爪','甜筒脆','玫瑰盐'];
  const AV_ICONS=['🌸','🌙','⭐','🐱','🐰','🦋','💗','🍑','🍓','🌊','🔥','🍀'];
  const AV_COLORS=['#e75480','#f28bb0','#7c5cbf','#3d9be9','#2a9d8f','#e9a13b','#d6455b','#5b8e7d','#8e6cc8','#c96f4a'];
  function seedOf(s){let h=2166136261;for(const c of String(s||'zhimo')){h^=c.codePointAt(0);h=Math.imul(h,16777619)}return h>>>0}
  function publicIdOf(anonId){return 1000+(seedOf('id:'+anonId)%9000)}
  function stableNick(anonId){const h=seedOf(anonId);return NICK_A[h%NICK_A.length]+(h%3===0?String(10+((h>>>8)%90)):'')}
  function cleanNick(v){const s=str(v,16).replace(/[<>]/g,'');return (!s||s==='匿名用户'||s==='一位匿名用户'||s==='她')?null:s}
  function randomNick(){return NICK_A[Math.floor(Math.random()*NICK_A.length)]+(Math.random()<0.5?String(10+Math.floor(Math.random()*90)):'')}
  function ensureProfile(anonId,fallbackNick){
    const m=ensureM26(anonId);const p=m.profile;
    if(typeof p.custom!=='boolean')p.custom=false;
    if(typeof p.nameCustom!=='boolean')p.nameCustom=!!p.custom; // 老用户点过保存=自己定过名，固定不随机
    let nick;
    if(p.nameCustom) nick=cleanNick(p.nickname)||cleanNick(m.nick)||cleanNick(fallbackNick)||randomNick();
    else nick=cleanNick(p.nickname)||randomNick(); // 没改过名：系统随机名，进站/匹配时 rotateRandomNick 换新
    p.nickname=nick;m.nick=nick;
    if(!p.avatarChar)p.avatarChar=[...nick][0]||'茉';
    if(!AV_COLORS.includes(p.avatarColor))p.avatarColor=AV_COLORS[seedOf('av:'+anonId)%AV_COLORS.length];
    if(!AV_ICONS.includes(p.avatarIcon))p.avatarIcon=AV_ICONS[seedOf('ic:'+anonId)%AV_ICONS.length];
    if(!p.generatedAt){p.generatedAt=now();Promise.resolve().then(()=>saveState()).catch(()=>{});}
    return p;
  }
  function rotateRandomNick(anonId){
    if(!anonId)return null;
    const m=ensureM26(anonId);const p=ensureProfile(anonId);
    if(p.nameCustom)return p.nickname; // 自己改过的名字固定不变，匹配多少次不随机
    let nick=randomNick();let guard=0;
    while(nick===p.nickname&&guard++<8)nick=randomNick();
    p.nickname=nick;m.nick=nick;p.avatarChar=[...nick][0]||'茉';p.randomAt=now();
    for(const s of onlineSockets(anonId)){try{s.emit('m26_profile_update',{profile:profileOf(anonId)})}catch(_){}}
    return nick;
  }
  function profileOf(anonId,fallbackNick){
    if(!anonId){const nick=cleanNick(fallbackNick)||stableNick(fallbackNick||'guest');return{nickname:nick,nick,avatarChar:[...nick][0],avatarIcon:AV_ICONS[seedOf(nick)%AV_ICONS.length],avatarColor:AV_COLORS[seedOf(nick)%AV_COLORS.length],publicId:publicIdOf(nick),displayId:'#'+publicIdOf(nick),badges:{verifiedGirl:false,streamer:false}}}
    const p=ensureProfile(anonId,fallbackNick);const badges=badgeOf(anonId);
    return{nickname:p.nickname,nick:p.nickname,avatarChar:p.avatarChar,avatarIcon: p.avatarIcon, avatarUrl: p.avatarUrl||null||null,avatarUrl:p.avatarUrl||null,avatarColor:p.avatarColor,avatar:{char:p.avatarChar,icon:p.avatarIcon||null,url:p.avatarUrl||null,color:p.avatarColor},publicId:publicIdOf(anonId),displayId:'#'+publicIdOf(anonId),badges,custom:!!p.custom,nameCustom:!!p.nameCustom,streamer:!!badges.streamer,verifiedGirl:!!badges.verifiedGirl};
  }
  function ensureNick(anonId){return ensureProfile(anonId).nickname}

  // ---------- 云写（不假装） ----------
  async function persistM26(anonId, opts) {
    opts = opts || {};
    const m = ensureM26(anonId);
    m.updatedAt = now();
    let stateResult = null;
    try { stateResult = await saveState(); } catch (e) { stateResult = { persisted: false, error: String(e && e.message || e).slice(0, 200) }; }
    const wantCloud = opts.forceCloud || !!(m.sync && m.sync.enabled);
    if (cloudEnabled() && wantCloud) {
      try {
        if (typeof persist.hsetMany === 'function') await persist.hsetMany(M26_HASH, { [anonId]: m });
        else if (typeof persist.saveStrict === 'function') await persist.saveStrict('zhimo:m26:' + anonId, m);
        else throw new Error('persist 无可用严格写方法');
        return { persisted: true, local: true, error: null };
      } catch (e) {
        return { persisted: false, local: true, error: '云保存失败：' + String(e && e.message || e).slice(0, 200) };
      }
    }
    if (stateResult && stateResult.persisted) return { persisted: true, local: true, error: null };
    if (!cloudEnabled()) return { persisted: false, local: true, error: '云保存未配置，本次只存服务器本地，重启/换服可能丢失' };
    if (!wantCloud) return { persisted: false, local: true, error: null, note: 'sync_off' }; // 未开同步：不写 m26 云备份
    return { persisted: false, local: true, error: (stateResult && stateResult.error) || '云保存未完成（已排队或失败）', queued: !!(stateResult && stateResult.queued) };
  }

  // ---------- 动态帖子（内存 + zhimo:posts26） ----------
  let posts = []; // {id,anonId,nick,badges,text,topic,likes[],comments[],reports[],at,deleted,hidden?}
  let postsLoaded = false;
  let postsLoadError = null;
  let lastPostsRefreshAt = 0;

  function mergePostInto(cur, rec) {
    if (!cur) return rec;
    cur.deleted = !!(cur.deleted || rec.deleted);
    cur.hidden = !!(cur.hidden || rec.hidden);
    const union = (a, b, key) => {
      const seen = new Set((a || []).map(key));
      return [...(a || []), ...((b || []).filter((x) => x && !seen.has(key(x))))];
    };
    cur.likes = union(cur.likes, rec.likes, (x) => x);
    cur.comments = union(cur.comments, rec.comments, (x) => x.id);
    cur.reports = union(cur.reports, rec.reports, (x) => x.anonId);
    return cur;
  }
  function mergePosts(cloud) {
    if (!Array.isArray(cloud)) return;
    const byId = new Map(posts.map((p) => [p.id, p]));
    for (const rec of cloud) {
      if (!rec || !rec.id) continue;
      if (byId.has(rec.id)) mergePostInto(byId.get(rec.id), rec);
      else { posts.push(rec); byId.set(rec.id, rec); }
    }
    posts.sort((a, b) => (b.at || 0) - (a.at || 0));
    if (posts.length > MAX_POSTS_KEPT) posts = posts.slice(0, MAX_POSTS_KEPT);
  }
  async function refreshPosts(force) {
    if (!cloudEnabled() || typeof persist.loadStrict !== 'function') { postsLoaded = true; return { ok: false, error: 'cloud disabled' }; }
    if (!force && now() - lastPostsRefreshAt < 30000) return { ok: postsLoaded, error: postsLoadError };
    lastPostsRefreshAt = now();
    try {
      const cloud = await persist.loadStrict(POSTS_KEY);
      mergePosts(cloud);
      postsLoaded = true; postsLoadError = null;
      return { ok: true, error: null };
    } catch (e) {
      // 读失败绝不当云端为空：保留内存，标记 degraded，后续整表写会被拦下
      postsLoadError = String(e && e.message || e).slice(0, 200);
      return { ok: false, error: postsLoadError };
    }
  }
  async function persistPosts() {
    if (!cloudEnabled()) return { persisted: false, local: true, error: '云保存未配置，动态只在服务器内存里，重启会丢' };
    const r = await refreshPosts(true); // 写前先读云合并，防旧实例整表覆盖
    if (!r.ok) return { persisted: false, local: true, error: '云读取失败，未整表覆盖云端动态：' + r.error };
    try {
      await persist.saveStrict(POSTS_KEY, posts.slice(0, MAX_POSTS_KEPT));
      return { persisted: true, local: true, error: null };
    } catch (e) {
      return { persisted: false, local: true, error: '动态云保存失败：' + String(e && e.message || e).slice(0, 200) };
    }
  }
  function followingOf(anonId){const m=peekM26(anonId);return (m&&Array.isArray(m.following))?m.following:[]}
  function followerCount(anonId){let n=0;for(const v of Object.values(verifications)){if(v&&isObj(v.m26)&&Array.isArray(v.m26.following)&&v.m26.following.includes(anonId))n++}return n}
  function resolvePublicId(pid){const n=Number(String(pid||'').replace('#',''));if(!n)return null;for(const id of Object.keys(verifications)){if(publicIdOf(id)===n)return id}return null}
  function userCard(anonId,meAnonId){const prof=profileOf(anonId);const v=verifications[anonId]||{};const meV=verifications[meAnonId]||{};
    return {...prof,online:onlineSockets(anonId).length>0,following:followingOf(meAnonId).includes(anonId),followerCount:followerCount(anonId),followingCount:followingOf(anonId).length,
    isFriend:!!((meV.friends||[]).some(x=>x.anonId===anonId)),requestSent:!!((peekM26(anonId)||{}).friendRequests||[]).some(r=>r.fromAnonId===meAnonId),mine:anonId===meAnonId};}
  function publicPost(p, meAnonId) {
    const author = verifications[p.anonId];
    const prof = profileOf(p.anonId, p.nick);
    const badges = author && !author.banned ? prof.badges : { verifiedGirl: false, streamer: false };
    return {
      id: p.id, nick: prof.nickname, nickname: prof.nickname, avatarChar: prof.avatarChar, avatarColor: prof.avatarColor, avatarIcon: prof.avatarIcon, avatarUrl: prof.avatarUrl||null,
      publicId: prof.publicId, displayId: prof.displayId, badges, text: p.text, topic: p.topic, at: p.at, createdAt: p.at,
      likeCount: (p.likes || []).length, liked: (p.likes || []).includes(meAnonId),
      commentCount: (p.comments || []).length,
      comments: (p.comments || []).map((c) => { const cp=profileOf(c.anonId,c.nick); return {
        id: c.id, nick: cp.nickname, nickname: cp.nickname, avatarChar: cp.avatarChar, avatarColor: cp.avatarColor, avatarIcon: cp.avatarIcon, avatarUrl: cp.avatarUrl||null,
        publicId: cp.publicId, displayId: cp.displayId, badges: cp.badges, text: c.text, at: c.at, mine: c.anonId === meAnonId,
      }; }),
      mine: p.anonId === meAnonId, image: p.image||null, following: followingOf(meAnonId).includes(p.anonId), followerCount: followerCount(p.anonId),
    };
  }

  // ---------- m26 云备份启动合并 ----------
  function mergeCloudM26(anonId, cloudM) {
    if (!isObj(cloudM)) return;
    const v = getOrCreate(anonId);
    if (!isObj(v.m26)) { v.m26 = cloudM; ensureM26(anonId); return; }
    const m = ensureM26(anonId);
    const cloudNewer = (cloudM.updatedAt || 0) > (m.updatedAt || 0);
    if (cloudNewer && cloudM.recoveryHash) { m.recoveryHash = cloudM.recoveryHash; m.recoveryCreatedAt = cloudM.recoveryCreatedAt || m.recoveryCreatedAt; }
    if (!m.recoveryHash && cloudM.recoveryHash) { m.recoveryHash = cloudM.recoveryHash; m.recoveryCreatedAt = cloudM.recoveryCreatedAt || null; }
    if (cloudNewer && isObj(cloudM.sync)) m.sync = cloudM.sync;
    if (cloudNewer && cloudM.agreement) m.agreement = cloudM.agreement;
    if (!m.nick && cloudM.nick) m.nick = cloudM.nick;
    if (isObj(cloudM.profile) && (cloudNewer || !m.profile.nickname)) m.profile = { ...m.profile, ...cloudM.profile };
    const rank = { none: 0, rejected: 1, pending: 2, approved: 3 };
    for (const key of ['verifiedGirl', 'streamer']) {
      const c = cloudM[key];
      if (isObj(c) && (rank[c.status] || 0) > (rank[m[key].status] || 0)) m[key] = c;
      else if (isObj(c) && cloudNewer && c.status === m[key].status) m[key] = { ...m[key], ...c };
    }
    if (Array.isArray(cloudM.encounters)) {
      const byPeer = new Map((m.encounters || []).map((e) => [e.peerAnonId, e]));
      for (const e of cloudM.encounters) {
        if (!e || !e.peerAnonId) continue;
        const cur = byPeer.get(e.peerAnonId);
        if (!cur) { m.encounters.push(e); byPeer.set(e.peerAnonId, e); }
        else if ((e.at || 0) > (cur.at || 0)) Object.assign(cur, e);
      }
      m.encounters.sort((a, b) => (b.at || 0) - (a.at || 0));
      m.encounters = m.encounters.slice(0, MAX_ENCOUNTERS);
    }
    if(Array.isArray(cloudM.following)) m.following=[...new Set([...(m.following||[]),...cloudM.following])];
    if(Array.isArray(cloudM.friendRequests)){const seen=new Set((m.friendRequests||[]).map(r=>r.fromAnonId));for(const r of cloudM.friendRequests)if(r&&r.fromAnonId&&!seen.has(r.fromAnonId))m.friendRequests.push(r);}
    m.updatedAt = Math.max(m.updatedAt || 0, cloudM.updatedAt || 0) || m.updatedAt;
  }
  async function loadCloudM26() {
    if (!cloudEnabled()) return;
    try {
      if (typeof persist.hgetall === 'function') {
        const all = await persist.hgetall(M26_HASH);
        if (all && typeof all === 'object') for (const [anonId, m] of Object.entries(all)) mergeCloudM26(anonId, m);
      }
    } catch (e) { console.error('[m26] load cloud m26 failed:', String(e && e.message || e).slice(0, 200)); }
  }
  const ready = (async () => { await Promise.allSettled([refreshPosts(true), loadCloudM26()]); })();

  // ---------- 限流（内存） ----------
  const rateBuckets = new Map(); // key -> [timestamps]
  function rateLimited(key, max, windowMs) {
    const t = now();
    const arr = (rateBuckets.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) { rateBuckets.set(key, arr); return true; }
    arr.push(t); rateBuckets.set(key, arr);
    if (rateBuckets.size > 5000) for (const [k, v] of rateBuckets) if (!v.length || t - v[v.length - 1] > windowMs) rateBuckets.delete(k);
    return false;
  }

  // ---------- HTTP 门槛 ----------
  function requireVerified(req, res, next) {
    const v = verifications[req.anonId];
    if (v && v.banned) return res.status(403).json({ ok: false, code: 'banned', error: v.bannedReason || '你已被封禁' });
    if (!isVerified(req.anonId)) return res.status(403).json({ ok: false, code: 'not_verified', error: '通过验证后才能使用' });
    next();
  }
  function streamerVerifyCode(anonId){return 'ZM-'+String(publicIdOf(anonId))+'-'+(seedOf('sv:'+anonId)%10000).toString().padStart(4,'0')}
  function mePayload(anonId, rotate) {
    if(rotate) rotateRandomNick(anonId); // 没改过名：每次进站随机系统名；改过的固定
    const v = verifications[anonId] || {};
    const m = peekM26(anonId) || {};
    return {
      ok: true,
      verified: isVerified(anonId),
      banned: !!v.banned,
      badges: badgeOf(anonId),
      nick: profileOf(anonId).nickname,
      nickname: profileOf(anonId).nickname,
      profile: profileOf(anonId),
      needsProfileSetup: !profileOf(anonId).custom,
      streamerVerifyCode: streamerVerifyCode(anonId),
      hasX: !!v.xUserId,
      cloudEnabled: cloudEnabled(),
      m26: {
        hasRecovery: !!m.recoveryHash,
        recoveryCreatedAt: m.recoveryCreatedAt || null,
        sync: isObj(m.sync) ? m.sync : { enabled: false, consentAt: null },
        verifiedGirl: isObj(m.verifiedGirl) ? { status: m.verifiedGirl.status || 'none', appliedAt: m.verifiedGirl.appliedAt || null, reviewedAt: m.verifiedGirl.reviewedAt || null } : { status: 'none' },
        streamer: isObj(m.streamer) ? {
          status: m.streamer.status || 'none', platform: m.streamer.platform || null,
          account: m.streamer.account || null, followers: m.streamer.followers || null,
          verifyCode: m.streamer.verifyCode || streamerVerifyCode(anonId), note: m.streamer.note || null,
          appliedAt: m.streamer.appliedAt || null, reviewedAt: m.streamer.reviewedAt || null,
        } : { status: 'none', verifyCode: streamerVerifyCode(anonId) },
        agreement: m.agreement || null,
        encounterCount: Array.isArray(m.encounters) ? m.encounters.length : 0,
        followingCount: followingOf(anonId).length, followerCount: followerCount(anonId), friendRequestCount: Array.isArray(m.friendRequests)?m.friendRequests.length:0,
      },
    };
  }

  if (app && typeof app.get === 'function') {
    // me 例外：未验证/被封禁也能查自己的状态（不返回恢复码哈希）
    app.get('/api/m26/me', anonMiddleware, (req, res) => res.json(mePayload(req.anonId, !!(req.query && req.query.entry))));
    app.post('/api/m26/profile', anonMiddleware, requireVerified, async (req, res) => {
      const nick = cleanNick(req.body && (req.body.nickname || req.body.nick));
      if (!nick || [...nick].length < 2) return res.status(400).json({ ok:false, error:'昵称至少2个字，不能叫匿名用户' });
      const m = ensureM26(req.anonId); const p = ensureProfile(req.anonId);
      p.nickname = nick; m.nick = nick;
      const ch = str(req.body && req.body.avatarChar, 2); if (ch) p.avatarChar = [...ch][0];
      else p.avatarChar = [...nick][0];
      const col = str(req.body && req.body.avatarColor, 20); if (AV_COLORS.includes(col)) p.avatarColor = col;
      const ic = str(req.body && req.body.avatarIcon, 8); if (ic==='') p.avatarIcon=null; else if (AV_ICONS.includes(ic)) p.avatarIcon=ic;
      if (req.body && 'avatarUrl' in req.body) { const au=req.body.avatarUrl; if(!au) p.avatarUrl=null; else if(typeof au==='string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(au) && au.length<=160000) p.avatarUrl=au; else return res.status(400).json({ok:false,error:'头像图片太大了或格式不对，换一张小一点的'}); }
      p.custom = true; if(req.body && 'nameCustom' in req.body) p.nameCustom=!!req.body.nameCustom; else p.nameCustom=true; p.updatedAt = now();
      const saved = await persistM26(req.anonId, { forceCloud:true });
      for (const s of onlineSockets(req.anonId)) { try{s.emit('m26_profile_update',{profile:profileOf(req.anonId)})}catch(_){} }
      res.json({ ok:true, profile:profileOf(req.anonId), persisted:saved.persisted, error:saved.error||null });
    });

    app.post('/api/m26/recovery/generate', anonMiddleware, requireVerified, async (req, res) => {
      if (rateLimited('rec-gen:' + req.anonId, 5, 3600 * 1000)) return res.status(429).json({ ok: false, error: '生成太频繁，稍后再试' });
      const m = ensureM26(req.anonId);
      let code, hash;
      do { code = genRecoveryCode(); hash = hashRecoveryCode(code); }
      while (Object.values(verifications).some((v) => v && isObj(v.m26) && v.m26.recoveryHash === hash));
      const prevHash = m.recoveryHash, prevAt = m.recoveryCreatedAt;
      m.recoveryHash = hash; m.recoveryCreatedAt = now(); // 更换后旧码立刻失效
      const saved = await persistM26(req.anonId, { forceCloud: true }); // 恢复码本就是跨设备钥匙，生成即尝试云存哈希
      if (cloudEnabled() && !saved.persisted) {
        // 云存不住就回滚并明示，不把一个重启即失效的码发给用户当钥匙
        m.recoveryHash = prevHash; m.recoveryCreatedAt = prevAt;
        try { await saveState(); } catch (_) {}
        return res.status(503).json({ ok: false, persisted: false, error: '恢复码没能存到云端，已取消生成，请稍后重试。' + (saved.error || '') });
      }
      res.json({ ok: true, code, persisted: saved.persisted, error: saved.error || null,
        warning: saved.persisted ? null : '云保存未配置：恢复码只存本服务器，换服/清数据后可能失效，截图存好也别全靠它' });
    });

    // recovery/use 例外（同 me）：新设备当前身份未验证，靠恢复码本身作凭证切回；目标账号封禁状态如实返回
    app.post('/api/m26/recovery/use', anonMiddleware, async (req, res) => {
      const ip = str(req.headers['x-forwarded-for'] || req.ip || '', 64).split(',')[0].trim();
      if (rateLimited('rec-use:' + (ip || req.anonId), 10, 10 * 60 * 1000)) return res.status(429).json({ ok: false, error: '尝试太频繁，10 分钟后再试' });
      const code = normalizeRecoveryCode(req.body && (req.body.code || req.body.recoveryCode));
      if (!code) return res.status(400).json({ ok: false, error: '恢复码格式不对，应为 ZM-XXXX-XXXX-XXXX' });
      const hash = hashRecoveryCode(code);
      const findOwner = () => {
        for (const [anonId, v] of Object.entries(verifications)) {
          if (v && isObj(v.m26) && v.m26.recoveryHash && safeEqualHex(v.m26.recoveryHash, hash)) return anonId;
        }
        return null;
      };
      let owner = findOwner();
      if (!owner) { await loadCloudM26(); owner = findOwner(); } // 本地没有时再查一次云备份
      if (!owner) return res.status(404).json({ ok: false, error: '恢复码无效或已更换' });
      const secure = !!(req.secure || req.headers['x-forwarded-proto'] === 'https');
      res.cookie('zhimo_anon', owner, { maxAge: 365 * 24 * 3600 * 1000, httpOnly: true, sameSite: 'lax', secure });
      const payload = mePayload(owner);
      res.json({ ok: true, switched: owner !== req.anonId, ...payload });
    });

    app.post('/api/m26/sync', anonMiddleware, requireVerified, async (req, res) => {
      const enabled = !!(req.body && req.body.enabled);
      const consent = !!(req.body && (req.body.consent === true || req.body.agree === true));
      const m = ensureM26(req.anonId);
      if (enabled && !consent && !(m.sync.enabled && m.sync.consentAt)) {
        return res.status(400).json({ ok: false, code: 'consent_required', error: '开启同步前需先确认知情同意（好友/牌子/记录存云端，换设备用恢复码找回）' });
      }
      if (enabled) m.sync = { enabled: true, consentAt: m.sync.consentAt || now(), consentVersion: SYNC_CONSENT_VERSION, disabledAt: null };
      else m.sync = { ...m.sync, enabled: false, disabledAt: now() };
      const saved = await persistM26(req.anonId, { forceCloud: enabled });
      res.json({ ok: true, sync: m.sync, persisted: saved.persisted, error: saved.error || null,
        warning: enabled && !saved.persisted ? '同步开关已开，但这次没存到云端，换设备前请确认云保存恢复' : null });
    });

    app.post('/api/m26/apply', anonMiddleware, requireVerified, async (req, res) => {
      const type = str(req.body && req.body.type, 20);
      const link = str(req.body && req.body.link, 500);
      const v = getOrCreate(req.anonId);
      const m = ensureM26(req.anonId);
      if (type === 'verified') {
        if (m.verifiedGirl.status === 'approved') return res.json({ ok: true, status: 'approved', badges: badgeOf(req.anonId) });
        if (m.verifiedGirl.status === 'pending') return res.json({ ok: true, status: 'pending', message: '已提交，等管理员审核' });
        m.verifiedGirl = { status: 'pending', appliedAt: now(), reviewedAt: null, note: str(req.body && req.body.note, 200) || null };
        const saved = await persistM26(req.anonId, { forceCloud: true });
        return res.json({ ok: true, status: 'pending', persisted: saved.persisted, error: saved.error || null });
      }
      if (type === 'streamer') {
        if (m.streamer.status === 'approved') return res.json({ ok:true, status:'approved', badges:badgeOf(req.anonId) });
        const platform = str(req.body && req.body.platform, 30).toLowerCase();
        const wantX = !platform || platform==='x' || platform==='twitter';
        if (wantX) {
          if (!v.xUserId) return res.status(400).json({ ok:false, error:'先用推特登录，再点 X 一键认证；或选其他平台人工核对' });
          let chk=null;
          try{ chk = xCheckStreamer ? await xCheckStreamer(v) : {ok:false,error:'X核对未配置'}; }catch(e){ chk={ok:false,error:String(e&&e.message||e).slice(0,160)}; }
          if (chk && chk.ok && chk.followers>=200 && chk.tweets>=20 && !chk.protected) {
            m.streamer={status:'approved',platform:'x',account:null,followers:chk.followers,tweets:chk.tweets,verifyCode:streamerVerifyCode(req.anonId),appliedAt:now(),reviewedAt:now(),note:'x_metrics_ok'};
            const saved=await persistM26(req.anonId,{forceCloud:true});
            return res.json({ok:true,status:'approved',auto:true,badges:badgeOf(req.anonId),persisted:saved.persisted,error:saved.error||null,message:'X核对通过，已亮蓝牌'});
          }
          if (chk && chk.ok) {
            m.streamer={status:'rejected',platform:'x',followers:chk.followers||0,tweets:chk.tweets||0,verifyCode:streamerVerifyCode(req.anonId),appliedAt:now(),reviewedAt:now(),note:chk.protected?'x_protected':'x_below_threshold'};
            const saved=await persistM26(req.anonId,{forceCloud:true});
            return res.json({ok:true,status:'rejected',badges:badgeOf(req.anonId),persisted:saved.persisted,error:saved.error||null,message:chk.protected?'X账号上锁了，解锁后才能认证':'还没达到粉丝200+、发帖20+，达到后再来'});
          }
          m.streamer={status:'pending',platform:'x',followers:null,tweets:null,verifyCode:streamerVerifyCode(req.anonId),appliedAt:now(),reviewedAt:null,note:'x_check_failed:'+str(chk&&chk.error,120)};
          const saved=await persistM26(req.anonId,{forceCloud:true});
          return res.json({ok:true,status:'pending',badges:badgeOf(req.anonId),persisted:saved.persisted,error:saved.error||null,message:'X现在查不了（接口额度/网络），已转人工待核对，不会假亮蓝牌'});
        }
        const account=str(req.body&&req.body.account,80), followers=Number(req.body&&req.body.followers)||0;
        if (!account) return res.status(400).json({ok:false,error:'填其他平台账号'});
        if (m.streamer.status==='pending' && m.streamer.platform===platform) return res.json({ok:true,status:'pending',message:'已提交，等管理员核对简介校验串'});
        m.streamer={status:'pending',platform,account,followers,link:validHttpUrl(link)?link:null,verifyCode:streamerVerifyCode(req.anonId),appliedAt:now(),reviewedAt:null,note:str(req.body&&req.body.note,200)||null};
        const saved=await persistM26(req.anonId,{forceCloud:true});
        return res.json({ok:true,status:'pending',persisted:saved.persisted,error:saved.error||null,message:'已提交，把校验串放进简介，管理员核对后亮蓝牌'});
      }
      res.status(400).json({ ok: false, error: 'type 只能是 verified 或 streamer' });
    });

    app.get('/api/m26/encounters', anonMiddleware, requireVerified, (req, res) => {
      const m = ensureM26(req.anonId);
      const list = [...(m.encounters || [])].sort((a, b) => (b.at || 0) - (a.at || 0)).map((e) => { const pp=profileOf(e.peerAnonId,e.nick); return {
        peerAnonId: e.peerAnonId, nick: pp.nickname, nickname: pp.nickname, avatarChar: pp.avatarChar, avatarColor: pp.avatarColor, avatarIcon: pp.avatarIcon, avatarUrl: pp.avatarUrl||null,
        publicId: pp.publicId, displayId: pp.displayId, topic: e.topic || null, at: e.at, lastAt:e.at, count: e.count || 1,
        badges: pp.badges,
        online: onlineSockets(e.peerAnonId).length > 0,
        isFriend: !!((verifications[req.anonId].friends || []).some((f) => f.anonId === e.peerAnonId)),
      }; });
      res.json({ ok: true, encounters: list });
    });

    app.post('/api/m26/agreement', anonMiddleware, requireVerified, async (req, res) => {
      const b = isObj(req.body && req.body.agreement) ? req.body.agreement : (req.body || {});
      const style = str(b.style || b.play, 30);
      const level = str(b.level || b.limit, 30);
      const avoid = (Array.isArray(b.avoid) ? b.avoid : []).map((x) => str(x, 30)).filter(Boolean).slice(0, 10);
      const agreement = {
        style: AGREEMENT_STYLES.includes(style) ? style : (style || null),
        level: AGREEMENT_LEVELS.includes(level) ? level : (level || null),
        avoid,
        safeWord: str(b.safeWord || b.safeword, 60) || null,
        note: str(b.note, 200) || null,
        at: now(),
      };
      const m = ensureM26(req.anonId);
      m.agreement = agreement;
      const saved = await persistM26(req.anonId, {});
      res.json({ ok: true, agreement, persisted: saved.persisted, error: saved.error || null });
    });

    app.get('/api/m26/posts', anonMiddleware, requireVerified, async (req, res) => {
      await refreshPosts(false);
      const topic = str(req.query && req.query.topic, 30);
      const verifiedOnly = ['1', 'true'].includes(String((req.query && (req.query.verifiedOnly || req.query.onlyVerified)) || ''));
      const limit = Math.min(50, Math.max(1, Number(req.query && req.query.limit) || 30));
      const before = Number(req.query && req.query.before) || 0;
      let list = posts.filter((p) => !p.deleted && !p.hidden);
      list = list.filter((p) => { const a = verifications[p.anonId]; return !(a && a.banned); });
      if (topic && topic !== '全部') list = list.filter((p) => p.topic === topic);
      if (verifiedOnly) list = list.filter((p) => badgeOf(p.anonId).verifiedGirl);
      if (before) list = list.filter((p) => (p.at || 0) < before);
      const followingOnly=['1','true'].includes(String((req.query&&req.query.followingOnly)||''));
      const fol=new Set(followingOf(req.anonId));
      if(followingOnly) list=list.filter(p=>fol.has(p.anonId));
      else list.sort((a,b)=>((fol.has(b.anonId)?1:0)-(fol.has(a.anonId)?1:0))||((b.at||0)-(a.at||0)));
      list = list.slice(0, limit);
      res.json({ ok: true, posts: list.map((p) => publicPost(p, req.anonId)),
        cloud: { enabled: cloudEnabled(), loadError: postsLoadError } });
    });

    app.post('/api/m26/posts', anonMiddleware, requireVerified, async (req, res) => {
      if (rateLimited('post:' + req.anonId, 5, 3600 * 1000)) return res.status(429).json({ ok: false, error: '发得太勤了，休息一下再发' });
      const text = str(req.body && req.body.text, 500);
      let image=null; const rawImg=req.body&&req.body.image;
      if(rawImg){ if(typeof rawImg!=='string'||!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawImg)||rawImg.length>450000) return res.status(400).json({ok:false,error:'图片太大了或格式不对，换一张小一点的'}); image=rawImg; }
      if (!text && !image) return res.status(400).json({ ok: false, error: '写点什么或带张图再发' });
      const topicRaw = str(req.body && req.body.topic, 30).replace(/^#/, '');
      const topic = POST_TOPICS.includes(topicRaw) ? topicRaw : '深夜树洞';
      const post = {
        id: crypto.randomBytes(8).toString('hex'), anonId: req.anonId, nick: ensureNick(req.anonId),
        badges: badgeOf(req.anonId), text, topic, image, likes: [], comments: [], reports: [], at: now(), deleted: false,
      };
      posts.unshift(post);
      if (posts.length > MAX_POSTS_KEPT) posts = posts.slice(0, MAX_POSTS_KEPT);
      const saved = await persistPosts();
      res.json({ ok: true, post: publicPost(post, req.anonId), persisted: saved.persisted, error: saved.error || null,
        warning: saved.persisted ? null : '动态已发在本服务器，但没存到云端，重启可能丢失' });
    });

    const findPost = (id) => posts.find((p) => p.id === id && !p.deleted);
    app.post('/api/m26/posts/:id/like', anonMiddleware, requireVerified, async (req, res) => {
      const p = findPost(req.params.id);
      if (!p) return res.status(404).json({ ok: false, error: '动态不存在' });
      p.likes = Array.isArray(p.likes) ? p.likes : [];
      const i = p.likes.indexOf(req.anonId);
      if (i >= 0) p.likes.splice(i, 1); else p.likes.push(req.anonId);
      const saved = await persistPosts();
      res.json({ ok: true, liked: i < 0, likeCount: p.likes.length, persisted: saved.persisted, error: saved.error || null });
    });
    app.post('/api/m26/posts/:id/comment', anonMiddleware, requireVerified, async (req, res) => {
      if (rateLimited('comment:' + req.anonId, 30, 3600 * 1000)) return res.status(429).json({ ok: false, error: '评论太频繁，稍后再试' });
      const p = findPost(req.params.id);
      if (!p) return res.status(404).json({ ok: false, error: '动态不存在' });
      const text = str(req.body && req.body.text, 300);
      if (!text) return res.status(400).json({ ok: false, error: '评论不能为空' });
      const comment = { id: crypto.randomBytes(6).toString('hex'), anonId: req.anonId, nick: ensureNick(req.anonId), badges: badgeOf(req.anonId), text, at: now() };
      p.comments = Array.isArray(p.comments) ? p.comments : [];
      p.comments.push(comment);
      if (p.comments.length > 200) p.comments = p.comments.slice(-200);
      const saved = await persistPosts();
      res.json({ ok: true, comment: { id: comment.id, nick: profileOf(req.anonId).nickname, nickname: profileOf(req.anonId).nickname, avatarChar: profileOf(req.anonId).avatarChar, avatarColor: profileOf(req.anonId).avatarColor, avatarIcon: profileOf(req.anonId).avatarIcon, avatarUrl: profileOf(req.anonId).avatarUrl||null, displayId: profileOf(req.anonId).displayId, badges: comment.badges, text, at: comment.at, mine: true },
        commentCount: p.comments.length, persisted: saved.persisted, error: saved.error || null });
    });
    app.post('/api/m26/posts/:id/report', anonMiddleware, requireVerified, async (req, res) => {
      const p = findPost(req.params.id);
      if (!p) return res.status(404).json({ ok: false, error: '动态不存在' });
      if (p.anonId === req.anonId) return res.status(400).json({ ok: false, error: '不能举报自己的动态' });
      p.reports = Array.isArray(p.reports) ? p.reports : [];
      const dup = p.reports.some((r) => r.anonId === req.anonId);
      if (!dup) p.reports.push({ anonId: req.anonId, reason: str(req.body && req.body.reason, 100) || 'other', at: now() });
      if (p.reports.length >= 3) p.hidden = true; // 3 人举报先隐藏等管理员看，不直接删
      const saved = await persistPosts();
      res.json({ ok: true, duplicate: dup, hidden: !!p.hidden, persisted: saved.persisted, error: saved.error || null });
    });

    // ---------- master34 关注 / 搜索 / 好友申请 ----------
    app.post('/api/m26/follow', anonMiddleware, requireVerified, async (req,res)=>{
      const target=resolvePublicId(req.body&&(req.body.publicId||req.body.displayId));
      if(!target) return res.status(404).json({ok:false,error:'没找到她'});
      if(target===req.anonId) return res.status(400).json({ok:false,error:'不能关注自己'});
      const m=ensureM26(req.anonId); const i=m.following.indexOf(target);
      if(i>=0)m.following.splice(i,1); else m.following.push(target);
      const saved=await persistM26(req.anonId,{forceCloud:true});
      res.json({ok:true,following:i<0,followerCount:followerCount(target),persisted:saved.persisted,error:saved.error||null});
    });
    app.get('/api/m26/user/:publicId', anonMiddleware, requireVerified, async (req,res)=>{
      const target=resolvePublicId(req.params.publicId);
      if(!target||(verifications[target]&&verifications[target].banned)) return res.status(404).json({ok:false,error:'没找到她'});
      await refreshPosts(false);
      const herPosts=posts.filter(p=>p.anonId===target&&!p.deleted&&!p.hidden).slice(0,30).map(p=>publicPost(p,req.anonId));
      res.json({ok:true,user:userCard(target,req.anonId),posts:herPosts});
    });
    app.get('/api/m26/search', anonMiddleware, requireVerified, (req,res)=>{
      const q=str(req.query&&req.query.q,30).replace(/^#/,'');
      if(!q) return res.json({ok:true,users:[]});
      const out=[];
      for(const id of Object.keys(verifications)){
        if(id===req.anonId) continue; const v=verifications[id]; if(!v||v.banned||!isVerified(id)) continue;
        const prof=profileOf(id);
        if(prof.nickname.includes(q)||String(prof.publicId)===q||prof.displayId==='#'+q) out.push(userCard(id,req.anonId));
        if(out.length>=20) break;
      }
      res.json({ok:true,users:out});
    });
    app.post('/api/m26/friend/request', anonMiddleware, requireVerified, async (req,res)=>{
      let target=resolvePublicId(req.body&&(req.body.publicId||req.body.displayId));
      const peer=str(req.body&&req.body.peerAnonId,128);
      if(!target&&peer&&verifications[peer]) target=peer; // 遇见过列表已有 peerAnonId
      if(!target) return res.status(404).json({ok:false,error:'没找到她'});
      if(target===req.anonId) return res.status(400).json({ok:false,error:'不能加自己'});
      const meV=getOrCreate(req.anonId), herV=getOrCreate(target);
      if((meV.friends||[]).some(x=>x.anonId===target)) return res.json({ok:true,alreadyFriend:true,message:'你们已经是好友了'});
      // 对方已向我申请 -> 直接互加
      const myM=ensureM26(req.anonId);
      if((myM.friendRequests||[]).some(r=>r.fromAnonId===target)){
        myM.friendRequests=myM.friendRequests.filter(r=>r.fromAnonId!==target);
        meV.friends=meV.friends||[]; herV.friends=herV.friends||[];
        if(!meV.friends.some(x=>x.anonId===target))meV.friends.push({anonId:target,nickname:profileOf(target).nickname,at:now()});
        if(!herV.friends.some(x=>x.anonId===req.anonId))herV.friends.push({anonId:req.anonId,nickname:profileOf(req.anonId).nickname,at:now()});
        await persistM26(req.anonId,{forceCloud:true}); try{await saveState()}catch(_){}
        onlineSockets(target).forEach(s=>{try{s.emit('friend_added',{nickname:profileOf(req.anonId).nickname,profile:profileOf(req.anonId)})}catch(_){}});
        return res.json({ok:true,accepted:true,message:'已互加好友'});
      }
      const herM=ensureM26(target);
      if(!(herM.friendRequests||[]).some(r=>r.fromAnonId===req.anonId)) herM.friendRequests.push({fromAnonId:req.anonId,at:now()});
      const saved=await persistM26(target,{forceCloud:true}); try{await saveState()}catch(_){}
      onlineSockets(target).forEach(s=>{try{s.emit('friend_request',{profile:profileOf(req.anonId)})}catch(_){}});
      res.json({ok:true,sent:true,message:'好友申请已发出，等她同意',persisted:saved.persisted,error:saved.error||null});
    });
    app.get('/api/m26/friend/requests', anonMiddleware, requireVerified, (req,res)=>{
      const m=ensureM26(req.anonId);
      const list=(m.friendRequests||[]).filter(r=>verifications[r.fromAnonId]&&!verifications[r.fromAnonId].banned)
        .map(r=>({...userCard(r.fromAnonId,req.anonId),at:r.at}));
      res.json({ok:true,requests:list});
    });
    app.post('/api/m26/friend/respond', anonMiddleware, requireVerified, async (req,res)=>{
      const from=resolvePublicId(req.body&&(req.body.publicId||req.body.displayId));
      const accept=!!(req.body&&req.body.accept);
      const m=ensureM26(req.anonId);
      if(!from||!(m.friendRequests||[]).some(r=>r.fromAnonId===from)) return res.status(404).json({ok:false,error:'申请不存在了'});
      m.friendRequests=m.friendRequests.filter(r=>r.fromAnonId!==from);
      if(accept){
        const meV=getOrCreate(req.anonId), herV=getOrCreate(from);
        meV.friends=meV.friends||[]; herV.friends=herV.friends||[];
        if(!meV.friends.some(x=>x.anonId===from))meV.friends.push({anonId:from,nickname:profileOf(from).nickname,at:now()});
        if(!herV.friends.some(x=>x.anonId===req.anonId))herV.friends.push({anonId:req.anonId,nickname:profileOf(req.anonId).nickname,at:now()});
        onlineSockets(from).forEach(s=>{try{s.emit('friend_added',{nickname:profileOf(req.anonId).nickname,profile:profileOf(req.anonId)})}catch(_){}});
      }
      await persistM26(req.anonId,{forceCloud:true}); try{await saveState()}catch(_){}
      res.json({ok:true,accepted:accept});
    });

    // ---------- 管理员 ----------
    app.get('/api/admin/m26', adminAuth, async (req, res) => {
      await refreshPosts(false);
      const applications = [];
      for (const [anonId, v] of Object.entries(verifications)) {
        const m = v && isObj(v.m26) ? v.m26 : null;
        if (!m) continue;
        const vg = isObj(m.verifiedGirl) ? m.verifiedGirl : { status: 'none' };
        const st = isObj(m.streamer) ? m.streamer : { status: 'none' };
        if (vg.status === 'none' && st.status === 'none' && !(m.profile && m.profile.avatarUrl)) continue;
        applications.push({
          anonId, nick: profileOf(anonId).nickname, nickname: profileOf(anonId).nickname, profile: profileOf(anonId), banned: !!v.banned, xUsername: v.xUsername || null, hasX: !!v.xUserId,
          verifiedGirl: vg, streamer: st, badges: badgeOf(anonId),
          hasRecovery: !!m.recoveryHash, syncEnabled: !!(m.sync && m.sync.enabled),
        });
      }
      applications.sort((a, b) => Math.max(b.verifiedGirl.appliedAt || 0, b.streamer.appliedAt || 0) - Math.max(a.verifiedGirl.appliedAt || 0, a.streamer.appliedAt || 0));
      res.json({
        ok: true,
        cloud: { enabled: cloudEnabled(), postsLoadError },
        counts: {
          pendingVerified: applications.filter((a) => a.verifiedGirl.status === 'pending').length,
          pendingStreamer: applications.filter((a) => a.streamer.status === 'pending').length,
          posts: posts.filter((p) => !p.deleted).length,
          reportedPosts: posts.filter((p) => !p.deleted && (p.reports || []).length > 0).length,
        },
        applications,
        posts: posts.slice(0, 200).map((p) => ({ ...p, badges: badgeOf(p.anonId), authorBanned: !!(verifications[p.anonId] && verifications[p.anonId].banned) })),
      });
    });

    app.post('/api/admin/m26/review', adminAuth, async (req, res) => {
      const anonId = str(req.body && req.body.anonId, 128);
      const type = str(req.body && req.body.type, 20);
      const approve = !!(req.body && req.body.approve);
      if (!anonId || !verifications[anonId]) return res.status(404).json({ ok: false, error: '用户不存在' });
      if (!['verified', 'streamer'].includes(type)) return res.status(400).json({ ok: false, error: 'type 只能是 verified 或 streamer' });
      const m = ensureM26(anonId);
      const key = type === 'verified' ? 'verifiedGirl' : 'streamer';
      m[key] = { ...m[key], status: approve ? 'approved' : 'rejected', reviewedAt: now(), note: str(req.body && req.body.note, 200) || m[key].note || null };
      const saved = await persistM26(anonId, { forceCloud: true });
      for (const s of onlineSockets(anonId)) { try { s.emit('m26_badge_update', { badges: badgeOf(anonId) }); } catch (_) {} }
      res.json({ ok: true, anonId, type, status: m[key].status, badges: badgeOf(anonId), persisted: saved.persisted, error: saved.error || null });
    });

    app.post('/api/admin/m26/avatar-delete', adminAuth, async (req, res) => {
      const anonId = str(req.body && req.body.anonId, 128);
      if (!anonId || !verifications[anonId]) return res.status(404).json({ ok:false, error:'用户不存在' });
      const p = ensureProfile(anonId); p.avatarUrl = null; p.updatedAt = now();
      const saved = await persistM26(anonId, { forceCloud:true });
      res.json({ ok:true, anonId, persisted:saved.persisted, error:saved.error||null });
    });
    app.post('/api/admin/m26/post-delete', adminAuth, async (req, res) => {
      const id = str(req.body && (req.body.id || req.body.postId), 64);
      const p = posts.find((x) => x.id === id);
      if (!p) return res.status(404).json({ ok: false, error: '动态不存在' });
      p.deleted = true; p.deletedAt = now();
      const saved = await persistPosts();
      res.json({ ok: true, id, deleted: true, persisted: saved.persisted, error: saved.error || null,
        warning: saved.persisted ? null : '已在本服务器删除，但没同步到云端，重启后可能恢复，请再删一次' });
    });
  }

  // ---------- 遇见过 ----------
  function recordEncounter(aAnon, bAnon, aNick, bNick, opts) {
    if (!aAnon || !bAnon || aAnon === bAnon) return false;
    const topic = opts && opts.topic ? str(opts.topic, 30) : null;
    const add = (me, peer, peerNick) => {
      const m = ensureM26(me);
      const cur = m.encounters.find((e) => e.peerAnonId === peer);
      if (cur) { cur.nick = peerNick || cur.nick; cur.at = now(); cur.count = (cur.count || 1) + 1; if (topic) cur.topic = topic; }
      else m.encounters.unshift({ peerAnonId: peer, nick: peerNick || '她', topic, at: now(), count: 1 });
      m.encounters.sort((x, y) => (y.at || 0) - (x.at || 0));
      m.encounters = m.encounters.slice(0, MAX_ENCOUNTERS);
      m.updatedAt = now();
    };
    add(aAnon, bAnon, profileOf(bAnon,bNick).nickname);
    add(bAnon, aAnon, profileOf(aAnon,aNick).nickname);
    Promise.resolve().then(() => saveState()).catch(() => {});
    return true;
  }

  // ---------- 旁观 ----------
  const spectators = new Map(); // roomId -> Set<socketId>
  const socketSpectating = new Map(); // socketId -> roomId
  function roomIdOf(room) {
    if (!room) return null;
    if (room.roomId || room.id) return room.roomId || room.id;
    for (const [rid, r] of rooms) if (r === room) return rid;
    return null;
  }
  function ensureSpectateAllow(room) {
    if (!isObj(room.spectateAllow)) room.spectateAllow = { a: false, b: false };
    return room.spectateAllow;
  }
  function isPublicSpectate(room) {
    const a = ensureSpectateAllow(room);
    return !!(a.a && a.b && !room.friendRoom);
  }
  function spectatorCount(roomId) { const s = spectators.get(roomId); return s ? s.size : 0; }
  function emitToSocket(sid, event, payload) {
    const s = io && io.sockets && io.sockets.sockets.get(sid);
    if (s) { try { s.emit(event, payload); } catch (_) {} }
    return !!s;
  }
  function notifySpectateState(roomId, room) {
    const allow=ensureSpectateAllow(room), open=isPublicSpectate(room), spectatorsN=spectatorCount(roomId);
    emitToSocket(room.a,'spectate26_state',{roomId,allow:!!allow.a,open,spectators:spectatorsN});
    emitToSocket(room.b,'spectate26_state',{roomId,allow:!!allow.b,open,spectators:spectatorsN});
    return {roomId,allow:allow,open,public:open,spectators:spectatorsN};
  }
  function closeSpectate(roomId, reason) {
    const set = spectators.get(roomId);
    if (set) for (const sid of [...set]) { emitToSocket(sid, 'spectate26_ended', { roomId, reason: reason || 'closed' }); socketSpectating.delete(sid); }
    spectators.delete(roomId);
  }
  function leaveSpectate(socket, notify) {
    const roomId = socketSpectating.get(socket.id);
    if (!roomId) return null;
    socketSpectating.delete(socket.id);
    const set = spectators.get(roomId);
    if (set) { set.delete(socket.id); if (!set.size) spectators.delete(roomId); }
    const room = rooms.get(roomId);
    if (room && notify !== false) notifySpectateState(roomId, room);
    return roomId;
  }
  function spectateRoomView(roomId, room) {
    return {
      roomId, topic: room.topic || null, aTopic: room.aTopic || null, bTopic: room.bTopic || null,
      aNick: profileOf(room.aAnon,room.aNick).nickname, bNick: profileOf(room.bAnon,room.bNick).nickname, aProfile:profileOf(room.aAnon,room.aNick), bProfile:profileOf(room.bAnon,room.bNick), a: profileOf(room.aAnon,room.aNick).nickname, b: profileOf(room.bAnon,room.bNick).nickname, title:profileOf(room.aAnon,room.aNick).nickname+' × '+profileOf(room.bAnon,room.bNick).nickname, mood: room.topic||'暧昧拉扯', startedAt: room.createdAt||null,
      badges: { a: badgeOf(room.aAnon), b: badgeOf(room.bAnon) },
      spectators: spectatorCount(roomId), createdAt: room.createdAt || null,
      durationMs: room.createdAt ? now() - room.createdAt : null,
    };
  }
  function onChatMessage(room, senderSocket, text, kind) {
    kind = kind || 'text';
    if (!['text', 'game'].includes(kind)) return false; // 照片/视频/语音/操控绝不转发给旁观者
    const roomId = roomIdOf(room);
    if (!roomId || !rooms.has(roomId) || !isPublicSpectate(room)) return false;
    const set = spectators.get(roomId);
    if (!set || !set.size) return false;
    const isA = senderSocket && room.a === senderSocket.id;
    const nick = kind === 'game' ? '小游戏' : profileOf(isA?room.aAnon:room.bAnon,isA?room.aNick:room.bNick).nickname;
    const payload = {
      roomId, kind, type: kind, nick, nickname: nick, text: str(text, 1000), at: now(),
      badges: kind === 'game' ? { verifiedGirl: false, streamer: false } : badgeOf(isA ? room.aAnon : room.bAnon), avatarChar: kind==='game'?'游':profileOf(isA?room.aAnon:room.bAnon).avatarChar, avatarColor: profileOf(isA?room.aAnon:room.bAnon).avatarColor, avatarIcon: profileOf(isA?room.aAnon:room.bAnon).avatarIcon, avatarUrl: profileOf(isA?room.aAnon:room.bAnon).avatarUrl||null, displayId: profileOf(isA?room.aAnon:room.bAnon).displayId,
    };
    if (!payload.text) return false;
    for (const sid of [...set]) emitToSocket(sid, 'spectate26_message', payload);
    return true;
  }
  function onGameResult(room, text) { return onChatMessage(room, null, text, 'game'); }

  // ---------- 用户语音房（姐妹自己开） ----------
  const voiceRoomsMeta = new Map(); // roomId -> meta（含 members Map，序列化时剔除）
  function voiceRoomView(meta) {
    const members = [...meta.members.entries()].map(([id, m]) => { const pp=profileOf(m.anonId,m.nick); return {
      id, nick: pp.nickname, nickname: pp.nickname, avatarChar:pp.avatarChar, avatarColor:pp.avatarColor, avatarIcon: pp.avatarIcon, avatarUrl: pp.avatarUrl||null, displayId:pp.displayId, onMic: !!m.onMic, muted: !!m.muted, badges: pp.badges, isHost: m.anonId === meta.hostAnon,
    }; });
    return {
      id: meta.id, title: meta.title, topic: meta.topic, hostNick: meta.hostNick,
      hostNickname: profileOf(meta.hostAnon,meta.hostNick).nickname, hostProfile: profileOf(meta.hostAnon,meta.hostNick), hostBadges: badgeOf(meta.hostAnon), allowListen: meta.allowListen, micApproval: meta.micApproval,
      max: meta.max, micMax: Math.min(4, meta.max), createdAt: meta.createdAt,
      count: members.length, micCount: members.filter((m) => m.onMic).length, members,
      // inviteCode 只回给房主（见 create/join 的单独字段），列表不暴露
    };
  }
  function broadcastVoice26(meta) {
    const view = voiceRoomView(meta);
    for (const sid of meta.members.keys()) emitToSocket(sid, 'voice26_members', { room: view });
    try { broadcastModeCounts(); } catch (_) {}
  }
  function closeVoice26(meta, reason) {
    clearTimeout(meta.hostGraceTimer);
    for (const sid of [...meta.members.keys()]) emitToSocket(sid, 'voice26_closed', { roomId: meta.id, reason: reason || 'closed' });
    voiceRoomsMeta.delete(meta.id);
    try { broadcastModeCounts(); } catch (_) {}
  }
  function leaveVoice26(socket, opts) {
    opts = opts || {};
    for (const meta of [...voiceRoomsMeta.values()]) {
      if (!meta.members.has(socket.id)) continue;
      const me = meta.members.get(socket.id);
      meta.members.delete(socket.id);
      if (me.anonId === meta.hostAnon && !opts.disconnect) { closeVoice26(meta, 'host_closed'); return meta.id; }
      if (me.anonId === meta.hostAnon && opts.disconnect) {
        // 房主断线先保留 90 秒等重连（同 anonId 重新 join 即恢复房主），超时关房
        clearTimeout(meta.hostGraceTimer);
        meta.hostGraceTimer = setTimeout(() => { if (voiceRoomsMeta.has(meta.id)) closeVoice26(meta, 'host_left'); }, 90000);
        if (meta.hostGraceTimer.unref) meta.hostGraceTimer.unref();
      }
      if (!meta.members.size && me.anonId !== meta.hostAnon) voiceRoomsMeta.delete(meta.id);
      else broadcastVoice26(meta);
      return meta.id;
    }
    return null;
  }

  // ---------- Socket 注册（旁观 + 用户语音房；server 每连接调用一次） ----------
  function handleVoiceSocket(socket, helpers) {
    helpers = helpers || {};
    const ackOf = (ack) => (typeof ack === 'function' ? ack : () => {});
    const myAnon = () => socketToAnon.get(socket.id) || helpers.anonId || null;
    const gate = (ack) => {
      const anonId = myAnon();
      const v = anonId && verifications[anonId];
      if (v && v.banned) { ackOf(ack)({ ok: false, banned: true, message: v.bannedReason || '你已被封禁' }); return null; }
      if (!anonId || !isVerified(anonId)) { ackOf(ack)({ ok: false, gate: true, message: '通过验证后才能使用' }); return null; }
      return anonId;
    };

    // 旁观列表：只列双方都同意的非好友房
    socket.on('spectate26_list', (data, ack) => {
      if (!gate(ack)) return;
      const list = [];
      for (const [roomId, room] of rooms) {
        if (!isPublicSpectate(room)) continue;
        if (room.a === socket.id || room.b === socket.id) continue;
        const va = verifications[room.aAnon], vb = verifications[room.bAnon];
        if ((va && va.banned) || (vb && vb.banned)) continue;
        list.push(spectateRoomView(roomId, room));
      }
      ackOf(ack)({ ok: true, rooms: list });
    });
    socket.on('spectate26_toggle', (data, ack) => {
      if (!gate(ack)) return;
      const roomId = socketToRoom.get(socket.id);
      const room = roomId && rooms.get(roomId);
      if (!room) return ackOf(ack)({ ok: false, message: '不在聊天中' });
      if (room.friendRoom) return ackOf(ack)({ ok: false, message: '好友私聊不开放旁观' });
      const side = room.a === socket.id ? 'a' : (room.b === socket.id ? 'b' : null);
      if (!side) return ackOf(ack)({ ok: false, message: '不在这间房里' });
      const wasPublic = isPublicSpectate(room);
      ensureSpectateAllow(room)[side] = !!(data && data.allow);
      const isPublic = isPublicSpectate(room);
      if (wasPublic && !isPublic) closeSpectate(roomId, 'closed'); // 任一方关开关，旁观者立刻移出
      const payload = notifySpectateState(roomId, room);
      ackOf(ack)({ ok: true, allow: !!(data&&data.allow), open: payload.open, spectators: payload.spectators });
    });
    socket.on('spectate26_join', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      const roomId = str(data && data.roomId, 64);
      const room = rooms.get(roomId);
      if (!room || !isPublicSpectate(room)) return ackOf(ack)({ ok: false, message: '这间房没有开放旁观' });
      if (room.a === socket.id || room.b === socket.id) return ackOf(ack)({ ok: false, message: '你就是当事人' });
      leaveSpectate(socket);
      if (!spectators.has(roomId)) spectators.set(roomId, new Set());
      spectators.get(roomId).add(socket.id);
      socketSpectating.set(socket.id, roomId);
      const history = (room.transcript || []).slice(-50).map((l) => { const pp=profileOf(l.who,l.nick); return { kind:'text',type:'text',nick:pp.nickname,nickname:pp.nickname,avatarChar:pp.avatarChar,avatarColor:pp.avatarColor, avatarIcon: pp.avatarIcon, avatarUrl: pp.avatarUrl||null,displayId:pp.displayId,badges:pp.badges,text:str(l.text,1000),at:l.at||null }; });
      notifySpectateState(roomId, room);
      ackOf(ack)({ ok: true, roomId, room: spectateRoomView(roomId, room), title: spectateRoomView(roomId,room).title, badges: spectateRoomView(roomId,room).badges, history });
    });
    socket.on('spectate26_leave', (data, ack) => {
      const roomId = leaveSpectate(socket);
      ackOf(ack)({ ok: true, roomId });
    });
    socket.on('spectate26_danmu', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      const roomId = socketSpectating.get(socket.id);
      const room = roomId && rooms.get(roomId);
      if (!room || !isPublicSpectate(room)) {
        if (roomId) { leaveSpectate(socket, false); socket.emit('spectate26_ended', { roomId, reason: 'closed' }); }
        return ackOf(ack)({ ok: false, message: '旁观已关闭' });
      }
      if (rateLimited('danmaku:' + socket.id, 1, 2000)) return ackOf(ack)({ ok: false, message: '弹幕发太快了' });
      const cheer = !!(data && (data.cheer || data.kind === 'cheer'));
      const text = str(data && data.text, 60) || (cheer ? '👏 喝彩' : '');
      if (!text) return ackOf(ack)({ ok: false, message: '弹幕不能为空' });
      const pp=profileOf(anonId); const payload = { roomId, text, cheer, nick: pp.nickname, nickname:pp.nickname, avatarChar:pp.avatarChar, avatarColor:pp.avatarColor, avatarIcon: pp.avatarIcon, avatarUrl: pp.avatarUrl||null, displayId:pp.displayId, badges: pp.badges, at: now() };
      // 弹幕只给旁观者和双方当事人，不进聊天记录、不能私聊当事人
      const set = spectators.get(roomId) || new Set();
      for (const sid of [...set]) emitToSocket(sid, 'spectate26_danmu', payload);
      emitToSocket(room.a, 'spectate26_danmu', payload);
      emitToSocket(room.b, 'spectate26_danmu', payload);
      ackOf(ack)({ ok: true });
    });

    socket.on('spectate26_cheer', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      const roomId = socketSpectating.get(socket.id); const room = roomId && rooms.get(roomId);
      if (!room || !isPublicSpectate(room)) return ackOf(ack)({ok:false,message:'旁观已关闭'});
      const emoji = str(data && data.emoji, 8) || '👏';
      const pp=profileOf(anonId); const payload={roomId,emoji,nickname:pp.nickname,avatarChar:pp.avatarChar,avatarColor:pp.avatarColor, avatarIcon: pp.avatarIcon, avatarUrl: pp.avatarUrl||null,displayId:pp.displayId,badges:pp.badges,text:emoji+' 喝彩',at:now()};
      const set=spectators.get(roomId)||new Set();
      for(const sid of [...set]) if(sid!==socket.id) emitToSocket(sid,'spectate26_cheer',payload);
      emitToSocket(room.a,'spectate26_cheer',payload); emitToSocket(room.b,'spectate26_cheer',payload);
      ackOf(ack)({ok:true});
    });
    socket.on('spectate26_report', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      const room = rooms.get(str(data&&data.roomId,64));
      if(!room) return ackOf(ack)({ok:false,message:'对局已结束'});
      for(const targetAnon of [room.aAnon,room.bAnon]){ if(!targetAnon||targetAnon===anonId)continue; const v=getOrCreate(targetAnon); v.reportsFrom=v.reportsFrom||[];
        if(!v.reportsFrom.some(x=>x.by===anonId&&now()-x.at<30*60*1000)){v.reports=(v.reports||0)+1;v.reportsFrom.push({by:anonId,at:now(),reason:'spectate_'+str(data&&data.reason,30)});} }
      saveState(); ackOf(ack)({ok:true});
    });
    // 用户语音房由 server.js 实现（与固定房共用 WebRTC 信令），此处不重复注册
    if (ctx.enableVoice26) {
    socket.on('voice26_create', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      if ([...voiceRoomsMeta.values()].some((m) => m.hostAnon === anonId)) return ackOf(ack)({ ok: false, message: '你已经开了一间房，先关掉再开' });
      if (voiceRoomsMeta.size >= 50) return ackOf(ack)({ ok: false, message: '房间太多了，稍后再开' });
      const max = [2, 4, 8].includes(Number(data && data.max)) ? Number(data.max) : 4;
      const topic = VOICE_TOPICS.includes(data && data.topic) ? data.topic : '暧昧拉扯';
      const meta = {
        id: 'v26-' + crypto.randomBytes(6).toString('hex'),
        title: str(data && data.title, 40) || '深夜悄悄话', topic,
        hostAnon: anonId, hostNick: ensureNick(anonId),
        allowListen: !(data && data.allowListen === false),
        micApproval: !(data && data.micApproval === false),
        max, createdAt: now(), inviteCode: crypto.randomBytes(6).toString('hex'),
        members: new Map(), hostGraceTimer: null,
      };
      leaveVoice26(socket);
      meta.members.set(socket.id, { anonId, nick: meta.hostNick, onMic: false, muted: false }); // 默认闭麦
      voiceRoomsMeta.set(meta.id, meta);
      broadcastVoice26(meta);
      ackOf(ack)({ ok: true, room: voiceRoomView(meta), inviteCode: meta.inviteCode, myId: socket.id });
    });
    socket.on('voice26_list', (data, ack) => {
      if (!gate(ack)) return;
      const list = [...voiceRoomsMeta.values()].map(voiceRoomView)
        .sort((a, b) => (Number(b.hostBadges.streamer) - Number(a.hostBadges.streamer)) || (b.count - a.count)); // 主播房优先展示
      ackOf(ack)({ ok: true, rooms: list });
    });
    socket.on('voice26_join', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      const meta = voiceRoomsMeta.get(str(data && data.roomId, 64))
        || [...voiceRoomsMeta.values()].find((m) => data && data.inviteCode && m.inviteCode === data.inviteCode);
      if (!meta) return ackOf(ack)({ ok: false, message: '房间不存在或已关闭' });
      const isHost = anonId === meta.hostAnon;
      const invited = !!(data && data.inviteCode && data.inviteCode === meta.inviteCode);
      if (!meta.allowListen && !isHost && !invited) return ackOf(ack)({ ok: false, message: '这间房不开放旁听，需要房主邀请' });
      const already = [...meta.members.values()].some((m) => m.anonId === anonId);
      if (!already && meta.members.size >= meta.max) return ackOf(ack)({ ok: false, message: '房间满了（最多' + meta.max + '人）' });
      leaveVoice26(socket);
      clearTimeout(meta.hostGraceTimer);
      meta.members.set(socket.id, { anonId, nick: ensureNick(anonId), onMic: false, muted: false });
      broadcastVoice26(meta);
      ackOf(ack)({ ok: true, room: voiceRoomView(meta), myId: socket.id, isHost, inviteCode: isHost ? meta.inviteCode : undefined });
    });
    socket.on('voice26_leave', (data, ack) => { ackOf(ack)({ ok: true, roomId: leaveVoice26(socket) }); });
    socket.on('voice26_apply_mic', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      for (const meta of voiceRoomsMeta.values()) {
        const me = meta.members.get(socket.id);
        if (!me) continue;
        if (me.onMic) return ackOf(ack)({ ok: true, onMic: true });
        const micCount = [...meta.members.values()].filter((m) => m.onMic).length;
        if (micCount >= Math.min(4, meta.max)) return ackOf(ack)({ ok: false, message: '麦上满了，先旁听一会儿' });
        if (!meta.micApproval || anonId === meta.hostAnon) {
          me.onMic = true; me.muted = false; broadcastVoice26(meta);
          return ackOf(ack)({ ok: true, onMic: true, approved: true });
        }
        me.appliedAt = now();
        for (const [sid, m] of meta.members) if (m.anonId === meta.hostAnon) emitToSocket(sid, 'voice26_mic_apply', { roomId: meta.id, socketId: socket.id, nick: me.nick, badges: badgeOf(anonId) });
        return ackOf(ack)({ ok: true, pending: true, message: '已申请，等房主同意' });
      }
      ackOf(ack)({ ok: false, message: '先进入语音房' });
    });
    socket.on('voice26_mic_decide', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      for (const meta of voiceRoomsMeta.values()) {
        if (meta.hostAnon !== anonId || !meta.members.has(socket.id)) continue;
        const target = meta.members.get(str(data && data.socketId, 64));
        if (!target) return ackOf(ack)({ ok: false, message: '她不在房里' });
        if (data && data.approve) {
          const micCount = [...meta.members.values()].filter((m) => m.onMic).length;
          if (!target.onMic && micCount >= Math.min(4, meta.max)) return ackOf(ack)({ ok: false, message: '麦上满了' });
          target.onMic = true; target.muted = false;
        }
        target.appliedAt = null;
        emitToSocket(str(data && data.socketId, 64), 'voice26_mic_decided', { roomId: meta.id, approve: !!(data && data.approve) });
        broadcastVoice26(meta);
        return ackOf(ack)({ ok: true });
      }
      ackOf(ack)({ ok: false, message: '只有房主能同意上麦' });
    });
    socket.on('voice26_mic', (data, ack) => {
      if (!gate(ack)) return;
      for (const meta of voiceRoomsMeta.values()) {
        const me = meta.members.get(socket.id);
        if (!me) continue;
        if (!me.onMic) return ackOf(ack)({ ok: false, message: '先申请上麦' });
        if (data && data.muted !== undefined) me.muted = !!data.muted;
        else if (data && data.on === false) { me.onMic = false; me.muted = false; }
        broadcastVoice26(meta);
        return ackOf(ack)({ ok: true, onMic: me.onMic, muted: me.muted });
      }
      ackOf(ack)({ ok: false, message: '先进入语音房' });
    });
    socket.on('voice26_toggle_listen', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      for (const meta of voiceRoomsMeta.values()) {
        if (meta.hostAnon !== anonId || !meta.members.has(socket.id)) continue;
        meta.allowListen = !!(data && data.allow);
        if (!meta.allowListen) {
          for (const [sid, m] of [...meta.members]) {
            if (m.anonId !== meta.hostAnon && !m.onMic) { emitToSocket(sid, 'voice26_closed', { roomId: meta.id, reason: 'listen_off' }); meta.members.delete(sid); }
          }
        }
        broadcastVoice26(meta);
        return ackOf(ack)({ ok: true, allowListen: meta.allowListen });
      }
      ackOf(ack)({ ok: false, message: '只有房主能改旁听开关' });
    });
    socket.on('voice26_close', (data, ack) => {
      const anonId = gate(ack); if (!anonId) return;
      for (const meta of [...voiceRoomsMeta.values()]) {
        if (meta.hostAnon === anonId && meta.members.has(socket.id)) { closeVoice26(meta, 'host_closed'); return ackOf(ack)({ ok: true }); }
      }
      ackOf(ack)({ ok: false, message: '只有房主能关房' });
    });
    socket.on('voice26_signal', (data) => {
      if (!data || !data.to) return;
      for (const meta of voiceRoomsMeta.values()) {
        if (meta.members.has(socket.id) && meta.members.has(data.to)) {
          emitToSocket(data.to, 'voice26_signal', { from: socket.id, data: data.data });
          return;
        }
      }
    });
    }
    socket.on('disconnect', () => {
      leaveSpectate(socket);
      leaveVoice26(socket, { disconnect: true });
    });
  }

  return {
    badgeOf,
    profileOf,
    rotateRandomNick,
    ensureProfile,
    publicIdOf,
    onChatMessage,
    onGameResult,
    recordEncounter,
    voiceRoomsMeta,
    handleVoiceSocket,
    // 额外（server 可选钩子）
    handleSocket: handleVoiceSocket,
    closeSpectate,
    ready,
  };
}

module.exports = { init };
module.exports.init = init;

/**
 * server 配合钩子（精确）：
 * 1) const features26 = require('./features26').init({app,io,verifications,getOrCreate,saveState,persist,adminAuth,anonMiddleware,rooms,socketToRoom,socketToAnon,onlineSockets,randomNickname,broadcastModeCounts});
 *    必须在 express.json 之后、listen 之前；verifications 必须是同一对象引用（云同步 mergeVerifications 是原地合并，没问题；
 *    若 server 重新赋值 verifications = {...}，本模块会拿到旧引用——现 server 只在 loadState 赋值一次且在 init 前即可）。
 * 2) io.on('connection') 内每连接调用一次 features26.handleVoiceSocket(socket)（注册旁观+用户语音房事件，含 disconnect 清理）。
 * 3) chat_message 成功后：features26.onChatMessage(room, socket, text, 'text');
 *    chat_photo/chat_video/chat_voice/control_event 不要调用（或传 kind='photo' 等，本模块会拒绝转发）。
 * 4) game_answer 产生结果后：features26.onGameResult(room, verdictText)（只传可公开的结果文案，别传私密答案细节）。
 * 5) 匹配成功 tryMatch / 好友房创建后：features26.recordEncounter(room.aAnon, room.bAnon, room.aNick, room.bNick, {topic: room.topic});
 * 6) leaveRoom 销毁房间时：features26.closeSpectate(roomId, 'ended')（不调用也能靠 spectate_list/danmaku 自检，但旁观者会晚收到关闭通知）。
 * 7) matched/message/group/voice 成员等 payload 里给对方加 badges: features26.badgeOf(peerAnonId) 才能在聊天/群聊/好友/固定语音房显示牌子；
 *    本模块只保证动态/旁观/用户语音房/遇见过自带 badges。
 * 8) mergeRecord（saveState 云合并）目前不合并 m26：云端旧记录不会覆盖本地 m26（本地保留），但另一实例新写的 m26 靠
 *    zhimo:m26:hash 在启动/恢复码查找时合并；运行中跨实例实时同步 m26 需要 server 在 mergeRecord 里补 m26 合并（可选）。
 * 9) 同步开关：server 的 saveState 整表云写不受 sync 开关控制（verifications 整体照常上云）；本模块的 sync 只控制
 *    zhimo:m26:hash 备份与知情同意记录。若要严格“不开同步不上云”，需 server 改 saveState，超出本模块范围。
 */
