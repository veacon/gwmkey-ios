import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GwmBleCloudController, buildShareFlags, flagText, formatTime, normalizeOverview,
  normalizeProvision, validPhone, validVin,
} from '../src/features/vehicle/gwmBleCloud.ts';
import { onGwmCloudEvent } from '../src/features/account/gwmAccount.ts';

const VIN = 'LGWEF4A59MF123456';

test('551110/551222 keep shares separate and do not suggest another device’s key', () => {
  const ov = normalizeOverview({
    vin: VIN, configError: 'API 返回错误码 551222 未查询到相关数据',
    keysError: 'API 返回错误码 551110 服务异常，请稍后重试',
    keys: [{ keyId: '' }], keyCandidates: [{ keyId: 'recipient' }], suggestedKeyId: 'recipient',
    outgoingShares: [{ keyId: 'recipient', keyTail: '1234' }], incomingError: '309013',
  });
  assert.equal(ov.config, null);
  assert.match(ov.configError!, /蓝牙钥匙配置/);
  assert.equal(ov.configErrorCode, '551222');
  assert.match(ov.keysError!, /数字钥匙服务暂时异常/);
  assert.equal(ov.keysErrorCode, '551110');
  assert.equal(ov.incomingError, '309013');
  assert.equal(ov.outgoingShares[0].keyTail, '1234');
  assert.equal(ov.keys.length, 0);
  assert.equal(ov.suggestedKeyId, '');
  assert.ok(!JSON.stringify(ov).includes('recipient'));
});

test('valid key list stays usable independently of configuration status', () => {
  const ov = normalizeOverview({ vin: VIN, configError: '551222', keys: [
    { keyId: 'local-1234' }, { keyId: 'local-1234' },
  ], suggestedKeyId: 'local-1234' });
  assert.equal(ov.keys.length, 1);
  assert.equal(ov.suggestedKeyId, 'local-1234');
  assert.equal(ov.keysError, undefined);
});

test('official switch semantics: 0=enabled, 1=disabled, other=unknown', () => {
  assert.equal(flagText(0), '开启');
  assert.equal(flagText(1), '关闭');
  assert.equal(flagText(null), '未知');
  assert.equal(flagText(undefined), '未知');
  assert.equal(flagText(2), '未知');
});

test('VIN/phone validation and share flags mapping', () => {
  assert.ok(validVin(VIN));
  assert.ok(!validVin('SHORT'));
  assert.ok(validPhone('13800138000'));
  assert.ok(!validPhone('12345'));
  const f = buildShareFlags({ bluetoothControl: true, bluetoothInduction: false, keylessEntry: true, remoteControl: true, gps: false, days: 7 }, 1000000);
  assert.equal(f.bluetoothControl, true);
  assert.equal(f.keylessEntry, true);
  assert.equal(f.startTime, 1000000);
  assert.equal(Number(f.endTime) - Number(f.startTime), 7 * 86400000);
});

test('normalizeOverview and normalizeProvision tolerate partial payloads', () => {
  const ov = normalizeOverview({
    vin: VIN, hasSecurityToken: true,
    config: { controlStatus: 0, inductionStatus: 1, keylessPermission: 5, startTime: null, endTime: 1798350000000 },
    keys: [{ keyId: 'ABCDEF123456', keyType: 2 }, { keyId: '' }],
    suggestedKeyId: 'ABCDEF123456',
    outgoingShares: [{ shareId: 's1', mobileMasked: '138****8000', control: true, induction: false }],
  });
  assert.equal(ov.config?.controlStatus, 0);
  assert.equal(ov.config?.inductionStatus, 1);
  assert.equal(ov.config?.keylessPermission, 5);
  assert.equal(ov.keys[0].keyTail, '3456');
  assert.equal(ov.outgoingShares[0].control, true);
  assert.equal(ov.incomingShares.length, 0);
  assert.equal(typeof formatTime(1798350000000), 'string');

  const pr = normalizeProvision({ ok: false, vin: VIN, keyTail: '3456', steps: [{ id: 'a', label: 'A', ok: false, message: 'denied' }] });
  assert.equal(pr.ok, false);
  assert.equal(pr.steps[0].message, 'denied');
});

function fakeTransport(script: Record<string, { action: string; data?: unknown; ok?: boolean; error?: string }>) {
  const handlers = new Set<(e: unknown) => void>();
  const calls: { method: string; args: unknown[] }[] = [];
  return {
    calls,
    transport: {
      call(name: string, args: unknown[]) {
        calls.push({ method: name, args });
        const entry = script[name];
        if (entry) {
          setTimeout(() => {
            for (const h of Array.from(handlers)) h({ type: 'cloud', action: entry.action, ok: entry.ok ?? true, data: entry.data, error: entry.error });
          }, 2);
        }
        return 'ok';
      },
      subscribe(cb: (e: never) => void) {
        handlers.add(cb as (e: unknown) => void);
        return () => handlers.delete(cb as (e: unknown) => void);
      },
    },
  };
}

test('retry reads only the key list and preserves the unrelated configuration error and shares', async () => {
  const { calls, transport } = fakeTransport({
    cloudBleKeyOverview: { action: 'bleKeyOverview', data: {
      vin: VIN, keysError: '551110', configError: '551222', outgoingShares: [{ keyTail: '4321' }],
    } },
    cloudDigitalKeyList: { action: 'digitalKeyList', data: { items: [{ keyId: 'local-1234' }] } },
  });
  const controller = new GwmBleCloudController(transport);
  await controller.refreshOverview(VIN);
  await controller.retryKeyList(VIN);
  const ov = controller.getSnapshot().overview!;
  assert.equal(ov.keysError, undefined);
  assert.equal(ov.keysErrorCode, undefined);
  assert.match(ov.configError!, /蓝牙钥匙配置/);
  assert.equal(ov.configErrorCode, '551222');
  assert.equal(ov.keys[0].keyTail, '1234');
  assert.equal(ov.outgoingShares[0].keyTail, '4321');
  controller.onLoggedOut();
  await assert.rejects(controller.retryKeyList(VIN), /刷新配置/);
  assert.deepEqual(calls.map(c => c.method), ['cloudBleKeyOverview', 'cloudDigitalKeyList']);
});

test('controller serializes cloud calls and matches actions strictly', async () => {
  const { transport, calls } = fakeTransport({
    cloudBleKeyOverview: { action: 'bleKeyOverview', data: { vin: VIN, config: { controlStatus: 0 }, keys: [] } },
    cloudBleKeyProvision: { action: 'bleKeyProvision', data: { ok: true, vin: VIN, steps: [{ id: 's1', label: 'sync', ok: true, message: 'done' }] } },
  });
  const c = new GwmBleCloudController(transport, 2000);
  const p1 = c.refreshOverview(VIN);
  const p2 = c.provision(VIN, 'KEY123');
  const [ov, pr] = await Promise.all([p1, p2]);
  assert.equal(ov.config?.controlStatus, 0);
  assert.equal(pr.ok, true);
  assert.equal(c.getSnapshot().busy, null);
  assert.ok(calls.length >= 3); // overview + provision + auto re-read overview
});

test('controller rejects invalid input locally without calling cloud', async () => {
  const { transport, calls } = fakeTransport({});
  const c = new GwmBleCloudController(transport, 1000);
  await assert.rejects(c.refreshOverview('BAD'), /17 位 VIN/);
  await assert.rejects(c.provision(VIN, ''), /keyId/);
  assert.equal(calls.length, 0);
});

test('onGwmCloudEvent supports multiple subscribers without overwriting each other', () => {
  const listeners: ((raw: unknown) => void)[] = [];
  const fakeWindow = {
    set __gwmNativeEvent(fn: (raw: unknown) => void) { listeners.length = 0; listeners.push(fn); },
    get __gwmNativeEvent() { return listeners[0]; },
  };
  const prev = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = fakeWindow;
  try {
    let a = 0;
    let b = 0;
    const offA = onGwmCloudEvent(() => { a++; });
    const offB = onGwmCloudEvent(() => { b++; });
    listeners[0]({ type: 'cloud', action: 'bleKeyOverview', ok: true });
    assert.equal(a, 1);
    assert.equal(b, 1);
    offA();
    listeners[0]({ type: 'cloud', action: 'bleKeyOverview', ok: true });
    assert.equal(a, 1);
    assert.equal(b, 2);
    offB();
  } finally {
    if (prev === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prev;
  }
});
