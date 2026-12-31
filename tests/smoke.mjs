import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const origin = process.env.SMOKE_ORIGIN ?? 'http://localhost:3000';
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  channel: process.env.CHROME_PATH ? undefined : 'chrome',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
});
const options = {
  permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
  // Isolated QA may serve the UI through a tunnel while reusing LiveKit at its
  // public HTTPS origin. Production keeps the normal same-origin CSP.
  bypassCSP: process.env.SMOKE_TUNNELED_LIVEKIT === '1'
};
const adminContext = await browser.newContext(options);
const guestContext = await browser.newContext(options);
const admin = await adminContext.newPage();
const guest = await guestContext.newPage();
const relay = process.env.SMOKE_RELAY === '1' ? '?relay=1' : '';
const adminPassword = process.env.SMOKE_ADMIN_PASSWORD ?? 'local-admin-test-1234';
const roomPassword = process.env.SMOKE_ROOM_PASSWORD ?? 'local-guest-test-1234';

for (const [context, sfuRtt, voiceSignal] of [[adminContext, 47, false], [guestContext, 113, true]]) {
  await context.addInitScript(({ milliseconds, voiceSignal }) => {
    // Sample actual inbound Opus bytes rather than treating a "connected" label as audio.
    const peers = [];
    window.__voiceTestPeers = peers;
    window.__voiceTestTones = 0;
    window.__voiceTestPeak = 0;
    const readSamples = AnalyserNode.prototype.getFloatTimeDomainData;
    AnalyserNode.prototype.getFloatTimeDomainData = function (samples) {
      readSamples.call(this, samples);
      for (const sample of samples) window.__voiceTestPeak = Math.max(window.__voiceTestPeak, Math.abs(sample));
    };
    const oscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      window.__voiceTestTones++;
      return oscillator.call(this);
    };
    if (voiceSignal) {
      // Playwright's fake microphone can provide silence. Inject a known
      // signal upstream of the real WebRTC sender for the speaking ring test.
      const getUserMedia = MediaDevices.prototype.getUserMedia;
      MediaDevices.prototype.getUserMedia = async function (constraints) {
        const permissionStream = await getUserMedia.call(this, constraints);
        if (!constraints?.audio || constraints.video) return permissionStream;
        const context = new AudioContext();
        const destination = context.createMediaStreamDestination();
        const gain = context.createGain();
        gain.gain.value = 0.18;
        const signal = oscillator.call(context);
        signal.frequency.value = 371;
        signal.connect(gain).connect(destination);
        signal.start();
        await context.resume();
        permissionStream.getTracks().forEach(track => track.stop());
        window.addEventListener('pagehide', () => { void context.close(); }, { once: true });
        return destination.stream;
      };
    }
    // Keep audio verification on the real peer connection, while making
    // the two SFU samples distinct so we can detect a misattributed row.
    const senderStats = RTCRtpSender.prototype.getStats;
    RTCRtpSender.prototype.getStats = async function () {
      const report = new Map(await senderStats.call(this));
      for (const [id, stat] of report) {
        if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
          report.set(id, { ...stat, currentRoundTripTime: milliseconds / 1000 });
        }
      }
      return report;
    };
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(config) {
        super(config);
        peers.push(this);
        this.__relayPorts = new Set();
        this.addEventListener('icecandidate', ({ candidate }) => {
          if (candidate?.type === 'relay') this.__relayPorts.add(candidate.port);
        });
      }
    };
  }, { milliseconds: sfuRtt, voiceSignal });
}

async function assertAudio(page) {
  const sample = async () => page.evaluate(async () => {
    let bytes = 0;
    let relay = false;
    const connections = [];
    for (const peer of window.__voiceTestPeers) {
      if (peer.connectionState === 'closed') continue;
      const stats = await peer.getStats();
      const connection = { state: peer.connectionState, ice: peer.iceConnectionState, selected: [] };
      for (const report of stats.values()) {
        if (report.type === 'inbound-rtp' && report.kind === 'audio' &&
            stats.get(report.codecId)?.mimeType?.toLowerCase() === 'audio/opus') bytes += report.bytesReceived;
        if (report.type === 'transport') {
          const pair = stats.get(report.selectedCandidatePairId);
          const localCandidate = stats.get(pair?.localCandidateId);
          const local = localCandidate?.candidateType;
          const remote = stats.get(pair?.remoteCandidateId)?.candidateType;
          if (local) connection.selected.push(`${local}/${remote ?? '?'}`);
          // A same-host SFU can see the relay's private IP. Chrome learns a
          // peer-reflexive candidate for that endpoint while retaining its relay port.
          const derivedRelay = local === 'prflx' && peer.getConfiguration().iceTransportPolicy === 'relay'
            && peer.__relayPorts.has(localCandidate.port);
          if (local === 'relay' || derivedRelay) relay = true;
        }
      }
      connections.push(connection);
    }
    return { bytes, relay, connections };
  });
  const first = await sample();
  let current = first;
  for (let attempt = 0; attempt < 40; attempt++) {
    current = await sample();
    if (current.bytes > first.bytes && (!relay || current.relay)) return;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  assert.fail(`Opus 音频或 TURN 检查失败，起始字节 ${first.bytes}，最终统计 ${JSON.stringify(current)}`);
}

async function checkPair(mode) {
  const label = mode === 'P2P' ? 'P2P 已就绪' : 'SFU 已连接';
  await Promise.all([admin, guest].map(page => page.getByText(label, { exact: true }).waitFor()));
  await Promise.all([admin, guest].map(assertAudio));
  for (const [page, own, other] of [[admin, '队长', '队友'], [guest, '队友', '队长']]) {
    const rows = page.locator('.members li');
    assert.match(await rows.first().innerText(), new RegExp(own));
    if (mode === 'SFU') {
      for (const [nickname, expected] of [['队长', '47 ms'], ['队友', '113 ms']]) {
        const measured = rows.filter({ hasText: nickname }).locator('.rtt');
        await measured.getByText(expected, { exact: true }).waitFor();
        if (relay) await measured.getByText('中继', { exact: true }).waitFor();
      }
    } else {
      const measured = rows.filter({ hasText: other }).locator('.rtt');
      await measured.locator('.rtt-number').filter({ hasText: /^\d+ ms$/ }).waitFor();
      assert.equal(await rows.filter({ hasText: own }).locator('.rtt').count(), 0);
      if (relay) await measured.getByText('中继', { exact: true }).waitFor();
    }
    assert.equal(await page.locator('.room .rtt').count(), 0);
  }
  console.log(`${mode} 双向 Opus${relay ? ' / TURN' : ''}通过`);
}

try {
  await admin.goto(origin + '/' + relay);
  await admin.getByRole('button', { name: '管理员', exact: true }).click();
  await admin.getByLabel('管理员账号').fill(process.env.SMOKE_ADMIN_USERNAME ?? 'admin');
  await admin.getByLabel('管理员密码').fill(adminPassword);
  await admin.getByRole('button', { name: '登录管理员' }).click();
  await admin.getByLabel('昵称').fill('队长');
  await admin.getByRole('button', { name: '加入语音' }).click();
  await admin.getByRole('heading', { name: '大厅' }).waitFor();
  const initialMode = (await admin.locator('.room-title .mode').innerText()).trim();
  assert.ok(['P2P', 'SFU'].includes(initialMode));
  if (process.env.SMOKE_EXPECT_DEFAULT) assert.equal(initialMode, process.env.SMOKE_EXPECT_DEFAULT);
  await admin.getByRole('button', { name: '邀请', exact: true }).click();
  const share = admin.getByRole('dialog', { name: '邀请好友' });
  await share.getByLabel('访客密码').fill(roomPassword + '-wrong');
  await share.getByRole('button', { name: '生成链接' }).click();
  await share.getByRole('alert').getByText('房间密码错误').waitFor();
  await share.getByLabel('访客密码').fill(roomPassword);
  await share.getByRole('button', { name: '生成链接' }).click();
  const invite = new URL(await share.getByLabel('邀请链接').inputValue());
  assert.equal(await share.getByText('复制成功', { exact: true }).count(), 0);
  await share.getByRole('button', { name: '复制', exact: true }).click();
  await share.getByText('复制成功', { exact: true }).waitFor();
  const firstCopiedInvite = invite.href;
  assert.equal(await admin.evaluate(() => navigator.clipboard.readText()), firstCopiedInvite);
  assert.equal(new URLSearchParams(invite.hash.slice(1)).get('p'), roomPassword);
  await share.getByRole('button', { name: '关闭', exact: true }).click();
  if (relay) invite.search = relay;
  await guest.goto(invite.href);
  await guest.getByText('邀请链接已授权，可直接加入').waitFor();
  assert.equal(await guest.getByLabel('房间密码', { exact: true }).count(), 0);
  assert.equal(new URL(guest.url()).hash, '');
  await guest.getByLabel('昵称').fill('队友');
  await guest.getByRole('button', { name: '加入语音' }).click();
  await checkPair(initialMode);
  const guestRow = admin.locator('.members li').filter({ hasText: '队友' });
  try {
    await guestRow.locator('.avatar.speaking').waitFor({ timeout: 10_000 });
  } catch (error) {
    const audio = await admin.evaluate(async () => {
      const reports = await Promise.all(window.__voiceTestPeers.map(peer => peer.getStats()));
      return { peak: window.__voiceTestPeak, inbound: reports.flatMap(report => [...report.values()].filter(stat => stat.type === 'inbound-rtp' && stat.kind === 'audio')
        .map(({ audioLevel, totalAudioEnergy, totalSamplesDuration, packetsReceived }) =>
          ({ audioLevel, totalAudioEnergy, totalSamplesDuration, packetsReceived }))) };
    });
    console.log(JSON.stringify({ audio, member: await guestRow.innerText() }));
    throw error;
  }
  const joined = admin.locator('.system-line').filter({ hasText: '队友加入了大厅' });
  await joined.last().waitFor();
  const adminChannels = admin.getByRole('navigation', { name: '语音频道' });
  assert.equal(await adminChannels.locator('.channel-member-list:visible').count(), 0);
  await adminChannels.getByRole('button', { name: '展开大厅成员' }).click();
  await adminChannels.locator('.channel-member-list:visible').getByText('队友', { exact: true }).waitFor();
  await adminChannels.getByRole('button', { name: '收起大厅成员' }).click();
  assert.equal(await adminChannels.locator('.channel-member-list:visible').count(), 0);
  const guestDeparture = admin.locator('.system-line').filter({ hasText: '队友离开了房间' });
  await guest.locator('.brand').click();
  await admin.bringToFront();
  await guest.getByRole('heading', { name: '大厅' }).waitFor();
  assert.equal(await guestDeparture.count(), 0);
  assert.match(await joined.last().locator('time').innerText(), /^\d{2}:\d{2}:\d{2}$/);
  await admin.waitForFunction(() => window.__voiceTestTones >= 2);
  assert.equal(await guest.getByRole('button', { name: '切换到 SFU' }).count(), 0);

  assert.equal(await guest.locator('.identity .rtt').count(), 0);
  await admin.getByRole('button', { name: '关闭 队友 的声音' }).click();
  await admin.getByRole('button', { name: '恢复 队友 的音量' }).click();
  await guest.getByRole('button', { name: '关闭麦克风' }).click();
  await admin.locator('.members li').filter({ hasText: '队友' }).getByRole('img', { name: '麦克风已关闭' }).waitFor();
  assert.equal(await guestRow.locator('.avatar.speaking').count(), 0);
  await guest.getByRole('button', { name: '开启麦克风' }).click();
  await guest.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true, value: () => Promise.reject(new Error('Clipboard permission denied'))
    });
  });
  await guest.getByRole('button', { name: '邀请', exact: true }).click();
  const fallback = guest.getByRole('dialog', { name: '邀请好友' });
  await fallback.getByRole('button', { name: '复制', exact: true }).click();
  await fallback.getByText('请手动复制链接').waitFor();
  assert.equal(new URL(await fallback.getByLabel('邀请链接').inputValue()).hash, invite.hash);
  await fallback.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(await guest.locator('.top .rtt').count(), 0);
  assert.equal((await guest.request.post(origin + '/api/admin/channels', { data: { name: '访客越权检查' } })).status(), 403);
  const portrait = guest.locator('.identity img');
  const initialPortrait = await portrait.getAttribute('src');
  await guest.getByRole('button', { name: '我的头像' }).click();
  const profile = guest.getByRole('dialog', { name: '我的头像' });
  await profile.getByRole('button', { name: '更换随机头像' }).click();
  await guest.waitForFunction(previous => document.querySelector('.identity img')?.getAttribute('src') !== previous, initialPortrait);
  const savedPortrait = await portrait.getAttribute('src');
  await profile.getByLabel('昵称', { exact: true }).fill('新的队友');
  await profile.getByRole('button', { name: '保存昵称' }).click();
  await admin.locator('.members').getByText('新的队友', { exact: true }).waitFor();
  await guest.waitForFunction(() => localStorage.getItem('kaihei.nickname') === '新的队友');
  await profile.getByLabel('昵称', { exact: true }).fill('队友');
  await profile.getByRole('button', { name: '保存昵称' }).click();
  await admin.locator('.members').getByText('队友', { exact: true }).waitFor();
  await guest.keyboard.press('Escape');
  await profile.waitFor({ state: 'hidden' });
  const channelName = `测试频道 ${Date.now().toString(36)}`;
  const management = admin.getByRole('dialog', { name: '房间管理' });
  await admin.getByRole('button', { name: '管理', exact: true }).click();
  await admin.getByLabel('新频道名称').fill(channelName);
  await admin.getByRole('button', { name: '创建频道' }).click();
  const toast = admin.locator('.toast').filter({ hasText: '频道已经创建' });
  await toast.waitFor();
  assert.equal(await toast.evaluate(element => getComputedStyle(element).position), 'fixed');
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  const guestChannels = guest.getByRole('navigation', { name: '语音频道' });
  await guestChannels.locator('.channel-join').filter({ hasText: channelName }).click();
  await guest.getByRole('heading', { name: channelName }).waitFor();
  if (process.env.SMOKE_EXPECT_DEFAULT) {
    assert.equal((await guest.locator('.room-title .mode').innerText()).trim(), process.env.SMOKE_EXPECT_DEFAULT);
  }
  await admin.locator('.channel-list button').filter({ hasText: channelName }).locator('small').getByText('1').waitFor();
  assert.equal(await guestChannels.locator('.channel-member-list:visible').count(), 0);
  await adminChannels.getByRole('button', { name: `展开${channelName}成员`, exact: true }).click();
  const viewedRoster = adminChannels.locator('.channel-member-list:visible');
  await viewedRoster.getByText('队友', { exact: true }).waitFor();
  await admin.getByRole('heading', { name: '大厅' }).waitFor();
  assert.equal(await guestDeparture.count(), 0);
  await guestChannels.locator('.channel-join').filter({ hasText: '大厅' }).click();
  await guest.getByRole('heading', { name: '大厅' }).waitFor();
  await viewedRoster.getByText('暂无成员', { exact: true }).waitFor();
  await adminChannels.getByRole('button', { name: `收起${channelName}成员`, exact: true }).click();
  await admin.getByRole('button', { name: '管理', exact: true }).click();
  const channelRow = admin.locator('.manage-channels li').filter({ hasText: channelName });
  await channelRow.getByRole('button', { name: '改名' }).click();
  await management.getByLabel('频道名称', { exact: true }).fill(channelName + ' 已改名');
  await management.getByRole('button', { name: '保存名称' }).click();
  const renamed = admin.locator('.manage-channels li').filter({ hasText: channelName + ' 已改名' });
  await renamed.getByRole('button', { name: '删除', exact: true }).click();
  await renamed.getByRole('button', { name: '确认删除' }).click();
  await renamed.waitFor({ state: 'detached' });
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  await checkPair(initialMode);
  console.log('管理员登录、邀请密码、创建/切换/编辑/删除频道及换头像通过');

  const text = `集合，准备开黑 <b>纯文本</b> ${channelName}`;
  if (process.env.SMOKE_NO_CHAT_WRITE !== '1') {
    await guest.getByRole('textbox', { name: '文字消息' }).fill(text);
    await guest.getByRole('button', { name: '发送', exact: true }).click();
    await admin.getByText(text, { exact: true }).waitFor();
  }
  if (process.env.SMOKE_SCREENSHOT) {
    await admin.screenshot({ path: process.env.SMOKE_SCREENSHOT, fullPage: true, animations: 'disabled' });
  }

  await admin.getByRole('button', { name: '语音设置', exact: true }).click();
  const settings = admin.getByRole('dialog', { name: '语音设置' });
  await settings.waitFor();
  await settings.getByRole('combobox', { name: /麦克风输入/ }).waitFor();
  await settings.getByRole('combobox', { name: /扬声器输出/ }).waitFor();
  const speaker = settings.getByRole('slider', { name: '扬声器总音量' });
  const inputGain = settings.getByRole('slider', { name: '麦克风输入音量' });
  const individual = admin.getByLabel('队友 的音量', { exact: true });
  const initialIndividual = await individual.inputValue();
  await speaker.press('ArrowLeft');
  assert.equal(await speaker.inputValue(), '0.95');
  assert.equal(await individual.inputValue(), initialIndividual);
  await admin.getByRole('button', { name: '测试麦克风', exact: true }).click();
  await admin.getByRole('meter').waitFor();
  await admin.waitForFunction(() => document.querySelector('meter')?.value > 0.001);
  await inputGain.press('Home');
  await admin.waitForFunction(() => document.querySelector('meter')?.value < 0.001);
  await inputGain.press('End');
  await admin.waitForFunction(() => document.querySelector('meter')?.value > 0.001);
  await admin.getByRole('button', { name: '停止麦克风测试' }).click();
  await admin.getByRole('button', { name: '本地回听' }).click();
  await admin.getByRole('button', { name: '停止回听' }).click();
  await admin.getByRole('button', { name: '播放测试音' }).click();
  assert.equal(await settings.getByText('按键说话', { exact: true }).count(), 0);
  const sounds = settings.getByRole('checkbox', { name: '成员加入和离开提示音' });
  await sounds.uncheck();
  assert.equal(await admin.evaluate(() => localStorage.getItem('kaihei.sounds.presence')), 'off');
  await sounds.check();
  const noise = settings.getByRole('combobox', { name: '麦克风降噪' });
  assert.equal(await noise.inputValue(), 'standard');
  await noise.selectOption('off');
  await admin.waitForFunction(() => localStorage.getItem('kaihei.mic.noise-suppression') === 'off');
  const wasmResponse = admin.waitForResponse(response => /rnnoise[^/]*\.wasm$/.test(response.url()) && response.ok());
  await noise.selectOption('strong');
  await wasmResponse;
  await admin.waitForFunction(() => localStorage.getItem('kaihei.mic.noise-suppression') === 'strong');
  await admin.getByRole('button', { name: '本地回听', exact: true }).click();
  await admin.waitForFunction(() => document.querySelector('meter')?.value > 0.0001);
  await admin.getByRole('button', { name: '停止回听' }).click();
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await checkPair(initialMode);
  console.log('频道进出提示音和时间、麦克风增益及独立的扬声器总音量通过');

  if (process.env.SMOKE_SFU === '1') {
    const otherMode = initialMode === 'SFU' ? 'P2P' : 'SFU';
    await admin.getByRole('button', { name: '管理', exact: true }).click();
    await admin.getByRole('button', { name: `切换到 ${otherMode}` }).click();
    await checkPair(otherMode);
    await admin.getByRole('button', { name: `切换到 ${initialMode}` }).click();
    await checkPair(initialMode);
    await management.getByRole('button', { name: '关闭', exact: true }).click();
  }
  await guest.reload();
  await guest.getByRole('button', { name: '恢复上次会话' }).click();
  await checkPair(initialMode);
  assert.equal(await portrait.getAttribute('src'), savedPortrait);
  if (process.env.SMOKE_NO_CHAT_WRITE !== '1') await guest.getByText(text, { exact: true }).waitFor();
  await admin.getByRole('button', { name: '移出', exact: true }).click();
  await admin.getByRole('button', { name: '确认', exact: true }).click();
  await guest.getByText('你已被管理员移出房间').waitFor();
  await admin.getByRole('button', { name: '帮助' }).click();
  const help = admin.getByRole('dialog', { name: '帮助' });
  await help.getByText('P2P 直连失败或一直重连怎么办？').waitFor();
  await help.getByRole('button', { name: '关闭', exact: true }).click();
  const updatedPassword = 'new-guest+&#测试';
  await admin.getByRole('button', { name: '管理', exact: true }).click();
  const newRoomTitle = '新的房间名称';
  await management.getByLabel('房间名称', { exact: true }).fill(newRoomTitle);
  await management.getByLabel('新房间密码').fill(updatedPassword);
  await management.getByRole('button', { name: '保存房间' }).click();
  await management.getByText('房间设置已保存').waitFor();
  await admin.waitForFunction(title => document.title === title, newRoomTitle);
  await management.getByRole('button', { name: '关闭', exact: true }).click();
  await admin.getByRole('button', { name: '邀请', exact: true }).click();
  const updatedInvite = new URL(await share.getByLabel('邀请链接').inputValue());
  assert.equal(await share.getByText('复制成功', { exact: true }).count(), 0);
  assert.equal(await admin.evaluate(() => navigator.clipboard.readText()), firstCopiedInvite);
  assert.equal(new URLSearchParams(updatedInvite.hash.slice(1)).get('p'), updatedPassword);
  assert.equal((await guest.request.post(origin + '/api/join', {
    data: { nickname: '旧密码检查', password: roomPassword }
  })).status(), 401);
  await share.getByRole('button', { name: '关闭', exact: true }).click();
  await admin.reload();
  await admin.getByRole('button', { name: '恢复上次会话' }).click();
  await admin.getByRole('button', { name: '管理', exact: true }).waitFor();
  await admin.getByRole('button', { name: '语音设置', exact: true }).click();
  assert.equal(await admin.getByRole('combobox', { name: '麦克风降噪' }).inputValue(), 'strong');
  await admin.getByRole('dialog', { name: '语音设置' }).getByRole('button', { name: '关闭', exact: true }).click();
  await admin.getByRole('button', { name: '邀请', exact: true }).click();
  await share.getByRole('button', { name: '复制', exact: true }).click();
  await share.getByText('复制成功', { exact: true }).waitFor();
  assert.equal(await admin.evaluate(() => navigator.clipboard.readText()), updatedInvite.href);
  await share.getByRole('button', { name: '关闭', exact: true }).click();
  await guest.goto(origin);
  await guest.getByLabel('昵称').fill('新密码访客');
  await guest.waitForFunction(title => document.title === title, newRoomTitle);
  await guest.getByLabel('房间密码', { exact: true }).fill(updatedPassword);
  await guest.getByRole('button', { name: '加入语音' }).click();
  await guest.getByRole('heading', { name: '大厅' }).waitFor();
  assert.equal(await portrait.getAttribute('src'), savedPortrait);
  console.log('修改房间密码后旧密码失效，新密码可手动进房，管理员刷新后可直接复制新链接');
  const newGuestDeparture = admin.locator('.system-line').filter({ hasText: '新密码访客离开了房间' });
  await guest.getByRole('button', { name: '离开', exact: true }).click();
  await newGuestDeparture.waitFor();
  assert.equal(await newGuestDeparture.count(), 1);
  await guest.getByLabel('昵称').fill('关闭窗口访客');
  await guest.getByRole('button', { name: '加入语音' }).click();
  await guest.getByRole('heading', { name: '大厅' }).waitFor();
  await guest.close({ runBeforeUnload: true });
  const closedGuestDeparture = admin.locator('.system-line').filter({ hasText: '关闭窗口访客离开了房间' });
  await closedGuestDeparture.waitFor({ timeout: 16_000 });
  assert.equal(await closedGuestDeparture.count(), 1);
  console.log('点击标题、切换窗口和频道未误报离开，主动退出和关闭窗口各提示一次');
  await admin.setViewportSize({ width: 390, height: 844 });
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await admin.getByRole('button', { name: '离开', exact: true }).click();
  await admin.getByRole('button', { name: '加入语音' }).waitFor();
  assert.ok((await (await admin.request.get(origin + '/api/room')).json()).name);
  console.log('恢复会话、管理员踢人及离开后房间可用通过');
} finally {
  await browser.close();
}
