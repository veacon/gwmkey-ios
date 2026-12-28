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
    private let location = GwmIosLocation()
    private lazy var ble = GwmIosBle()
    private let cloudQueue = DispatchQueue(label: "com.leapmore.gwm.cloud", qos: .userInitiated)
    private let busyLock = NSLock()
    private var cloudBusy = false

    private let logLock = NSLock()
    private var logLines: [String] = []
    private var lastBleLogAt: Int64 = 0

    private func appendLog(_ line: String, atMs: Int64? = nil) {
        logLock.lock()
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss.SSS"
        let date = atMs.map { Date(timeIntervalSince1970: TimeInterval($0) / 1000.0) } ?? Date()
        logLines.append("[\(f.string(from: date))] " + line)
        while logLines.count > 500 { logLines.removeFirst() }
        logLock.unlock()
    }

    private func buildFullLogText() -> String {
        logLock.lock()
        let lines = logLines
        logLock.unlock()
        let dev = UIDevice.current
        let infoPlist = Bundle.main.infoDictionary ?? [:]
        let appVer = (infoPlist["CFBundleShortVersionString"] as? String) ?? ""
        let appBuild = (infoPlist["CFBundleVersion"] as? String) ?? ""
        let header = [
            "=== GWM Key iOS 诊断日志 ===",
            "App版本: \(appVer) (\(appBuild)) | Bundle: \(Bundle.main.bundleIdentifier ?? "") | 设备: \(dev.model) iOS \(dev.systemVersion)",
            "服务器伪装: \(GwmIosIdentity.bundleId) v\(GwmIosIdentity.version)(\(GwmIosIdentity.build)) UA=\(GwmIosIdentity.userAgent)",
            "时间: \(ISO8601DateFormatter().string(from: Date()))",
            "---------------- 以下为运行记录 ----------------",
        ].joined(separator: "\n")
        var extra: [String] = []
        let snap = ble.snapshot()
        extra.append("---------------- BLE 协议日志完整快照（直取原生，不按时间戳过滤） ----------------")
        for item in (snap["protocolLog"] as? [[String: Any]] ?? []) {
            let dir = item["dir"] as? String ?? "info"
            let text = item["text"] as? String ?? ""
            extra.append("BLE [\(dir)] \(text)")
        }
        return header + "\n" + lines.joined(separator: "\n") + "\n" + extra.joined(separator: "\n")
    }

    private func topViewController() -> UIViewController? {
        guard var vc = bridge?.viewController else { return nil }
        while let presented = vc.presentedViewController { vc = presented }
        return vc
    }

    @objc private func presentLogShareSheet() {
        let text = buildFullLogText()
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyyMMdd-HHmmss"
        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("GwmKey-Diag-\(fmt.string(from: Date())).log")
        do {
            try text.write(to: fileURL, atomically: true, encoding: .utf8)
        } catch {
            return
        }
        let vc = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let pop = vc.popoverPresentationController, let host = bridge?.viewController?.view {
            pop.sourceView = host
            pop.sourceRect = CGRect(x: host.bounds.midX, y: host.bounds.midY, width: 1, height: 1)
        }
        topViewController()?.present(vc, animated: true)
    }

    override func load() {
        appendLog("GwmIosBridgePlugin 已加载（日志导出功能就绪）")
        gateway.onLog = { [weak self] line in self?.appendLog(line) }
        DispatchQueue.main.async {
            self.ble.onChange = { [weak self] snapshot in
                guard let self = self else { return }
                if let logs = snapshot["protocolLog"] as? [[String: Any]] {
                    var newestAt = self.lastBleLogAt
                    let fresh = logs.filter { ($0["at"] as? NSNumber)?.int64Value ?? 0 > self.lastBleLogAt }
                        .sorted { ($0["at"] as? NSNumber)?.int64Value ?? 0 < ($1["at"] as? NSNumber)?.int64Value ?? 0 }
                    for item in fresh {
                        let dir = item["dir"] as? String ?? "info"
                        let text = item["text"] as? String ?? ""
                        let ms = (item["at"] as? NSNumber)?.int64Value
                        self.appendLog("BLE [\(dir)] \(text)", atMs: ms)
                        newestAt = max(newestAt, ms ?? 0)
                    }
                    self.lastBleLogAt = newestAt
                }
                self.notifyListeners("bleState", data: snapshot)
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
        // Restore the key session after coming back from background (or app relaunch): if we had
        // a persisted target + material, auto-reconnect so the key stays usable.
        ble.resumeConnection()
    }

    private func emitCloud(action: String, ok: Bool, data: Any?, error: String?, code: String?) {
        var payload: [String: Any] = ["type": "cloud", "action": action, "ok": ok]
        if ok { payload["data"] = data ?? NSNull() }
        if let e = error { payload["error"] = e }
        if let c = code { payload["code"] = c }
        // On a successful login, kick off BLE auto-reconnect so the key is usable immediately.
        if ok && (action == "loginSms" || action == "loginPwd" || action == "importTokens" || action == "refresh") {
            ble.resumeConnection()
        }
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
                self.appendLog("CLOUD → \(action) 开始执行")
                let data = try task()
                if let overview = data as? [String: Any], action == "bleKeyOverview" {
                    let failed = ["configError", "keysError", "incomingError", "outgoingError"].filter { overview[$0] != nil }
                    self.appendLog(failed.isEmpty ? "CLOUD ✔ \(action) 成功" : "CLOUD \(action) 部分失败 \(failed.joined(separator: ","))")
                } else {
                    self.appendLog("CLOUD ✔ \(action) 成功")
                }
                self.emitCloud(action: action, ok: true, data: data, error: nil, code: nil)
            } catch let e as GwmCloudException {
                self.appendLog("CLOUD ✘ \(action) 失败 code=\(e.code.allSatisfy({ $0.isNumber }) ? e.code : "-")")
                self.emitCloud(action: action, ok: false, data: nil, error: e.message, code: e.code)
            } catch {
                self.appendLog("CLOUD ✘ \(action) 异常")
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
        case "locationSettingsJson", "saveLocationSettings", "disableAmap", "resolveLocation":
            location.perform(method, args: call.getArray("args") ?? []) { value in
                DispatchQueue.main.async {
                    if let message = value as? String, message.hasPrefix("err:") {
                        call.reject(String(message.dropFirst(4)))
                    } else {
                        call.resolve(["result": value])
                    }
                }
            }
            return
        case "exportLogs":
            DispatchQueue.main.async { self.presentLogShareSheet() }
            appendLog("用户打开了诊断日志导出分享面板")
            call.resolve(["result": "ok"]); return
        case "getLogs":
            call.resolve(["result": buildFullLogText()]); return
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
            ble.connect(id: intArg(call, 0), vin: strArg(call, 1)); call.resolve(["result": "ok"]); return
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
        case "keyAutoConnect":
            ble.autoConnect(vin: strArg(call, 0)); call.resolve(["result": "ok"]); return
        case "keyAutoReconnect":
            ble.resumeConnection(); call.resolve(["result": "ok"]); return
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
