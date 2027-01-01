import { totals, type Point, type Readings } from './gwmReadings';
import { useState } from 'react';
import { AppBar } from '../../ui/components';
import { Icon } from '../../ui/Icon';

export const sample = {
  range: 415, fuel: 42, percent: 70, km: 14102,
  updated: '12-27 12:53:07', status: '已闭锁', location: '',
};

// Demo odometer and fuel readings, starting Monday 2026-12-21 at midnight.
const week = [
  { km: 13916, fuel: 59.3 }, { km: 13942, fuel: 57 },
  { km: 13984, fuel: 53.2 }, { km: 13984, fuel: 53.2 },
  { km: 14002, fuel: 51.5 }, { km: 14037, fuel: 48.2 },
  { km: 14089, fuel: 43.3 }, sample,
];
const monthStart = { km: 13246 };
const daily = week.slice(1).map((r, i) => r.km - week[i].km);
const distance = sample.km - week[0].km;
const used = week[0].fuel - sample.fuel;
const refilled = week.slice(1).some((r, i) => r.fuel > week[i].fuel);
const average = distance > 0 && !refilled ? (100 * used / distance).toFixed(1) : '—';

export function FuelStats({ name, live, points }: { name: string; live?: Readings; points: Point[] }) {
  const observed = totals(points);
  const [day, setDay] = useState(live ? observed.today : 6);
  const series = live ? observed.daily.map(d => d.km) : daily;
  const chosen = observed.daily[day].date;
  const total = live ? live.km : sample.km;
  const max = Math.max(1, ...series.map(n => n ?? 0));
  return <div className="fuel-stats">
    <AppBar className="root-heading" title="统计" action={<small>{live ? '云端只读' : '示例数据'}</small>} />
    <p>{name} · {(live ?? sample).updated} 更新</p>
    <section className="fuel-summary card">
      <div><Icon name="fuel" size={20} />本周平均油耗</div>
      <strong>{live ? observed.average?.toFixed(1) ?? '—' : average}</strong> L/100 km
      <footer>本周耗油约 {live ? observed.used?.toFixed(1) ?? '—' : refilled ? '—' : used.toFixed(1)} L</footer>
    </section>
    <section className="fuel-fetch card" aria-label="获取信息">
      <div className="fuel-fetch-head"><Icon name="cache" size={18} />获取信息</div>
      <div><span>本次获取时间</span><b>{(live ?? sample).updated || '—'}</b></div>
      <div><span>获取油量</span><b>{(live ?? sample).fuel ?? '—'} L</b></div>
      <div><span>获取行驶总里程</span><b>{(live ?? sample).km != null ? Number((live ?? sample).km).toLocaleString('zh-CN') : '—'} km</b></div>
    </section>
    <section className="fuel-totals card">
      <div>本周行程<span><b>{live ? observed.km ?? '—' : distance}</b> km</span></div>
      <div>本月行驶<span><b>{live ? observed.month ?? '—' : sample.km - monthStart.km}</b> km</span></div>
      <div>行程总里程<span><b>{total?.toLocaleString('zh-CN') ?? '—'}</b> km</span></div>
    </section>
    <section className="fuel-week card">
      <header><b>本周行驶里程</b><span>{live ? chosen.getMonth()+1 : 12} 月 {live ? chosen.getDate() : 21 + day} 日 · {series[day] ?? '—'} km</span></header>
      <div className="fuel-bars">{series.map((km, i) =>
        <button type="button" key={i} aria-pressed={i === day} onClick={() => setDay(i)}>
          {km ?? '—'}<i style={{ height: km === null ? 0 : Math.max(3, km / max * 80) }} />周{'一二三四五六日'[i]}
        </button>)}</div>
    </section>
    <p>{live ? '仅统计本机读取时段，至少需两次不同时间的车况。加油会影响油耗估算。' : '油耗按油量差估算，期间加油会影响结果。'}</p>
  </div>;
}
