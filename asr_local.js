// 本地 ASR CLI（子进程）：stdin 读入 16k PCM16 mono 字节流 -> stdout 输出 JSON { ok, text, lang, confidence }
// 主模型：Zipformer zh-14M int8（流式 transducer，三件套约 25MB，models/zipformer-zh-14m/，
// 由 scripts/download-asr-model.js 在构建时下载，不进 GitHub 仓库）。
// 兼容旧 SenseVoice 模型目录（LOCAL_ASR_MODEL_DIR 指向含 model.int8.onnx 的目录时走离线识别，本机开发用）。
// 依赖 sherpa-onnx-node（package.json 依赖，含 linux-x64 原生包约 36MB）；
// 本机开发也可设 SHERPA_NODE_DIR 指向已装好的 node_modules。
// 音频只在内存中处理，不落盘。
const fs = require('fs');
const path = require('path');

function fail(msg) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(msg || 'asr_failed') }));
  process.exit(0);
}

function loadSherpa() {
  try { return require('sherpa-onnx-node'); } catch {}
  const nodeDir = process.env.SHERPA_NODE_DIR || 'D:/zhimo-asr/node_modules';
  return require(path.join(nodeDir, 'sherpa-onnx-node'));
}

function findZipformer(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir);
  const pick = (prefix) => {
    const int8 = files.find((f) => f.startsWith(prefix) && f.endsWith('.int8.onnx'));
    const any = files.find((f) => f.startsWith(prefix) && f.endsWith('.onnx'));
    const f = int8 || any;
    return f ? path.join(dir, f) : '';
  };
  const encoder = pick('encoder'), decoder = pick('decoder'), joiner = pick('joiner');
  const tokens = path.join(dir, 'tokens.txt');
  if (encoder && decoder && joiner && fs.existsSync(tokens)) return { encoder, decoder, joiner, tokens };
  return null;
}

function decodeZipformer(sherpa, model, samples) {
  const rec = new sherpa.OnlineRecognizer({
    modelConfig: {
      transducer: { encoder: model.encoder, decoder: model.decoder, joiner: model.joiner },
      tokens: model.tokens,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    featConfig: { sampleRate: 16000, featureDim: 80 },
    decodingMethod: 'greedy_search',
    enableEndpoint: 0,
  });
  const stream = rec.createStream();
  const CHUNK = 1600;
  for (let i = 0; i < samples.length; i += CHUNK) {
    stream.acceptWaveform({ samples: samples.subarray(i, i + CHUNK), sampleRate: 16000 });
    while (rec.isReady(stream)) rec.decode(stream);
  }
  stream.acceptWaveform({ samples: new Float32Array(8000), sampleRate: 16000 });
  stream.inputFinished();
  while (rec.isReady(stream)) rec.decode(stream);
  const r = rec.getResult(stream) || {};
  return String(r.text || '').trim();
}

function decodeSenseVoice(sherpa, modelDir, samples) {
  const int8 = path.join(modelDir, 'model.int8.onnx');
  const full = path.join(modelDir, 'model.onnx');
  const modelFile = fs.existsSync(int8) ? int8 : (fs.existsSync(full) ? full : '');
  const tokens = path.join(modelDir, 'tokens.txt');
  if (!modelFile || !fs.existsSync(tokens)) return null;
  const rec = new sherpa.OfflineRecognizer({
    modelConfig: {
      senseVoice: { model: modelFile, language: '', useInverseTextNormalization: 1 },
      tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
    featConfig: { sampleRate: 16000, featureDim: 80 },
  });
  const stream = rec.createStream();
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  rec.decode(stream);
  const r = rec.getResult(stream) || {};
  return String(r.text || '').trim();
}

function main() {
  let sherpa;
  try { sherpa = loadSherpa(); } catch (e) { return fail('load_module:' + (e && e.message)); }

  const zipDir = process.env.LOCAL_ASR_ZIPFORMER_DIR || path.join(__dirname, 'models', 'zipformer-zh-14m');
  const zip = findZipformer(zipDir);
  const senseDir = process.env.LOCAL_ASR_MODEL_DIR ||
    'D:/zhimo-asr/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
  if (!zip && !fs.existsSync(path.join(senseDir, 'model.int8.onnx')) &&
      !fs.existsSync(path.join(senseDir, 'model.onnx'))) {
    return fail('model_missing');
  }

  const chunks = [];
  process.stdin.on('data', (d) => chunks.push(d));
  process.stdin.on('end', () => {
    try {
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 2);
      if (n < 400) return fail('too_few_samples');
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(i * 2) / 32768;
      const text = zip ? decodeZipformer(sherpa, zip, samples)
        : decodeSenseVoice(sherpa, senseDir, samples);
      if (text === null) return fail('model_missing');
      process.stdout.write(JSON.stringify({
        ok: true, text, lang: 'zh', confidence: 1,
        model: zip ? 'zipformer-zh-14m-int8' : 'sensevoice',
      }));
    } catch (e) {
      return fail('decode:' + (e && e.message));
    }
  });
}

main();
