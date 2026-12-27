/**
 * iOS Capacitor bridge adapter: exposes window.GwmNative (the interface the GWM web pages already
 * use on Android) backed by the native Swift GwmIosBridge plugin.
 *
 * Swift pushes cloud results via the `cloudEvent` listener -> window.__gwmNativeEvent and BLE
 * snapshots via `bleState` -> window.gwmRender({ble}). All native actions remain real: this file
 * never fabricates login state, key authentication or vehicle answers.
 */
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

type CloudEventPayload = {
  type: 'cloud'; action: string; ok: boolean; data?: unknown; error?: string; code?: string;
};

type BleStatePayload = {
  keyAuthenticated?: boolean; key?: string; keyDetail?: string; [key: string]: unknown;
};

export type GwmIosPluginTransport = {
  call(method: string, args?: unknown[]): Promise<unknown>;
  addCloudListener(handler: (event: CloudEventPayload) => void): Promise<PluginListenerHandle> | void;
  addBleListener(handler: (snapshot: BleStatePayload) => void): Promise<PluginListenerHandle> | void;
};

type BridgeDeps = {
  transport: GwmIosPluginTransport;
  getWindow: () => (Window & {
    GwmNative?: Record<string, unknown>;
    __gwmNativeEvent?: (event: unknown) => void;
    gwmRender?: (payload: unknown) => void;
  }) | undefined;
};

const CLOUD_ACTIONS: Record<string, string> = {
  cloudSendSms: 'sendSms', cloudLoginSms: 'loginSms', cloudLoginPwd: 'loginPwd',
  cloudRefresh: 'refresh', cloudImportTokens: 'importTokens', cloudVehicles: 'vehicles',
  cloudBleKeyStatus: 'bleKeyStatus', cloudBleKeyConfig: 'bleKeyConfig', cloudBleKeyBind: 'bleKeyBind',
  cloudBleKeyDownloadStatus: 'bleKeyDownloadStatus', cloudBleKeyProvision: 'bleKeyProvision',
  cloudBleKeyOverview: 'bleKeyOverview', cloudBleKeyRevoke: 'bleKeyRevoke',
  cloudBleKeyShareLookup: 'bleKeyShareLookup', cloudBleKeyShareAdd: 'bleKeyShareAdd',
  cloudBleKeyShareOperation: 'bleKeyShareOperation', cloudSetSecurityToken: 'setSecurityToken',
  cloudDigitalKeyList: 'digitalKeyList', cloudVehicleStatus: 'vehicleStatus',
};

export function createGwmIosNativeBridge(deps: BridgeDeps): { native: Record<string, unknown>; dispose: () => void } {
  let sessionCache = '{"loggedIn":false,"hasGApp":false}';
  let sessionCacheObject: Record<string, unknown> = { loggedIn: false, hasGApp: false };
  let lastBle: BleStatePayload = {};
  let disposed = false;

  const refreshSessionCache = () => {
    void deps.transport.call('cloudStatus').then(res => {
      if (typeof res === 'string') {
        sessionCache = res;
        try { sessionCacheObject = JSON.parse(res) as Record<string, unknown>; } catch { /* keep previous */ }
      }
    }).catch(() => { /* keep last known cache */ });
  };

  const emitCloud = (event: CloudEventPayload) => {
    const win = deps.getWindow();
    if (win && typeof win.__gwmNativeEvent === 'function') {
      try { win.__gwmNativeEvent(event); } catch { /* UI handler error must not break bridge */ }
    }
  };

  // If Swift itself emitted cloudEvent, forward to the page; also refresh session cache on completion.
  void Promise.resolve(deps.transport.addCloudListener(event => {
    if (!event || typeof event !== 'object' || !event.action) return;
    emitCloud(event);
    refreshSessionCache();
  }));

  void Promise.resolve(deps.transport.addBleListener(snapshot => {
    if (!snapshot || typeof snapshot !== 'object') return;
    lastBle = snapshot;
    const win = deps.getWindow();
    if (win && typeof win.gwmRender === 'function') {
      try { win.gwmRender({ ble: snapshot }); } catch { /* ignore */ }
    }
  }));

  const callAsync = (method: string, args: unknown[], fallbackAction?: string) => {
    deps.transport.call(method, args).catch(err => {
      if (fallbackAction) {
        emitCloud({ type: 'cloud', action: fallbackAction, ok: false, error: String(err ?? 'iOS 原生桥调用失败') });
      }
    });
  };

  const native: Record<string, unknown> = {
    // Synchronous status read from the last native-pushed/refreshed cache.
    cloudStatus: (): string => { refreshSessionCache(); return sessionCache; },
    cloudLogout: (): string => {
      sessionCacheObject = { loggedIn: false, hasGApp: false, hasBeanTech: false, hasAuto: false, hasSecurityToken: false };
      sessionCache = JSON.stringify(sessionCacheObject);
      void deps.transport.call('cloudLogout', []).then(res => {
        if (typeof res === 'string') { sessionCache = res; refreshSessionCache(); }
      }).catch(() => { refreshSessionCache(); });
      return sessionCache;
    },

    // BLE synchronous helpers backed by cached native snapshot.
    keyAuthenticated: (): boolean => lastBle.keyAuthenticated === true || lastBle.key === 'AUTHENTICATED',
    bleSnapshotJson: (): string => { try { return JSON.stringify(lastBle); } catch { return '{}'; } },
    keyImportMaterial: (authHex: string, sessionHex: string): string => {
      callAsync('keyImportMaterial', [String(authHex ?? ''), String(sessionHex ?? '')]);
      return 'ok';
    },

    // No-op native settings helpers (UI handles unsupported location/theme features gracefully).
    locationSettingsJson: (): string => '{"enabled":false,"gps":true,"places":[]}',
    saveLocationSettings: (): boolean => false,
    disableAmap: (): boolean => false,
    resolveLocation: (_id: number, _lon: number, _lat: number): void => {},
    selectVehicle: (_revision: string, _index: number): void => {},
    setTheme: (_theme: string): void => {},
    setAutoConnect: (_enabled: boolean): void => {},
    setReconnect: (_enabled: boolean): void => {},
    clearCache: (): void => {},
    clearDiagnostics: (): void => {},
  };

  // Simple void methods forwarded to native.
  for (const method of ['scan', 'stopScan', 'disconnect', 'sync', 'keySendProbe', 'keyClearMaterial', 'keyRetryChannel']) {
    native[method] = (...args: unknown[]) => { callAsync(method, args); };
  }
  native.connect = (id: unknown) => { callAsync('connect', [Number(id) || 0]); };
  native.bluetoothSettings = () => { void 0; };
  native.appPermissions = () => { void 0; };
  native.locationSettings = () => { void 0; };

  // Synchronous-looking boolean actions: gate on latest real native keyAuthenticated state.
  native.requestControl = (action: string): boolean => {
    if (lastBle.keyAuthenticated !== true && lastBle.key !== 'AUTHENTICATED') return false;
    deps.transport.call('requestControl', [String(action ?? '')]).catch(() => { /* reported in native protocol log */ });
    return true;
  };
  native.keySendFrame = (msgId: number, hex: string): boolean => {
    if (lastBle.channelReady !== true) return false;
    deps.transport.call('keySendFrame', [Number(msgId) || 0, String(hex ?? '')]).catch(() => { /* ignore */ });
    return true;
  };

  // Cloud methods: forward to Swift, which emits window cloud events with matching `action`.
  for (const [method, action] of Object.entries(CLOUD_ACTIONS)) {
    native[method] = (...args: unknown[]) => {
      let settledAction = action;
      // Match synchronous pre-validation error strings returned by Swift runCloud.
      deps.transport.call(method, args).then(res => {
        if (typeof res === 'string' && res.startsWith('err:')) {
          emitCloud({ type: 'cloud', action: settledAction, ok: false, error: res.slice(4) });
          settledAction = '';
        }
      }).catch(err => {
        emitCloud({ type: 'cloud', action: settledAction, ok: false, error: String(err ?? '原生调用失败') });
      });
      return 'ok';
    };
  }

  refreshSessionCache();

  return {
    native,
    dispose: () => {
      disposed = true;
      void disposed;
      const win = deps.getWindow();
      if (win && win.GwmNative === native) delete win.GwmNative;
    },
  };
}

type CapacitorLike = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: Record<string, unknown>;
};

export function isGwmIosNativeWindow(win?: unknown): boolean {
  const w = (win ?? (typeof window !== 'undefined' ? window : undefined)) as
    (Record<string, unknown> & { Capacitor?: CapacitorLike }) | undefined;
  const cap = w?.Capacitor;
  return !!cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()
    && typeof cap.getPlatform === 'function' && cap.getPlatform() === 'ios';
}

let installed = false;

/** Install window.GwmNative for iOS Capacitor before GWM singletons initialize. Idempotent. */
export function installGwmIosBridge(): boolean {
  if (installed || typeof window === 'undefined') return installed;
  if (!isGwmIosNativeWindow(window)) return false;
  installed = true;

  const plugin = registerPlugin<{
    invoke(options: { method: string; args?: unknown[] }): Promise<Record<string, unknown>>;
    addListener(event: 'cloudEvent' | 'bleState', cb: (payload: unknown) => void): Promise<PluginListenerHandle>;
  }>('GwmIosBridge');

  const transport: GwmIosPluginTransport = {
    call: async (method, args = []) => {
      const out = await plugin.invoke({ method, args });
      return (out as { result?: unknown })?.result;
    },
    addCloudListener: (handler) => plugin.addListener('cloudEvent', payload => handler(payload as CloudEventPayload)),
    addBleListener: (handler) => plugin.addListener('bleState', payload => handler(payload as BleStatePayload)),
  };

  createGwmIosNativeBridge({ transport, getWindow: () => window });
  return true;
}

// Side effect on module evaluation so main.tsx's earliest import installs window.GwmNative
// before App / gwmKeySession singletons are constructed.
installGwmIosBridge();
