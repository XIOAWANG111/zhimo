// 语音验证实时采集 Worklet：把麦克风输入声道逐帧回传到主线程（AudioWorklet 严格模式流式路径）
class ZhimoPcm extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('zhimo-pcm', ZhimoPcm);
