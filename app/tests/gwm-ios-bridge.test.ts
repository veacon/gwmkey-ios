import test from 'node:test';
import assert from 'node:assert/strict';
import { createGwmIosNativeBridge, isGwmIosNativeWindow, type GwmIosPluginTransport } from '../src/features/vehicle/gwmIosBridge.ts';

type CloudCb = (e: { type: 'cloud'; action: string; ok: boolean; data?: unknown; error?: string; code?: string }) => void;
type BleCb = (s: Record<string, unknown>) => void;

function setup(options?: { failCloud?: boolean }) {
  const calls: { method: string; args?: unknown[] }[] = [];
  let cloudCb: CloudCb | undefined;
  let bleCb: BleCb | undefined;
  const received: Record<string, unknown>[] = [];
  const rendered: unknown[] = [];
  const fakeWin: Record<string, unknown> = {
    __gwmNativeEvent: (e: unknown) => { received.push(e as Record<string, unknown>); },
    gwmRender: (p: unknown) => { rendered.push(p); },
  };
  const transport: GwmIosPluginTransport = {
    async call(method, args) {
      calls.push({ method, args });
      if (method === 'cloudStatus') return '{"loggedIn":true,"hasGApp":true,"reportedPackage":"com.gwm.supercar","reportedVersion":"2.2.5"}';
      if (options?.failCloud && method.startsWith('cloud')) throw new Error('网络断开');
      return 'ok';
    },
    addCloudListener(handler) { cloudCb = handler; },
    addBleListener(handler) { bleCb = handler; },
  };
  const bridge = createGwmIosNativeBridge({ transport, getWindow: () => fakeWin as never });
  return { bridge, calls, received, rendered, emitCloud: (e: Parameters<CloudCb>[0]) => cloudCb?.(e), emitBle: (s: Record<string, unknown>) => bleCb?.(s) };
}

const tick = () => new Promise(r => setTimeout(r, 10));

test('iOS bridge installs cloudStatus/session cache and reflects iOS spoofing params', async () => {
  const env = setup();
  await tick();
  const status = JSON.parse((env.bridge.native.cloudStatus as () => string)());
  assert.equal(status.loggedIn, true);
  assert.equal(status.reportedPackage, 'com.gwm.supercar');
  assert.equal(status.reportedVersion, '2.2.5');
  env.bridge.dispose();
});

test('iOS bridge forwards cloud methods to native and relays cloudEvent to __gwmNativeEvent once', async () => {
  const env = setup();
  const fn = env.bridge.native.cloudBleKeyOverview as (vin: string) => string;
  assert.equal(fn('LGXC76C40S0000001'), 'ok');
  await tick();
  assert.ok(env.calls.some(c => c.method === 'cloudBleKeyOverview' && c.args?.[0] === 'LGXC76C40S0000001'));
  // Simulate native completion event arriving from Swift cloudEvent listener.
  env.emitCloud({ type: 'cloud', action: 'bleKeyOverview', ok: true, data: { vin: 'LGXC76C40S0000001' } });
  assert.equal(env.received.length, 1);
  assert.equal(env.received[0].action, 'bleKeyOverview');
  assert.equal(env.received[0].ok, true);
  env.bridge.dispose();
});

test('iOS bridge reports native promise rejection and err: return as failed cloud events', async () => {
  const env = setup({ failCloud: true });
  (env.bridge.native.cloudVehicles as () => string)();
  await tick();
  assert.ok(env.received.some(e => e.action === 'vehicles' && e.ok === false));

  // Simulate Swift runCloud busy returning err:... string.
  const calls: string[] = [];
  const t: GwmIosPluginTransport = {
    call: async m => { calls.push(m); return m === 'cloudStatus' ? '{"loggedIn":false}' : 'err:云端请求进行中，请稍后重试'; },
    addCloudListener: () => {},
    addBleListener: () => {},
  };
  const errs: Record<string, unknown>[] = [];
  const w = { __gwmNativeEvent: (e: unknown) => errs.push(e as Record<string, unknown>) };
  const b = createGwmIosNativeBridge({ transport: t, getWindow: () => w as never });
  (b.native.cloudBleKeyConfig as (v: string) => string)('VIN');
  await tick();
  assert.ok(errs.some(e => e.action === 'bleKeyConfig' && e.ok === false && String(e.error).includes('云端请求进行中')));
  b.dispose();
});

test('iOS bridge never enables requestControl unless native snapshot keyAuthenticated is true', async () => {
  const env = setup();
  const requestControl = env.bridge.native.requestControl as (a: string) => boolean;
  const keyAuthenticated = env.bridge.native.keyAuthenticated as () => boolean;
  assert.equal(keyAuthenticated(), false);
  assert.equal(requestControl('unlock'), false);
  assert.equal(env.calls.some(c => c.method === 'requestControl'), false);

  env.emitBle({ keyAuthenticated: false, key: 'AUTHENTICATING', channelReady: true, link: 'NOTIFICATIONS_SUBSCRIBED' });
  assert.equal(requestControl('unlock'), false);

  env.emitBle({ keyAuthenticated: true, key: 'AUTHENTICATED', channelReady: true, link: 'NOTIFICATIONS_SUBSCRIBED' });
  assert.equal(keyAuthenticated(), true);
  assert.equal(requestControl('unlock'), true);
  await tick();
  assert.ok(env.calls.some(c => c.method === 'requestControl' && c.args?.[0] === 'unlock'));
  assert.ok(env.rendered.length >= 2);
  env.bridge.dispose();
});

test('iOS bridge cloudLogout clears cached session synchronously and detects iOS Capacitor host', async () => {
  const env = setup();
  await tick();
  (env.bridge.native.cloudLogout as () => string)();
  const after = JSON.parse((env.bridge.native.cloudStatus as () => string)());
  assert.equal(after.loggedIn, false);
  env.bridge.dispose();

  assert.equal(isGwmIosNativeWindow({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } }), true);
  assert.equal(isGwmIosNativeWindow({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' } }), false);
  assert.equal(isGwmIosNativeWindow({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'ios' } }), false);
  assert.equal(isGwmIosNativeWindow({}), false);
});
