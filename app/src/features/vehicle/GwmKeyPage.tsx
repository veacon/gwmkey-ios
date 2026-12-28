import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppBar, Hint, Section, Switch } from '../../ui/components';
import { Icon, type IconName } from '../../ui/Icon';
import { gwmCloudVehicles, onGwmCloudEvent, readGwmSession } from '../account/gwmAccount';
import { gwmKeySession, type GwmPhase } from './gwmKeySession';
import {
  bleCloud, buildShareFlags, flagText, flagTone, formatTime, validPhone,
  type BleShareItem, type ShareFlagsInput,
} from './gwmBleCloud';
import type { Readings } from './gwmReadings';
import { exportGwmLogs } from './gwmIosBridge';
import './gwmKey.css';

type VehicleOption = { vin: string; nickname?: string; modelName?: string; seriesName?: string };

type Props = {
  live?: Readings;
  vin?: string;
  cars?: VehicleOption[];
  onChooseVin?: (vin: string) => void;
  displayName?: string;
  onLogin?: () => void;
};

function phaseInfo(phase: GwmPhase, keyAuthenticated: boolean, channelReady: boolean): { text: string; tone: 'off' | 'busy' | 'on' | 'err' } {
  switch (phase) {
    case 'scanning': return { text: '正在扫描附近蓝牙钥匙广播', tone: 'busy' };
    case 'connecting': return { text: '正在连接 GATT 蓝牙钥匙', tone: 'busy' };
    case 'connected':
      if (keyAuthenticated) return { text: '钥匙已认证 · 控车通道可用', tone: 'on' };
      if (channelReady) return { text: '协议通道已就绪 · 待钥匙认证', tone: 'busy' };
      return { text: 'GATT 已连接 · 正在发现钥匙服务', tone: 'busy' };
    case 'error': return { text: '蓝牙连接异常', tone: 'err' };
    default: return { text: '尚未连接', tone: 'off' };
  }
}

function stamp(ts: number) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function nativeExtra(): {
  requestControl?: (action: string) => boolean;
  keySendProbe?: () => void;
  keySendFrame?: (msgId: number, hex: string) => boolean;
  keyImportMaterial?: (auth: string, session: string) => string;
  keyClearMaterial?: () => void;
  keyRetryChannel?: () => void;
  keyAutoConnect?: (vin?: string) => void;
  keyAutoReconnect?: () => void;
} | undefined {
  return (window as unknown as { GwmNative?: Record<string, never> }).GwmNative as ReturnType<typeof nativeExtra>;
}

function shareStatusText(status: number | null): string {
  if (status === 1) return '生效中';
  if (status === 0) return '待接受';
  if (status === 2) return '已失效/已拒绝';
  return '状态未知';
}

function PairCodePrompt({ code, at }: { code: string; at: number }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    const remaining = at + 60_000 - Date.now();
    if (!node || remaining <= 0 || remaining > 60_000 || !/^[0-9]{6}$/.test(code)) return;
    node.showModal();
    const closeIfExpired = () => { if (Date.now() >= at + 60_000) node.close(); };
    const timer = setTimeout(() => node.close(), remaining);
    document.addEventListener('visibilitychange', closeIfExpired);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', closeIfExpired);
      node.close();
    };
  }, [at, code]);
  return <dialog ref={dialog} className="gwm-pair-dialog" aria-label="蓝牙配对码">
    <div className="gwm-paircode-card">
      <b>6 位蓝牙配对码</b>
      <div className="gwm-paircode-digits">{code}</div>
      <small>本码由车辆 VIN 与广播随机数计算得出。请在 iOS 系统弹出的「蓝牙配对请求」中输入。此窗口仅展示 60 秒。</small>
      <button className="btn secondary" onClick={() => dialog.current?.close()}>关闭</button>
    </div>
  </dialog>;
}

export function GwmKeySections({ live, vin: propVin, cars: propCars, onChooseVin, displayName, onLogin }: Props = {}) {
  const [logExportMsg, setLogExportMsg] = useState('');
  const snapshot = useSyncExternalStore(gwmKeySession.subscribe, gwmKeySession.getSnapshot);
  const cloudState = useSyncExternalStore(bleCloud.subscribe, bleCloud.getSnapshot);
  const { phase, device, devices, logs, mode, error, keyDetail, keyAuthenticated, channelReady, mtu, protocolLog, lastAnswer } = snapshot;
  const status = phaseInfo(phase, keyAuthenticated, channelReady);
  const connected = phase === 'connected';
  const canScan = mode === 'native' && phase !== 'scanning' && phase !== 'connecting' && !connected;

  const [account, setAccount] = useState(() => readGwmSession());
  const logged = !!account.loggedIn && !!account.hasGApp;
  const [internalCars, setInternalCars] = useState<VehicleOption[]>([]);
  const [internalVin, setInternalVin] = useState('');
  const cars = propCars ?? internalCars;
  const vin = propVin !== undefined ? propVin : internalVin;
  const effectiveVin = vin || (cars.length === 1 ? cars[0].vin : '');

  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [manualKeyId, setManualKeyId] = useState('');
  const [confirmAction, setConfirmAction] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState('');

  // Share form state
  const [phone, setPhone] = useState('');
  const [days, setDays] = useState(30);
  const [flags, setFlags] = useState<ShareFlagsInput>({
    bluetoothControl: true, bluetoothInduction: false, keylessEntry: false,
    remoteControl: true, gps: false, days: 30,
  });
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [showMaterial, setShowMaterial] = useState(false);
  const [authHex, setAuthHex] = useState('');
  const [sessionHex, setSessionHex] = useState('');
  const [customMsgId, setCustomMsgId] = useState('1');
  const [customHex, setCustomHex] = useState('');
  const [showDebug, setShowDebug] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAutoVin = useRef('');

  // Poll lightweight redacted session status so login/logout reflects immediately.
  useEffect(() => {
    const id = setInterval(() => {
      const next = readGwmSession();
      setAccount(prev => (prev.loggedIn === next.loggedIn && prev.hasGApp === next.hasGApp && prev.hasSecurityToken === next.hasSecurityToken ? prev : next));
      if (!next.loggedIn || !next.hasGApp) bleCloud.onLoggedOut();
    }, 3000);
    return () => clearInterval(id);
  }, []);

  // Fallback vehicle list loader when embedded without GwmHome's props.
  useEffect(() => {
    if (propVin !== undefined) return;
    if (!logged) { setInternalCars([]); setInternalVin(''); return; }
    const off = onGwmCloudEvent(event => {
      if (event.action !== 'vehicles') return;
      if (event.ok && Array.isArray(event.data)) {
        const list = (event.data as VehicleOption[]).filter(v => /^[A-Z0-9]{17}$/.test(v?.vin || ''));
        setInternalCars(list);
        if (list.length === 1) setInternalVin(prev => prev || list[0].vin);
      }
    });
    const timer = setTimeout(() => { gwmCloudVehicles(); }, 50);
    return () => { off(); clearTimeout(timer); };
  }, [logged, propVin]);

  useEffect(() => {
    setManualKeyId('');
    setSelectedKeyId('');
    setConfirmAction(null);
    if (!logged) lastAutoVin.current = '';
  }, [effectiveVin, logged]);

  // Auto-load Bluetooth cloud config once logged in and a VIN is chosen.
  useEffect(() => {
    if (!logged || !effectiveVin) return;
    if (lastAutoVin.current === effectiveVin) return;
    lastAutoVin.current = effectiveVin;
    void bleCloud.refreshOverview(effectiveVin).catch(() => { /* error shown via cloudState.error */ });
    // Immediately attempt to auto-connect the Bluetooth key for this VIN so the key is usable
    // right after login (native side scans and matches the device by VIN).
    nativeExtra()?.keyAutoConnect?.(effectiveVin);
  }, [logged, effectiveVin]);

  // Keep selected keyId in sync with overview's suggestion.
  useEffect(() => {
    const ov = cloudState.overview;
    if (!logged || !ov || ov.vin !== effectiveVin) return;
    setSelectedKeyId(prev => {
      if (prev && ov.keys.some(k => k.keyId === prev)) return prev;
      return ov.suggestedKeyId || (ov.keys[0]?.keyId ?? '');
    });
  }, [cloudState.overview, effectiveVin, logged]);

  function chooseVehicle(nextVin: string) {
    lastAutoVin.current = '';
    setSelectedKeyId('');
    setConfirmAction(null);
    if (onChooseVin) onChooseVin(nextVin);
    else setInternalVin(nextVin);
  }

  function askConfirm(key: string): boolean {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    if (confirmAction === key) {
      setConfirmAction(null);
      return true;
    }
    setConfirmAction(key);
    confirmTimer.current = setTimeout(() => setConfirmAction(c => (c === key ? null : c)), 4000);
    return false;
  }

  function notify(text: string) {
    setLocalNotice(text);
    setTimeout(() => setLocalNotice(prev => (prev === text ? '' : prev)), 4200);
  }

  function doProvision() {
    const keyId = manualKeyId.trim() || selectedKeyId;
    void bleCloud.provision(effectiveVin, keyId)
      .then(result => notify(result.ok ? '已完成云端配置同步，车端认证状态请单独核对' : '部分步骤失败，请查看下方详情'))
      .catch(() => notify(bleCloud.getSnapshot().error || '下发失败'));
  }

  function doRevoke() {
    if (!askConfirm('revoke')) return;
    void bleCloud.revokeKey(effectiveVin).then(() => notify('注销请求已发送')).catch(() => {});
  }

  function doLookup() {
    if (!validPhone(phone)) { notify('请输入 11 位手机号'); return; }
    void bleCloud.lookupUser(effectiveVin, phone).catch(() => {});
  }

  function doShareAdd() {
    if (!askConfirm('shareAdd')) return;
    const payload = buildShareFlags({ ...flags, days });
    void bleCloud.shareAdd(effectiveVin, phone, payload).then(() => notify('蓝牙权限下发成功')).catch(() => {});
  }

  function doShareOp(item: BleShareItem, op: string) {
    const key = `share-${op}-${item.shareId}`;
    if (op !== 'modify' && !askConfirm(key)) return;
    void bleCloud.shareOperation(effectiveVin, op, item).then(() => notify('分享配置已提交')).catch(() => {});
  }

  function doImportToken(clear = false) {
    void bleCloud.setSecurityToken(clear ? '' : tokenInput)
      .then(has => { if (!clear) setTokenInput(''); notify(has ? 'securityToken 已保存' : '已清除 securityToken'); })
      .catch(() => {});
  }

  function doControl(label: string) {
    const native = nativeExtra();
    const ok = native?.requestControl?.(label);
    notify(ok ? `已下发 ${label} 指令，等待车端应答` : `未发送：${keyAuthenticated ? '指令不受支持' : '蓝牙钥匙会话尚未完成车端认证'}`);
  }

  const ov = logged && cloudState.overview?.vin === effectiveVin ? cloudState.overview : null;
  const cfg = ov?.config ?? null;
  const busy = cloudState.busy !== null;
  const targetVehicle = cars.find(v => v.vin === effectiveVin);
  const vehicleTitle = targetVehicle?.nickname || targetVehicle?.seriesName || targetVehicle?.modelName || displayName || (effectiveVin ? `车辆 ${effectiveVin.slice(-4)}` : '蓝牙钥匙');
  const vinSuffix12 = effectiveVin ? effectiveVin.slice(-12).toUpperCase() : '';
  const deviceRank = (name: string) => {
    const n = name.toUpperCase();
    if (vinSuffix12 && n.includes(vinSuffix12)) return 0;
    if (n.startsWith('GWM')) return 1;
    return 2;
  };
  const sortedDevices = [...devices].sort((a, b) => deviceRank(a.name) - deviceRank(b.name) || (b.rssi ?? -200) - (a.rssi ?? -200));

  return <div className="gwm-key-sections">
      {connected && !keyAuthenticated && snapshot.pairCode && snapshot.pairCodeAt ?
        <PairCodePrompt key={snapshot.pairCodeAt} code={snapshot.pairCode} at={snapshot.pairCodeAt} /> : null}
      <section className="gwm-overview" aria-labelledby="gwm-vehicle-title">
        <div className="gwm-overview-head">
          <div><span className="gwm-eyebrow">{effectiveVin ? `VIN 尾号 ${effectiveVin.slice(-4)} · 蓝牙钥匙` : '蓝牙钥匙'}</span>
            <h1 id="gwm-vehicle-title">{vehicleTitle}</h1></div>
          <span className={'pill ' + (keyAuthenticated ? 'green' : channelReady ? 'warn' : '')}>{keyAuthenticated ? '钥匙已认证' : channelReady ? '通道已连接' : '未连接'}</span>
        </div>
        <div className="gwm-range-row" aria-label="车况数据">
          <div className="gwm-range-main"><strong>{live?.range ?? '—'}</strong><span>综合续航 · km</span></div>
          <div className="gwm-range-side"><div><span>剩余燃油</span><b>{live?.fuel ?? '—'}</b></div><div><span>总里程</span><b>{live?.km ?? '—'}</b></div></div>
        </div>
        <div className="gwm-reading-grid">
          <div><span>蓝牙控车</span><b>{cfg ? flagText(cfg.controlStatus) : '未知'}</b></div>
          <div><span>蓝牙感应</span><b>{cfg ? flagText(cfg.inductionStatus) : '未知'}</b></div>
          <div><span>无钥匙权限</span><b>{cfg ? flagText(cfg.keylessPermission) : '未知'}</b></div>
          <div><span>钥匙通道</span><b>{channelReady ? 'fff2 已通' : '未就绪'}</b></div>
        </div>
        <p className="gwm-muted">{live ? '云端车况 · ' + live.updated : logged ? '登录后自动拉取云端蓝牙配置' : '未登录 · 登录后可下发云端蓝牙配置'}</p>
      </section>

      <Section title="云端蓝牙钥匙配置" className="gwm-account-sec">
        <div className="gwm-status-line"><span className="gwm-status-icon"><Icon name="shield" size={20} /></span>
          <div><b>长城账号云端下发</b><small>{logged ? '登录后可读取并下发蓝牙钥匙与蓝牙权限配置' : '登录长城账号后直接下发蓝牙相关配置'}</small></div>
          {logged ? <span className="pill green">已登录</span> :
            <button type="button" className="btn accent gwm-inline-btn" onClick={onLogin}>{onLogin ? '去登录' : '未登录'}</button>}
        </div>

        {logged && <div className="gwm-cloud-box">
          {cars.length > 1 && <label className="gwm-field"><span>目标车辆</span>
            <select value={effectiveVin} onChange={e => chooseVehicle(e.target.value)}>
              <option value="" disabled>请选择车辆</option>
              {cars.map(c => <option key={c.vin} value={c.vin}>{c.nickname || c.seriesName || c.modelName || '车辆'} · {c.vin.slice(-4)}</option>)}
            </select>
          </label>}
          {!effectiveVin && <p className="gwm-muted">请选择一个车辆后读取并下发蓝牙配置。</p>}

          {effectiveVin && <>
            <div className="gwm-key-actions">
              <button type="button" className="btn secondary gwm-main-btn" disabled={busy} onClick={() => void bleCloud.refreshOverview(effectiveVin).catch(() => {})}>
                {cloudState.busy === '读取蓝牙配置' ? '读取中…' : '刷新云端蓝牙配置'}
              </button>
            </div>

            {cloudState.error && cloudState.error !== ov?.keysError && <Hint kind="err" icon="alert">{cloudState.error}</Hint>}
            {cloudState.message && !cloudState.error && <Hint icon="info">{cloudState.message}</Hint>}
            {localNotice && <Hint icon="info">{localNotice}</Hint>}

            <div className="gwm-cloud-grid">
              <div><span>蓝牙控车</span><b><i className={'pill ' + flagTone(cfg?.controlStatus)}>{cfg ? flagText(cfg.controlStatus) : '未知'}</i></b></div>
              <div><span>蓝牙感应</span><b><i className={'pill ' + flagTone(cfg?.inductionStatus)}>{cfg ? flagText(cfg.inductionStatus) : '未知'}</i></b></div>
              <div><span>无钥匙权限</span><b><i className={'pill ' + flagTone(cfg?.keylessPermission)}>{cfg ? flagText(cfg.keylessPermission) : '未知'}</i></b></div>
              <div><span>有效期至</span><b className="gwm-small-b">{cfg?.endTime ? formatTime(cfg.endTime) : '—'}</b></div>
            </div>
            {ov?.configError && <p className="gwm-muted">配置查询 · {ov.configError}</p>}

            <div className="gwm-sub-block">
              <div className="gwm-sub-title">钥匙编号（keyId）</div>
              {ov && ov.keys.length > 0 ? <label className="gwm-field">
                <span>选择钥匙 keyId（共 {ov.keys.length} 项）</span>
                <select value={selectedKeyId} onChange={e => { setSelectedKeyId(e.target.value); setManualKeyId(''); }}>
                  {ov.keys.map(k => <option key={k.keyId} value={k.keyId}>数字钥匙尾号 {k.keyTail}{k.keyType != null ? ` · 类型 ${k.keyType}` : ''}{k.statusInServer != null ? ` · 状态 ${k.statusInServer}` : ''}</option>)}
                </select>
              </label> : ov && !ov.keysError ? <p className="gwm-muted">未返回本机可选择的数字钥匙。</p> : null}
              {ov?.keysError && <p className="gwm-muted" role="status">数字钥匙列表 · {ov.keysError}</p>}
              {ov?.keysErrorCode === '551110' &&
                <button type="button" className="btn secondary sm" disabled={busy}
                  onClick={() => void bleCloud.retryKeyList(effectiveVin).catch(() => {})}>
                  {cloudState.busy === '刷新钥匙编号' ? '正在刷新…' : '仅重试钥匙编号查询'}
                </button>}
              {ov?.keysHint && <p className="gwm-muted">{ov.keysHint}</p>}
              {ov?.outgoingShares.some(item => item.keyTail) && <p className="gwm-muted">分享记录中的编号属于接收方，仅在下方显示尾号。请勿用它绑定本机。</p>}
              <label className="gwm-field"><span>手动指定 keyId（优先于下拉选择）</span>
                <input type="text" value={manualKeyId} placeholder={selectedKeyId ? `当前选择：…${selectedKeyId.slice(-4)}` : '输入蓝牙钥匙 keyId'} autoCapitalize="off" autoCorrect="off"
                  onChange={e => setManualKeyId(e.target.value)} />
              </label>
              <button type="button" className="btn accent gwm-full-btn" disabled={busy || (!selectedKeyId && !manualKeyId.trim())} onClick={doProvision}>
                <Icon name="key" size={16} />{cloudState.busy === '一键下发蓝牙配置' ? '正在下发蓝牙配置…' : '一键下发蓝牙配置到云端与车端'}
              </button>
              <p className="gwm-muted">下发内容：① POST 同步 keyId+vin 到车辆蓝牙钥匙记录 → ② 同步钥匙下载状态到车端 → ③ 回读配置验证。</p>
              {cloudState.provision?.vin === effectiveVin && <ol className="gwm-step-list">
                {cloudState.provision.steps.map(step => <li key={step.id} className={step.ok ? 'ok' : 'bad'}>
                  <b>{step.ok ? '✓' : '✕'} {step.label}</b><small>{step.message}</small>
                </li>)}
              </ol>}

              <div className="gwm-key-actions">
                <button type="button" className="btn secondary gwm-main-btn" disabled={busy || (!selectedKeyId && !manualKeyId.trim())}
                  onClick={() => void bleCloud.downloadStatus(effectiveVin, (manualKeyId.trim() || selectedKeyId)).catch(() => {})}>仅同步下载状态</button>
                <button type="button" className={'btn gwm-main-btn ' + (confirmAction === 'revoke' ? 'danger' : 'ghost')} disabled={busy} onClick={doRevoke}>
                  {confirmAction === 'revoke' ? '再次点击确认注销' : '注销本车蓝牙钥匙'}
                </button>
              </div>
            </div>

            <div className="gwm-sub-block">
              <div className="gwm-sub-title">他人分享给我的蓝牙权限</div>
              {ov?.incomingError ? <p className="gwm-muted">分享查询失败 · {ov.incomingError}</p> : ov?.incomingShares.length ? ov.incomingShares.map(item => <div className="gwm-share-card" key={item.shareId || item.userId}>
                <div><b>{item.mobileMasked || item.userId.slice(-6) || '分享用户'}</b><span className="pill">{shareStatusText(item.shareStatus)}</span></div>
                <small>蓝牙控车：{item.control ? '开启' : '关闭'} · 蓝牙感应：{item.induction ? '开启' : '关闭'} · 无钥匙：{item.keyless ? '开启' : '关闭'}</small>
                <small>有效期：{formatTime(item.endTime)}</small>
              </div>) : ov ? <p className="gwm-muted">没有收到蓝牙钥匙分享。</p> : null}
            </div>

            <div className="gwm-sub-block">
              <div className="gwm-sub-title">下发蓝牙权限给指定手机号</div>
              <label className="gwm-field"><span>对方 GWM App 手机号</span>
                <div className="gwm-input-row">
                  <input type="tel" inputMode="numeric" maxLength={11} value={phone} placeholder="11 位手机号" onChange={e => setPhone(e.target.value.replace(/\D/g, ''))} />
                  <button type="button" className="btn secondary" disabled={busy || !validPhone(phone)} onClick={doLookup}>{cloudState.busy === '查询手机号账号' ? '查询中' : '查账号'}</button>
                </div>
              </label>
              {cloudState.lastLookup && <p className="gwm-muted">{cloudState.lastLookup.found ? `账号存在（标识尾号 ${cloudState.lastLookup.userId.slice(-4)}）` : '未查到该手机号对应的账号'}</p>}
              <div className="gwm-switch-grid">
                {([
                  ['bluetoothControl', '蓝牙控车'],
                  ['bluetoothInduction', '蓝牙感应'],
                  ['keylessEntry', '无钥匙进入'],
                  ['remoteControl', '远程控制'],
                  ['gps', '位置服务'],
                ] as const).map(([key, label]) => <div className="gwm-switch-item" key={key}>
                  <span>{label}</span>
                  <Switch checked={flags[key]} action={() => setFlags(f => ({ ...f, [key]: !f[key] }))} label={label} />
                </div>)}
              </div>
              <label className="gwm-field"><span>权限有效期</span>
                <select value={days} onChange={e => setDays(Number(e.target.value))}>
                  <option value={7}>7 天</option>
                  <option value={30}>30 天</option>
                  <option value={365}>1 年</option>
                  <option value={0}>长期（10 年）</option>
                </select>
              </label>
              <div className="gwm-token-bar">
                <span>{cloudState.hasSecurityToken || account.hasSecurityToken ? '已导入 securityToken' : '分享写操作需要 securityToken'}</span>
                <button type="button" className="gwm-text-btn" onClick={() => setShowTokenForm(v => !v)}>{showTokenForm ? '收起' : (cloudState.hasSecurityToken || account.hasSecurityToken ? '更换' : '导入')}</button>
              </div>
              {showTokenForm && <div className="gwm-material-box">
                <p className="gwm-muted">securityToken 是官方 App 经车主安全密码/指纹二次验证后签发的临时凭证（对应请求头 securityToken）。粘贴后使用 Android Keystore 加密存储。</p>
                <label className="gwm-field"><input type="password" value={tokenInput} placeholder="粘贴 securityToken" onChange={e => setTokenInput(e.target.value)} /></label>
                <div className="gwm-key-actions">
                  <button type="button" className="btn accent gwm-main-btn" disabled={busy || !tokenInput.trim()} onClick={() => doImportToken(false)}>保存 token</button>
                  <button type="button" className="btn secondary gwm-main-btn" disabled={busy} onClick={() => doImportToken(true)}>清除</button>
                </div>
              </div>}
              <button type="button" className={'btn gwm-full-btn ' + (confirmAction === 'shareAdd' ? 'danger' : 'accent')} disabled={busy || !validPhone(phone)} onClick={doShareAdd}>
                {confirmAction === 'shareAdd' ? '再次点击确认下发给该手机号' : '下发蓝牙权限配置到该手机号'}
              </button>

              {ov?.outgoingError && <p className="gwm-muted">已分享权限查询失败 · {ov.outgoingError}</p>}
              {ov && ov.outgoingShares.length > 0 && <div className="gwm-out-share">
                <div className="gwm-sub-title">我已分享出去的权限（{ov.outgoingShares.length}）</div>
                {ov.outgoingShares.map(item => <div className="gwm-share-card" key={item.shareId || item.userId}>
                  <div><b>{item.mobileMasked}</b><span className="pill">{shareStatusText(item.shareStatus)}</span></div>
                  {item.keyTail && <small>对方的钥匙尾号 {item.keyTail} · 仅供核对</small>}
                  <small>控车 {item.control ? '开' : '关'} · 感应 {item.induction ? '开' : '关'} · 无钥匙 {item.keyless ? '开' : '关'} · 至 {formatTime(item.endTime)}</small>
                  <div className="gwm-key-actions">
                    <button type="button" className="btn secondary sm" disabled={busy} onClick={() => doShareOp(item, 'modify')}>开启蓝牙控车并同步</button>
                    <button type="button" className="btn ghost sm" disabled={busy} onClick={() => doShareOp(item, 'cancel')}>
                      {confirmAction === `share-cancel-${item.shareId}` ? '确认收回权限' : '收回权限'}
                    </button>
                  </div>
                </div>)}
              </div>}
            </div>
          </>}
        </div>}
        {!logged && <p className="gwm-muted">登录后会自动拉取蓝牙控车/感应/无钥匙开关、数字钥匙列表与分享记录；不会使用模拟数据。</p>}
      </Section>

      <Section title="蓝牙钥匙连接" className="gwm-ble-sec">
        {connected && !keyAuthenticated && !snapshot.pairCode &&
          <p className="gwm-muted" role="status">尚未算出 6 位配对码：需本车 VIN 与钥匙广播中的随机数（标记 06 FF）。若广播未携带随机数，请以车端或官方 App 提示为准。</p>}
        <div className="gwm-status-line"><span className="gwm-status-icon"><Icon name="bluetooth" size={20} /></span>
          <div><b>{snapshot.targetName || device?.name || '附近蓝牙钥匙'}</b><small>{status.text} · MTU {mtu}</small></div>
          <span className={'pill ' + (keyAuthenticated ? 'green' : channelReady ? 'warn' : '')}>{channelReady ? 'fff2 已订阅' : connected ? '已连接' : '未连接'}</span></div>
        {keyDetail && <p className="gwm-muted">钥匙状态：{keyDetail}</p>}
        {error && <Hint kind="err" icon="alert">{error}</Hint>}
        {connected && !keyAuthenticated && channelReady && <Hint kind="warn" icon="alert">GATT 与 fff2 通知通道已打通，但车端钥匙会话需 Ingeek 认证通过后才允许控车。</Hint>}
        {mode !== 'native' && <Hint kind="warn" icon="alert">请在手机安装版 App 中使用蓝牙钥匙功能。</Hint>}
          <details className="gwm-material-details">
            <summary>首次配对要输入 6 位配对码怎么办？</summary>
            <p className="gwm-muted">配对码由车辆 VIN 与钥匙广播中的随机数本地计算得出（MD5(MD5(VIN)) 与随机数异或后取 24 位对 1000000 取模）。连接时若拿到广播随机数会自动弹出。</p>
            <p className="gwm-muted">官方 App 的钥匙认证不会自动转移到本应用。完成系统配对后，车端 AUTH/SESSION 认证还需要 Ingeek 安全引擎生成的材料：可在下方导入认证材料，或先用官方 App 激活钥匙后再试。</p>
          </details>
        <div className="gwm-key-actions">
          {phase === 'scanning' ? <button type="button" className="btn secondary gwm-main-btn" onClick={() => void gwmKeySession.stopScan()}>停止扫描</button> :
            <button type="button" className="btn accent gwm-main-btn" disabled={!canScan} onClick={() => void gwmKeySession.scan()}><Icon name="search" size={17} />扫描钥匙广播</button>}
          {connected || phase === 'connecting' ? <button type="button" className="btn secondary gwm-main-btn" onClick={() => void gwmKeySession.disconnect()}>断开连接</button> : null}
        </div>
        {connected && <div className="gwm-key-actions">
          <button type="button" className="btn secondary gwm-main-btn" disabled={!channelReady} onClick={() => { nativeExtra()?.keySendProbe?.(); notify('已发送 VerifyRandom 随机数请求 (msgId=1)'); }}>随机数探测</button>
          {!channelReady && <button type="button" className="btn secondary gwm-main-btn" onClick={() => nativeExtra()?.keyRetryChannel?.()}>重新发现服务</button>}
          <button type="button" className="btn secondary gwm-main-btn" onClick={() => setShowMaterial(v => !v)}>{showMaterial ? '收起认证材料' : '认证材料'}</button>
        </div>}
        {showMaterial && <div className="gwm-material-box">
          <p className="gwm-muted">导入外部已计算的 Ingeek 认证密文（AUTH 与 SESSION hex）后，状态机会先取车端随机数，再依次下发 BleAuth(2) 与 BleSession(3)，仅当车端返回 errCode=0 才判定认证通过。</p>
          <label className="gwm-field"><span>AUTH 密文 hex (可选)</span><input value={authHex} onChange={e => setAuthHex(e.target.value)} placeholder="例如 0011aabb…" autoCapitalize="off" /></label>
          <label className="gwm-field"><span>SESSION 会话密文 hex (可选)</span><input value={sessionHex} onChange={e => setSessionHex(e.target.value)} placeholder="例如 1122ccdd…" autoCapitalize="off" /></label>
          <div className="gwm-key-actions">
            <button type="button" className="btn accent gwm-main-btn" onClick={() => { const m = nativeExtra()?.keyImportMaterial?.(authHex, sessionHex); notify(m || '导入接口不可用'); }}>导入并尝试认证</button>
            <button type="button" className="btn secondary gwm-main-btn" onClick={() => { nativeExtra()?.keyClearMaterial?.(); notify('已清除本机导入的认证材料'); }}>清除材料</button>
          </div>
          <button type="button" className="gwm-text-btn" onClick={() => setShowDebug(v => !v)}>{showDebug ? '收起协议调试' : '自定义协议帧调试（开发者）'}</button>
          {showDebug && <div className="gwm-material-box">
            <div className="gwm-input-row">
              <input type="number" value={customMsgId} onChange={e => setCustomMsgId(e.target.value)} placeholder="msgId" aria-label="消息 ID" />
              <input value={customHex} onChange={e => setCustomHex(e.target.value)} placeholder="body hex（可空）" aria-label="帧体 hex" />
            </div>
            <button type="button" className="btn secondary gwm-main-btn" disabled={!channelReady} onClick={() => {
              const sent = nativeExtra()?.keySendFrame?.(Number(customMsgId), customHex);
              notify(sent ? '已提交自定义协议帧写入队列' : '发送失败：请检查帧参数或通道状态');
            }}>写入协议帧到 fff1</button>
          </div>}
        </div>}
        {sortedDevices.length > 0 && !connected && <div className="gwm-device-list" aria-label="附近 BLE 设备">
          <p className="gwm-muted">车钥匙广播名通常为 “GWM” + VIN 尾号。点击连接会自动发现 fff0 服务并订阅 fff2 通知。</p>
          {sortedDevices.map(item => <div className="gwm-device-row" key={item.id}>
            <span className="gwm-device-icon"><Icon name="bluetooth" size={19} /></span>
            <span className="gwm-device-name"><b>{item.name}{deviceRank(item.name) === 0 ? ' · 本车钥匙' : (item.name.toUpperCase().startsWith('GWM') ? ' · 疑似车钥匙' : '')}</b><small>{item.rssi == null ? '' : `信号 ${item.rssi} dBm`}</small></span>
            <button type="button" disabled={phase === 'connecting'} onClick={() => void gwmKeySession.connect(item, effectiveVin)}>连接</button>
          </div>)}
        </div>}
      </Section>

      <Section title="钥匙控车操作" className="gwm-action-sec">
        <div className="gwm-status-line"><span className="gwm-status-icon"><Icon name="key" size={20} /></span>
          <div><b>车端会话状态</b><small>{keyAuthenticated ? '已通过车端 AUTH/SESSION 认证，可发送指令' : keyDetail || '未完成车端认证，按钮保持禁用以防误发'}</small></div>
          <span className={'pill ' + (keyAuthenticated ? 'green' : '')}>{keyAuthenticated ? '已认证' : '未认证'}</span></div>
        <div className="gwm-ctrl-grid" aria-label="蓝牙钥匙控车">
          {([['解锁', 'unlock'], ['锁车', 'doorLock'], ['后背门', 'tailgate'], ['关车窗', 'sideWindow'], ['寻车', 'carHorn']] as [string, IconName][]).map(([label, icon]) =>
            <button type="button" key={label} disabled={!keyAuthenticated} onClick={() => doControl(label)}>
              <Icon name={icon} size={21} /><span>{label}</span>
            </button>)}
        </div>
        {lastAnswer && <p className="gwm-muted">最近车端应答：{lastAnswer.text}</p>}
      </Section>

      <Section title="协议与运行日志" className="gwm-log-sec">
        <div className="gwm-log-head">
          <span>{protocolLog.length ? `原生协议记录 ${protocolLog.length} 条` : `运行记录 ${logs.length} 条`}</span>
          <button type="button" className="gwm-text-btn" onClick={() => { void exportGwmLogs().then(t => setLogExportMsg(t)); }}>导出日志文件</button>
        </div>
        {logExportMsg && <p className="gwm-muted" role="status">{logExportMsg}</p>}
        {protocolLog.length > 0
          ? <ol className="gwm-log-list">{protocolLog.slice(0, 20).map((item, idx) => <li key={`${item.at}-${idx}`}>
              <time>{stamp(item.at)}</time><span className={'gwm-log-' + item.dir}>{item.text}</span></li>)}</ol>
          : logs.length === 0 ? <p className="gwm-muted">扫描、连接与车端收发记录会显示在这里。</p>
            : <ol className="gwm-log-list">{logs.map(item => <li key={item.id}><time>{stamp(item.at)}</time><span>{item.title}</span></li>)}</ol>}
      </Section>

      <Section title="当前接入状态" className="gwm-info-sec">
        <dl className="gwm-info-list">
          <div><dt>服务器身份</dt><dd>官方包名 {account.reportedPackage || 'com.gwm.fusion'} · 版本 {account.reportedVersion || '2.2.3'}(2230) · 官方证书指纹与签名算法（本机安装包名不变）</dd></div>
          <div><dt>云端配置下发</dt><dd>已接入（登录后读取/绑定 keyId/同步下载状态/手机号蓝牙权限分享，签名请求走官方网关）</dd></div>
          <div><dt>BLE 协议通道</dt><dd>已接入（0000fff0 服务、fff1 写队列、fff2 CCCD 订阅、分包重组与 6 字节应答头解析）</dd></div>
          <div><dt>钥匙会话认证</dt><dd>{keyAuthenticated ? '车端认证已通过' : '需有效 Ingeek AUTH/SESSION 密文（由官方安全引擎生成，可在下方导入认证材料，或先用官方 App 激活钥匙）'}</dd></div>
        </dl>
      </Section>
  </div>;
}

export function GwmKeyPage() {
  return <>
    <AppBar title="长城蓝牙钥匙" sub="LeapMore · GWM eKey" back="/welcome" />
    <div className="page no-nav gwm-key-page"><GwmKeySections onLogin={() => { window.location.hash = '#/welcome'; }} /></div>
  </>;
}
