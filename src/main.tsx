import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Call, type State } from './call';
import { DeviceSettings, inputKey, outputKey } from './devices';
import type { ChannelMember, ChatMessage, MemberLatencies } from '../shared/protocol';
import { AdminPanel, AdminPasswordForm, api, Avatar, AvatarDialog, FAQ, Icon, Latency, Popup } from './room-ui';
import type { MediaMetrics } from './media-latency';
import './style.css';

const fragment = new URLSearchParams(location.hash.slice(1));
const initialPassword = fragment.get('p') ?? '';
const initialInvite = fragment.get('i') ?? '';
const sessionKey = 'kaihei.private.session';
const avatarKey = 'kaihei.avatar';
const nicknameKey = 'kaihei.nickname';
const rememberedPasswordKey = 'kaihei.admin.room-password';
if (location.hash || location.pathname !== '/') history.replaceState(null, '', '/' + location.search);

function link(password: string) {
  const url = new URL('/', location.origin);
  url.hash = new URLSearchParams({ p: password }).toString();
  return url.href;
}

type Panel = 'help' | 'settings' | 'admin' | 'avatar' | 'invite';
type Share = { url: string; invite: string; result?: 'waiting' | 'copied' | 'manual' };
type InvitePassword = { password: string; invite: string };

function readRememberedPassword(invite: string) {
  try {
    const saved: Partial<InvitePassword> | null = JSON.parse(localStorage.getItem(rememberedPasswordKey) ?? 'null');
    // The server changes the invite value whenever the room password changes.
    if (saved?.invite === invite && typeof saved.password === 'string') return saved.password;
  } catch {
    // Storage can be unavailable in private or restricted browser contexts.
  }
}

function App() {
  const [page, setPage] = useState<'guest' | 'admin'>('guest');
  const [name, setName] = useState('开黑小队');
  const [panel, setPanel] = useState<Panel>();
  const [share, setShare] = useState<Share>();
  const [sharePassword, setSharePassword] = useState('');
  const [shareError, setShareError] = useState('');
  const [verifyingShare, setVerifyingShare] = useState(false);
  const passwordForInvite = useRef<InvitePassword | undefined>(undefined);
  const inviteRequest = useRef(0);
  const [signedIn, setSignedIn] = useState(false);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [username, setUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [password, setPassword] = useState(initialPassword);
  const [autoInvite, setAutoInvite] = useState(Boolean(initialPassword || initialInvite));
  const [nickname, setNickname] = useState(localStorage.getItem(nicknameKey) ?? '');
  const [state, setState] = useState<State>();
  const [channelMembers, setChannelMembers] = useState(new Map<string, ChannelMember[] | undefined>());
  const [metrics, setMetrics] = useState<MediaMetrics>({ peers: {} });
  const [sfuMetrics, setSfuMetrics] = useState<MemberLatencies>({});
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [talking, setTalking] = useState<string[]>([]);
  const [muted, setMuted] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [manage, setManage] = useState<{ type: 'kick'; target: string; name: string }>();
  const call = useRef<Call | undefined>(undefined);
  const inFlight = useRef(false);
  const lastVolumes = useRef<Record<string, number>>({});
  const chatFeed = useRef<HTMLUListElement>(null);
  const self = state?.members.find(member => member.id === state.self);
  const savedAvatar = self?.avatar;
  const savedNickname = self?.nickname;
  const others = state?.members.filter(member => member.id !== state.self) ?? [];
  const orderedMembers = self ? [self, ...others] : others;

  useEffect(() => {
    if (!notice && !error) return;
    const timer = window.setTimeout(() => { setNotice(''); setError(''); }, error ? 7000 : 4000);
    return () => window.clearTimeout(timer);
  }, [notice, error]);
  useEffect(() => {
    void api<{ name: string; admin: boolean; mustChangePassword: boolean }>('/api/room').then(room => {
      setName(room.name);
      setSignedIn(room.admin);
      setMustChangePassword(room.mustChangePassword);
      if (room.admin && !initialPassword && !initialInvite) setPage('admin');
    }).catch(() => {});
  }, []);
  useEffect(() => { call.current?.mute(muted); }, [muted]);
  useEffect(() => { document.title = name; }, [name]);
  useEffect(() => {
    if (savedAvatar) localStorage.setItem(avatarKey, savedAvatar);
  }, [savedAvatar]);
  useEffect(() => {
    if (!savedNickname) return;
    setNickname(savedNickname);
    localStorage.setItem(nicknameKey, savedNickname);
  }, [savedNickname]);
  useEffect(() => {
    if (chatFeed.current) chatFeed.current.scrollTop = chatFeed.current.scrollHeight;
  }, [messages]);
  useEffect(() => {
    // Keep an unexpected reload resumable, but stop playback and capture on page exit.
    const hide = () => { call.current?.close('page-exit'); call.current = undefined; setState(undefined); };
    window.addEventListener('pagehide', hide);
    return () => { window.removeEventListener('pagehide', hide); call.current?.close('cleanup'); };
  }, []);

  function closePanel() {
    inviteRequest.current++;
    setPanel(undefined);
    setShare(undefined);
    setSharePassword('');
    setShareError('');
    setVerifyingShare(false);
  }

  async function copyInvite(url: string, invite: string) {
    const request = inviteRequest.current;
    setShare({ url, invite, result: 'waiting' });
    let result: Share['result'] = 'copied';
    try { await navigator.clipboard.writeText(url); }
    catch { result = 'manual'; }
    if (request === inviteRequest.current) setShare({ url, invite, result });
  }

  function rememberPassword(password: string, invite: string) {
    const saved = { password, invite };
    passwordForInvite.current = saved;
    try { localStorage.setItem(rememberedPasswordKey, JSON.stringify(saved)); }
    catch { /* The password can still be reused during this visit. */ }
  }

  function openInvite(room: State) {
    setPanel('invite');
    const known = passwordForInvite.current;
    const password = known?.invite === room.invite ? known.password : room.admin ? readRememberedPassword(room.invite) : undefined;
    if (password) setShare({ url: link(password), invite: room.invite });
  }

  async function verifySharePassword(event: FormEvent) {
    event.preventDefault();
    if (verifyingShare) return;
    const session = sessionStorage.getItem(sessionKey);
    if (!session) { setShareError('请先加入语音房'); return; }
    const request = inviteRequest.current;
    setVerifyingShare(true);
    setShareError('');
    try {
      const { invite } = await api<{ invite: string }>('/api/invite/verify', 'POST', { session, password: sharePassword });
      if (request !== inviteRequest.current) return;
      if (state?.admin) rememberPassword(sharePassword, invite);
      else passwordForInvite.current = { password: sharePassword, invite };
      setSharePassword('');
      setShare({ url: link(sharePassword), invite });
    } catch (reason) {
      if (request === inviteRequest.current) setShareError(reason instanceof Error ? reason.message : '无法验证房间密码');
    } finally {
      if (request === inviteRequest.current) setVerifyingShare(false);
    }
  }

  function changeVolume(member: string, value: number) {
    if (value > 0) lastVolumes.current[member] = value;
    setVolumes(current => ({ ...current, [member]: value }));
    call.current?.audio.volume(member, value);
  }

  async function enter(event: FormEvent, resume = false) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setStatus('');
    let client: Call | undefined;
    try {
      client = new Call({
        state: next => {
          setState(next);
          setName(next.name);
          setChannelMembers(current => {
            const remaining = [...current].filter(([id]) => next.channels.some(channel => channel.id === id));
            return remaining.length === current.size ? current : new Map(remaining);
          });
        }, status: setStatus, speaking: setTalking, blocked: setBlocked,
        error: setError, metrics: setMetrics, sfuMetrics: setSfuMetrics,
        chat: (incoming, replace) => setMessages(current => replace ? incoming : [...current, ...incoming].slice(-50)),
        channelMembers: (channel, members) => setChannelMembers(current => current.has(channel)
          ? new Map(current).set(channel, members) : current),
        ended: message => {
          sessionStorage.removeItem(sessionKey);
          passwordForInvite.current = undefined;
          call.current = undefined;
          setState(undefined);
          setChannelMembers(new Map());
          setMessages([]);
          setDraft('');
          closePanel();
          setStatus('');
          setError(message);
        }
      });
      await client.capture(localStorage.getItem(inputKey) ?? '', localStorage.getItem(outputKey) ?? '');
      let session = resume ? sessionStorage.getItem(sessionKey) : null;
      if (!session) {
        const credentials = page === 'admin' ? { admin: true } : autoInvite && initialInvite ? { invite: initialInvite } : { password };
        const cachedAvatar = localStorage.getItem(avatarKey);
        const avatar = cachedAvatar && /^[A-Za-z0-9_-]{12}$/.test(cachedAvatar) ? cachedAvatar : undefined;
        const joined = await api<{ session: string; invite: string }>('/api/join', 'POST', { nickname, avatar, ...credentials });
        session = joined.session;
        if (credentials.password) passwordForInvite.current = { password: credentials.password, invite: joined.invite };
      }
      sessionStorage.setItem(sessionKey, session);
      call.current = client;
      client.mute(muted);
      client.start(session);
    } catch (reason) {
      client?.close('cleanup');
      setAutoInvite(false);
      setError(reason instanceof Error ? reason.message : '无法加入房间');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function login(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const login = await api<{ mustChangePassword: boolean }>('/api/admin/login', 'POST', { username, password: loginPassword });
      setSignedIn(true);
      setMustChangePassword(login.mustChangePassword);
      setLoginPassword('');
      if (!nickname) setNickname(username);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '登录失败'); }
    finally { setBusy(false); }
  }

  async function logout() {
    try {
      await api('/api/admin/logout', 'POST');
      leave();
      setSignedIn(false);
      setMustChangePassword(false);
      setPage('guest');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '退出失败'); }
  }

  function leave() {
    call.current?.close();
    call.current = undefined;
    sessionStorage.removeItem(sessionKey);
    passwordForInvite.current = undefined;
    setState(undefined);
    setChannelMembers(new Map());
    setStatus('');
    setNotice('');
    setError('');
    closePanel();
    setMessages([]);
    setDraft('');
    setManage(undefined);
  }

  function sendChat(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (call.current?.chat(text)) {
      setDraft('');
      setError('');
    } else {
      setError('正在重连，消息尚未发送');
    }
  }

  function changePage(next: 'guest' | 'admin') {
    setPage(next);
    setError('');
    setNotice('');
  }

  const toast = (error || notice) && <div className={error ? 'toast toast-error' : 'toast'}>
    <span className="toast-icon" aria-hidden="true">{error ? '!' : '✓'}</span>
    <span role={error ? 'alert' : 'status'}>{error || notice}</span>
    <button type="button" className="text-button" aria-label="关闭提示" onClick={() => { setError(''); setNotice(''); }}>×</button>
  </div>;
  const brand = <><span className="mark" aria-hidden="true">◖◗</span><span>{name}<small>私人语音室</small></span></>;

  return <main>
    <header className="top">
      {state || busy || status ? <div className="brand">{brand}</div> : <a href="/" className="brand" aria-label="开黑语音首页">{brand}</a>}
      {!state && <button type="button" className="text-button" aria-haspopup="dialog" onClick={() => setPanel('help')}>帮助</button>}
    </header>
    {state ? <div className="workspace">
      <nav className="panel channels" aria-label="语音频道">
        <h2>语音频道</h2>
        <div className="channel-list">{state.channels.map(channel => {
          const current = channel.id === state.roomId;
          const expanded = channelMembers.has(channel.id);
          const members = current ? orderedMembers : channelMembers.get(channel.id);
          const rosterId = `channel-members-${channel.id}`;
          return <div key={channel.id}>
            <div className="channel-row" data-current={current || undefined}>
              <button type="button" className="channel-expand" aria-expanded={expanded} aria-controls={rosterId}
                aria-label={`${expanded ? '收起' : '展开'}${channel.name}成员`}
                onClick={() => {
                  setChannelMembers(previous => {
                    const next = new Map(previous);
                    if (expanded) next.delete(channel.id);
                    else next.set(channel.id, undefined);
                    return next;
                  });
                  call.current?.watchChannel(channel.id, !expanded);
                }} />
              <button type="button" className="channel-join" aria-current={current ? 'true' : undefined}
                onClick={() => { setError(''); setManage(undefined); call.current?.send({ type: 'move', channel: channel.id }); }}>
                <span className="channel-icon" aria-hidden="true">◖))</span><strong>{channel.name}</strong><small>{channel.count}</small>
              </button>
            </div>
            <ul id={rosterId} className="channel-member-list" hidden={!expanded}>
              {expanded && (!members?.length
                ? <li className="muted">{members ? '暂无成员' : '正在加载…'}</li>
                : members.map(member => <li key={member.id}>
                  <Avatar seed={member.avatar} /><span>{member.nickname}{member.id === state.self ? '（我）' : ''}</span>
                </li>))}
            </ul>
          </div>;
        })}</div>
        <div className="identity">{self && <button type="button" className="avatar-button" aria-label="我的头像" aria-haspopup="dialog"
          onClick={() => setPanel('avatar')}><Avatar seed={self.avatar} /></button>}
          <div className="person"><strong>{self?.nickname}</strong><span>{state.admin ? '管理员' : '访客'}</span></div>
          <button type="button" className={muted ? 'icon-button mic-off' : 'icon-button'} aria-pressed={muted}
            aria-label={muted ? '开启麦克风' : '关闭麦克风'} title={muted ? '开启麦克风' : '关闭麦克风'}
            onClick={() => setMuted(!muted)}><Icon name={muted ? 'mic-off' : 'mic'} /></button>
          <button type="button" className="icon-button" aria-label="语音设置" title="语音设置" aria-haspopup="dialog"
            onClick={() => setPanel('settings')}><Icon name="settings" /></button>
        </div>
      </nav>
      <section className="panel room">
        <div className="room-title">
          <div><p className="eyebrow">{state.name} / 语音频道</p><h1>{state.channelName}</h1></div>
          <span className="badge mode">{state.mode.toUpperCase()}</span>
        </div>
        <div className="status" role="status">{status}</div>
        <div className="bar room-actions">
          {blocked && <button className="primary" onClick={() => void call.current?.unlock()}>启用声音</button>}
          {state.admin && <button type="button" aria-haspopup="dialog" onClick={() => setPanel('admin')}>管理</button>}
          <button type="button" aria-haspopup="dialog" onClick={() => openInvite(state)}>邀请</button>
          <button type="button" aria-haspopup="dialog" onClick={() => setPanel('help')}>帮助</button>
          <button type="button" onClick={leave}>离开</button>
        </div>
      </section>
      <section className="panel members">
        <div className="section-title"><h2>频道成员</h2><span className="badge">{state.members.length} / {state.mode === 'p2p' ? 6 : 64}</span></div>
        {state.admin && state.mode === 'p2p' && state.members.length >= 6 && <p className="status">P2P 已满。切换 SFU 可邀请更多成员。</p>}
        <ul>{orderedMembers.map(member => {
          const self = member.id === state.self;
          const speaking = talking.includes(member.id) && !member.muted;
          const peer = (state.mode === 'sfu' ? sfuMetrics : metrics.peers)[member.id];
          const sample = state.mode === 'sfu' && self ? metrics.sfu
            : peer?.connection === member.connection ? peer.sample : undefined;
          return <li key={member.id}>
            <Avatar seed={member.avatar} speaking={speaking} />
            <div className="person"><strong>{member.nickname}{self ? '（我）' : ''}</strong></div>
            {!self && <div className="volume-control">
              <button type="button" className="icon-button" aria-pressed={volumes[member.id] === 0}
                aria-label={volumes[member.id] === 0 ? `恢复 ${member.nickname} 的音量` : `关闭 ${member.nickname} 的声音`}
                onClick={() => changeVolume(member.id, volumes[member.id] === 0 ? lastVolumes.current[member.id] ?? 1 : 0)}>
                <Icon name={volumes[member.id] === 0 ? 'volume-off' : 'volume'} />
              </button>
              <input type="range" min="0" max="1.5" step="0.05" value={volumes[member.id] ?? 1}
                aria-label={`${member.nickname} 的音量`} onChange={e => changeVolume(member.id, Number(e.target.value))} />
            </div>}
            <div className="member-actions">
              {state.admin && !self && <button className="text-button" onClick={() => setManage({ type: 'kick', target: member.id, name: member.nickname })}>移出</button>}
              <span className={member.muted ? 'mic-state mic-off' : 'mic-state'} role="img"
                aria-label={member.muted ? '麦克风已关闭' : speaking ? '正在说话' : '麦克风已开启'}
                title={member.muted ? '麦克风已关闭' : '麦克风已开启'}><Icon name={member.muted ? 'mic-off' : 'mic'} /></span>
              {(state.mode === 'sfu' || !self) &&
                <Latency sample={sample} path={state.mode === 'sfu' ? '该成员到语音服务器' : '你到该成员'} />}
            </div>
          </li>;
        })}</ul>
        {manage && state.admin && <div className="confirm">
          <p>移出「{manage.name}」？</p>
          <button onClick={() => setManage(undefined)}>取消</button>
          <button className="danger" onClick={() => { call.current?.admin({ type: 'kick', target: manage.target }); setManage(undefined); }}>确认</button>
        </div>}
      </section>
      <section className="panel chat">
        <div className="section-title"><h2>频道聊天</h2><span className="badge">{state.channelName}</span></div>
        <ul ref={chatFeed} role="log" aria-label="聊天消息" aria-live="polite">
          {messages.length === 0 && <li className="muted">还没有消息</li>}
          {messages.map(message => {
            const date = new Date(message.at);
            const time = <time dateTime={date.toISOString()}>{date.toLocaleTimeString('zh-CN', {
              hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
            })}</time>;
            return message.kind === 'text' ? <li key={message.id} className={message.author === state.self ? 'mine' : undefined}>
              <div className="chat-meta"><strong>{message.nickname}</strong>{time}</div>
              <p>{message.text}</p>
            </li> : <li key={message.id} className="system-line">
              {time}<span>{message.nickname}{message.kind === 'join' ? `加入了${message.channel}` : '离开了房间'}</span>
            </li>;
          })}
        </ul>
        <form className="chat-compose" onSubmit={sendChat}>
          <input aria-label="文字消息" maxLength={500} placeholder="输入消息" value={draft} onChange={e => setDraft(e.target.value)} />
          <button className="primary" disabled={!draft.trim()}>发送</button>
        </form>
      </section>
    </div> : <section className="panel entry">
      <p className="eyebrow">私人语音室</p>
      <h1>{name}</h1>
      <div className="tabs">
        <button type="button" aria-pressed={page === 'guest'} onClick={() => changePage('guest')} disabled={busy || Boolean(status)}>访客加入</button>
        <button type="button" aria-pressed={page === 'admin'} onClick={() => changePage('admin')} disabled={busy || Boolean(status)}>管理员</button>
      </div>
      {page === 'admin' && !signedIn ? <form onSubmit={login}>
        <label>管理员账号<input required maxLength={48} value={username} onChange={event => setUsername(event.target.value)} autoComplete="username" /></label>
        <label>管理员密码<input required type="password" autoComplete="current-password" value={loginPassword} onChange={event => setLoginPassword(event.target.value)} /></label>
        <button className="primary" disabled={busy}>登录管理员</button>
      </form> : page === 'admin' && mustChangePassword ? <div>
        <p>首次登录请设置新的管理员密码，至少 12 个字符。</p>
        <AdminPasswordForm
          report={(message, success) => { setError(success ? '' : message); setNotice(success ? message : ''); }}
          complete={() => setMustChangePassword(false)} />
        <button type="button" className="text-button" onClick={() => void logout()}>退出管理员登录</button>
      </div> : <form onSubmit={enter}>
        <label>昵称<input required value={nickname} onChange={e => setNickname(e.target.value)} maxLength={24} autoComplete="nickname" /></label>
        {page === 'guest' && (autoInvite ? <div className="bar">
          <span className="badge">邀请链接已授权，可直接加入</span>
          <button type="button" className="text-button" onClick={() => { setPassword(''); setAutoInvite(false); }}>手动输入</button>
        </div> : <label>房间密码<input required type="password" value={password} onChange={e => setPassword(e.target.value)} minLength={6} maxLength={72} autoComplete="current-password" /></label>)}
        <button className="primary" disabled={busy || Boolean(status)}>{busy ? '正在处理…' : '加入语音'}</button>
        {sessionStorage.getItem(sessionKey) && <button type="button" disabled={busy || Boolean(status)} onClick={e => void enter(e, true)}>恢复上次会话</button>}
        {page === 'admin' && <button type="button" className="text-button" onClick={() => void logout()}>退出管理员登录</button>}
      </form>}
      {status && <p className="status" role="status">{status}</p>}
    </section>}
    {self && panel === 'avatar' && <AvatarDialog seed={self.avatar} name={self.nickname}
      shuffle={() => call.current?.send({ type: 'avatar' })}
      rename={nickname => call.current?.send({ type: 'rename', nickname })} close={closePanel} />}
    {panel === 'help' && <Popup title="帮助" close={closePanel}><FAQ /></Popup>}
    {state && panel === 'invite' && <Popup title="邀请好友" close={closePanel} narrow>
      {share?.invite === state.invite ? <>
        {share.result && <div className="share-result" role="status">{share.result === 'copied' ? '复制成功' : share.result === 'manual' ? '请手动复制链接' : '正在复制…'}</div>}
        <p className="muted">链接包含访客密码。好友打开后只填昵称即可加入。</p>
        <div className="share-link">
          <label>邀请链接<input readOnly value={share.url} onFocus={e => e.currentTarget.select()} /></label>
          <button type="button" className="primary" disabled={share.result === 'waiting'} onClick={() => void copyInvite(share.url, share.invite)}>复制</button>
        </div>
      </> : <form onSubmit={verifySharePassword}>
        <p className="muted">{state.admin ? '输入当前访客密码。此浏览器会记住密码，下次可直接复制邀请链接。' : '输入当前访客密码，生成带密码的邀请链接。'}</p>
        <label>访客密码<input required type="password" autoComplete="off" minLength={6} maxLength={72}
          value={sharePassword} onChange={event => setSharePassword(event.target.value)} disabled={verifyingShare} /></label>
        {shareError && <p role="alert">{shareError}</p>}
        <button type="submit" className="primary" disabled={verifyingShare}>生成链接</button>
      </form>}
    </Popup>}
    {state && panel === 'settings' && call.current && <Popup title="语音设置" close={closePanel}>
      <DeviceSettings call={call.current} />
    </Popup>}
    {state?.admin && panel === 'admin' && <Popup title="房间管理" close={closePanel}>
      {toast}
      <AdminPanel state={state} mode={mode => { setError(''); call.current?.admin({ type: 'mode', mode }); }}
        passwordSaved={rememberPassword}
        report={(message, success) => { setError(success ? '' : message); setNotice(success ? message : ''); }} />
    </Popup>}
    {panel !== 'admin' && toast}
    <footer>WebRTC · 传输加密</footer>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
