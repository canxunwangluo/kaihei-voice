import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Avatar as DiceAvatar, Style } from '@dicebear/core';
import adventurer from '@dicebear/styles/adventurer.json';
import type { State } from './call';
import { latencyQuality, type MediaLatency } from './media-latency';

const avatarStyle = new Style(adventurer);

export function Icon({ name }: { name: 'mic' | 'mic-off' | 'settings' | 'volume' | 'volume-off' }) {
  const muted = name === 'mic-off';
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {(name === 'mic' || muted) && <>
      {muted ? <path d="M9 9V5a3 3 0 0 1 6 0v5m4 0v2a7 7 0 0 1-.6 2.8M5 10v2a7 7 0 0 0 11.6 5.3M3 3l18 18" />
        : <><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2" /></>}
      <path d="M12 19v3m-3 0h6" />
    </>}
    {name === 'settings' && <><path d="M4.6 12a7.4 7.4 0 1 0 14.8 0 7.4 7.4 0 1 0-14.8 0M12 2v2.6m0 14.8V22M2 12h2.6m14.8 0H22M5 5l1.8 1.8m10.4 10.4L19 19M19 5l-1.8 1.8M6.8 17.2 5 19" /><circle cx="12" cy="12" r="2.6" /></>}
    {(name === 'volume' || name === 'volume-off') && <>
      <path d="M11 5 6 9H3v6h3l5 4z" />
      {name === 'volume' ? <path d="M15 9a4 4 0 0 1 0 6m2.8-8.8a8 8 0 0 1 0 11.6" /> : <path d="m16 10 5 5m0-5-5 5" />}
    </>}
  </svg>;
}

export function Avatar({ seed, speaking = false }: { seed: string; speaking?: boolean }) {
  const image = useMemo(() => new DiceAvatar(avatarStyle, {
    seed, skinColor: ['#ffcc91', '#f4b77a', '#f0a768']
  }).toDataUri(), [seed]);
  return <img className={speaking ? 'avatar speaking' : 'avatar'} src={image} alt={speaking ? '正在说话' : ''} draggable={false} />;
}

export function Latency({ sample, path }: { sample?: MediaLatency; path: string }) {
  const connected = sample?.status === 'connected';
  const ms = connected ? sample.ms : undefined;
  const text = ms !== undefined ? `${ms} ms` : connected ? '测量中' : '连接中';
  const relay = connected && sample.relay;
  const quality = latencyQuality(ms);
  return <span className="rtt" data-quality={quality} title={`${path}的 WebRTC 往返延时`}>
    <span className="rtt-number">{text}</span>
    {relay && <span className="rtt-relay">中继</span>}
  </span>;
}

export function Popup({ title, children, close, narrow = false }: {
  title: string; children: ReactNode; close: () => void; narrow?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={narrow ? 'popup popup-narrow' : 'popup'} aria-labelledby={label} onClose={close}
    onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
    <div className="popup-frame">
      <header className="popup-header section-title">
        <h2 id={label}>{title}</h2>
        <button type="button" className="text-button" onClick={() => dialog.current?.close()}>关闭</button>
      </header>
      <div className="popup-content">{children}</div>
    </div>
  </dialog>;
}

export function AvatarDialog({ seed, name, shuffle, rename, close }: {
  seed: string; name: string; shuffle: () => void; rename: (name: string) => void; close: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const nickname = draft.trim();
  return <Popup title="我的头像" close={close} narrow>
    <div className="profile-preview">
      <Avatar seed={seed} />
      <button type="button" className="primary" onClick={shuffle}>更换随机头像</button>
    </div>
    <form className="profile-nickname" onSubmit={event => {
      event.preventDefault();
      if (nickname && nickname !== name) rename(nickname);
    }}>
      <label>昵称<input value={draft} onChange={event => setDraft(event.target.value)} required maxLength={24} autoComplete="nickname" /></label>
      <button type="submit" className="primary" disabled={!nickname || nickname === name}>保存昵称</button>
    </form>
  </Popup>;
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? '请求失败');
  return data as T;
}

export function FAQ() {
  return <div className="faq">
    <details><summary>听不见队友怎么办？</summary><p>先点「启用声音」，再到「语音设置」选择扬声器并播放测试音。检查对方是否静音、成员音量滑块和系统音量。手机可点页面后再试一次。</p></details>
    <details><summary>队友听不见我怎么办？</summary><p>检查麦克风权限和选中的设备，打开「测试麦克风」看输入电平并调整输入音量。停止测试后，确认左下角麦克风已开启。</p></details>
    <details><summary>P2P 直连失败或一直重连怎么办？</summary><p>等待自动尝试 TURN 中继。仍听不见时，请管理员把当前频道切换到 SFU；也可以切换网络或临时断开 VPN 后重新加入。</p></details>
    <details><summary>为什么邀请链接突然进不去了？</summary><p>管理员修改房间密码后，以前的带密码链接会失效。请向管理员索取新的邀请链接或密码。</p></details>
  </div>;
}

export function AdminPasswordForm({ report, complete }: {
  report: (message: string, success?: boolean) => void;
  complete?: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (next !== confirmation) { report('两次输入的新密码不一致'); return; }
    setPending(true);
    try {
      await api('/api/admin/password', 'PATCH', { currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirmation('');
      report('管理员密码已更新', true);
      complete?.();
    } catch (error) {
      report(error instanceof Error ? error.message : '密码更新失败');
    } finally { setPending(false); }
  }

  return <form className="admin-password" onSubmit={submit}>
    <label>当前管理员密码<input type="password" autoComplete="current-password" required maxLength={72}
      value={current} onChange={event => setCurrent(event.target.value)} /></label>
    <label>新管理员密码<input type="password" autoComplete="new-password" required minLength={12} maxLength={72}
      value={next} onChange={event => setNext(event.target.value)} /></label>
    <label>确认新密码<input type="password" autoComplete="new-password" required minLength={12} maxLength={72}
      value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>
    <button className="primary" disabled={pending}>{pending ? '正在更新…' : '保存管理员密码'}</button>
  </form>;
}

export function AdminPanel({ state, mode, report, passwordSaved }: {
  state: State;
  mode: (mode: State['mode']) => void;
  report: (message: string, success?: boolean) => void;
  passwordSaved: (password: string, invite: string) => void;
}) {
  const [name, setName] = useState(state.name);
  const [password, setPassword] = useState('');
  const [channel, setChannel] = useState('');
  const [edit, setEdit] = useState<{ id: string; name: string }>();
  const [remove, setRemove] = useState<string>();
  const [pending, setPending] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  async function update(task: () => Promise<void>, message: string) {
    if (pending) return;
    setPending(true);
    try { await task(); report(message, true); }
    catch (error) { report(error instanceof Error ? error.message : '保存失败'); }
    finally { setPending(false); }
  }

  function saveRoom(event: FormEvent) {
    event.preventDefault();
    void update(async () => {
      const result = await api<{ invite: string }>('/api/admin/room', 'PATCH', { name, password: password || undefined });
      if (password) passwordSaved(password, result.invite);
      setPassword('');
    }, '房间设置已保存');
  }

  return <div className="admin">
    <form className="admin-fields" onSubmit={saveRoom}>
      <label>房间名称<input required maxLength={48} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>新房间密码<input type="password" minLength={6} maxLength={72} value={password}
        onChange={event => setPassword(event.target.value)} placeholder="留空保留当前密码" autoComplete="new-password" /></label>
      <button className="primary" disabled={pending}>保存房间</button>
    </form>
    <form className="admin-fields" onSubmit={event => {
      event.preventDefault();
      void update(async () => { await api('/api/admin/channels', 'POST', { name: channel }); setChannel(''); }, '频道已经创建');
    }}>
      <label>新频道名称<input required maxLength={48} value={channel} onChange={event => setChannel(event.target.value)} /></label>
      <button disabled={pending}>创建频道</button>
    </form>
    <ul className="manage-channels">{state.channels.map(item => <li key={item.id}>
      {edit?.id === item.id ? <form className="admin-fields" onSubmit={event => {
        event.preventDefault();
        void update(async () => { await api(`/api/admin/channels/${edit.id}`, 'PATCH', { name: edit.name }); setEdit(undefined); }, '频道已改名');
      }}>
        <label>频道名称<input required maxLength={48} value={edit.name} onChange={event => setEdit({ ...edit, name: event.target.value })} /></label>
        <button disabled={pending}>保存名称</button>
        <button type="button" onClick={() => setEdit(undefined)}>取消</button>
      </form> : <>
        <span>{item.name}</span>
        <button type="button" className="text-button" onClick={() => { setEdit({ id: item.id, name: item.name }); setRemove(undefined); }}>改名</button>
        <button type="button" className="text-button" disabled={pending || item.count > 0 || state.channels.length < 2}
          onClick={() => setRemove(item.id)}>删除</button>
      </>}
      {remove === item.id && <span className="bar">
        <button className="danger" disabled={pending} onClick={() => void update(async () => {
          await api(`/api/admin/channels/${item.id}`, 'DELETE');
          setRemove(undefined);
        }, '频道已删除')}>确认删除</button>
        <button onClick={() => setRemove(undefined)}>取消</button>
      </span>}
    </li>)}</ul>
    <button className="mode-toggle" onClick={() => mode(state.mode === 'p2p' ? 'sfu' : 'p2p')}>
      切换到 {state.mode === 'p2p' ? 'SFU' : 'P2P'}
    </button>
    <div className="password-section">
      <button type="button" aria-expanded={changingPassword} onClick={() => setChangingPassword(!changingPassword)}>修改管理员密码</button>
      {changingPassword && <AdminPasswordForm report={report} complete={() => setChangingPassword(false)} />}
    </div>
  </div>;
}
