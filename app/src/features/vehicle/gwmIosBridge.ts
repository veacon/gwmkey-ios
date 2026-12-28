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
    gwmAddressResult?: (id: number, address: string, error?: string) => void;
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

  // A login/logout/refresh result carries the fresh session dict in `data.session`.
  // Synchronously fold it into the cache BEFORE fanning out, so a synchronous
  // `cloudStatus()` / `readGwmSession()` right after the event sees the new state.
  const applyEventSession = (event: CloudEventPayload) => {
    const data = event?.data as { session?: Record<string, unknown> } | undefined;
    const s = data?.session;
    if (!s || typeof s !== 'object') return;
    sessionCacheObject = { ...sessionCacheObject, ...s };
    sessionCache = JSON.stringify(sessionCacheObject);
  };

  const emitCloud = (event: CloudEventPayload) => {
    applyEventSession(event);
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

  const authenticated = () => lastBle.keyAuthenticated === true && lastBle.key === 'AUTHENTICATED'
    && lastBle.channelReady === true && lastBle.link === 'NOTIFICATIONS_SUBSCRIBED';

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
    keyAuthenticated: authenticated,
    bleSnapshotJson: (): string => { try { return JSON.stringify(lastBle); } catch { return '{}'; } },
    keyImportMaterial: (authHex: string, sessionHex: string): string => {
      callAsync('keyImportMaterial', [String(authHex ?? ''), String(sessionHex ?? '')]);
      return 'ok';
    },
    exportLogs: (): Promise<unknown> => deps.transport.call('exportLogs', []),

    // Location/address settings are backed by native GwmIosLocation (keychain + Amap regeo).
    locationSettingsJson: () => deps.transport.call('locationSettingsJson'),
    saveLocationSettings: (key: string, gps: boolean, places: string) =>
      deps.transport.call('saveLocationSettings', [key, gps, places]),
    disableAmap: () => deps.transport.call('disableAmap'),
    resolveLocation: (id: number, lon: number, lat: number) => {
      void deps.transport.call('resolveLocation', [lon, lat]).then(value => {
        if (!disposed) deps.getWindow()?.gwmAddressResult?.(id, typeof value === 'string' ? value : '');
      }).catch(err => {
        if (!disposed) deps.getWindow()?.gwmAddressResult?.(id, '', err?.message || '高德查询失败');
      });
    },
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
  native.connect = (id: unknown, vin?: unknown) => { callAsync('connect', [Number(id) || 0, String(vin ?? '')]); };
  native.keyAutoConnect = (vin?: unknown) => { callAsync('keyAutoConnect', [String(vin ?? '')]); };
  native.keyAutoReconnect = () => { callAsync('keyAutoReconnect', []); };
  native.bluetoothSettings = () => { void 0; };
  native.appPermissions = () => { void 0; };
  native.locationSettings = () => { void 0; };

  // Synchronous-looking boolean actions: gate on latest real native keyAuthenticated state.
  native.requestControl = (action: string): boolean => {
    if (!authenticated()) return false;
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
    (Record<string, unknown> & { Capacitor?: CapacitorLike; navigator?: { userAgent?: string; maxTouchPoints?: number } }) | undefined;
  const cap = w?.Capacitor;
  if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()
      && typeof cap.getPlatform === 'function' && cap.getPlatform() === 'ios') {
    return true;
  }
  // WKWebView timing: window.Capacitor may not be injected yet when JS modules evaluate.
  // Detect an iOS device by user agent so window.GwmNative is installed synchronously anyway.
  const ua = w?.navigator?.userAgent ?? '';
  if (/iPad|iPhone|iPod/i.test(ua) && !/Android/i.test(ua)) return true;
  if (/Macintosh/i.test(ua) && (w?.navigator?.maxTouchPoints ?? 0) > 1) return true;
  return false;
}

type GwmPluginProxy = {
  invoke(options: { method: string; args?: unknown[] }): Promise<Record<string, unknown>>;
  addListener(event: 'cloudEvent' | 'bleState', cb: (payload: unknown) => void): Promise<PluginListenerHandle>;
};

/**
 * Transport that tolerates Capacitor's native bridge script loading slightly later than the app bundle.
 * Calls wait for nativePromise to exist, and event listeners keep retrying until attached.
 */
export function createRetryingIosTransport(
  plugin: GwmPluginProxy,
  bridgeReady: () => boolean,
  options?: { intervalMs?: number; timeoutMs?: number },
): GwmIosPluginTransport {
  const intervalMs = options?.intervalMs ?? 50;
  const timeoutMs = options?.timeoutMs ?? 12_000;

  const waitReady = (): Promise<void> => new Promise((resolve, reject) => {
    if (bridgeReady()) { resolve(); return; }
    const started = Date.now();
    const timer = setInterval(() => {
      if (bridgeReady()) { clearInterval(timer); resolve(); return; }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('iOS 原生桥尚未就绪，请稍后重试'));
      }
    }, intervalMs);
  });

  const attachListener = (event: 'cloudEvent' | 'bleState', cb: (payload: unknown) => void, onAttached?: () => void) => {
    void (async () => {
      const deadline = Date.now() + timeoutMs * 2;
      while (Date.now() < deadline) {
        try {
          await waitReady();
          await plugin.addListener(event, cb);
          onAttached?.();
          return;
        } catch {
          await new Promise(r => setTimeout(r, Math.max(100, intervalMs * 2)));
        }
      }
    })();
  };

  return {
    call: async (method, args = []) => {
      await waitReady();
      const out = await plugin.invoke({ method, args });
      return (out as { result?: unknown })?.result;
    },
    addCloudListener: (handler) => {
      attachListener('cloudEvent', payload => handler(payload as CloudEventPayload));
    },
    addBleListener: (handler) => {
      attachListener('bleState', payload => handler(payload as BleStatePayload), () => {
        // Pull current snapshot from native as soon as listeners are attached.
        void plugin.invoke({ method: 'sync', args: [] }).catch(() => { /* next BLE change will push */ });
      });
    },
  };
}

let installed = false;

/** Install window.GwmNative for iOS Capacitor before GWM singletons initialize. Idempotent. */
export function installGwmIosBridge(winOverride?: unknown): boolean {
  if (installed && !winOverride) return true;
  const win = (winOverride ?? (typeof window !== 'undefined' ? window : undefined)) as
    (Window & { GwmNative?: Record<string, unknown>; __gwmIosBridgeInstalled?: boolean; __gwmNativeEvent?: (e: unknown) => void }) | undefined;
  if (!win || !isGwmIosNativeWindow(win)) return false;
  if (!winOverride) installed = true;

  try {
    const plugin = registerPlugin<GwmPluginProxy>('GwmIosBridge');
    const transport = createRetryingIosTransport(plugin, () => {
      const cap = (win as unknown as { Capacitor?: { nativePromise?: unknown } }).Capacitor;
      return !!cap && typeof cap.nativePromise === 'function';
    });
    const bridge = createGwmIosNativeBridge({ transport, getWindow: () => win });
    // Actually publish the bridge object onto window.GwmNative.
    win.GwmNative = bridge.native;
    win.__gwmIosBridgeInstalled = true;
    return typeof win.GwmNative.cloudStatus === 'function';
  } catch (err) {
    win.GwmNative = {
      cloudStatus: () => '{"loggedIn":false,"hasGApp":false}',
      cloudSendSms: () => {
        win.__gwmNativeEvent?.({ type: 'cloud', action: 'sendSms', ok: false, error: 'err:iOS 桥初始化异常：' + String(err) });
        return 'ok';
      },
    };
    win.__gwmIosBridgeInstalled = false;
    return true;
  }
}

// Side effect on module evaluation so main.tsx's earliest import installs window.GwmNative
// before App / gwmKeySession singletons are constructed.
installGwmIosBridge();

/** UI helper for log export button: opens native system share sheet to export .log file. */
export async function exportGwmLogs(): Promise<string> {
  const bridge = (typeof window !== 'undefined' ? (window as unknown as { GwmNative?: Record<string, unknown> }).GwmNative : undefined);
  if (typeof bridge?.exportLogs !== 'function') return '当前环境不支持日志导出';
  try {
    await (bridge.exportLogs as () => Promise<unknown>)();
    return '已打开分享面板：请存到「文件」或发到微信后给我 .log 文件';
  } catch (e) {
    return '导出失败：' + String(e ?? '未知错误');
  }
}
