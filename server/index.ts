import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { WebSocket, WebSocketServer } from 'ws';
import { adminPasswordInput, channelInput, clientMessage, joinInput, loginInput, password, roomUpdate, verifyInviteInput, type ChatMessage, type MediaLatency, type Member, type MemberLatencies, type Mode, type ServerMessage } from '../shared/protocol';
import { load, newId, save, type RoomConfig } from './store';

const env = process.env;
const livekit = env.LIVEKIT_INTERNAL_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET && env.LIVEKIT_PUBLIC_URL
  ? new RoomServiceClient(env.LIVEKIT_INTERNAL_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET)
  : undefined;
const defaultMode: Mode = livekit ? 'sfu' : 'p2p';
const allowedOrigins = (env.APP_ORIGINS ?? 'http://localhost:5173,http://localhost:3000').split(',').map(s => s.trim());
const PENDING_TTL = 30_000;
const RESUME_TTL = 2 * 60_000;
const WINDOW_EXIT_GRACE = 8000;
const ADMIN_TTL = 12 * 60 * 60_000;
const COOKIE = 'kaihei_admin';
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest();
const adminUsername = env.ADMIN_USERNAME || 'admin';
const factoryAdminPassword = 'admin';
const configuredPassword = env.ADMIN_PASSWORD || factoryAdminPassword;
const adminPassword = password.safeParse(configuredPassword);
const storedAdminHash = env.ADMIN_PASSWORD_HASH || undefined;
if (storedAdminHash && !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(storedAdminHash)) throw new Error('ADMIN_PASSWORD_HASH 必须是 bcrypt 哈希');
if (!storedAdminHash && configuredPassword !== factoryAdminPassword && (!adminPassword.success || adminPassword.data.length < 12)) {
  throw new Error('自定义 ADMIN_PASSWORD 必须至少 12 个字符且最多 72 字节');
}
let config = await load(defaultMode);
if (env.VOICE_BOOTSTRAP_ONLY === '1') process.exit(0);
const bootstrapAdminHash = storedAdminHash ?? config.adminPasswordHash ?? await bcrypt.hash(configuredPassword, 11);
const needsInitialPasswordChange = !config.adminPasswordHash && await bcrypt.compare(factoryAdminPassword, bootstrapAdminHash);
const currentAdminHash = () => config.adminPasswordHash ?? bootstrapAdminHash;
const mustChangeAdminPassword = () => needsInitialPasswordChange && !config.adminPasswordHash;
const makeInvite = (room: RoomConfig) =>
  createHmac('sha256', Buffer.from(room.inviteKey, 'base64url')).update('kaihei:guest:v1:').update(room.passwordHash).digest('base64url');
let guestInvite = makeInvite(config);
const incarnation = newId();
let revision = 0;
const adminSessions = new Map<string, number>();

interface Seat extends Member {
  room: RoomState;
  sessionKey: string;
  socket?: WebSocket;
  expires: number;
  chatTimes: number[];
  adminKey?: string;
  present?: boolean;
  sfuLatency?: { epoch: number; connection: string; at: number; sample: MediaLatency };
}
interface RoomState {
  id: string;
  name: string;
  mode: Mode;
  epoch: number;
  seats: Map<string, Seat>;
  chat: ChatMessage[];
  watchers: Set<WebSocket>;
}
const makeChannel = (channel: RoomConfig['channels'][number]): RoomState => ({
  ...channel, epoch: ++revision, seats: new Map(), chat: [], watchers: new Set()
});
const rooms = new Map(config.channels.map(channel => [channel.id, makeChannel(channel)]));
const sessions = new Map<string, Seat>();
const sfuName = (room: RoomState) => `voice-${incarnation}-${room.id}-${room.epoch}`;
const isAdmin = (key?: string) => Boolean(key && (adminSessions.get(key) ?? 0) > Date.now());
const canManage = (key?: string) => isAdmin(key) && !mustChangeAdminPassword();
const adminKeyOf = (cookie?: string) => {
  const raw = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  return raw && /^[A-Za-z0-9_-]{43}$/.test(raw) ? digest(raw).toString('hex') : undefined;
};
const active = (seat: Seat) => seat.socket?.readyState === WebSocket.OPEN;
const activeSeats = (room: RoomState) => [...room.seats.values()].filter(active);
const capacity = (room: RoomState) => room.mode === 'p2p' ? 6 : 64;

function commit(next: RoomConfig) {
  save(next);
  config = next;
  guestInvite = makeInvite(next);
}

function send(socket: WebSocket | undefined, message: ServerMessage) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 512_000) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(message));
}

function broadcast(room: RoomState) {
  const connected = activeSeats(room);
  const members = connected.map(({ id, nickname, muted, connection, avatar }) => ({
    id, nickname, muted, connection, avatar
  }));
  const channels = [...rooms.values()].map(({ id, name, mode, seats }) => ({
    id, name, mode, count: [...seats.values()].filter(active).length
  }));
  for (const seat of connected) {
    send(seat.socket, {
      type: 'state', roomId: room.id, name: config.name, channelName: room.name, channels, mode: room.mode,
      epoch: room.epoch, self: seat.id, admin: canManage(seat.adminKey), members, invite: guestInvite
    });
  }
}
function broadcastAll() {
  for (const room of rooms.values()) broadcast(room);
}

function channelMembers(room: RoomState): Extract<ServerMessage, { type: 'channel-members' }> {
  const members = activeSeats(room).map(({ id, nickname, avatar }) => ({ id, nickname, avatar }));
  return { type: 'channel-members', channel: room.id, members };
}

function publishChannelMembers(room: RoomState) {
  if (!room.watchers.size) return;
  const message = channelMembers(room);
  for (const watcher of room.watchers) send(watcher, message);
}

function forget(seat: Seat, message?: string) {
  const wasActive = active(seat);
  seat.room.seats.delete(seat.id);
  sessions.delete(seat.sessionKey);
  presence(seat, 'leave');
  const socket = seat.socket;
  seat.socket = undefined;
  if (message) send(socket, { type: 'ended', message });
  socket?.close(4003, 'session ended');
  if (wasActive) publishChannelMembers(seat.room);
}

function publishChat(room: RoomState, message: ChatMessage) {
  room.chat.push(message);
  if (room.chat.length > 50) room.chat.shift();
  for (const member of activeSeats(room)) send(member.socket, { type: 'chat', message });
}

function presence(seat: Seat, kind: 'join' | 'leave') {
  const joining = kind === 'join';
  if (Boolean(seat.present) === joining) return;
  seat.present = joining;
  publishChat(seat.room, {
    id: randomUUID(), kind, author: seat.id, nickname: seat.nickname, at: Date.now(), channel: seat.room.name
  });
}

function retireSfu(name: string) {
  void livekit?.deleteRoom(name).catch(() => {
    // An empty LiveKit room may already have expired.
  });
}

// Each SFU epoch uses a separate LiveKit room. Old tokens can never join the new epoch.
function advance(room: RoomState, mode: Mode) {
  const old = room.mode === 'sfu' ? sfuName(room) : undefined;
  room.epoch = ++revision;
  room.mode = mode;
  broadcastAll();
  if (old) retireSfu(old);
}

function iceServers(seat: Seat): RTCIceServer[] {
  const urls = env.TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
  const stun = env.STUN_URLS?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
  const servers: RTCIceServer[] = stun.length ? [{ urls: stun }] : [];
  if (urls.length && env.TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 3600}:${seat.id}`;
    const credential = createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
    servers.push({ urls, username, credential });
  }
  return servers;
}

const app = express();
app.disable('x-powered-by');
if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);
app.use((_req, res, next) => {
  res.set({ 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'microphone=(self), speaker-selection=(self), camera=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
  next();
});
app.use('/api', express.json({ limit: '4kb' }), (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
    res.status(403).json({ error: '来源不被允许' });
    return;
  }
  next();
});
const limiter = (limit: number) => rateLimit({
  windowMs: 60_000, limit, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: '操作过于频繁，请稍后重试' }
});
app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/room', (req, res) => {
  const admin = isAdmin(adminKeyOf(req.headers.cookie));
  res.json({ name: config.name, admin, mustChangePassword: admin && mustChangeAdminPassword() });
});
app.post('/api/admin/login', limiter(5), async (req, res) => {
  const input = loginInput.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '请检查管理员账号和密码格式' });
  const hash = currentAdminHash();
  const valid = await bcrypt.compare(input.data.password, hash);
  if (!valid || hash !== currentAdminHash() || input.data.username !== adminUsername) {
    return res.status(401).json({ error: '管理员账号或密码错误' });
  }
  const previous = adminKeyOf(req.headers.cookie);
  if (previous) adminSessions.delete(previous);
  const session = token();
  adminSessions.set(digest(session).toString('hex'), Date.now() + ADMIN_TTL);
  res.cookie(COOKIE, session, { httpOnly: true, secure: req.secure, sameSite: 'strict', maxAge: ADMIN_TTL, path: '/' });
  return res.json({ ok: true, mustChangePassword: mustChangeAdminPassword() });
});
app.post('/api/admin/logout', (req, res) => {
  const previous = adminKeyOf(req.headers.cookie);
  if (previous) adminSessions.delete(previous);
  res.clearCookie(COOKIE, { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/' });
  broadcastAll();
  return res.json({ ok: true });
});
app.use('/api/admin', (req, res, next) => {
  if (!isAdmin(adminKeyOf(req.headers.cookie))) {
    res.status(403).json({ error: '请先登录管理员账号' });
    return;
  }
  next();
}, limiter(30));
app.patch('/api/admin/password', limiter(5), async (req, res) => {
  const input = adminPasswordInput.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '新管理员密码至少 12 个字符且最多 72 字节' });
  const { currentPassword, newPassword } = input.data;
  if (newPassword === currentPassword) return res.status(400).json({ error: '新密码需与当前密码不同' });
  const oldHash = currentAdminHash();
  if (!await bcrypt.compare(currentPassword, oldHash)) return res.status(401).json({ error: '当前管理员密码错误' });
  const adminPasswordHash = await bcrypt.hash(newPassword, 11);
  const key = adminKeyOf(req.headers.cookie);
  if (!key || !isAdmin(key) || oldHash !== currentAdminHash()) {
    return res.status(403).json({ error: '管理员登录已失效，请重新登录' });
  }
  commit({ ...config, adminPasswordHash });
  // Keep the initiating browser signed in. All other administrator cookies
  // immediately lose permissions, including existing WebSocket connections.
  for (const other of adminSessions.keys()) if (other !== key) adminSessions.delete(other);
  broadcastAll();
  return res.json({ ok: true });
});
app.use('/api/admin', (_req, res, next) => {
  if (mustChangeAdminPassword()) {
    res.status(403).json({ error: '请先修改初始管理员密码' });
    return;
  }
  next();
});
app.patch('/api/admin/room', async (req, res) => {
  const input = roomUpdate.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '房间名最多 48 字，房间密码至少 6 字符且最多 72 字节' });
  const hash = input.data.password ? await bcrypt.hash(input.data.password, 11) : undefined;
  if (!isAdmin(adminKeyOf(req.headers.cookie))) return res.status(403).json({ error: '管理员登录已过期' });
  commit({ ...config, name: input.data.name, passwordHash: hash ?? config.passwordHash });
  broadcastAll();
  return res.json({ ok: true, invite: guestInvite });
});
app.post('/api/admin/channels', (req, res) => {
  const input = channelInput.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '请输入 1–48 字的频道名' });
  if (rooms.size >= 24) return res.status(409).json({ error: '最多保留 24 个频道' });
  const channel = { id: newId(), name: input.data.name, mode: defaultMode };
  commit({ ...config, channels: [...config.channels, channel] });
  rooms.set(channel.id, makeChannel(channel));
  broadcastAll();
  return res.status(201).json({ id: channel.id });
});
app.patch('/api/admin/channels/:id', (req, res) => {
  const input = channelInput.safeParse(req.body);
  const channel = rooms.get(String(req.params.id));
  if (!input.success || !channel) return res.status(400).json({ error: '请检查频道与名称' });
  commit({ ...config, channels: config.channels.map(item => item.id === channel.id ? { ...item, name: input.data.name } : item) });
  channel.name = input.data.name;
  broadcastAll();
  return res.json({ ok: true });
});
app.delete('/api/admin/channels/:id', (req, res) => {
  const channel = rooms.get(String(req.params.id));
  if (!channel) return res.status(404).json({ error: '频道不存在' });
  if (rooms.size <= 1 || channel.seats.size) return res.status(409).json({ error: '只能删除空闲频道，且至少保留一个频道' });
  commit({ ...config, channels: config.channels.filter(item => item.id !== channel.id) });
  rooms.delete(channel.id);
  broadcastAll();
  if (channel.mode === 'sfu') retireSfu(sfuName(channel));
  return res.json({ ok: true });
});
const guestPasswordLimiter = limiter(15);
async function inviteForRoomPassword(value: string) {
  const hash = config.passwordHash;
  if (await bcrypt.compare(value, hash) && hash === config.passwordHash) return guestInvite;
}

app.post('/api/invite/verify', guestPasswordLimiter, async (req, res) => {
  const input = verifyInviteInput.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '请检查房间密码格式' });
  const seat = sessions.get(digest(input.data.session).toString('hex'));
  if (!seat || !active(seat)) return res.status(403).json({ error: '请先加入语音房' });
  const invite = await inviteForRoomPassword(input.data.password);
  if (!invite) return res.status(401).json({ error: '房间密码错误' });
  return res.json({ invite });
});

app.post('/api/join', guestPasswordLimiter, async (req, res) => {
  const input = joinInput.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: '请检查密码和昵称格式' });
  const adminKey = input.data.admin ? adminKeyOf(req.headers.cookie) : undefined;
  let invite = guestInvite;
  if (input.data.admin) {
    if (!isAdmin(adminKey)) return res.status(403).json({ error: '请先登录管理员账号' });
    if (mustChangeAdminPassword()) return res.status(403).json({ error: '请先修改初始管理员密码' });
  } else if (input.data.invite) {
    // Sharing grants guest access and follows password rotation without
    // storing or returning the room password, even for an administrator.
    if (!timingSafeEqual(Buffer.from(input.data.invite), Buffer.from(guestInvite))) {
      return res.status(401).json({ error: '邀请链接已失效，请输入当前房间密码' });
    }
  } else {
    const verifiedInvite = input.data.password && await inviteForRoomPassword(input.data.password);
    if (!verifiedInvite || verifiedInvite !== guestInvite) {
      return res.status(401).json({ error: '房间密码错误' });
    }
    invite = verifiedInvite;
  }
  const room = [...rooms.values()].find(channel => channel.seats.size < capacity(channel));
  if (!room) return res.status(409).json({ error: '所有频道已满，请联系管理员扩容' });
  const session = token();
  const seat: Seat = {
    id: randomUUID(), connection: '', sessionKey: digest(session).toString('hex'),
    nickname: input.data.nickname, avatar: input.data.avatar ?? newId(), muted: true, room, expires: Date.now() + PENDING_TTL, chatTimes: [], adminKey
  };
  sessions.set(seat.sessionKey, seat);
  room.seats.set(seat.id, seat);
  return res.json({ session, invite });
});
app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));
const webRoot = resolve('dist/web');
app.use(express.static(webRoot));
app.get(['/', '/r/:id'], (_req, res) => res.sendFile(resolve(webRoot, 'index.html')));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (error as { status?: number }).status;
  res.status(status === 400 || status === 413 ? status : 500).json({ error: '请求处理失败' });
});

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 32_768, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/signal' || !req.headers.origin || !allowedOrigins.includes(req.headers.origin) || wss.clients.size >= 2048) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, adminKeyOf(req.headers.cookie)));
});

wss.on('connection', (ws: WebSocket, cookieKey?: string) => {
  let seat: Seat | undefined;
  let probe: Buffer | undefined;
  let probedAt = 0;
  let windowStart = Date.now();
  let count = 0;
  let lastMedia = 0;
  let lastMediaEpoch = 0;
  const fail = (message: string) => send(ws, { type: 'error', message });
  const deadline = setTimeout(() => ws.close(4003, 'auth timeout'), 5000);
  const ping = () => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (probe) {
      if (performance.now() - probedAt >= 15_000) ws.terminate();
      return;
    }
    probe = randomBytes(8);
    probedAt = performance.now();
    ws.ping(probe);
  };
  const heartbeat = setInterval(ping, 5000);
  ws.on('pong', payload => {
    if (!probe?.equals(payload)) return;
    probe = undefined;
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', code => {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    for (const room of rooms.values()) room.watchers.delete(ws);
    if (seat?.socket !== ws) return;
    seat.socket = undefined;
    // A window exit gets a short grace period for refresh. Transport failures
    // keep the session resumable without announcing a departure in chat.
    seat.expires = Date.now() + (code === 4001 || code === 1001 ? WINDOW_EXIT_GRACE : RESUME_TTL);
    broadcastAll();
    publishChannelMembers(seat.room);
  });
  ws.on('message', async (raw, binary) => {
    if (Date.now() - windowStart >= 1000) {
      windowStart = Date.now();
      count = 0;
    }
    if (binary || ++count > 120) return ws.close(1008, 'message limit');
    try {
      const parsed = clientMessage.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success) return ws.close(1008, 'invalid message');
      const msg = parsed.data;
      if (!seat) {
        if (msg.type !== 'auth') return ws.close(4003, 'auth required');
        const found = sessions.get(digest(msg.session).toString('hex'));
        if (!found || (found.adminKey && found.adminKey !== cookieKey) || (!active(found) && found.expires < Date.now())) {
          send(ws, { type: 'ended', message: '会话已失效，请重新加入房间' });
          return ws.close(4003, 'invalid session');
        }
        found.socket?.close(4002, 'session replaced');
        found.socket = ws;
        found.connection = randomUUID();
        found.muted = true;
        seat = found;
        clearTimeout(deadline);
        broadcastAll();
        publishChannelMembers(found.room);
        send(ws, { type: 'chatHistory', messages: found.room.chat });
        presence(found, 'join');
        ping();
        return;
      }
      if (seat.socket !== ws) return;
      const room = seat.room;
      switch (msg.type) {
        case 'auth': return ws.close(1008, 'already authorized');
        case 'ping': return send(ws, { type: 'pong', nonce: msg.nonce });
        case 'mute':
          if (seat.muted !== msg.muted) {
            seat.muted = msg.muted;
            broadcast(room);
          }
          return;
        case 'chat': {
          const now = Date.now();
          seat.chatTimes = seat.chatTimes.filter(time => now - time < 10_000);
          if (seat.chatTimes.length >= 5) return fail('消息发得太快，请稍后再试');
          seat.chatTimes.push(now);
          const message: ChatMessage = {
            id: randomUUID(), kind: 'text', author: seat.id, nickname: seat.nickname, text: msg.text, at: now
          };
          publishChat(room, message);
          return;
        }
        case 'leave':
          if (room.mode === 'sfu') void livekit?.removeParticipant(sfuName(room), seat.id).catch(() => {});
          forget(seat);
          return broadcastAll();
        case 'avatar':
          seat.avatar = newId();
          publishChannelMembers(room);
          return broadcast(room);
        case 'rename':
          if (seat.nickname !== msg.nickname) {
            seat.nickname = msg.nickname;
            broadcast(room);
            publishChannelMembers(room);
          }
          return;
        case 'watch-channel': {
          const target = rooms.get(msg.channel);
          if (!target) return;
          if (msg.open) {
            target.watchers.add(ws);
            send(ws, channelMembers(target));
          } else {
            target.watchers.delete(ws);
          }
          return;
        }
        case 'move': {
          const target = rooms.get(msg.channel);
          if (!target || target === room) return;
          if (target.seats.size >= capacity(target)) return fail(target.mode === 'p2p' ? '该 P2P 频道已满，请联系管理员切换 SFU' : '该频道已满');
          if (room.mode === 'sfu') void livekit?.removeParticipant(sfuName(room), seat.id).catch(() => {});
          room.seats.delete(seat.id);
          seat.present = false;
          seat.room = target;
          seat.connection = randomUUID();
          target.seats.set(seat.id, seat);
          lastMedia = 0;
          broadcastAll();
          publishChannelMembers(room);
          publishChannelMembers(target);
          send(ws, { type: 'chatHistory', messages: target.chat });
          presence(seat, 'join');
          return;
        }
        case 'sfu-latency': {
          if (room.mode !== 'sfu' || room.epoch !== msg.epoch) return;
          const now = performance.now();
          const previous = seat.sfuLatency;
          if (previous?.epoch === msg.epoch && previous.connection === seat.connection && now - previous.at < 500) return;
          // The socket determines the member identity. Clients only report their own sample.
          seat.sfuLatency = { epoch: msg.epoch, connection: seat.connection, at: now, sample: msg.sample };
          return;
        }
        case 'signal': {
          if (room.mode === 'p2p' && room.epoch === msg.epoch && msg.target !== seat.id) {
            const target = room.seats.get(msg.target);
            if (target?.connection === msg.targetConnection) send(target.socket, {
              type: 'signal', from: seat.id, fromConnection: seat.connection, epoch: room.epoch, payload: msg.payload
            });
          }
          return;
        }
        case 'media': {
          if (msg.epoch !== room.epoch || (lastMediaEpoch === msg.epoch && Date.now() - lastMedia < 250)) return;
          lastMedia = Date.now();
          lastMediaEpoch = msg.epoch;
          const response: Extract<ServerMessage, { type: 'media' }> = {
            type: 'media', epoch: msg.epoch, iceServers: iceServers(seat)
          };
          if (room.mode === 'sfu') {
            const access = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
              identity: seat.id, name: seat.nickname, ttl: '45s'
            });
            access.addGrant({
              roomJoin: true, room: sfuName(room), canPublish: true,
              canPublishSources: [TrackSource.MICROPHONE], canSubscribe: true, canPublishData: false
            });
            response.url = env.LIVEKIT_PUBLIC_URL;
            response.token = await access.toJwt();
          }
          if (seat.room === room && room.epoch === msg.epoch && seat.socket === ws) send(ws, response);
          return;
        }
        // The admin seat and the login cookie must match for each management action.
        case 'mode':
          if (!seat.adminKey || seat.adminKey !== cookieKey || !canManage(cookieKey)) return fail('需要房间管理员权限');
          if (msg.mode === room.mode) return;
          if (msg.mode === 'p2p' && room.seats.size > 6) return fail('请等成员数降到 6 人再切换 P2P');
          if (msg.mode === 'sfu' && !livekit) return fail('服务器尚未配置 LiveKit');
          commit({ ...config, channels: config.channels.map(item => item.id === room.id ? { ...item, mode: msg.mode } : item) });
          return advance(room, msg.mode);
        case 'kick': {
          if (!seat.adminKey || seat.adminKey !== cookieKey || !canManage(cookieKey)) return fail('需要房间管理员权限');
          const target = room.seats.get(msg.target);
          if (!target || target === seat) return fail('成员已离开或无法移除自己');
          forget(target, '你已被管理员移出房间');
          // Self-hosted LiveKit cannot revoke an issued JWT. Move survivors into a
          // fresh epoch, so replay can only reach the abandoned room.
          return room.mode === 'sfu' ? advance(room, 'sfu') : broadcastAll();
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError) ws.close(1008, 'invalid JSON');
      else fail('操作失败，请重试');
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const seat of room.seats.values()) {
      if (!seat.socket && seat.expires <= now) forget(seat);
    }
  }
  for (const [key, expires] of adminSessions) if (now >= expires) adminSessions.delete(key);
}, 5000).unref();

// Keep SFU metrics separate from presence updates and drop samples after a
// channel move, a change of mode, or a pause in reporting.
setInterval(() => {
  const now = performance.now();
  for (const room of rooms.values()) {
    if (room.mode !== 'sfu') continue;
    const connected = activeSeats(room);
    if (!connected.length) continue;
    const members: MemberLatencies = {};
    for (const seat of connected) {
      const report = seat.sfuLatency;
      if (report?.epoch !== room.epoch || report.connection !== seat.connection || now - report.at > 5000) continue;
      members[seat.id] = { connection: report.connection, sample: report.sample };
    }
    for (const seat of connected) send(seat.socket, { type: 'sfu-latencies', epoch: room.epoch, members });
  }
}, 1000).unref();


server.listen(Number(env.PORT ?? 3000), env.BIND_HOST ?? '127.0.0.1', () => {
  console.log('Voice server ready');
});
