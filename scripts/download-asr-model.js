// 构建时下载 Zipformer zh-14M int8 模型到 models/zipformer-zh-14m/（约 25MB，不进 GitHub 仓库）
// 来源：k2-fsa/sherpa-onnx GitHub releases（asr-models 标签）
// Render 构建命令：npm install && node scripts/download-asr-model.js
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');
const os = require('os');

const URL = process.env.ASR_MODEL_URL ||
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2';
const DEST = path.join(__dirname, '..', 'models', 'zipformer-zh-14m');
const KEEP = /\.int8\.onnx$|^tokens\.txt$/;

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'zhimo-build' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects > 5) return reject(new Error('too many redirects'));
        return resolve(download(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  if (fs.existsSync(path.join(DEST, 'tokens.txt')) &&
      fs.readdirSync(DEST).some((f) => f.startsWith('encoder') && f.endsWith('.int8.onnx'))) {
    console.log('[asr-model] already present, skip download');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-model-'));
  const tarball = path.join(tmp, 'model.tar.bz2');
  console.log('[asr-model] downloading', URL);
  await download(URL, tarball);
  const r = spawnSync('tar', ['-xjf', tarball, '-C', tmp], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('tar extract failed (status ' + r.status + ')');
  const inner = fs.readdirSync(tmp).map((d) => path.join(tmp, d))
    .find((d) => fs.statSync(d).isDirectory());
  if (!inner) throw new Error('model dir not found in tarball');
  fs.mkdirSync(DEST, { recursive: true });
  let copied = 0;
  for (const f of fs.readdirSync(inner)) {
    if (!KEEP.test(f)) continue;
    fs.copyFileSync(path.join(inner, f), path.join(DEST, f));
    copied++;
    console.log('[asr-model] copied', f);
  }
  if (copied < 4) throw new Error('expected 4 model files, got ' + copied);
  console.log('[asr-model] done ->', DEST);
}

main().catch((e) => { console.error('[asr-model] FAILED:', e.message); process.exit(1); });
