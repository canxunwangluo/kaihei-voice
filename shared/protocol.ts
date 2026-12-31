import { z } from 'zod';

export const mode = z.enum(['p2p', 'sfu']);
export type Mode = z.infer<typeof mode>;
const shortId = z.string().regex(/^[A-Za-z0-9_-]{12}$/);
export const roomId = shortId;
const memberId = z.uuid();
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const credential = z.string().min(1).max(72).refine(
  (value) => new TextEncoder().encode(value).length <= 72,
  '密码不能超过 72 字节'
);
export const password = credential.refine(value => value.length >= 6, '房间密码至少 6 个字符');
const nickname = z.string().trim().min(1).max(24);
export const title = z.string().trim().min(1).max(48);
export const loginInput = z.strictObject({ username: z.string().trim().min(1).max(48), password: credential });
export const adminPasswordInput = z.strictObject({
  currentPassword: credential,
  newPassword: credential.refine(value => value.length >= 12, '管理员新密码至少 12 个字符')
});
export const joinInput = z.strictObject({
  password: password.optional(), invite: secret.optional(), nickname, avatar: shortId.optional(), admin: z.boolean().optional()
});
export const verifyInviteInput = z.strictObject({ session: secret, password });
export const roomUpdate = z.strictObject({ name: title, password: password.optional() });
export const channelInput = z.strictObject({ name: title });

const description = z.strictObject({
  type: z.enum(['offer', 'answer']),
  sdp: z.string().min(1).max(24000)
});
const candidate = z.strictObject({
  candidate: z.string().max(2048),
  sdpMid: z.string().max(100).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional()
});
const epoch = z.number().int().positive();
const mediaLatency = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('connecting') }),
  z.strictObject({ status: z.literal('connected'), ms: z.number().int().min(0).max(60_000).optional(), relay: z.boolean() })
]);
export type MediaLatency = z.infer<typeof mediaLatency>;
export type MemberLatencies = Record<string, { connection: string; sample: MediaLatency }>;
export const clientMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('auth'), session: secret }),
  z.strictObject({ type: z.literal('ping'), nonce: z.number().finite() }),
  z.strictObject({ type: z.literal('mute'), muted: z.boolean() }),
  z.strictObject({ type: z.literal('chat'), text: z.string().trim().min(1).max(500) }),
  z.strictObject({ type: z.literal('media'), epoch }),
  z.strictObject({ type: z.literal('sfu-latency'), epoch, sample: mediaLatency }),
  z.strictObject({ type: z.literal('leave') }),
  z.strictObject({ type: z.literal('mode'), mode }),
  z.strictObject({ type: z.literal('kick'), target: memberId }),
  z.strictObject({ type: z.literal('move'), channel: roomId }),
  z.strictObject({ type: z.literal('watch-channel'), channel: roomId, open: z.boolean() }),
  z.strictObject({ type: z.literal('avatar') }),
  z.strictObject({ type: z.literal('rename'), nickname }),
  z.strictObject({
    type: z.literal('signal'), target: memberId, targetConnection: z.uuid(), epoch,
    payload: z.union([z.strictObject({ description }), z.strictObject({ candidate })])
  })
]);
export type ClientMessage = z.infer<typeof clientMessage>;
export type Signal = Extract<ClientMessage, { type: 'signal' }>['payload'];
export interface Member {
  id: string;
  connection: string;
  nickname: string;
  muted: boolean;
  avatar: string;
}
export interface Channel {
  id: string;
  name: string;
  mode: Mode;
  count: number;
}
export type ChannelMember = Pick<Member, 'id' | 'nickname' | 'avatar'>;
interface ChatEntry {
  id: string;
  author: string;
  nickname: string;
  at: number;
}
export type ChatMessage = ChatEntry & (
  | { kind: 'text'; text: string }
  | { kind: 'join' | 'leave'; channel: string }
);
export type ServerMessage =
  | { type: 'state'; roomId: string; name: string; channelName: string; channels: Channel[]; mode: Mode; epoch: number; self: string; admin: boolean; members: Member[]; invite: string }
  | { type: 'signal'; from: string; fromConnection: string; epoch: number; payload: Signal }
  | { type: 'media'; epoch: number; iceServers: RTCIceServer[]; url?: string; token?: string }
  | { type: 'pong'; nonce: number }
  | { type: 'sfu-latencies'; epoch: number; members: MemberLatencies }
  | { type: 'channel-members'; channel: string; members: ChannelMember[] }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'chatHistory'; messages: ChatMessage[] }
  | { type: 'error' | 'ended'; message: string };
