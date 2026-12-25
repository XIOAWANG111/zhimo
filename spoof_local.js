// 本地反合成模型（AASIST ONNX）CLI：stdin 读入 16k PCM16 mono -> stdout JSON { ok, score }
// 模型：AASIST (clovaai/aasist) 导出 ONNX，输入 float32 [1, 64600]（16k 4.04s 窗口），输出 logits[2]，索引 0 为 spoof。
// 多窗口 1s 步长取 spoof 概率均值；音频只在内存中处理，不落盘。
const fs = require('fs');
const path = require('path');

function fail(msg) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(msg || 'spoof_failed') }));
  process.exit(0);
}
function isLocalAvailable() {
  try {
    const model = process.env.SPOOF_ONNX_PATH || 'D:/zhimo-asr/models/aasist.onnx';
    const nodeDir = process.env.SHERPA_NODE_DIR || 'D:/zhimo-asr/node_modules';
    return fs.existsSync(model) && fs.existsSync(path.join(nodeDir, 'onnxruntime-node', 'package.json'));
  } catch { return false; }
}
if (require.main !== module) {
  module.exports = { isLocalAvailable };
  return;
}

const modelPath = process.env.SPOOF_ONNX_PATH || 'D:/zhimo-asr/models/aasist.onnx';
const nodeDir = process.env.SHERPA_NODE_DIR || 'D:/zhimo-asr/node_modules';
let ort;
try { ort = require(path.join(nodeDir, 'onnxruntime-node')); } catch (e) { fail('load_ort:' + (e && e.message)); }

const WIN = 64600; // ~4.04s @16k
const HOP = 16000; // 1s

const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', async () => {
  try {
    const buf = Buffer.concat(chunks);
    const n = Math.floor(buf.length / 2);
    if (n < 8000) return fail('too_few_samples');
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = buf.readInt16LE(i * 2) / 32768;
    const sess = await ort.InferenceSession.create(modelPath);
    const inputName = sess.inputNames[0];
    const starts = [];
    if (n <= WIN) starts.push(0);
    else for (let s = 0; s + WIN <= n; s += HOP) starts.push(s);
    if (!starts.length) starts.push(0);
    let sum = 0, count = 0;
    const probs = [];
    for (const st of starts) {
      const w = new Float32Array(WIN);
      const len = Math.min(WIN, n - st);
      for (let i = 0; i < len; i++) w[i] = x[st + i];
      const tensor = new ort.Tensor('float32', w, [1, WIN]);
      const out = await sess.run({ [inputName]: tensor });
      const logits = out[sess.outputNames[0]].data;
      const a = logits[0], b = logits[1];
      const m = Math.max(a, b);
      const pa = Math.exp(a - m), pb = Math.exp(b - m);
      const pSpoof = pa / (pa + pb);
      probs.push(+pSpoof.toFixed(4));
      sum += pSpoof; count++;
    }
    process.stdout.write(JSON.stringify({ ok: true, score: +(sum / count).toFixed(4), windows: count, probs }));
  } catch (e) {
    return fail('run:' + (e && e.message));
  }
});
