import test from 'node:test';
import assert from 'node:assert/strict';
import { homeAddress, parseReadings, totals } from '../src/features/vehicle/gwmReadings.ts';

test('unknown, invalid and closed readings do not raise a warning', () => {
  for (const v of [null, undefined, '', '--', 'null', '-1', 255, 'bad', '1', 1]) {
    assert.deepEqual(parseReadings({lfWinPosnSts:v, skyLightSts:3}).windows, []);
  }
  assert.equal(parseReadings({}).fuel, null);
  assert.equal(parseReadings({}).status, '锁态未知');
});
test('individual windows and sunroof', () => {
  const r = parseReadings({lfWinPosnSts:0, rfWinPosnSts:2, lbWinPosnSts:'3', rbWinPosnSts:'4', skyLightSts:'1'});
  assert.deepEqual(r.windows, ['左前','右前','左后','右后','天窗']);
});
test('units, gauge, timestamp, lock and tires', () => {
  const r = parseReadings({ oilQty: 6, remainOil:'39,L', preMileage:'401,km', mileage:'14246,km', mainDrveDoorLockSts:'0', lfTirePressVal:'241,kPa', rbTireTempVal:'-4,℃', acquisitionTime:'1798350000' });
  assert.deepEqual([r.percent,r.fuel,r.range,r.km,r.status,r.tires[0].kpa,r.tires[3].temp,r.at], [75,39,401,14246,'已闭锁',241,-4,1798350000000]);
});
test('no fabricated distance, estimate only with sufficient readings and no observed refuel', () => {
  const now = new Date(2026,11,27,18);
  const a = {at:+now - 3600000, km:100, fuel:30};
  const b = {at:+now,km:150,fuel:25};
  assert.equal(totals([a],now).km,null);
  assert.equal(totals([a,b],now).average,10);
  assert.equal(totals([a,{...b,fuel:50}],now).average,null);
  assert.equal(totals([a,b],now).daily[6].km,50);
});

test('dashboard keeps the street detail and never shortens custom names', () => {
  assert.equal(homeAddress('示例省示例市示例区春风街道示例路18号星河花园B区'), '示例路18号星河花园B区');
  assert.equal(homeAddress('春风街道， 示例路18号'), '示例路18号');
  assert.equal(homeAddress('示例路18号'), '示例路18号');
  assert.equal(homeAddress('春风街道'), '春风街道');
  assert.equal(homeAddress('春风街道示例路', '春风街道办'), '春风街道办');
});
