import type { Member, Signal } from '../shared/protocol';
import { selectedPath, type MediaLatency, type MediaMetrics } from './media-latency';

function tuneOpus(sdp: string) {
  const opus = /^a=rtpmap:(\d+) opus\/48000(?:\/2)?\r?$/im.exec(sdp)?.[1];
  if (!opus) return sdp;
  const fmtp = new RegExp(`^a=fmtp:${opus} ([^\\r\\n]*)`, 'm');
  const options = 'maxaveragebitrate=48000;usedtx=1;useinbandfec=1';
  return fmtp.test(sdp)
    ? sdp.replace(fmtp, (_line, params: string) => {
      const keep = params.split(';').filter(p => !/^(maxaveragebitrate|usedtx|useinbandfec)=/.test(p.trim()));
      return `a=fmtp:${opus} ${[...keep, options].join(';')}`;
    })
    : sdp.replace(new RegExp(`^a=rtpmap:${opus} [^\\r\\n]*`, 'm'), line => `${line}\r\na=fmtp:${opus} ${options}`);
}

class Peer {
  private readonly pc: RTCPeerConnection;
  private pending: RTCIceCandidateInit[] = [];
  private ignoredUfrag: string | undefined;
  private ignoring = false;
  private closed = false;
  private queue = Promise.resolve();
  private retry?: number;

  constructor(
    private readonly polite: boolean,
    config: RTCConfiguration,
    track: MediaStreamTrack,
    private readonly signal: (payload: Signal) => void,
    onTrack: (track: MediaStreamTrack) => void,
    private readonly recover: () => void
  ) {
    const pc = this.pc = new RTCPeerConnection(config);
    const sender = pc.addTrack(track);
    const transceiver = pc.getTransceivers().find(t => t.sender === sender);
    const opus = RTCRtpSender.getCapabilities?.('audio')?.codecs.filter(c => c.mimeType.toLowerCase() === 'audio/opus');
    if (opus?.length) {
      try { transceiver?.setCodecPreferences?.(opus); } catch { /* browser default */ }
    }
    pc.ontrack = event => onTrack(event.track);
    pc.onicecandidate = event => {
      if (event.candidate) this.signal({ candidate: event.candidate.toJSON() as Extract<Signal, { candidate: unknown }>['candidate'] });
    };
    // Let just one endpoint initiate the first offer. The glare rule below
    // still protects later offers if both endpoints need to renegotiate.
    pc.onnegotiationneeded = () => this.run(async () => {
      if (this.polite && !pc.remoteDescription) return;
      if (pc.signalingState === 'stable') await this.describe('offer');
    });
    pc.oniceconnectionstatechange = () => {
      window.clearTimeout(this.retry);
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        this.retry = window.setTimeout(this.recover, pc.iceConnectionState === 'failed' ? 1000 : 5000);
      }
    };
  }

  private run(task: () => Promise<void>) {
    this.queue = this.queue.then(async () => {
      if (!this.closed) await task();
    }).catch(() => {
      if (!this.closed) this.recover();
    });
  }

  private async describe(type: 'offer' | 'answer') {
    const original = type === 'offer' ? await this.pc.createOffer() : await this.pc.createAnswer();
    const sdp = tuneOpus(original.sdp!);
    try { await this.pc.setLocalDescription({ type, sdp }); }
    catch { await this.pc.setLocalDescription(original); }
    if (!this.closed && this.pc.localDescription?.sdp) {
      this.signal({ description: { type, sdp: this.pc.localDescription.sdp } });
    }
  }

  receive(payload: Signal) {
    // Serialize local and remote descriptions. In glare, only the polite peer
    // rolls back its own offer. ICE from the discarded offer is ignored.
    this.run(async () => {
      const pc = this.pc;
      if ('candidate' in payload) {
        const candidate = payload.candidate;
        if (this.ignoring || (this.ignoredUfrag && candidate.usernameFragment === this.ignoredUfrag)) return;
        if (pc.remoteDescription) await this.addIce(candidate);
        else if (this.pending.length < 128) this.pending.push(candidate);
        return;
      }
      const description = payload.description;
      const collision = description.type === 'offer' && pc.signalingState !== 'stable';
      this.ignoring = !this.polite && collision;
      if (this.ignoring) {
        this.ignoredUfrag = /^a=ice-ufrag:([^\r\n]+)/m.exec(description.sdp)?.[1];
        this.pending = this.pending.filter(c => c.usernameFragment && c.usernameFragment !== this.ignoredUfrag);
        return;
      }
      if (collision) await pc.setLocalDescription({ type: 'rollback' });
      await pc.setRemoteDescription(description);
      const candidates = this.pending.splice(0);
      for (const candidate of candidates) {
        if (!candidate.usernameFragment || candidate.usernameFragment !== this.ignoredUfrag) await this.addIce(candidate);
      }
      if (description.type === 'offer') await this.describe('answer');
    });
  }

  private async addIce(candidate: RTCIceCandidateInit) {
    const remote = this.pc.remoteDescription?.sdp;
    if (remote && candidate.usernameFragment && !remote.includes(`a=ice-ufrag:${candidate.usernameFragment}\r\n`)) return;
    try { await this.pc.addIceCandidate(candidate); }
    catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'OperationError') throw error;
    }
  }

  private isConnected() {
    return !this.closed && (this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed');
  }

  async latency(): Promise<MediaLatency> {
    if (!this.isConnected()) return { status: 'connecting' };
    const report = await this.pc.getStats().catch(() => undefined);
    if (!this.isConnected()) return { status: 'connecting' };
    return selectedPath(report, this.pc.getConfiguration().iceTransportPolicy === 'relay');
  }

  close() {
    this.closed = true;
    window.clearTimeout(this.retry);
    this.pending = [];
    this.pc.ontrack = this.pc.onicecandidate = this.pc.onnegotiationneeded = this.pc.oniceconnectionstatechange = null;
    this.pc.close();
  }
}

export class Mesh {
  private readonly peers = new Map<string, { connection: string; peer: Peer }>();

  constructor(
    private readonly self: string,
    private readonly config: RTCConfiguration,
    private readonly track: MediaStreamTrack,
    private readonly signal: (target: string, connection: string, payload: Signal) => void,
    private readonly remote: (id: string, track?: MediaStreamTrack) => void,
    private readonly recover: () => void
  ) {}

  sync(members: Member[]) {
    const connections = new Map(members.map(m => [m.id, m.connection]));
    for (const [id, entry] of this.peers) {
      if (connections.get(id) !== entry.connection) {
        entry.peer.close();
        this.peers.delete(id);
        this.remote(id);
      }
    }
    for (const member of members) {
      if (member.id === this.self || this.peers.has(member.id)) continue;
      const id = member.id;
      const peer = new Peer(this.self > id, this.config, this.track,
        payload => this.signal(id, member.connection, payload), track => this.remote(id, track), this.recover);
      this.peers.set(id, { connection: member.connection, peer });
    }
  }

  receive(from: string, connection: string, payload: Signal) {
    const entry = this.peers.get(from);
    if (entry?.connection === connection) entry.peer.receive(payload);
  }

  async latencies(): Promise<MediaMetrics['peers']> {
    const peers: MediaMetrics['peers'] = {};
    await Promise.all([...this.peers].map(async ([id, entry]) => {
      const sample = await entry.peer.latency();
      if (this.peers.get(id) === entry) peers[id] = { connection: entry.connection, sample };
    }));
    return peers;
  }

  close() {
    this.sync([]);
  }
}
