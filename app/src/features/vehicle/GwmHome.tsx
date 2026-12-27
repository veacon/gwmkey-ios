import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../../ui/Icon';
import { createPortal } from 'react-dom';
import { SlidingSelector } from '../../ui/SlidingSelector';
import { AppBar, asset } from '../../ui/components';
import { gwmKeySession } from './gwmKeySession';
import { AddressSettings, useVehicleAddress } from './GwmAddress';
import { TireVehicle } from './TireVehicle';
import { useGwmReadings } from './useGwmReadings';
import { FuelStats, sample } from './FuelStats';
import { gwmCloudLogout, readGwmSession } from '../account/gwmAccount';
import { GwmKeySections } from './GwmKeyPage';
import { useGwmSwipeBack } from './gwmSwipeBack';
import './gwmHome.css';

type TabId = 'home' | 'stats' | 'mine';
type Screen = TabId | 'key' | 'address';
const nameKey = 'gwm.vehicleName';

const TIRES: { pos: 'tl' | 'tr' | 'bl' | 'br'; kpa: number; temp: number }[] = [
  { pos: 'tl', kpa: 242, temp: 11 },
  { pos: 'tr', kpa: 235, temp: 11 },
  { pos: 'bl', kpa: 244, temp: 10 },
  { pos: 'br', kpa: 244, temp: 10 },
];

const actions: { icon: IconName; label: string }[] = [
  { icon: 'unlock', label: '解锁' },
  { icon: 'doorLock', label: '锁车' },
  { icon: 'tailgate', label: '后背门' },
  { icon: 'sideWindow', label: '关车窗' },
];
const TABS: { id: TabId; icon: IconName; label: string }[] = [
  { id: 'home', icon: 'bluetooth', label: '蓝牙' },
  { id: 'stats', icon: 'statsFill', label: '统计' },
  { id: 'mine', icon: 'userFill', label: '我的' },
];

export function GwmHome() {
  const navigate = useNavigate();
  const [name, setName] = useState(() => localStorage.getItem(nameKey) || '我的哈弗大狗');
  const [draft, setDraft] = useState<string | null>(null);
  const [screen, setScreenState] = useState<Screen>('home');
  const stackRef = useRef<Screen[]>([]);
  const setScreen = (next: Screen) => {
    setScreenState(prev => {
      if (next === prev) return prev;
      const tabIds: Screen[] = ['home', 'stats', 'mine'];
      if (tabIds.includes(next)) stackRef.current = [];
      else stackRef.current = [...stackRef.current, prev].slice(-8);
      return next;
    });
  };
  const goBackScreen = () => {
    const stack = stackRef.current;
    const prev = stack.length ? stack.pop()! : 'home';
    setScreenState(prev);
  };
  const [hint, setHint] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [session, setSession] = useState(() => readGwmSession());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useGwmSwipeBack(screen !== 'home', goBackScreen);

  useEffect(() => {
    const view = document.querySelector('.app-view');
    if (view) view.scrollTop = 0;
    if (screen === 'mine') setSession(readGwmSession());
    else setConfirmLogout(false);
  }, [screen]);

  function toast(text: string) {
    setHint(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setHint(''), 2600);
  }

  const logged = !!session.hasGApp;
  const cloud = useGwmReadings(logged);
  const address = useVehicleAddress(cloud.readings);
  const car = logged ? cloud.readings : sample;
  const tires = logged ? cloud.readings.tires : TIRES;
  const ble = useSyncExternalStore(gwmKeySession.subscribe, gwmKeySession.getSnapshot);
  const native = (window as unknown as { GwmNative?: {
    keyAuthenticated?: () => boolean; requestControl?: (action: string) => boolean;
  } }).GwmNative;
  const ready = ble.phase === 'connected' && native?.keyAuthenticated?.() === true;
  function control(action: string) {
    if (!ready || !native?.keyAuthenticated?.()) return;
    if (!native.requestControl?.(action)) toast('蓝牙钥匙未授权，未发送指令');
  }
  const selected = cloud.cars.find(v => v.vin === cloud.vin);
  const displayName = cloud.cars.length > 1 ? (selected?.nickname || selected?.seriesName || selected?.modelName || '选择车辆') : name;
  const picker = cloud.cars.length > 1 && <select aria-label="选择车辆" value={cloud.vin} disabled={cloud.busy}
    onChange={event => cloud.choose(event.target.value)}>
    <option value="" disabled>请选择车辆</option>
    {cloud.cars.map(v => <option key={v.vin} value={v.vin}>{v.nickname || v.seriesName || v.modelName} · {v.vin.slice(-4)}</option>)}
  </select>;

  function renderTabs(current: TabId) {
    const root = document.querySelector('.app-screen');
    return root && createPortal(<SlidingSelector nav label="主导航"
      selected={TABS.findIndex(tab => tab.id === current)}
      change={index => { setDraft(null); setScreen(TABS[index].id); }}
      options={TABS.map(tab => <Icon key={tab.id} name={tab.icon} size={23} />)}
      optionLabels={TABS.map(tab => tab.label)} />, root);
  }

  if (screen === 'address') return <AddressSettings state={address} readings={cloud.readings} back={goBackScreen} />;

  if (screen === 'stats') return <div className="gwm-app gwm-stats">
    <FuelStats key={cloud.vin} name={displayName} live={logged ? cloud.readings : undefined} points={cloud.points} />{renderTabs('stats')}
  </div>;

  if (screen === 'key') {
    return <div className="gwm-app gwm-key-screen">
      <header className="gwm-bar">
        <button type="button" className="gwm-bar-back" aria-label="返回" onClick={goBackScreen}><Icon name="back" size={22} /></button>
        <h1>蓝牙钥匙</h1>
        <span className="gwm-bar-pad" />
      </header>
      <div className="gwm-key-body">
        <GwmKeySections live={logged ? cloud.readings : undefined} vin={cloud.vin} cars={cloud.cars}
          onChooseVin={cloud.choose} displayName={displayName} onLogin={() => navigate('/welcome')} />
      </div>
      {hint && <div className="gwm-hint" role="status">{hint}</div>}
    </div>;
  }

  if (screen === 'mine') {

    return <div className="gwm-app gwm-mine">
      <AppBar className="root-heading" title="我的" />
      <section className="gwm-mine-card card">
        <span className="gwm-mine-avatar"><Icon name="userFill" size={26} /></span>
        <div className="gwm-mine-info">
          <b>{logged ? (session.phone || '长城车主') : '未登录长城账号'}</b>
          <small>{logged ? '已连接长城汽车 App 网关' : '登录后可同步车辆与账号信息'}</small>
        </div>
        <button type="button" className="gwm-mine-login" onClick={() => logged ? setConfirmLogout(!confirmLogout) : navigate('/welcome')}>
          {logged ? (confirmLogout ? '取消' : '退出登录') : '登录'}
        </button>
      </section>
      {logged && confirmLogout && <section className="gwm-mine-card card">
        <div className="gwm-mine-info"><b>退出长城账号？</b><small>退出后将停止读取车况</small></div>
        <button type="button" className="gwm-mine-login" onClick={() => {
          const next = gwmCloudLogout();
          if (next.hasGApp || next.loggedIn) { toast('云端请求进行中，请稍后再试'); return; }
          navigate('/welcome', { replace: true });
        }}>确认退出</button>
      </section>}
      <section className="gwm-mine-list card">
        {draft === null ? <button type="button" onClick={() => setDraft(name)}>
          <span className="gwm-mine-ic"><Icon name="carFill" size={19} /></span>
          <span className="gwm-mine-txt"><b>车辆名称</b><small>{name}</small></span>
          修改 <Icon name="chevron" size={16} />
        </button> : <form className="gwm-rename" onSubmit={event => {
          event.preventDefault();
          if (!draft.trim()) return;
          try {
            localStorage.setItem(nameKey, draft.trim());
            setName(draft.trim());
            setDraft(null);
          } catch { toast('无法保存，请检查本机存储空间'); }
        }}>
          <label>车辆名称<input autoFocus maxLength={16} value={draft} onChange={e => setDraft(e.target.value)} /></label>
          <button type="button" onClick={() => setDraft(null)}>取消</button>
          <button disabled={!draft.trim()} type="submit">保存</button>
        </form>}
        <button type="button" onClick={() => setScreen('address')}>
          <span className="gwm-mine-ic"><Icon name="locate" size={19} /></span>
          <span className="gwm-mine-txt"><b>位置显示</b><small>常停地点 · 高德地址解析{address.config.enabled ? '已启用' : ''}</small></span>
          <Icon name="chevron" size={16} />
        </button>
        <button type="button" onClick={() => setScreen('key')}>
          <span className="gwm-mine-ic"><Icon name="bluetooth" size={19} /></span>
          <span className="gwm-mine-txt"><b>蓝牙钥匙与云端配置</b><small>登录下发蓝牙配置 · 钥匙连接与认证</small></span>
          <Icon name="chevron" size={16} />
        </button>
        <button type="button" onClick={() => setScreen('stats')}>
          <span className="gwm-mine-ic"><Icon name="statsFill" size={19} /></span>
          <span className="gwm-mine-txt"><b>统计</b><small>平均油耗 · 周月里程 · 总里程</small></span>
          <Icon name="chevron" size={16} />
        </button>
      </section>
      {hint && <div className="gwm-hint" role="status">{hint}</div>}
      {renderTabs('mine')}
    </div>;
  }

  return <div className="home gwm-dashboard">
    {logged && (picker || cloud.error) && <div className="gwm-account-notice">
      {picker}{cloud.error && <span role="alert">{cloud.error}</span>}
    </div>}
    <div className="hero">
      <header className="hero-top">
        <div className="hero-title"><span className="name">{displayName}</span></div>
        {logged ? <button className="gwm-sync" disabled={cloud.busy} onClick={cloud.refresh}>
          {cloud.busy ? '读取中…' : cloud.error ? '重试' : '刷新车况'}
        </button> : <button className="gwm-sync" onClick={() => navigate('/welcome')}>示例数据 · 登录</button>}
      </header>
      <div className="hero-metrics">
        <div className="home-range">
          <svg className="gwm-road" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M7.5 4 3 20M16.5 4 21 20M12 4v2m0 4v3m0 4v3" />
          </svg>
          <span className="sr-only">剩余续航</span>
          <span className="energy-val">{car.range ?? '—'}<i>km</i></span>
        </div>
        <div className="sub">
          <span className="hero-state">
            <span className="gwm-status-icon-slot">
              <Icon name={car.status === '已闭锁' ? 'doorLock' : car.status === '未闭锁' ? 'unlock' : 'info'} size={17} />
            </span>
            {car.status}
          </span>
          <span>{car.fuel == null ? (car.percent == null ? '—' : car.percent + '%')
            : car.fuel + ' L' + (car.percent == null ? '' : '（ ' + car.percent + '%）')}</span>
          <span aria-label="数据更新时间">{car.updated}</span>
        </div>
        <div className="gwm-location">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path fillRule="evenodd" d="M12 2a8 8 0 0 0-8 8c0 5 8 12 8 12s8-7 8-12a8 8 0 0 0-8-8Zm0 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z" />
          </svg>
          <span>{address.homeLabel}</span>
        </div>
      </div>
      <div className="gwm-model">
        {logged && cloud.readings.windows.length > 0 && <div className="gwm-window-alert" role="alert">
          <Icon name="sideWindow" size={17} />
          {cloud.readings.windows.join('、')}{cloud.readings.windows.includes('天窗') ? '' : '车窗'}未关
        </div>}
        <img src={asset('haval-dog.png')} alt="哈弗大狗" />
      </div>
      <div className="hero-actions" role="group" aria-label="车辆快捷操作">
        {actions.map(item => <button key={item.label} className="act" disabled={!ready} onClick={() => control(item.label)}>
          <span className="circ"><Icon name={item.icon} size={23} /></span>
          <span className="act-label">{item.label}</span>
        </button>)}
      </div>
    </div>
    <div className="home-cards">
      <div className="grid2">
        <BluetoothCard open={() => setScreen('key')} ready={ready} find={() => control('寻车')} />
        <section className="card gwm-pressures" aria-label="四轮胎压">
          <header><span className="tile-title">胎压</span><small>kPa</small></header>
          <div className="gwm-wheel-grid">
            <TireVehicle />
            {tires.map((t, i) => <div key={t.pos}>
              <span className="sr-only">{['左前','右前','左后','右后'][i]}</span>
              <b>{t.kpa ?? '—'}</b><small>{t.temp ?? '—'}℃</small>
            </div>)}
          </div>
        </section>
      </div>
    </div>
    {!ready && <p className="gwm-key-note">{ble.phase === 'connected' && ble.channelReady
      ? '蓝牙协议通道已连接 · 完成车端钥匙认证后即可控车'
      : '控车需先连接并认证蓝牙钥匙（点上方蓝牙钥匙卡片进入配置）'}</p>}
    {renderTabs('home')}
    {hint && <div className="gwm-hint" role="status">{hint}</div>}
  </div>;
}

function BluetoothCard({ open, find, ready }: { ready: boolean; open: () => void; find: () => void }) {
  const ble = useSyncExternalStore(gwmKeySession.subscribe, gwmKeySession.getSnapshot);
  const { phase } = ble;
  const status = ble.keyAuthenticated ? '已认证' : ble.channelReady ? '已连接 · 待认证' : {
    idle: '未连接', scanning: '正在扫描', connecting: '连接中',
    connected: '已连接 · 通道建立中', error: '连接异常',
  }[phase];
  return <section className="card gwm-bt-card">
    <button type="button" className="gwm-bt-open" onClick={open}>
      <span className="tile-title">蓝牙钥匙<Icon name="chevron" size={15} /></span>
      <span className="gwm-bt-status" aria-live="polite" data-phase={phase}>
        <span className="gwm-bt-symbol"><Icon name="bluetooth" size={22} /></span>
        {status}
      </span>
    </button>
    <button type="button" className="gwm-find" disabled={!ready} onClick={find}>
      <Icon name="carHorn" size={19} />寻车
    </button>
  </section>;
}
