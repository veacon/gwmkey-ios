import CoreBluetooth
import Foundation
import Security

/// CoreBluetooth implementation of the GWM BLE key protocol channel (fff0/fff1/fff2).
/// Mirrors standalone-apk GwmBleTransport.java: real writes, packet splitting, frame reader,
/// 6-byte BleBaseResponse parsing and a non-faked key authentication state machine.
final class GwmIosBle: NSObject {
    static let serviceUUID = CBUUID(string: "0000fff0")
    static let writeUUID = CBUUID(string: "0000fff1")
    static let notifyUUID = CBUUID(string: "0000fff2")

    static let pairServiceUUID = CBUUID(string: "FFE0")
    static let pairUUID = CBUUID(string: "FFE1")

    private let queue = DispatchQueue(label: "com.leapmore.gwm.ble", qos: .userInitiated)
    private var central: CBCentralManager!

    private struct Nearby {
        let id: Int
        let peripheral: CBPeripheral
        var rssi: Int
        var name: String
        var advData: Data
    }

    private var nearbyOrder: [UUID] = []
    private var nearby: [UUID: Nearby] = [:]
    private var nextDeviceId = 1

    private var phase = "WAITING_SCAN"
    private var detail = ""
    private var key = "WAITING_AUTHORIZATION"
    private var keyDetail = "未连接蓝牙钥匙"
    private var target: CBPeripheral?
    private var targetName = ""
    private var targetVin = ""
    private var writeChar: CBCharacteristic?
    private var notifyChar: CBCharacteristic?
    private var channelReady = false
    private var servicesRequested = false
    private var subscribeRequested = false
    private var mtu = 23
    private var attempts = 0
    private var autoReconnect = true

    private let maxLogs = 40
    private var protocolLogs: [[String: Any]] = []
    private var lastAnswer: [String: Any]? = nil

    private var writeQueue: [Data] = []
    private var writeInFlight = false
    private var writeNoResponse = false
    private var serialCounter = 1
    private var rxBuffer = Data()
    private var rxSegments: [Data] = []
    private var rxAssembling = false
    private var rxMsgId = -1
    private var lastRxData = Data()
    private var lastRxAt: Date = .distantPast

    private var authCipher = Data()
    private var sessionCipher = Data()
    private var lastPairCode = ""
    private var pairCodeAt: Int64 = 0
    private var probeTimeout: DispatchWorkItem?
    private var pairChar: CBCharacteristic?

    /// Last authenticated target so we can auto-reconnect (and survive background/relaunch).
    private var lastTargetName = ""
    private var lastTargetVin = ""
    private var lastTargetId = -1
    private var autoConnectTargetVin = ""
    private var autoConnectTargetName = ""

    private static let keyService = "com.leapmore.gwm.ios.ble"

    private var scanWork: DispatchWorkItem?
    private var connectWork: DispatchWorkItem?
    private var subscribeWork: DispatchWorkItem?
    private var writeWatchdog: DispatchWorkItem?
    private var scanActive = false

    /// Called on main queue whenever state changes with the full BLE snapshot dict.
    var onChange: (([String: Any]) -> Void)?

    override init() {
        super.init()
        central = CBCentralManager(
            delegate: self,
            queue: queue,
            options: [CBCentralManagerOptionShowPowerAlertKey: true]
        )
        // Restore persisted Ingeek AUTH/SESSION material and the last authenticated target so a
        // background/relaunch never drops the already-established key session.
        authCipher = Self.loadData("authCipher") ?? Data()
        sessionCipher = Self.loadData("sessionCipher") ?? Data()
        lastTargetName = Self.loadString("lastTargetName") ?? ""
        lastTargetVin = Self.loadString("lastTargetVin") ?? ""
        lastTargetId = Int(Self.loadString("lastTargetId") ?? "") ?? -1
        if !authCipher.isEmpty || !sessionCipher.isEmpty {
            self.keyDetail = "已从本机固化恢复 Ingeek 认证材料 (AUTH=\(authCipher.count)B, SESSION=\(sessionCipher.count)B)"
        }
    }

    // MARK: Keychain persistence (Ingeek material + last target survive background/relaunch)

    private static func keychainQuery(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: keyService,
         kSecAttrAccount as String: account]
    }

    private static func loadString(_ account: String) -> String? {
        var q = keychainQuery(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func loadData(_ account: String) -> Data? {
        var q = keychainQuery(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return data
    }

    private static func saveString(_ value: String?, _ account: String) {
        let base = keychainQuery(account)
        SecItemDelete(base as CFDictionary)
        guard let value = value, !value.isEmpty else { return }
        var attrs = base
        attrs[kSecValueData as String] = Data(value.utf8)
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(attrs as CFDictionary, nil)
    }

    private static func saveData(_ value: Data?, _ account: String) {
        let base = keychainQuery(account)
        SecItemDelete(base as CFDictionary)
        guard let value = value, !value.isEmpty else { return }
        var attrs = base
        attrs[kSecValueData as String] = value
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(attrs as CFDictionary, nil)
    }

    private func persistMaterial() {
        Self.saveData(authCipher.isEmpty ? nil : authCipher, "authCipher")
        Self.saveData(sessionCipher.isEmpty ? nil : sessionCipher, "sessionCipher")
    }

    private func persistTarget() {
        Self.saveString(lastTargetName, "lastTargetName")
        Self.saveString(lastTargetVin, "lastTargetVin")
        Self.saveString(lastTargetId >= 0 ? String(lastTargetId) : nil, "lastTargetId")
    }

    // MARK: Public bridge entry points (thread-safe, hop onto BLE serial queue)

    func sync() { queue.async { self.emit() } }

    func scan() {
        queue.async {
            guard self.central.state != .poweredOn else {
                self.nearby.removeAll(); self.nearbyOrder.removeAll()
                self.beginScanOnQueue()
                return
            }
            self.updateLink(self.blockedLink(), "蓝牙尚未就绪")
            self.central.delegate = self
            // Triggering a scan after powering on is handled in centralManagerDidUpdateState.
            self.scanRequestedWhenReady = true
        }
    }

    private var scanRequestedWhenReady = false

    func stopScan() {
        queue.async { self.stopScanOnQueue() }
    }

    func connect(id: Int, vin: String = "") {
        queue.async {
            guard let item = self.nearby.values.first(where: { $0.id == id }) else {
                self.addLog("error", "未找到编号为 \(id) 的蓝牙设备，请重新扫描")
                self.emit()
                return
            }
            self.stopScanOnQueue()
            self.attempts = 0
            self.target = item.peripheral
            self.targetName = item.name.isEmpty ? "GWM 钥匙设备" : item.name
            self.targetVin = vin.trimmingCharacters(in: .whitespaces).uppercased()
            self.lastTargetName = self.targetName
            self.lastTargetVin = self.targetVin
            self.lastTargetId = id
            self.persistTarget()
            self.key = "WAITING_AUTHORIZATION"
            self.keyDetail = "正在连接蓝牙钥匙"
            self.updateLink("CONNECTING", item.name)
            // Compute and surface the 6-digit pairing code once we have VIN + advertisement random.
            self.updatePairingCode(from: item)
            self.central.connect(item.peripheral, options: nil)
            self.scheduleConnectTimeout()
        }
    }

    private func updatePairingCode(from item: Nearby) {
        guard targetVin.count == 17, let random = GwmIosBle.pairingRandom(fromAdvertisement: item.advData),
              let code = GwmIosBle.pairingCode(vin: targetVin, random: random) else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        lastPairCode = code
        pairCodeAt = nowMs
        addLog("info", "已根据 VIN 与广播随机数计算 6 位配对码（已隐藏）")
        emit()
    }

    func disconnect() {
        queue.async {
            self.stopScanOnQueue()
            self.cancelTimers()
            if let p = self.peripheral { self.central.cancelPeripheralConnection(p) }
            self.releasePeripheral()
            self.key = "WAITING_AUTHORIZATION"
            self.keyDetail = "未连接蓝牙钥匙"
            self.updateLink("DISCONNECTED", "")
        }
    }

    func retryChannel() {
        queue.async {
            guard let p = self.target ?? self.peripheral else { self.scan(); return }
            self.central.cancelPeripheralConnection(p)
            self.releasePeripheral()
            self.target = p
            self.updateLink("CONNECTING", self.targetName)
            self.central.connect(p, options: nil)
            self.scheduleConnectTimeout()
        }
    }

    /// Auto-reconnect to the last known target (survives background/relaunch). If the target is
    /// still in `nearby`, connect directly; otherwise start a scan and match by stored VIN/name.
    /// (Named `resumeConnection` to avoid colliding with the `autoReconnect` Bool property.)
    func resumeConnection() {
        queue.async {
            guard self.key != "AUTHENTICATED" || !self.channelReady else {
                self.emit()
                return
            }
            if self.target == nil, self.lastTargetVin.isEmpty, self.lastTargetName.isEmpty {
                self.addLog("info", "无已认证目标记录，跳过自动重连")
                self.emit()
                return
            }
            // Already connected to something: keep it.
            if self.target != nil { self.emit(); return }
            self.addLog("info", "尝试自动重连蓝牙钥匙 (VIN=\(self.lastTargetVin.isEmpty ? "-" : self.lastTargetVin) name=\(self.lastTargetName))")
            self.autoConnectTargetVin = self.lastTargetVin
            self.autoConnectTargetName = self.lastTargetName
            self.beginScanOnQueue()
        }
    }

    /// Login-driven auto connect: scan and connect to the device matching the given VIN.
    func autoConnect(vin: String) {
        queue.async {
            let v = vin.trimmingCharacters(in: .whitespaces).uppercased()
            if v.isEmpty {
                self.resumeConnection()
                return
            }
            if self.target != nil && self.targetVin == v {
                self.emit()
                return
            }
            self.addLog("info", "登录成功，自动连接蓝牙钥匙 (VIN=\(v))")
            self.autoConnectTargetVin = v
            self.autoConnectTargetName = ""
            self.beginScanOnQueue()
        }
    }

    func sendProbe() {
        queue.async {
            guard self.channelReady else { self.addLog("error", "协议通道尚未就绪，请先连接车钥匙并订阅通知"); self.emit(); return }
            self.sendVerifyRandom()
        }
    }

    func keyAuthenticated() -> Bool {
        return queue.sync { self.key == "AUTHENTICATED" && self.channelReady }
    }

    func requestControl(_ action: String) -> Bool {
        return queue.sync {
            guard self.key == "AUTHENTICATED", self.channelReady else { return false }
            let code = GwmIosBle.actionCode(action)
            guard code > 0 else { return false }
            self.addLog("info", "下发控车指令 \(GwmIosBle.actionTitle(code)) (action=\(code))")
            self.enqueueMessage(4, Data([UInt8(code)]))
            self.emit()
            return true
        }
    }

    func sendCustomFrame(_ msgId: Int, _ hexBody: String) -> Bool {
        return queue.sync {
            guard self.channelReady, let body = GwmIosBle.unhex(hexBody) else { return false }
            self.enqueueMessage(msgId, body)
            self.emit()
            return true
        }
    }

    func importKeyMaterial(_ authHex: String, _ sessionHex: String) -> String {
        return queue.sync {
            if !authHex.trimmingCharacters(in: .whitespaces).isEmpty {
                guard let data = GwmIosBle.unhex(authHex) else {
                    addLog("error", "导入失败：AUTH 认证材料不是有效 hex")
                    emit()
                    return "err:AUTH 认证材料不是有效 hex"
                }
                authCipher = data
            }
            if !sessionHex.trimmingCharacters(in: .whitespaces).isEmpty {
                guard let data = GwmIosBle.unhex(sessionHex) else {
                    addLog("error", "导入失败：SESSION 会话材料不是有效 hex")
                    emit()
                    return "err:SESSION 会话材料不是有效 hex"
                }
                sessionCipher = data
            }
            self.addLog("info", "已导入认证材料 (AUTH=\(authCipher.count)B, SESSION=\(sessionCipher.count)B)")
            self.keyDetail = "认证材料已导入并固化在本机；连接车辆或点击随机数探测后自动发起认证"
            self.persistMaterial()
            self.emit()
            return "ok"
        }
    }

    func clearKeyMaterial() {
        queue.async {
            self.authCipher = Data(); self.sessionCipher = Data()
            self.persistMaterial()
            if self.key == "AUTHENTICATED" { self.key = "WAITING_AUTHORIZATION" }
            self.keyDetail = "已清除本地固化认证材料"
            self.addLog("info", self.keyDetail)
            self.emit()
        }
    }

    func snapshot() -> [String: Any] {
        return queue.sync { self.snapshotDict() }
    }

    // MARK: BLE helpers on serial queue

    private var peripheral: CBPeripheral? { target }

    private func blockedLink() -> String {
        switch central.state {
        case .poweredOff: return "BLUETOOTH_OFF"
        case .unauthorized: return "PERMISSION_REQUIRED"
        case .unsupported: return "UNSUPPORTED"
        default: return "WAITING_SCAN"
        }
    }

    private func beginScanOnQueue() {
        guard central.state == .poweredOn else { updateLink(blockedLink(), "蓝牙不可用或未授权"); return }
        scanActive = true
        central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        updateLink("SCANNING", "正在扫描附近蓝牙钥匙广播")
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.stopScanOnQueue()
        }
        scanWork?.cancel()
        scanWork = work
        queue.asyncAfter(deadline: .now() + 12, execute: work)
    }

    private func stopScanOnQueue() {
        scanWork?.cancel(); scanWork = nil
        if scanActive { central.stopScan() }
        scanActive = false
        if phase == "SCANNING" {
            updateLink(nearby.isEmpty ? "NO_DEVICES" : "SCAN_ENDED", nearby.isEmpty ? "未发现附近 BLE 设备" : "扫描结束")
        }
    }

    private func scheduleConnectTimeout() {
        connectWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.phase == "CONNECTING" || self.phase == "GATT_CONNECTED" else { return }
            if self.target != nil && !self.channelReady {
                self.addLog("error", "GATT 连接超时")
                self.central.cancelPeripheralConnection(self.target!)
                self.releasePeripheral()
                self.updateLink("CONNECT_TIMEOUT", "连接超时")
            }
        }
        connectWork = work
        queue.asyncAfter(deadline: .now() + 12, execute: work)
    }

    private func cancelTimers() {
        scanWork?.cancel(); connectWork?.cancel(); subscribeWork?.cancel(); writeWatchdog?.cancel()
        scanWork = nil; connectWork = nil; subscribeWork = nil; writeWatchdog = nil
    }

    private func releasePeripheral() {
        probeTimeout?.cancel(); probeTimeout = nil
        subscribeWork?.cancel(); subscribeWork = nil
        lastPairCode = ""; pairCodeAt = 0; pairChar = nil
        lastRxData = Data(); lastRxAt = .distantPast; lastAnswer = nil
        key = "WAITING_AUTHORIZATION"
        peripheral?.delegate = nil
        target = nil
        writeChar = nil; notifyChar = nil
        channelReady = false; servicesRequested = false; subscribeRequested = false
        writeQueue.removeAll(); writeInFlight = false; writeWatchdog?.cancel()
        rxBuffer = Data(); rxSegments.removeAll(); rxAssembling = false; rxMsgId = -1
        mtu = 23
    }

    private func updateLink(_ next: String, _ message: String) {
        phase = next
        detail = message
        emit()
    }

    private func addLog(_ dir: String, _ text: String) {
        protocolLogs.insert(["at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)), "dir": dir, "text": text], at: 0)
        while protocolLogs.count > maxLogs { protocolLogs.removeLast() }
    }

    private func emit() {
        let snap = snapshotDict()
        let cb = onChange
        DispatchQueue.main.async { cb?(snap) }
    }

    private func snapshotDict() -> [String: Any] {
        let devices: [[String: Any]] = nearbyOrder.compactMap { id in
            guard let n = nearby[id] else { return nil }
            let label = n.name.isEmpty ? "BLE 设备 #\(n.id)" : n.name
            return ["id": n.id, "rssi": n.rssi, "name": label, "isGwm": label.uppercased().hasPrefix("GWM")]
        }
        return [
            "link": phase, "detail": detail, "scanActive": scanActive,
            "canScan": target == nil, "hasTarget": target != nil, "targetName": targetName,
            "key": key, "keyDetail": keyDetail, "keyAuthenticated": key == "AUTHENTICATED" && channelReady,
            "channelReady": channelReady, "mtu": mtu, "materialReady": !authCipher.isEmpty,
            "devices": devices, "lastAnswer": lastAnswer ?? NSNull(), "protocolLog": protocolLogs,
            "pairCode": lastPairCode, "pairCodeAt": NSNumber(value: pairCodeAt),
        ]
    }

    // MARK: Framing & writes

    private func encode(_ msgId: Int, _ serial: Int, _ unicode: Int, _ body: Data) -> Data {
        var d = Data()
        d.append(UInt8(msgId & 0xff))
        d.append(UInt8((serial >> 8) & 0xff))
        d.append(UInt8(serial & 0xff))
        d.append(UInt8(unicode & 0xff))
        let len = body.count
        d.append(UInt8((len >> 8) & 0xff))
        d.append(UInt8(len & 0xff))
        d.append(body)
        return d
    }

    private func splitPackets(_ msgId: Int, _ serial: Int, _ body: Data) -> [Data] {
        let maxWrite = target?.maximumWriteValueLength(for: .withoutResponse) ?? 20
        let limit = max(1, maxWrite - 6)
        if body.count <= limit { return [encode(msgId, serial, 0x9F, body)] }
        var packets: [Data] = []
        var offset = 0, index = 0
        while offset < body.count {
            let end = min(body.count, offset + limit)
            let unicode = index == 0 ? 0xF0 : (end >= body.count ? 0x01 : 0x00)
            packets.append(encode(msgId, serial, unicode, Data(body[offset..<end])))
            offset = end
            index += 1
        }
        return packets
    }

    private func enqueueMessage(_ msgId: Int, _ body: Data) {
        let serial = serialCounter & 0xffff
        serialCounter = (serialCounter + 1) & 0xffff
        let packets = splitPackets(msgId, serial, body)
        writeQueue.append(contentsOf: packets)
        addLog("tx", "发送 msgId=\(msgId) serial=\(serial) len=\(body.count) packets=\(packets.count)")
        drainOneWrite()
    }

    private func drainOneWrite() {
        guard !writeInFlight, !writeQueue.isEmpty, let p = target, let ch = writeChar else { return }
        if !p.canSendWriteWithoutResponse {
            // CoreBluetooth will call peripheralIsReady(toSendWriteWithoutResponse:) when ready.
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.04) { [weak self] in self?.queue.async { self?.drainOneWrite() } }
            return
        }
        let packet = writeQueue.removeFirst()
        let useNoResp = ch.properties.contains(.writeWithoutResponse) || !ch.properties.contains(.write)
        writeInFlight = true
        writeNoResponse = useNoResp
        let type: CBCharacteristicWriteType = useNoResp ? .withoutResponse : .withResponse
        p.writeValue(packet, for: ch, type: type)
        scheduleWriteWatchdog()
        if useNoResp {
            queue.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self = self, self.writeInFlight, self.writeNoResponse else { return }
                self.writeInFlight = false
                self.drainOneWrite()
            }
        }
    }

    private func scheduleWriteWatchdog() {
        writeWatchdog?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.writeInFlight else { return }
            self.writeInFlight = false
            self.addLog("error", "BLE 写入超时（可能正在等待系统配对加密），跳过当前包")
            self.drainOneWrite()
            self.emit()
        }
        writeWatchdog = work
        queue.asyncAfter(deadline: .now() + 5, execute: work)
    }

    private func sendVerifyRandom() {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, 16, &bytes)
        key = "AUTHENTICATING"
        keyDetail = "已发送随机数请求 (VerifyRandom, msgId=1)，等待车端应答"
        updateLink("NOTIFICATIONS_SUBSCRIBED", "AUTH_PROBING")
        enqueueMessage(1, Data(bytes))
        probeTimeout?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.channelReady, self.key == "AUTHENTICATING" else { return }
            self.key = "WAITING_AUTHORIZATION"
            self.keyDetail = "未收到可识别的握手应答，钥匙未认证。请核对设备和官方钥匙激活状态。"
            self.updateLink(self.phase, "PROBE_TIMEOUT")
        }
        probeTimeout = work
        queue.asyncAfter(deadline: .now() + 10, execute: work)
    }

    private func finishSubscribe() {
        guard !channelReady, target != nil, notifyChar?.isNotifying == true else { return }
        subscribeWork?.cancel(); subscribeWork = nil
        channelReady = true
        let maxW = target?.maximumWriteValueLength(for: .withoutResponse) ?? 20
        mtu = maxW + 3
        keyDetail = "通知已订阅，协议通道就绪"
        addLog("info", "fff2 通知订阅完成，MTU 写入上限 \(maxW + 3)")
        sendVerifyRandom()
    }

    private func detectPairCodeInBytes(_ data: Data, source: String) -> Bool {
        // A standalone text value can only be a candidate, never proof of authentication.
        let text = String(data: data, encoding: .ascii)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard source == "ffe1" || (source == "fff2" && rxBuffer.isEmpty && !rxAssembling),
              text.utf8.count == 6, text.utf8.allSatisfy({ (48...57).contains($0) }) else { return false }
        let code = text
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if code == lastPairCode && nowMs - pairCodeAt < 20_000 { return true }
        lastPairCode = code
        pairCodeAt = nowMs
        addLog("info", "配对通道 \(source) 收到 6 位候选码（已隐藏）")
        emit()
        return true
    }

    private func propertiesDesc(_ ch: CBCharacteristic) -> String {
        var parts: [String] = []
        if ch.properties.contains(.read) { parts.append("R") }
        if ch.properties.contains(.write) { parts.append("W") }
        if ch.properties.contains(.writeWithoutResponse) { parts.append("Wn") }
        if ch.properties.contains(.notify) { parts.append("N") }
        if ch.properties.contains(.indicate) { parts.append("I") }
        return parts.joined(separator: "/")
    }

    private func receiveBytes(_ data: Data, source: String = "fff2") {
        if detectPairCodeInBytes(data, source: source) { return }
        addLog("rx", "接收 [\(source)] len=\(data.count)")
        guard source == "fff2" else { emit(); return }
        if data == lastRxData && Date().timeIntervalSince(lastRxAt) < 0.12 { return }
        lastRxData = data; lastRxAt = Date()
        rxBuffer.append(data)
        while rxBuffer.count >= 6 {
            let bytes = [UInt8](rxBuffer.prefix(6))
            let bodyLen = Int(bytes[4]) << 8 | Int(bytes[5])
            let total = 6 + bodyLen
            if bodyLen < 0 || bodyLen > 8192 {
                addLog("error", "收到异常帧长度 \(bodyLen)，重置接收缓冲")
                rxBuffer.removeAll()
                break
            }
            if rxBuffer.count < total { break }
            let frame = Data(rxBuffer.prefix(total))
            rxBuffer.removeFirst(total)
            let msgId = Int(bytes[0])
            let unicode = Int(bytes[3])
            let body = Data(frame.dropFirst(6))
            switch unicode {
            case 0x9F: deliverComplete(msgId, body)
            case 0xF0: rxSegments = [body]; rxAssembling = true; rxMsgId = msgId
            case 0x00: if rxAssembling { rxSegments.append(body) }
            case 0x01:
                if rxAssembling {
                    rxSegments.append(body)
                    var joined = Data()
                    for s in rxSegments { joined.append(s) }
                    deliverComplete(rxMsgId, joined)
                }
                rxSegments.removeAll(); rxAssembling = false; rxMsgId = -1
            default:
                addLog("error", "无法识别应答帧头，收到 \(data.count) 字节")
                if key == "AUTHENTICATING" && probeTimeout != nil {
                    probeTimeout?.cancel(); probeTimeout = nil
                    key = "WAITING_AUTHORIZATION"
                    keyDetail = "蓝牙已连接，收到 \(data.count) 字节，但无法识别握手应答。钥匙未认证。"
                    emit()
                }
                let all = [UInt8](rxBuffer)
                var resyncAt = -1
                for idx in 1..<(all.count >= 6 ? all.count - 5 : 1) {
                    let u = all[idx + 3]
                    let bl = Int(all[idx + 4]) << 8 | Int(all[idx + 5])
                    let validU = (u == 0x9F || u == 0xF0 || u == 0x00 || u == 0x01)
                    if validU && bl >= 0 && bl <= 1024 && idx + 6 + bl <= all.count && (all[idx] == 0x90 || all[idx] == 0xFF) {
                        resyncAt = idx
                        break
                    }
                }
                if resyncAt > 0 {
                    rxBuffer.removeFirst(resyncAt)
                    continue
                } else {
                    rxBuffer.removeAll()
                    break
                }
            }
        }
    }

    private func deliverComplete(_ msgId: Int, _ body: Data) {
        if msgId != 0x90 {
            addLog("rx", "收到消息 msgId=\(msgId) len=\(body.count)")
            emit()
            return
        }
        guard body.count >= 6 else {
            addLog("error", "收到过短的 0x90 应答帧 len=\(body.count)")
            emit()
            return
        }
        let b = [UInt8](body)
        let answerSerial = Int(b[0]) << 8 | Int(b[1])
        let answerId = Int(b[2])
        let stage = Int(b[3])
        let res = Int(b[4])
        let errCode = Int(b[5])
        let hasCtrl = body.count >= 9 && answerId == 4
        let action = hasCtrl ? Int(b[6]) : nil
        let result = hasCtrl ? Int(b[7]) : nil
        let reason = hasCtrl ? Int(b[8]) : nil
        let ok = errCode == 0 && (result == nil || result == 0)
        var text: String
        if ok {
            text = hasCtrl && action != nil ? "\(GwmIosBle.actionTitle(action!))执行成功" : "车端应答成功"
        } else {
            text = GwmIosBle.answerText(errCode) + " (errCode=\(errCode), stage=\(stage), res=\(res))"
        }
        var ans: [String: Any] = [
            "answerSerial": answerSerial, "answerId": answerId, "stage": stage, "res": res,
            "errCode": errCode, "ok": ok, "text": text, "hex": GwmIosBle.hex(body),
            "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
        if let a = action { ans["action"] = a }
        if let r = result { ans["result"] = r }
        if let r = reason { ans["reason"] = r }
        lastAnswer = ans
        addLog(ok ? "rx" : "error", "车端应答 answerId=\(answerId): \(text)")
        onKeyAnswer(answerId: answerId, ok: ok, text: text)
        emit()
    }

    private func onKeyAnswer(answerId: Int, ok: Bool, text: String) {
        if answerId == 1 {
            probeTimeout?.cancel(); probeTimeout = nil
            if ok {
                if !authCipher.isEmpty {
                    keyDetail = "随机数应答成功，正在发送 AUTH 认证密文 (BleAuth, msgId=2)"
                    key = "AUTHENTICATING"
                    updateLink(phase, "AUTHENTICATING")
                    enqueueMessage(2, authCipher)
                } else {
                    key = "WAITING_AUTHORIZATION"
                    keyDetail = "车端双向通信正常（已收到随机数应答）；车端钥匙认证需要 Ingeek AUTH 密文（可导入认证材料，或先登录云端下发蓝牙钥匙配置）"
                    updateLink(phase, "KEY_AUTH_MATERIAL_REQUIRED")
                }
            } else {
                key = "AUTH_FAILED"
                keyDetail = "随机数请求被车端拒绝: " + text
                updateLink(phase, "KEY_PROBE_REJECTED")
            }
        } else if answerId == 2 {
            if ok {
                if !sessionCipher.isEmpty {
                    key = "AUTHENTICATING"
                    keyDetail = "AUTH 验签通过，正在建立 SESSION 会话 (msgId=3)"
                    updateLink(phase, "AUTHENTICATING")
                    enqueueMessage(3, sessionCipher)
                } else {
                    key = "AUTHENTICATING"
                    keyDetail = "AUTH 验签通过；缺少 SESSION 会话材料 (msgId=3)，可继续导入"
                    updateLink(phase, "SESSION_REQUIRED")
                }
            } else {
                key = "AUTH_FAILED"
                keyDetail = "BleAuth 认证失败: " + text
                updateLink(phase, "AUTH_FAILED")
            }
        } else if answerId == 3 {
            if ok {
                key = "AUTHENTICATED"
                keyDetail = "车端钥匙会话认证通过 (AUTHENTICATED)"
                // Persist the authenticated target so background/relaunch can auto-reconnect.
                if targetVin.isEmpty { targetVin = lastTargetVin }
                persistTarget()
                updateLink(phase, "AUTHENTICATED")
            } else {
                key = "AUTH_FAILED"
                keyDetail = "BleSession 会话建立失败: " + text
                updateLink(phase, "SESSION_FAILED")
            }
        }
    }

    // MARK: Static protocol helpers

    static func hex(_ data: Data) -> String {
        return data.map { String(format: "%02x", $0) }.joined()
    }

    /// Compute the 6-digit pairing code from the VIN and the 4-byte random carried in the
    /// vehicle BLE advertisement (marker `06 FF`). Mirrors the Ingeek SDK "CalculateByVin"
    /// path (com.ingeek.key.internal.components.c.i.d.O00000o / O00000o0):
    ///   df = first 4 bytes of MD5(MD5(VIN).digest).digest   (derivation factor)
    ///   code = ((df[1]<<16) | (df[2]<<8) | df[3]) ^ random24  mod 1_000_000
    ///   if code < 100_000 { code += 100_000 }               (pad to a 6-digit number)
    static func pairingCode(vin: String, random: Data) -> String? {
        guard random.count >= 4, vin.count == 17 else { return nil }
        let vinUpper = vin.uppercased()
        // df = MD5(MD5(VIN).digest).digest (first 4 bytes), matching the Ingeek "CalculateByVin"
        // chain: md5(vin) -> digest bytes -> md5(those bytes) -> digest bytes -> first 4 bytes.
        guard let d1 = unhex(GwmCrypto.md5Hex(vinUpper)),
              let d2 = unhex(GwmCrypto.md5Hex(d1)), d2.count >= 4 else { return nil }
        let df = [UInt8](d2.prefix(4))
        let rnd = [UInt8](random.prefix(4))
        // Skip byte 0, combine bytes 1..3 as a 24-bit big-endian value.
        let df24 = (Int(df[1]) << 16) | (Int(df[2]) << 8) | Int(df[3])
        let rnd24 = (Int(rnd[1]) << 16) | (Int(rnd[2]) << 8) | Int(rnd[3])
        var code = (df24 ^ rnd24) % 1_000_000
        if code < 100_000 { code += 100_000 }
        return String(format: "%06d", code)
    }

    /// Extract the 4-byte pairing random from raw advertisement bytes. The SDK searches for the
    /// marker `06 ff` and takes the next 4 bytes (big-endian).
    static func pairingRandom(fromAdvertisement bytes: Data) -> Data? {
        let b = [UInt8](bytes)
        guard b.count >= 6 else { return nil }
        for i in 0...(b.count - 6) {
            if b[i] == 0x06 && b[i + 1] == 0xff {
                return Data(b[(i + 2)..<(i + 6)])
            }
        }
        return nil
    }

    static func unhex(_ text: String) -> Data? {
        let clean = String(text.uppercased().filter { $0.isHexDigit })
        if clean.isEmpty || clean.count % 2 != 0 { return nil }
        var data = Data()
        var idx = clean.startIndex
        while idx < clean.endIndex {
            let next = clean.index(idx, offsetBy: 2)
            guard let byte = UInt8(String(clean[idx..<next]), radix: 16) else { return nil }
            data.append(byte)
            idx = next
        }
        return data
    }

    /// Compute the 6-digit pairing code from the VIN and the 4-byte random carried in the
    /// vehicle BLE advertisement (marker `06 FF`). Mirrors the Ingeek SDK "CalculateByVin" path
    /// (com.ingeek.key.internal.components.c.i.d.O00000o / O00000o0):
    ///   df   = first 4 bytes of MD5(MD5(VIN).digest).digest   (derivation factor)
    ///   code = ((df[1]<<16) | (df[2]<<8) | df[3]) ^ random24  mod 1_000_000
    ///   if code < 100_000 { code += 100_000 }                 (pad to a 6-digit number)
    static func pairingCode(vin: String, random: Data) -> String? {
        guard random.count >= 4, vin.count == 17 else { return nil }
        let vinUpper = vin.uppercased()
        // df = MD5(MD5(VIN).digest).digest (first 4 bytes), matching the Ingeek "CalculateByVin"
        // chain: md5(vin) -> digest bytes -> md5(those bytes) -> digest bytes -> first 4 bytes.
        guard let d1 = unhex(GwmCrypto.md5Hex(vinUpper)),
              let d2 = unhex(GwmCrypto.md5Hex(d1)), d2.count >= 4 else { return nil }
        let df = [UInt8](d2.prefix(4))
        let rnd = [UInt8](random.prefix(4))
        // Skip byte 0, combine bytes 1..3 as a 24-bit big-endian value.
        let df24 = (Int(df[1]) << 16) | (Int(df[2]) << 8) | Int(df[3])
        let rnd24 = (Int(rnd[1]) << 16) | (Int(rnd[2]) << 8) | Int(rnd[3])
        var code = (df24 ^ rnd24) % 1_000_000
        if code < 100_000 { code += 100_000 }
        return String(format: "%06d", code)
    }

    /// Extract the 4-byte pairing random from raw advertisement bytes. The SDK searches for the
    /// marker `06 ff` and takes the next 4 bytes (big-endian).
    static func pairingRandom(fromAdvertisement bytes: Data) -> Data? {
        let b = [UInt8](bytes)
        guard b.count >= 6 else { return nil }
        for i in 0...(b.count - 6) {
            if b[i] == 0x06 && b[i + 1] == 0xff {
                return Data(b[(i + 2)..<(i + 6)])
            }
        }
        return nil
    }

    static func actionCode(_ action: String) -> Int {
        switch action.trimmingCharacters(in: .whitespaces) {
        case "lock", "闭锁", "锁车": return 1
        case "unlock", "解锁": return 2
        case "windowClose", "关车窗", "车窗关闭": return 3
        case "sunroofClose", "关天窗", "天窗关闭": return 4
        case "tailgate", "后备箱": return 5
        case "horn", "鸣笛": return 6
        case "flash", "闪灯": return 7
        case "hornFlash", "寻车", "鸣笛闪灯": return 8
        case "leftDoor", "左滑移门": return 9
        case "rightDoor", "右滑移门": return 10
        case "boxLock", "开启箱锁": return 11
        case "trunkOpen", "后背门", "开后背门", "开启后备门": return 12
        case "trunkClose", "关后备门", "关闭后备门": return 13
        case "parkRequest", "泊车请求": return 14
        case "parkStop", "泊车停止": return 15
        case "parkOff", "泊车熄火": return 16
        default: return 0
        }
    }

    static func actionTitle(_ code: Int) -> String {
        switch code {
        case 1: return "闭锁"; case 2: return "解锁"; case 3: return "车窗关闭"; case 4: return "天窗关闭"
        case 5: return "后背门控制"; case 6: return "鸣笛"; case 7: return "闪灯"; case 8: return "鸣笛闪灯"
        case 9: return "左滑移门"; case 10: return "右滑移门"; case 11: return "箱锁开启"
        case 12: return "开启后备门"; case 13: return "关闭后备门"; case 14: return "泊车请求"
        case 15: return "泊车停止"; case 16: return "泊车熄火"
        default: return "指令 \(code)"
        }
    }

    static func answerText(_ code: Int) -> String {
        switch code {
        case 0: return "成功"
        case 1: return "CRC 校验失败"; case 2: return "输入无效参数"; case 11: return "有效期校验失败"
        case 16: return "钥匙过期"; case 17: return "车控指令检查失败"; case 24: return "激活条件判断不满足"
        case 26: return "TBOX 已休眠处于紧急模式"; case 32: return "帧序列错误"; case 33: return "流水号错误"
        case 37: return "消息 ID 不支持或分包数据丢包"; case 55: return "SK 会话密钥计算失败"
        case 57: return "验签失败"; case 58: return "AES 加密失败"
        default: return "车端返回错误码 \(code)"
        }
    }
}

extension GwmIosBle: CBCentralManagerDelegate {
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn && scanRequestedWhenReady {
            scanRequestedWhenReady = false
            beginScanOnQueue()
        } else if central.state != .poweredOn {
            cancelTimers(); releasePeripheral()
            updateLink(blockedLink(), "蓝牙状态不可用")
        } else {
            emit()
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? ""
        var advData = Data()
        if let mfr = advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data, !mfr.isEmpty {
            advData = mfr
        } else if let sd = advertisementData[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data],
                  let first = sd.values.first(where: { !$0.isEmpty }) {
            advData = first
        }
        if var existing = nearby[peripheral.identifier] {
            existing.rssi = RSSI.intValue
            if !name.isEmpty { existing.name = name }
            if !advData.isEmpty { existing.advData = advData }
            nearby[peripheral.identifier] = existing
        } else {
            if nearbyOrder.count >= 30 { return }
            nearby[peripheral.identifier] = Nearby(id: nextDeviceId, peripheral: peripheral, rssi: RSSI.intValue, name: name, advData: advData)
            nearbyOrder.append(peripheral.identifier)
            nextDeviceId += 1
        }
        // Auto-connect: match by stored VIN (broadcast name usually carries the last 12 of the VIN)
        // or by the stored target name.
        if phase != "CONNECTING", target == nil, (!autoConnectTargetVin.isEmpty || !autoConnectTargetName.isEmpty) {
            let upName = name.uppercased()
            let vin12 = autoConnectTargetVin.count >= 12 ? String(autoConnectTargetVin.suffix(12)) : autoConnectTargetVin
            let matchVin = !vin12.isEmpty && upName.contains(vin12)
            let matchName = !autoConnectTargetName.isEmpty && (upName == autoConnectTargetName.uppercased() || upName.contains(autoConnectTargetName.uppercased()))
            if matchVin || matchName {
                let id = nearby[peripheral.identifier]?.id ?? 0
                addLog("info", "自动连接匹配到设备 \(name.isEmpty ? "#\(id)" : name)（VIN 匹配=\(matchVin)）")
                autoConnectTargetVin = ""
                autoConnectTargetName = ""
                connect(id: id, vin: self.lastTargetVin)
                return
            }
        }
        if phase != "CONNECTING" { emit() }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard peripheral === target else { central.cancelPeripheralConnection(peripheral); return }
        connectWork?.cancel(); connectWork = nil
        peripheral.delegate = self
        servicesRequested = true
        keyDetail = "GATT 已连接，正在发现 fff0 服务"
        updateLink("GATT_CONNECTED", "")
        peripheral.discoverServices([GwmIosBle.serviceUUID, GwmIosBle.pairServiceUUID])
        scheduleConnectTimeout()
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard peripheral === target else { return }
        let e = error as NSError?
        addLog("error", "GATT 连接失败 (\(e?.domain ?? "") code=\(e?.code ?? 0)): \(e?.localizedDescription ?? "")")
        releasePeripheral()
        keyDetail = "GATT 连接失败：" + (e?.localizedDescription ?? "未知错误")
        updateLink("CONNECT_FAILED", e?.localizedDescription ?? "GATT 连接失败")
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        let wasUser = target == nil
        let hadMaterial = !authCipher.isEmpty || !sessionCipher.isEmpty
        let e = error as NSError?
        releasePeripheral()
        key = "WAITING_AUTHORIZATION"
        if let e = e {
            addLog("error", "GATT 对端断开 (domain=\(e.domain) code=\(e.code)): \(e.localizedDescription)")
            keyDetail = "蓝牙已断开 · " + e.localizedDescription
        } else {
            addLog("error", "GATT 已断开，未返回原因")
            keyDetail = "蓝牙已断开，未返回原因"
        }
        updateLink("LINK_LOST", "encryption_or_pairing")
        // Auto-reconnect so backgrounding or a transient drop never leaves the key disconnected.
        if autoReconnect && hadMaterial && !lastTargetVin.isEmpty {
            addLog("info", "检测到意外断开，1.5 秒后自动重连")
            queue.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                guard let self = self, self.target == nil else { return }
                self.resumeConnection()
            }
        }
    }
}

extension GwmIosBle: CBPeripheralDelegate {
    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard peripheral === target else { return }
        guard error == nil, let services = peripheral.services, !services.isEmpty else {
            keyDetail = "未找到蓝牙钥匙服务 fff0"
            addLog("error", keyDetail + " err=" + (error?.localizedDescription ?? ""))
            updateLink(phase, "SERVICE_NOT_FOUND")
            return
        }
        addLog("info", "GATT 服务列表: " + services.map { $0.uuid.uuidString }.joined(separator: ", "))
        if !services.contains(where: { $0.uuid == GwmIosBle.pairServiceUUID }) {
            addLog("info", "本次未发现可选配对服务 FFE0")
        }
        for svc in services where svc.uuid == GwmIosBle.serviceUUID || svc.uuid == GwmIosBle.pairServiceUUID {
            peripheral.discoverCharacteristics(nil, for: svc)
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard peripheral === target else { return }
        guard error == nil, let chars = service.characteristics else {
            addLog("error", "读取服务特征失败 " + service.uuid.uuidString)
            emit()
            return
        }
        addLog("info", "服务 \(service.uuid.uuidString) 特征: " + chars.map { "\($0.uuid.uuidString)(\(propertiesDesc($0)))" }.joined(separator: ", "))
        if service.uuid == GwmIosBle.pairServiceUUID {
            let pc = chars.first(where: { $0.uuid == GwmIosBle.pairUUID })
            pairChar = pc
            if let pc = pc {
                if pc.properties.contains(.notify) || pc.properties.contains(.indicate) {
                    peripheral.setNotifyValue(true, for: pc)
                    addLog("info", "已请求订阅可选特征 FFE1")
                }
                if pc.properties.contains(.read) {
                    peripheral.readValue(for: pc)
                }
            }
            return
        }
        writeChar = chars.first(where: { $0.uuid == GwmIosBle.writeUUID })
        notifyChar = chars.first(where: { $0.uuid == GwmIosBle.notifyUUID })
        guard writeChar != nil, let nc = notifyChar else {
            keyDetail = "缺少蓝牙钥匙写特征 fff1 或通知特征 fff2"
            addLog("error", keyDetail)
            emit()
            return
        }
        subscribeRequested = true
        keyDetail = "正在订阅 fff2 通知"
        peripheral.setNotifyValue(true, for: nc)
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, !self.channelReady else { return }
            if self.notifyChar?.isNotifying == true { self.finishSubscribe(); return }
            self.keyDetail = "未确认 FFF2 订阅，尚未建立钥匙通道"
            self.emit()
        }
        subscribeWork = work
        queue.asyncAfter(deadline: .now() + 3, execute: work)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === target else { return }
        let active = error == nil && characteristic.isNotifying
        if characteristic.uuid == GwmIosBle.pairUUID {
            addLog(active ? "info" : "error", active ? "FFE1 已订阅" : "FFE1 订阅未成功")
            emit()
        } else if characteristic === notifyChar {
            if active { finishSubscribe(); return }
            subscribeWork?.cancel(); probeTimeout?.cancel()
            channelReady = false
            key = "WAITING_AUTHORIZATION"
            keyDetail = "FFF2 通知未开启，钥匙通道不可用"
            addLog("error", keyDetail)
            updateLink("GATT_CONNECTED", "SUBSCRIBE_FAILED")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === target, characteristic === writeChar else { return }
        writeInFlight = false
        if let e = error as NSError? {
            probeTimeout?.cancel(); probeTimeout = nil
            if key == "AUTHENTICATING" { key = "AUTH_FAILED" }
            addLog("error", "BLE 写入失败: \(e.localizedDescription) (domain=\(e.domain) code=\(e.code))")
            let desc = e.localizedDescription
            if desc.localizedCaseInsensitiveContains("encryption") || desc.localizedCaseInsensitiveContains("encrypt") || e.code == 5 || e.code == 15 {
                key = "WAITING_AUTHORIZATION"
                keyDetail = lastPairCode.isEmpty
                    ? "车端要求蓝牙加密链路（Encryption insufficient）：请先完成系统配对（首次连接时 iOS 会弹出「蓝牙配对请求」，输入 6 位配对码）后重连"
                    : "车端要求蓝牙加密链路：请在 iOS 系统「蓝牙配对请求」弹窗中输入配对码 \(lastPairCode) 完成配对后重连"
            } else {
                keyDetail = "蓝牙写入失败：" + desc
            }
            emit()
        }
        drainOneWrite()
    }

    func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
        drainOneWrite()
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === target else { return }
        if let e = error {
            addLog("error", "读取特征 \(characteristic.uuid.uuidString) 失败: \(e.localizedDescription)")
            emit()
            return
        }
        guard let value = characteristic.value else { return }
        let src = characteristic.uuid == pairChar?.uuid ? "ffe1" : (characteristic.uuid == GwmIosBle.notifyUUID ? "fff2" : characteristic.uuid.uuidString)
        receiveBytes(value, source: src)
    }
}
