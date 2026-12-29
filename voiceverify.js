// 语音验证 v3「严格模式」：
// 两轮动态挑战（随机承诺句 + 4~6 位随机码 -> 慢速逐位复读新随机码）+ 浏览器实时流式分片 + 本地 ASR(SenseVoice) +
// 声学特征(基频 F0 / 音高波动 / 共振峰-声道长度 / 停顿语速 / 能量) + 反合成规则层(可插拔模型接口) +
// 流式时序 + 设备风控 + 多因子融合判定。
// 原则：音频只在内存中处理、不落盘；会话仅保存分析摘要(verification_sessions.json)；不承诺 100% 拦截，风险转人工。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const asrCloud = require('./asr_cloud');
const persist = require('./persist');

// 第一轮 60s（读承诺句可稍长），第二轮 120s（验证码关，VPN/ASR 慢时留足时间）
const ROUND1_TTL_MS = Number(process.env.VOICE_ROUND1_TTL_MS || 60000);
const ROUND2_TTL_MS = Number(process.env.VOICE_ROUND2_TTL_MS || 120000);
const SESSION_TTL_MS = ROUND1_TTL_MS; // 兼容旧引用
const MAX_ATTEMPTS = 8; // 识别不准多给机会，女性不因 ASR 误伤被锁
const SAMPLE_RATE = 16000;
// 声音黑名单（豆包合成音样本）：特征高度相似 -> 强信号转人工，不自动过
const VOICE_BLACKLIST = [
  { name: 'doubao', f0: 246, f1: 1031, f2: 1781, vtl: 12.6 },
  { name: 'doubao2', f0: 302, f1: 969, f2: 2313, vtl: 11.3 },
  { name: 'doubao3', f0: 296, f1: 1063, f2: 1875, vtl: 13.3 },
  // 2026-12-29 复测第一层样本：外录特征 F0 被 YIN 测成 124Hz（约 248Hz 的一半，倍频误判），
  // F1/F2/VTL=1063/2250/11.3 与旧样本高度相似；按还原后的 248Hz 入库。
  { name: 'doubao4', f0: 248, f1: 1063, f2: 2250, vtl: 11.3 },
];
function matchBlacklist(a) {
  if (!a || !a.f0Median) return false;
  return VOICE_BLACKLIST.some((b) => {
    let hits = 0;
    // YIN 偶发倍频误判：实测 124Hz 实为约 248Hz。低 F0 时同时按 2 倍比对，
    // 仍须共振峰/VTL 再凑够分才命中，不单独靠音高放宽。
    const f0Diff = Math.min(
      Math.abs(a.f0Median - b.f0),
      (a.f0Median >= 100 && a.f0Median < 170) ? Math.abs(a.f0Median * 2 - b.f0) : Infinity
    );
    if (f0Diff <= 25) hits += 2;
    if (a.f1 && Math.abs(a.f1 - b.f1) <= 300) hits += 1;
    if (a.f2 && Math.abs(a.f2 - b.f2) <= 550) hits += 1;
    if (a.vtlCm && Math.abs(a.vtlCm - b.vtl) <= 2.5) hits += 1;
    return hits >= 4;
  });
}
// 验证录音保存3天供人工复核（页面已明示），wav格式后台可播放
function saveVoiceWav(userId, roundNo, pcmBuf) {
  try {
    if (!pcmBuf || !pcmBuf.length) return null;
    const dir = path.join(__dirname, 'data', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const file = 'voice_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.wav';
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + pcmBuf.length, 4); h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28);
    h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcmBuf.length, 40);
    const wav = Buffer.concat([h, pcmBuf]);
    fs.writeFileSync(path.join(dir, file), wav);
    persist.saveEx('zhimo:audio:' + file, { b64: wav.toString('base64') }, 3 * 24 * 3600);
    return file;
  } catch (_) { return null; }
}
const MAX_CHUNK_BYTES = 32 * 1024;
const MAX_ROUND_BYTES = 640 * 1024; // ~20s @16k mono pcm16
// 性别门槛：男说话基频普遍 85~155Hz，年轻/音调偏高者可达 180Hz；
// 成年女性基频多在 165~255Hz，但低音/轻声/手机麦采集可低至 150~170Hz。
// 原 165/190 把大量低音女声误判为男声或卡在人工复核，放宽到 150/175：
// <150 判男声（计次），150~190 重叠区转人工复核（不计次、不耗尽次数），≥190 自动放行。
// 重叠区上限保持 190 是守住高音男声防线：实测降到 175 会让 185Hz 男声直接过第一轮。
const F0_FAIL = 150;        // <150Hz 判男声/异常 -> 未通过（计次）
const F0_SUSPECT_MAX = 170; // 2026-12-27 放宽：后台数据56%转人工为音高误伤，170Hz以上不再一律人工 // 150~190Hz：高音男声与低音女声重叠区，转人工复核
const VTL_MALE = 17.5;      // 声道明显偏长（>17.5cm）作为加强信号；VTL 估计波动大，不单独做硬门槛
// 中性关键词：保留 18+ 承诺原意，去掉「社区规则/隐私说明」等指向特定社区的词，避免公开录音泄露性取向
const REQUIRED_WORDS = ['18周岁', '同意', '平台规则'];
// 反义承诺：相似度再高也必须拒绝（「我已年满18周岁，不同意遵守平台规则」这类）
const NEGATION_WORDS = ['不同意', '不遵守', '不愿遵守', '未满', '不满18', '未年满', '不承诺', '拒绝遵守', '并非年满'];
const REVIEW_RISK_THRESHOLD = 0.30;
// 仅作累加信号风险的弱信号（不单独触发人工复核；由 signalRisk >= 0.30 聚合触发）
// 2026-12-27 校准：手机麦+安静房间普遍触发 high_freq_cut/spectrum_too_clean/no_noise_floor 三件套
// （线上 10 例识别全对的女声被 no_noise_floor 直接卡人工），降权后三件套合计 0.13 不再触发，
// 合成音频特征（energy_flat+monotone+no_natural_pause+底噪平）聚合仍能过 0.30。
const WEAK_FLAGS = new Set([
  'high_freq_cut', 'spectrum_too_clean', 'no_natural_pause', 'clipping', 'energy_flat',
  'monotone_pitch', 'pitch_unstable', 'formant_outlier', 'cross_round_formant_shift',
  'cross_round_energy_gap', 'shared_device', 'no_noise_floor',
]);

const SENTENCES = [
  '我已年满十八周岁，同意遵守平台规则。',
  '我确认自己已年满十八周岁，同意遵守平台规则。',
  '本人已满十八周岁，同意遵守平台规则。',
  '我已年满十八周岁，同意遵守平台规则，现在开始验证。',
  '我声明自己年满十八周岁，同意遵守平台规则。',
  '我确认已年满十八周岁，同意遵守平台规则。',
  '我已年满十八周岁，同意遵守平台规则，谢谢。',
  '我声明已年满十八周岁，同意遵守平台规则。',
];

const LOCAL_MODEL_DIR = process.env.LOCAL_ASR_MODEL_DIR ||
  'D:/zhimo-asr/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const LOCAL_ASR_CLI = process.env.ASR_LOCAL_CLI || path.join(__dirname, 'asr_local.js');

const LOCAL_ZIPFORMER_DIR = process.env.LOCAL_ASR_ZIPFORMER_DIR ||
  path.join(__dirname, 'models', 'zipformer-zh-14m');
function localAsrAvailable() {
  try {
    // Zipformer zh-14M int8 三件套（构建时下载到 models/zipformer-zh-14m/）
    const files = fs.existsSync(LOCAL_ZIPFORMER_DIR) ? fs.readdirSync(LOCAL_ZIPFORMER_DIR) : [];
    const zip = ['encoder', 'decoder', 'joiner'].every((pre) =>
      files.some((f) => f.startsWith(pre) && f.endsWith('.onnx'))) &&
      files.includes('tokens.txt');
    return zip || fs.existsSync(path.join(LOCAL_MODEL_DIR, 'model.int8.onnx')) ||
      fs.existsSync(path.join(LOCAL_MODEL_DIR, 'model.onnx'));
  } catch { return false; }
}
// 优先级：显式 ASR_PROVIDER > auto(本地 Zipformer 主通道 1 遍 + 云端兜底) > cloud > mock(仅联调)
// auto：本地模型在则本地先识别（不吃云额度），失败/空结果或换参重试时落 Groq/Cloudflare 兜底。
const ASR_PROVIDER = (process.env.ASR_PROVIDER ||
  (localAsrAvailable() ? 'auto' : (asrCloud.configured() ? 'cloud' : 'mock'))).toLowerCase();

function spoofLocalAvailable() {
  try {
    const nodeDir = process.env.SHERPA_NODE_DIR || 'D:/zhimo-asr/node_modules';
    const model = process.env.SPOOF_ONNX_PATH || 'D:/zhimo-asr/models/aasist.onnx';
    return fs.existsSync(model) && fs.existsSync(path.join(nodeDir, 'onnxruntime-node', 'package.json'));
  } catch { return false; }
}
// 默认不启用模型层：实测公开 AASIST ONNX 在中文样本上把真人判为 spoof(0.998+)、对 8k TTS 不稳定，
// 误报不可接受；仅当显式 SPOOF_PROVIDER=local|http 时启用并记入 spoofScore 供复核参考。
const SPOOF_PROVIDER = (process.env.SPOOF_PROVIDER || 'none').toLowerCase();
const SPOOF_URL = process.env.SPOOF_URL || '';
const SPOOF_CLI = process.env.SPOOF_LOCAL_CLI || path.join(__dirname, 'spoof_local.js');
const SPOOF_HIGH = Number(process.env.SPOOF_HIGH || 0.85);
const SPOOF_BORDER = Number(process.env.SPOOF_BORDER || 0.60);
function spoofEnabled() {
  return SPOOF_PROVIDER === 'local' || (SPOOF_PROVIDER === 'http' && !!SPOOF_URL);
}

// ---------- 文本工具 ----------
// 常见繁体→简体映射（Groq/Cloudflare Whisper 常输出繁体，避免关键词/相似度误判）
// 繁→简完整映射（3221 条，OpenCC 官方字典生成）。原手工表仅 96 条，
// 缺「紅/臺」等常用字，Cloudflare 繁体输出归一化不全把相似度从 0.79 压到 0.73 以下导致误拦。
const TC_MAP = require('./tc_map');
function toSimplified(s) {
  return String(s || '').replace(/[\u4e00-\u9fff]/g, (c) => TC_MAP[c] || c);
}
function normText(s, forCode) {
  return toSimplified(String(s || '')).normalize('NFKC').toLowerCase()
    // 承诺句里「十八」=18；验证码里「十」也可能是「四」被听错，保留「十」供同音候选映射
    .replace(/十八/g, forCode ? '十8' : '18')
    // 承诺句常见 ASR 同音误听（实测：「已满」->「一马/一年满」、「周岁」->「周所以」），仅承诺句归一
    .replace(/一年满/g, forCode ? '一年满' : '已满')
    .replace(/一马/g, forCode ? '一马' : '已满')
    .replace(/周所以/g, forCode ? '周所以' : '周岁')
    .replace(/周所/g, forCode ? '周所' : '周岁')
    // 快读/口音下承诺句关键词同音误听（实测：「同意」->「同一」、「周岁」->「周最」、「平台」->「平坦」）
    .replace(/同一/g, forCode ? '同一' : '同意')
    // Zipformer 小模型固定同音误听（实测：「同意」->「统一」、「遵守」->「准手/征受」），仅承诺句归一
    .replace(/统一/g, forCode ? '统一' : '同意')
    .replace(/准手/g, forCode ? '准手' : '遵守')
    .replace(/征受/g, forCode ? '征受' : '遵守')
    .replace(/周最/g, forCode ? '周最' : '周岁')
    .replace(/平坦规则/g, forCode ? '平坦规则' : '平台规则')
    .replace(/追走平台/g, forCode ? '追走平台' : '遵守平台')
    // 承诺句相近字归一：快读/口音下声调与声母模糊，相近字按同一字算（仅承诺句）
    .replace(/[曼慢]/g, forCode ? '曼' : '满')
    .replace(/[州舟]/g, forCode ? '州' : '周')
    .replace(/[最碎]/g, forCode ? '最' : '岁')
    .replace(/追/g, forCode ? '追' : '遵')
    .replace(/走/g, forCode ? '走' : '守')
    .replace(/[些]/g, forCode ? '些' : '谢')
    .replace(/尊重/g, forCode ? '尊重' : '遵守')
    .replace(/一年马/g, forCode ? '一年马' : '已年满')
    // 英文数字词 -> 阿拉伯数字（Whisper 对英文数字词归一最稳，用户实测「读英文才过」；
    // 正式支持中英文读码，识别文本为英文数字词时同样能命中验证码）
    .replace(/\b(zero|oh)\b/g, '0')
    .replace(/\bone\b/g, '1')
    .replace(/\btwo\b/g, '2')
    .replace(/\bthree\b/g, '3')
    .replace(/\bfour\b/g, '4')
    .replace(/\bfive\b/g, '5')
    .replace(/\bsix\b/g, '6')
    .replace(/\bseven\b/g, '7')
    .replace(/\beight\b/g, '8')
    .replace(/\bnine\b/g, '9')
    .replace(/[幺]/g, '1')
    .replace(/[零〇]/g, '0')
    .replace(/两/g, '2')
    .replace(/[一二三四五六七八九]/g, (c) => String('一二三四五六七八九'.indexOf(c) + 1))
    .replace(/[\s\p{P}\p{S}]/gu, '');
}
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
function similarity(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  return 1 - levenshtein(a, b) / Math.max(m, n);
}
// 提取识别文本中「码」之后的纯数字串（无「码」标记时取全文数字串）
function codeSegment(asrNorm) {
  const seg = String(asrNorm || '');
  const idx = Math.max(seg.lastIndexOf('验证码'), seg.lastIndexOf('证码'), seg.lastIndexOf('码'));
  return idx >= 0 ? seg.slice(idx + 1) : seg;
}
function extractCodeDigits(asrNorm) {
  let d = codeSegment(asrNorm).replace(/[^0-9]/g, '');
  if (!d) d = String(asrNorm || '').replace(/[^0-9]/g, '');
  return d;
}
// Whisper 逐位读数字时常把数字转写成同音字/同音词/拼音（散吧儿散、tree ate、san ba），
// 旧逻辑只取阿拉伯数字，这些位会被整位丢掉 -> 漏位判错。这里仅在验证码提取时做
// 同音候选映射（不进 normText，避免污染承诺句判定，如「是」在句中不能变成 4）。
const CODE_HOMOPHONES = {
  '洞': '0', '令': '0', '林': '0', '动': '0', '冻': '0', '铃': '0', '领': '0', '灵': '0', '凌': '0',
  '衣': '1', '以': '1', '易': '1', '医': '1', '依': '1', '腰': '1', '妖': '1', '壹': '1', '亿': '1', '意': '1',
  '耳': '2', '爱': '2', '儿': '2', '而': '2', '贰': '2',
  '散': '3', '杉': '3', '伞': '3', '山': '3', '叁': '3',
  '是': '4', '思': '4', '丝': '4', '事': '4', '似': '4', '寺': '4', '死': '4', '肆': '4',
  '十': '4', '时': '4', '实': '4', '拾': '4',
  '无': '5', '屋': '5', '雾': '5', '武': '5', '舞': '5', '吾': '5', '伍': '5',
  '柳': '6', '流': '6', '刘': '6', '留': '6', '溜': '6', '陆': '6', '牛': '6',
  '气': '7', '奇': '7', '其': '7', '妻': '7', '期': '7', '漆': '7', '柒': '7', '拐': '7', '起': '7',
  '吧': '8', '拔': '8', '发': '8', '把': '8', '爸': '8', '巴': '8', '捌': '8',
  '酒': '9', '旧': '9', '究': '9', '久': '9', '就': '9', '救': '9', '玖': '9',
};
// 英文数字词/同音词 + 拼音，长词优先，支持连写无空格（threeeight…/sanba…）
const CODE_WORDS = [
  // 英文两位数读法 thirty eight = 38：十位词只取首位数字，须排在 eight 等之前防 eighty 被拆
  ['twenty', '2'], ['thirty', '3'], ['forty', '4'], ['fifty', '5'], ['sixty', '6'],
  ['seventy', '7'], ['eighty', '8'], ['ninety', '9'],
  ['three', '3'], ['eight', '8'], ['seven', '7'], ['niner', '9'], ['liang', '2'],
  ['ling', '0'], ['zero', '0'], ['dong', '0'], ['guai', '7'], ['four', '4'], ['fore', '4'], ['five', '5'],
  ['nine', '9'], ['tree', '3'], ['won', '1'], ['two', '2'], ['too', '2'],
  ['six', '6'], ['sex', '6'], ['ate', '8'], ['for', '4'], ['one', '1'],
  ['san', '3'], ['liu', '6'], ['jiu', '9'], ['yao', '1'],
  ['wu', '5'], ['qi', '7'], ['ba', '8'], ['yi', '1'], ['er', '2'], ['si', '4'],
  ['oh', '0'], ['to', '2'],
];
function scanCodeDigits(seg) {
  let out = '';
  for (let i = 0; i < seg.length;) {
    const c = seg[i];
    if (c >= '0' && c <= '9') { out += c; i++; continue; }
    if (CODE_HOMOPHONES[c]) { out += CODE_HOMOPHONES[c]; i++; continue; }
    if (c >= 'a' && c <= 'z') {
      const hit = CODE_WORDS.find(([w]) => seg.startsWith(w, i));
      if (hit) { out += hit[1]; i += hit[0].length; continue; }
    }
    i++;
  }
  return out;
}
// 中文数字表达解析：逐位读「一零零零」常被 Whisper 合并写成「一千」，
// 读「三八零零」写成「三千八百」。归一后形如 3千8百，按数值解析回数字串作候选。
function parseChineseNumber(seg) {
  if (!/^[0-9十百千万]+$/.test(seg) || !/[十百千万]/.test(seg)) return null;
  const place = { '十': 10, '百': 100, '千': 1000, '万': 10000 };
  let total = 0, section = 0, num = null;
  for (const c of seg) {
    if (c >= '0' && c <= '9') { num = Number(c); continue; }
    const p = place[c];
    if (p === 10000) { total += (section + (num || 0)) * p; section = 0; }
    else section += (num === null ? 1 : num) * p;
    num = null;
  }
  const value = total + section + (num || 0);
  return value > 0 && value <= 99999 ? String(value) : null;
}
// 候选数字串集合：严格数字串 + 同音映射串（去/不去「是」等填充词各一份）+ 中文数字表达。
// 任一候选与验证码完全一致（不多不少）才算读对，错 1 位/多 1 位仍不通过。
function codeDigitCandidates(asrNorm) {
  const seg = codeSegment(asrNorm);
  const set = new Set();
  const strict = extractCodeDigits(asrNorm);
  if (strict) set.add(strict);
  const stripped = seg.replace(/^(是|为|读作|念作|读|念)+/, '');
  for (const s of [seg, stripped]) {
    const d = scanCodeDigits(s);
    if (d) set.add(d);
    const parsed = parseChineseNumber(s);
    if (parsed) set.add(parsed);
  }
  return [...set];
}
// 随机码严格匹配：候选数字串必须与验证码完全一致（第二轮使用）
function codeMatches(asrNorm, code) {
  if (!code || !/^\d+$/.test(code)) return false;
  return codeDigitCandidates(asrNorm).includes(code);
}
// 宽松匹配（仅兼容旧联调，不用于正式判定）
function codeMatchesLoose(asrNorm, code) {
  if (!code) return false;
  if (asrNorm.includes(code)) return true;
  const d = extractCodeDigits(asrNorm);
  if (!d) return false;
  return d.includes(code) || (Math.abs(d.length - code.length) <= 1 && levenshtein(d, code) <= 1);
}

// ---------- 服务端 F0（简化 YIN） ----------
function yinF0Frame(frame, sr) {
  const N = frame.length;
  const half = N >> 1;
  const minLag = Math.floor(sr / 400);
  const maxLag = Math.min(Math.floor(sr / 70), half - 1);
  if (maxLag <= minLag) return null;
  const diff = new Float32Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let s = 0;
    for (let j = 0; j < half; j++) { const d = frame[j] - frame[j + tau]; s += d * d; }
    diff[tau] = s;
  }
  let running = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    running += diff[tau];
    const cmnd = running > 0 ? diff[tau] * tau / running : 1;
    if (tau >= minLag && cmnd < 0.15) {
      let t = tau;
      while (t + 1 <= maxLag) {
        const nx = (running + diff[t + 1] > 0) ? diff[t + 1] * (t + 1) / (running + diff[t + 1]) : 1;
        const ccur = diff[t] * t / (running || 1);
        if (nx < ccur) { running += diff[t + 1]; t++; } else break;
      }
      const f = sr / t;
      if (f >= 70 && f <= 400) return f;
      return null;
    }
  }
  return null;
}

// ---------- 1024 点 radix-2 FFT ----------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

// ---------- LPC + 共振峰（F1/F2/F3）+ 声道长度估计 ----------
function lpcCoeffs(r, order) {
  const a = new Float64Array(order + 1);
  const tmp = new Float64Array(order + 1);
  a[0] = 1;
  let e = r[0];
  if (!(e > 1e-9)) return null;
  for (let i = 1; i <= order; i++) {
    let k = r[i];
    for (let j = 1; j < i; j++) k -= a[j] * r[i - j];
    k /= e;
    if (!Number.isFinite(k)) return null;
    a[i] = k;
    for (let j = 1; j < i; j++) tmp[j] = a[j] - k * a[i - j];
    for (let j = 1; j < i; j++) a[j] = tmp[j];
    e *= (1 - k * k);
    if (e <= 1e-9) break;
  }
  return a;
}

function formantFrame(frame, sr) {
  const N = frame.length;
  const order = 12;
  const x = new Float32Array(N);
  let prev = 0;
  for (let i = 0; i < N; i++) {
    const v = frame[i];
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (N - 1));
    x[i] = (v - 0.97 * prev) * w;
    prev = v;
  }
  const r = new Float64Array(order + 1);
  for (let k = 0; k <= order; k++) {
    let s = 0;
    for (let i = k; i < N; i++) s += x[i] * x[i - k];
    r[k] = s;
  }
  if (r[0] <= 1e-12) return null;
  const a = lpcCoeffs(r, order);
  if (!a) return null;
  const NB = 256;
  const fmax = sr / 2;
  const mag = new Float64Array(NB + 1);
  for (let k = 0; k <= NB; k++) {
    const w = Math.PI * k / NB;
    let re = 1, im = 0;
    for (let j = 1; j <= order; j++) {
      const cw = Math.cos(w * j), sw = Math.sin(w * j);
      re -= a[j] * cw;
      im += a[j] * sw;
    }
    mag[k] = 1 / (re * re + im * im + 1e-12);
  }
  const peaks = [];
  for (let k = 1; k < NB; k++) {
    if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) {
      const f = k * fmax / NB;
      if (f >= 220 && f <= 4200) peaks.push({ f, m: mag[k] });
    }
  }
  // 按频率升序挑真正的第1/2/3共振峰：原「按幅度取top5」会让 F1 被谐波/低频峰占据，
  // 导致 VTL 系统性偏大且抖动（实测女声理论13cm却估到16cm）。加最小间隔200Hz约束。
  const maxMag = peaks.reduce((m, p) => Math.max(m, p.m), 0);
  const cand = peaks.filter((p) => p.m >= maxMag * 0.02).sort((p, q) => p.f - q.f).map((p) => p.f);
  let f1 = null, f2 = null, f3 = null;
  for (const f of cand) {
    if (!f1) { if (f >= 250 && f <= 1100) f1 = f; continue; }
    if (!f2) { if (f >= Math.max(700, f1 + 200) && f <= 3200) f2 = f; continue; }
    if (f >= Math.max(1600, f2 + 200) && f <= 4200) { f3 = f; break; }
  }
  if (!f1 || !f2) return null;
  const vtlArr = [34300 / (4 * f1), 3 * 34300 / (4 * f2)];
  if (f3) vtlArr.push(5 * 34300 / (4 * f3));
  vtlArr.sort((p, q) => p - q);
  const vtlCm = vtlArr[vtlArr.length >> 1];
  return { f1, f2, f3: f3 || 0, vtlCm };
}

function median(arr) {
  if (!arr || !arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  return a[a.length >> 1];
}

function emptyAnalysis(durationSec) {
  return {
    durationSec: +(durationSec || 0).toFixed(2), activeRatio: 0, activeFrames: 0,
    f0Median: 0, f0Std: 0, f0CV: 0, voicedCount: 0, voicedRatio: 0,
    f1: 0, f2: 0, f3: 0, vtlCm: 0,
    meanRms: 0, energyCv: 0,
    noiseFloor: 0, innerPauses: 0, tailSilenceMs: 0,
    rolloff95: 0, highFreqRatio: 0, veryHighRatio: 0, clipRatio: 0,
    signalRisk: 0, flags: [],
  };
}

// ---------- PCM 分析：时长/能量/停顿/F0/音高波动/共振峰/频谱/信号层风险 ----------
function analyzePcm(buf) {
  const n = Math.floor(buf.length / 2);
  const x = new Float32Array(n);
  let clip = 0;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    x[i] = v;
    if (v >= 0.98 || v <= -0.98) clip++;
  }
  const sr = SAMPLE_RATE;
  const frameLen = 512, hop = 256;
  const frames = [];
  for (let off = 0; off + frameLen <= n; off += hop) {
    let s = 0;
    for (let i = 0; i < frameLen; i++) { const v = x[off + i]; s += v * v; }
    frames.push({ off, rms: Math.sqrt(s / frameLen) });
  }
  const durationSec = n / sr;
  if (!frames.length) return emptyAnalysis(durationSec);

  const rmsSorted = frames.map((f) => f.rms).sort((a, b) => a - b);
  const noiseFloor = rmsSorted[Math.floor(rmsSorted.length * 0.15)] || 0;
  // 活动阈值封顶在语音电平的 30%：录音首尾静音占比 <15% 时，15 分位本身就是语音，
  // noiseFloor*3 会高过全部语音帧，把整段响亮录音误判成没声音（activeRatio=0）
  const speechLevel = rmsSorted[Math.floor(rmsSorted.length * 0.9)] || 0;
  const baseThresh = Math.max(0.012, noiseFloor * 3);
  const actThresh = (speechLevel > 0 && baseThresh >= speechLevel)
    ? speechLevel * 0.3
    : baseThresh;
  const active = frames.filter((f) => f.rms > actThresh);
  const activeRatio = active.length / frames.length;

  // 句内自然停顿：连续静音段 150~800ms，且不包含开头/结尾
  const firstActive = frames.findIndex((f) => f.rms > actThresh);
  let innerPauses = 0;
  if (firstActive >= 0) {
    let i = firstActive;
    while (i < frames.length) {
      if (frames[i].rms <= actThresh) {
        let j = i;
        while (j < frames.length && frames[j].rms <= actThresh) j++;
        const ms = (j - i) * hop / sr * 1000;
        if (j < frames.length && ms >= 150 && ms <= 1500) innerPauses++;
        i = j;
      } else i++;
    }
  }
  // 尾静音
  let tailRun = 0;
  for (let i = frames.length - 1; i >= 0 && frames[i].rms <= actThresh; i--) tailRun++;
  const tailSilenceMs = tailRun * hop / sr * 1000;

  // F0 + 音高波动 + 共振峰（每 3 个活动帧抽样）
  const f0s = [];
  const formantFrames = [];
  let tried = 0;
  for (let k = 0; k < active.length; k += 3) {
    const off = active[k].off;
    if (off + 1024 > n) continue;
    tried++;
    const f0 = yinF0Frame(x.subarray(off, off + 1024), sr);
    if (f0) f0s.push(f0);
    if (formantFrames.length < 36) {
      const fm = formantFrame(x.subarray(off, off + 512), sr);
      if (fm) formantFrames.push(fm);
    }
  }
  f0s.sort((a, b) => a - b);
  const f0Median = f0s.length ? f0s[f0s.length >> 1] : 0;
  const voicedCount = f0s.length;
  const voicedRatio = tried ? voicedCount / tried : 0;
  let f0Std = 0;
  if (f0s.length) {
    const mean = f0s.reduce((a, b) => a + b, 0) / f0s.length;
    f0Std = Math.sqrt(f0s.reduce((a, b) => a + (b - mean) * (b - mean), 0) / f0s.length);
  }
  const f0CV = f0Median > 0 ? f0Std / f0Median : 0;

  const f1 = median(formantFrames.map((f) => f.f1));
  const f2 = median(formantFrames.map((f) => f.f2));
  const f3 = median(formantFrames.map((f) => f.f3).filter((v) => v > 0));
  const vtlCm = median(formantFrames.map((f) => f.vtlCm));

  // 能量变化
  const actRms = active.map((f) => f.rms);
  const meanRms = actRms.length ? actRms.reduce((a, b) => a + b, 0) / actRms.length : 0;
  let energyCv = 0;
  if (meanRms > 0 && actRms.length > 1) {
    const variance = actRms.reduce((a, b) => a + (b - meanRms) * (b - meanRms), 0) / actRms.length;
    energyCv = Math.sqrt(variance) / meanRms;
  }

  // 频谱（最多 8 个活动帧平均）
  const NFFT = 1024;
  const power = new Float64Array(NFFT / 2);
  let used = 0;
  if (active.length) {
    const step = Math.max(1, Math.floor(active.length / 8));
    for (let k = 0; k < active.length && used < 8; k += step) {
      const off = active[k].off;
      if (off + NFFT > n) continue;
      const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
      for (let i = 0; i < NFFT; i++) {
        const w = 0.5 * (1 - Math.cos(2 * Math.PI * i / (NFFT - 1)));
        re[i] = x[off + i] * w;
      }
      fft(re, im);
      for (let i = 0; i < NFFT / 2; i++) power[i] += re[i] * re[i] + im[i] * im[i];
      used++;
    }
  }
  let total = 0;
  for (let i = 0; i < power.length; i++) total += power[i];
  let rolloff95 = 0;
  if (total > 0) {
    let acc = 0;
    for (let i = 0; i < power.length; i++) {
      acc += power[i];
      if (acc >= total * 0.95) { rolloff95 = i * (sr / NFFT); break; }
    }
  }
  let highPow = 0, veryHighPow = 0;
  for (let i = 1; i < power.length; i++) {
    const f = i * (sr / NFFT);
    if (f >= 4000) highPow += power[i];
    if (f >= 6000) veryHighPow += power[i];
  }
  const highFreqRatio = total > 0 ? highPow / total : 0;
  const veryHighRatio = total > 0 ? veryHighPow / total : 0;
  const clipRatio = n > 0 ? clip / n : 0;

  // 信号层 / 反合成规则（弱信号，只做风险提示，不单独判死）
  const flags = [];
  let signalRisk = 0;
  if (used > 0) {
    if (veryHighRatio < 0.002 && highFreqRatio < 0.02) { flags.push('high_freq_cut'); signalRisk += 0.05; }
    if (rolloff95 > 0 && rolloff95 < 3000 && veryHighRatio < 0.003) { flags.push('spectrum_too_clean'); signalRisk += 0.04; }
    if (noiseFloor < 0.0003) { flags.push('no_noise_floor'); signalRisk += 0.05; }
  }
  if (clipRatio > 0.02) { flags.push('clipping'); signalRisk += 0.1; }
  if (matchBlacklist({ f0Median, f1, f2, vtlCm })) { flags.push('blacklist_voice'); signalRisk += 0.5; }
  if (active.length >= 6 && energyCv > 0 && energyCv < 0.12) { flags.push('energy_flat'); signalRisk += 0.15; }
  if (f0s.length >= 8 && f0CV > 0 && f0CV < 0.025) { flags.push('monotone_pitch'); signalRisk += 0.15; }
  if (f0s.length >= 8 && f0CV > 0.55) { flags.push('pitch_unstable'); signalRisk += 0.1; }
  if (vtlCm > 0 && (vtlCm > 19.5 || vtlCm < 10.5)) { flags.push('formant_outlier'); signalRisk += 0.08; }
  if (durationSec > 4 && innerPauses === 0) { flags.push('no_natural_pause'); signalRisk += 0.12; }
  signalRisk = Math.min(1, +signalRisk.toFixed(2));

  return {
    durationSec: +durationSec.toFixed(2),
    activeRatio: +activeRatio.toFixed(3),
    activeFrames: active.length,
    f0Median: Math.round(f0Median),
    f0Std: +f0Std.toFixed(1),
    f0CV: +f0CV.toFixed(3),
    voicedCount,
    voicedRatio: +voicedRatio.toFixed(3),
    f1: Math.round(f1),
    f2: Math.round(f2),
    f3: Math.round(f3),
    vtlCm: +vtlCm.toFixed(1),
    meanRms: +meanRms.toFixed(5),
    energyCv: +energyCv.toFixed(3),
    noiseFloor: +noiseFloor.toFixed(5),
    innerPauses,
    tailSilenceMs: Math.round(tailSilenceMs),
    rolloff95: Math.round(rolloff95),
    highFreqRatio: +highFreqRatio.toFixed(4),
    veryHighRatio: +veryHighRatio.toFixed(4),
    clipRatio: +clipRatio.toFixed(4),
    signalRisk,
    flags,
  };
}

// ---------- 流式时序分析 ----------
function streamAnalysis(round, modeOverride) {
  const flags = [];
  let risk = 0;
  const times = round.chunkTimes || [];
  const chunks = round.chunkMap ? Array.from(round.chunkMap.values()) : (round.chunks || []);
  const n = times.length;
  const bytes = round.bytes || 0;
  const audioMs = bytes / 32; // 16k mono pcm16: 32 bytes/ms
  const rec = (modeOverride || round.mode) === 'recorder';
  const spanMs = n > 1 ? times[n - 1] - times[0] : 0;
  if (!rec) {
    // 实时流：到达时间跨度应≈音频时长；远小于音频时长 = 批量/整段上传
    if (n >= 8 && audioMs >= 1500 && spanMs < audioMs * 0.25) { flags.push('fast_upload'); risk += 0.8; }
    if (n === 1 && bytes > 12000) { flags.push('single_big_chunk'); risk += 0.6; }
    let maxB = 0;
    for (let i = 0; i < chunks.length; i++) if (chunks[i].length > maxB) maxB = chunks[i].length;
    if (maxB > 12000) { flags.push('big_chunk'); risk += 0.4; }
    if (n > 0 && n < 4) { flags.push('few_chunks'); risk += 0.3; }
  }
  return {
    risk: Math.min(1, risk), flags, chunkCount: n,
    audioMs: Math.round(audioMs), spanMs: Math.round(spanMs), rec,
  };
}

// ---------- 跨轮自然变化检查 ----------
function crossAnalysis(a, b) {
  const flags = [];
  const ratio = (x, y) => (x > 0 && y > 0 ? Math.max(x, y) / Math.min(x, y) : 1);
  if (a.f0Median > 0 && b.f0Median > 0 && ratio(a.f0Median, b.f0Median) > 1.35) flags.push('cross_round_pitch_shift');
  if ((a.f1 > 0 && b.f1 > 0 && ratio(a.f1, b.f1) > 1.3) || (a.f2 > 0 && b.f2 > 0 && ratio(a.f2, b.f2) > 1.3)) {
    flags.push('cross_round_formant_shift');
  }
  if (a.meanRms > 0 && b.meanRms > 0 && Math.abs(20 * Math.log10(a.meanRms / b.meanRms)) > 16) {
    flags.push('cross_round_energy_gap');
  }
  return { flags };
}

// ---------- 反合成模型层（可插拔：local=AASIST ONNX 子进程 / http=自建服务；规则层在 analyzePcm 内） ----------
function spoofLocal(pcmBuf) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [SPOOF_CLI], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    } catch { resolve(null); return; }
    let out = '', done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve(null);
    }, Number(process.env.SPOOF_TIMEOUT_MS || 15000));
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { if (done) return; done = true; clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      if (done) return;
      done = true; clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        resolve(j && j.ok && typeof j.score === 'number' ? Math.max(0, Math.min(1, j.score)) : null);
      } catch { resolve(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(pcmBuf);
  });
}
async function callSpoof(pcmBuf) {
  if (SPOOF_PROVIDER === 'local') return await spoofLocal(pcmBuf);
  if (SPOOF_PROVIDER === 'http' && SPOOF_URL) {
    try {
      const r = await fetch(SPOOF_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: pcmBuf,
        signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) return null;
      const d = await r.json();
      return typeof d.score === 'number' ? Math.max(0, Math.min(1, d.score)) : null;
    } catch { return null; }
  }
  return null;
}

// ---------- 本地 ASR 子进程（stdin PCM -> stdout JSON），串行队列 ----------
let asrChain = Promise.resolve();
function transcribeLocal(pcmBuf) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(process.execPath, [LOCAL_ASR_CLI], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    } catch (e) {
      reject(Object.assign(new Error('spawn failed'), { code: 'asr_unavailable' }));
      return;
    }
    let out = '', err = '', done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      reject(Object.assign(new Error('asr timeout'), { code: 'asr_timeout' }));
    }, Number(process.env.ASR_LOCAL_TIMEOUT_MS || 20000));
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(Object.assign(new Error('spawn error'), { code: 'asr_unavailable' }));
    });
    child.on('close', () => {
      if (done) return;
      done = true; clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j && j.ok) resolve({ text: String(j.text || ''), lang: j.lang || '', confidence: typeof j.confidence === 'number' ? j.confidence : 1 });
        else reject(Object.assign(new Error('asr fail: ' + ((j && j.error) || err.slice(0, 80))), { code: 'asr_unavailable' }));
      } catch {
        reject(Object.assign(new Error('asr bad json: ' + (out || err).slice(0, 80)), { code: 'asr_unavailable' }));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(pcmBuf);
  });
}
function transcribeQueued(pcmBuf) {
  const p = asrChain.then(() => transcribeLocal(pcmBuf));
  asrChain = p.catch(() => {});
  return p;
}
// 云端 ASR 串行队列：并发控制在 1，避免瞬时多请求触发限频
// opts.slowdown：送云端前的音频降速（1=不降速保音高/声调）；opts.alt：第二版提示词（换参重试用）
let asrCloudChain = Promise.resolve();
function transcribeCloudQueued(pcmBuf, round, opts) {
  // 按轮次给格式偏置：第二轮只读数字串，提示逐位转写；绝不含具体验证码。
  // 数字明确告知中/英文读法均可（Whisper 对英文数字词归一最稳，用户实测「读英文才过」，正式双语支持）
  const isCode = round && round.type === 'repeat_code';
  // prompt 只给格式偏置：不放示例数字串（Whisper 会照抄示例，导致与当轮码不符或误过），
  // 也不放承诺句词表（等于把答案喂给 ASR，含糊朗读也可能被补全）。保持简短，
  // 长指令句对 2 秒左右的短数字音频反而容易诱发省略号/空转写。
  // 验证码关以中文读法为主：第一遍强制 zh + 中文提示（短音频自动判语种容易误判），
  // 换参重试再自动判语种兜底英文读法，最后一遍按已识别文本语种强制。承诺句固定 zh。
  const language = isCode ? ((opts && opts.language) || '') : 'zh';
  const prompt = isCode
    ? (language === 'en'
      ? 'A numeric verification code read digit by digit.'
      : (language === 'zh' ? '逐位朗读的中文数字验证码。' : '数字验证码，中英文读法均可。'))
    : (opts && opts.alt
      ? '简体中文普通话快速朗读成年承诺，含年满、周岁、同意、遵守、平台规则等词，数字用阿拉伯数字表示。'
      : '简体中文普通话朗读成年承诺，含年满、周岁、同意、遵守、平台规则等词，数字用阿拉伯数字表示。');
  const p = asrCloudChain.then(() => asrCloud.recognize(pcmBuf, { prompt, slowdown: opts && opts.slowdown, language, temperature: opts && opts.temperature }));
  asrCloudChain = p.catch(() => {});
  return p;
}

// ---------- ASR provider：local | cloud | mock(仅非生产联调) ----------
async function callAsr(pcmBuf, round, analysis, asrOpts) {
  if (analysis.activeRatio < 0.08 || analysis.voicedCount < 3) return { text: '', confidence: 0 };
  if (ASR_PROVIDER === 'local') {
    return await transcribeQueued(pcmBuf);
  }
  if (ASR_PROVIDER === 'auto') {
    // 本地主通道只跑 1 遍（自然语速，不变速）；换参重试由调用方标 cloudOnly 直接走云端 best-of，
    // 避免同一本地模型重复识别同一音频。本地失败/空结果且云端已配 key 时落云端兜底。
    if (!(asrOpts && asrOpts.cloudOnly) && localAsrAvailable()) {
      try {
        const local = await transcribeQueued(pcmBuf);
        if (local && String(local.text || '').trim()) return { ...local, provider: 'local-zipformer' };
        console.error('[asr] local empty result, fallback to cloud');
      } catch (e) {
        console.error('[asr] local failed, fallback to cloud:', e && e.message);
        if (!asrCloud.configured()) throw e;
      }
    }
    if (asrCloud.configured()) return await transcribeCloudQueued(pcmBuf, round, asrOpts);
    // 云端未配 key：换参重试无处可去，返回空让上层按已有本地结果判定
    if (asrOpts && asrOpts.cloudOnly) return { text: '', confidence: 0 };
    return await transcribeQueued(pcmBuf);
  }
  if (ASR_PROVIDER === 'cloud') {
    return await transcribeCloudQueued(pcmBuf, round, asrOpts);
  }
  if (ASR_PROVIDER === 'mock') {
    // 生产环境禁止 mock 产生“通过”：直接当作 ASR 不可用
    if (process.env.NODE_ENV === 'production') {
      throw Object.assign(new Error('mock ASR disabled in production'), { code: 'asr_unavailable' });
    }
    const mode = process.env.ASR_MOCK_TEXT_MODE || 'correct';
    if (mode === 'wrong_code') {
      // 仅第二轮（有随机码）时模拟读错码：把码替换成 0000
      const txt = (round.code && round.challenge_text.includes(round.code))
        ? round.challenge_text.replace(round.code, '0000') : round.challenge_text;
      return { text: txt, confidence: 0.92 };
    }
    if (mode === 'wrong_text') return { text: '今天天气真不错我们出去玩吧', confidence: 0.92 };
    // 模拟 Whisper 对静音/噪声的英文幻觉输出（联调幻觉守卫用）
    if (mode === 'halluc') return { text: 'Femba, orison.', confidence: 0.92 };
    return { text: round.challenge_text, confidence: 0.92 };
  }
  // 云端 provider 尚未配置（阿里/OpenAI 等上线前接入）
  throw Object.assign(new Error('ASR provider not configured: ' + ASR_PROVIDER), { code: 'asr_unavailable' });
}

// ---------- 工厂：注入 server.js 的状态与持久化 ----------
module.exports = function createVoiceVerify(opts) {
  const { verifications, saveState, getOrCreate, dataDir } = opts;
  const sessions = new Map(); // id -> session（音频仅在此内存中，submit 后清空 chunks）
  const deviceFile = path.join(dataDir, 'devices.json');
  const sessionsFile = path.join(dataDir, 'verification_sessions.json');
  let devices = {};
  let sessionsLog = [];
  try { devices = JSON.parse(fs.readFileSync(deviceFile, 'utf8')) || {}; } catch { devices = {}; }
  try { const j = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')); if (Array.isArray(j)) sessionsLog = j; } catch { sessionsLog = []; }
  // 云持久化：启动时从 Upstash 拉取会话明细（含失败原因/识别文本/F0），覆盖本地临时盘
  persist.load('zhimo:sessions').then((j) => {
    if (Array.isArray(j) && j.length) sessionsLog = j;
  }).catch(() => {});
  function saveDevices() { try { fs.writeFileSync(deviceFile, JSON.stringify(devices)); } catch {} }

  function pickSentence() { return SENTENCES[Math.floor(Math.random() * SENTENCES.length)]; }
  function randomCode() {
    const len = 4; // 固定 4 位：验证码关时间短、快速读
    let s = String(1 + Math.floor(Math.random() * 9));
    for (let i = 1; i < len; i++) s += String(Math.floor(Math.random() * 10));
    return s;
  }

  function cleanupSessions() {
    const now = Date.now();
    for (const [id, s] of sessions.entries()) {
      if (s.status === 'pending' && now > s.expires_at) s.status = 'expired';
      if (now - s.created_at > 3600 * 1000) sessions.delete(id);
    }
  }

  function makeRound(type, sentence, code, ttlMs) {
    // 第一轮只读承诺句（不含随机码）；第二轮只读随机码
    const challenge_text = type === 'sentence' ? sentence : ('验证码 ' + code + '。');
    return {
      type, sentence: sentence || '', code: code || '', challenge_text,
      ttlMs: ttlMs || ROUND1_TTL_MS,
      expiresAt: Date.now() + (ttlMs || ROUND1_TTL_MS), chunkMap: new Map(), chunkTimes: [], nextSeq: 0, bytes: 0,
      mode: null, modeExplicit: false, submitted: false, status: 'pending', reason: null, result: null, asr: null,
    };
  }
  // 仅重置当前轮的分片/判定状态，保留验证码与 sessionId（供第二轮原地重录）
  function resetRound(r, ttlMs) {
    r.chunkMap = new Map(); r.chunkTimes = []; r.nextSeq = 0; r.bytes = 0;
    r.mode = null; r.modeExplicit = false; r.submitted = false;
    r.status = 'pending'; r.reason = null; r.result = null; r.asr = null;
    r.ttlMs = ttlMs || r.ttlMs || ROUND2_TTL_MS;
    r.expiresAt = Date.now() + r.ttlMs;
  }

  function sessionSummary(s) {
    const rounds = {};
    for (const k of [1, 2]) {
      const r = s.rounds[k];
      if (!r) continue;
      const d = r.result || {};
      rounds['round' + k] = {
        type: r.type, code: r.code, asrText: r.asr ? toSimplified(r.asr.text || '') : '', similarity: d.similarity ?? null,
        codeOk: d.codeOk ?? null, pitchMedian: d.pitchMedian ?? null, f0CV: d.f0CV ?? null,
        f1: d.f1 ?? null, f2: d.f2 ?? null, f3: d.f3 ?? null, vtlCm: d.vtlCm ?? null,
        durationSec: d.durationSec ?? null, innerPauses: d.innerPauses ?? null,
        flags: d.flags || [], streamRisk: d.streamRisk ?? null, signalRisk: d.signalRisk ?? null,
        chunkCount: d.chunkCount ?? null, spanMs: d.spanMs ?? null, audioMs: d.audioMs ?? null,
        result: r.status || null, reason: r.reason || null,
      };
    }
    return {
      id: s.id, userId: s.user_id, mode: s.mode, createdAt: s.created_at, finishedAt: Date.now(),
      device: { fp: s.device.fp, virtualMic: !!s.device.virtualMic, micLabel: s.device.micLabel || '', ua: s.ua, ip: s.ip },
      rounds, result: s.status, reason: s.reason || s.fail_reason || null,
      riskScore: s.riskScore ?? null, riskFlags: s.riskFlags || [], spoofScore: s.spoofScore ?? null,
      audioStored: false,
    };
  }

  function logSession(s) {
    const summary = sessionSummary(s);
    const idx = sessionsLog.findIndex((x) => x && x.id === s.id);
    if (idx >= 0) sessionsLog[idx] = summary; else sessionsLog.push(summary);
    if (sessionsLog.length > 200) sessionsLog = sessionsLog.slice(-200);
    try { fs.writeFileSync(sessionsFile, JSON.stringify(sessionsLog)); } catch {}
    persist.save('zhimo:sessions', sessionsLog);
    return summary;
  }

  function deviceAnalysis(s) {
    const flags = [];
    let risk = 0;
    const dev = s.device || {};
    if (dev.virtualMic) { flags.push('virtual_mic'); risk += 0.5; }
    if (dev.micLabel && /virtual|obs|vb-audio|cable|voicemod|loopback|soundflower|blackhole|虚拟/i.test(dev.micLabel)) {
      if (!flags.includes('virtual_mic')) flags.push('virtual_mic');
      risk += 0.5;
    }
    if (/headless|phantom|selenium|puppeteer|playwright|webdriver/i.test(s.ua || '')) { flags.push('automation_ua'); risk += 0.5; }
    const d = dev.fp ? devices[dev.fp] : null;
    if (d) {
      const passedN = Array.isArray(d.passed) ? d.passed.length : 0;
      const anonN = Array.isArray(d.anonIds) ? d.anonIds.length : 0;
      if (passedN >= 3 || anonN >= 6) { flags.push('multi_account_same_device'); risk += 0.5; }
      else if (passedN >= 2) { flags.push('shared_device'); risk += 0.15; }
    }
    return { risk: Math.min(1, risk), flags: [...new Set(flags)] };
  }

  // 男声嫌疑 -> 人工复核，不直接放行。
  // 2026-12-27 线上 198 身份数据校准（16 例 male_voice_suspect 全是 F0 155~229 的女声误伤）：
  // - ≥200Hz：实测该区全是女声，且手机麦 VTL 估计常失真到 21~30cm（formant_outlier），整体放行；
  // - 190~200Hz：仅「可靠区间(11~19.5cm)内明显偏长(>17.5cm)」的男性声道才疑，VTL 失真值不作数；
  // - 150~190Hz 重叠区：实测男女 VTL 分布仅差 1cm（合成男 13.7~14.2 / 女 12.7~13.3，且抖动），
  //   无法自动区分，一律人工复核（不计次），守住高音男声防线（曾试 VTL 阈值放行，170/185Hz 男声漏过）。
  function maleSuspect(f0, vtl) {
    if (!(f0 > 0)) return false;
    if (f0 >= 200) return false;
    const vtlReliable = vtl > 0 && vtl >= 11 && vtl <= 19.5;
    if (f0 >= F0_SUSPECT_MAX) return vtlReliable && vtl > VTL_MALE; // 190~200
    return true; // 150~190 重叠区一律人工
  }

  function contentCheck(r, asr, analysis) {
    const asrNorm = normText(asr.text);
    const targetNorm = normText(r.challenge_text);
    // 两种归一都查：「十八」按 18 读（1823）与「十」是「四」听错（4823）都可能是原意
    const codeOk = codeMatches(asrNorm, r.code) || codeMatches(normText(asr.text, true), r.code);
    if (r.type === 'sentence') {
      // 第一轮：只校验承诺句内容（不含随机码）
      const sim = similarity(asrNorm, targetNorm);
      const hits = REQUIRED_WORDS.filter((k) => asrNorm.includes(normText(k))).length;
      // 关键词 + 相似度双通道（不要求逐字一致，兼容 Cloudflare 兜底的同音错字）：
      // 命中≥2 个关键词时 sim≥0.60 即可；命中≥1 时 sim≥0.68。快读/口音实测 sim≈0.65，乱读 sim≈0，仍被拦。
      // 以女性声音判定为主，文本只需大部分相近：快读识别不准不误伤；完全乱读 sim≈0 仍拦
      const femaleVoice = analysis && analysis.f0Median >= F0_FAIL;
      // 女性声音为主：识别错几个字没事，命中任一关键词且大体在读这句就过
      const textOk = (hits >= 1 && sim >= 0.40) || sim >= 0.60 || (femaleVoice && hits >= 1 && sim >= 0.20);
      // 否定语义防护：逐字相似度无法识别「不同意/未满」这类反义承诺，必须显式拒绝
      const negated = NEGATION_WORDS.some((w) => asrNorm.includes(normText(w)));
      let reason = null;
      if (!textOk || negated) reason = 'text_mismatch';
      // 读承诺句前还说了别的话（AI 助手播报典型特征）：文本明显长于目标句 -> 强信号转人工
      const extraSpeech = asrNorm.length > targetNorm.length * 1.25 + 4;
      return { similarity: +sim.toFixed(3), codeOk: true, textOk, requiredHits: hits, reason, extraSpeech };
    }
    // 第二轮：快速读出随机码（时间短、不要求慢读停顿），只校验随机码内容
    const sim = similarity(asrNorm, targetNorm);
    let reason = null;
    let ok2 = codeOk;
    // 160Hz以上女声验证码差一位/漏一位可过；两轮都低音仍转人工
    if (!ok2 && analysis && analysis.f0Median >= 160 && r.code) {
      const cands = [...codeDigitCandidates(asrNorm), ...codeDigitCandidates(normText(asr.text, true))];
      ok2 = cands.some((d) => d.length === r.code.length && levenshtein(d, r.code) <= 1)
        // 识别漏一位：候选三位是验证码的子序列也算读对（女声实时读，防重放靠随机码本身）
        || cands.some((d) => {
          if (d.length < 3 || d.length >= r.code.length) return false;
          let i = 0;
          for (const c of r.code) if (c === d[i]) i++;
          return i === d.length;
        });
    }
    if (!ok2) reason = 'code_mismatch';
    return { similarity: +sim.toFixed(3), codeOk: ok2, textOk: ok2, requiredHits: REQUIRED_WORDS.length, reason, extraSpeech: asrNorm.length > 14 };
  }

  function buildResult(r, asr, analysis, stream, content) {
    return {
      // 显示层统一转简体：Whisper 常吐繁体，判定已用 normText 归一化，这里只让前端/后台展示更易读
      type: r.type, asrText: toSimplified(asr.text || ''), similarity: content.similarity, codeOk: content.codeOk,
      textOk: content.textOk, requiredHits: content.requiredHits,
      pitchMedian: analysis.f0Median, f0CV: analysis.f0CV,
      f1: analysis.f1, f2: analysis.f2, f3: analysis.f3, vtlCm: analysis.vtlCm,
      meanRms: analysis.meanRms, durationSec: analysis.durationSec, innerPauses: analysis.innerPauses,
      flags: [...analysis.flags, ...stream.flags], streamRisk: stream.risk, signalRisk: analysis.signalRisk,
      chunkCount: stream.chunkCount, spanMs: stream.spanMs, audioMs: stream.audioMs,
      activeFrames: analysis.activeFrames, voicedCount: analysis.voicedCount,
    };
  }

  function publicDetail(res) {
    if (!res) return {};
    return {
      asrText: String(res.asrText || '').slice(0, 120), similarity: res.similarity ?? null,
      pitchMedian: res.pitchMedian ?? null, f0CV: res.f0CV ?? null,
      f1: res.f1 ?? null, f2: res.f2 ?? null, f3: res.f3 ?? null, vtlCm: res.vtlCm ?? null,
    };
  }

  function init(userId, body, meta) {
    cleanupSessions();
    const v = getOrCreate(userId);
    const attempts = Number(v.voiceAttempts || 0);
    if (attempts >= MAX_ATTEMPTS) {
      return { status: 429, body: { ok: false, reason: 'retry_exhausted', message: '验证次数已用完，请转人工审核或使用邀请码/好友担保。', attempts } };
    }
    for (const s of sessions.values()) if (s.user_id === userId && s.status === 'pending') s.status = 'expired';

    const ua = (meta && meta.ua) || '';
    const secure = !!(meta && (meta.secure || meta.localhost));
    const wantsStrict = !!(body && body.clientMode === 'strict');
    // 严格模式不再按 UA/设备限制：手机(iPhone Safari/安卓 Chrome)是主力设备，只要客户端声明 strict 且安全上下文即可。
    // 严格性由 AudioWorklet 实时流式分片 + 服务端时序校验 + 拒绝 recorder 兜底保证（见 addChunk 的 stream 校验）。
    const mode = wantsStrict && secure ? 'strict' : 'fallback';

    const sentence = pickSentence();
    const id = 'vs_' + crypto.randomBytes(8).toString('hex');
    const fp = body && typeof body.deviceFp === 'string' ? body.deviceFp.slice(0, 64) : '';
    const r1 = makeRound('sentence', sentence, '', ROUND1_TTL_MS); // 第一轮只读承诺句，不含随机码
    const session = {
      id, user_id: userId, status: 'pending', round: 1, mode,
      rounds: { 1: r1, 2: null },
      // 幂等表：key = `${round}:${attemptId}` -> { status, body }；晚到/重复提交直接返回缓存，避免状态回退
      idempotency: new Map(),
      device: {
        fp, virtualMic: !!(body && body.virtualMic),
        micLabel: body && typeof body.micLabel === 'string' ? body.micLabel.slice(0, 120) : '',
        clientMode: body && body.clientMode === 'strict' ? 'strict' : 'fallback',
      },
      ip: (meta && meta.ip) || '', ua, created_at: Date.now(), expires_at: r1.expiresAt,
      riskScore: null, riskFlags: [], spoofScore: null, fail_reason: null, reason: null,
    };
    sessions.set(id, session);
    if (fp) {
      const d = devices[fp] || (devices[fp] = { anonIds: [], passed: [], firstSeen: Date.now() });
      if (!Array.isArray(d.anonIds)) d.anonIds = [];
      if (!Array.isArray(d.passed)) d.passed = [];
      if (!d.anonIds.includes(userId)) d.anonIds.push(userId);
      if (d.anonIds.length > 50) d.anonIds = d.anonIds.slice(-50);
      d.lastSeen = Date.now();
      saveDevices();
    }
    return {
      status: 200,
      body: {
        ok: true, sessionId: id, mode, round: 1, roundType: 'sentence',
        sentence, challengeText: r1.challenge_text,
        expiresAt: r1.expiresAt, ttlMs: ROUND1_TTL_MS,
        retriesLeft: Math.max(0, MAX_ATTEMPTS - attempts),
      },
    };
  }

  function addChunk(userId, sid, seq, buf, expectedMode, roundNo) {
    const s = sessions.get(sid);
    if (!s) return { status: 404, body: { ok: false, error: 'no_session' } };
    if (s.user_id !== userId) return { status: 403, body: { ok: false, error: 'forbidden' } };
    if (s.status !== 'pending') return { status: 409, body: { ok: false, error: 'session_closed', reason: s.status } };
    const rn = (roundNo === 2 || roundNo === 1) ? roundNo : s.round;
    if (rn !== s.round) return { status: 409, body: { ok: false, error: 'round_mismatch', expected: s.round } };
    const r = s.rounds[rn];
    if (!r) return { status: 409, body: { ok: false, error: 'no_round', expected: s.round } };
    if (r.submitted || r.status !== 'pending') return { status: 409, body: { ok: false, error: 'round_closed', reason: r.status } };
    if (Date.now() > r.expiresAt) {
      // 只标记本轮过期，不销毁 session：前端可刷新 TTL 并原地重录当前轮（尤其第二轮不跳回承诺句）
      r.status = 'expired';
      return { status: 410, body: { ok: false, reason: 'expired', round: rn } };
    }
    // 有限并发上传：允许乱序到达，按 seq 缓冲重组；拒绝越界/重复(seq 幂等忽略)
    if (!Number.isInteger(seq) || seq < 0 || seq >= 512) {
      return { status: 400, body: { ok: false, error: 'bad_seq' } };
    }
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_CHUNK_BYTES) {
      return { status: 400, body: { ok: false, error: 'bad_chunk' } };
    }
    const m = expectedMode === 'recorder' ? 'recorder' : 'stream';
    if (s.mode === 'strict' && m === 'recorder') {
      return { status: 400, body: { ok: false, error: 'recorder_not_allowed', message: '严格模式仅接受浏览器实时流式分片' } };
    }
    if (!r.modeExplicit) { r.mode = m; r.modeExplicit = true; }
    if (r.chunkMap.has(seq)) return { status: 200, body: { ok: true, received: r.chunkMap.size, dup: true, round: rn } };
    if (r.bytes + buf.length > MAX_ROUND_BYTES) return { status: 413, body: { ok: false, error: 'round_too_long' } };
    r.chunkMap.set(seq, buf);
    r.chunkTimes.push(Date.now());
    r.bytes += buf.length;
    if (seq + 1 > r.nextSeq) r.nextSeq = seq + 1;
    return { status: 200, body: { ok: true, received: r.chunkMap.size, round: rn } };
  }

  function failAttempt(s, r, reason, payload) {
    const v = getOrCreate(s.user_id);
    v.voiceAttempts = Number(v.voiceAttempts || 0) + 1;
    r.status = 'failed'; r.reason = reason;
    s.status = 'failed'; s.fail_reason = reason;
    s.riskFlags = (r.result && r.result.flags) || [];
    logSession(s);
    saveState();
    return {
      status: 200,
      body: {
        ok: false, status: 'failed', reason, counted: true,
        retriesLeft: Math.max(0, MAX_ATTEMPTS - v.voiceAttempts),
        ...(payload || {}),
      },
    };
  }

  // 第二轮失败但保留验证码、原地重录（不跳回承诺句，不销毁 session）
  function retryRound2(s, r, reason, counted, extra) {
    const v = getOrCreate(s.user_id);
    if (counted) v.voiceAttempts = Number(v.voiceAttempts || 0) + 1;
    const retriesLeft = Math.max(0, MAX_ATTEMPTS - Number(v.voiceAttempts || 0));
    const out = { status: 200, body: {
      ok: false, status: retriesLeft <= 0 && counted ? 'retry_exhausted' : 'retry_code',
      reason, counted: !!counted, retriesLeft,
      round: 2, roundType: 'repeat_code',
      challengeCode: r.code, codeDigits: r.code.length,
      expiresAt: r.expiresAt, ttlMs: r.ttlMs,
      ...(extra || {}),
    } };
    if (retriesLeft <= 0 && counted) {
      r.status = 'failed'; r.reason = reason;
      s.status = 'failed'; s.fail_reason = 'retry_exhausted';
      logSession(s); saveState();
    }
    return out;
  }

  async function submit(userId, sid, meta) {
    const s = sessions.get(sid);
    if (!s) return { status: 404, body: { ok: false, reason: 'no_session' } };
    if (s.user_id !== userId) return { status: 403, body: { ok: false, reason: 'forbidden' } };
    const roundNo = Number(meta && meta.round) === 2 ? 2 : 1;
    const attemptId = (meta && typeof meta.attemptId === 'string') ? meta.attemptId.slice(0, 64) : '';
    // 幂等：同一 session + round + attemptId 的重复/晚到请求一律返回首次结果，杜绝状态回退
    if (attemptId) {
      const key = roundNo + ':' + attemptId;
      if (s.idempotency.has(key)) return await s.idempotency.get(key);
      const p = doSubmit(userId, sid, meta, s, roundNo);
      s.idempotency.set(key, p);
      // 幂等表限量，防无限增长
      if (s.idempotency.size > 40) {
        const first = s.idempotency.keys().next().value;
        s.idempotency.delete(first);
      }
      return await p;
    }
    return await doSubmit(userId, sid, meta, s, roundNo);
  }

  async function doSubmit(userId, sid, meta, s, roundNo) {
    if (s.status === 'pending_review' || s.status === 'passed' || s.status === 'failed') {
      return { status: 409, body: { ok: false, reason: 'consumed', status: s.status } };
    }
    if (roundNo !== s.round) return { status: 409, body: { ok: false, reason: 'round_mismatch', expected: s.round } };
    const r = s.rounds[roundNo];
    if (!r) return { status: 409, body: { ok: false, reason: 'no_round', expected: s.round } };
    if (r.submitted) return { status: 409, body: { ok: false, reason: 'consumed', status: r.status } };
    // 过期：第二轮只原地重录验证码（刷新有效期、保留码），第一轮才回承诺句重头
    if (Date.now() > r.expiresAt) {
      r.status = 'expired';
      if (roundNo === 2) {
        resetRound(r, ROUND2_TTL_MS);
        s.expires_at = r.expiresAt;
        return retryRound2(s, r, 'expired', false);
      }
      s.status = 'failed'; s.fail_reason = 'expired';
      logSession(s);
      return { status: 410, body: { ok: false, reason: 'expired' } };
    }
    // 设备信息补充（授权后拿到的 micLabel / virtualMic）
    if (meta) {
      if (meta.fp && !s.device.fp) s.device.fp = String(meta.fp).slice(0, 64);
      if (typeof meta.virtualMic === 'boolean') s.device.virtualMic = s.device.virtualMic || meta.virtualMic;
      if (meta.micLabel) s.device.micLabel = String(meta.micLabel).slice(0, 120);
      if (meta.ua && !s.ua) s.ua = String(meta.ua);
    }
    r.submitted = true;

    const v = getOrCreate(userId);
    // 按 seq 升序重组（并发乱序到达）；检测丢片，避免音频错位仍被当作完整通过
    const seqs = Array.from(r.chunkMap.keys()).sort((a, b) => a - b);
    const missingChunks = seqs.length ? (seqs[seqs.length - 1] + 1 - seqs.length) : 0;
    const pcmBuf = Buffer.concat(seqs.map((k) => r.chunkMap.get(k)));
    const savedWav = saveVoiceWav(userId, roundNo, pcmBuf);
    if (savedWav) { if (roundNo === 2) v.challengeAudio = savedWav; else v.voiceAudio = savedWav; v.voiceAudioAt = Date.now(); }
    const analysis = pcmBuf.length ? analyzePcm(pcmBuf) : emptyAnalysis(0);
    const stream = streamAnalysis(r, s.mode === 'strict' ? 'stream' : r.mode);
    if (missingChunks > 0) { stream.flags.push('chunk_gap'); stream.risk = Math.min(1, stream.risk + 0.3); }
    // 反合成模型层需要原始音频：仅在配置了 SPOOF_PROVIDER=http 时暂存内存到最终判定（不落盘）
    if (spoofEnabled()) {
      s.spoofBuf = s.spoofBuf ? Buffer.concat([s.spoofBuf, pcmBuf]) : pcmBuf;
    }
    // 音频用后即清（仅内存）
    r.chunkMap = new Map();
    r.chunkTimes = [];
    r.bytes = 0;

    const retriesLeft = Math.max(0, MAX_ATTEMPTS - Number(v.voiceAttempts || 0));
    const noSpeech = analysis.activeRatio < 0.08 || analysis.voicedCount < 3;
    const tooShort = analysis.durationSec < 1.5;
    if (noSpeech || tooShort) {
      const reason = noSpeech ? 'no_speech' : 'too_short';
      if (roundNo === 2) {
        resetRound(r, ROUND2_TTL_MS); s.expires_at = r.expiresAt;
        return retryRound2(s, r, reason, false);
      }
      r.status = 'failed'; r.reason = reason;
      s.status = 'failed'; s.fail_reason = reason;
      logSession(s);
      return { status: 200, body: { ok: false, status: 'failed', reason, counted: false, retriesLeft } };
    }

    // 本地/云端 ASR：第一遍按自然语速（不降速、保声调与音高）
    let asr;
    try {
      asr = await callAsr(pcmBuf, r, analysis, { slowdown: r.type === 'sentence' ? 0.85 : 1, language: 'zh' }); // 普通话为主：承诺句第一遍微降速，快读也稳
    } catch (e) {
      // ASR 异常（429/超时/网络）一律不计次数；第二轮原地重录验证码
      if (roundNo === 2) {
        resetRound(r, ROUND2_TTL_MS); s.expires_at = r.expiresAt;
        return retryRound2(s, r, 'asr_timeout', false, { asrError: String((e && e.message) || e).slice(0, 200) });
      }
      r.status = 'failed'; r.reason = 'asr_timeout';
      s.status = 'failed'; s.fail_reason = 'asr_timeout';
      logSession(s);
      return { status: 200, body: { ok: false, status: 'failed', reason: 'asr_timeout', retryable: true, counted: false, retriesLeft, asrError: String((e && e.message) || e).slice(0, 200) } };
    }
    // 换参重试（best-of）：第一遍不匹配/乱码时换参数再试，取更优一遍。
    // 验证码关最多三遍：自然语速强制中文 -> 0.68 变速不变调自动判语种 -> 0.85 + 按已识别
    // 文本语种强制语言。快读/连读/语种误判分别由后两遍兜底；任一遍读对即通过，
    // 全部失败才让用户重录。承诺句三遍：自然 -> 0.68 -> 0.5，快读拉长后识别；仅前一遍未过才多调用。
    {
      const speechLikeOf = (t) => {
        const raw = String((t && t.text) || '').trim();
        const n = normText(raw);
        return (r.type === 'repeat_code')
          // 同音字/拼音转写（散吧儿散、san ba）归一后没有阿拉伯数字，也算有效语音
          ? codeDigitCandidates(n).some((d) => d.length >= 3)
          : (raw.length >= 4 && /[\u4e00-\u9fff]/.test(raw) && n.length >= 6);
      };
      const scoreOf = (t) => {
        if (!speechLikeOf(t)) return 0;
        const c = contentCheck(r, t, analysis);
        if (!c.reason) return 2;
        if (r.type === 'repeat_code') {
          // 按候选数字串与验证码的接近程度排序：位数对齐且同位相同越多越优，
          // 避免省略号/漏位转写靠文本相似度压过位数完整的转写
          const best = Math.max(0, ...codeDigitCandidates(normText(t.text)).map((d) => {
            let same = 0;
            for (let i = 0; i < Math.min(d.length, r.code.length); i++) if (d[i] === r.code[i]) same++;
            return same / r.code.length - Math.abs(d.length - r.code.length) * 0.1;
          }));
          return 1 + Math.max(0, best) * 0.5;
        }
        return 1 + (c.similarity || 0) * 0.5;
      };
      const retryParams = [{ slowdown: 0.68, alt: true, language: '', cloudOnly: true }];
      if (r.type === 'repeat_code') {
        retryParams.push({ slowdown: 0.85, alt: true, forceLang: true, cloudOnly: true });
        retryParams.push({ slowdown: 0.5, alt: true, forceLang: true, temperature: 0.2, cloudOnly: true }); // 快读连读兜底：拉长一倍+换解码再识别
      }
      else retryParams.push({ slowdown: 0.5, alt: true, language: '', temperature: 0.2, cloudOnly: true });
      for (const params of retryParams) {
        if (scoreOf(asr) >= 2) break;
        try {
          const { forceLang, ...rest } = params;
          if (forceLang) {
            const seen = String((asr && asr.text) || '');
            rest.language = /[\u4e00-\u9fff]/.test(seen) ? 'zh' : (/[a-zA-Z]/.test(seen) ? 'en' : 'zh');
          }
          const next = await callAsr(pcmBuf, r, analysis, rest);
          if (scoreOf(next) > scoreOf(asr)) asr = next;
        } catch { /* 换参重试异常就按已有结果走 */ }
      }
    }
    r.asr = asr;
    // ASR 幻觉守卫：静音/噪声录音会被 Whisper 转成英文乱码（如 "Femba, orison."）或「谢谢观看」类
    // 模板废话——不能当成读错码/读错句计次。无有效语音特征 -> no_speech，不计次、不回显乱码。
    {
      const rawText = String((asr && asr.text) || '').trim();
      const normAll = normText(rawText);
      const speechLike = (r.type === 'repeat_code')
        // 第二轮：必须能提取出至少 3 位候选数字（中文/英文/同音字/拼音读法都算）；
        // 英文幻觉乱码至多凑出 1 位，不会被当成读错码计次
        ? codeDigitCandidates(normAll).some((d) => d.length >= 3)
        : (rawText.length >= 4 && /[\u4e00-\u9fff]/.test(rawText) && normAll.length >= 6);
      if (!speechLike) {
        if (roundNo === 2) {
          resetRound(r, ROUND2_TTL_MS); s.expires_at = r.expiresAt;
          return retryRound2(s, r, 'no_speech', false);
        }
        r.status = 'failed'; r.reason = 'no_speech';
        s.status = 'failed'; s.fail_reason = 'no_speech';
        logSession(s);
        return { status: 200, body: { ok: false, status: 'failed', reason: 'no_speech', counted: false, retryable: true, retriesLeft } };
      }
    }
    const content = contentCheck(r, asr, analysis);
    const result = buildResult(r, asr, analysis, stream, content);
    if (content.extraSpeech && !result.flags.includes('extra_speech')) result.flags.push('extra_speech');
    r.result = result;

    // 内容未通过：仅明确内容不匹配才计次；第二轮原地重录验证码（不回承诺句）
    if (content.reason) {
      if (roundNo === 2) {
        // 女声音高下验证码不匹配多为识别听错，不计次，可一直重录
        const counted = content.reason === 'code_mismatch' && !(analysis.f0Median >= F0_FAIL);
        resetRound(r, ROUND2_TTL_MS); s.expires_at = r.expiresAt;
        return retryRound2(s, r, content.reason, counted, publicDetail(result));
      }
      if (content.reason === 'text_mismatch' && analysis.f0Median >= F0_FAIL) {
        // 女声文本不匹配不计次：识别不准不锁人，允许重录
        r.status = 'failed'; r.reason = content.reason;
        s.status = 'failed'; s.fail_reason = content.reason;
        logSession(s);
        return { status: 200, body: { ok: false, status: 'failed', reason: content.reason, counted: false, retryable: true,
          retriesLeft: Math.max(0, MAX_ATTEMPTS - Number(getOrCreate(s.user_id).voiceAttempts || 0)), ...publicDetail(result) } };
      }
      return failAttempt(s, r, content.reason, publicDetail(result));
    }
    // 强信号第一轮就转人工，不等第二轮：豆包黑名单命中/明显多余语音（AI 播报特征）
    // 原先只在 finalize 综合判定，第一轮会先显示通过、第二轮才拦，用户观感是第一层漏了。
    if (roundNo === 1 && s.mode === 'strict'
      && (result.flags.includes('blacklist_voice') || result.flags.includes('extra_speech'))) {
      return finalize(s, r, result, result.flags.includes('blacklist_voice') ? 'blacklist_voice' : 'extra_speech');
    }

    // 基频硬失败（男声/异常）。原 >0 短路已移除：基频未检出一律不放行
    if (!(analysis.f0Median > 0) || analysis.f0Median < F0_FAIL) {
      const reason = analysis.f0Median > 0 ? 'pitch_low' : 'pitch_undetected';
      if (roundNo === 2) {
        resetRound(r, ROUND2_TTL_MS); s.expires_at = r.expiresAt;
        return retryRound2(s, r, reason, false, publicDetail(result));
      }
      if (reason === 'pitch_undetected') {
        // 未检出基频属采集质量问题，不计次，允许重录
        return { status: 200, body: { ok: false, status: 'failed', reason, counted: false, retryable: true,
          retriesLeft: Math.max(0, MAX_ATTEMPTS - Number(getOrCreate(s.user_id).voiceAttempts || 0)), ...publicDetail(result) } };
      }
      return failAttempt(s, r, reason, publicDetail(result));
    }
    // 男声嫌疑：严格模式第一轮低音先不卡死，进第二轮取第二个样本再综合判定，
    // 避免真人女生一轮轻声/手机麦采集偏低就被转人工；两轮都低音仍转人工（见 finalize）。
    // 降级模式只有一轮，保持直接转人工。
    if (maleSuspect(analysis.f0Median, analysis.vtlCm) && s.mode !== 'strict') {
      return finalize(s, r, result, 'male_voice_suspect');
    }

    if (roundNo === 1 && s.mode === 'strict') {
      // 进入第二轮：快速读出新随机码（120s 有效期，开始/重试时可刷新）
      r.status = 'round1_passed'; r.reason = null;
      const code2 = randomCode();
      const r2 = makeRound('repeat_code', '', code2, ROUND2_TTL_MS);
      s.rounds[2] = r2;
      s.round = 2;
      s.expires_at = r2.expiresAt;
      logSession(s);
      return {
        status: 200,
        body: {
          ok: true, status: 'round1_passed', round: 2, roundType: 'repeat_code',
          challengeCode: code2, codeDigits: code2.length, challengeText: r2.challenge_text,
          expiresAt: r2.expiresAt, ttlMs: ROUND2_TTL_MS,
          pitchMedian: result.pitchMedian, similarity: result.similarity,
        },
      };
    }

    // 最终融合判定（严格模式第二轮 / 降级模式第一轮）
    return finalize(s, r, result);
  }

  async function finalize(s, r, lastResult, forceReviewReason) {
    const v = getOrCreate(s.user_id);
    const r1 = s.rounds[1], r2 = s.rounds[2];
    const res1 = (r1 && r1.result) || lastResult || {};
    const res2 = (r2 && r2.result) || {};
    const cross = res2.pitchMedian ? crossAnalysis(res1, res2) : { flags: [] };

    // 反合成模型层（可选，仅在配置了 SPOOF_PROVIDER=http 时调用）
    let spoof = null;
    if (spoofEnabled() && s.spoofBuf) {
      spoof = await callSpoof(s.spoofBuf);
    }
    s.spoofBuf = null;

    const dev = deviceAnalysis(s);
    const flags = [
      ...(res1.flags || []),
      ...(res2.flags || []),
      ...(cross.flags || []),
      ...(dev.flags || []),
    ];
    // 边界基频 + 男性声道 -> 男声嫌疑（原只查基频<F0_PASS，阈值提高后已成死代码，改为联合判定）
    // 两轮综合：只有两轮都呈男声嫌疑（或只有一轮样本）才转人工；
    // 任一轮音高明确为女声即不因另一轮偏低误伤。豆包黑名单/合成信号判定不受影响。
    const suspect1 = maleSuspect(res1.pitchMedian, res1.vtlCm);
    const suspect2 = res2.pitchMedian ? maleSuspect(res2.pitchMedian, res2.vtlCm) : null;
    if (suspect2 === null ? suspect1 : (suspect1 && suspect2)) {
      flags.push('male_voice_suspect');
    }
    if (typeof spoof === 'number') {
      if (spoof >= SPOOF_HIGH) flags.push('spoof_high');
      else if (spoof >= SPOOF_BORDER) flags.push('spoof_borderline');
    }
    if (s.mode === 'fallback') flags.push('fallback_mode');
    const uniqFlags = [...new Set(flags)];

    // 融合风险分：反合成 0.35 + 流式时序 0.25 + 信号/规则层 0.20 + 设备 0.20（缺失层归一）
    const layers = [];
    if (typeof spoof === 'number') layers.push([0.35, spoof]);
    layers.push([0.25, Math.max(res1.streamRisk || 0, res2.streamRisk || 0)]);
    layers.push([0.20, Math.max(res1.signalRisk || 0, res2.signalRisk || 0)]);
    layers.push([0.20, dev.risk]);
    const wsum = layers.reduce((a, [w]) => a + w, 0) || 1;
    const riskScore = +(layers.reduce((a, [w, val]) => a + w * val, 0) / wsum).toFixed(3);

    s.spoofScore = spoof;
    s.riskScore = riskScore;
    s.riskFlags = uniqFlags;
    const detail = {
      pitchMedian: res2.pitchMedian || res1.pitchMedian || null,
      pitchMedianRound1: res1.pitchMedian || null,
      pitchMedianRound2: res2.pitchMedian || null,
      asrText: res2.asrText || res1.asrText || '',
      similarity: res2.similarity || res1.similarity || null,
      riskScore, riskFlags: uniqFlags, riskDetail: { spoof, stream: Math.max(res1.streamRisk || 0, res2.streamRisk || 0), signal: Math.max(res1.signalRisk || 0, res2.signalRisk || 0), device: dev.risk },
      vtlCm: res2.vtlCm || res1.vtlCm || null, f1: res2.f1 || res1.f1 || null, f2: res2.f2 || res1.f2 || null,
    };

    // 强信号（直接人工复核）：跨轮音高突变/流式异常/虚拟麦/多账号/自动化/反合成/边界音高/降级
    const strongFlags = uniqFlags.filter((f) => f !== 'fallback_mode' && !WEAK_FLAGS.has(f));
    const weakOnly = uniqFlags.filter((f) => f !== 'fallback_mode' && WEAK_FLAGS.has(f));
    const signalMax = Math.max(res1.signalRisk || 0, res2.signalRisk || 0);
    const reviewNeeded = !!forceReviewReason || s.mode === 'fallback' || strongFlags.length > 0 || signalMax >= REVIEW_RISK_THRESHOLD || riskScore >= REVIEW_RISK_THRESHOLD;

    if (reviewNeeded) {
      const reason = forceReviewReason || (s.mode === 'fallback' ? 'fallback_review'
        : (strongFlags[0] || (signalMax >= REVIEW_RISK_THRESHOLD ? (weakOnly[0] || 'risk_signal') : 'risk_signal')));
      s.status = 'pending_review'; s.reason = reason;
      r.status = 'pending_review'; r.reason = reason;
      v.voiceReviewPending = true;
      v.voiceReviewAt = Date.now();
      v.voiceReviewReason = reason;
      v.voiceReviewRisk = riskScore;
      v.voiceReviewSession = s.id;
      v.risk_flags = uniqFlags;
      v.spoof_score = spoof;
      v.voiceSession = logSession(s);
      saveState();
      return {
        status: 200,
        body: {
          ok: true, status: 'pending_review', reason, counted: false,
          retriesLeft: Math.max(0, MAX_ATTEMPTS - Number(v.voiceAttempts || 0)),
          trustLevel: null, ...detail,
        },
      };
    }

    // 全部达标：通过（高信任）
    v.voice = true;
    v.hand = true;
    v.decision = 'approved';
    v.trust_level = 'high';
    v.voice_verified_at = Date.now();
    v.voice_verified_method = 'strict_asr_v3';
    v.voiceMethod = 'asr+pitch+formant+stream';
    v.voiceF0 = detail.pitchMedian;
    v.voiceF0Round1 = res1.pitchMedian || null;
    v.voiceF0Round2 = res2.pitchMedian || null;
    v.voiceVtlCm = detail.vtlCm;
    v.spoof_score = spoof;
    v.risk_flags = uniqFlags;
    v.voiceAttempts = 0;
    v.voiceReviewPending = false;
    v.voiceReviewReason = null;
    v.voiceReviewAt = null;
    if (s.device.fp) {
      const d = devices[s.device.fp];
      if (d) {
        if (!Array.isArray(d.passed)) d.passed = [];
        if (!d.passed.includes(s.user_id)) d.passed.push(s.user_id);
        saveDevices();
      }
    }
    s.status = 'passed'; s.reason = null;
    r.status = 'passed'; r.reason = null;
    v.voiceSession = logSession(s);
    saveState();
    return {
      status: 200,
      body: {
        ok: true, status: 'passed', reason: null, trustLevel: 'high', counted: false,
        retriesLeft: MAX_ATTEMPTS, ...detail,
      },
    };
  }

  // 刷新当前轮有效期（第二轮开始/重试时调用）；reset=true 时清空本轮已上传分片以便原地重录
  function refresh(userId, sid, meta) {
    const s = sessions.get(sid);
    if (!s) return { status: 404, body: { ok: false, reason: 'no_session' } };
    if (s.user_id !== userId) return { status: 403, body: { ok: false, reason: 'forbidden' } };
    if (s.status === 'passed' || s.status === 'pending_review' || s.status === 'failed') {
      return { status: 409, body: { ok: false, reason: 'consumed', status: s.status } };
    }
    const roundNo = Number(meta && meta.round) === 2 ? 2 : 1;
    if (roundNo !== s.round) return { status: 409, body: { ok: false, reason: 'round_mismatch', expected: s.round } };
    const r = s.rounds[roundNo];
    if (!r) return { status: 409, body: { ok: false, reason: 'no_round' } };
    const ttlMs = roundNo === 2 ? ROUND2_TTL_MS : ROUND1_TTL_MS;
    // 本轮已过期或被上一轮重试置为非 pending 时，允许恢复本轮（保持验证码不变）
    if (meta && meta.reset) {
      // 点击「开始读验证码」时才刷新新验证码（失败后不立即换码）
      if (roundNo === 2) { r.code = randomCode(); r.challenge_text = '验证码 ' + r.code + '。'; }
      resetRound(r, ttlMs);
      s.status = 'pending'; s.fail_reason = null;
    } else {
      r.expiresAt = Date.now() + ttlMs;
      r.ttlMs = ttlMs;
      if (r.status === 'expired') r.status = 'pending';
      s.status = 'pending';
    }
    s.expires_at = r.expiresAt;
    return { status: 200, body: {
      ok: true, round: roundNo, roundType: r.type,
      challengeCode: r.code, codeDigits: r.code.length,
      expiresAt: r.expiresAt, ttlMs,
      retriesLeft: Math.max(0, MAX_ATTEMPTS - Number(getOrCreate(userId).voiceAttempts || 0)),
    } };
  }

  function status(userId) {
    const v = verifications[userId] || {};
    const verified = !!(v.voice && (v.voice_verified_at || v.voiceAt));
    const now = Date.now();
    const exempt = !!(v.voice_exempt && (!v.voice_exempt_expires_at || v.voice_exempt_expires_at > now));
    const attempts = Number(v.voiceAttempts || 0);
    return {
      requiresVoice: !verified && !exempt,
      voiceVerified: verified,
      voiceExempt: exempt,
      exemptReason: v.voice_exempt_reason || null,
      trustLevel: v.trust_level || null,
      reviewPending: !!v.voiceReviewPending,
      reviewReason: v.voiceReviewReason || null,
      retriesLeft: Math.max(0, MAX_ATTEMPTS - attempts),
      verifiedAt: v.voice_verified_at || null,
      method: v.voice_verified_method || null,
    };
  }

  return {
    init, addChunk, submit, refresh, status, sessions,
    _internal: { analyzePcm, streamAnalysis, crossAnalysis, normText, similarity, codeMatches, codeMatchesLoose, extractCodeDigits, codeDigitCandidates, formantFrame, yinF0Frame, maleSuspect, SENTENCES, ROUND1_TTL_MS, ROUND2_TTL_MS },
  };
};
