package com.leapmore.app;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Capacitor bridge for the GWM eKey BLE profile (plugin name "GwmBluetoothKey").
 * Diagnostic-only bridge: scan / stopScan / connect / disconnect.
 * It deliberately exposes no frame-write or control-command method.
 */
@CapacitorPlugin(name = "GwmBluetoothKey", permissions = {
    @Permission(alias = "nearby", strings = { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }),
    @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION })
})
public final class GwmBluetoothKeyPlugin extends Plugin {
    private GwmBleTransport transport;

    @Override public void load() {
        transport = new GwmBleTransport(getContext());
        transportCallback = new GwmBleTransport.Callback() {
            @Override public void onState(String phase, String address, String message) {
                JSObject data = new JSObject();
                data.put("phase", phase);
                if (address != null) data.put("address", address);
                if (message != null) data.put("message", message);
                emit("state", data);
            }

            @Override public void onDevice(String address, String name, int rssi) {
                JSObject data = new JSObject();
                data.put("id", address);
                data.put("address", address);
                data.put("name", name);
                data.put("rssi", rssi);
                emit("device", data);
            }

        };
    }

    private GwmBleTransport.Callback transportCallback;

    @Override protected void handleOnDestroy() {
        if (transport != null) transport.close();
        super.handleOnDestroy();
    }

    private void emit(String event, JSObject data) {
        if (getActivity() == null) return;
        getActivity().runOnUiThread(() -> notifyListeners(event, data));
    }

    private String permissionAlias() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? "nearby" : "location";
    }

    private boolean hasRuntimePermissions() {
        Context context = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return context.checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        }
        return context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean bluetoothEnabled() {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager == null ? null : manager.getAdapter();
        return adapter != null && adapter.isEnabled();
    }

    // ------------------------------------------------------------------ methods

    @PluginMethod public void scan(PluginCall call) {
        if (transport == null || !transport.isSupported()) {
            call.reject("本机不支持 BLE");
            return;
        }
        if (!hasRuntimePermissions()) {
            requestPermissionForAlias(permissionAlias(), call, "scanPermissionResult");
            return;
        }
        doScan(call);
    }

    @PermissionCallback
    private void scanPermissionResult(PluginCall call) {
        if (call == null) return;
        if (!hasRuntimePermissions()) {
            call.reject("需要蓝牙扫描/连接权限");
            return;
        }
        doScan(call);
    }

    private void doScan(PluginCall call) {
        if (!bluetoothEnabled()) {
            call.reject("蓝牙未开启，请先打开系统蓝牙");
            return;
        }
        boolean started = transport.startScan(transportCallback);
        if (started) call.resolve();
        else call.reject("无法开始 BLE 扫描");
    }

    @PluginMethod public void stopScan(PluginCall call) {
        if (transport != null) transport.stopScan();
        call.resolve();
    }

    @PluginMethod public void connect(PluginCall call) {
        String address = call.getString("address");
        if (address == null || address.isEmpty()) {
            call.reject("缺少设备地址");
            return;
        }
        if (transport == null || !transport.isSupported()) {
            call.reject("本机不支持 BLE");
            return;
        }
        if (!hasRuntimePermissions()) {
            requestPermissionForAlias(permissionAlias(), call, "connectPermissionResult");
            return;
        }
        if (!bluetoothEnabled()) {
            call.reject("蓝牙未开启，请先打开系统蓝牙");
            return;
        }
        transport.connect(address, transportCallback);
        call.resolve();
    }

    @PermissionCallback
    private void connectPermissionResult(PluginCall call) {
        if (call == null) return;
        if (!hasRuntimePermissions()) {
            call.reject("需要蓝牙连接权限");
            return;
        }
        connect(call);
    }

    @PluginMethod public void disconnect(PluginCall call) {
        if (transport != null) transport.close();
        call.resolve();
    }

    @PluginMethod public void getState(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", transport != null && transport.isSupported());
        result.put("enabled", bluetoothEnabled());
        result.put("permission", String.valueOf(getPermissionState(permissionAlias())));
        call.resolve(result);
    }

}
