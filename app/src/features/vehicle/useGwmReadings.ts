import { useEffect, useState } from 'react';
import { gwmCloudVehicles, gwmVehicleStatus, onGwmCloudEvent } from '../account/gwmAccount';
import { parseReadings, type Point } from './gwmReadings';

type Vehicle = { vin: string; nickname?: string; modelName?: string; seriesName?: string };

function record(vin: string, at: number | null, km: number | null, fuel: number | null): Point[] {
  // No location, phone number or credentials in the local mileage history.
  const key = 'gwm.odometer.' + vin;
  let points: Point[] = [];
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(stored)) points = stored.filter(p => p && Number.isFinite(p.km) && p.at > Date.now() - 35*86400000);
    const last = points[points.length-1];
    if (at && km !== null && (!last || at > last.at) && at <= Date.now()) {
      if (last && km < last.km) points = [];
      points.push({ at, km, fuel });
      localStorage.setItem(key, JSON.stringify(points));
    }
  } catch { /* Live readings are usable even if history storage is unavailable. */ }
  return points;
}

export function useGwmReadings(logged: boolean) {
  const [cars, setCars] = useState<Vehicle[]>([]);
  const [vin, setVin] = useState('');
  const [readings, setReadings] = useState(() => parseReadings({}));
  const [points, setPoints] = useState<Point[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!logged) return;
    let alive = true;
    const off = onGwmCloudEvent(event => {
      if (!alive || event.action !== (vin ? 'vehicleStatus' : 'vehicles')) return;
      setBusy(false);
      if (!event.ok) {
        setError('读取失败，请重试或重新登录' + (event.code ? ' · ' + event.code : ''));
        return;
      }
      if (!vin) {
        const list: Vehicle[] = Array.isArray(event.data) ? event.data.filter(v => /^[A-Z0-9]{17}$/.test(v?.vin)) : [];
        setCars(list);
        if (list.length === 1) setVin(list[0].vin);
        if (!list.length) setError('当前账号没有可读取的车辆');
        return;
      }
      const raw = event.data as Record<string, unknown> | undefined;
      if (raw?.vin !== vin) { setError('返回的车辆不匹配'); return; }
      const next = parseReadings(raw);
      setReadings(next);
      setPoints(record(vin, next.at, next.km, next.fuel));
    });
    // Defer until after React's initial mount / cleanup cycle.
    const timer = setTimeout(() => {
      setBusy(true);
      setError('');
      const result = vin ? gwmVehicleStatus(vin) : gwmCloudVehicles();
      if (result !== 'ok') { setBusy(false); setError('读取失败，请稍后重试'); }
    }, 0);
    return () => { alive = false; clearTimeout(timer); off(); };
  }, [logged, vin, revision]);
  function choose(next: string) {
    if (busy || next === vin) return;
    setReadings(parseReadings({}));
    setPoints([]);
    setVin(next);
  }
  return { cars, vin, readings, points, busy, error, choose, refresh: () => setRevision(n => n+1) };
}
