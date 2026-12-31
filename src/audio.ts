interface Source {
  node: MediaStreamAudioSourceNode;
  meter: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
  gain?: GainNode;
  playback?: HTMLAudioElement;
  lastVoice: number;
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };
type SinkElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

export type NoiseSuppression = 'off' | 'standard' | 'strong';
type Denoiser = AudioWorkletNode & { destroy(): void };

function audioContext(): SinkContext {
  // RNNoise operates at 48 kHz. Keep default-device playback available in
  // browsers that cannot create a context at that rate.
  try { return new AudioContext({ sampleRate: 48000 }); }
  catch { return new AudioContext(); }
}

function storedGain(key: string) {
  const raw = localStorage.getItem(key);
  const value = raw === null ? 1 : Number(raw);
  return Number.isFinite(value) ? Math.min(2, Math.max(0, value)) : 1;
}

export class AudioOutput {
  private readonly ctx = audioContext();
  private readonly bus = this.ctx.createGain();
  private readonly sources = new Map<string, Source>();
  private readonly volumes = new Map<string, number>();
  private readonly tick: number;
  private last = '';
  private sink?: SinkElement;
  private stream?: MediaStreamAudioDestinationNode;
  private monitor?: { track: MediaStreamTrack; meter: AnalyserNode; node: MediaStreamAudioSourceNode; gain: GainNode; samples: Float32Array<ArrayBuffer> };
  private micGraph?: { node: MediaStreamAudioSourceNode; gain: GainNode; track: MediaStreamTrack; denoiser?: Denoiser };
  private worklet?: Promise<() => Denoiser>;
  inputGain = storedGain('kaihei.gain.input');
  outputGain = storedGain('kaihei.gain.output');
  presenceSounds = localStorage.getItem('kaihei.sounds.presence') !== 'off';

  constructor(onSpeaking: (ids: string[]) => void, onBlocked: (blocked: boolean) => void) {
    this.bus.gain.value = this.outputGain;
    this.bus.connect(this.ctx.destination);
    onBlocked(this.ctx.state !== 'running');
    this.ctx.onstatechange = () => onBlocked(this.ctx.state !== 'running');
    this.tick = window.setInterval(() => {
      const talking: string[] = [];
      const now = performance.now();
      for (const [id, entry] of this.sources) {
        entry.meter.getFloatTimeDomainData(entry.samples);
        let energy = 0;
        for (const sample of entry.samples) energy += sample * sample;
        if (energy / entry.samples.length > 0.00015) entry.lastVoice = now;
        if (now - entry.lastVoice < 220) talking.push(id);
      }
      const key = talking.join('|');
      if (key !== this.last) {
        this.last = key;
        onSpeaking(talking);
      }
    }, 75);
  }

  async unlock() {
    const resume = this.ctx.resume();
    const play = this.sink?.play();
    for (const source of this.sources.values()) void source.playback?.play().catch(() => {});
    await Promise.all([resume, play]);
  }

  get canChooseOutput() {
    return typeof this.ctx.setSinkId === 'function' || typeof Audio.prototype.setSinkId === 'function';
  }

  async setOutput(id: string) {
    if (this.ctx.setSinkId) {
      await this.ctx.setSinkId(id);
      return;
    }
    if (!id) {
      if (this.sink) {
        this.bus.disconnect();
        this.bus.connect(this.ctx.destination);
        this.clearSink();
      }
      return;
    }
    const output: SinkElement = this.sink ?? new Audio();
    if (!output.setSinkId) throw new Error('浏览器使用系统默认扬声器');
    await output.setSinkId(id);
    if (this.sink) return;
    const stream = this.ctx.createMediaStreamDestination();
    output.srcObject = stream.stream;
    try { await output.play(); }
    catch (error) {
      output.srcObject = null;
      stream.stream.getTracks().forEach(track => track.stop());
      throw error;
    }
    this.bus.disconnect();
    this.bus.connect(stream);
    this.stream = stream;
    this.sink = output;
  }

  private clearSink() {
    this.sink?.pause();
    if (this.sink) this.sink.srcObject = null;
    this.stream?.stream.getTracks().forEach(track => track.stop());
    this.sink = undefined;
    this.stream = undefined;
  }

  get canUseStrongSuppression() {
    return this.ctx.sampleRate === 48000 && Boolean(this.ctx.audioWorklet) && typeof WebAssembly === 'object';
  }

  async processMic(raw: MediaStreamTrack, suppression: NoiseSuppression) {
    let denoiser: Denoiser | undefined;
    if (suppression === 'strong') {
      if (!this.canUseStrongSuppression) throw new Error('浏览器不支持强力降噪');
      this.worklet ??= import('./noise-suppression').then(module => module.prepareDenoiser(this.ctx))
        .catch(error => { this.worklet = undefined; throw error; });
      const createDenoiser = await this.worklet;
      if (this.ctx.state === 'closed') throw new Error('麦克风已关闭');
      denoiser = createDenoiser();
    }
    const node = this.ctx.createMediaStreamSource(new MediaStream([raw]));
    const gain = this.ctx.createGain();
    const output = this.ctx.createMediaStreamDestination();
    output.channelCount = 1;
    gain.gain.value = this.inputGain;
    if (denoiser) node.connect(denoiser).connect(gain);
    else node.connect(gain);
    gain.connect(output);
    const track = output.stream.getAudioTracks()[0];
    this.clearMic();
    this.micGraph = { node, gain, track, denoiser };
    return track;
  }

  private clearMic() {
    this.micGraph?.node.disconnect();
    this.micGraph?.denoiser?.disconnect();
    this.micGraph?.denoiser?.destroy();
    this.micGraph?.gain.disconnect();
    this.micGraph?.track.stop();
    this.micGraph = undefined;
  }

  setInputGain(value: number) {
    this.inputGain = value;
    this.micGraph?.gain.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
    localStorage.setItem('kaihei.gain.input', String(value));
  }

  setOutputGain(value: number) {
    this.outputGain = value;
    this.bus.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
    localStorage.setItem('kaihei.gain.output', String(value));
  }

  setPresenceSounds(enabled: boolean) {
    this.presenceSounds = enabled;
    localStorage.setItem('kaihei.sounds.presence', enabled ? 'on' : 'off');
  }

  private tone(frequency: number, duration: number, offset = 0) {
    const oscillator = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const now = this.ctx.currentTime + offset;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(0.06, now + 0.025);
    gain.gain.linearRampToValueAtTime(0, now + duration);
    oscillator.connect(gain).connect(this.bus);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
    oscillator.start(now);
    oscillator.stop(now + duration + 0.01);
  }

  testOutput() {
    this.tone(660, 0.5);
  }

  playPresence(kind: 'join' | 'leave') {
    if (!this.presenceSounds || this.ctx.state !== 'running') return;
    this.tone(kind === 'join' ? 510 : 650, 0.11);
    this.tone(kind === 'join' ? 650 : 510, 0.13, 0.12);
  }

  testInput(mic: MediaStreamTrack, playback: boolean) {
    this.stopTest();
    const track = mic.clone();
    track.enabled = true;
    const node = this.ctx.createMediaStreamSource(new MediaStream([track]));
    const meter = this.ctx.createAnalyser();
    meter.fftSize = 512;
    const gain = this.ctx.createGain();
    gain.gain.value = playback ? 0.45 : 0;
    node.connect(meter).connect(gain).connect(this.bus);
    this.monitor = { track, node, meter, gain, samples: new Float32Array(meter.fftSize) };
  }

  testLevel() {
    const monitor = this.monitor;
    if (!monitor) return 0;
    monitor.meter.getFloatTimeDomainData(monitor.samples);
    let energy = 0;
    for (const sample of monitor.samples) energy += sample * sample;
    return Math.min(1, Math.sqrt(energy / monitor.samples.length) * 5);
  }

  stopTest() {
    this.monitor?.track.stop();
    this.monitor?.node.disconnect();
    this.monitor?.meter.disconnect();
    this.monitor?.gain.disconnect();
    this.monitor = undefined;
  }

  volume(id: string, value: number) {
    this.volumes.set(id, value);
    this.sources.get(id)?.gain?.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  track(id: string, track?: MediaStreamTrack, local = false) {
    const previous = this.sources.get(id);
    previous?.node.disconnect();
    previous?.meter.disconnect();
    previous?.gain?.disconnect();
    if (previous?.playback) {
      previous.playback.pause();
      previous.playback.srcObject = null;
      previous.playback.remove();
    }
    this.sources.delete(id);
    if (!track) return;
    const stream = new MediaStream([track]);
    const node = this.ctx.createMediaStreamSource(stream);
    const meter = this.ctx.createAnalyser();
    meter.fftSize = 512;
    node.connect(meter);
    const gain = local ? undefined : this.ctx.createGain();
    let playback: HTMLAudioElement | undefined;
    if (gain) {
      gain.gain.value = this.volumes.get(id) ?? 1;
      meter.connect(gain).connect(this.bus);
      // Some browser engines don't start decoding a remote WebRTC track
      // until a media element plays it. Keep this element silent; playback
      // and the speaking meter both use the Web Audio graph.
      playback = new Audio();
      playback.hidden = true;
      playback.muted = true;
      playback.srcObject = stream;
      document.body.append(playback);
      void playback.play().catch(() => {});
    }
    this.sources.set(id, { node, meter, gain, playback, samples: new Float32Array(meter.fftSize), lastVoice: -Infinity });
  }

  close() {
    window.clearInterval(this.tick);
    this.ctx.onstatechange = null;
    this.stopTest();
    this.clearMic();
    this.bus.disconnect();
    this.clearSink();
    for (const id of this.sources.keys()) this.track(id);
    void this.ctx.close();
  }
}
