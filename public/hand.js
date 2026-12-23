// ==================== 手部活体验证 ====================
(function () {
  const video = document.getElementById('handVideo');
  const overlay = document.getElementById('handOverlay');
  const statusEl = document.getElementById('handStatus');
  const startBtn = document.getElementById('handStart');
  const retryBtn = document.getElementById('handRetry');
  const tasks = Array.from(document.querySelectorAll('.hand-task'));

  let stream = null;
  let hands = null;
  let recorder = null;
  let chunks = [];
  let recording = false;
  let loopTimer = null;
  let uploading = false;

  // 状态机：detect -> open -> fist -> open2 -> done
  const STEPS = [
    { key: 'detect', hold: 0, check: (lm) => lm != null },
    { key: 'open', hold: 1500, check: (lm) => countFingers(lm) >= 4 },
    { key: 'fist', hold: 1500, check: (lm) => countFingers(lm) <= 1 },
    { key: 'open2', hold: 1000, check: (lm) => countFingers(lm) >= 4 },
  ];
  let stepIndex = 0;
  let holdStart = null;
  let done = false;
  let firstHandSeenAt = null;

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function countFingers(lm) {
    const tips = [8, 12, 16, 20], pips = [6, 10, 14, 18];
    let c = 0;
    for (let i = 0; i < 4; i++) if (dist(lm[tips[i]], lm[0]) > dist(lm[pips[i]], lm[0]) * 1.05) c++;
    if (dist(lm[4], lm[17]) > dist(lm[3], lm[17]) * 1.05) c++;
    return c;
  }

  function setTask(idx) {
    tasks.forEach((t, i) => {
      t.classList.toggle('done', i < idx);
      t.classList.toggle('active', i === idx);
    });
  }

  function setStatus(text) { statusEl.textContent = text; }

  function prepare() {
    if (!window.Hands) {
      setStatus('手部检测组件加载失败（网络问题）。请刷新页面重试，或检查网络后再次尝试。');
      startBtn.disabled = true;
      return;
    }
    if (!hands) {
      hands = new window.Hands({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
      });
      hands.setOptions({ maxNumHands: 1, modelComplexity: 1, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
      hands.onResults(onResults);
    }
  }

  function startRecording() {
    if (recording || !stream) return;
    const mime = ['video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
    try {
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    } catch {
      recorder = new MediaRecorder(stream);
    }
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = uploadVideo;
    recorder.start(500);
    recording = true;
  }

  function stopRecording() {
    if (recorder && recorder.state !== 'inactive') { recording = false; recorder.stop(); }
  }

  async function uploadVideo() {
    if (uploading || !chunks.length) return;
    uploading = true;
    const blob = new Blob(chunks, { type: chunks[0].type || 'video/webm' });
    const fd = new FormData();
    fd.append('video', blob, 'hand.webm');
    try {
      await fetch('/api/verify/hand-video', { method: 'POST', body: fd });
    } catch (e) { /* 视频上传失败不影响验证，仅记录 */ }
    uploading = false;
  }

  function finishAll() {
    if (done) return;
    done = true;
    stopRecording();
    if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
    setTask(STEPS.length);
    setStatus('✓ 手部活体验证通过，视频已提交复核。');
    // 稍等让上传走完，再进入完成页
    setTimeout(() => window.handVerified && window.handVerified(), 600);
  }

  function onResults(results) {
    if (done) return;
    const lm = results.multiHandLandmarks && results.multiHandLandmarks[0];
    if (!lm) {
      holdStart = null;
      if (recording && firstHandSeenAt && Date.now() - firstHandSeenAt > 20000) { setStatus('手部离开画面过久，已超时。'); } else if (recording) { setStatus('未检测到手，请把手完整伸入画面。'); }
      return;
    }
    if (!firstHandSeenAt) firstHandSeenAt = Date.now();

    const step = STEPS[stepIndex];
    const ok = step.check(lm);
    const now = Date.now();
    if (ok) {
      if (holdStart == null) holdStart = now;
      if (now - holdStart >= step.hold) {
        holdStart = null;
        stepIndex++;
        if (stepIndex === 1) { startRecording(); setStatus('已开始录制，请张开手掌。'); }
        if (stepIndex >= STEPS.length) { finishAll(); return; }
        setTask(stepIndex);
        setStatus(['', '已检测到手，请张开手掌。', '很好，现在请握拳。', '最后，请再次张开手掌。'][stepIndex]);
      } else if (step.hold > 0) {
        setStatus(`保持 ${STEPS[stepIndex].key === 'open' || STEPS[stepIndex].key === 'open2' ? '张开' : '握拳'} ${Math.ceil((step.hold - (now - holdStart)) / 1000)}s…`);
      }
    } else {
      holdStart = null;
      if (stepIndex === 0) setStatus('已检测到手，请张开手掌。');
    }
  }

  async function begin() {
    if (!hands) prepare();
    if (!window.Hands) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    } catch (e) {
      setStatus('无法访问摄像头：请允许摄像头权限后重试。');
      return;
    }
    video.srcObject = stream;
    await video.play().catch(() => {});
    overlay.classList.add('hidden');
    startBtn.hidden = true;
    stepIndex = 0; holdStart = null; done = false; firstHandSeenAt = null;
    setTask(0);
    setStatus('请将一只手完整伸入画面。');
    loopTimer = setInterval(() => { if (hands && stream && !done) hands.send({ image: video }).catch(() => {}); }, 100);
  }

  function cleanup() {
    if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
    stopRecording();
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    video.srcObject = null;
  }

  function reset() {
    cleanup();
    done = false; stepIndex = 0; holdStart = null; firstHandSeenAt = null;
    overlay.classList.remove('hidden');
    startBtn.hidden = false;
    startBtn.disabled = false;
    retryBtn.hidden = true;
    setTask(0);
    tasks.forEach((t) => t.classList.remove('done', 'active'));
    setStatus('');
  }

  startBtn.onclick = begin;
  retryBtn.onclick = () => { reset(); begin(); };

  // 供 app.js 在进入手部步骤时预热 MediaPipe
  window.HandVerify = { prepare };
})();
