type Raw = Record<string, unknown>;
const wheels = ['lf', 'rf', 'lb', 'rb'];
const names = ['左前', '右前', '左后', '右后'];

function number(raw: unknown, min = 0, max = 1e8): number | null {
  const part = String(raw ?? '').split(',')[0].trim();
  if (!/^-?\d+(\.\d+)?$/.test(part)) return null;
  const n = Number(part);
  return n >= min && n <= max ? n : null;
}

export function parseReadings(raw: Raw) {
  const windows: string[] = [];
  const tires = wheels.map((key, i) => {
    const pos = number(raw[key + 'WinPosnSts'], 0, 100);
    if (pos !== null && pos !== 1) windows.push(names[i]);
    return { pos: key, kpa: number(raw[key + 'TirePressVal'], 0, 800), temp: number(raw[key + 'TireTempVal'], -60, 150) };
  });
  const roof = number(raw.skyLightSts, 0, 100);
  if (roof !== null && roof !== 3) windows.push('天窗');
  const lock = number(raw.esclLockSts, 0, 1) ?? number(raw.mainDrveDoorLockSts, 0, 1);
  const gauge = number(raw.oilQty, 0, 8);
  const lat = number(raw.latitude ?? raw.lat, -90, 90);
  const lon = number(raw.longitude ?? raw.lon ?? raw.lng, -180, 180);
  const address = typeof raw.address === 'string' && !['--','null'].includes(raw.address) ? raw.address : '';
  const point = lat !== null && lon !== null && (lat || lon) ? { lat, lon } : null;
  const stamp = number(raw.acquisitionTime, 1e9, 1e13);
  const at = stamp && stamp < 1e11 ? stamp * 1000 : stamp;
  const d = at ? new Date(at) : null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const updated = d ? pad(d.getMonth()+1) + '-' + pad(d.getDate()) + ' ' + [d.getHours(),d.getMinutes(),d.getSeconds()].map(pad).join(':') : '时间未知';
  return { tires, windows, point, address, at, updated, status: lock === 0 ? '已闭锁' : lock === 1 ? '未闭锁' : '锁态未知',
    range: number(raw.preMileage), km: number(raw.mileage), fuel: number(raw.remainOil),
    percent: gauge === null ? null : Math.round(gauge * 100 / 8), average: number(raw.avgFuelConse, 0, 100) };
}
export type Readings = ReturnType<typeof parseReadings>;
export type Point = { at: number; km: number; fuel: number | null };

export function totals(points: Point[], now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const today = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - today);
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  const since = (date: Date) => points.filter(p => p.at >= +date && p.at <= +now);
  const distance = (rows: Point[]) => rows.length < 2 ? null : rows[rows.length-1].km - rows[0].km;
  const week = since(start);
  const km = distance(week);
  const filled = week.filter(p => p.fuel !== null);
  const validFuel = filled.length === week.length && filled.every((p,i) => !i || p.fuel! <= filled[i-1].fuel!);
  const used = km && validFuel ? week[0].fuel! - week[week.length-1].fuel! : null;
  const daily = Array.from({length: 7}, (_, i) => {
    const date = new Date(start);
    date.setDate(date.getDate()+i);
    const readings = week.filter(p => new Date(p.at).toDateString() === date.toDateString());
    return { date, km: distance(readings) };
  });
  return { km, month: distance(since(month)), used, average: km && used !== null ? used * 100 / km : null, daily, today };
}

// Only shorten the dashboard text. Preserve the full address for the detail view.
export function homeAddress(address: string, alias?: string): string {
  if (alias) return alias;
  const marker = address.indexOf('街道');
  if (marker < 0) return address;
  const detail = address.slice(marker + 2).replace(/^[\s,，、·-]+/, '').trim();
  return detail || address;
}
