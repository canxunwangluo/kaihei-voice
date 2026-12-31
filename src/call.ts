import { ConnectionState, Room, RoomEvent, Track } from 'livekit-client';
import type { ChannelMember, ChatMessage, ClientMessage, MemberLatencies, ServerMessage, Signal } from '../shared/protocol';
import { AudioOutput, type NoiseSuppression } from './audio';
import { Mesh } from './mesh';
import { selectedPath, type MediaLatency, type MediaMetrics } from './media-latency';

const noiseKey = 'kaihei.mic.noise-suppression';

export type State = Extract<ServerMessage, { type: 'state' }>;
type Media = Extract<ServerMessage, { type: 'media' }>;
type SignalMessage = Extract<ServerMessage, { type: 'signal' }>;
interface CallEvents {
  state: (state: State) => void;
  status: (text: string) => void;
  speaking: (ids: string[]) => void;
  blocked: (blocked: boolean) => void;
  error: (message: string) => void;
  ended: (message: string) => void;
  chat: (messages: ChatMessage[], replace: boolean) => void;
  channelMembers: (channel: string, members: ChannelMember[]) => void;
  metrics: (metrics: MediaMetrics) => void;
  sfuMetrics: (members: MemberLatencies) => void;
}

export class Call {
  readonly audio: AudioOutput;
  private socket?: WebSocket;
  private state?: State;
  private mic?: MediaStreamTrack;
  private rawMic?: MediaStreamTrack;
  private mesh?: Mesh;
  private room?: Room;
  private sfuMic?: MediaStreamTrack;
  private sfuRelayOnly = false;
  private readonly sfuTracks = new Map<string, MediaStreamTrack>();
  private readonly watchedChannels = new Set<string>();
  private queue: SignalMessage[] = [];
  private retry?: number;
  private mediaRetry?: number;
  private statsTimer?: number;
  private readingStats = false;
  private connectTimeout?: number;
  private attempts = 0;
  private mediaAttempts = 0;
  private generation = 0;
  private closed = false;
  private muted = false;
  private session = '';
  private testing = false;
  noiseSuppression: NoiseSuppression;
  inputId = '';
  outputId = '';

  constructor(private readonly events: CallEvents) {
    this.audio = new AudioOutput(events.speaking, events.blocked);
    const saved = localStorage.getItem(noiseKey);
    this.noiseSuppression = saved === 'off' || (saved === 'strong' && this.audio.canUseStrongSuppression) ? saved : 'standard';
  }

  async capture(inputId = '', outputId = '') {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('麦克风需要 HTTPS 或 localhost');
    // Both calls start during the join-button gesture, including on iOS Safari.
    void this.unlock();
    try { await this.captureInput(inputId); }
    catch (error) {
      if (!inputId || this.closed) throw error;
      await this.captureInput('');
    }
    if (outputId && this.audio.canChooseOutput) {
      try { await this.changeOutput(outputId); }
      catch { /* Missing device or permission. Keep the system default. */ }
    }
  }

  private async captureInput(id: string) {
    try { await this.changeInput(id); }
    catch (error) {
      if (this.closed || this.noiseSuppression !== 'strong') throw error;
      await this.changeInput(id, 'standard');
      this.events.error('强力降噪加载失败，已使用标准降噪');
    }
  }

  async changeNoiseSuppression(suppression: NoiseSuppression) {
    if (suppression === this.noiseSuppression) return;
    await this.changeInput(this.inputId, suppression);
    localStorage.setItem(noiseKey, suppression);
  }

  async changeInput(id: string, suppression = this.noiseSuppression) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true, noiseSuppression: suppression === 'standard', autoGainControl: true, channelCount: 1,
        ...(id ? { deviceId: { exact: id } } : {})
      }
    }).catch(() => { throw new Error('无法使用麦克风，请检查浏览器权限与输入设备'); });
    const track = stream.getAudioTracks()[0];
    if (this.closed || !track) {
      stream.getTracks().forEach(t => t.stop());
      throw new Error('麦克风已关闭');
    }
    track.enabled = false;
    let processed: MediaStreamTrack;
    try { processed = await this.audio.processMic(track, suppression); }
    catch (error) { track.stop(); throw error; }
    if (this.closed) {
      track.stop();
      processed.stop();
      throw new Error('麦克风已关闭');
    }
    processed.enabled = false;
    this.stopMicTest();
    const old = this.rawMic;
    this.rawMic = track;
    this.mic = processed;
    this.inputId = id;
    this.noiseSuppression = suppression;
    if (old) {
      old.onended = null;
      old.stop();
      // Re-register the connection so both ends replace their media. The
      // existing room session keeps its identity, settings and chat history.
      this.clearMedia();
      this.events.status('正在切换麦克风');
      this.socket?.close();
    }
    track.onended = () => {
      if (this.inputId) {
        void this.changeInput('').catch(() => this.end('麦克风连接已断开，请重新加入'));
      } else {
        this.end('麦克风连接已断开，请重新加入');
      }
    };
  }

  async changeOutput(id: string) {
    await this.audio.setOutput(id);
    this.outputId = id;
  }

  async startMicTest(playback: boolean) {
    if (!this.mic || this.closed) return;
    await this.audio.unlock();
    if (!this.mic || this.closed) return;
    this.testing = true;
    this.mute(this.muted);
    this.audio.testInput(this.mic, playback);
  }

  stopMicTest() {
    this.audio.stopTest();
    if (!this.testing) return;
    this.testing = false;
    this.mute(this.muted);
  }

  async testOutput() {
    await this.audio.unlock();
    if (!this.closed) this.audio.testOutput();
  }

  chat(text: string) {
    if (!this.state || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.send({ type: 'chat', text });
    return true;
  }

  async unlock() {
    void this.room?.startAudio().catch(() => {});
    try { await this.audio.unlock(); this.events.blocked(false); }
    catch { this.events.blocked(true); }
  }

  start(session: string) {
    this.session = session;
    this.statsTimer = window.setInterval(() => { void this.sampleMedia(); }, 1000);
    this.connect();
  }

  private async sampleMedia() {
    if (this.closed || this.readingStats || !this.state ||
        (!this.mesh && this.state.mode !== 'sfu')) return;
    this.readingStats = true;
    const generation = this.generation;
    const state = this.state;
    const mesh = this.mesh;
    const room = this.room;
    try {
      const peers = mesh ? await mesh.latencies() : {};
      const sfu: MediaLatency | undefined = state.mode === 'sfu'
        ? room ? await this.sfuLatency(room, this.sfuRelayOnly) : { status: 'connecting' }
        : undefined;
      if (!this.closed && this.generation === generation) {
        this.events.metrics({ peers, sfu });
        if (sfu) this.send({ type: 'sfu-latency', epoch: state.epoch, sample: sfu });
      }
    } finally {
      this.readingStats = false;
    }
  }

  private async sfuLatency(room: Room, relayOnly: boolean): Promise<MediaLatency> {
    if (room.state !== ConnectionState.Connected) return { status: 'connecting' };
    // Sample the publisher's transport, even when nobody else is in the
    // channel. A subscribed microphone is a fallback if publisher stats
    // aren't available in this browser.
    const mic = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    const primary = selectedPath(await mic?.getRTCStatsReport().catch(() => undefined), relayOnly);
    if (room.state !== ConnectionState.Connected) return { status: 'connecting' };
    if (primary.status === 'connecting' || primary.ms !== undefined) return primary;
    for (const participant of room.remoteParticipants.values()) {
      const remote = participant.getTrackPublication(Track.Source.Microphone)?.track;
      if (!remote) continue;
      const fallback = selectedPath(await remote.getRTCStatsReport().catch(() => undefined), relayOnly);
      if (room.state !== ConnectionState.Connected) return { status: 'connecting' };
      if (fallback.status === 'connected' && fallback.ms !== undefined) return fallback;
    }
    return primary;
  }

  send(message: ClientMessage) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  watchChannel(channel: string, open: boolean) {
    if (open) this.watchedChannels.add(channel);
    else this.watchedChannels.delete(channel);
    if (this.state) this.send({ type: 'watch-channel', channel, open });
  }

  admin(action: { type: 'mode'; mode: State['mode'] } | { type: 'kick'; target: string }) {
    if (this.state?.admin) this.send(action);
  }

  mute(muted: boolean, update = true) {
    this.muted = muted;
    const silent = muted || this.testing;
    if (this.mic) this.mic.enabled = !silent && Boolean(this.state);
    if (this.rawMic) this.rawMic.enabled = this.testing || (!silent && Boolean(this.state));
    if (this.sfuMic) this.sfuMic.enabled = !silent;
    if (update && this.state) this.send({ type: 'mute', muted: silent });
  }

  private connect() {
    if (this.closed) return;
    this.events.status(this.attempts ? '信令重连中' : '正在连接房间');
    const url = new URL('/signal', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.socket = new WebSocket(url);
    this.connectTimeout = window.setTimeout(() => ws.close(), 8000);
    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.send({ type: 'auth', session: this.session });
      // The server probes the native WebSocket. Background tab timers must
      // not decide whether the signaling connection is alive.
    };
    ws.onmessage = event => {
      if (this.socket === ws && !this.closed) this.receive(JSON.parse(event.data) as ServerMessage);
    };
    ws.onclose = event => {
      if (this.socket !== ws || this.closed) return;
      window.clearTimeout(this.connectTimeout);
      if (event.code === 4002 || event.code === 4003 || event.code === 1008) {
        this.end(event.code === 4002 ? '此会话已在另一个窗口打开' : '会话结束，请重新加入');
        return;
      }
      this.clearMedia();
      this.state = undefined;
      if (this.mic) this.mic.enabled = false;
      if (this.rawMic) this.rawMic.enabled = false;
      this.events.status('信令重连中');
      const delay = Math.min(8000, 400 * 2 ** Math.min(this.attempts++, 5));
      this.retry = window.setTimeout(() => this.connect(), delay + Math.random() * 250);
    };
  }

  private receive(message: ServerMessage) {
    switch (message.type) {
      case 'state': {
        const old = this.state;
        if (old?.roomId === message.roomId && message.epoch < old.epoch) return;
        this.state = message;
        for (const channel of this.watchedChannels) {
          if (!message.channels.some(item => item.id === channel)) this.watchedChannels.delete(channel);
          else if (!old) this.send({ type: 'watch-channel', channel, open: true });
        }
        this.events.state(message);
        window.clearTimeout(this.connectTimeout);
        this.attempts = 0;
        if (!old || old.epoch !== message.epoch) {
          this.clearMedia();
          this.mediaAttempts = 0;
          if (this.mic) this.audio.track(message.self, this.mic, true);
          this.mute(this.muted, !old);
          this.events.status(old?.roomId !== undefined && old.roomId !== message.roomId
            ? '正在进入频道' : old ? '正在切换语音模式' : '正在建立语音');
          this.requestMedia();
        } else {
          this.mesh?.sync(message.members);
        }
        return;
      }
      case 'signal':
        if (message.epoch !== this.state?.epoch || this.state.mode !== 'p2p') return;
        if (this.mesh) this.mesh.receive(message.from, message.fromConnection, message.payload);
        else if (this.queue.length < 512) this.queue.push(message);
        return;
      case 'media':
        if (message.epoch === this.state?.epoch && !this.mesh && !this.room) void this.openMedia(message, this.state);
        return;
      case 'sfu-latencies':
        if (this.state?.mode === 'sfu' && this.state.epoch === message.epoch) this.events.sfuMetrics(message.members);
        return;
      case 'channel-members':
        if (this.watchedChannels.has(message.channel)) this.events.channelMembers(message.channel, message.members);
        return;
      case 'chat':
        if (message.message.kind !== 'text' && message.message.author !== this.state?.self) {
          this.audio.playPresence(message.message.kind);
        }
        return this.events.chat([message.message], false);
      case 'chatHistory': return this.events.chat(message.messages, true);
      case 'error': return this.events.error(message.message);
      case 'ended': return this.end(message.message);
    }
  }

  private requestMedia() {
    if (!this.state) return;
    this.send({ type: 'media', epoch: this.state.epoch });
    window.clearTimeout(this.mediaRetry);
    this.mediaRetry = window.setTimeout(() => this.requestMedia(), 5000);
  }

  private recover() {
    if (this.closed || !this.state) return;
    if (this.state.mode === 'p2p') {
      // Re-register the connection ID so every peer rebuilds both sides of the mesh.
      this.socket?.close();
      return;
    }
    this.clearMedia();
    this.events.status('媒体重连中');
    const delay = Math.min(8000, 500 * 2 ** Math.min(this.mediaAttempts++, 5));
    this.mediaRetry = window.setTimeout(() => this.requestMedia(), delay);
  }

  private async openMedia(message: Media, state: State) {
    if (!this.mic) return;
    window.clearTimeout(this.mediaRetry);
    const generation = this.generation;
    const config: RTCConfiguration = { iceServers: message.iceServers };
    if (new URLSearchParams(location.search).get('relay') === '1') config.iceTransportPolicy = 'relay';
    if (state.mode === 'p2p') {
      try {
        this.mesh = new Mesh(state.self, config, this.mic,
          (target: string, targetConnection: string, payload: Signal) => this.send({ type: 'signal', target, targetConnection, epoch: state.epoch, payload }),
          (id, track) => this.audio.track(id, track), () => this.recover());
        this.mesh.sync(state.members);
        for (const msg of this.queue.splice(0)) this.mesh.receive(msg.from, msg.fromConnection, msg.payload);
        this.events.status('P2P 已就绪');
      } catch {
        this.recover();
      }
      return;
    }
    if (!message.url || !message.token) return this.recover();
    const room = this.room = new Room();
    this.sfuRelayOnly = config.iceTransportPolicy === 'relay';
    const track = this.sfuMic = this.mic.clone();
    track.enabled = !this.muted && !this.testing;
    room.on(RoomEvent.TrackSubscribed, (remote, _pub, participant) => {
      if (this.generation !== generation || remote.kind !== Track.Kind.Audio) return;
      this.sfuTracks.set(participant.identity, remote.mediaStreamTrack);
      this.audio.track(participant.identity, remote.mediaStreamTrack);
    });
    room.on(RoomEvent.TrackUnsubscribed, (remote, _pub, participant) => {
      if (this.sfuTracks.get(participant.identity) !== remote.mediaStreamTrack) return;
      this.sfuTracks.delete(participant.identity);
      this.audio.track(participant.identity);
    });
    room.on(RoomEvent.Reconnecting, () => {
      this.events.metrics({ peers: {}, sfu: { status: 'connecting' } });
      this.events.status('媒体重连中');
    });
    room.on(RoomEvent.Reconnected, () => this.events.status('SFU 已连接'));
    room.on(RoomEvent.Disconnected, () => { if (this.generation === generation) this.recover(); });
    try {
      await room.connect(message.url, message.token, { rtcConfig: config, websocketTimeout: 8000 });
      if (this.generation !== generation) {
        await room.disconnect();
        return;
      }
      await room.localParticipant.publishTrack(track, {
        source: Track.Source.Microphone, audioPreset: { maxBitrate: 48000 }, dtx: true, forceStereo: false
      });
      if (this.generation === generation) {
        this.mediaAttempts = 0;
        this.events.status('SFU 已连接');
      }
    } catch {
      if (this.generation === generation) this.recover();
    }
  }

  private clearMedia() {
    this.generation++;
    this.events.metrics({ peers: {} });
    this.events.sfuMetrics({});
    window.clearTimeout(this.mediaRetry);
    this.mesh?.close();
    this.mesh = undefined;
    this.queue = [];
    for (const id of this.sfuTracks.keys()) this.audio.track(id);
    this.sfuTracks.clear();
    this.sfuMic?.stop();
    this.sfuMic = undefined;
    const room = this.room;
    this.room = undefined;
    this.sfuRelayOnly = false;
    if (room) {
      room.removeAllListeners();
      void room.disconnect().catch(() => {});
    }
  }

  private end(message: string) {
    this.close('cleanup');
    this.events.ended(message);
  }

  close(reason: 'leave' | 'page-exit' | 'cleanup' = 'leave') {
    if (this.closed) return;
    this.closed = true;
    if (reason === 'leave' && this.state) this.send({ type: 'leave' });
    window.clearTimeout(this.retry);
    window.clearTimeout(this.connectTimeout);
    window.clearInterval(this.statsTimer);
    this.socket?.close(reason === 'page-exit' ? 4001 : undefined);
    this.clearMedia();
    this.rawMic?.stop();
    this.audio.close();
  }
}
