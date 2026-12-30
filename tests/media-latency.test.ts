import assert from 'node:assert/strict';
import test from 'node:test';
import { latencyQuality, selectedPath } from '../src/media-latency';
import { clientMessage } from '../shared/protocol';

function report(iceState: string, remoteType: string, seconds: number) {
  return new Map<string, object>([
    ['transport', { type: 'transport', iceState, selectedCandidatePairId: 'active' }],
    ['inactive', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.9 }],
    ['active', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: seconds, localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { type: 'local-candidate', candidateType: 'host' }],
    ['r', { type: 'remote-candidate', candidateType: remoteType }]
  ]) as unknown as RTCStatsReport;
}

test('only the selected pair supplies RTT and TURN status', () => {
  assert.deepEqual(selectedPath(report('connected', 'relay', 0.123)), { status: 'connected', ms: 123, relay: true });
  assert.deepEqual(selectedPath(report('completed', 'host', 0.024)), { status: 'connected', ms: 24, relay: false });
  assert.deepEqual(selectedPath(report('checking', 'relay', 0.2)), { status: 'connecting' });
});

test('the 80–150 ms range includes both boundaries', () => {
  assert.deepEqual([undefined, 79, 80, 150, 151].map(latencyQuality), ['pending', 'good', 'fair', 'fair', 'slow']);
});

test('latency reports cannot name another member or contain invalid times', () => {
  const own = { type: 'sfu-latency', epoch: 1, sample: { status: 'connected', ms: 73, relay: true } };
  assert.equal(clientMessage.safeParse(own).success, true);
  assert.equal(clientMessage.safeParse({ ...own, memberId: 'other' }).success, false);
  assert.equal(clientMessage.safeParse({ ...own, sample: { ...own.sample, ms: -1 } }).success, false);
});
