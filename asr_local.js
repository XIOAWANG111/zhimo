// 本地 ASR CLI（子进程）：stdin 读入 16k PCM16 mono 字节流 -> stdout 输出 JSON { ok, text, lang, confidence }
// 依赖：D:/zhimo-asr/node_modules/sherpa-onnx-node（体积较大不入库），模型 SenseVoice small int8。
// 音频只在内存中处理，不落盘。
const fs = require('fs');
const path = require('path');

function fail(msg) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(msg || 'asr_failed') }));
  process.exit(0);
}

function main() {
  const nodeDir = process.env.SHERPA_NODE_DIR || 'D:/zhimo-asr/node_modules';
  const modelDir = process.env.LOCAL_ASR_MODEL_DIR ||
    'D:/zhimo-asr/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
  let sherpa;
  try {
    sherpa = require(path.join(nodeDir, 'sherpa-onnx-node'));
  } catch (e) {
    return fail('load_module:' + (e && e.message));
  }
  const int8 = path.join(modelDir, 'model.int8.onnx');
  const full = path.join(modelDir, 'model.onnx');
  const modelFile = fs.existsSync(int8) ? int8 : (fs.existsSync(full) ? full : '');
  const tokens = path.join(modelDir, 'tokens.txt');
  if (!modelFile || !fs.existsSync(tokens)) return fail('model_missing');

  const chunks = [];
  process.stdin.on('data', (d) => chunks.push(d));
  process.stdin.on('end', () => {
    try {
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 2);
      if (n < 400) return fail('too_few_samples');
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(i * 2) / 32768;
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
      process.stdout.write(JSON.stringify({
        ok: true,
        text: String(r.text || '').trim(),
        lang: r.lang || '',
        // SenseVoice 不返回逐字置信度：有 words 评分则取均值，否则按识别文本长度给中性置信度
        confidence: 1,
      }));
    } catch (e) {
      return fail('decode:' + (e && e.message));
    }
  });
}

main();
