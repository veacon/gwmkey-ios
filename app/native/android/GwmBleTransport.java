package com.leapmore.app;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothStatusCodes;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.util.HashMap;
import java.util.UUID;

/**
 * Minimal BLE diagnostic transport: scans for advertisers, connects with LE transport,
 * discovers the app-side GATT profile and enables notifications for link diagnostics.
 *
 * <p>This is diagnostic-only. It does not write protocol frames and does not
 * authenticate a key, identify the vehicle, or read trusted vehicle status.</p>
 */
@SuppressLint("MissingPermission")
final class GwmBleTransport {
    interface Callback {
        void onState(String phase, String address, String message);
        void onDevice(String address, String name, int rssi);
    }

    private static final UUID SERVICE_UUID = UUID.fromString(GwmBleProtocol.SERVICE);
    private static final UUID NOTIFY_UUID = UUID.fromString(GwmBleProtocol.NOTIFY);
    private static final UUID CCCD_UUID = UUID.fromString(GwmBleProtocol.CCCD);
    private static final long SCAN_DURATION_MS = 15_000L;
    private static final long DEVICE_REPORT_INTERVAL_MS = 2_000L;

    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final HashMap<String, Long> lastReport = new HashMap<>();
    private final Runnable scanTimeout = () -> stopScan("扫描结束");

    private BluetoothLeScanner scanner;
    private ScanCallback scanCallback;
    private BluetoothGatt gatt;
    private Callback callback;
    private String address;
    private boolean scanning;
    private boolean servicesRequested;

    GwmBleTransport(Context context) {
        this.context = context.getApplicationContext();
    }

    private BluetoothAdapter adapter() {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        return manager == null ? null : manager.getAdapter();
    }

    boolean isSupported() {
        return adapter() != null && context.getPackageManager().hasSystemFeature("android.hardware.bluetooth_le");
    }

    // ------------------------------------------------------------------ scan

    boolean startScan(Callback cb) {
        if (scanning) stopScan(null);
        BluetoothAdapter adapter = adapter();
        if (adapter == null || !adapter.isEnabled()) return false;
        scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) return false;
        callback = cb;
        lastReport.clear();
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build();
        scanCallback = new ScanCallback() {
            @Override public void onScanResult(int resultType, ScanResult result) {
                reportDevice(result);
            }

            @Override public void onScanFailed(int errorCode) {
                main.post(() -> {
                    scanning = false;
                    main.removeCallbacks(scanTimeout);
                    if (callback != null) callback.onState("error", null, "BLE 扫描失败（errorCode=" + errorCode + "）");
                });
            }
        };
        try {
            scanner.startScan(null, settings, scanCallback);
        } catch (SecurityException denied) {
            return false;
        }
        scanning = true;
        main.removeCallbacks(scanTimeout);
        main.postDelayed(scanTimeout, SCAN_DURATION_MS);
        if (cb != null) cb.onState("scanning", null, "正在扫描 BLE 设备…");
        return true;
    }

    private void reportDevice(ScanResult result) {
        BluetoothDevice device = result.getDevice();
        if (device == null) return;
        final String addr = device.getAddress();
        long now = System.currentTimeMillis();
        Long last = lastReport.get(addr);
        if (last != null && now - last < DEVICE_REPORT_INTERVAL_MS) return;
        lastReport.put(addr, now);
        String name = null;
        try {
            name = device.getName();
        } catch (SecurityException ignored) { /* fall through to advertised name */ }
        if (name == null && result.getScanRecord() != null) name = result.getScanRecord().getDeviceName();
        if (name == null || name.trim().isEmpty()) return; // unnamed advertisers are not useful to the picker
        final String finalName = name.trim();
        final int rssi = result.getRssi();
        main.post(() -> {
            if (callback != null) callback.onDevice(addr, finalName, rssi);
        });
    }

    void stopScan(String message) {
        main.removeCallbacks(scanTimeout);
        if (!scanning) return;
        scanning = false;
        try {
            if (scanner != null && scanCallback != null) scanner.stopScan(scanCallback);
        } catch (SecurityException | IllegalStateException ignored) { /* adapter turned off */ }
        scanner = null;
        scanCallback = null;
        if (callback != null && message != null) callback.onState("idle", null, message);
    }

    void stopScan() {
        stopScan(null);
    }

    // ------------------------------------------------------------------ connect

    void connect(String targetAddress, Callback cb) {
        stopScan();
        callback = cb;
        address = targetAddress;
        main.post(() -> {
            BluetoothAdapter adapter = adapter();
            if (adapter == null || !adapter.isEnabled()) {
                if (cb != null) cb.onState("error", targetAddress, "蓝牙未开启");
                return;
            }
            closeGatt();
            servicesRequested = false;
            try {
                BluetoothDevice device = adapter.getRemoteDevice(targetAddress);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    gatt = device.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE);
                } else {
                    gatt = device.connectGatt(context, false, gattCallback);
                }
            } catch (IllegalArgumentException | SecurityException error) {
                gatt = null;
                if (cb != null) cb.onState("error", targetAddress, "无法连接该设备：" + error.getMessage());
                return;
            }
            if (gatt == null) {
                if (cb != null) cb.onState("error", targetAddress, "connectGatt 返回空");
            } else if (cb != null) {
                cb.onState("connecting", targetAddress, "正在建立 GATT 连接…");
            }
        });
    }

    private final BluetoothGattCallback gattCallback = new BluetoothGattCallback() {
        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                // 247 -> ATT MTU 247, 244 bytes of notification payload, 238 after our 6-byte header.
                // Some stacks never answer the MTU request; fall back to service discovery after 700 ms.
                g.requestMtu(247);
                main.postDelayed(() -> {
                    if (gatt == g && !servicesRequested) {
                        servicesRequested = true;
                        try { g.discoverServices(); } catch (SecurityException ignored) { /* permission revoked */ }
                    }
                }, 700);
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                final int lastStatus = status;
                main.post(() -> {
                    closeGatt();
                    if (callback != null) callback.onState("idle", address, "连接已断开" + (lastStatus == 0 ? "" : "（status=" + lastStatus + "）"));
                });
            } else if (status != BluetoothGatt.GATT_SUCCESS) {
                main.post(() -> {
                    if (callback != null) callback.onState("error", address, "GATT 错误 status=" + status);
                });
            }
        }

        @Override public void onMtuChanged(BluetoothGatt g, int mtu, int status) {
            if (servicesRequested) return;
            servicesRequested = true;
            g.discoverServices();
        }

        @Override public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                if (callback != null) callback.onState("error", address, "服务发现失败 status=" + status);
                return;
            }
            BluetoothGattService service = g.getService(SERVICE_UUID);
            if (service == null) {
                if (callback != null) callback.onState("error", address, "未找到服务 0000fff0");
                return;
            }
            BluetoothGattCharacteristic notifyCharacteristic = service.getCharacteristic(NOTIFY_UUID);
            if (notifyCharacteristic == null) {
                if (callback != null) callback.onState("error", address, "缺少通知特征 fff2");
                return;
            }
            boolean enabled;
            try {
                enabled = g.setCharacteristicNotification(notifyCharacteristic, true);
            } catch (SecurityException denied) {
                enabled = false;
            }
            BluetoothGattDescriptor cccd = notifyCharacteristic.getDescriptor(CCCD_UUID);
            if (!enabled || cccd == null) {
                main.post(() -> {
                    if (callback != null) callback.onState("error", address, "无法开启通知（CCCD 缺失或被拒绝）");
                });
                return;
            }
            boolean written;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                written = g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == BluetoothStatusCodes.SUCCESS;
            } else {
                //noinspection deprecation
                cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                written = g.writeDescriptor(cccd);
            }
            if (!written) {
                main.post(() -> {
                    if (callback != null) callback.onState("error", address, "写入 CCCD 失败");
                });
            }
        }

        @Override public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor descriptor, int status) {
            if (!CCCD_UUID.equals(descriptor.getUuid())) return;
            main.post(() -> {
                if (callback != null) {
                    if (status == BluetoothGatt.GATT_SUCCESS) callback.onState("connected", address, "GATT 已连接，通知通道已开启");
                    else callback.onState("error", address, "开启通知失败 status=" + status);
                }
            });
        }

    };

    // ------------------------------------------------------------------ close

    private void closeGatt() {
        servicesRequested = false;
        if (gatt != null) {
            try {
                gatt.disconnect();
            } catch (SecurityException ignored) { /* permission revoked mid-session */ }
            try {
                gatt.close();
            } catch (SecurityException ignored) { /* ditto */ }
            gatt = null;
        }
    }

    void close() {
        main.removeCallbacks(scanTimeout);
        if (scanning) {
            try {
                if (scanner != null && scanCallback != null) scanner.stopScan(scanCallback);
            } catch (SecurityException ignored) { /* ditto */ }
            scanning = false;
            scanner = null;
            scanCallback = null;
        }
        final BluetoothGatt current = gatt;
        main.post(() -> {
            if (current != null) {
                try {
                    current.disconnect();
                } catch (SecurityException ignored) { /* ditto */ }
            }
            closeGatt();
        });
        callback = null;
        address = null;
    }
}
