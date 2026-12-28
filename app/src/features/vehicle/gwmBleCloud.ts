// GWM cloud Bluetooth key configuration bridge.
// Pure TypeScript controller (no React/Capacitor imports) so parameter validation, switch semantics
// and response normalization are unit-testable with node --test. Uses serial requests because the
// native MainActivity cloud runner executes one cloud task at a time.
import { onGwmCloudEvent, type GwmCloudEvent } from '../account/gwmAccount.ts';

export type BleCloudConfig = {
  vin?: string;
  controlStatus: number | null;
  inductionStatus: number | null;
  keylessPermission: number | null;
  startTime: number | null;
  endTime: number | null;
};

export type BleCloudKey = {
  keyId: string;
  keyTail: string;
  keyType?: number | string | null;
  statusInServer?: number | null;
  endTime?: number | null;
  [field: string]: unknown;
};

export type BleShareItem = {
  shareId: string;
  mobileMasked: string;
  userId: string;
  shareStatus: number | null;
  control: boolean;
  induction: boolean;
  keyless: boolean;
  remote: boolean;
  gps: boolean;
  startTime: number | null;
  endTime: number | null;
  keyTail: string;
  // Original numeric switch values needed when sending CarShareOperationBean back.
};

export type BleOverview = {
  vin: string;
  hasSecurityToken: boolean;
  config: BleCloudConfig | null;
  configError?: string;
  configErrorCode?: string;
  keys: BleCloudKey[];
  keysError?: string;
  keysErrorCode?: string;
  keysHint?: string;
  isOwner?: boolean;
  suggestedKeyId: string;
  incomingShares: BleShareItem[];
  incomingError?: string;
  outgoingShares: BleShareItem[];
  outgoingError?: string;
  fetchedAt: number;
};

export type BleStep = { id: string; label: string; ok: boolean; message: string };
export type BleProvisionResult = {
  ok: boolean;
  vin: string;
  keyTail: string;
  steps: BleStep[];
  config: BleCloudConfig | null;
  at: number;
};

export type ShareFlagsInput = {
  bluetoothControl: boolean;
  bluetoothInduction: boolean;
  keylessEntry: boolean;
  remoteControl: boolean;
  gps: boolean;
  days: number; // <= 0 means 10 years ("permanent"-like span; official UI uses a concrete endTime)
};

export type BleCloudState = {
  busy: string | null;
  error: string | null;
  message: string | null;
  overview: BleOverview | null;
  provision: BleProvisionResult | null;
  hasSecurityToken: boolean;
  lastLookup: { phoneMasked: string; userId: string; found: boolean } | null;
};

/** Native @JavascriptInterface surface used by this module. */
export type BleCloudBridge = Record<string, ((...args: never[]) => string) | undefined>;

type Transport = {
  call(name: string, args: unknown[]): string;
  subscribe(handler: (event: GwmCloudEvent) => void): () => void;
};

const EXPECTED_VIN = /^[A-Z0-9]{17}$/;
const EXPECTED_PHONE = /^1[0-9]{10}$/;

export function validVin(vin: string): boolean { return EXPECTED_VIN.test((vin || '').trim().toUpperCase()); }
export function validPhone(phone: string): boolean { return EXPECTED_PHONE.test((phone || '').trim()); }

/** Official switch semantics: 0 = enabled, 1 = disabled; anything else is honestly unknown. */
export function flagText(value: number | null | undefined): string {
  if (value === 0) return '开启';
  if (value === 1) return '关闭';
  return '未知';
}

export function flagTone(value: number | null | undefined): string {
  if (value === 0) return 'green';
  if (value === 1) return '';
  return 'warn';
}

export function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Date(ms).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '—';
  }
}

export function buildShareFlags(input: ShareFlagsInput, now = Date.now()): Record<string, unknown> {
  const start = now;
  const days = input.days > 0 ? Math.min(3650, Math.floor(input.days)) : 3650;
  return {
    bluetoothControl: !!input.bluetoothControl,
    bluetoothInduction: !!input.bluetoothInduction,
    keylessEntry: !!input.keylessEntry,
    remoteControl: !!input.remoteControl,
    gps: !!input.gps,
    startTime: start,
    endTime: start + days * 24 * 3600 * 1000,
  };
}

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function strOf(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function parseConfig(raw: unknown): BleCloudConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return {
    controlStatus: numOrNull(r.controlStatus),
    inductionStatus: numOrNull(r.inductionStatus),
    keylessPermission: numOrNull(r.keylessPermission),
    startTime: numOrNull(r.startTime),
    endTime: numOrNull(r.endTime),
  };
}

function parseShares(raw: unknown): BleShareItem[] {
  if (!Array.isArray(raw)) return [];
  const out: BleShareItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    out.push({
      shareId: strOf(r.shareId),
      mobileMasked: strOf(r.mobileMasked),
      userId: strOf(r.userId),
      shareStatus: numOrNull(r.shareStatus),
      control: r.control === true,
      induction: r.induction === true,
      keyless: r.keyless === true,
      remote: r.remote === true,
      gps: r.gps === true,
      startTime: numOrNull(r.startTime),
      endTime: numOrNull(r.endTime),
      keyTail: strOf(r.keyTail),
    });
  }
  return out;
}

function overviewError(message: string): string {
  if (/\b551110\b/.test(message)) return '数字钥匙服务暂时异常，已保留其他结果，可点下方「仅重试钥匙编号查询」。';
  if (/\b551222\b/.test(message)) return '该车辆暂未查到蓝牙钥匙配置，请先在官方 App 确认蓝牙钥匙已激活。';
  if (/\b551107\b/.test(message)) return '当前账号不是车主，无权限查看本车数字钥匙列表。';
  if (/\b607005\b/.test(message)) return '被分享账号查询蓝牙配置签名受限，已自动重试；不影响下发。';
  if (/\b309013\b/.test(message)) return '收到的分享记录暂不可用，不代表没有分享。';
  if (/\b309004\b/.test(message)) return '非车主账号无操作权限。';
  return message;
}

export function normalizeOverview(raw: unknown): BleOverview {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const keys: BleCloudKey[] = [];
  if (Array.isArray(r.keys)) {
    for (const k of r.keys) {
      if (!k || typeof k !== 'object') continue;
      const item = { ...(k as Record<string, unknown>) } as BleCloudKey;
      item.keyId = strOf(item.keyId).trim();
      if (!item.keyId || keys.some(k => k.keyId === item.keyId)) continue;
      item.keyTail = strOf(item.keyTail) || (item.keyId ? item.keyId.slice(-4) : '');
      keys.push(item);
    }
  }
  const keysErrorRaw = strOf(r.keysError);
  const configErrorRaw = strOf(r.configError);
  return {
    vin: strOf(r.vin),
    hasSecurityToken: r.hasSecurityToken === true,
    config: parseConfig(r.config),
    ...(configErrorRaw ? { configError: overviewError(configErrorRaw) } : {}),
    ...(configErrorRaw ? { configErrorCode: errorCode(configErrorRaw) } : {}),
    keys,
    ...(keysErrorRaw ? { keysError: overviewError(keysErrorRaw) } : {}),
    ...(keysErrorRaw ? { keysErrorCode: errorCode(keysErrorRaw) } : {}),
    ...(r.keysHint ? { keysHint: strOf(r.keysHint) } : {}),
    ...(typeof r.isOwner === 'boolean' ? { isOwner: r.isOwner } : {}),
    suggestedKeyId: keys.find(k => k.keyId === r.suggestedKeyId)?.keyId ?? '',
    incomingShares: parseShares(r.incomingShares),
    ...(r.incomingError ? { incomingError: strOf(r.incomingError) } : {}),
    outgoingShares: parseShares(r.outgoingShares),
    ...(r.outgoingError ? { outgoingError: strOf(r.outgoingError) } : {}),
    fetchedAt: numOrNull(r.fetchedAt) ?? Date.now(),
  };
}

/** Extract a leading numeric server code like 551110 / 551222 / 607005 from an error string. */
function errorCode(message: string): string {
  const m = /\b(\d{6})\b/.exec(message);
  return m ? m[1] : '';
}

export function normalizeProvision(raw: unknown): BleProvisionResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const steps: BleStep[] = [];
  if (Array.isArray(r.steps)) {
    for (const s of r.steps) {
      if (!s || typeof s !== 'object') continue;
      const item = s as Record<string, unknown>;
      steps.push({ id: strOf(item.id), label: strOf(item.label), ok: item.ok === true, message: strOf(item.message) });
    }
  }
  return {
    ok: r.ok === true,
    vin: strOf(r.vin),
    keyTail: strOf(r.keyTail),
    steps,
    config: parseConfig(r.config),
    at: numOrNull(r.at) ?? Date.now(),
  };
}

const ACTION_NAMES: Record<string, string> = {
  digitalKeyList: '刷新钥匙编号',
  bleKeyOverview: '读取蓝牙配置',
  bleKeyProvision: '一键下发蓝牙配置',
  bleKeyBind: '下发钥匙编号',
  bleKeyDownloadStatus: '同步钥匙下载状态',
  bleKeyRevoke: '注销蓝牙钥匙',
  bleKeyShareLookup: '查询手机号账号',
  bleKeyShareAdd: '下发蓝牙分享权限',
  bleKeyShareOperation: '变更分享配置',
  setSecurityToken: '保存安全验证 token',
};

function defaultTransport(): Transport {
  return {
    call(name, args) {
      const bridge = (typeof window !== 'undefined' ? (window as unknown as { GwmNative?: Record<string, unknown> }).GwmNative : undefined);
      const fn = bridge?.[name];
      if (typeof fn !== 'function') return `err:原生桥 ${name} 不可用`;
      try { return String(fn.apply(bridge, args as never[])); } catch (e) { return 'err:' + (e instanceof Error ? e.message : String(e)); }
    },
    subscribe(handler) {
      if (typeof window === 'undefined') return () => {};
      return onGwmCloudEvent(handler);
    },
  };
}

export class GwmBleCloudController {
  private listeners = new Set<() => void>();
  private state: BleCloudState = {
    busy: null, error: null, message: null, overview: null, provision: null,
    hasSecurityToken: false, lastLookup: null,
  };
  private queue: Promise<unknown> = Promise.resolve();
  private readonly transport: Transport;
  private readonly timeoutMs: number;

  constructor(transport?: Transport, timeoutMs = 40_000) {
    this.transport = transport ?? defaultTransport();
    this.timeoutMs = timeoutMs;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): BleCloudState => this.state;

  private patch(part: Partial<BleCloudState>) {
    this.state = { ...this.state, ...part };
    for (const listener of this.listeners) listener();
  }

  private invoke(action: string, method: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        if (error) reject(error);
        else resolve(value);
      };
      const off = this.transport.subscribe(event => {
        if (event.action !== action) return;
        if (event.ok) finish(null, event.data);
        else finish(new Error((event.error || '云端请求失败') + (event.code ? `（${event.code}）` : '')));
      });
      const timer = setTimeout(() => finish(new Error(`${ACTION_NAMES[action] || action}超时，请检查网络后重试`)), this.timeoutMs);
      const immediate = this.transport.call(method, args);
      if (immediate !== 'ok') {
        const message = immediate.startsWith('err:') ? immediate.slice(4) : immediate;
        // Busy from a non-queued caller: fail fast and let UI retry.
        finish(new Error(message || '原生桥调用失败'));
      }
    });
  }

  /** Serialize cloud calls so we never collide with MainActivity's single-flight cloudBusy lock. */
  private enqueue<T>(label: string, work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      this.patch({ busy: label, error: null, message: null });
      try {
        const result = await work();
        this.patch({ busy: null });
        return result;
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        this.patch({ busy: null, error: text });
        throw e;
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private clearLocalSessionState() {
    this.patch({ overview: null, provision: null, hasSecurityToken: false, lastLookup: null });
  }

  onLoggedOut() {
    this.clearLocalSessionState();
  }

  refreshOverview(vin: string): Promise<BleOverview> {
    const v = vin.trim().toUpperCase();
    return this.enqueue(ACTION_NAMES.bleKeyOverview, async () => {
      if (!validVin(v)) throw new Error('请先选择有效的 17 位 VIN 车辆');
      const raw = await this.invoke('bleKeyOverview', 'cloudBleKeyOverview', [v]);
      const overview = normalizeOverview(raw);
      this.patch({ overview, hasSecurityToken: overview.hasSecurityToken });
      return overview;
    });
  }

  retryKeyList(vin: string): Promise<void> {
    const v = vin.trim().toUpperCase();
    return this.enqueue(ACTION_NAMES.digitalKeyList, async () => {
      const current = this.state.overview;
      if (!validVin(v) || current?.vin !== v) throw new Error('车辆已切换，请刷新配置');
      try {
        const raw = await this.invoke('digitalKeyList', 'cloudDigitalKeyList', [v]) as { items?: unknown };
        if (current !== this.state.overview) return;
        if (!Array.isArray(raw?.items)) throw new Error('未收到有效的数字钥匙列表');
        const { keys } = normalizeOverview({ keys: raw.items });
        this.patch({ overview: { ...current, keys, keysError: undefined, keysErrorCode: undefined, suggestedKeyId: '' } });
      } catch (error) {
        if (current !== this.state.overview) return;
        const message = overviewError(error instanceof Error ? error.message : '钥匙列表暂时不可用');
        this.patch({ overview: { ...current, keysError: message, keysErrorCode: errorCode(error instanceof Error ? error.message : '') } });
        throw new Error(message);
      }
    });
  }

  provision(vin: string, keyId: string): Promise<BleProvisionResult> {
    const v = vin.trim().toUpperCase();
    const k = keyId.trim();
    return this.enqueue(ACTION_NAMES.bleKeyProvision, async () => {
      if (!validVin(v)) throw new Error('请先选择有效的 17 位 VIN 车辆');
      if (!k) throw new Error('请选择或输入钥匙编号 keyId（可先从数字钥匙列表读取）');
      const raw = await this.invoke('bleKeyProvision', 'cloudBleKeyProvision', [v, k]);
      const provision = normalizeProvision(raw);
      this.patch({ provision, message: provision.ok ? '蓝牙配置已全部下发并回读成功' : '部分步骤未成功，请查看下方步骤详情' });
      try {
        const overviewRaw = await this.invoke('bleKeyOverview', 'cloudBleKeyOverview', [v]);
        const overview = normalizeOverview(overviewRaw);
        this.patch({ overview, hasSecurityToken: overview.hasSecurityToken });
      } catch { /* overview refresh is best-effort; provision result already shown */ }
      return provision;
    });
  }

  bindKey(vin: string, keyId: string) {
    return this.simpleWrite(ACTION_NAMES.bleKeyBind, 'cloudBleKeyBind', [vin.trim().toUpperCase(), keyId.trim()], '钥匙编号已下发到车辆云端', vin);
  }

  downloadStatus(vin: string, keyId: string) {
    return this.simpleWrite(ACTION_NAMES.bleKeyDownloadStatus, 'cloudBleKeyDownloadStatus', [vin.trim().toUpperCase(), keyId.trim()], '钥匙下载状态已同步', vin);
  }

  revokeKey(vin: string) {
    return this.simpleWrite(ACTION_NAMES.bleKeyRevoke, 'cloudBleKeyRevoke', [vin.trim().toUpperCase()], '已请求注销本车蓝牙钥匙', vin);
  }

  lookupUser(vin: string, phone: string) {
    const v = vin.trim().toUpperCase();
    const p = phone.trim();
    return this.enqueue(ACTION_NAMES.bleKeyShareLookup, async () => {
      if (!validVin(v)) throw new Error('请先选择车辆');
      if (!validPhone(p)) throw new Error('请输入 11 位手机号');
      const raw = await this.invoke('bleKeyShareLookup', 'cloudBleKeyShareLookup', [v, p]);
      const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const lastLookup = { phoneMasked: strOf(r.phoneMasked), userId: strOf(r.userId), found: r.found === true };
      this.patch({ lastLookup, message: lastLookup.found ? `已找到账号 ${lastLookup.phoneMasked}` : '未查到该手机号对应的 GWM 账号' });
      return lastLookup;
    });
  }

  shareAdd(vin: string, phone: string, flags: Record<string, unknown>) {
    const v = vin.trim().toUpperCase();
    const p = phone.trim();
    if (!validPhone(p)) {
      this.patch({ error: '请输入 11 位有效手机号' });
      return Promise.reject(new Error('手机号格式错误'));
    }
    return this.simpleWrite(ACTION_NAMES.bleKeyShareAdd, 'cloudBleKeyShareAdd', [v, p, JSON.stringify(flags)], `已向 ${p.slice(0, 3)}****${p.slice(7)} 下发蓝牙配置`, v);
  }

  shareOperation(vin: string, operation: string, item: BleShareItem & { mobileNo?: string }) {
    const v = vin.trim().toUpperCase();
    // Backend requires mobileNo or userId + shareId; pass through non-sensitive item fields only.
    const payload = JSON.stringify({
      shareId: item.shareId,
      userId: item.userId,
      mobileNo: item.mobileNo || '',
      startTime: item.startTime || Date.now(),
      endTime: item.endTime || Date.now() + 30 * 86400000,
      control: item.control,
      induction: item.induction,
      keyless: item.keyless,
      remote: item.remote,
      gps: item.gps,
    });
    const label = operation === 'cancel' ? '蓝牙权限已收回' : operation === 'modify' ? '蓝牙权限已修改' : '分享操作已提交';
    return this.simpleWrite(ACTION_NAMES.bleKeyShareOperation, 'cloudBleKeyShareOperation', [v, operation, payload], label, v);
  }

  setSecurityToken(token: string) {
    return this.enqueue(ACTION_NAMES.setSecurityToken, async () => {
      const raw = await this.invoke('setSecurityToken', 'cloudSetSecurityToken', [token]);
      const has = !!(raw && typeof raw === 'object' && (raw as { hasSecurityToken?: boolean }).hasSecurityToken);
      this.patch({
        hasSecurityToken: has,
        message: has ? 'securityToken 已加密保存（仅本机会话用于签名头）' : '已清除 securityToken',
        ...(this.state.overview ? { overview: { ...this.state.overview, hasSecurityToken: has } } : {}),
      });
      return has;
    });
  }

  private simpleWrite(label: string, method: string, args: unknown[], successText: string, vin: string): Promise<unknown> {
    return this.enqueue(label, async () => {
      if (!validVin(vin)) throw new Error('请先选择有效的车辆');
      const action = method === 'cloudBleKeyBind' ? 'bleKeyBind'
        : method === 'cloudBleKeyDownloadStatus' ? 'bleKeyDownloadStatus'
          : method === 'cloudBleKeyRevoke' ? 'bleKeyRevoke'
            : method === 'cloudBleKeyShareAdd' ? 'bleKeyShareAdd' : 'bleKeyShareOperation';
      const data = await this.invoke(action, method, args);
      this.patch({ message: successText });
      try {
        const overviewRaw = await this.invoke('bleKeyOverview', 'cloudBleKeyOverview', [vin.trim().toUpperCase()]);
        const overview = normalizeOverview(overviewRaw);
        this.patch({ overview, hasSecurityToken: overview.hasSecurityToken });
      } catch { /* refresh best effort */ }
      return data;
    });
  }
}

export const bleCloud = new GwmBleCloudController();
