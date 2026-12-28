import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('iOS location waits for native storage, surfaces rejection and routes lookup IDs', async () => {
  const callbacks: unknown[][] = [];
  const win = { gwmAddressResult: (...args: unknown[]) => callbacks.push(args) };
  const mockKey = 'a'.repeat(32);
  const calls: [string, unknown[]][] = [];
  const { native } = createGwmIosNativeBridge({
    getWindow: () => win as never,
    transport: {
      addBleListener() {}, addCloudListener() {},
      async call(method, args = []) {
        calls.push([method, args]);
        if (method === 'locationSettingsJson') return '{"enabled":true,"gps":false,"places":[]}';
        if (method === 'saveLocationSettings') {
          if (!args[0]) throw new Error('钥匙串不可用');
          return true;
        }
        if (method === 'resolveLocation') {
          if (args[0] === 0) throw new Error('高德查询失败');
          return '测试街道';
        }
        return method === 'disableAmap';
      },
    },
  });
  const n = native as Record<string, (...args: unknown[]) => Promise<unknown>>;
  assert.equal(await n.saveLocationSettings(mockKey, false, '[]'), true);
  assert.deepEqual(calls.at(-1), ['saveLocationSettings', [mockKey, false, '[]']]);
  await assert.rejects(n.saveLocationSettings('', true, '[]'), /钥匙串不可用/);
  assert.deepEqual(JSON.parse(String(await n.locationSettingsJson())), { enabled: true, gps: false, places: [] });
  n.resolveLocation(12, 120.12, 30.5);
  assert.deepEqual(calls.at(-1), ['resolveLocation', [120.12, 30.5]]);
  n.resolveLocation(13, 0, 0);
  await tick();
  assert.deepEqual(callbacks, [[12, '测试街道'], [13, '', '高德查询失败']]);
  assert.equal(await n.disableAmap(), true);
});

test('stale key state, a PIN or a disconnected link cannot enable control', () => {
  const env = setup();
  for (const snapshot of [
    { key: 'AUTHENTICATED', keyAuthenticated: false, channelReady: true, link: 'NOTIFICATIONS_SUBSCRIBED' },
    { key: 'AUTHENTICATED', keyAuthenticated: true, channelReady: true, link: 'DISCONNECTED' },
    { key: 'WAITING_AUTHORIZATION', pairCode: '012345', channelReady: true, link: 'NOTIFICATIONS_SUBSCRIBED' },
  ]) {
    env.emitBle(snapshot);
    assert.equal((env.bridge.native.keyAuthenticated as () => boolean)(), false);
    assert.equal((env.bridge.native.requestControl as (v: string) => boolean)('unlock'), false);
  }
  assert.ok(!env.calls.some(c => c.method === 'requestControl'));
});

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

test('isGwmIosNativeWindow recognizes WKWebView before Capacitor script injection', async () => {
  const { isGwmIosNativeWindow } = await import('../src/features/vehicle/gwmIosBridge.ts');
  assert.equal(isGwmIosNativeWindow({
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' },
  }), true);
  assert.equal(isGwmIosNativeWindow({
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 9; emulator) AppleWebKit/537.36' },
  }), false);
  assert.equal(isGwmIosNativeWindow({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
  }), true);
});

test('createRetryingIosTransport queues calls and listeners until native bridge becomes ready', async () => {
  const { createRetryingIosTransport } = await import('../src/features/vehicle/gwmIosBridge.ts');
  let ready = false;
  const calls: string[] = [];
  let cloudAttached = 0;
  const plugin = {
    invoke: async ({ method }: { method: string }) => {
      calls.push(method);
      return { result: method === 'cloudStatus' ? '{"loggedIn":true}' : 'ok' };
    },
    addListener: async (event: string) => {
      if (event === 'cloudEvent') cloudAttached++;
      return { remove: async () => {} } as never;
    },
  };
  const transport = createRetryingIosTransport(plugin, () => ready, { intervalMs: 10, timeoutMs: 2000 });
  transport.addCloudListener(() => {});
  transport.addBleListener(() => {});
  const pending = transport.call('cloudStatus');
  // Bridge not ready yet: must not have invoked native method yet.
  assert.deepEqual(calls, []);
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(calls, []);
  ready = true;
  const res = await pending;
  assert.equal(res, '{"loggedIn":true}');
  await new Promise(r => setTimeout(r, 80));
  assert.ok(cloudAttached >= 1);
  assert.ok(calls.includes('sync'));
});

test('installGwmIosBridge ACTUALLY assigns window.GwmNative with cloud methods (regression)', async () => {
  const { installGwmIosBridge } = await import('../src/features/vehicle/gwmIosBridge.ts');
  const fakeWindow: Record<string, unknown> = {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' },
  };
  const ok = installGwmIosBridge(fakeWindow);
  assert.equal(ok, true);
  const gwmNative = fakeWindow.GwmNative as Record<string, unknown> | undefined;
  assert.ok(gwmNative, 'window.GwmNative must be assigned');
  assert.equal(typeof gwmNative!.cloudStatus, 'function');
  assert.equal(typeof gwmNative!.cloudSendSms, 'function');
  assert.equal(typeof gwmNative!.cloudBleKeyOverview, 'function');
  assert.equal(fakeWindow.__gwmIosBridgeInstalled, true);
});

test('dark theme GWM styles use theme text tokens not hardcoded #17222e on containers', () => {
  // Static guard against regressing dark-mode text contrast in GWM styles.
  // CSS file check runs via readFileSync so it works on Node without DOM.
  const css = fs.readFileSync(new URL('../src/features/vehicle/gwmHome.css', import.meta.url), 'utf8');
  assert.ok(!css.includes('.gwm-app {\n  position: relative;\n  min-height: var(--app-height, 100vh);\n  box-sizing: border-box;\n  color: #17222e;'), 'gwm-app must not force light-theme text color');
  assert.ok(!css.includes('.gwm-key-screen { background: #f4f6f8; }'), 'gwm-key-screen must follow theme background');
});

test('GWM swipe back gesture supports edge and middle right-swipes, rejects vertical scroll', async () => {
  const { isGwmSwipeBackGesture } = await import('../src/features/vehicle/gwmSwipeBack.ts');
  assert.equal(isGwmSwipeBackGesture({ startX: 5, startY: 200, endX: 90, endY: 212, durationMs: 240, active: true }), true);
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 280, endY: 312, durationMs: 300, active: true }), true);
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 245, endY: 305, durationMs: 180, active: true }), true);
  // Vertical scroll must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 120, startY: 500, endX: 165, endY: 260, durationMs: 300, active: true }), false);
  // Small horizontal drift while scrolling must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 195, endY: 340, durationMs: 300, active: true }), false);
  // Left swipe must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 200, startY: 300, endX: 40, endY: 300, durationMs: 250, active: true }), false);
});

test('GWM swipe back gesture supports edge and middle right-swipes, rejects vertical scroll', async () => {
  const { isGwmSwipeBackGesture } = await import('../src/features/vehicle/gwmSwipeBack.ts');
  assert.equal(isGwmSwipeBackGesture({ startX: 5, startY: 200, endX: 90, endY: 212, durationMs: 240, active: true }), true);
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 280, endY: 312, durationMs: 300, active: true }), true);
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 245, endY: 305, durationMs: 180, active: true }), true);
  // Vertical scroll must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 120, startY: 500, endX: 165, endY: 260, durationMs: 300, active: true }), false);
  // Small horizontal drift while scrolling must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 150, startY: 300, endX: 195, endY: 340, durationMs: 300, active: true }), false);
  // Left swipe must not trigger.
  assert.equal(isGwmSwipeBackGesture({ startX: 200, startY: 300, endX: 40, endY: 300, durationMs: 250, active: true }), false);
});
