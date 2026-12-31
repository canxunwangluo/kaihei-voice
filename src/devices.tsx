import { useEffect, useRef, useState } from 'react';
import type { Call } from './call';
import type { NoiseSuppression } from './audio';

type OutputPicker = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
export const inputKey = 'kaihei.device.input';
export const outputKey = 'kaihei.device.output';

export function DeviceSettings({ call }: { call: Call }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [input, setInput] = useState(call.inputId);
  const [output, setOutput] = useState(call.outputId);
  const [inputGain, setInputGain] = useState(call.audio.inputGain);
  const [outputGain, setOutputGain] = useState(call.audio.outputGain);
  const [presenceSounds, setPresenceSounds] = useState(call.audio.presenceSounds);
  const [noiseSuppression, setNoiseSuppression] = useState(call.noiseSuppression);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<'meter' | 'monitor'>();
  const [level, setLevel] = useState(0);
  const [feedback, setFeedback] = useState('');
  const live = useRef(true);
  const media = navigator.mediaDevices as OutputPicker;

  async function refresh() {
    try {
      const found = await media.enumerateDevices();
      if (!live.current) return;
      setDevices(found);
      setInput(call.inputId);
      setOutput(call.outputId);
    } catch { if (live.current) setFeedback('无法读取设备列表'); }
  }

  useEffect(() => {
    live.current = true;
    void refresh();
    media.addEventListener('devicechange', refresh);
    return () => {
      live.current = false;
      media.removeEventListener('devicechange', refresh);
      call.stopMicTest();
    };
  }, [call]);

  useEffect(() => {
    if (!test) return;
    const timer = window.setInterval(() => setLevel(call.audio.testLevel()), 80);
    return () => window.clearInterval(timer);
  }, [call, test]);

  function stopTest() {
    call.stopMicTest();
    setTest(undefined);
    setLevel(0);
  }

  async function run(task: () => Promise<void>, fallback: string) {
    if (busy) return;
    setBusy(true);
    setFeedback('');
    try { await task(); }
    catch { if (live.current) setFeedback(fallback); }
    finally { if (live.current) setBusy(false); }
  }

  async function selectOutput(id: string) {
    await call.changeOutput(id);
    localStorage.setItem(outputKey, id);
    if (live.current) setOutput(id);
  }

  function changeTest(next: 'meter' | 'monitor') {
    if (test === next) return stopTest();
    void run(async () => {
      await call.startMicTest(next === 'monitor');
      if (live.current) setTest(next);
      else call.stopMicTest();
    }, '测试无法开始，请检查麦克风和播放权限');
  }

  function options(kind: MediaDeviceKind, selected: string) {
    const list = devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default');
    return <>
      <option value="">系统默认</option>
      {selected && !list.some(device => device.deviceId === selected) && <option value={selected}>上次选择的设备</option>}
      {list.map((device, index) => <option key={device.deviceId} value={device.deviceId}>
        {device.label || `${kind === 'audioinput' ? '麦克风' : '扬声器'} ${index + 1}`}
      </option>)}
    </>;
  }

  return <div className="settings-block">
    <div className="device-grid">
      <label>麦克风输入<select value={input} disabled={busy} onChange={event => {
        const id = event.target.value;
        stopTest();
        void run(async () => {
          await call.changeInput(id);
          localStorage.setItem(inputKey, id);
          if (live.current) setInput(id);
        }, '无法切换麦克风，请检查设备和权限');
      }}>{options('audioinput', input)}</select></label>
      <label>扬声器输出<select value={output} disabled={busy || !call.audio.canChooseOutput} onChange={event => {
        const id = event.target.value;
        void run(() => selectOutput(id), '无法使用此输出设备，请检查浏览器权限');
      }}>{options('audiooutput', output)}</select></label>
    </div>
    <label>麦克风降噪<select value={noiseSuppression} disabled={busy} onChange={event => {
      const mode = event.target.value as NoiseSuppression;
      stopTest();
      void run(async () => {
        await call.changeNoiseSuppression(mode);
        if (live.current) setNoiseSuppression(call.noiseSuppression);
      }, '降噪切换失败，麦克风仍使用原设置');
    }}>
      <option value="off">关闭</option>
      <option value="standard">标准</option>
      <option value="strong" disabled={!call.audio.canUseStrongSuppression}>强力（RNNoise）</option>
    </select></label>
    {!call.audio.canUseStrongSuppression && <p className="muted">此浏览器可使用标准降噪。</p>}
    {!call.audio.canChooseOutput && <p className="muted">此浏览器使用系统默认输出，请在系统设置中切换扬声器或耳机。</p>}
    {call.audio.canChooseOutput && typeof media.selectAudioOutput === 'function' && <button type="button" className="text-button" disabled={busy}
      onClick={() => void run(async () => {
        const choice = await media.selectAudioOutput!();
        await selectOutput(choice.deviceId);
        await refresh();
      }, '没有获得该输出设备的权限')}>从浏览器选择输出设备</button>}
    <div className="audio-gains">
      <label><span>麦克风输入音量 <span className="gain-value">{Math.round(inputGain * 100)}%</span></span>
        <input aria-label="麦克风输入音量" type="range" min="0" max="2" step="0.05" value={inputGain} onChange={event => {
          const value = Number(event.target.value);
          setInputGain(value);
          call.audio.setInputGain(value);
        }} />
      </label>
      <label><span>扬声器总音量 <span className="gain-value">{Math.round(outputGain * 100)}%</span></span>
        <input aria-label="扬声器总音量" type="range" min="0" max="2" step="0.05" value={outputGain} onChange={event => {
          const value = Number(event.target.value);
          setOutputGain(value);
          call.audio.setOutputGain(value);
        }} />
      </label>
      <p className="muted">总音量应用于所有播放声音，保留每个人的单独音量设置。</p>
    </div>
    <label className="toggle"><input type="checkbox" checked={presenceSounds} onChange={event => {
      setPresenceSounds(event.target.checked);
      call.audio.setPresenceSounds(event.target.checked);
    }} />成员加入和离开提示音</label>
    <div className="bar">
      <button type="button" disabled={busy} onClick={() => changeTest('meter')}>{test === 'meter' ? '停止麦克风测试' : '测试麦克风'}</button>
      <button type="button" disabled={busy} onClick={() => changeTest('monitor')}>{test === 'monitor' ? '停止回听' : '本地回听'}</button>
      <button type="button" disabled={busy} onClick={() => void run(() => call.testOutput(), '测试音无法播放，请检查输出设备')}>播放测试音</button>
    </div>
    {test && <div className="meter-row">
      <label>输入电平<meter min={0} max={1} value={level} /></label>
      <p className="muted">测试期间暂停向房间发送麦克风声音。{test === 'monitor' && '回听时请佩戴耳机，避免啸叫。'}</p>
    </div>}
    {feedback && <p className="muted" role="status">{feedback}</p>}
  </div>;
}
