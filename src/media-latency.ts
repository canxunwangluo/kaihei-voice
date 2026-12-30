import type { MediaLatency, MemberLatencies } from '../shared/protocol';
export type { MediaLatency } from '../shared/protocol';

export interface MediaMetrics {
  peers: MemberLatencies;
  sfu?: MediaLatency;
}

export function latencyQuality(ms?: number) {
  return ms === undefined ? 'pending' : ms < 80 ? 'good' : ms <= 150 ? 'fair' : 'slow';
}

interface Candidate {
  type: 'local-candidate' | 'remote-candidate';
  candidateType?: string;
  port?: number;
  protocol?: string;
  relayProtocol?: string;
}

function isRelay(candidate: Candidate | undefined, report: RTCStatsReport) {
  if (!candidate) return false;
  if (candidate.candidateType === 'relay' || candidate.relayProtocol) return true;
  if (candidate.candidateType !== 'prflx' || !candidate.port || !candidate.protocol) return false;

  // A co-located TURN/SFU can expose the private side of a TURN allocation as
  // peer-reflexive. Only label it when the report ties the same port/protocol
  // to a relay on the same side and has no competing direct candidate.
  let relay = false;
  for (const other of report.values() as Iterable<Candidate>) {
    if (other === candidate || other.type !== candidate.type ||
        other.port !== candidate.port || other.protocol !== candidate.protocol) continue;
    if (other.candidateType === 'relay') relay = true;
    else if (other.candidateType === 'host' || other.candidateType === 'srflx') return false;
  }
  return relay;
}

export function selectedPath(report: RTCStatsReport | undefined, relayOnly = false): MediaLatency {
  if (!report) return { status: 'connected', relay: false };
  for (const transport of report.values()) {
    if (transport.type !== 'transport') continue;
    if (transport.iceState === 'checking' || transport.iceState === 'new' ||
        transport.iceState === 'disconnected' || transport.iceState === 'failed') return { status: 'connecting' };
    if (!transport.selectedCandidatePairId) continue;
    const pair = report.get(transport.selectedCandidatePairId);
    if (pair?.type !== 'candidate-pair' || pair.state !== 'succeeded') continue;
    const seconds: unknown = pair.currentRoundTripTime;
    const ms = typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 && seconds <= 60
      ? Math.round(seconds * 1000)
      : undefined;
    return {
      status: 'connected', ms,
      relay: relayOnly || isRelay(report.get(pair.localCandidateId), report) ||
        isRelay(report.get(pair.remoteCandidateId), report)
    };
  }
  return { status: 'connected', relay: false };
}
