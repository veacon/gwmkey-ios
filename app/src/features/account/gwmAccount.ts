// GWM account bridge for the standalone Android host. The native side owns login and session
// storage; the web layer only renders state and forwards user actions through window.GwmNative.
export type GwmCloudSession = {
  phone?: string;
  deviceId?: string;
  userId?: string;
  beanId?: string;
  loggedIn?: boolean;
  hasGApp?: boolean;
  hasBeanTech?: boolean;
  hasAuto?: boolean;
  hasSecurityToken?: boolean;
  reportedPackage?: string;
  reportedVersion?: string;
};

export type GwmCloudEvent = {
  type: 'cloud';
  action: string;
  ok: boolean;
  data?: unknown;
  error?: string;
  code?: string;
};

type GwmCloudNative = {
  cloudStatus(): string;
  cloudSendSms(phone: string): string;
  cloudLoginSms(phone: string, code: string): string;
  cloudLoginPwd(phone: string, password: string): string;
  cloudImportTokens(text: string): string;
  cloudVehicles(): string;
  cloudVehicleStatus(vin: string): string;
  cloudLogout(): string;
};

function bridge(): GwmCloudNative | null {
  const candidate = (window as unknown as { GwmNative?: Partial<GwmCloudNative> }).GwmNative;
  return candidate && typeof candidate.cloudStatus === 'function' && typeof candidate.cloudSendSms === 'function'
    ? candidate as GwmCloudNative : null;
}

export function gwmCloudAvailable(): boolean {
  return bridge() !== null;
}

export function readGwmSession(): GwmCloudSession {
  const native = bridge();
  if (!native) return { loggedIn: false, hasGApp: false };
  try {
    return JSON.parse(native.cloudStatus()) as GwmCloudSession;
  } catch {
    return { loggedIn: false, hasGApp: false };
  }
}

export function gwmCloudSendSms(phone: string): string {
  return bridge()?.cloudSendSms(phone) ?? 'err:原生桥不可用';
}

export function gwmCloudLoginSms(phone: string, code: string): string {
  return bridge()?.cloudLoginSms(phone, code) ?? 'err:原生桥不可用';
}

export function gwmCloudLoginPwd(phone: string, password: string): string {
  return bridge()?.cloudLoginPwd(phone, password) ?? 'err:原生桥不可用';
}

export function gwmCloudImportTokens(text: string): string {
  return bridge()?.cloudImportTokens(text) ?? 'err:原生桥不可用';
}

export function gwmCloudVehicles(): string {
  return bridge()?.cloudVehicles() ?? 'err:原生桥不可用';
}

export function gwmCloudLogout(): GwmCloudSession {
  const native = bridge();
  if (!native) return { loggedIn: false, hasGApp: false };
  try {
    native.cloudLogout();
    return readGwmSession();
  } catch {
    return { loggedIn: false, hasGApp: false };
  }
}

/**
 * Native pushes {type:"cloud", action, ok, data|error} through window.__gwmNativeEvent.
 * Fan out to every subscriber so concurrent hooks (vehicle status + Bluetooth key cloud config)
 * never overwrite each other's listener.
 */
const cloudListeners = new Set<(event: GwmCloudEvent) => void>();
let cloudDispatcherInstalled = false;

function ensureCloudDispatcher() {
  if (cloudDispatcherInstalled || typeof window === 'undefined') return;
  cloudDispatcherInstalled = true;
  (window as unknown as { __gwmNativeEvent?: (raw: unknown) => void }).__gwmNativeEvent = raw => {
    if (!raw || typeof raw !== 'object') return;
    const event = raw as { type?: string; action?: string; ok?: boolean; data?: unknown; error?: string; code?: string };
    if (event.type !== 'cloud' || !event.action) return;
    for (const listener of Array.from(cloudListeners)) {
      try { listener(event as GwmCloudEvent); } catch { /* one listener must not break others */ }
    }
  };
}

export function onGwmCloudEvent(handler: (event: GwmCloudEvent) => void): () => void {
  cloudListeners.add(handler);
  ensureCloudDispatcher();
  return () => { cloudListeners.delete(handler); };
}

export function gwmVehicleStatus(vin: string): string {
  return bridge()?.cloudVehicleStatus(vin) ?? 'err:原生桥不可用';
}
