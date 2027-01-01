/* master26 前端新模块：动态 / 别人怎么遇到我（粉牌·蓝牌·恢复码·遇见过）/
   旁观对局 / 玩家开语音房 / 匹配前约定卡。
   注入式：只依赖现有 DOM id 与全局函数 getSocket()/show()/modal()（app.js 顶层函数声明），
   socket 本体是 app.js 的顶层 let，不在 window 上，一律经 window.getSocket() 取同一连接。
   API：GET /api/m26/me；POST /api/m26/recovery/generate|use|sync、/api/m26/apply、/api/m26/agreement；
        GET /api/m26/encounters；GET|POST /api/m26/posts，POST /api/m26/posts/:id/like|comment|report。
   socket（服务端实现）：voice26_list/create/join/leave/apply_mic/approve_mic/kick/close/toggle_listen，
        推送 voice26_list_update/voice26_members/voice26_mic_request/voice26_mic_approved/
        voice26_mic_rejected/voice26_kicked/voice26_closed；WebRTC 复用现有 voice_signal {to,data}/{from,data}。
        spectate26_list/join/leave/danmu/cheer/report/toggle，推送 spectate26_list_update/
        spectate26_message/spectate26_danmu/spectate26_cheer/spectate26_ended/spectate26_state。
   云保存失败（error/degraded）一律明示，不假装成功。 */
(function () {
  'use strict';
  if (window.__m26Loaded) return;
  window.__m26Loaded = true;

  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var el = function (tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  /* ---------- 徽章：window.zmBadges(badges) -> HTML 字符串（已转义，可直接 innerHTML） ----------
     接受：['verified','streamer'] / [{type:'verified',label:'…'}] / {verified:true,streamer:true,host:true} */
  var BADGE_DEF = {
    verified: ['pink', '已验证女生'], verifiedGirl: ['pink', '已验证女生'], pink: ['pink', '已验证女生'],
    streamer: ['blue', '认证主播 ✓'], blue: ['blue', '认证主播 ✓'],
    host: ['host', '房主']
  };
  window.zmBadges = function (badges) {
    var list = [];
    if (Array.isArray(badges)) list = badges;
    else if (badges && typeof badges === 'object') {
      Object.keys(badges).forEach(function (k) { if (badges[k]) list.push(k); });
    }
    list.sort(function(a,b){var ta=typeof a==='string'?a:(a&&(a.type||a.kind||a.id));var tb=typeof b==='string'?b:(b&&(b.type||b.kind||b.id));var rank=function(x){return (x==='verified'||x==='verifiedGirl'||x==='pink')?0:(x==='streamer'||x==='blue')?1:2};return rank(ta)-rank(tb)});
    var seen = {}, out = [];
    list.forEach(function (b) {
      var type = typeof b === 'string' ? b : (b && (b.type || b.kind || b.id));
      var def = BADGE_DEF[type];
      if (!def || seen[def[0] + def[1]]) return;
      seen[def[0] + def[1]] = 1;
      var label = (b && typeof b === 'object' && b.label) ? b.label : def[1];
      out.push('<span class="m26-badge ' + def[0] + '">' + esc(label) + '</span>');
    });
    return out.join(' ');
  };

  window.zmAvatar = function (o, cls) {
    o = o || {};
    var nick = o.nickname || o.nick || o.name || '茉莉';
    var ch = o.avatarIcon || (o.avatar && o.avatar.icon) || o.avatarChar || (o.avatar && o.avatar.char) || String(nick).charAt(0) || '茉';
    var col = o.avatarColor || (o.avatar && o.avatar.color) || '#e75480';
    var streamer = !!(o.badges && o.badges.streamer) || o.streamer === true;
    var url = o.avatarUrl || (o.avatar && o.avatar.url);
    if (url && /^data:image\//.test(url)) return '<span class="zm-av ' + (cls||'') + (streamer ? ' ring' : '') + '"><img src="' + esc(url) + '" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block"></span>';
    return '<span class="zm-av ' + (cls||'') + (streamer ? ' ring' : '') + '" style="background:' + esc(col) + '">' + esc(ch) + '</span>';
  };
  window.zmName = function (o) {
    o = o || {};
    var nick = o.nickname || o.nick || o.name || '茉莉';
    return esc(nick) + ' ' + window.zmBadges(o.badges) + (o.displayId ? ' <span class="m26-small">' + esc(o.displayId) + '</span>' : '');
  };
  /* ---------- toast / 错误明示 ---------- */
  var toastTimer = null;
  function toast(text, bad) {
    var t = $('m26Toast');
    if (!t) { t = el('div', 'm26-toast'); t.id = 'm26Toast'; document.body.append(t); }
    t.textContent = text;
    t.className = 'm26-toast on' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'm26-toast'; }, bad ? 5200 : 2800);
  }
  function showErr(boxId, err) {
    var box = $(boxId);
    var msg = (err && err.message) ? err.message : String(err || '出错了，请重试');
    if (box) { box.textContent = '⚠ ' + msg; box.className = 'm26-err on'; }
    toast(msg, true);
  }
  function clearErr(boxId) { var b = $(boxId); if (b) { b.textContent = ''; b.className = 'm26-err'; } }

  /* ---------- API：云失败 error/degraded 明示，绝不吞 ---------- */
  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (!r.ok || !d || d.ok === false) {
          var raw = (d && (d.error || d.message)) || ('请求失败（' + r.status + '），请重试');
          var cloud = (d && (d.degraded || d.cloudError)) || /cloud|upstash|云|quota|额度/i.test(String(raw));
          var e = new Error(cloud ? '云保存失败：' + raw + '（这次没存住，别当已生效）' : raw);
          e.status = r.status; e.data = d;
          throw e;
        }
        if (d.degraded) toast('⚠ 云保存不稳定：' + (d.error || d.message || '这次可能没存住，刷新后请核对'), true);
        return d;
      });
    }, function () { throw new Error('网络连不上，请检查连接后重试'); });
  }
  /* 路径兜底：主路径 404 时试备选路径（sync/apply 归属未定版时不至于整功能哑掉） */
  function apiAlt(paths, body) {
    var i = 0;
    var go = function () {
      return api(paths[i], { method: 'POST', body: body }).catch(function (e) {
        if (e.status === 404 && i + 1 < paths.length) { i++; return go(); }
        throw e;
      });
    };
    return go();
  }

  function copyText(text, okMsg) {
    var done = function () { toast(okMsg || '已复制'); };
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { toast('复制失败，请长按手动复制：' + text, true); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  }

  /* ---------- socket：经 getSocket() 取 app.js 的同一连接 ---------- */
  var sock = null, sockWired = false;
  function socket() {
    if (sock) return sock;
    if (typeof window.getSocket !== 'function') return null;
    try { sock = window.getSocket(); } catch (e) { sock = null; }
    if (sock && !sockWired) { sockWired = true; wireSocket(sock); }
    return sock;
  }
  function ensureConnected(cb) {
    var s = socket();
    if (!s) { cb(new Error('连接还没准备好，先通过验证进入指茉再试')); return; }
    if (s.connected) { cb(null, s); return; }
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; cb(new Error('连接超时，请检查网络后重试')); }
    }, 10000);
    s.once('connect', function () {
      if (!done) { done = true; clearTimeout(timer); cb(null, s); }
    });
    s.connect();
  }
  /* emit 带 ack + 超时；服务端回 {ok:false,error/message/degraded} 一律抛错明示 */
  function emitAck(event, payload) {
    return new Promise(function (resolve, reject) {
      ensureConnected(function (err, s) {
        if (err) { reject(err); return; }
        s.timeout(10000).emit(event, payload || {}, function (e, res) {
          if (e) { reject(new Error('服务端没回应（' + event + '），请稍后重试')); return; }
          if (!res || res.ok === false) {
            var raw = (res && (res.error || res.message)) || '操作失败，请重试';
            var cloud = res && (res.degraded || res.cloudError);
            reject(new Error(cloud ? '云保存失败：' + raw + '（没存住，别当已生效）' : raw));
            return;
          }
          resolve(res);
        });
      });
    });
  }
  function emitNoAck(event, payload) {
    var s = socket();
    if (s && s.connected) s.emit(event, payload || {});
  }

  /* ---------- 状态 ---------- */
  var me = null;                 // /api/m26/me
  var meLoaded = false;
  var feedState = { topic: '全部', verifiedOnly: false, followingOnly: false, posts: [] };
  var pendingPostImage = null;
  var spectate = { roomId: null, allow: false, count: 0 };
  var v26 = { room: null, myId: null, members: [], requests: [], onMic: false, muted: true,
              stream: null, peers: new Map(), pendingMic: false };
  var agreementBypass = false;
  var pendingInviteRoom = null;
  try {
    var q = new URLSearchParams(location.search);
    pendingInviteRoom = q.get('room26') || q.get('vroom26') || q.get('room') || null;
  } catch (e) {}

  var TOPICS = ['全部', '找搭子', '深夜树洞', '主播开播'];
  var MOODS = ['浅浅闲聊', '暧昧拉扯', '直接聊骚', '紫薇着急版'];

  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts);
    if (isNaN(d)) return String(ts);
    var now = new Date(), sameDay = d.toDateString() === now.toDateString();
    var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    if (sameDay) return '今天 ' + hm;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
  }
  function statusText(st, okLabel) {
    if (st === 'approved' || st === true) return okLabel;
    if (st === 'pending') return '审核中，等管理员看过';
    if (st === 'rejected') return '这次没通过，可以补资料再申请';
    return '还没申请';
  }
  function badgeStatus(obj, key) {
    if (!obj) return null;
    var alias = key === 'verified' ? 'verifiedGirl' : key;
    var v = obj[key] != null ? obj[key] : obj[alias];
    if (v == null && obj.m26) v = obj.m26[alias] != null ? obj.m26[alias] : obj.m26[key];
    if (v && typeof v === 'object') return v.status || (v.approved ? 'approved' : null);
    if (v === true) return 'approved';
    if (typeof v === 'string') return v;
    var arr = obj.badges;
    if (Array.isArray(arr) && arr.some(function (b) {
      return b === key || b === alias || (b && (b.type === key || b.type === alias));
    })) return 'approved';
    if (arr && typeof arr === 'object' && (arr[key] || arr[alias])) return 'approved';
    return null;
  }

  /* ================= 注入 ================= */
  var KNOWN_PAGES = ['setup', 'matching', 'chat', 'voiceRoom', 'pageGroup', 'pageVoice', 'pageFriend'];

  function openModal(id) { var m = $(id); if (m) m.classList.add('on'); }
  function closeModal(id) { var m = $(id); if (m) m.classList.remove('on'); }
  function modalHtml(id, inner) {
    return '<div class="m26-modal" id="' + id + '"><div class="m26-sheet">' + inner + '</div></div>';
  }
  function chipsHtml(group, items, selected, multi) {
    return '<div class="m26-chips" data-m26-chips="' + group + '"' + (multi ? ' data-multi="1"' : '') + '>' +
      items.map(function (t) {
        var on = Array.isArray(selected) ? selected.indexOf(t) >= 0 : selected === t;
        return '<button type="button" class="m26-chip' + (on ? ' on' : '') + '" data-val="' + esc(t) + '">' + esc(t) + '</button>';
      }).join('') + '</div>';
  }
  function chipValue(group) {
    var box = document.querySelector('[data-m26-chips="' + group + '"]');
    if (!box) return box && box.dataset.multi ? [] : '';
    var on = Array.prototype.slice.call(box.querySelectorAll('.m26-chip.on'))
      .map(function (c) { return c.dataset.val; });
    return box.dataset.multi ? on : (on[0] || '');
  }
  function setChips(group, selected) {
    var box = document.querySelector('[data-m26-chips="' + group + '"]');
    if (!box) return;
    box.querySelectorAll('.m26-chip').forEach(function (c) {
      var on = Array.isArray(selected) ? selected.indexOf(c.dataset.val) >= 0 : selected === c.dataset.val;
      c.classList.toggle('on', !!on);
    });
  }

  function injectModals() {
    if ($('m26Modals')) return;
    var wrap = el('div'); wrap.id = 'm26Modals';
    wrap.innerHTML =
      modalHtml('m26ProfileModal',
        '<h3>起个昵称，选个头像</h3><p class="m26-small">没改过名字，每次进站和匹配都是随机系统名；自己改过的名字固定不变，匹配多少次都不随机。头像照旧保留，不露推特号。</p>' +
        '<div class="m26-err" id="m26ProfileErr"></div>' +
        '<div id="m26ProfilePreview" title="点头像上传照片" style="text-align:center;font-size:20px;margin:10px;cursor:pointer"></div>' +
        '<label for="m26AvatarFile" style="display:block;text-align:center;background:#e75480;color:#fff;font-weight:700;font-size:17px;padding:14px;border-radius:999px;margin:8px 0;cursor:pointer">📷 上传自己的照片做头像</label>' +
        '<input type="file" id="m26AvatarFile" accept="image/*" style="display:none">' +
        '<button type="button" class="m26-btn ghost" id="m26AvatarClear" style="margin:0 0 8px">不用照片，用图案头像</button>' +
        '<input class="m26-input" id="m26ProfileNick" maxlength="16" placeholder="昵称，比如：小茉莉">' +
        '<p class="m26-q">选个图案</p><div class="m26-chips" data-m26-chips="profileIcon" id="m26ProfileIcons">' +
        ['🌸','🌙','⭐','🐱','🐰','🦋','💗','🍑','🍓','🌊','🔥','🍀'].map(function(c){return '<button type="button" class="m26-chip m26-icon-chip" data-val="'+c+'" aria-label="头像图案">'+c+'</button>'}).join('') + '</div>' +
        '<p class="m26-q">头像颜色</p><div class="m26-chips" data-m26-chips="profileColor" id="m26ProfileColors">' +
        ['#e75480','#f28bb0','#7c5cbf','#3d9be9','#2a9d8f','#e9a13b','#d6455b','#5b8e7d'].map(function(c){return '<button type="button" class="m26-chip m26-dot" data-val="'+c+'" aria-label="头像颜色" style="background:'+c+'"></button>'}).join('') + '</div>' +
        '<button class="m26-btn" id="m26ProfileGo">就用这个</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26ProfileModal">先跳过，用随机名字</button>') +
      /* 约定卡 */
      modalHtml('m26AgreeModal',
        '<h3>匹配前，先说好</h3>' +
        '<p class="m26-small">轻版约定：选好再匹配，开局给她看，不用反复解释。安全词一出口，对方就该停。</p>' +
        '<div class="m26-err" id="m26AgreeErr"></div>' +
        '<p class="m26-q">今晚想怎么玩</p>' + chipsHtml('agreePlay', ['慢慢聊', '暧昧拉扯', '直接一点'], '慢慢聊') +
        '<p class="m26-q">能接受到哪一步</p>' + chipsHtml('agreeAccept', ['只打字', '可以语音', '可以小游戏'], '只打字') +
        '<p class="m26-q">不要碰的（可多选）</p>' + chipsHtml('agreeAvoid', ['别问真名', '别发照片', '别催', '别提线下'], [], true) +
        '<input class="m26-input" id="m26SafeWord" maxlength="30" placeholder="安全词 / 雷区（选填，开局给她看）">' +
        '<button class="m26-btn" id="m26AgreeGo">就这样，开始匹配</button>' +
        '<button class="m26-btn ghost hidden" id="m26AgreeSkip">约定没存住，仍开始匹配</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26AgreeModal">先不匹配</button>') +
      /* 开房 */
      modalHtml('m26CreateModal',
        '<h3>我来开一间</h3><div class="m26-err" id="m26CreateErr"></div>' +
        '<input class="m26-input" id="m26RoomName" maxlength="20" placeholder="房名，比如：深夜悄悄话">' +
        '<p class="m26-q">氛围</p>' + chipsHtml('roomMood', MOODS, '暧昧拉扯') +
        '<p class="m26-q">人数上限</p>' + chipsHtml('roomCap', ['2人', '4人', '8人'], '4人') +
        '<div class="m26-row"><span>允许旁听<span class="m26-small">（关掉只有拿到链接的人能进）</span></span>' +
        '<button type="button" class="m26-switch on" id="m26OptListen" aria-label="允许旁听"></button></div>' +
        '<div class="m26-row"><span>上麦要我同意</span>' +
        '<button type="button" class="m26-switch on" id="m26OptApprove" aria-label="上麦要我同意"></button></div>' +
        '<button class="m26-btn" id="m26CreateGo">开房</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26CreateModal">再想想</button>') +
      /* 发帖 */
      modalHtml('m26PostModal',
        '<h3>发一条动态</h3><div class="m26-err" id="m26PostErr"></div>' +
        '<textarea class="m26-textarea" id="m26PostText" maxlength="500" placeholder="今晚想说什么？"></textarea>' +
        '<div id="m26PostImgPreview" style="text-align:center"></div>' +
        '<label for="m26PostImgFile" style="display:block;text-align:center;background:#3a5f52;color:#fff;font-weight:700;padding:12px;border-radius:999px;margin:8px 0;cursor:pointer">🖼️ 带一张图片</label>' +
        '<input type="file" id="m26PostImgFile" accept="image/*" style="display:none">' +
        '<button type="button" class="m26-btn ghost hidden" id="m26PostImgClear">去掉图片</button>' +
        chipsHtml('postTopic', TOPICS.slice(1), '深夜树洞') +
        '<button class="m26-btn" id="m26PostGo">发布</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26PostModal">取消</button>') +
      /* 恢复码 */
      modalHtml('m26CodeModal',
        '<h3>我的恢复码</h3>' +
        '<p class="m26-small">等同钥匙，别发任何人，管理员也看不到。存备忘录或截图存好。' +
        '换手机、清缓存后，在好友页输入它就能切回这个账号（好友、粉牌、记录都在）。</p>' +
        '<div class="m26-err" id="m26CodeErr"></div>' +
        '<input class="m26-input" id="m26CodeValue" readonly placeholder="点下面生成">' +
        '<button class="m26-btn" id="m26CodeGen">生成恢复码</button>' +
        '<button class="m26-btn ghost" id="m26CodeCopy">复制恢复码</button>' +
        '<p class="m26-small">重新生成后旧码立刻失效。</p>' +
        '<button class="m26-btn ghost" data-m26-close="m26CodeModal">关闭</button>') +
      /* 同步确认 */
      modalHtml('m26SyncModal',
        '<h3>开启多设备同步？</h3>' +
        '<p class="m26-small">开了：好友、粉牌、记录自动存云端，换手机用恢复码就能找回。<br>' +
        '不开：只存这台手机，清缓存或换手机就没了。<br>' +
        '⚠ 同步依赖云保存，云端存不住时会明说，不会假装开成功。</p>' +
        '<div class="m26-err" id="m26SyncErr"></div>' +
        '<button class="m26-btn" id="m26SyncGo">开启同步</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26SyncModal">先不开</button>') +
      /* 隐私一页 */
      modalHtml('m26PrivacyModal',
        '<h3>隐私，一页说清</h3><div class="m26-privacy">' +
        '<p><b>旁观 / 旁听要同意。</b>一对一聊天双方都打开「允许旁观」才开放，任一方关掉，旁观者立刻被移出；' +
        '旁观者只能看文字和小游戏结果，照片视频隐藏，不能私聊当事人。语音房开放旁听由房主决定，关掉后只有拿到邀请链接的人能进。</p>' +
        '<p><b>照片与举报。</b>聊天阅后照片透明保存 3 天、仅管理员复核、到期自动清理，页面已明示；' +
        '被举报的那次聊天记录管理员可调看，平时不看。举报对方不会知道是谁举报的。</p>' +
        '<p><b>语音不保存。</b>语音房是实时传输，不录音、不存档。默认闭麦，没人能替你打开麦克风。</p>' +
        '<p><b>粉牌 / 蓝牌。</b>已验证女生粉牌人工审核才发，推特登录只能认人、验不了性别，不靠推特自动发；' +
        '主播蓝牌挂的是你自己提交的推特/平台账号，别人点开能看到。</p>' +
        '<p><b>恢复码与同步。</b>恢复码等同钥匙，管理员看不到，丢了找不回、给了别人就等于把账号给人。' +
        '同步默认关、只存本机；开启后好友、粉牌、记录存云端，换设备靠恢复码找回。云端存不住时会明说。</p>' +
        '<p><b>动态。</b>发帖、评论所有进站的姐妹都能看；「只看已认证」只是帮你过滤，不等于没认证的人看不到你。</p>' +
        '</div><button class="m26-btn" data-m26-close="m26PrivacyModal">知道了</button>') +
      /* 举报（动态/旁观共用） */
      modalHtml('m26UserModal',
        '<div id="m26UserBody"><p class="m26-small">加载中…</p></div>' +
        '<button class="m26-btn ghost" data-m26-close="m26UserModal">关闭</button>') +
      modalHtml('m26ReportModal',
        '<h3>举报</h3><p class="m26-small" id="m26ReportWhat">选择原因，后台会收到，对方不会知道。</p>' +
        '<div class="m26-err" id="m26ReportErr"></div>' +
        chipsHtml('reportReason', ['疑似男生', '骚扰', '广告', '其他'], '疑似男生') +
        '<button class="m26-btn danger" id="m26ReportGo">提交举报</button>' +
        '<button class="m26-btn ghost" data-m26-close="m26ReportModal">取消</button>');
    document.body.append(wrap);
    wrap.addEventListener('click', function (e) {
      var c = e.target.closest('[data-m26-close]');
      if (c) closeModal(c.dataset.m26Close);
      if (e.target.classList && e.target.classList.contains('m26-modal')) e.target.classList.remove('on');
      var chip = e.target.closest('.m26-chip');
      if (chip) {
        var box = chip.parentElement;
        if (box.dataset.multi) chip.classList.toggle('on');
        else {
          box.querySelectorAll('.m26-chip').forEach(function (x) { x.classList.remove('on'); });
          chip.classList.add('on');
        }
      }
    });
    ['m26OptListen', 'm26OptApprove'].forEach(function (id) {
      $(id).addEventListener('click', function () { this.classList.toggle('on'); });
    });
  }

  function showFeed() {
    KNOWN_PAGES.forEach(function (id) { var n = $(id); if (n) n.classList.add('hidden'); });
    var feed = $('pageFeed'); if (feed) feed.classList.remove('hidden');
    document.querySelectorAll('#bottomNav button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.nav === 'pageFeed');
    });
    document.body.classList.remove('chatting');
    window.scrollTo({ top: 0 });
    if (window.updateQueuePill) window.updateQueuePill();
    loadPosts();
  }
  function hideFeed() { var f = $('pageFeed'); if (f) f.classList.add('hidden'); }

  function injectNavAndFeed() {
    var nav = $('bottomNav'), main = $('main');
    if (!nav || !main || $('pageFeed')) return;
    var feed = el('section', 'hidden'); feed.id = 'pageFeed';
    feed.innerHTML =
      '<h2 class="page-title serif">动态</h2>' +
      '<p class="whisper">姐妹们今晚在说什么</p>' +
      '<div class="m26-row"><span>只看已认证女生</span>' +
      '<button type="button" class="m26-switch" id="m26FeedVerified" aria-label="只看已认证女生"></button></div>' +
      '<div class="m26-row"><span>只看我关注的</span>' +
      '<button type="button" class="m26-switch" id="m26FeedFollowing" aria-label="只看我关注的"></button></div>' +
      chipsHtml('feedTopic', TOPICS, '全部') +
      '<button class="m26-btn" id="m26FeedPostBtn">＋ 发一条</button>' +
      '<div class="m26-err" id="m26FeedErr"></div>' +
      '<div id="m26FeedList"><div class="m26-box"><p class="m26-small">正在加载动态…</p></div></div>';
    var foot = main.querySelector('.footlinks');
    if (foot) main.insertBefore(feed, foot); else main.append(feed);

    var btn = nav.querySelector('[data-nav="pageFeed"]');
    if (!btn) {
      btn = el('button'); btn.dataset.nav = 'pageFeed'; btn.type = 'button';
      btn.innerHTML = '<span>✨</span>动态';
      var friendBtn = nav.querySelector('[data-nav="pageFriend"]');
      if (friendBtn) nav.insertBefore(btn, friendBtn); else nav.append(btn);
    }
    btn.addEventListener('click', showFeed);

    /* 已有导航按钮的 onclick 只切已知页，捕获阶段先把动态页藏好；
       顺带按页刷新各自数据 */
    nav.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-nav]');
      if (!b || b.dataset.nav === 'pageFeed') return;
      hideFeed();
      if (b.dataset.nav === 'pageFriend') { loadMe(true); loadEncounters(); loadFriendRequests(); }
      if (b.dataset.nav === 'pageGroup') loadSpectateList();
      if (b.dataset.nav === 'pageVoice') loadVoiceRooms();
    }, true);

    /* 程序化 show()（匹配成功、进语音房等）也要藏动态页：
       app.js 内部调用走全局绑定，包装 window.show 即可生效 */
    if (typeof window.show === 'function' && !window.show.__m26) {
      var origShow = window.show;
      var wrapped = function (id) {
        if (id !== 'pageFeed') hideFeed();
        return origShow(id);
      };
      wrapped.__m26 = true;
      window.show = wrapped;
    }

    $('m26FeedFollowing').addEventListener('click', function () {
      this.classList.toggle('on'); feedState.followingOnly = this.classList.contains('on'); loadPosts();
    });
    $('m26FeedVerified').addEventListener('click', function () {
      this.classList.toggle('on');
      feedState.verifiedOnly = this.classList.contains('on');
      loadPosts();
    });
    feed.querySelector('[data-m26-chips="feedTopic"]').addEventListener('click', function (e) {
      var chip = e.target.closest('.m26-chip');
      if (!chip) return;
      feed.querySelectorAll('[data-m26-chips="feedTopic"] .m26-chip')
        .forEach(function (x) { x.classList.remove('on'); });
      chip.classList.add('on');
      feedState.topic = chip.dataset.val;
      loadPosts();
    });
    $('m26FeedPostBtn').addEventListener('click', function () {
      clearErr('m26PostErr'); openModal('m26PostModal');
    });
    $('m26FeedList').addEventListener('click', onFeedClick);
  }

  /* ---------- 好友页下方：遇见过 + 别人怎么遇到我 ---------- */
  function injectFriends() {
    var page = $('pageFriend');
    if (!page || $('m26MeSec')) return;
    var sec = el('div', 'm26-sec'); sec.id = 'm26MeSec';
    sec.innerHTML =
      '<h2 class="serif" style="margin-top:26px">找姐妹加好友</h2>' +
      '<p class="m26-sub">搜昵称或她的 #ID，发出申请，她同意就互加。</p>' +
      '<div class="m26-row"><input class="m26-input" id="m26SearchQ" placeholder="昵称或 #ID，比如 5240">' +
      '<button class="m26-btn sm" id="m26SearchGo">搜索</button></div>' +
      '<div class="m26-err" id="m26SearchErr"></div><div id="m26SearchList"></div>' +
      '<div id="m26ReqSec"></div>' +
      '<h2 class="serif" style="margin-top:26px">遇见过</h2>' +
      '<p class="m26-sub">聊过的她自动留在这里，不用当场加好友也能找回。</p>' +
      '<div class="m26-err" id="m26EncErr"></div>' +
      '<div id="m26EncList"><div class="m26-box"><p class="m26-small">正在加载…</p></div></div>' +

      '<h2 class="serif" style="margin-top:26px">别人怎么遇到我</h2>' +
      '<div class="m26-box"><h3>我的昵称和头像</h3><p class="m26-small" id="m26ProfileState">加载中…</p>' +
      '<button class="m26-btn ghost" id="m26ProfileOpen">改昵称 / 换头像</button></div>' +
      '<div class="m26-err" id="m26MeErr"></div>' +
      '<div class="m26-box"><h3>已验证女生 <span class="m26-badge pink">粉牌</span></h3>' +
      '<p class="m26-small">人工审核通过才发牌，聊天、群聊、好友、动态都显示。被封禁解封后粉牌自动恢复，不用重新申请。' +
      '推特登录只能认人，验不了性别，所以粉牌不靠推特自动发。</p>' +
      '<p class="m26-small" id="m26VerifiedState">状态加载中…</p>' +
      '<button class="m26-btn" id="m26ApplyVerified">申请已验证女生</button></div>' +

      '<div class="m26-box"><h3>主播认证 <span class="m26-badge blue">蓝牌 ✓</span></h3>' +
      '<p class="m26-small">在 X 开播？粉丝200+、发帖20+、账号没上锁，授权核对这三项就过。过了名字旁蓝勾、头像戴月环、马上能发动态。不露推特号。</p>' +
      '<p class="m26-small" id="m26StreamerState">状态加载中…</p>' +
      '<button class="m26-btn" id="m26ApplyStreamerX">用 X 一键认证</button>' +
      '<p class="m26-small">抖音/快手/B站/小红书：粉丝200+、近30天开播，把校验串 <b id="m26VerifyCode">加载中</b> 放进简介（通过后可删），人工核对。</p>' +
      '<select class="m26-input" id="m26StreamerPlatform"><option value="douyin">抖音</option><option value="kuaishou">快手</option><option value="bilibili">哔哩哔哩</option><option value="xiaohongshu">小红书</option><option value="other">其他平台</option></select>' +
      '<input class="m26-input" id="m26StreamerAccount" placeholder="平台账号（公开主播账号，别写手机号/微信）">' +
      '<input class="m26-input" id="m26StreamerFollowers" type="number" placeholder="大概粉丝数">' +
      '<input class="m26-input" id="m26StreamerLink" placeholder="主页链接（选填）">' +
      '<input class="m26-input" id="m26StreamerNote" placeholder="备注（选填）">' +
      '<button class="m26-btn ghost" id="m26ApplyStreamerLink">提交人工核对</button></div>' +

      '<h2 class="serif" style="margin-top:26px">多设备与恢复码</h2>' +
      '<div class="m26-box"><p class="m26-small">换手机、清缓存后，靠恢复码找回好友、粉牌和记录。截图存好，别发给任何人，它就是钥匙。</p>' +
      '<div class="m26-err" id="m26RecoveryErr"></div>' +
      '<button class="m26-btn" id="m26CodeOpen">我的恢复码</button>' +
      '<input class="m26-input" id="m26CodeUse" placeholder="输入恢复码，整段粘贴就行" autocomplete="off" spellcheck="false">' +
      '<button class="m26-btn ghost" id="m26CodeUseBtn">切到这个账号</button>' +
      '<div class="m26-row"><span>开启多设备同步</span>' +
      '<button type="button" class="m26-switch" id="m26SyncSwitch" aria-label="多设备同步"></button></div>' +
      '<p class="m26-small">同步默认关：只存本机，清缓存就丢。开了才存云端，换设备能找回。</p></div>' +

      '<div class="m26-box"><h3>隐私，一页说清</h3>' +
      '<p class="m26-small">旁观/旁听要同意，照片保存3天仅管理员复核，语音不保存，恢复码与同步存什么都写清了。</p>' +
      '<button class="m26-btn ghost" id="m26PrivacyOpen">看隐私说明</button></div>';
    page.append(sec);

    $('m26SearchGo').addEventListener('click', searchUsers);
    $('m26SearchQ').addEventListener('keydown', function(e){ if(e.key==='Enter') searchUsers(); });
    sec.addEventListener('click', function(e){
      var add=e.target.closest('[data-m26-addfriend]');
      if(add){ add.disabled=true; api('/api/m26/friend/request',{method:'POST',body:{publicId:add.dataset.m26Addfriend,peerAnonId:add.dataset.m26Peer||undefined}})
        .then(function(d){ toast(d.message||'申请已发出'); add.textContent=d.alreadyFriend||d.accepted?'已是好友':'已申请'; loadFriendRequests(); if(window.renderFriendPage)window.renderFriendPage(); })
        .catch(function(err){ showErr('m26SearchErr',err); add.disabled=false; }); return; }
      var resp=e.target.closest('[data-m26-reqresp]');
      if(resp){ resp.disabled=true; api('/api/m26/friend/respond',{method:'POST',body:{publicId:resp.dataset.m26Reqresp,accept:resp.dataset.accept==='1'}})
        .then(function(){ toast(resp.dataset.accept==='1'?'已加好友':'已忽略'); loadFriendRequests(); if(window.renderFriendPage)window.renderFriendPage(); })
        .catch(function(err){ showErr('m26SearchErr',err); resp.disabled=false; }); }
    });
    $('m26EncList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-m26-greet]');
      if (!b) return;
      b.disabled = true;
      emitAck('friend_ping', { friendAnonId: b.dataset.m26Greet }).then(function (res) {
        toast(res.message || '招呼已打，她上线能看到');
      }).catch(function (err) { showErr('m26EncErr', err); })
        .then(function () { b.disabled = false; });
    });
    $('m26ProfileOpen').addEventListener('click', function(){ openProfile(); });
    $('m26ApplyVerified').addEventListener('click', function () { applyBadge('verified', '', this); });
    $('m26ApplyStreamerX').addEventListener('click', function () { applyBadge('streamer', '', this); });
    $('m26ApplyStreamerLink').addEventListener('click', function () {
      var account = $('m26StreamerAccount').value.trim();
      if (!account) { showErr('m26MeErr', new Error('先填平台账号')); return; }
      applyBadge('streamer', $('m26StreamerLink').value.trim(), this, {
        platform: $('m26StreamerPlatform').value, account: account,
        followers: Number($('m26StreamerFollowers').value) || 0, note: $('m26StreamerNote').value.trim()
      });
    });
    $('m26CodeOpen').addEventListener('click', function () {
      clearErr('m26RecoveryErr'); clearErr('m26CodeErr'); openModal('m26CodeModal');
    });
    $('m26CodeUseBtn').addEventListener('click', useRecoveryCode);
    $('m26SyncSwitch').addEventListener('click', function () {
      if (this.classList.contains('on')) setSync(false);
      else { clearErr('m26SyncErr'); openModal('m26SyncModal'); }
    });
    $('m26PrivacyOpen').addEventListener('click', function () { openModal('m26PrivacyModal'); });
  }

  function renderMe() {
    if (!me) return;
    var vSt = badgeStatus(me, 'verified');
    var sSt = badgeStatus(me, 'streamer');
    var vEl = $('m26VerifiedState'), sEl = $('m26StreamerState');
    if (vEl) vEl.innerHTML = '当前状态：' + esc(statusText(vSt, '已亮粉牌')) + (vSt==='approved' ? ' <span class="m26-badge pink">已验证女生</span>' : '');
    if (sEl) sEl.innerHTML = '当前状态：' + esc(statusText(sSt, '已亮蓝牌')) + (sSt==='approved' ? ' <span class="m26-badge blue">认证主播 ✓</span>' : '');
    var vBtn = $('m26ApplyVerified');
    if (vBtn) { vBtn.style.display = vSt==='approved' ? 'none' : ''; vBtn.disabled = vSt==='pending'; vBtn.textContent = vSt==='pending' ? '审核中' : '申请已验证女生'; }
    var xBtn = $('m26ApplyStreamerX'), lBtn = $('m26ApplyStreamerLink');
    [xBtn,lBtn].forEach(function(b){ if(b){ b.style.display = sSt==='approved' ? 'none' : ''; b.disabled = sSt==='pending'; }});
    if (xBtn && sSt==='pending') xBtn.textContent='待核对中';
    var vc=$('m26VerifyCode'); if(vc) vc.textContent = me.streamerVerifyCode || (me.m26&&me.m26.streamer&&me.m26.streamer.verifyCode) || '';
    var ps=$('m26ProfileState');
    if (ps && me.profile) ps.innerHTML = window.zmAvatar(me.profile) + ' <b>' + esc(me.profile.nickname) + '</b> ' + window.zmBadges(me.badges) + ' <span class="m26-small">' + esc(me.profile.displayId||'') + '</span>';
    var syncOn = !!(me.m26 && me.m26.sync && me.m26.sync.enabled);
    var sw = $('m26SyncSwitch'); if (sw) sw.classList.toggle('on', syncOn);
    var ag = me.m26 && me.m26.agreement;
    if (ag) { setChips('agreePlay', ag.style); setChips('agreeAccept', ag.level); setChips('agreeAvoid', ag.avoid||[]);
      var swd=$('m26SafeWord'); if(swd) swd.value=ag.safeWord||''; }
  }
  var pendingAvatarUrl = undefined;
  var profileNickAtOpen='';
  function openProfile() { pendingAvatarUrl = undefined; profileNickAtOpen=(me&&me.profile&&me.profile.nickname)||'';
    clearErr('m26ProfileErr');
    var nick=$('m26ProfileNick'); if(nick && me && me.profile) nick.value=me.profile.nickname||'';
    if(me&&me.profile){setChips('profileIcon',me.profile.avatarIcon||'🌸');setChips('profileColor',me.profile.avatarColor||'#e75480');} updateProfilePreview(); openModal('m26ProfileModal');
  }
  function updateProfilePreview() {
    var nick=($('m26ProfileNick')&&$('m26ProfileNick').value.trim())||(me&&me.profile&&me.profile.nickname)||'小茉莉';
    var col=chipValue('profileColor')||(me&&me.profile&&me.profile.avatarColor)||'#e75480'; var ic=chipValue('profileIcon')||(me&&me.profile&&me.profile.avatarIcon)||'🌸';
    var box=$('m26ProfilePreview'); if(box) box.innerHTML=window.zmAvatar({nickname:nick,avatarColor:col,avatarIcon:ic,avatarUrl:pendingAvatarUrl!==undefined?pendingAvatarUrl:(me&&me.profile&&me.profile.avatarUrl),badges:me&&me.badges})+' <b>'+esc(nick)+'</b> '+window.zmBadges(me&&me.badges);
  }
  function loadMe(force) {
    if (meLoaded && !force) { renderMe(); return Promise.resolve(me); }
    return api('/api/m26/me'+(meLoaded?'':'?entry=1')).then(function (d) {
      me = d.me || d; meLoaded = true; clearErr('m26MeErr'); renderMe();
      if (me.verified && me.needsProfileSetup && !sessionStorage.getItem('zmProfilePrompted')) { sessionStorage.setItem('zmProfilePrompted','1'); setTimeout(openProfile,600); }
      return me;
    }).catch(function (err) { showErr('m26MeErr', err); return null; });
  }
  function applyBadge(type, link, btn, extra) {
    clearErr('m26MeErr');
    if (btn) btn.disabled = true;
    apiAlt(['/api/m26/apply', '/api/m26/apply/' + type],
      Object.assign({ type: type, kind: type, link: link || undefined, url: link || undefined }, extra || {}))
      .then(function (d) {
        toast(d.message || (type === 'verified' ? '申请已提交，等管理员审核' : '已提交，等核对后亮蓝牌'));
        return loadMe(true);
      })
      .catch(function (err) { showErr('m26MeErr', err); })
      .then(function () { if (btn) btn.disabled = false; renderMe(); });
  }
  function useRecoveryCode() {
    var code = $('m26CodeUse').value.trim();
    clearErr('m26RecoveryErr');
    if (!code) { showErr('m26RecoveryErr', new Error('先粘贴恢复码')); return; }
    if (!window.confirm('切到恢复码对应的账号？当前身份会保留，可再用它的恢复码切回。')) return;
    var btn = $('m26CodeUseBtn'); btn.disabled = true;
    api('/api/m26/recovery/use', { method: 'POST', body: { code: code } })
      .then(function (d) {
        toast(d.message || '已切到那个账号，正在刷新…');
        setTimeout(function () { location.reload(); }, 900);
      })
      .catch(function (err) { showErr('m26RecoveryErr', err); btn.disabled = false; });
  }
  function setSync(enabled) {
    clearErr('m26RecoveryErr'); clearErr('m26SyncErr');
    return apiAlt(['/api/m26/recovery/sync', '/api/m26/sync'], { enabled: enabled, sync: enabled })
      .then(function (d) {
        toast(d.message || (enabled ? '同步已开启，好友粉牌记录会存云端' : '同步已关闭，只存本机'));
        closeModal('m26SyncModal');
        return loadMe(true);
      })
      .catch(function (err) {
        showErr(enabled ? 'm26SyncErr' : 'm26RecoveryErr', err);
        renderMe(); /* 开关弹回真实状态，不假装成功 */
      });
  }

  function userRow(u){
    return '<div class="m26-seat">' + window.zmAvatar(u,u.online?'':'off') +
      '<div class="m26-grow"><b>' + esc(u.nickname||'茉莉') + '</b> ' + window.zmBadges(u.badges) + ' <span class="m26-small">' + esc(u.displayId||'') + '</span>' +
      '<br><span class="m26-small">' + (u.online?'在线':'离线') + ' · 粉丝 ' + (u.followerCount||0) + '</span></div>' +
      (u.isFriend ? '<span class="m26-small">已是好友</span>' : '<button class="m26-btn sm" data-m26-addfriend="' + esc(u.publicId||'') + '"' + (u.requestSent?' disabled':'') + '>' + (u.requestSent?'已申请':'加好友') + '</button>') + '</div>';
  }
  function searchUsers(){
    var q=$('m26SearchQ').value.trim(); if(!q){toast('先输入昵称或 #ID',true);return;}
    api('/api/m26/search?q='+encodeURIComponent(q)).then(function(d){
      clearErr('m26SearchErr'); var box=$('m26SearchList');
      box.innerHTML=(d.users&&d.users.length)?d.users.map(userRow).join(''):'<div class="m26-box"><p class="m26-small">没找到她，核对昵称或 #ID 再试。</p></div>';
    }).catch(function(err){showErr('m26SearchErr',err);});
  }
  function loadFriendRequests(){
    var box=$('m26ReqSec'); if(!box) return;
    api('/api/m26/friend/requests').then(function(d){
      var list=d.requests||[];
      box.innerHTML=list.length?('<h2 class="serif" style="margin-top:26px">好友申请</h2>'+list.map(function(u){
        return '<div class="m26-seat">'+window.zmAvatar(u,u.online?'':'off')+'<div class="m26-grow"><b>'+esc(u.nickname||'茉莉')+'</b> '+window.zmBadges(u.badges)+' <span class="m26-small">'+esc(u.displayId||'')+'</span><br><span class="m26-small">想加你为好友</span></div>'+
        '<button class="m26-btn sm" data-m26-reqresp="'+esc(u.publicId||'')+'" data-accept="1">同意</button>'+
        '<button class="m26-btn sm ghost" data-m26-reqresp="'+esc(u.publicId||'')+'" data-accept="0">忽略</button></div>';
      }).join('')):'';
    }).catch(function(){});
  }
  function openUser(publicId){
    openModal('m26UserModal'); var body=$('m26UserBody'); body.innerHTML='<p class="m26-small">加载中…</p>';
    api('/api/m26/user/'+encodeURIComponent(publicId)).then(function(d){
      var u=d.user;
      body.innerHTML='<div style="text-align:center">'+window.zmAvatar(u)+'<h3>'+esc(u.nickname||'茉莉')+' '+window.zmBadges(u.badges)+'</h3>'+
      '<p class="m26-small">'+esc(u.displayId||'')+' · '+(u.online?'在线':'离线')+' · 粉丝 '+(u.followerCount||0)+' · 关注 '+(u.followingCount||0)+'</p>'+
      (u.mine?'':'<button class="m26-btn" id="m26UserFollow">'+(u.following?'已关注，点此取关':'＋ 关注她')+'</button>'+
      (u.isFriend?'<p class="m26-small">你们已是好友，去好友页私聊她</p>':'<button class="m26-btn ghost" data-m26-addfriend="'+esc(u.publicId||'')+'"'+(u.requestSent?' disabled':'')+'>'+(u.requestSent?'好友申请已发出':'加好友')+'</button>'))+
      '</div><h3 style="margin-top:18px">她的动态</h3><div id="m26UserPosts"></div>';
      var box=$('m26UserPosts');
      if(d.posts&&d.posts.length) d.posts.forEach(function(p){box.append(postNode(p));});
      else box.innerHTML='<p class="m26-small">她还没发过动态。</p>';
      box.addEventListener('click',onFeedClick);
      var fb=$('m26UserFollow');
      if(fb) fb.addEventListener('click',function(){fb.disabled=true;api('/api/m26/follow',{method:'POST',body:{publicId:u.publicId}}).then(function(){openUser(publicId);loadPosts();}).catch(function(err){toast(err.message||'失败',true);fb.disabled=false;});});
      body.querySelectorAll('[data-m26-addfriend]').forEach(function(b){b.addEventListener('click',function(){b.disabled=true;api('/api/m26/friend/request',{method:'POST',body:{publicId:b.dataset.m26Addfriend}}).then(function(dd){toast(dd.message||'已发出');b.textContent='已申请';}).catch(function(err){toast(err.message||'失败',true);b.disabled=false;});});});
    }).catch(function(err){body.innerHTML='<p class="m26-small">'+esc(err.message||'加载失败')+'</p>';});
  }
  function loadEncounters() {
    var box = $('m26EncList');
    if (!box) return;
    api('/api/m26/encounters').then(function (d) {
      clearErr('m26EncErr');
      var list = d.encounters || d.list || [];
      box.replaceChildren();
      if (!list.length) {
        box.innerHTML = '<div class="m26-box"><p class="m26-small">还没遇见过谁。去匹配聊一局，她就会留在这里。</p></div>';
        return;
      }
      list.forEach(function (p) {
        var row = el('div', 'm26-seat');
        var anonId = p.peerAnonId || p.anonId || p.id || '';
        row.innerHTML =
          window.zmAvatar(p, p.online ? '' : 'off') +
          '<div class="m26-grow"><b>' + esc(p.nickname || p.nick || '茉莉') + '</b> ' + window.zmBadges(p.badges) + ' <span class="m26-small">' + esc(p.displayId||'') + '</span>' +
          '<br><span class="m26-dot' + (p.online ? ' g' : '') + '"></span> ' +
          '<span class="m26-small">' + esc(p.online ? '在线' : '离线') +
          (p.topic || p.mood ? ' · ' + esc(p.topic || p.mood) : '') +
          (p.lastAt || p.metAt ? ' · ' + esc(fmtTime(p.lastAt || p.metAt)) + '聊过' : '') +
          '</span></div>' +
          (anonId ? '<button class="m26-btn sm ghost" data-m26-greet="' + esc(anonId) + '">打招呼</button>' : '') +
          (!p.isFriend && anonId ? '<button class="m26-btn sm" data-m26-addfriend="' + esc(p.publicId||'') + '" data-m26-peer="' + esc(anonId) + '">加好友</button>' : '<span class="m26-small">已是好友</span>');
        box.append(row);
      });
    }).catch(function (err) {
      box.innerHTML = '<div class="m26-box"><p class="m26-small">遇见过列表没加载出来。</p></div>';
      showErr('m26EncErr', err);
    });
  }

  /* ---------- 动态 ---------- */
  function postVerified(p) {
    return !!(p.verified || badgeStatus(p, 'verified') === 'approved' ||
      badgeStatus(p, 'streamer') === 'approved');
  }
  function loadPosts() {
    var box = $('m26FeedList');
    if (!box) return;
    var qs = '?topic=' + encodeURIComponent(feedState.topic) +
      (feedState.verifiedOnly ? '&verifiedOnly=1' : '') +
      (feedState.followingOnly ? '&followingOnly=1' : '');
    api('/api/m26/posts' + qs).then(function (d) {
      clearErr('m26FeedErr');
      var list = d.posts || d.list || [];
      /* 服务端没过滤时前端再兜一层，保证「只看已认证」真的只看已认证 */
      if (feedState.topic !== '全部') {
        list = list.filter(function (p) { return !p.topic || p.topic === feedState.topic; });
      }
      if (feedState.verifiedOnly) list = list.filter(postVerified);
      feedState.posts = list;
      renderPosts();
    }).catch(function (err) {
      box.innerHTML = '<div class="m26-box"><p class="m26-small">动态没加载出来，点底部「动态」可重试。</p></div>';
      showErr('m26FeedErr', err);
    });
  }
  function renderPosts() {
    var box = $('m26FeedList');
    if (!box) return;
    box.replaceChildren();
    if (!feedState.posts.length) {
      box.innerHTML = '<div class="m26-box"><h3>这里还安静着</h3>' +
        '<p class="m26-small">' + (feedState.verifiedOnly
          ? '还没有已认证姐妹发过，关掉「只看已认证」看看大家。'
          : '第一条动态由你来发，姐妹们会看见的。') + '</p></div>';
      return;
    }
    feedState.posts.forEach(function (p) { box.append(postNode(p)); });
  }
  function postNode(p) {
    var id = p.id || p.postId;
    var node = el('div', 'm26-box m26-post');
    node.dataset.postId = id;
    var comments = p.comments || [];
    node.innerHTML =
      '<h3><span data-m26-author="' + esc(p.publicId||'') + '" style="cursor:pointer">' + window.zmAvatar(p) + ' ' + esc(p.nickname || p.nick || '茉莉') + ' ' + window.zmBadges(p.badges) + ' <span class="m26-small">' + esc(p.displayId||'') + ' · ' + esc(fmtTime(p.at||p.createdAt)) + '</span></span>' +
      (!p.mine ? ' <button class="m26-like" data-m26-follow="' + esc(p.publicId||'') + '">' + (p.following ? '已关注' : '＋关注') + '</button>' : '') + '</h3>' +
      (p.topic ? '<span class="m26-tag pink">#' + esc(p.topic) + '</span>' : '') +
      (p.createdAt ? '<span class="m26-small">' + esc(fmtTime(p.createdAt)) + '</span>' : '') +
      (p.text ? '<p>' + esc(p.text) + '</p>' : '') +
      (p.image ? '<img data-m26-postimg src="' + p.image + '" alt="动态图片" style="width:100%;border-radius:16px;margin:8px 0;cursor:zoom-in">' : '') +
      '<button class="m26-like' + (p.liked ? ' liked' : '') + '" data-m26-like>♥ <span>' +
        esc(p.likeCount != null ? p.likeCount : (p.likes || 0)) + '</span></button>' +
      '<button class="m26-like" data-m26-comments>💬 评论 ' + comments.length + '</button>' +
      '<button class="m26-like" data-m26-report-post>举报</button>' +
      '<div class="m26-comments hidden" data-m26-comment-box>' +
        '<div data-m26-comment-list>' +
        (comments.length ? comments.map(function (c) {
          return '<p>' + window.zmAvatar(c,'sm') + ' <b>' + esc(c.nickname || c.nick || '茉莉') + '</b> ' + window.zmBadges(c.badges) + ' <span class="m26-small">' + esc(c.displayId||'') + '</span>' +
            '：' + esc(c.text || c.content || '') + '</p>';
        }).join('') : '<p class="m26-small">还没有评论，来做第一个说话的她。</p>') +
        '</div>' +
        '<div class="m26-row"><input class="m26-input" data-m26-comment-input maxlength="200" placeholder="写评论">' +
        '<button class="m26-btn sm" data-m26-comment-send>发送</button></div>' +
      '</div>';
    return node;
  }
  var reportCtx26 = null; /* {kind:'post'|'spectate', id} */
  function openReport26(kind, id, what) {
    reportCtx26 = { kind: kind, id: id };
    $('m26ReportWhat').textContent = what || '选择原因，后台会收到，对方不会知道。';
    clearErr('m26ReportErr');
    openModal('m26ReportModal');
  }
  function onFeedClick(e) {
    var fol=e.target.closest('[data-m26-follow]');
    if(fol){ fol.disabled=true; api('/api/m26/follow',{method:'POST',body:{publicId:fol.dataset.m26Follow}})
      .then(function(d){ toast(d.following?'已关注，她的动态会排前面':'已取关'); loadPosts(); })
      .catch(function(err){ showErr('m26FeedErr',err); fol.disabled=false; }); return; }
    var au=e.target.closest('[data-m26-author]');
    if(au && au.dataset.m26Author){ openUser(au.dataset.m26Author); return; }
    var im=e.target.closest('[data-m26-postimg]');
    if(im){ var pv=$('photoViewer'),pi=$('pvImg'); if(pv&&pi){pi.src=im.src;pv.classList.remove('hidden');} return; }
    var node = e.target.closest('[data-post-id]');
    if (!node) return;
    var id = node.dataset.postId;
    if (e.target.closest('[data-m26-like]')) {
      var btn = e.target.closest('[data-m26-like]');
      btn.disabled = true;
      api('/api/m26/posts/' + encodeURIComponent(id) + '/like', { method: 'POST', body: {} })
        .then(function (d) {
          var p = feedState.posts.filter(function (x) { return String(x.id || x.postId) === String(id); })[0];
          if (p) {
            p.liked = d.liked != null ? d.liked : !p.liked;
            p.likeCount = d.likeCount != null ? d.likeCount : (p.likeCount || 0) + (p.liked ? 1 : -1);
          }
          renderPosts();
        })
        .catch(function (err) { showErr('m26FeedErr', err); btn.disabled = false; });
    } else if (e.target.closest('[data-m26-comments]')) {
      node.querySelector('[data-m26-comment-box]').classList.toggle('hidden');
    } else if (e.target.closest('[data-m26-comment-send]')) {
      var input = node.querySelector('[data-m26-comment-input]');
      var text = input.value.trim();
      if (!text) { toast('先写点什么', true); return; }
      var sendBtn = e.target.closest('[data-m26-comment-send]');
      sendBtn.disabled = true;
      api('/api/m26/posts/' + encodeURIComponent(id) + '/comment',
        { method: 'POST', body: { text: text, content: text } })
        .then(function (d) {
          var p = feedState.posts.filter(function (x) { return String(x.id || x.postId) === String(id); })[0];
          if (p) {
            p.comments = p.comments || [];
            p.comments.push(d.comment || { nickname: (me && me.profile && me.profile.nickname) || '你', text: text });
          }
          renderPosts();
          var fresh = document.querySelector('[data-post-id="' + id + '"] [data-m26-comment-box]');
          if (fresh) fresh.classList.remove('hidden');
          toast('评论已发');
        })
        .catch(function (err) { showErr('m26FeedErr', err); sendBtn.disabled = false; });
    } else if (e.target.closest('[data-m26-report-post]')) {
      openReport26('post', id, '举报这条动态，选择原因，后台会收到。');
    }
  }

  /* ---------- 群聊页：旁观对局入口 + 列表 + 旁观室 ---------- */
  function injectSpectate() {
    var page = $('pageGroup');
    if (!page || $('m26SpectateSec')) return;
    var sec = el('div', 'm26-sec'); sec.id = 'm26SpectateSec';
    sec.innerHTML =
      '<h2 class="serif" style="margin-top:26px">旁观对局</h2>' +
      '<p class="m26-sub">双方都同意才开放旁观。旁观者只能看文字和小游戏结果，照片视频隐藏，不能私聊当事人。</p>' +
      '<div class="m26-err" id="m26SpecErr"></div>' +
      '<div id="m26SpecList"><div class="m26-box"><p class="m26-small">点底部「群聊」刷新可旁观的对局。</p></div></div>' +
      '<div class="m26-box hidden" id="m26SpecRoom">' +
      '<h3 id="m26SpecTitle">旁观中</h3>' +
      '<p class="m26-small" id="m26SpecMeta"></p>' +
      '<div class="m26-danmu" id="m26SpecMsgs"></div>' +
      '<div class="m26-danmu" id="m26SpecDanmu" style="max-height:22dvh"></div>' +
      '<div class="m26-row"><input class="m26-input" id="m26SpecInput" maxlength="100" placeholder="发弹幕（不能私聊她）">' +
      '<button class="m26-btn sm" id="m26SpecSend">发送</button></div>' +
      '<div class="m26-cheerbar">' +
      '<button class="m26-btn ghost" data-m26-cheer="👏">👏 喝彩</button>' +
      '<button class="m26-btn ghost" data-m26-cheer="🌸">🌸 撒花</button>' +
      '<button class="m26-btn ghost" id="m26SpecReport">举报</button></div>' +
      '<button class="m26-btn ghost" id="m26SpecLeave">离开旁观</button></div>';
    page.append(sec);

    $('m26SpecList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-m26-spec-join]');
      if (b) joinSpectate(b.dataset.m26SpecJoin, b);
    });
    $('m26SpecSend').addEventListener('click', sendDanmu);
    $('m26SpecInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') sendDanmu();
    });
    $('m26SpecRoom').addEventListener('click', function (e) {
      var c = e.target.closest('[data-m26-cheer]');
      if (c && spectate.roomId) {
        emitAck('spectate26_cheer', { roomId: spectate.roomId, emoji: c.dataset.m26Cheer })
          .then(function () { appendDanmu('你', c.dataset.m26Cheer + ' 喝彩'); })
          .catch(function (err) { showErr('m26SpecErr', err); });
      }
    });
    $('m26SpecReport').addEventListener('click', function () {
      if (spectate.roomId) openReport26('spectate', spectate.roomId, '举报这局旁观对局，选择原因，后台会收到。');
    });
    $('m26SpecLeave').addEventListener('click', function () { leaveSpectate(true); });
  }
  function loadSpectateList() {
    var box = $('m26SpecList');
    if (!box) return;
    emitAck('spectate26_list', {}).then(function (res) {
      clearErr('m26SpecErr');
      renderSpectateList(res.rooms || res.list || []);
    }).catch(function (err) {
      box.innerHTML = '<div class="m26-box"><p class="m26-small">旁观列表没加载出来。</p></div>';
      showErr('m26SpecErr', err);
    });
  }
  function renderSpectateList(rooms) {
    var box = $('m26SpecList');
    if (!box) return;
    box.replaceChildren();
    if (!rooms.length) {
      box.innerHTML = '<div class="m26-box"><h3>现在没有开放旁观的对局</h3>' +
        '<p class="m26-small">等一对姐妹都打开「允许旁观」，这里就会出现。先去群聊热闹一下。</p></div>';
      return;
    }
    rooms.forEach(function (r) {
      var id = r.roomId || r.id;
      var card = el('div', 'm26-box');
      var mins = r.startedAt ? Math.max(1, Math.round((Date.now() - r.startedAt) / 60000)) : (r.minutes || null);
      card.innerHTML =
        '<span class="m26-tag pink">' + esc(r.mood || r.topic || '暧昧拉扯') + '</span>' +
        '<span class="m26-tag">旁观 ' + esc(r.spectators != null ? r.spectators : (r.count || 0)) + ' 人</span>' +
        '<span class="m26-tag green">双方已同意</span>' +
        '<h3 style="margin-top:10px">' + esc(r.title || ((r.a || '她') + ' × ' + (r.b || '她'))) +
        (mins ? ' · 进行了 ' + mins + ' 分钟' : '') + '</h3>' +
        '<button class="m26-btn" data-m26-spec-join="' + esc(id) + '">偷偷看</button>';
      box.append(card);
    });
  }
  function joinSpectate(roomId, btn) {
    if (btn) btn.disabled = true;
    emitAck('spectate26_join', { roomId: roomId }).then(function (res) {
      spectate.roomId = res.roomId || roomId;
      $('m26SpecRoom').classList.remove('hidden');
      $('m26SpecTitle').innerHTML = '旁观中 ' + window.zmBadges(res.badges);
      $('m26SpecMeta').textContent = (res.title || '她 × 她') +
        ' · 照片视频已隐藏 · 弹幕当事人能看到，私聊不了';
      $('m26SpecMsgs').replaceChildren();
      $('m26SpecDanmu').replaceChildren();
      (res.history || res.messages || []).forEach(appendSpecMsg);
      appendDanmu('系统', '你进来了，轻点声。');
      $('m26SpecRoom').scrollIntoView({ behavior: 'smooth' });
    }).catch(function (err) { showErr('m26SpecErr', err); })
      .then(function () { if (btn) btn.disabled = false; });
  }
  function leaveSpectate(notify) {
    if (spectate.roomId) emitNoAck('spectate26_leave', { roomId: spectate.roomId });
    spectate.roomId = null;
    var room = $('m26SpecRoom');
    if (room) room.classList.add('hidden');
    if (notify) toast('已离开旁观');
    loadSpectateList();
  }
  function appendSpecMsg(m) {
    var box = $('m26SpecMsgs');
    if (!box || !m) return;
    var line = el('div');
    if (m.type === 'photo' || m.type === 'video') {
      line.innerHTML = '<span class="sys">📷 照片/视频已隐藏，旁观者看不到</span>';
    } else if (m.type === 'game' || m.system) {
      line.innerHTML = '<span class="sys">' + esc(m.text || '') + '</span>';
    } else {
      line.innerHTML = window.zmAvatar(m,'sm') + ' <span class="who">' + esc(m.nickname || m.nick || '茉莉') + '</span> ' +
        window.zmBadges(m.badges) + '：' + esc(m.text || '');
    }
    box.append(line);
    box.scrollTop = box.scrollHeight;
  }
  function appendDanmu(who, text) {
    var box = $('m26SpecDanmu');
    if (!box) return;
    var line = el('div');
    line.innerHTML = '<span class="who">' + esc(who) + '</span>：' + esc(text);
    box.append(line);
    box.scrollTop = box.scrollHeight;
  }
  function sendDanmu() {
    var input = $('m26SpecInput');
    var text = input.value.trim();
    if (!text || !spectate.roomId) return;
    input.value = '';
    emitAck('spectate26_danmu', { roomId: spectate.roomId, text: text })
      .then(function () { appendDanmu('你', text); })
      .catch(function (err) { showErr('m26SpecErr', err); input.value = text; });
  }

  /* ---------- 聊天页：允许旁观开关 ---------- */
  function injectChatToggle() {
    var chat = $('chat');
    if (!chat || $('m26SpecBar')) return;
    var bar = el('div', 'm26-spectate-bar'); bar.id = 'm26SpecBar';
    bar.innerHTML = '<span class="m26-grow" id="m26SpecBarText">允许旁观（双方都开才开放，照片隐藏）</span>' +
      '<button type="button" class="m26-switch" id="m26SpecSwitch" aria-label="允许旁观"></button>';
    var actions = chat.querySelector('.chat-actions');
    if (actions && actions.nextSibling) chat.insertBefore(bar, actions.nextSibling);
    else chat.prepend(bar);
    $('m26SpecSwitch').addEventListener('click', function () {
      var next = !spectate.allow;
      this.disabled = true;
      emitAck('spectate26_toggle', { allow: next }).then(function (res) {
        spectate.allow = res.allow != null ? !!res.allow : next;
        spectate.count = res.spectators || 0;
        renderSpecBar(res.open);
        toast(spectate.allow
          ? (res.open ? '旁观已开放，姐妹们能偷偷看了' : '你已同意，等她也打开就开放旁观')
          : '已关闭旁观，旁观者已被移出');
      }).catch(function (err) { toast(err.message, true); renderSpecBar(); })
        .then(function () { $('m26SpecSwitch').disabled = false; });
    });
    /* 每次进一对一聊天重置；群聊时藏起来（旁观只对一对一） */
    new MutationObserver(function () {
      var visible = !chat.classList.contains('hidden');
      var inGroup = $('leaveGroup') && !$('leaveGroup').classList.contains('hidden');
      bar.style.display = inGroup ? 'none' : '';
      if (visible && !bar.dataset.m26Seen) {
        bar.dataset.m26Seen = '1';
        spectate.allow = false; spectate.count = 0; renderSpecBar();
      }
      if (!visible) delete bar.dataset.m26Seen;
    }).observe(chat, { attributes: true, attributeFilter: ['class'] });
  }
  function renderSpecBar(open) {
    var sw = $('m26SpecSwitch'), txt = $('m26SpecBarText');
    if (sw) sw.classList.toggle('on', spectate.allow);
    if (txt) txt.textContent = spectate.allow
      ? ('旁观' + (open ? '开放中' : '等她同意') + (spectate.count ? ' · ' + spectate.count + ' 人在看' : '') + '，关掉立刻移出')
      : '允许旁观（双方都开才开放，照片隐藏）';
  }

  /* ---------- 语音房页：玩家创建列表 / 开房 / 房内 ---------- */
  function injectVoice() {
    var page = $('pageVoice');
    if (!page || $('m26VoiceSec')) return;
    var sec = el('div', 'm26-sec'); sec.id = 'm26VoiceSec';
    sec.innerHTML =
      '<h2 class="serif" style="margin-top:8px">语音房</h2>' +
      '<p class="m26-sub">点一间进去旁听，或自己开一间发链接邀她。默认闭麦，没人能替你打开。</p>' +
      '<button class="m26-btn" id="m26VoiceCreateBtn">＋ 我来开一间</button>' +
      '<div class="m26-err" id="m26VoiceErr"></div>' +
      '<div id="m26VoiceList"><div class="m26-box"><p class="m26-small">点底部「语音房」刷新房间列表。</p></div></div>' +
      '<div class="m26-box hidden" id="m26VoiceRoom">' +
      '<h3 id="m26VrName">房间</h3>' +
      '<p class="m26-small" id="m26VrState">你正在旁听</p>' +
      '<div class="m26-err" id="m26VrErr"></div>' +
      '<div id="m26VrSeats"></div>' +
      '<div id="m26VrRequests"></div>' +
      '<button class="m26-btn" id="m26VrApply">申请上麦</button>' +
      '<button class="m26-btn ghost hidden" id="m26VrMute">开麦</button>' +
      '<button class="m26-btn ghost hidden" id="m26VrDown">下麦，回到旁听</button>' +
      '<button class="m26-btn ghost" id="m26VrInvite">复制邀请链接，邀她来</button>' +
      '<div id="m26VrHost" class="hidden">' +
      '<p class="m26-small">房主控制（只有你开的房才有）</p>' +
      '<div class="m26-row"><span>开放旁听</span>' +
      '<button type="button" class="m26-switch on" id="m26VrListenSw" aria-label="开放旁听"></button></div>' +
      '<button class="m26-btn danger" id="m26VrClose">关房</button></div>' +
      '<button class="m26-btn ghost" id="m26VrMicHelp">麦克风打不开？看引导</button>' +
      '<button class="m26-btn ghost" id="m26VrLeave">退出房间</button></div>';
    var firstCard = page.querySelector('.scene-card');
    if (firstCard) page.insertBefore(sec, firstCard); else page.append(sec);

    $('m26VoiceCreateBtn').addEventListener('click', function () {
      clearErr('m26CreateErr'); openModal('m26CreateModal');
    });
    $('m26VoiceList').addEventListener('click', function (e) {
      var card = e.target.closest('[data-m26-vjoin]');
      if (card) joinVoiceRoom(card.dataset.m26Vjoin);
    });
    $('m26VrSeats').addEventListener('click', function (e) {
      var kick = e.target.closest('[data-m26-kick]');
      if (kick) {
        if (!window.confirm('把她请出这间房？')) return;
        emitAck('voice26_kick', { roomId: v26.room && v26.room.id, targetId: kick.dataset.m26Kick })
          .then(function () { toast('已请她出房'); })
          .catch(function (err) { showErr('m26VrErr', err); });
      }
      var mute = e.target.closest('[data-m26-localmute]');
      if (mute) {
        var p = v26.peers.get(mute.dataset.m26Localmute);
        if (p && p.audio) {
          p.audio.muted = !p.audio.muted;
          mute.textContent = p.audio.muted ? '取消静音' : '静音她';
          toast(p.audio.muted ? '已本地静音她，只对你生效' : '已取消静音');
        }
      }
    });
    $('m26VrRequests').addEventListener('click', function (e) {
      var ok = e.target.closest('[data-m26-approve]');
      var no = e.target.closest('[data-m26-reject]');
      var target = ok ? ok.dataset.m26Approve : (no ? no.dataset.m26Reject : null);
      if (!target) return;
      emitAck('voice26_approve_mic',
        { roomId: v26.room && v26.room.id, targetId: target, approve: !!ok })
        .then(function () {
          v26.requests = v26.requests.filter(function (r) { return String(r.id) !== String(target); });
          renderVoiceRoom();
          toast(ok ? '已同意她上麦' : '已拒绝，她还在旁听');
        })
        .catch(function (err) { showErr('m26VrErr', err); });
    });
    $('m26VrApply').addEventListener('click', applyMic26);
    $('m26VrMute').addEventListener('click', toggleMute26);
    $('m26VrDown').addEventListener('click', function () {
      emitNoAck('voice26_apply_mic', { roomId: v26.room && v26.room.id, on: false });
      stopMic26();
      v26.onMic = false;
      var mine = v26.members.filter(function (m) { return String(m.id) === String(v26.myId); })[0];
      if (mine) mine.onMic = false;
      renderVoiceRoom();
      toast('已下麦，回到旁听');
    });
    $('m26VrInvite').addEventListener('click', function () {
      if (!v26.room) return;
      copyText(inviteLink(v26.room.id), '邀请链接已复制，发给她点开直接进房');
    });
    $('m26VrListenSw').addEventListener('click', function () {
      var next = !this.classList.contains('on');
      var sw = this; sw.disabled = true;
      emitAck('voice26_toggle_listen', { roomId: v26.room && v26.room.id, allowListen: next })
        .then(function (res) {
          var on = res.allowListen != null ? !!res.allowListen : next;
          sw.classList.toggle('on', on);
          if (v26.room) v26.room.allowListen = on;
          toast(on ? '已开放旁听，路过的姐妹能进来听' : '已关旁听，只有拿到链接的人能进');
        })
        .catch(function (err) { showErr('m26VrErr', err); })
        .then(function () { sw.disabled = false; });
    });
    $('m26VrClose').addEventListener('click', function () {
      if (!window.confirm('确定关房？房里的人都会退出，邀请链接也会失效。')) return;
      emitAck('voice26_close', { roomId: v26.room && v26.room.id })
        .then(function () { exitVoiceRoom('房已关'); })
        .catch(function (err) { showErr('m26VrErr', err); });
    });
    $('m26VrLeave').addEventListener('click', function () {
      if (window.confirm('确定退出房间？退出后就听不到她们说话了。')) {
        emitNoAck('voice26_leave', { roomId: v26.room && v26.room.id });
        exitVoiceRoom('已退出房间');
      }
    });
    $('m26VrMicHelp').addEventListener('click', function () {
      if (typeof window.modal === 'function') {
        window.modal('麦克风打不开',
          '微信、推特等内置浏览器常不给麦克风权限。先复制链接去系统浏览器打开。' +
          '安卓：地址栏点锁头 → 权限 → 麦克风 → 允许。iPhone：设置 → Safari → 麦克风 → 允许。' +
          '还是不行就先旁听打字，也能玩。');
      }
    });
  }
  function inviteLink(roomId) {
    return location.origin + '/?room26=' + encodeURIComponent(roomId);
  }
  function loadVoiceRooms() {
    var box = $('m26VoiceList');
    if (!box) return;
    emitAck('voice26_list', {}).then(function (res) {
      clearErr('m26VoiceErr');
      renderVoiceList(res.rooms || res.list || []);
    }).catch(function (err) {
      box.innerHTML = '<div class="m26-box"><p class="m26-small">房间列表没加载出来。</p></div>';
      showErr('m26VoiceErr', err);
    });
  }
  function renderVoiceList(rooms) {
    var box = $('m26VoiceList');
    if (!box) return;
    box.replaceChildren();
    var MOOD_CN = { random: '暧昧拉扯', normal: '浅浅闲聊', adult: '直接聊骚', ziwei: '紫薇着急版', voice: '语音骚话', pic: '美图夜话' };
    if (!rooms.length) {
      box.innerHTML = '<div class="m26-box"><h3>还没有人开房</h3>' +
        '<p class="m26-small">你开第一间，发链接邀她来。</p></div>';
      return;
    }
    var groups = [['官方房', rooms.filter(function(r){return r.official;})],
                  ['姐妹开的房', rooms.filter(function(r){return !r.official;})]];
    groups.forEach(function(g){
      if (!g[1].length) return;
      var h = el('h3','m26-vgroup'); h.textContent = g[0]; box.append(h);
      g[1].forEach(function (r) {
        var id = r.id || r.roomId;
        var full = r.capacity && (r.count || 0) >= r.capacity;
        var mood = MOOD_CN[r.mood] || MOOD_CN[r.topic] || r.mood || '暧昧拉扯';
        var card = el('div', 'm26-box m26-roomcard');
        card.innerHTML =
          '<div class="m26-vtop"><h3>' + esc(r.name || r.title || '姐妹的房间') + '</h3>' +
          '<span class="m26-tag pink">' + esc(mood) + '</span></div>' +
          '<p class="m26-small m26-vhost">' + window.zmAvatar(r.hostProfile || {nickname:r.hostNickname||'官'},'sm') +
          ' 房主 ' + esc(r.hostNickname || r.host || '官方房') + ' ' + window.zmBadges(r.hostBadges || r.badges) + '</p>' +
          '<div class="m26-vmeta"><span>房里 ' + esc(r.count || 0) + (r.capacity ? '/' + esc(r.capacity) : '') + ' 人</span>' +
          '<span>上麦 ' + esc(r.micCount || 0) + '</span>' +
          '<span>' + (r.allowListen === false ? '不开放旁听' : '开放旁听') + '</span>' +
          '<span>' + (r.needApprove === false ? '随便上麦' : '申请上麦') + '</span></div>' +
          '<button type="button" class="m26-btn m26-vjoin" data-m26-vjoin="' + esc(id) + '"' + (full?' disabled':'') + '>' + (full ? '已满' : '进房旁听') + '</button>';
        box.append(card);
      });
    });
  }
  function joinVoiceRoom(roomId) {
    clearErr('m26VoiceErr');
    emitAck('voice26_join', { roomId: roomId, id: roomId }).then(function (res) {
      enterVoiceRoom(res);
    }).catch(function (err) { showErr('m26VoiceErr', err); });
  }
  function enterVoiceRoom(res) {
    var room = res.room || res;
    v26.room = {
      id: room.id || room.roomId || res.roomId,
      name: room.name || room.title || '姐妹的房间',
      mood: room.mood, capacity: room.capacity,
      allowListen: room.allowListen !== false,
      needApprove: room.needApprove !== false,
      hostId: room.hostId || res.hostId
    };
    var s = socket();
    v26.myId = res.myId || room.myId || (s && s.id);
    v26.members = res.members || room.members || [];
    v26.requests = res.requests || [];
    v26.onMic = false; v26.muted = true; v26.pendingMic = false;
    $('m26VoiceRoom').classList.remove('hidden');
    renderVoiceRoom();
    ensurePeers();
    $('m26VoiceRoom').scrollIntoView({ behavior: 'smooth' });
  }
  function isHost26() {
    return !!(v26.room && v26.myId && String(v26.room.hostId) === String(v26.myId));
  }
  function renderVoiceRoom() {
    if (!v26.room) return;
    $('m26VrName').textContent = v26.room.name;
    $('m26VrState').textContent = isHost26()
      ? '你是房主 · 默认闭麦，你点开麦才说话。'
      : (v26.onMic ? '你已上麦 · 随时可闭麦或下麦。' : '你正在旁听 · 默认闭麦，没人能替你打开。');
    var seats = $('m26VrSeats');
    seats.replaceChildren();
    if (v26.members.length <= 1) {
      seats.innerHTML = '<p class="m26-small">房里只有你，等她进来一起说。复制邀请链接发给她。</p>';
    }
    v26.members.forEach(function (m) {
      var mine = String(m.id) === String(v26.myId);
      var row = el('div', 'm26-seat');
      row.innerHTML =
        window.zmAvatar(m, (m.onMic && !m.muted ? 'speaking' : '')) +
        '<div class="m26-grow"><b>' + esc(m.nickname || m.nick || '茉莉') + (mine ? '（你）' : '') + '</b> ' +
          window.zmBadges(m.badges) +
          (String(m.id) === String(v26.room.hostId) ? ' ' + window.zmBadges(['host']) : '') +
          '<br><span class="m26-dot' + (m.onMic && !m.muted ? ' g' : '') + '"></span> ' +
          '<span class="m26-small">' + (m.onMic ? (m.muted ? '已闭麦' : '开麦中') : '旁听') + '</span></div>' +
        (mine ? '' : '<button class="m26-btn sm ghost" data-m26-localmute="' + esc(m.id) + '">静音她</button>') +
        (!mine && isHost26() ? '<button class="m26-btn sm danger" data-m26-kick="' + esc(m.id) + '">踢出</button>' : '');
      seats.append(row);
    });
    var reqBox = $('m26VrRequests');
    reqBox.replaceChildren();
    if (isHost26()) {
      v26.requests.forEach(function (r) {
        var d = el('div', 'm26-req');
        d.innerHTML = '<b>' + esc(r.nickname || '她') + '</b> ' + window.zmBadges(r.badges) +
          ' 申请上麦<br>' +
          '<button class="m26-btn sm" data-m26-approve="' + esc(r.id) + '">同意上麦</button>' +
          '<button class="m26-btn sm ghost" data-m26-reject="' + esc(r.id) + '">拒绝</button>';
        reqBox.append(d);
      });
    }
    var apply = $('m26VrApply');
    apply.classList.toggle('hidden', v26.onMic);
    apply.disabled = v26.pendingMic;
    apply.textContent = v26.pendingMic ? '等房主同意…' : (v26.room.needApprove && !isHost26() ? '申请上麦' : '上麦说话');
    var muteBtn = $('m26VrMute');
    muteBtn.classList.toggle('hidden', !v26.onMic);
    muteBtn.textContent = v26.muted ? '开麦' : '闭麦';
    $('m26VrDown').classList.toggle('hidden', !v26.onMic);
    $('m26VrHost').classList.toggle('hidden', !isHost26());
    var lsw = $('m26VrListenSw');
    if (lsw) lsw.classList.toggle('on', v26.room.allowListen !== false);
  }
  function exitVoiceRoom(msg) {
    stopMic26();
    v26.peers.forEach(function (p) { closePeer26(p); });
    v26.peers.clear();
    v26.room = null; v26.members = []; v26.requests = [];
    v26.onMic = false; v26.pendingMic = false;
    var room = $('m26VoiceRoom');
    if (room) room.classList.add('hidden');
    if (msg) toast(msg);
    loadVoiceRooms();
  }

  /* ---------- 玩家语音房 WebRTC：复用现有 voice_signal 信令 ----------
     与 app.js 固定语音房是两套成员表，所以这里自维护 peer mesh；
     app.js 的 voice_signal 处理在固定房未激活时直接返回，不冲突。 */
  var ICE26 = { iceCandidatePoolSize: 4, iceServers: [
    { urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }
  ] };
  function peer26(id) {
    var p = v26.peers.get(id);
    if (p) return p;
    var pc = new RTCPeerConnection(ICE26);
    var audio = document.createElement('audio');
    audio.autoplay = true; audio.playsInline = true;
    audio.setAttribute('playsinline', '');
    audio.style.display = 'none';
    document.body.append(audio);
    p = { id: id, pc: pc, audio: audio, polite: String(v26.myId) < String(id),
          makingOffer: false, ignoreOffer: false, iceQueue: [] };
    v26.peers.set(id, p);
    pc.ontrack = function (e) {
      var stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      if (audio.srcObject !== stream) audio.srcObject = stream;
      var pr = audio.play();
      if (pr && pr.catch) pr.catch(function () {
        toast('浏览器拦住了声音，点一下页面任意处开启声音', true);
      });
    };
    pc.onicecandidate = function (e) {
      if (e.candidate) emitNoAck('voice_signal', { to: id, data: { ice: e.candidate } });
    };
    pc.onnegotiationneeded = function () {
      p.makingOffer = true;
      pc.setLocalDescription().then(function () {
        emitNoAck('voice_signal', { to: id, data: { sdp: pc.localDescription } });
      }).catch(function () {}).then(function () { p.makingOffer = false; });
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed') { try { pc.restartIce(); } catch (e) {} }
    };
    if (v26.onMic) attachLocal26(p);
    return p;
  }
  function closePeer26(p) {
    try { p.pc.close(); } catch (e) {}
    if (p.audio) p.audio.remove();
  }
  function attachLocal26(p) {
    if (!v26.stream) return;
    var track = v26.stream.getAudioTracks()[0];
    if (!track) return;
    var sender = p.pc.getSenders().filter(function (sd) {
      return sd.track && sd.track.kind === 'audio';
    })[0];
    if (sender) {
      if (sender.track !== track) sender.replaceTrack(track).catch(function () {});
      return;
    }
    var empty = p.pc.getTransceivers().filter(function (t) { return !t.sender.track; })[0];
    if (empty) {
      if (empty.direction === 'recvonly' || empty.direction === 'inactive') empty.direction = 'sendrecv';
      empty.sender.replaceTrack(track).catch(function () {
        try { p.pc.addTrack(track, v26.stream); } catch (e) {}
      });
      return;
    }
    try { p.pc.addTrack(track, v26.stream); } catch (e) {}
  }
  function ensurePeers() {
    if (!v26.room || typeof RTCPeerConnection === 'undefined') return;
    v26.members.forEach(function (m) {
      if (String(m.id) === String(v26.myId)) return;
      if (!v26.onMic && !m.onMic) return;
      var existed = v26.peers.has(m.id);
      var p = peer26(m.id);
      if (v26.onMic) attachLocal26(p);
      else if (!existed && !p.pc.getTransceivers().length) {
        try { p.pc.addTransceiver('audio', { direction: 'recvonly' }); } catch (e) {}
      }
    });
    v26.peers.forEach(function (p, id) {
      if (!v26.members.some(function (m) { return String(m.id) === String(id); })) {
        closePeer26(p); v26.peers.delete(id);
      }
    });
  }
  function onSignal26(from, data) {
    if (!v26.room || !data || String(from) === String(v26.myId)) return;
    var p = peer26(from), pc = p.pc;
    var chain = Promise.resolve();
    if (data.sdp) {
      var collision = data.sdp.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
      p.ignoreOffer = !p.polite && collision;
      if (p.ignoreOffer) return;
      chain = pc.setRemoteDescription(new RTCSessionDescription(data.sdp)).then(function () {
        var q = p.iceQueue.splice(0);
        return q.reduce(function (acc, c) {
          return acc.then(function () { return pc.addIceCandidate(c).catch(function () {}); });
        }, Promise.resolve());
      }).then(function () {
        if (data.sdp.type === 'offer') {
          if (v26.onMic) attachLocal26(p);
          return pc.setLocalDescription().then(function () {
            emitNoAck('voice_signal', { to: from, data: { sdp: pc.localDescription } });
          });
        }
      });
    } else if (data.ice) {
      var cand = new RTCIceCandidate(data.ice);
      if (pc.remoteDescription) chain = pc.addIceCandidate(cand);
      else p.iceQueue.push(cand);
    }
    chain.catch(function () {});
  }
  function stopMic26() {
    if (v26.stream) { v26.stream.getTracks().forEach(function (t) { t.stop(); }); v26.stream = null; }
    v26.peers.forEach(function (p) {
      p.pc.getSenders().forEach(function (sd) {
        try { sd.replaceTrack(null); } catch (e) {}
      });
    });
  }
  function startMic26() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
        typeof RTCPeerConnection === 'undefined') {
      showErr('m26VrErr', new Error('当前浏览器不支持语音通话，复制链接用系统浏览器打开试试'));
      return Promise.resolve(false);
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true }
    }).then(function (stream) {
      v26.stream = stream;
      v26.onMic = true;
      v26.muted = true; /* 上麦默认闭麦，自己点开麦才说话 */
      stream.getAudioTracks().forEach(function (t) { t.enabled = false; });
      renderVoiceRoom();
      ensurePeers();
      toast('已上麦，默认闭麦，点「开麦」说话');
      return true;
    }).catch(function () {
      showErr('m26VrErr', new Error('没拿到麦克风权限。点「麦克风打不开？看引导」，或先旁听打字'));
      return false;
    });
  }
  function applyMic26() {
    if (!v26.room) return;
    clearErr('m26VrErr');
    if (v26.onMic) { /* 下麦回旁听 */
      emitNoAck('voice26_apply_mic', { roomId: v26.room.id, on: false });
      stopMic26();
      v26.onMic = false;
      renderVoiceRoom();
      toast('已下麦，回到旁听');
      return;
    }
    var btn = $('m26VrApply');
    btn.disabled = true;
    emitAck('voice26_apply_mic', { roomId: v26.room.id, on: true }).then(function (res) {
      if (res.pending || res.waiting) {
        v26.pendingMic = true;
        renderVoiceRoom();
        toast('申请已发出，等房主同意');
        return;
      }
      return startMic26();
    }).catch(function (err) { showErr('m26VrErr', err); })
      .then(function () { if (!v26.pendingMic) btn.disabled = false; renderVoiceRoom(); });
  }
  function toggleMute26() {
    if (!v26.onMic || !v26.stream) return;
    v26.muted = !v26.muted;
    v26.stream.getAudioTracks().forEach(function (t) { t.enabled = !v26.muted; });
    emitNoAck('voice26_apply_mic', { roomId: v26.room.id, on: true, muted: v26.muted });
    var mine = v26.members.filter(function (m) { return String(m.id) === String(v26.myId); })[0];
    if (mine) { mine.onMic = true; mine.muted = v26.muted; }
    renderVoiceRoom();
  }

  /* ---------- socket 推送 ---------- */
  function wireSocket(s) {
    s.on('voice_signal', function (d) { if (d) onSignal26(d.from, d.data); });
    s.on('voice26_list_update', function (d) {
      if (d) renderVoiceList(d.rooms || d.list || []);
    });
    s.on('voice26_members', function (d) {
      if (!v26.room || !d) return;
      if (d.roomId && String(d.roomId) !== String(v26.room.id)) return;
      if (d.members) v26.members = d.members;
      if (d.requests) v26.requests = d.requests;
      if (d.room) {
        if (d.room.allowListen != null) v26.room.allowListen = d.room.allowListen;
        if (d.room.hostId) v26.room.hostId = d.room.hostId;
      }
      renderVoiceRoom();
      ensurePeers();
    });
    s.on('voice26_mic_request', function (d) {
      if (!d || !isHost26()) return;
      var req = d.request || d;
      if (!v26.requests.some(function (r) { return String(r.id) === String(req.id); })) {
        v26.requests.push(req);
      }
      renderVoiceRoom();
      toast((req.nickname || '她') + ' 申请上麦');
    });
    s.on('voice26_mic_approved', function () {
      v26.pendingMic = false;
      toast('房主同意了，你上麦了');
      startMic26();
    });
    s.on('voice26_mic_rejected', function () {
      v26.pendingMic = false;
      renderVoiceRoom();
      toast('房主这次没同意，你还在旁听', true);
    });
    s.on('voice26_kicked', function (d) {
      exitVoiceRoom((d && d.message) || '你被房主请出了这间房');
    });
    s.on('voice26_closed', function (d) {
      exitVoiceRoom((d && d.message) || '房主关房了');
    });
    s.on('spectate26_list_update', function (d) {
      if (d) renderSpectateList(d.rooms || d.list || []);
    });
    s.on('spectate26_message', function (d) {
      if (spectate.roomId && d && (!d.roomId || String(d.roomId) === String(spectate.roomId))) {
        appendSpecMsg(d.message || d);
      }
    });
    s.on('spectate26_danmu', function (d) {
      if (spectate.roomId && d && (!d.roomId || String(d.roomId) === String(spectate.roomId))) {
        appendDanmu(d.nickname || d.nick || '茉莉', d.text || '');
      }
    });
    s.on('spectate26_cheer', function (d) {
      if (spectate.roomId && d) appendDanmu(d.nickname || d.nick || '茉莉', (d.emoji || '👏') + ' 喝彩');
    });
    s.on('spectate26_ended', function (d) {
      if (spectate.roomId) {
        toast((d && d.message) || '这局结束了，旁观关闭', true);
        leaveSpectate(false);
      }
    });
    s.on('spectate26_state', function (d) {
      if (!d) return;
      if (d.allow != null) spectate.allow = !!d.allow;
      if (d.spectators != null) spectate.count = d.spectators;
      renderSpecBar(d.open);
    });
    s.on('connect', function () {
      /* 重连后房内成员表以服务端为准；玩家房不自动重进，避免和固定语音房恢复打架 */
      if (v26.room) loadVoiceRooms();
    });
  }

  /* ---------- 约定卡：拦截 #start，保存后再触发原开始 ---------- */
  function injectAgreement() {
    var start = $('start');
    if (!start || start.dataset.m26Agree) return;
    start.dataset.m26Agree = '1';
    /* document 捕获阶段拦截，保证压过 #start 原 onclick（begin） */
    document.addEventListener('click', function (e) {
      if (!e.target.closest || !e.target.closest('#start')) return;
      if (agreementBypass) { agreementBypass = false; return; }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      clearErr('m26AgreeErr');
      $('m26AgreeSkip').classList.add('hidden');
      openModal('m26AgreeModal');
      if (!meLoaded) loadMe(false);
    }, true);
    $('m26AgreeGo').addEventListener('click', function () {
      var topicEl = document.querySelector('input[name="topic"]:checked');
      var payload = {
        play: chipValue('agreePlay'), want: chipValue('agreePlay'),
        accept: chipValue('agreeAccept'), limit: chipValue('agreeAccept'),
        avoid: chipValue('agreeAvoid'), boundaries: chipValue('agreeAvoid'),
        safeWord: $('m26SafeWord').value.trim(),
        topic: topicEl ? topicEl.value : ''
      };
      var btn = this;
      btn.disabled = true;
      clearErr('m26AgreeErr');
      api('/api/m26/agreement', { method: 'POST', body: payload })
        .then(function () {
          if (me) me.agreement = payload;
          closeModal('m26AgreeModal');
          agreementBypass = true;
          start.click(); /* 触发原 onclick begin() */
        })
        .catch(function (err) {
          showErr('m26AgreeErr', err);
          $('m26AgreeSkip').classList.remove('hidden'); /* 存不住明说，由她决定还配不配 */
        })
        .then(function () { btn.disabled = false; });
    });
    $('m26AgreeSkip').addEventListener('click', function () {
      closeModal('m26AgreeModal');
      agreementBypass = true;
      start.click();
    });
  }

  /* ---------- 弹窗动作：开房 / 发帖 / 恢复码 / 同步 / 举报 ---------- */
  function wireModals() {
    $('m26CreateGo').addEventListener('click', function () {
      var name = $('m26RoomName').value.trim() || '今晚陪我聊聊';
      var cap = parseInt(chipValue('roomCap'), 10) || 4;
      var payload = {
        name: name, title: name,
        mood: chipValue('roomMood'),
        capacity: cap, max: cap,
        allowListen: $('m26OptListen').classList.contains('on'),
        needApprove: $('m26OptApprove').classList.contains('on')
      };
      var btn = this;
      btn.disabled = true;
      clearErr('m26CreateErr');
      emitAck('voice26_create', payload).then(function (res) {
        closeModal('m26CreateModal');
        enterVoiceRoom(res);
        if (typeof window.show === 'function') window.show('pageVoice');
        toast('房开好了，复制邀请链接邀她来');
        loadVoiceRooms();
      }).catch(function (err) { showErr('m26CreateErr', err); })
        .then(function () { btn.disabled = false; });
    });
    $('m26PostGo').addEventListener('click', function () {
      var text = $('m26PostText').value.trim();
      var topic = chipValue('postTopic');
      if (!text && !pendingPostImage) { showErr('m26PostErr', new Error('写点什么或带张图再发')); return; }
      var btn = this;
      btn.disabled = true;
      clearErr('m26PostErr');
      api('/api/m26/posts', { method: 'POST', body: { text: text, content: text, topic: topic, image: pendingPostImage || undefined } })
        .then(function () {
          $('m26PostText').value = ''; pendingPostImage=null; var pp=$('m26PostImgPreview'); if(pp)pp.innerHTML=''; var pc=$('m26PostImgClear'); if(pc)pc.classList.add('hidden');
          closeModal('m26PostModal');
          toast('动态已发，姐妹们能看见了');
          feedState.topic = '全部';
          setChips('feedTopic', '全部');
          loadPosts();
        })
        .catch(function (err) { showErr('m26PostErr', err); })
        .then(function () { btn.disabled = false; });
    });
    var pf=$('m26PostImgFile');
    if(pf) pf.addEventListener('change',function(){var file=pf.files&&pf.files[0];if(!file)return;if(file.size>12*1024*1024){showErr('m26PostErr',new Error('图片太大了，选12MB以内的'));return;}
      var img=new Image();img.onload=function(){var scale=Math.min(1,1080/Math.max(img.width,img.height));var c=document.createElement('canvas');c.width=Math.round(img.width*scale);c.height=Math.round(img.height*scale);c.getContext('2d').drawImage(img,0,0,c.width,c.height);pendingPostImage=c.toDataURL('image/jpeg',0.82);URL.revokeObjectURL(img.src);
      $('m26PostImgPreview').innerHTML='<img src="'+pendingPostImage+'" alt="预览" style="max-width:100%;border-radius:16px">';$('m26PostImgClear').classList.remove('hidden');};
      img.onerror=function(){showErr('m26PostErr',new Error('这张图片打不开，换一张'));};img.src=URL.createObjectURL(file);});
    var pcl=$('m26PostImgClear'); if(pcl) pcl.addEventListener('click',function(){pendingPostImage=null;$('m26PostImgPreview').innerHTML='';pcl.classList.add('hidden');var f=$('m26PostImgFile');if(f)f.value='';});
    $('m26CodeGen').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true;
      clearErr('m26CodeErr');
      api('/api/m26/recovery/generate', { method: 'POST', body: {} })
        .then(function (d) {
          var code = d.code || d.recoveryCode || '';
          if (!code) throw new Error('服务端没返回恢复码，这次不算生成成功');
          $('m26CodeValue').value = code;
          toast('恢复码已生成，立刻截图存好，旧码已失效');
          loadMe(true);
        })
        .catch(function (err) { showErr('m26CodeErr', err); })
        .then(function () { btn.disabled = false; });
    });
    $('m26CodeCopy').addEventListener('click', function () {
      var code = $('m26CodeValue').value.trim();
      if (!code) { showErr('m26CodeErr', new Error('先点「生成恢复码」')); return; }
      copyText(code, '恢复码已复制，存到备忘录里');
    });
    $('m26SyncGo').addEventListener('click', function () { setSync(true); });
    $('m26ProfileNick').addEventListener('input', updateProfilePreview);
    $('m26ProfileColors').addEventListener('click', function(){ setTimeout(updateProfilePreview,0); });
    $('m26ProfileIcons').addEventListener('click', function(){ setTimeout(updateProfilePreview,0); });
    var pv=$('m26ProfilePreview'); if(pv) pv.addEventListener('click', function(){ var f=$('m26AvatarFile'); if(f) f.click(); });
    var af=$('m26AvatarFile'); if(af) af.addEventListener('change', function(){ var file=af.files&&af.files[0]; if(!file)return; if(file.size>8*1024*1024){showErr('m26ProfileErr',new Error('照片太大了，选8MB以内的'));return;} var img=new Image(); img.onload=function(){ var c=document.createElement('canvas'); c.width=c.height=256; var x=c.getContext('2d'); var side=Math.min(img.width,img.height); x.drawImage(img,(img.width-side)/2,(img.height-side)/2,side,side,0,0,256,256); pendingAvatarUrl=c.toDataURL('image/jpeg',0.82); URL.revokeObjectURL(img.src); updateProfilePreview(); }; img.onerror=function(){showErr('m26ProfileErr',new Error('这张照片打不开，换一张'))}; img.src=URL.createObjectURL(file); });
    var ac=$('m26AvatarClear'); if(ac) ac.addEventListener('click', function(){ pendingAvatarUrl=null; updateProfilePreview(); });
    $('m26ProfileGo').addEventListener('click', function () {
      var nick=$('m26ProfileNick').value.trim(); if(nick.length<2){showErr('m26ProfileErr',new Error('昵称至少2个字'));return;}
      var btn=this; btn.disabled=true; clearErr('m26ProfileErr');
      api('/api/m26/profile',{method:'POST',body:{nickname:nick,nameCustom:!!(me&&me.profile&&me.profile.nameCustom)||nick!==profileNickAtOpen,avatarColor:chipValue('profileColor')||undefined,avatarIcon:chipValue('profileIcon')||'🌸',avatarUrl:pendingAvatarUrl}})
      .then(function(d){ if(me){me.profile=d.profile;me.nickname=d.profile.nickname;me.needsProfileSetup=false;} closeModal('m26ProfileModal'); toast(d.profile&&d.profile.nameCustom?'名字已固定，不会再随机':'头像已保存，名字还是每次随机'); renderMe(); loadPosts(); loadEncounters(); if(window.loadFriends)window.loadFriends(); })
      .catch(function(err){showErr('m26ProfileErr',err);}).then(function(){btn.disabled=false;});
    });
    $('m26ReportGo').addEventListener('click', function () {
      if (!reportCtx26) { closeModal('m26ReportModal'); return; }
      var reason = chipValue('reportReason');
      var btn = this;
      btn.disabled = true;
      clearErr('m26ReportErr');
      var done = function () {
        closeModal('m26ReportModal');
        toast('举报已提交，后台已收到，对方不会知道');
        reportCtx26 = null;
      };
      var fail = function (err) { showErr('m26ReportErr', err); };
      if (reportCtx26.kind === 'post') {
        api('/api/m26/posts/' + encodeURIComponent(reportCtx26.id) + '/report',
          { method: 'POST', body: { reason: reason } }).then(done, fail)
          .then(function () { btn.disabled = false; });
      } else {
        emitAck('spectate26_report', { roomId: reportCtx26.id, reason: reason })
          .then(done, fail).then(function () { btn.disabled = false; });
      }
    });
  }

  /* ---------- 初始化 ---------- */
  function onMainVisible() {
    loadMe(false);
    if (pendingInviteRoom) {
      var roomId = pendingInviteRoom;
      pendingInviteRoom = null;
      if (typeof window.show === 'function') window.show('pageVoice');
      document.querySelectorAll('#bottomNav button').forEach(function (b) {
        b.classList.toggle('on', b.dataset.nav === 'pageVoice');
      });
      joinVoiceRoom(roomId);
    }
  }
  function init() {
    injectModals();
    injectNavAndFeed();
    injectFriends();
    injectSpectate();
    injectChatToggle();
    injectVoice();
    injectAgreement();
    wireModals();
    socket(); /* 提前挂推送监听；不 connect，等进站后 app.js 连接 */
    var main = $('main');
    if (main) {
      if (!main.classList.contains('hidden')) onMainVisible();
      else {
        var mo = new MutationObserver(function () {
          if (!main.classList.contains('hidden')) { mo.disconnect(); onMainVisible(); }
        });
        mo.observe(main, { attributes: true, attributeFilter: ['class'] });
      }
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else init();
})();
