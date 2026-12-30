import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { mode, password, roomId, title, type Mode } from '../shared/protocol';

const format = z.strictObject({
  name: title,
  passwordHash: z.string().regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/),
  adminPasswordHash: z.string().regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/).optional(),
  inviteKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  channels: z.array(z.strictObject({ id: roomId, name: title, mode })).min(1).max(24)
    .refine(channels => new Set(channels.map(channel => channel.id)).size === channels.length)
});
export type RoomConfig = z.infer<typeof format> & { inviteKey: string };
export const newId = () => randomBytes(9).toString('base64url');
const path = resolve(process.env.VOICE_DATA_FILE ?? '.voice-data/room.json');

export function save(config: RoomConfig) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const pending = path + '.pending';
  writeFileSync(pending, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flush: true });
  renameSync(pending, path);
}

export async function load(defaultMode: Mode): Promise<RoomConfig> {
  try {
    const stored = format.parse(JSON.parse(readFileSync(path, 'utf8')));
    const config = { ...stored, inviteKey: stored.inviteKey ?? randomBytes(32).toString('base64url') };
    if (!stored.inviteKey) save(config);
    return config;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取永久房间配置，请检查数据文件', { cause: error });
  }
  const initialPassword = password.safeParse(process.env.ROOM_INITIAL_PASSWORD);
  if (!initialPassword.success) throw new Error('请设置 ROOM_INITIAL_PASSWORD 后再启动');
  const config: RoomConfig = {
    name: title.parse(process.env.ROOM_INITIAL_NAME || '开黑小队'),
    passwordHash: await bcrypt.hash(initialPassword.data, 11),
    inviteKey: randomBytes(32).toString('base64url'),
    channels: [{ id: newId(), name: '大厅', mode: defaultMode }]
  };
  save(config);
  return config;
}
