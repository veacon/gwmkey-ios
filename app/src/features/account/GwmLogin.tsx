import { useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Icon } from '../../ui/Icon';
import { asset } from '../../ui/components';
import {
  gwmCloudAvailable, gwmCloudImportTokens, gwmCloudSendSms, gwmCloudLoginSms, gwmCloudLoginPwd,
  onGwmCloudEvent, readGwmSession,
} from './gwmAccount';
import pkg from '../../../package.json';
import { exportGwmLogs } from '../vehicle/gwmIosBridge';
import { useGwmSwipeBack } from '../vehicle/gwmSwipeBack';
import './account.css';
import './gwmLogin.css';

type Tab = 'sms' | 'password' | 'token';

/**
 * GWM account login rendered with LeapMore's own login layout/classes. The native host performs the
 * GWM G-App gateway login (SMS code or imported tokens); after success the user lands on the GWM
 * vehicle page at /gwm-key.
 */
export function GwmLogin() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>('sms');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [tokenText, setTokenText] = useState('');
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState<'' | 'sms' | 'login' | 'pwd' | 'token'>('');
  const [note, setNote] = useState('');
  const [info, setInfo] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [logMsg, setLogMsg] = useState('');
  const [session] = useState(readGwmSession);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useGwmSwipeBack(true, () => { if ((window.history.state?.idx ?? 1) > 0) navigate(-1); else navigate('/gwm-key'); });
  const available = gwmCloudAvailable();
  const loggedIn = !!(session.hasGApp || session.loggedIn);
  const phoneValid = /^1\d{10}$/.test(phone);

  useEffect(() => {
    const off = onGwmCloudEvent(event => {
      if (event.action === 'sendSms') {
        setBusy('');
        if (event.ok) {
          setNote('');
          setInfo('验证码已发送，请查看手机短信。');
          setCountdown(60);
          if (timer.current) clearInterval(timer.current);
          timer.current = setInterval(() => {
            setCountdown(value => {
              if (value <= 1 && timer.current) { clearInterval(timer.current); timer.current = null; }
              return Math.max(0, value - 1);
            });
          }, 1000);
        } else setNote('发送验证码失败：' + (event.error || '未知错误') + (event.code ? `（${event.code}）` : ''));
        return;
      }
      if (event.action === 'loginSms' || event.action === 'loginPwd' || event.action === 'importTokens') {
        setBusy('');
        if (event.ok) {
          // Prefer the fresh session dict the native bridge folded into the event data.
          const next = readGwmSession();
          if (next.hasGApp || next.loggedIn) {
            navigate('/gwm-key', { replace: true });
          } else {
            setInfo('');
            setNote('登录未完成，请重新登录。');
          }
        } else {
          setNote('登录失败：' + (event.error || '未知错误') + (event.code ? `（${event.code}）` : ''));
        }
      }
    });
    return () => {
      off();
      if (timer.current) clearInterval(timer.current);
    };
  }, [navigate]);

  function sendSms() {
    if (busy) return;
    if (!phoneValid) { setNote('请输入 11 位手机号。'); return; }
    if (!agree) { setNote('请确认同意登录并读取车况。'); return; }
    setNote(''); setInfo('正在发送验证码…'); setBusy('sms');
    const result = gwmCloudSendSms(phone);
    if (result !== 'ok') { setBusy(''); setNote(result); }
  }

  function loginSms() {
    if (busy) return;
    if (!phoneValid) { setNote('请输入 11 位手机号。'); return; }
    if (code.trim().length < 4) { setNote('请输入短信验证码。'); return; }
    setNote(''); setInfo('正在登录长城账号…'); setBusy('login');
    const result = gwmCloudLoginSms(phone, code.trim());
    if (result !== 'ok') { setBusy(''); setNote(result); }
  }

  function loginPwd() {
    if (busy) return;
    if (!phoneValid) { setNote('请输入 11 位手机号。'); return; }
    if (!password) { setNote('请输入密码。'); return; }
    if (!agree) { setNote('请确认同意登录并读取车况。'); return; }
    setNote(''); setInfo('正在用密码登录长城账号…'); setBusy('pwd');
    const result = gwmCloudLoginPwd(phone, password);
    if (result !== 'ok') { setBusy(''); setNote(result); }
  }

  function importTokens() {
    if (busy) return;
    if (!tokenText.trim()) { setNote('请粘贴 Token（gToken / gRefreshToken / userId / ssoToken / beanId / phone）。'); return; }
    setNote(''); setInfo('正在导入会话并登录…'); setBusy('token');
    const result = gwmCloudImportTokens(tokenText.trim());
    if (result !== 'ok') { setBusy(''); setNote(result); }
  }

  if (loggedIn) return <Navigate to="/gwm-key" replace />;

  return <div className="login gwm-login">
    <header className="login-bar">
      <span className="login-brand"><img src={asset('leaplink-icon-simple.png')} alt="" width={32} height={32} />LeapMore</span>
    </header>

    <div className="login-title">
      <h1>登录长城汽车账号</h1>
      <p>使用长城账号短信登录，只读取车况。建议使用已授权的小号，避免手机 App 被挤下线。</p>
    </div>

    {!available && <p className="gwm-login-warn">当前页面运行在浏览器预览中，账号登录需要在手机安装版 App 内使用。<br />
      <small style={{ fontSize: 11, wordBreak: 'break-all' }}>诊断：GwmNative={typeof (window as unknown as { GwmNative?: unknown }).GwmNative} · iOS桥标记={String(!!(window as unknown as { __gwmIosBridgeInstalled?: boolean }).__gwmIosBridgeInstalled)} · UA={(navigator.userAgent || '').slice(0, 60)}</small></p>}

    <>
      <div className="gwm-login-tabs" role="tablist" aria-label="登录方式">
        <button type="button" role="tab" aria-selected={tab === 'sms'} className={tab === 'sms' ? 'on' : ''} onClick={() => { setTab('sms'); setNote(''); setInfo(''); }}>短信验证码</button>
        <button type="button" role="tab" aria-selected={tab === 'password'} className={tab === 'password' ? 'on' : ''} onClick={() => { setTab('password'); setNote(''); setInfo(''); }}>账号密码</button>
        <button type="button" role="tab" aria-selected={tab === 'token'} className={tab === 'token' ? 'on' : ''} onClick={() => { setTab('token'); setNote(''); setInfo(''); }}>Token 登录</button>
      </div>

      {tab === 'sms' ? <form onSubmit={event => { event.preventDefault(); loginSms(); }}>
        <label className="sr-only" htmlFor="gwm-phone">手机号</label>
        <div className="field"><span className="prefix">+86</span>
          <input id="gwm-phone" aria-label="手机号" placeholder="请输入手机号" type="tel" inputMode="tel" autoComplete="tel-national"
            value={phone} readOnly={!!busy} onChange={event => {
              setPhone(event.target.value.replace(/\D/g, '').slice(0, 11));
              setNote('');
            }} /></div>
        <div className="gwm-login-code">
          <div className="field"><input aria-label="短信验证码" placeholder="短信验证码" inputMode="numeric" autoComplete="one-time-code"
            value={code} readOnly={!!busy} onChange={event => { setCode(event.target.value.replace(/\D/g, '').slice(0, 6)); setNote(''); }} /></div>
          <button type="button" className="gwm-login-codebtn" disabled={!!busy || countdown > 0 || !available} onClick={sendSms}>
            {countdown > 0 ? `${countdown}s` : busy === 'sms' ? '发送中…' : '获取验证码'}</button>
        </div>
        <div className="consent"><button type="button" className={'chk ' + (agree ? 'on' : '')} role="checkbox" aria-checked={agree} aria-label="同意条款"
          disabled={!!busy} onClick={() => { setNote(''); setAgree(!agree); }}><span><Icon name="check" size={13} /></span>我同意</button>
          <span className="gwm-login-inline">使用长城账号登录并读取绑定车辆的车况和位置。</span></div>
        <button type="submit" className="btn accent gwm-login-submit" disabled={!!busy || !phoneValid || code.length < 4} onClick={event => { event.preventDefault(); loginSms(); }}>
          {busy === 'login' ? '登录中…' : '登录长城账号'}</button>
      </form> : tab === 'password' ? <form onSubmit={event => { event.preventDefault(); loginPwd(); }}>
        <label className="sr-only" htmlFor="gwm-pwd-phone">手机号</label>
        <div className="field"><span className="prefix">+86</span>
          <input id="gwm-pwd-phone" aria-label="手机号" placeholder="请输入手机号" type="tel" inputMode="tel" autoComplete="tel-national"
            value={phone} readOnly={!!busy} onChange={event => {
              setPhone(event.target.value.replace(/\D/g, '').slice(0, 11));
              setNote('');
            }} /></div>
        <label className="sr-only" htmlFor="gwm-pwd">密码</label>
        <div className="field">
          <input id="gwm-pwd" aria-label="密码" placeholder="请输入密码" type="password" autoComplete="current-password"
            value={password} readOnly={!!busy} onChange={event => { setPassword(event.target.value); setNote(''); }} /></div>
        <div className="consent"><button type="button" className={'chk ' + (agree ? 'on' : '')} role="checkbox" aria-checked={agree} aria-label="同意条款"
          disabled={!!busy} onClick={() => { setNote(''); setAgree(!agree); }}><span><Icon name="check" size={13} /></span>我同意</button>
          <span className="gwm-login-inline">使用长城账号密码登录并读取绑定车辆的车况和位置。</span></div>
        <button type="submit" className="btn accent gwm-login-submit" disabled={!!busy || !phoneValid || !password} onClick={event => { event.preventDefault(); loginPwd(); }}>
          {busy === 'pwd' ? '登录中…' : '密码登录'}</button>
      </form> : <form onSubmit={event => { event.preventDefault(); importTokens(); }}>
        <textarea className="gwm-login-textarea" aria-label="Token 内容" rows={5} placeholder="粘贴抓包得到的 Token（JSON 或 k=v）：gToken / gRefreshToken / userId / ssoToken / beanId / phone"
          value={tokenText} onChange={event => { setTokenText(event.target.value); setNote(''); }} />
        <button type="submit" className="btn accent gwm-login-submit" disabled={!!busy || !tokenText.trim()} onClick={event => { event.preventDefault(); importTokens(); }}>
          {busy === 'token' ? '登录中…' : '用 Token 登录'}</button>
      </form>}

      <p className="login-feedback error" role="status">{note}</p>
      {info && !note && <p className="login-feedback" role="status">{info}</p>}
    </>

    <div className="login-alternatives">
      <button type="button" disabled={!!busy} className="link gwm-login-skip" onClick={() => navigate('/gwm-key')}>暂时跳过登录</button>
      <div style={{ display: 'flex', justifyContent: 'center', marginTop: 10 }}>
        <button type="button" className="link" style={{ fontSize: 12.5 }} onClick={() => { void exportGwmLogs().then(setLogMsg); }}>导出诊断日志 (.log)</button>
      </div>
      <p style={{ textAlign: 'center', fontSize: 11, opacity: 0.6, margin: '4px 0 0' }}>遇到失败点上方按钮导出 .log 文件发给我，方便定位原因</p>
      {logMsg && <p style={{ textAlign: 'center', fontSize: 11.5, color: 'var(--accent)', margin: '4px 0 0' }}>{logMsg}</p>}
      <p style={{ textAlign: 'center', fontSize: 11, opacity: 0.45, margin: '4px 0 0' }}>版本 v{pkg.version} ({pkg.buildNumber})</p>
    </div>
  </div>;
}
