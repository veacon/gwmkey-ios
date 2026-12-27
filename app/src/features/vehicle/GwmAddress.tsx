import { useCallback, useEffect, useRef, useState } from 'react';
import { AppBar } from '../../ui/components';
import { Icon } from '../../ui/Icon';
import { mapPoint } from './mapPoint';
import { homeAddress, type Readings } from './gwmReadings';

type Place = { name: string; lat: number; lon: number };
type Config = { enabled: boolean; gps: boolean; places?: Place[]; error?: boolean };
const host = window as unknown as {
  GwmNative?: {
    locationSettingsJson(): string | Promise<string>;
    saveLocationSettings(key: string, gps: boolean, places: string): boolean | Promise<boolean>;
    disableAmap(): boolean | Promise<boolean>;
    resolveLocation(id: number, lon: number, lat: number): void;
  };
  gwmAddressResult?: (id: number, address: string, error?: string) => void;
};

let sequence = 0;
export function useVehicleAddress(readings: Readings) {
  const [config, setConfig] = useState<Config>({ enabled: false, gps: false });
  const [loading, setLoading] = useState(true);
  const revision = useRef(0);
  const reload = useCallback(async () => {
    const request = ++revision.current;
    setLoading(true);
    try {
      const next: Config = JSON.parse(await host.GwmNative!.locationSettingsJson());
      if (typeof next?.enabled !== 'boolean' || typeof next.gps !== 'boolean' || next.error ||
          (next.places != null && !Array.isArray(next.places))) throw new Error();
      if (revision.current === request) setConfig(next);
      return true;
    } catch {
      if (revision.current === request) setConfig({ enabled: false, gps: false, error: true });
      return false;
    } finally {
      if (revision.current === request) setLoading(false);
    }
  }, []);
  useEffect(() => { void reload(); return () => { revision.current++; }; }, [reload]);
  const { point, address } = readings;
  const nearby = point && config.places?.find(p => Math.hypot(
    (p.lat - point.lat) * 111320, (p.lon - point.lon) * 111320 * Math.cos(point.lat * Math.PI / 180)
  ) <= 80);
  const [result, setResult] = useState<{ point: typeof point; config: Config; text: string }>();
  const direct = nearby?.name || address;
  useEffect(() => {
    if (!point || direct || !config.enabled) return;
    const id = ++sequence;
    const mapped = mapPoint({ ...point, at: 0, coordinate: config.gps ? 'wgs84' : 'gcj02' });
    host.gwmAddressResult = (request, text, error) => {
      if (request === id) setResult({ point, config, text: error || text });
    };
    host.GwmNative!.resolveLocation(id, mapped.lon, mapped.lat);
    return () => { delete host.gwmAddressResult; };
  }, [point, config, direct]);
  const resolved = result && result.point === point && result.config === config ? result.text : undefined;
  const label = direct || (!point ? '暂无定位' : !config.enabled ? '未设置地址' :
    resolved === undefined ? '正在解析地址…' : resolved || '地址解析失败');
  return { label, homeLabel: homeAddress(label, nearby?.name), nearby, config, reload, loading };
}

export function AddressSettings({ readings, state, back }: {
  readings: Readings; state: ReturnType<typeof useVehicleAddress>; back: () => void;
}) {
  const { nearby, config } = state;
  const [name, setName] = useState(nearby?.name || '');
  const [key, setKey] = useState('');
  const [gps, setGps] = useState(config.gps);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { setGps(config.gps); setName(nearby?.name || ''); }, [config, nearby]);
  const places = config.places || [];
  const { point } = readings;
  async function finish(action: () => boolean | Promise<boolean>) {
    if (saving || !host.GwmNative) return;
    setSaving(true);
    setMessage('');
    try {
      if (await action() !== true) { setMessage('位置设置未保存，请重试'); return; }
      if (!await state.reload()) { setMessage('已保存，暂时无法重新读取设置'); return; }
      if (active.current) back();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '位置设置未保存，请重试');
    } finally { setSaving(false); }
  }
  function savePlace() {
    if (!point || !name.trim()) return;
    const updated = places.filter(p => p !== nearby);
    updated.unshift({ ...point, name: name.trim() });
    void finish(() => host.GwmNative!.saveLocationSettings('', config.gps, JSON.stringify(updated)));
  }
  function saveKey() {
    if ((!config.enabled || key.trim()) && !/^[A-Za-z0-9]{32}$/.test(key.trim())) {
      setMessage('请填写 32 位高德 Web 服务 Key'); return;
    }
    void finish(() => host.GwmNative!.saveLocationSettings(key.trim(), gps, JSON.stringify(places)));
  }
  useEffect(() => {
    const target = window as Window & { gwmBack?: () => boolean };
    const old = target.gwmBack;
    target.gwmBack = () => { back(); return true; };
    return () => { target.gwmBack = old; };
  }, [back]);
  return <div className="gwm-app gwm-address">
    <AppBar title="位置显示" leading={<button className="iconbtn" aria-label="返回" onClick={back}><Icon name="back" size={18} /></button>} />
    {state.loading ? <p role="status">正在读取位置设置…</p> : config.error ?
      <button className="btn secondary" onClick={() => void state.reload()}>暂时无法读取位置设置，点击重试</button> : <>
    <section className="card">
      <h2>当前位置</h2>
      <p>{readings.address || (config.enabled ? state.label : '可为常停地点设置本机名称')}</p>
      {point && <p>纬度 {point.lat.toFixed(5)}　经度 {point.lon.toFixed(5)}</p>}
      {point && <div className="gwm-place-row">
        <input aria-label="地点名称" value={name} placeholder="例如 家、公司" maxLength={20} onChange={e => setName(e.target.value)} />
        <button disabled={saving || !name.trim()} onClick={savePlace}>保存</button>
      </div>}
      <p>{point ? '车辆在此处 80 米内优先显示该名称。' : '读取车辆定位后可以保存地点。'}地点只保存在本机。</p>
      {places.map((place,i) => <div className="gwm-place-row" key={i}>
        <span>{place.name}</span>
        <button disabled={saving} onClick={() => finish(() => host.GwmNative!.saveLocationSettings('', config.gps, JSON.stringify(places.filter(p => p !== place))))}>删除</button>
      </div>)}
    </section>
    <section className="card">
      <h2>高德地址解析</h2>
      <p>开启后，未命名且车辆未上报地址的位置会将坐标发送给高德，查询街道和门牌。Key 在本机加密保存。</p>
      <input type="password" value={key} autoComplete="off" aria-label="高德 Web 服务 Key" placeholder={config.enabled ? '已配置，留空保留原 Key' : '高德 Web 服务 Key'} onChange={e => setKey(e.target.value)} />
      <label>车辆坐标系<select value={gps ? 'gps' : 'gcj'} onChange={e => setGps(e.target.value === 'gps')}>
        <option value="gcj">高德 GCJ-02</option><option value="gps">GPS WGS-84</option>
      </select></label>
      <p>地址偏移时可尝试切换坐标系。</p>
      <button className="btn accent" disabled={saving} onClick={saveKey}>{saving ? '正在保存…' : config.enabled ? '保存设置' : '保存并启用高德'}</button>
      {config.enabled && <button className="btn secondary" disabled={saving} onClick={() => finish(() => host.GwmNative!.disableAmap())}>关闭并移除 Key</button>}
    </section>
    </>}
    {message && <p role="alert">{message}</p>}
  </div>;
}
