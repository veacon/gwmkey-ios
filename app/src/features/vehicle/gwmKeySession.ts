// GWM BLE diagnostics only. A successful GATT link never authenticates a key.
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { UNKNOWN_GWM_VEHICLE, type GwmVehicleState } from './gwmPreviewState';

export type GwmPhase = 'idle' | 'scanning' | 'connecting' | 'connected' | 'error';
export type GwmDevice = { id: string; name: string; address: string; rssi?: number };
export type GwmLogEntry = {
  id: number; at: number; dir: 'info' | 'error'; title: string;
};
export type GwmProtocolLog = { at: number; dir: 'tx' | 'rx' | 'info' | 'error'; text: string };
export type GwmAnswerInfo = {
  answerSerial: number; answerId: number; stage: number; res: number; errCode: number;
  ok: boolean; text: string; hex: string; action?: number; result?: number; reason?: number; at: number;
};
export type GwmKeySnapshot = {
  mode: 'native' | 'unavailable';
  phase: GwmPhase;
  device: GwmDevice | null;
  devices: GwmDevice[];
  vehicle: GwmVehicleState;
  logs: GwmLogEntry[];
  error: string | null;
  keyState: string; // WAITING_AUTHORIZATION / AUTHENTICATING / AUTHENTICATED / AUTH_FAILED
  keyDetail: string;
  keyAuthenticated: boolean;
  channelReady: boolean;
  mtu: number;
  targetName: string;
  materialReady: boolean;
  pairCode?: string;
  pairCodeAt?: number;
  protocolLog: GwmProtocolLog[];
  lastAnswer: GwmAnswerInfo | null;
};

type NativePhase = 'scanning' | 'connecting' | 'connected' | 'idle' | 'error';

// Standalone Android WebView host: MainActivity exposes window.GwmNative and pushes state with
// window.gwmRender(payload). Keeping this adapter here lets the same LeapMore page work without Capacitor.
type WebGwmNative = {
  scan(): void;
  stopScan(): void;
  connect(id: number, vin?: string): void;
  disconnect(): void;
  sync(): void;
};
type WebBlePayload = {
  link?: string;
  detail?: string;
  targetName?: string;
  key?: string;
  keyDetail?: string;
  keyAuthenticated?: boolean;
  channelReady?: boolean;
  mtu?: number;
  materialReady?: boolean;
  pairCode?: string;
  pairCodeAt?: number;
  protocolLog?: GwmProtocolLog[];
  lastAnswer?: GwmAnswerInfo | null;
  devices?: { id: number; rssi?: number; name?: string; isGwm?: boolean }[];
};
function webNativeBridge(): WebGwmNative | null {
  const candidate = (window as unknown as { GwmNative?: Partial<WebGwmNative> }).GwmNative;
  return candidate && typeof candidate.scan === 'function' && typeof candidate.connect === 'function'
    ? candidate as WebGwmNative : null;
}
const WEB_LINK_TEXT: Record<string, string> = {
  PERMISSION_REQUIRED: '需要蓝牙权限后才能扫描附近设备。',
  BLUETOOTH_OFF: '请先打开系统蓝牙。',
  UNSUPPORTED: '此设备不支持 BLE 诊断。',
  LOCATION_OFF: '当前系统需要打开定位才能扫描 BLE。',
  SCANNER_UNAVAILABLE: '无法使用系统 BLE 扫描器。',
  SCAN_FAILED: 'BLE 扫描启动失败。',
  CONNECT_FAILED: 'GATT 诊断连接失败。',
  CONNECT_TIMEOUT: 'GATT 诊断连接超时。',
  LINK_LOST: 'GATT 诊断连接已断开。',
  BACKGROUND: '应用进入后台，BLE 诊断已暂停。',
};
type NativeGwmKeyPlugin = {
  scan(): Promise<void>;
  stopScan(): Promise<void>;
  connect(options: { address: string }): Promise<void>;
  disconnect(): Promise<void>;
  addListener(event: 'state', cb: (e: { phase: NativePhase; address?: string; message?: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'device', cb: (e: { id: string; name?: string; address: string; rssi?: number }) => void): Promise<PluginListenerHandle>;
};
const nativeKey = registerPlugin<NativeGwmKeyPlugin>('GwmBluetoothKey');

export class GwmKeySession {
  private listeners = new Set<() => void>();
  private logId = 1;
  private nativeBound = false;
  private web: WebGwmNative | null = null;
  private snapshot: GwmKeySnapshot;

  constructor() {
    const native = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('GwmBluetoothKey');
    const web = native ? null : webNativeBridge();
    this.snapshot = {
      mode: native || web ? 'native' : 'unavailable', phase: 'idle', device: null, devices: [],
      vehicle: UNKNOWN_GWM_VEHICLE, logs: [], error: null,
      keyState: 'WAITING_AUTHORIZATION', keyDetail: '未连接蓝牙钥匙', keyAuthenticated: false,
      channelReady: false, mtu: 23, targetName: '', materialReady: false, protocolLog: [], lastAnswer: null,
    };
    if (native) void this.bindNative();
    else if (web) this.bindWeb(web);
  }

  private bindWeb(web: WebGwmNative) {
    this.web = web;
    (window as unknown as { gwmRender?: (payload: unknown) => void }).gwmRender = payload => this.acceptWebPayload(payload);
    try { web.sync(); } catch { /* the host publishes again when the page finishes loading */ }
  }

  private acceptWebPayload(payload: unknown) {
    const ble = (payload as { ble?: WebBlePayload } | null)?.ble;
    if (!ble) return;
    const link = ble.link ?? '';
    const devices: GwmDevice[] = (ble.devices ?? []).map(item => ({
      id: String(item.id),
      name: item.name || `BLE 广播设备 #${item.id}`,
      address: String(item.id), rssi: item.rssi,
    }));
    const prev = this.snapshot;
    let phase: GwmPhase = prev.phase;
    let error: string | null = prev.error;
    let device = prev.device;
    let logItem: { dir: 'info' | 'error'; title: string } | null = null;
    let nextDevices = prev.devices;
    let targetName = ble.targetName || prev.targetName;

    if (link === 'SCANNING') {
      if (prev.phase !== 'scanning') logItem = { dir: 'info', title: '正在扫描附近 BLE 广播（GWM+VIN 尾号 为车钥匙广播）。' };
      phase = 'scanning'; error = null; nextDevices = devices;
    } else if (link === 'CONNECTING' || link === 'RECONNECTING') {
      if (prev.phase !== 'connecting') logItem = { dir: 'info', title: '正在建立蓝牙钥匙 GATT 连接。' };
      phase = 'connecting'; error = null;
    } else if (link === 'GATT_CONNECTED' || link === 'NOTIFICATIONS_SUBSCRIBED') {
      if (prev.phase !== 'connected') {
        logItem = { dir: 'info', title: 'GATT 链路已连接，正在建立 fff0/fff2 协议通道。' };
        device = prev.device ?? devices[0] ?? (targetName ? { id: targetName, name: targetName, address: '0' } : null);
      }
      phase = 'connected'; error = null;
    } else if (link && WEB_LINK_TEXT[link]) {
      const message = WEB_LINK_TEXT[link];
      if (prev.error !== message) logItem = { dir: 'error', title: message };
      phase = 'error'; error = message;
    } else if (link === 'DEVICE_FOUND') {
      phase = 'idle'; error = null; nextDevices = devices;
    } else if (link === 'SCAN_ENDED' || link === 'NO_DEVICES') {
      if (prev.phase === 'scanning') {
        logItem = { dir: 'info', title: devices.length ? '扫描结束。' : '扫描结束：附近没有发现 BLE 广播。' };
      }
      phase = 'idle'; error = null; nextDevices = devices;
    } else if (link === 'DISCONNECTED' || link === 'WAITING_SCAN') {
      if (prev.phase === 'connected') logItem = { dir: 'info', title: '蓝牙链路已断开。' };
      phase = 'idle'; error = null; device = null; targetName = '';
    }
    this.update({
      phase, devices: nextDevices, device, error, targetName,
      keyState: ble.key ?? (phase === 'connected' ? 'AUTHENTICATING' : 'WAITING_AUTHORIZATION'),
      keyDetail: ble.keyDetail ?? '',
      keyAuthenticated: ble.keyAuthenticated === true && ble.channelReady === true,
      channelReady: ble.channelReady === true,
      mtu: typeof ble.mtu === 'number' ? ble.mtu : 23,
      materialReady: ble.materialReady === true,
      pairCode: typeof ble.pairCode === 'string' ? ble.pairCode : '',
      pairCodeAt: typeof ble.pairCodeAt === 'number' ? ble.pairCodeAt : 0,
      protocolLog: Array.isArray(ble.protocolLog) ? ble.protocolLog : [],
      lastAnswer: ble.lastAnswer && typeof ble.lastAnswer === 'object' ? ble.lastAnswer : null,
    });
    if (logItem) this.log(logItem.dir, logItem.title);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  private update(patch: Partial<GwmKeySnapshot>) {
    const phase = patch.phase ?? this.snapshot.phase;
    const connected = phase === 'connected';
    const pairing = phase === 'connecting' || connected;
    const next = { ...this.snapshot, ...patch };
    this.snapshot = {
      ...next,
      vehicle: UNKNOWN_GWM_VEHICLE,
      keyAuthenticated: connected && (next.keyAuthenticated && next.keyState === 'AUTHENTICATED'),
      pairCode: pairing && !next.keyAuthenticated ? next.pairCode : '',
      pairCodeAt: pairing && !next.keyAuthenticated ? next.pairCodeAt : 0,
      keyState: connected ? next.keyState : 'WAITING_AUTHORIZATION',
      channelReady: connected && next.channelReady,
    };
    for (const listener of this.listeners) listener();
  }

  private log(dir: GwmLogEntry['dir'], title: string) {
    const item: GwmLogEntry = { id: this.logId++, at: Date.now(), dir, title };
    this.update({ logs: [item, ...this.snapshot.logs].slice(0, 48) });
  }

  private async bindNative() {
    if (this.nativeBound) return;
    this.nativeBound = true;
    try {
      await nativeKey.addListener('device', event => {
        const current = this.snapshot.devices.find(device => device.address === event.address);
        const next: GwmDevice = current
          ? { ...current, rssi: event.rssi }
          : { id: event.id || event.address, name: event.name || '未命名 BLE 设备', address: event.address, rssi: event.rssi };
        this.update({ devices: current
          ? this.snapshot.devices.map(device => device.address === event.address ? next : device)
          : [...this.snapshot.devices, next] });
      });
      await nativeKey.addListener('state', event => {
        const device = event.address
          ? this.snapshot.devices.find(item => item.address === event.address) ?? this.snapshot.device
          : this.snapshot.device;
        if (event.phase === 'scanning') this.update({ phase: 'scanning', error: null });
        else if (event.phase === 'connecting') this.update({ phase: 'connecting', device, error: null });
        else if (event.phase === 'connected') {
          this.update({ phase: 'connected', device, error: null });
          this.log('info', 'GATT 诊断链路已建立；车辆身份和钥匙会话仍未知。');
        } else if (event.phase === 'error') {
          const message = event.message || 'BLE 诊断失败';
          this.update({ phase: 'error', error: message });
          this.log('error', message);
        } else {
          this.update({ phase: 'idle', device: null });
          this.log('info', event.message || 'BLE 诊断链路已断开。');
        }
      });
    } catch {
      this.update({ mode: 'unavailable', error: '本机 BLE 诊断插件暂不可用。' });
    }
  }

  async scan() {
    if (this.snapshot.mode !== 'native') {
      this.update({ error: '当前环境不支持本机 BLE 诊断。' });
      return;
    }
    this.update({ phase: 'scanning', devices: [], error: null });
    this.log('info', '正在扫描附近 BLE 广播；扫描结果不代表已识别目标车辆。');
    try {
      if (this.web) this.web.scan();
      else await nativeKey.scan();
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'BLE 扫描失败';
      this.update({ phase: 'error', error: message });
      this.log('error', message);
    }
  }

  async stopScan() {
    if (this.snapshot.phase !== 'scanning' || this.snapshot.mode !== 'native') return;
    try {
      if (this.web) this.web.stopScan();
      else await nativeKey.stopScan();
    } catch { /* diagnostic stop is best effort */ }
    this.update({ phase: 'idle' });
    this.log('info', '扫描已停止。');
  }

  async connect(device: GwmDevice, vin?: string) {
    if (this.snapshot.mode !== 'native') return;
    this.update({ phase: 'connecting', device, error: null });
    this.log('info', '正在建立 BLE GATT 诊断连接。');
    try {
      if (this.web) {
        const webConnect = this.web.connect as (id: number, vin?: string) => void;
        webConnect(Number(device.address), vin);
      } else await nativeKey.connect({ address: device.address });
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'BLE 连接失败';
      this.update({ phase: 'error', error: message });
      this.log('error', message);
    }
  }

  async disconnect() {
    if (this.snapshot.mode === 'native') {
      try {
        if (this.web) this.web.disconnect();
        else await nativeKey.disconnect();
      } catch { /* diagnostic disconnect is best effort */ }
    }
    this.update({ phase: 'idle', device: null, targetName: '', keyAuthenticated: false, channelReady: false });
    this.log('info', '已断开蓝牙钥匙连接。');
  }

  clearLogs() {
    this.update({ logs: [] });
  }
}

export const gwmKeySession = new GwmKeySession();
