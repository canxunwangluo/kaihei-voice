import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';

const origin = new URL(process.argv[2]).origin;
const adminPassword = randomBytes(18).toString('base64url');
const roomPassword = randomBytes(12).toString('base64url');
const adminHash = await bcrypt.hash(adminPassword, 11);
const invite = origin + '/#' + new URLSearchParams({ p: roomPassword });

await mkdir('.voice-data', { recursive: true, mode: 0o700 });
await writeFile('private-access.txt', [
  '私人语音室初始凭据。只把访客邀请链接发给队友。',
  `入口 ${origin}/`,
  '管理员账号 admin',
  `管理员密码 ${adminPassword}`,
  `初始房间密码 ${roomPassword}`,
  `带密码访客邀请 ${invite}`,
  ''
].join('\n'), { mode: 0o600, flag: 'wx' });
await writeFile('.voice-data/online-bootstrap.env', [
  'ADMIN_USERNAME=admin',
  `ADMIN_PASSWORD_HASH='${adminHash}'`,
  `ROOM_INITIAL_PASSWORD=${roomPassword}`,
  ''
].join('\n'), { mode: 0o600, flag: 'wx' });
