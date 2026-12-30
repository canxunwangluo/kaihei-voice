import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const probe = createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const data = await mkdtemp(join(tmpdir(), 'kaihei-admin-test-'));
const origin = `http://127.0.0.1:${port}`;
const roomPassword = 'local-room-test-1234';
const newPassword = 'local-updated-admin-1234';
let child;

async function start() {
  let output = '';
  child = spawn(process.execPath, ['dist/server.mjs'], {
    env: { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', APP_ORIGINS: origin,
      ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: '',
      ROOM_INITIAL_PASSWORD: roomPassword, VOICE_BOOTSTRAP_ONLY: '',
      VOICE_DATA_FILE: join(data, 'room.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { output = (output + chunk.toString()).slice(-2000); });
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`test server exited on startup: ${output}`);
    const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (health?.ok) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`test server did not start on port ${port}: ${output}`);
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await exit;
}

function request(path, method, body, cookie) {
  return fetch(origin + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body) });
}

function login(password) {
  return request('/api/admin/login', 'POST', { username: 'admin', password });
}

try {
  await start();
  const first = await login('admin');
  assert.equal(first.status, 200);
  assert.equal((await first.json()).mustChangePassword, true);
  const cookie = first.headers.getSetCookie()[0].split(';')[0];
  const another = await login('admin');
  const otherCookie = another.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await request('/api/admin/channels', 'POST', { name: 'Blocked' }, cookie)).status, 403);
  assert.equal((await request('/api/join', 'POST', { nickname: '管理员测试', admin: true }, cookie)).status, 403);
  assert.equal((await request('/api/admin/password', 'PATCH', { currentPassword: 'wrong', newPassword }, cookie)).status, 401);
  assert.equal((await request('/api/admin/password', 'PATCH', { currentPassword: 'admin', newPassword }, cookie)).status, 200);
  assert.equal((await request('/api/admin/channels', 'POST', { name: 'Blocked' }, otherCookie)).status, 403);
  assert.equal((await request('/api/admin/channels', 'POST', { name: '已获权限' }, cookie)).status, 201);
  assert.equal((await request('/api/join', 'POST', { nickname: '访客测试', password: roomPassword })).status, 200);
  await stop();
  await start();
  assert.equal((await login('admin')).status, 401);
  const updated = await login(newPassword);
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).mustChangePassword, false);
  console.log('默认登录、强制改密、撤销其他会话、房间密码不变及重启后保留新密码均通过');
} finally {
  await stop();
  await rm(data, { recursive: true, force: true });
}
