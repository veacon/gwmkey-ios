import Capacitor
import Foundation
import UIKit

@objc(GwmIosBridgePlugin)
final class GwmIosBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "GwmIosBridge"
    let jsName = "GwmIosBridge"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "invoke", returnType: CAPPluginReturnPromise),
    ]

    private let gateway = GwmCloudGateway.shared
    private lazy var ble = GwmIosBle()
    private let cloudQueue = DispatchQueue(label: "com.leapmore.gwm.cloud", qos: .userInitiated)
    private let busyLock = NSLock()
    private var cloudBusy = false

    override func load() {
        DispatchQueue.main.async {
            self.ble.onChange = { [weak self] snapshot in
                self?.notifyListeners("bleState", data: snapshot)
            }
        }
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func appDidBecomeActive() {
        ble.sync()
    }

    private func emitCloud(action: String, ok: Bool, data: Any?, error: String?, code: String?) {
        var payload: [String: Any] = ["type": "cloud", "action": action, "ok": ok]
        if ok { payload["data"] = data ?? NSNull() }
        if let e = error { payload["error"] = e }
        if let c = code { payload["code"] = c }
        DispatchQueue.main.async { self.notifyListeners("cloudEvent", data: payload) }
    }

    private func runCloud(_ action: String, _ task: @escaping () throws -> Any) -> String {
        busyLock.lock()
        if cloudBusy {
            busyLock.unlock()
            return "err:云端请求进行中，请稍后重试"
        }
        cloudBusy = true
        busyLock.unlock()
        cloudQueue.async {
            defer {
                self.busyLock.lock()
                self.cloudBusy = false
                self.busyLock.unlock()
            }
            do {
                let data = try task()
                self.emitCloud(action: action, ok: true, data: data, error: nil, code: nil)
            } catch let e as GwmCloudException {
                self.emitCloud(action: action, ok: false, data: nil, error: e.message, code: e.code)
            } catch {
                self.emitCloud(action: action, ok: false, data: nil, error: error.localizedDescription, code: nil)
            }
        }
        return "ok"
    }

    private func strArg(_ call: CAPPluginCall, _ index: Int) -> String {
        guard let args = call.getArray("args") as? [Any], index < args.count, !(args[index] is NSNull) else { return "" }
        return String(describing: args[index])
    }

    private func intArg(_ call: CAPPluginCall, _ index: Int) -> Int {
        guard let args = call.getArray("args") as? [Any], index < args.count else { return 0 }
        if let n = args[index] as? NSNumber { return n.intValue }
        return Int(String(describing: args[index])) ?? 0
    }

    @objc func invoke(_ call: CAPPluginCall) {
        let method = call.getString("method") ?? ""
        switch method {
        case "cloudStatus":
            call.resolve(["result": gateway.statusJson()])
            return
        case "keyAuthenticated":
            call.resolve(["result": ble.keyAuthenticated()])
            return
        case "bleSnapshotJson":
            call.resolve(["result": GwmCrypto.jsonString(ble.snapshot())])
            return
        case "scan":
            ble.scan(); call.resolve(["result": "ok"]); return
        case "stopScan":
            ble.stopScan(); call.resolve(["result": "ok"]); return
        case "connect":
            ble.connect(id: intArg(call, 0)); call.resolve(["result": "ok"]); return
        case "disconnect":
            ble.disconnect(); call.resolve(["result": "ok"]); return
        case "sync":
            ble.sync(); call.resolve(["result": "ok"]); return
        case "keySendProbe":
            ble.sendProbe(); call.resolve(["result": "ok"]); return
        case "keyClearMaterial":
            ble.clearKeyMaterial(); call.resolve(["result": "ok"]); return
        case "keyRetryChannel":
            ble.retryChannel(); call.resolve(["result": "ok"]); return
        case "keySendFrame":
            let ok = ble.sendCustomFrame(intArg(call, 0), strArg(call, 1))
            call.resolve(["result": ok]); return
        case "keyImportMaterial":
            let res = ble.importKeyMaterial(strArg(call, 0), strArg(call, 1))
            call.resolve(["result": res]); return
        case "requestControl":
            let ok = ble.requestControl(strArg(call, 0))
            call.resolve(["result": ok]); return
        case "cloudLogout", "logout":
            let statusStr = cloudQueue.sync { () -> String in
                self.gateway.logout()
                return self.gateway.statusJson()
            }
            emitCloud(action: "logout", ok: true, data: gateway.statusDict(), error: nil, code: nil)
            call.resolve(["result": statusStr]); return
        default:
            break
        }

        // Cloud methods mirror GwmBleBridge.java action names and return strings.
        let result: String
        switch method {
        case "cloudSendSms":
            let phone = strArg(call, 0)
            result = runCloud("sendSms") { try GwmCloudGateway.shared.sendSms(phone) }
        case "cloudLoginSms":
            let p = strArg(call, 0), c = strArg(call, 1)
            result = runCloud("loginSms") { try GwmCloudGateway.shared.loginSms(p, c) }
        case "cloudLoginPwd":
            let p = strArg(call, 0), pw = strArg(call, 1)
            result = runCloud("loginPwd") { try GwmCloudGateway.shared.loginPwd(p, pw) }
        case "cloudRefresh":
            result = runCloud("refresh") { try GwmCloudGateway.shared.refresh() }
        case "cloudImportTokens":
            let t = strArg(call, 0)
            result = runCloud("importTokens") { try GwmCloudGateway.shared.importTokens(t) }
        case "cloudVehicles":
            result = runCloud("vehicles") { try GwmCloudGateway.shared.readVehicle("") }
        case "cloudBleKeyStatus":
            let v = strArg(call, 0)
            result = runCloud("bleKeyStatus") { try GwmCloudGateway.shared.bleKeyShareStatus(v) }
        case "cloudBleKeyConfig":
            let v = strArg(call, 0)
            result = runCloud("bleKeyConfig") { try GwmCloudGateway.shared.bleKeyConfig(v) }
        case "cloudBleKeyBind":
            let v = strArg(call, 0), k = strArg(call, 1)
            result = runCloud("bleKeyBind") { try GwmCloudGateway.shared.bleKeyBind(v, k) }
        case "cloudBleKeyDownloadStatus":
            let v = strArg(call, 0), k = strArg(call, 1)
            result = runCloud("bleKeyDownloadStatus") { try GwmCloudGateway.shared.bleKeyDownloadStatus(v, k) }
        case "cloudBleKeyProvision":
            let v = strArg(call, 0), k = strArg(call, 1)
            result = runCloud("bleKeyProvision") { try GwmCloudGateway.shared.bleKeyProvision(v, k) }
        case "cloudBleKeyOverview":
            let v = strArg(call, 0)
            result = runCloud("bleKeyOverview") { try GwmCloudGateway.shared.bleKeyOverview(v) }
        case "cloudBleKeyRevoke":
            let v = strArg(call, 0)
            result = runCloud("bleKeyRevoke") { try GwmCloudGateway.shared.bleKeyRevoke(v) }
        case "cloudBleKeyShareLookup":
            let v = strArg(call, 0), p = strArg(call, 1)
            result = runCloud("bleKeyShareLookup") { try GwmCloudGateway.shared.bleKeyShareLookup(v, p) }
        case "cloudBleKeyShareAdd":
            let v = strArg(call, 0), p = strArg(call, 1), f = strArg(call, 2)
            result = runCloud("bleKeyShareAdd") { try GwmCloudGateway.shared.bleKeyShareAdd(v, p, f) }
        case "cloudBleKeyShareOperation":
            let v = strArg(call, 0), o = strArg(call, 1), i = strArg(call, 2)
            result = runCloud("bleKeyShareOperation") { try GwmCloudGateway.shared.bleKeyShareOperation(v, o, i) }
        case "cloudSetSecurityToken":
            let t = strArg(call, 0)
            result = runCloud("setSecurityToken") { try GwmCloudGateway.shared.setSecurityToken(t) }
        case "cloudDigitalKeyList":
            let v = strArg(call, 0)
            result = runCloud("digitalKeyList") { try GwmCloudGateway.shared.digitalKeyList(v) }
        case "cloudVehicleStatus":
            let v = strArg(call, 0).uppercased()
            guard v.count == 17 else { result = "err:车辆编号无效"; call.resolve(["result": result]); return }
            result = runCloud("vehicleStatus") { try GwmCloudGateway.shared.readVehicle(v) }
        default:
            result = "err:iOS 原生桥不支持的方法 " + method
        }
        call.resolve(["result": result])
    }
}
