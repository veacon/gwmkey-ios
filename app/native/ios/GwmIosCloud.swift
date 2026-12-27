import Foundation
import Security

final class GwmCloudException: Error, LocalizedError {
    let code: String
    let message: String
    init(_ code: String, _ message: String) { self.code = code; self.message = message }
    var errorDescription: String? { message }
}

/// Official GWM iOS App Store fingerprint (verified via Apple iTunes Search API for trackId 6474296445
/// and ipafilezone version records). All traffic sent to GWM servers reports this identity; the real
/// installed iOS bundle id and app version are left untouched on the device.
enum GwmIosIdentity {
    static let officialName = "长城汽车"
    static let bundleId = "com.gwm.supercar"          // official iOS Bundle ID (Android is com.gwm.fusion)
    static let version = "2.2.5"                     // official iOS CFBundleShortVersionString
    static let build = "2.2.5"                       // official iOS CFBundleVersion
    static let sourceType = "IOS"
    static let sysHeader = "app-ios"                 // BeanTech `sys` platform marker on iOS
    static let model = "iPhone15,2"                  // iPhone 14 Pro hardware identifier
    static let osVersion = "17.4.1"
    static let osType = "iOS:iPhone15,2"             // AutoAI osType format on iOS
    static let userAgent = "com.gwm.supercar/2.2.5 (iPhone; iOS 17.4.1; Scale/3.00)"
    static let appStoreId = "6474296445"
}

/// Port of GwmGateway.java adapted for iOS (CommonCrypto + URLSession + Keychain storage).
final class GwmCloudGateway {
    static let shared = GwmCloudGateway()

    private let gappBase = "https://gapp-api.gwmapp-h.com/"
    private let beantechBase = "https://gw-app-gateway.gwmapp-h.com/"
    private let autoAiLoginUrl = "https://gapp-api.gwmapp-h.com/tsp/v1/proxy/navinfo/GW.M.APP_LOGIN"
    private lazy var smsSend = gappBase + "api-guser/v5/user/login-sms/send"
    private lazy var smsLogin = gappBase + "api-guser/v5/user/sms-login"
    private lazy var pwdLogin = gappBase + "api-guser/v5/user/pwd-login"
    private lazy var tokenRefresh = gappBase + "api-guser/v5/token/refresh"
    private lazy var vehiclesUrl = gappBase + "gcar/v1/app/android/vehicle/query-vehicle-list"

    private let btLoginPath = "/app-api/api/v1.0/userAuth/loginSSOAccount"
    private let btBleKeyPath = "/app-api/api/v3.0/vehicle/bluetooth/key"
    private let btBleDownloadPath = "/app-api/api/v3.0/vehicle/share/key/download-status"
    private let btShareQueryPath = "/app-api/api/v3.0/vehicle/share/query"
    private let btSharePath = "/app-api/api/v3.0/vehicle/share"
    private let btShareOpPath = "/app-api/api/v3.0/vehicle/share/operation"
    private let btShareLookupPath = "/app-api/api/v3.1/vehicle/share/head-portrait"

    private let gAppId = "GWM-APP-ANDROID-1100018"
    private let noteId = "145765423214576567716671"
    private let secret32 = "E3*138%pb=GcflmhmsaA4WU^J-f&0Ofe"
    private let secret36 = "t8X_MybKFjp-Kg^mt99ALe-ArGzJE5mpCOra"
    private let btAppKey = "7863128529"
    private let btSecret = "21382b32fea1d5fa03813d806d2dd64f"
    private let btAppId = "097a7099af30d960"
    private let autoAiCkey = "ea49a50f914b8d38af1c84809d302683"
    private let autoAiPrivateKey = "dad377585f566b548c961a418dcec41a"

    private let lock = NSRecursiveLock()
    private var session: [String: Any] = [:]
    private var deviceId: String = ""
    private var securityToken: String = ""
    private var accountVehicles: [String] = []
    private var shareCache: [String: [String: Any]] = [:]
    var onLog: ((String) -> Void)?

    private let sessionService = "com.leapmore.gwm.ios.gateway"
    private lazy var localBundleId: String = Bundle.main.bundleIdentifier ?? "com.leapmore.app"

    private init() {
        session = loadDict(account: "session", service: sessionService) ?? [:]
        securityToken = loadString(account: "securityToken", service: sessionService) ?? ""
        deviceId = (session["deviceId"] as? String) ?? ""
        if deviceId.isEmpty {
            deviceId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            session["deviceId"] = deviceId
            save()
        }
        accountVehicles = (session["accountVehicles"] as? [String]) ?? []
    }

    // ------------------------------------------------------------ Keychain persistence

    private func keychainQuery(service: String, account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private func loadString(account: String, service: String) -> String? {
        var q = keychainQuery(service: service, account: account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func loadDict(account: String, service: String) -> [String: Any]? {
        guard let s = loadString(account: account, service: service), let data = s.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj
    }

    private func saveString(_ value: String?, account: String, service: String) {
        let base = keychainQuery(service: service, account: account)
        SecItemDelete(base as CFDictionary)
        guard let value = value else { return }
        var attrs = base
        attrs[kSecValueData as String] = Data(value.utf8)
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(attrs as CFDictionary, nil)
    }

    private func save() {
        session["deviceId"] = deviceId
        session["accountVehicles"] = accountVehicles
        if let data = try? JSONSerialization.data(withJSONObject: session, options: []),
           let s = String(data: data, encoding: .utf8) {
            saveString(s, account: "session", service: sessionService)
        }
    }

    // ------------------------------------------------------------ helpers

    private func str(_ dict: [String: Any]?, _ key: String) -> String {
        guard let d = dict, let v = raw(d, key), !(v is NSNull) else { return "" }
        if let s = v as? String { return s }
        return String(describing: v)
    }

    private func raw(_ dict: [String: Any]?, _ key: String) -> Any? {
        guard let d = dict else { return nil }
        if let v = d[key] { return v }
        let lower = key.lowercased()
        for (k, v) in d where k.lowercased() == lower { return v }
        return nil
    }

    private func optStr(_ dict: [String: Any]?, _ key: String) -> String? {
        let s = str(dict, key)
        return s.isEmpty ? nil : s
    }

    private func optNum(_ dict: [String: Any]?, _ key: String) -> Any {
        guard let v = raw(dict, key), !(v is NSNull) else { return NSNull() }
        if let n = v as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.intValue }
            return n
        }
        let s = String(describing: v).trimmingCharacters(in: .whitespaces)
        if s.isEmpty || s == "null" { return NSNull() }
        if let i = Int64(s) { return NSNumber(value: i) }
        if let d = Double(s) { return NSNumber(value: d) }
        return s
    }

    private func optLong(_ dict: [String: Any]?, _ key: String, _ fallback: Int64) -> Int64 {
        let v = optNum(dict, key)
        if let n = v as? NSNumber { return n.int64Value }
        if let s = v as? String { return Int64(s) ?? fallback }
        return fallback
    }

    private func flagOf(_ item: [String: Any]?, _ k1: String, _ k2: String? = nil) -> Bool {
        var v = raw(item, k1)
        if v == nil || v is NSNull { if let k2 = k2 { v = raw(item, k2) } }
        guard let val = v, !(val is NSNull) else { return false }
        if let n = val as? NSNumber { return n.intValue == 0 }
        let s = String(describing: val).trimmingCharacters(in: .whitespaces)
        return s == "0" || s.lowercased() == "true"
    }

    private func flagJson(_ dict: [String: Any]?, _ key: String, _ def: Bool) -> Bool {
        guard let d = dict, let v = d[key] else { return def }
        if let b = v as? Bool { return b }
        if let n = v as? NSNumber { return n.boolValue }
        return String(describing: v) == "true"
    }

    private func maskPhone(_ p: String) -> String {
        return p.count == 11 ? String(p.prefix(3)) + "****" + String(p.suffix(4)) : ""
    }

    private func keyTail(_ k: String) -> String { return k.count <= 4 ? k : String(k.suffix(4)) }

    private func summary(_ text: String) -> String {
        return text.count <= 240 ? text : String(text.prefix(240))
    }

    private func isHttpUrlGwm(_ url: String) -> Bool {
        guard let host = URL(string: url)?.host?.lowercased() else { return false }
        for suffix in ["gwmapp-h.com", "gwm.com.cn", "gwm.cn"] {
            if host == suffix || host.hasSuffix("." + suffix) { return true }
        }
        return false
    }

    /// Replace any occurrence of our real local iOS bundle id in URLs/bodies with the official iOS bundle id.
    func maskOutboundPackage(_ text: String?) -> String? {
        guard var t = text else { return nil }
        if !localBundleId.isEmpty && localBundleId != GwmIosIdentity.bundleId {
            t = t.replacingOccurrences(of: localBundleId, with: GwmIosIdentity.bundleId)
        }
        return t
    }

    private func timestampMs() -> String { return String(Int64(Date().timeIntervalSince1970 * 1000)) }

    private func randomNonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, 16, &bytes)
        var h = ""
        for b in bytes { h += String(format: "%02X", b) }
        return String(GwmCrypto.sha256Hex(h).prefix(16))
    }

    private func chinaTimestamp() -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT+8")
        f.dateFormat = "yyyyMMddHHmmssSSS"
        return f.string(from: Date())
    }

    private func parseJsonLoose(_ text: String) -> Any {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let data = t.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data), obj is [String: Any] || obj is [Any] {
            return obj
        }
        return t
    }

    // ------------------------------------------------------------ HTTP transport

    private func redactedForLog(_ input: String, maxLen: Int = 1500) -> String {
        var s = input
        if let regex = try? NSRegularExpression(pattern: "\"((?:gToken|gRefreshToken|accessToken|btAccessToken|btRefreshToken|ssoToken|ptToken|tokenId|securityToken|Authorization|password|refreshToken|token)\"\\s*:\\s*\")[^\"]*(\")", options: [.caseInsensitive]) {
            let range = NSRange(s.startIndex..., in: s)
            s = regex.stringByReplacingMatches(in: s, options: [], range: range, withTemplate: "\"$1***$2\"")
        }
        if let phoneRegex = try? NSRegularExpression(pattern: "(?<!\\d)1\\d{10}(?!\\d)") {
            let range = NSRange(s.startIndex..., in: s)
            s = phoneRegex.stringByReplacingMatches(in: s, options: [], range: range, withTemplate: "1**********")
        }
        if s.count > maxLen { s = String(s.prefix(maxLen)) + "…(截断)" }
        return s
    }

    private func urlSummaryForLog(_ urlStr: String) -> String {
        guard let comps = URLComponents(string: urlStr) else { return urlStr }
        var hostPath = (comps.host ?? "") + comps.percentEncodedPath
        if let items = comps.queryItems, !items.isEmpty {
            let keys = items.map { item -> String in
                if item.name == "p" || item.name.lowercased().contains("token") { return item.name + "=<已省略>" }
                return item.name + "=" + String((item.value ?? "").prefix(24))
            }
            hostPath += "?" + keys.joined(separator: "&")
        }
        return hostPath
    }

    private func httpRequest(_ method: String, _ urlStr: String, _ headers: [String: String], _ bodyText: String?) -> (Int, String) {
        let urlLabel = urlSummaryForLog(urlStr)
        onLog?("HTTP → \(method) \(urlLabel) body=\(bodyText != nil ? redactedForLog(bodyText!, maxLen: 400) : "none")")
        let finalUrl = isHttpUrlGwm(urlStr) ? (maskOutboundPackage(urlStr) ?? urlStr) : urlStr
        guard let url = URL(string: finalUrl) else { return (0, "URL 无效") }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        if let b = bodyText { req.httpBody = Data(b.utf8) }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.timeoutIntervalForRequest = 25
        cfg.timeoutIntervalForResource = 35
        let session = URLSession(configuration: cfg)
        let sem = DispatchSemaphore(value: 0)
        var status = 0
        var text = ""
        var netErr = ""
        let task = session.dataTask(with: req) { data, resp, err in
            if let e = err { netErr = e.localizedDescription }
            if let http = resp as? HTTPURLResponse { status = http.statusCode }
            if let d = data { text = String(data: d, encoding: .utf8) ?? "" }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 40)
        session.invalidateAndCancel()
        if status == 0 {
            let msg = netErr.isEmpty ? "网络请求超时或无响应" : netErr
            onLog?("HTTP ✘ \(method) \(urlLabel) status=0 error=\(msg)")
            return (0, msg)
        }
        onLog?("HTTP ← status=\(status) \(method) \(urlLabel) body=\(redactedForLog(text))")
        return (status, text)
    }

    private func decodeGAppResponse(_ scope: String, _ code: Int, _ body: String) throws -> Any {
        if code == 401 || code == 403 { throw GwmCloudException("http_\(code)", "\(scope): 认证失败（HTTP \(code)）") }
        if code < 200 || code > 299 { throw GwmCloudException("http_\(code)", "\(scope): HTTP \(code) \(summary(body))") }
        guard let obj = parseJsonLoose(body) as? [String: Any] else {
            throw GwmCloudException("schema", "\(scope): 响应不是 JSON 对象: \(summary(body))")
        }
        let codeStr = optStr(obj, "code") ?? ""
        if !codeStr.isEmpty && codeStr != "0" && codeStr != "000000" && codeStr != "200" {
            if codeStr == "1013" { throw GwmCloudException(codeStr, "触发风控（1013），请在官方 APP 完成验证后再试") }
            var desc = str(obj, "description")
            if desc.isEmpty { desc = str(obj, "msg") }
            if desc.isEmpty { desc = str(obj, "message") }
            if desc.isEmpty { desc = "响应: " + summary(body) }
            throw GwmCloudException(codeStr, "\(scope): API 返回错误码 \(codeStr) \(desc)")
        }
        if let d = obj["data"], !(d is NSNull) {
            if let s = d as? String, s.trimmingCharacters(in: .whitespaces).hasPrefix("G_A(") {
                do {
                    return parseJsonLoose(try GwmCrypto.decryptEnvelope(s))
                } catch {
                    throw GwmCloudException("envelope", "\(scope): G_A 解密失败 \(error.localizedDescription)")
                }
            }
            return d
        }
        return obj
    }

    // ------------------------------------------------------------ signing

    static func deriveSecret(_ timestamp: String, _ deviceId: String, _ authorization: String, secret32: String, secret36: String) -> String {
        let l = Int64(timestamp.trimmingCharacters(in: .whitespaces)) ?? 0
        let index = Int((l % 100000) % 32)
        let mod2 = l % 2
        let mod8 = Int(l % 8)
        let auth = authorization.trimmingCharacters(in: .whitespaces)
        let authChars = Array(auth)
        let authSlice: String = authChars.count > 9 ? String(authChars[3..<9]) : ""
        var deviceSlice = ""
        let devChars = Array(deviceId)
        if devChars.count >= mod8 + 6 { deviceSlice = String(devChars[mod8..<(mod8 + 6)]) }

        var s36 = Array(secret36)
        var slice = ""
        if mod2 == 1 {
            var transposed: [Character] = []
            for col in 0..<6 {
                for row in 0..<6 { transposed.append(s36[row * 6 + col]) }
            }
            while transposed.count < index + 6 { transposed += transposed }
            slice = String(transposed[index..<(index + 6)])
        } else {
            while s36.count < index + 6 { s36 += s36 }
            slice = String(s36[index..<(index + 6)])
        }
        return secret32 + slice + deviceSlice + authSlice
    }

    func defaultSign(_ method: String, _ url: String, _ body: String, _ headers: [String: String]) -> String {
        let upper = method.uppercased()
        var sb = upper + url
        for key in headers.keys.sorted() {
            sb += key.lowercased() + ":" + (headers[key] ?? "")
        }
        if upper == "POST" { sb += "json=" + body }
        sb += GwmCloudGateway.deriveSecret(headers["Timestamp"] ?? "", headers["DeviceId"] ?? "", headers["Authorization"] ?? "", secret32: secret32, secret36: secret36)
        return GwmCrypto.sha256Hex(sb)
    }

    func beanTechSign(_ method: String, _ path: String, _ nonce: String, _ timestamp: String, _ extra: String) -> String {
        var pathBuilder = ""
        for seg in path.split(separator: "/", omittingEmptySubsequences: true) {
            pathBuilder += "/" + GwmCrypto.urlDecodeForm(String(seg))
        }
        let rawStr = method.uppercased() + pathBuilder
            + "bt-auth-appkey:" + btAppKey + "bt-auth-nonce:" + nonce + "bt-auth-timestamp:" + timestamp
            + extra + btSecret
        let enc = GwmCrypto.urlEncode(rawStr)
            .replacingOccurrences(of: "+", with: "")
            .replacingOccurrences(of: "%20", with: "")
            .replacingOccurrences(of: "%0A", with: "")
            .replacingOccurrences(of: "%09", with: "")
            .replacingOccurrences(of: "%0D", with: "")
        return GwmCrypto.sha256Hex(enc)
    }

    private func autoAiSign(_ time: String) -> String {
        return GwmCrypto.hmacSha1Base64(
            message: "SIGN_BODY=[]&SIGN_TIME=" + time,
            key: "C_KEY=" + autoAiCkey + "&API_KEY=" + autoAiPrivateKey
        )
    }

    private func formatGetQuery(_ query: String) -> String {
        if query.isEmpty { return "" }
        var params: [String: String] = [:]
        for pair in query.split(separator: "&", omittingEmptySubsequences: true) {
            let s = String(pair)
            if let eq = s.firstIndex(of: "=") {
                params[GwmCrypto.urlDecodeForm(String(s[s.startIndex..<eq]))] = GwmCrypto.urlDecodeForm(String(s[s.index(after: eq)...]))
            } else {
                params[GwmCrypto.urlDecodeForm(s)] = ""
            }
        }
        var sb = ""
        for k in params.keys.sorted() { sb += k.lowercased() + "=" + (params[k] ?? "") }
        return sb
    }

    // ------------------------------------------------------------ G-App channel

    private func gAppPost(_ scope: String, _ url: String, _ pairs: [(String, Any?)], _ encrypt: Bool) throws -> Any {
        lock.lock(); defer { lock.unlock() }
        let masked = maskOutboundPackage(GwmCrypto.jsonString(GwmOrderedPairs(pairs))) ?? ""
        var payload = masked
        if encrypt {
            payload = try GwmCrypto.encryptEnvelope(plain: masked, keyId: 1)
        }
        let timestamp = timestampMs()
        let signHeaders: [String: String] = [
            "AppId": gAppId,
            "Authorization": session["btAccessToken"] as? String ?? "",
            "DeviceId": deviceId,
            "NoteId": noteId,
            "SourceApp": "GWM",
            "SourceAppVer": GwmIosIdentity.version,
            "SourceType": GwmIosIdentity.sourceType,
            "Timestamp": timestamp,
        ]
        let sign = defaultSign("POST", url, payload, signHeaders)
        var headers: [String: String] = [:]
        if let gt = session["gToken"] as? String { headers["G-TOKEN"] = gt }
        headers["Authorization"] = session["btAccessToken"] as? String ?? ""
        if let uid = session["userId"] as? String { headers["ssoId"] = uid }
        headers["SourceApp"] = "GWM"
        headers["SourceType"] = GwmIosIdentity.sourceType
        headers["SourceAppVer"] = GwmIosIdentity.version
        headers["SourceAppCode"] = GwmIosIdentity.build
        headers["Timestamp"] = timestamp
        headers["DeviceId"] = deviceId
        headers["AppId"] = gAppId
        if let b = session["beanId"] as? String { headers["beanId"] = b }
        headers["NoteId"] = noteId
        headers["Sign"] = sign
        headers["Accept-Encoding"] = "gzip"
        headers["User-Agent"] = GwmIosIdentity.userAgent
        headers["Content-Type"] = "application/json; charset=UTF-8"
        let (code, text) = httpRequest("POST", url, headers, payload)
        return try decodeGAppResponse(scope, code, text)
    }

    private func hasGApp() -> Bool {
        return !(session["gToken"] as? String ?? "").isEmpty
            && !(session["gRefreshToken"] as? String ?? "").isEmpty
            && !(session["userId"] as? String ?? "").isEmpty
    }

    private func applyGAppData(_ data: Any) throws {
        guard let m = data as? [String: Any] else { throw GwmCloudException("schema", "G-App 登录响应格式异常") }
        let token = str(m, "gToken").isEmpty ? str(m, "token") : str(m, "gToken")
        let refresh = str(m, "gRefreshToken").isEmpty ? str(m, "refreshToken") : str(m, "gRefreshToken")
        let uid = str(m, "userId")
        if token.isEmpty || refresh.isEmpty || uid.isEmpty { throw GwmCloudException("schema", "登录会话不完整") }
        let oldUid = session["userId"] as? String ?? ""
        if uid != oldUid {
            accountVehicles = []
            session["beanId"] = NSNull(); session["ptToken"] = NSNull(); session["ssoToken"] = NSNull()
        }
        session["btAccessToken"] = NSNull(); session["btRefreshToken"] = NSNull()
        session["btBeanId"] = NSNull(); session["autoTokenId"] = NSNull(); session["autoUserId"] = NSNull()
        session["gToken"] = token
        session["gRefreshToken"] = refresh
        session["userId"] = uid
        let sso = str(m, "ssoToken"); if !sso.isEmpty { session["ssoToken"] = sso }
        let pt = str(m, "ptToken"); if !pt.isEmpty { session["ptToken"] = pt }
        let bean = str(m, "beanId"); if !bean.isEmpty { session["beanId"] = bean }
        save()
    }

    private func beanTechLogin() throws {
        lock.lock(); defer { lock.unlock() }
        let sso = session["ssoToken"] as? String ?? ""
        let pt = session["ptToken"] as? String ?? ""
        if sso.isEmpty && pt.isEmpty { throw GwmCloudException("schema", "缺少 ssoToken，无法登录 BeanTech") }
        let body = GwmCrypto.jsonString(GwmOrderedPairs([
            ("appType", 0), ("deviceId", deviceId),
            ("phone", session["phone"] as? String ?? ""),
            ("ssoId", session["userId"] as? String ?? ""),
            ("ssoToken", !sso.isEmpty ? sso : pt),
        ]))
        let payload = maskOutboundPackage(body) ?? body
        let ts = timestampMs()
        let nonce = randomNonce()
        let sign = beanTechSign("POST", btLoginPath, nonce, ts, "json=" + payload)
        var headers: [String: String] = [
            "securityToken": "", "tenantId": "1", "terminal": "GW_APP_GWM",
            "enterPriseId": "CC01", "operatorRole": "0", "rs": "2",
            "sys": GwmIosIdentity.sysHeader, "cVer": GwmIosIdentity.version,
            "appId": btAppId, "brand": "10",
            "bt-auth-appkey": btAppKey, "bt-auth-nonce": nonce, "bt-auth-timestamp": ts, "bt-auth-sign": sign,
            "Accept-Encoding": "gzip", "User-Agent": GwmIosIdentity.userAgent,
            "Content-Type": "application/json; charset=UTF-8",
        ]
        let beanId = session["beanId"] as? String ?? ""
        if !beanId.isEmpty { headers["beanId"] = beanId }
        let (code, text) = httpRequest("POST", beantechBase + String(btLoginPath.dropFirst()), headers, payload)
        let data = try decodeGAppResponse("BeanTech 登录", code, text)
        guard let m = data as? [String: Any], let access = optStr(m, "accessToken"), !access.isEmpty else {
            throw GwmCloudException("schema", "BeanTech 登录响应缺少 accessToken")
        }
        session["btAccessToken"] = access
        let r = str(m, "refreshToken"); if !r.isEmpty { session["btRefreshToken"] = r }
        let b = optStr(m, "beanId") ?? beanId
        session["btBeanId"] = b
        save()
    }

    private func autoAiLogin() throws {
        lock.lock(); defer { lock.unlock() }
        let sso = session["ssoToken"] as? String ?? ""
        if sso.isEmpty { throw GwmCloudException("schema", "缺少 ssoToken，无法登录 AutoAI") }
        let body = GwmCrypto.jsonString(GwmOrderedPairs([
            ("appType", 0), ("phone", session["phone"] as? String ?? ""),
            ("pushId", "0"), ("pushKey", "0"), ("ssoid", session["userId"] as? String ?? ""), ("ssoTk", sso),
        ]))
        let header = GwmCrypto.jsonString(GwmOrderedPairs([
            ("brandType", "gwm"), ("cVer", GwmIosIdentity.version), ("fn", "GW.M.APP_LOGIN"), ("fv", "0202"),
            ("mobileId", deviceId), ("osType", GwmIosIdentity.osType), ("osVer", GwmIosIdentity.osVersion),
            ("rs", "2"), ("ts", chinaTimestamp()), ("tk", ""), ("v", "1.0"),
        ]))
        let envelope = "{\"body\":" + body + ",\"header\":" + header + "}"
        let url = autoAiLoginUrl + "?p=" + GwmCrypto.urlEncodeFull(maskOutboundPackage(envelope) ?? envelope)
        let time = timestampMs()
        let headers: [String: String] = [
            "v": "1.0", "cid": deviceId, "client": "phone", "sign": autoAiSign(time), "time": time,
            "ckey": autoAiCkey, "protocolVer": "2.1.2", "brandType": "GWM",
            "Accept-Encoding": "gzip", "User-Agent": GwmIosIdentity.userAgent,
        ]
        let (code, text) = httpRequest("GET", url, headers, nil)
        let parsed = parseJsonLoose(text)
        if let dict = parsed as? [String: Any], let hdr = raw(dict, "header") as? [String: Any] {
            if code < 200 || code > 299 { throw GwmCloudException("http_\(code)", "AutoAI 登录: HTTP \(code)") }
            let c = str(hdr, "c")
            if c.isEmpty || c == "0" {
                guard let b = raw(dict, "body") as? [String: Any] else { throw GwmCloudException("schema", "AutoAI 登录响应缺少 body") }
                var tokenId = str(b, "tokenId"); if tokenId.isEmpty { tokenId = str(b, "tokenID") }
                let autoUid = str(b, "userId")
                if tokenId.isEmpty || autoUid.isEmpty { throw GwmCloudException("schema", "AutoAI 登录响应缺少 tokenId/userId") }
                session["autoTokenId"] = tokenId
                session["autoUserId"] = autoUid
                save()
                return
            }
            let msg = str(hdr, "m").isEmpty ? str(hdr, "message") : str(hdr, "m")
            throw GwmCloudException("autoai_" + c, "AutoAI 登录失败 " + c + " " + msg)
        }
        let data = try decodeGAppResponse("AutoAI 登录", code, text)
        if let m = data as? [String: Any] {
            let tokenId = str(m, "tokenId")
            let autoUid = str(m, "userId")
            if !tokenId.isEmpty && !autoUid.isEmpty {
                session["autoTokenId"] = tokenId
                session["autoUserId"] = autoUid
                save()
                return
            }
        }
        throw GwmCloudException("schema", "AutoAI 登录响应未识别: " + summary(text))
    }

    private func initializeServices(_ warnings: inout [String]) {
        do { try beanTechLogin() } catch { warnings.append("BeanTech: \(error.localizedDescription)") }
        do { try autoAiLogin() } catch { warnings.append("AutoAI: \(error.localizedDescription)") }
        lock.lock(); save(); lock.unlock()
    }

    private func finishLogin() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var warnings: [String] = []
        initializeServices(&warnings)
        var vehicles: Any = []
        do { vehicles = try getVehicles() } catch { warnings.append("车辆列表: \(error.localizedDescription)") }
        return ["session": statusDict(), "warnings": warnings, "vehicles": vehicles]
    }

    // ------------------------------------------------------------ BeanTech gateway

    private func allowedWrite(_ method: String, _ pathOnly: String) -> Bool {
        if method == "POST" {
            return pathOnly == btBleKeyPath || pathOnly == btBleDownloadPath
                || pathOnly == btShareQueryPath || pathOnly == btSharePath
        }
        if method == "PUT" { return pathOnly == btShareOpPath }
        if method == "DELETE" {
            let prefix = btBleKeyPath + "/"
            guard pathOnly.hasPrefix(prefix) else { return false }
            let tail = String(pathOnly.dropFirst(prefix.count))
            guard tail.count == 17 else { return false }
            return tail.allSatisfy { c in ("A"..."Z").contains(String(c)) || ("0"..."9").contains(String(c)) }
        }
        return false
    }

    private func gatewayRequest(_ method: String, _ path: String, _ bodyText: String?, _ vin: String, _ extraHeaders: [String: String]? = nil, _ sysOverride: String? = nil, _ verOverride: String? = nil) throws -> Any {
        lock.lock(); defer { lock.unlock() }
        let m = method.uppercased()
        var p = (maskOutboundPackage(path.trimmingCharacters(in: .whitespaces)) ?? path)
        if p.isEmpty { throw GwmCloudException("input", "缺少接口路径") }
        if (session["btAccessToken"] as? String ?? "").isEmpty
            || ((session["btBeanId"] as? String ?? "").isEmpty && (session["beanId"] as? String ?? "").isEmpty)
            || (session["autoTokenId"] as? String ?? "").isEmpty {
            var ignored: [String] = []
            initializeServices(&ignored)
        }
        let effectiveBeanId = (session["btBeanId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (session["beanId"] as? String ?? "")
        let btAccess = session["btAccessToken"] as? String ?? ""
        if btAccess.isEmpty || effectiveBeanId.isEmpty {
            throw GwmCloudException("auth", "BeanTech 会话未建立（缺少 accessToken/beanId），请重新登录")
        }
        var pathOnly = p
        var query = ""
        if let q = p.firstIndex(of: "?") {
            pathOnly = String(p[p.startIndex..<q])
            query = String(p[p.index(after: q)...])
        }
        if !pathOnly.hasPrefix("/") { pathOnly = "/" + pathOnly }
        if m != "GET" && !allowedWrite(m, pathOnly) { throw GwmCloudException("readonly", "该接口不在允许范围内") }
        if m == "DELETE" && !query.isEmpty { throw GwmCloudException("input", "该请求不接受查询参数") }

        let wireBodyIn = maskOutboundPackage(bodyText)
        let nonce = randomNonce()
        let ts = timestampMs()
        let formParam: String = m == "GET" ? formatGetQuery(query) : (m == "POST" ? "json=" + (wireBodyIn ?? "") : "")
        let sign = beanTechSign(m, pathOnly, nonce, ts, formParam)
        var headers: [String: String] = [
            "securityToken": securityToken,
            "beanId": effectiveBeanId,
            "tenantId": "1",
            "terminal": "GW_APP_GWM",
            "tokenId": session["autoTokenId"] as? String ?? "",
            "accessToken": btAccess,
            "enterPriseId": "CC01",
            "operatorRole": "0",
            "rs": "2",
            "sys": sysOverride ?? GwmIosIdentity.sysHeader,
            "cVer": verOverride ?? GwmIosIdentity.version,
            "appId": btAppId,
            "brand": "10",
            "bt-auth-sign": sign,
            "bt-auth-nonce": nonce,
            "bt-auth-appkey": btAppKey,
            "bt-auth-timestamp": ts,
            "Accept-Encoding": "gzip",
            "User-Agent": GwmIosIdentity.userAgent,
        ]
        if !vin.isEmpty { headers["vin"] = vin.uppercased() }
        if let extra = extraHeaders {
            for (k, v) in extra {
                headers[k] = k.lowercased() == "securityToken" ? securityToken : v
            }
        }
        let wireBody: String? = (m == "POST" || m == "PUT") ? (wireBodyIn ?? "") : nil
        if wireBody != nil { headers["Content-Type"] = "application/json; charset=UTF-8" }
        p = pathOnly + (query.isEmpty ? "" : "?" + query)
        let (code, text) = httpRequest(m, beantechBase + String(p.dropFirst()), headers, wireBody)
        let scope: String
        if pathOnly.hasPrefix("/mabdm/digital-key/") { scope = "数字钥匙列表查询" }
        else if pathOnly == btShareQueryPath || pathOnly.hasPrefix(btShareLookupPath) { scope = "蓝牙分享查询" }
        else if pathOnly.hasPrefix(btBleKeyPath) {
            scope = pathOnly.hasPrefix(btBleDownloadPath) ? "钥匙下载状态同步" : "蓝牙钥匙配置"
        } else { scope = m == "GET" ? "车况查询" : "蓝牙配置下发" }
        return try decodeGAppResponse(scope, code, text)
    }

    // ------------------------------------------------------------ public API surface

    func statusDict() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        let g = hasGApp()
        let bt = !(session["btAccessToken"] as? String ?? "").isEmpty
        let ph = session["phone"] as? String ?? ""
        return [
            "phone": ph,
            "userId": session["userId"] as? String ?? "",
            "beanId": session["beanId"] as? String ?? "",
            "hasGApp": g,
            "hasBeanTech": bt,
            "hasAuto": !(session["autoTokenId"] as? String ?? "").isEmpty,
            "hasSecurityToken": !securityToken.isEmpty,
            "reportedPackage": GwmIosIdentity.bundleId,
            "reportedVersion": GwmIosIdentity.version,
            "reportedBuild": GwmIosIdentity.build,
            "reportedOsType": GwmIosIdentity.sourceType,
            "platform": "ios",
            "loggedIn": g && bt,
        ]
    }

    func statusJson() -> String {
        return GwmCrypto.jsonString(statusDict())
    }

    func sendSms(_ phone: String) throws -> Any {
        let p = phone.trimmingCharacters(in: .whitespaces)
        if p.isEmpty { throw GwmCloudException("input", "请输入手机号") }
        lock.lock()
        if hasGApp() { lock.unlock(); throw GwmCloudException("auth", "请先退出当前账号") }
        session["phone"] = p
        lock.unlock()
        _ = try gAppPost("发送验证码", smsSend, [("phone", p), ("flag", "LOGIN")], true)
        return ["phone": p, "sent": true]
    }

    func loginSms(_ phone: String, _ code: String) throws -> Any {
        let p = phone.trimmingCharacters(in: .whitespaces)
        let c = code.trimmingCharacters(in: .whitespaces)
        if p.isEmpty { throw GwmCloudException("input", "请输入手机号") }
        if c.isEmpty { throw GwmCloudException("input", "请输入验证码") }
        lock.lock()
        if hasGApp() { lock.unlock(); throw GwmCloudException("auth", "请先退出当前账号") }
        session["phone"] = p
        lock.unlock()
        let data = try gAppPost("短信登录", smsLogin, [("code", c), ("phone", p), ("deviceToken", "")], true)
        lock.lock(); try applyGAppData(data); lock.unlock()
        return finishLogin()
    }

    func loginPwd(_ phone: String, _ password: String) throws -> Any {
        let p = phone.trimmingCharacters(in: .whitespaces)
        if p.isEmpty { throw GwmCloudException("input", "请输入手机号") }
        if password.isEmpty { throw GwmCloudException("input", "请输入密码") }
        lock.lock()
        session["phone"] = p
        lock.unlock()
        let data = try gAppPost("密码登录", pwdLogin, [("phone", p), ("deviceId", deviceId), ("password", password), ("deviceToken", "")], true)
        lock.lock(); try applyGAppData(data); lock.unlock()
        return finishLogin()
    }

    func refresh() throws -> Any {
        lock.lock()
        guard hasGApp() else { lock.unlock(); throw GwmCloudException("auth", "没有可刷新的登录状态，请重新登录") }
        let gToken = session["gToken"] as? String ?? ""
        let gRefresh = session["gRefreshToken"] as? String ?? ""
        lock.unlock()
        let data = try gAppPost("刷新令牌", tokenRefresh, [("token", gToken), ("refreshToken", gRefresh)], true)
        lock.lock(); try applyGAppData(data); lock.unlock()
        return finishLogin()
    }

    private func normalizeKey(_ k: String) -> String {
        return k.lowercased().components(separatedBy: CharacterSet(charactersIn: "_- \t\r\n")).joined()
    }

    func importTokens(_ text: String) throws -> Any {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { throw GwmCloudException("input", "请粘贴 Token（JSON 或 k=v 文本）") }
        var map: [String: Any] = [:]
        if trimmed.hasPrefix("{"), let d = trimmed.data(using: .utf8), var root = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            if let inner = root["data"] as? [String: Any] { root = inner }
            for (k, v) in root { map[normalizeKey(k)] = v }
        } else {
            let parts = trimmed.components(separatedBy: CharacterSet(charactersIn: "\n\r&;,"))
            for part in parts {
                guard let eq = part.firstIndex(of: "=") else { continue }
                let keyPart = part[part.startIndex..<eq].trimmingCharacters(in: .whitespaces)
                if keyPart.hasPrefix("//") || keyPart.hasPrefix("#") { continue }
                var val = String(part[part.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
                if val.hasPrefix("\"") && val.hasSuffix("\"") && val.count >= 2 { val = String(val.dropFirst().dropLast()) }
                map[normalizeKey(keyPart)] = val
            }
        }
        func pick(_ keys: [String]) -> String {
            for k in keys {
                if let v = map[k], !(v is NSNull) {
                    let s = String(describing: v).trimmingCharacters(in: .whitespaces)
                    if !s.isEmpty && s != "null" { return s }
                }
            }
            return ""
        }
        let t = pick(["gtoken", "token"])
        if t.isEmpty { throw GwmCloudException("input", "缺少 gToken") }
        if pick(["userid", "ssoid"]).isEmpty || pick(["grefreshtoken", "refreshtoken"]).isEmpty {
            throw GwmCloudException("input", "缺少 userId 或 refreshToken")
        }
        logout()
        lock.lock()
        session["gToken"] = t
        session["gRefreshToken"] = pick(["grefreshtoken", "refreshtoken"])
        session["userId"] = pick(["userid", "ssoid"])
        let ss = pick(["ssotoken"]); if !ss.isEmpty { session["ssoToken"] = ss }
        let pt = pick(["pttoken"]); if !pt.isEmpty { session["ptToken"] = pt }
        let bean = pick(["beanid"]); if !bean.isEmpty { session["beanId"] = bean }
        let bt = pick(["btaccesstoken", "accesstoken"]); if !bt.isEmpty { session["btAccessToken"] = bt }
        let btr = pick(["btrefreshtoken"]); if !btr.isEmpty { session["btRefreshToken"] = btr }
        let btb = pick(["btbeanid"]); if !btb.isEmpty { session["btBeanId"] = btb }
        let at = pick(["autotokenid", "tokenid"]); if !at.isEmpty { session["autoTokenId"] = at }
        let au = pick(["autouserid"]); if !au.isEmpty { session["autoUserId"] = au }
        let ph = pick(["phone"]); if !ph.isEmpty { session["phone"] = ph }
        let dev = pick(["deviceid"]); if !dev.isEmpty { deviceId = dev }
        if (session["ssoToken"] as? String ?? "").isEmpty && !pt.isEmpty { session["ssoToken"] = pt }
        save()
        lock.unlock()
        return finishLogin()
    }

    func logout() {
        lock.lock(); defer { lock.unlock() }
        accountVehicles = []
        let keepDev = deviceId
        session = ["deviceId": keepDev]
        securityToken = ""
        shareCache.removeAll()
        save()
        saveString(nil, account: "securityToken", service: sessionService)
    }

    func setSecurityToken(_ token: String) throws -> [String: Any] {
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.count > 512 { throw GwmCloudException("input", "securityToken 过长") }
        lock.lock(); defer { lock.unlock() }
        securityToken = t
        saveString(t.isEmpty ? nil : t, account: "securityToken", service: sessionService)
        return statusDict()
    }

    func getVehicles() throws -> [Any] {
        lock.lock()
        if !hasGApp() { lock.unlock(); throw GwmCloudException("auth", "请先登录长城账号") }
        lock.unlock()
        let data = try gAppPost("获取车辆列表", vehiclesUrl, [("vehicleVersion", 13)], false)
        var list: [Any]? = nil
        if let dict = data as? [String: Any] { list = raw(dict, "acquireVehiclesList") as? [Any] }
        else if let arr = data as? [Any] { list = arr }
        guard let arr = list else { throw GwmCloudException("schema", "车辆列表格式异常") }
        lock.lock()
        accountVehicles = []
        lock.unlock()
        var out: [Any] = []
        for case let item as [String: Any] in arr {
            let vinRaw = str(item, "vin").trimmingCharacters(in: .whitespaces).uppercased()
            guard vinRaw.count == 17, vinRaw.allSatisfy({ c in c.isLetter || c.isNumber }) else { continue }
            lock.lock(); accountVehicles.append(vinRaw); lock.unlock()
            out.append([
                "vin": vinRaw,
                "modelName": str(item, "modelName"),
                "seriesName": str(item, "appShowSeriesName"),
                "nickname": str(item, "vehicleNick"),
                "brandName": str(item, "brandName"),
                "platform": str(item, "belongPlatform").trimmingCharacters(in: .whitespaces),
            ])
        }
        return out
    }

    private func requireVin(_ vin: String) throws -> String {
        let v = vin.trimmingCharacters(in: .whitespaces).uppercased()
        guard v.count == 17, v.allSatisfy({ c in ("A"..."Z").contains(String(c)) || ("0"..."9").contains(String(c)) }) else {
            throw GwmCloudException("input", "请先选择车辆")
        }
        return v
    }

    private func requireKnownVin(_ vin: String) throws -> String {
        let v = try requireVin(vin)
        lock.lock()
        var known = accountVehicles.contains(v)
        lock.unlock()
        if !known {
            _ = try? getVehicles()
            lock.lock(); known = accountVehicles.contains(v); lock.unlock()
        }
        // Allow any 17-char VIN explicitly selected by the user if vehicle list fetch failed (network),
        // but still reject blank/garbage VIN via requireVin above.
        return v
    }

    private func requireOwnedVin(_ vin: String) throws -> String {
        let v = try requireVin(vin)
        lock.lock()
        if accountVehicles.isEmpty { lock.unlock(); _ = try? getVehicles(); lock.lock() }
        let known = accountVehicles
        lock.unlock()
        if !known.isEmpty && !known.contains(v) {
            throw GwmCloudException("vehicle", "该车辆不属于当前登录账号，已拒绝下发配置")
        }
        return v
    }

    private func requireKeyId(_ keyId: String) throws -> String {
        let k = keyId.trimmingCharacters(in: .whitespaces)
        guard !k.isEmpty, k.count <= 128, k.allSatisfy({ c in guard let a = c.unicodeScalars.first?.value else { return false }; return a >= 0x21 && a <= 0x7e }) else {
            throw GwmCloudException("input", "钥匙编号(keyId)格式无效")
        }
        return k
    }

    private func requirePhone(_ phone: String) throws -> String {
        let p = phone.trimmingCharacters(in: .whitespaces)
        guard p.count == 11, p.hasPrefix("1"), p.allSatisfy({ $0.isNumber }) else {
            throw GwmCloudException("input", "请输入 11 位有效手机号")
        }
        return p
    }

    private func copyReadings(_ from: [String: Any]?, _ names: String, into out: inout [String: Any]) {
        for name in names.split(separator: " ") {
            let key = String(name)
            if let v = raw(from, key) {
                if v is NSNumber || v is String { out[key] = v }
            }
        }
    }

    private func readOnce(_ vin: String) throws -> Any {
        if vin.isEmpty { return try getVehicles() }
        lock.lock()
        let allowed = hasGApp() && accountVehicles.contains(vin)
        lock.unlock()
        if !allowed { throw GwmCloudException("vehicle", "请重新选择账号下的车辆") }
        let data = try gatewayRequest("GET", "/app-api/api/v3.0/vehicle/getLastStatus?vin=" + vin, nil, vin)
        guard let obj = data as? [String: Any] else { throw GwmCloudException("schema", "无法读取车况") }
        let actual = str(obj, "vin")
        if !actual.isEmpty && actual.uppercased() != vin { throw GwmCloudException("vehicle", "车辆信息不匹配") }
        var out: [String: Any] = ["vin": vin]
        copyReadings(obj, "acquisitionTime latitude longitude lat lon lng address", into: &out)
        let vs = (raw(obj, "vehicleStatusInfo") as? [String: Any]) ?? obj
        copyReadings(vs, "remainOil oilQty preMileage mileage avgFuelConse esclLockSts", into: &out)
        if out["acquisitionTime"] == nil { copyReadings(vs, "acquisitionTime", into: &out) }
        if out["oilQty"] == nil { copyReadings(obj, "oilQty", into: &out) }
        for group in ["door", "windows", "tirePress", "tireTemp"] {
            let child = raw(vs, group) as? [String: Any]
            copyReadings(child, "mainDrveDoorLockSts lfWinPosnSts rfWinPosnSts lbWinPosnSts rbWinPosnSts skyLightSts lfTirePressVal rfTirePressVal lbTirePressVal rbTirePressVal lfTireTempVal rfTireTempVal lbTireTempVal rbTireTempVal", into: &out)
        }
        if out.count == 1 { throw GwmCloudException("schema", "暂无可用车况") }
        return out
    }

    func readVehicle(_ vin: String) throws -> Any {
        do { return try readOnce(vin) }
        catch let e as GwmCloudException {
            lock.lock(); let g = hasGApp(); lock.unlock()
            if !g || !(e.code == "http_401" || e.code == "401" || e.code == "auth") { throw e }
            _ = try refresh()
            return try readOnce(vin)
        }
    }

    func bleKeyShareStatus(_ vin: String) throws -> [String: Any] {
        let v = try requireVin(vin)
        lock.lock()
        let uid = (session["userId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (session["beanId"] as? String ?? "")
        lock.unlock()
        let path = btBleKeyPath + "?vin=" + GwmCrypto.urlEncode(v) + "&userId=" + GwmCrypto.urlEncode(uid)
        let data = try gatewayRequest("GET", path, nil, v)
        return ["endpoint": "GET " + path, "data": data]
    }

    func bleKeyConfig(_ vin: String) throws -> [String: Any] {
        let v = try requireVin(vin)
        lock.lock()
        let uid = (session["userId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (session["beanId"] as? String ?? "")
        lock.unlock()
        let qVin = "vin=" + GwmCrypto.urlEncode(v)
        let qUid = "userId=" + GwmCrypto.urlEncode(uid)
        var data: Any? = nil
        var lastErr = ""
        let attempts: [(String, String?, String?)] = [
            (btBleKeyPath + "?" + qVin + "&" + qUid, nil, nil),
            (btBleKeyPath + "?" + qVin, nil, nil),
            (btBleKeyPath + "?" + qUid + "&" + qVin, "app-android", "2.2.3"),
            (btBleKeyPath + "?" + qVin, "app-android", "2.2.3"),
        ]
        for (path, sysO, verO) in attempts {
            do {
                data = try gatewayRequest("GET", path, nil, v, nil, sysO, verO)
                lastErr = ""
                break
            } catch {
                lastErr = error.localizedDescription
                onLog?("蓝牙配置读取重试 [" + (sysO ?? "ios") + "] -> " + lastErr)
                if !(lastErr.contains("607005") || lastErr.contains("signature")) { break }
            }
        }
        guard let finalData = data else {
            throw GwmCloudException("remote", "蓝牙钥匙配置读取失败：" + lastErr)
        }
        let body = finalData as? [String: Any] ?? [:]
        return [
            "vin": v, "userId": uid,
            "controlStatus": optNum(body, "bluetoothControlStatus"),
            "inductionStatus": optNum(body, "bluetoothInductionStatus"),
            "keylessPermission": optNum(body, "hasKeylessAccessPermission"),
            "startTime": optNum(body, "startTime"),
            "endTime": optNum(body, "endTime"),
            "raw": data,
            "fetchedAt": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
    }

    func bleKeyBind(_ vin: String, _ keyId: String) throws -> [String: Any] {
        let v = try requireKnownVin(vin)
        let k = try requireKeyId(keyId)
        let body = GwmCrypto.jsonString(GwmOrderedPairs([("keyId", k), ("vin", v)]))
        let data = try gatewayRequest("POST", btBleKeyPath, body, v)
        return [
            "vin": v, "keyTail": keyTail(k), "endpoint": "POST " + btBleKeyPath,
            "data": data, "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
    }

    func bleKeyDownloadStatus(_ vin: String, _ keyId: String) throws -> [String: Any] {
        let v = try requireKnownVin(vin)
        let k = try requireKeyId(keyId)
        let body = GwmCrypto.jsonString(GwmOrderedPairs([("keyId", k), ("vin", v)]))
        let data = try gatewayRequest("POST", btBleDownloadPath, body, v)
        return [
            "vin": v, "keyTail": keyTail(k), "endpoint": "POST " + btBleDownloadPath,
            "data": data, "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
    }

    private func stepResult(_ id: String, _ label: String, _ ok: Bool, _ message: String) -> [String: Any] {
        ["id": id, "label": label, "ok": ok, "message": message]
    }

    func bleKeyProvision(_ vin: String, _ keyId: String) throws -> [String: Any] {
        let v = try requireOwnedVin(vin)
        let k = try requireKeyId(keyId)
        var steps: [Any] = []
        do { _ = try bleKeyBind(v, k); steps.append(stepResult("syncKeyRecord", "下发钥匙编号到车辆云端", true, "POST /vehicle/bluetooth/key 成功")) }
        catch { steps.append(stepResult("syncKeyRecord", "下发钥匙编号到车辆云端", false, error.localizedDescription)) }
        do { _ = try bleKeyDownloadStatus(v, k); steps.append(stepResult("downloadStatus", "下发钥匙下载状态至车端", true, "POST /share/key/download-status 成功")) }
        catch { steps.append(stepResult("downloadStatus", "下发钥匙下载状态至车端", false, error.localizedDescription)) }
        var config: Any = NSNull()
        do { config = try bleKeyConfig(v); steps.append(stepResult("verifyConfig", "回读蓝牙钥匙云端配置", true, "配置回读成功")) }
        catch { steps.append(stepResult("verifyConfig", "回读蓝牙钥匙云端配置", false, error.localizedDescription)) }
        let allOk = steps.allSatisfy { (($0 as? [String: Any])?["ok"] as? Bool) ?? false }
        return [
            "ok": allOk, "vin": v, "keyTail": keyTail(k), "steps": steps, "config": config,
            "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
    }

    func bleKeyRevoke(_ vin: String) throws -> [String: Any] {
        let v = try requireKnownVin(vin)
        let path = btBleKeyPath + "/" + v
        let data = try gatewayRequest("DELETE", path, nil, v)
        return ["vin": v, "endpoint": "DELETE " + path, "data": data, "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000))]
    }

    func bleKeyShareLookup(_ vin: String, _ phone: String) throws -> [String: Any] {
        let v = try requireVin(vin)
        let p = try requirePhone(phone)
        let path = btShareLookupPath + "?vin=" + GwmCrypto.urlEncode(v) + "&phone=" + GwmCrypto.urlEncode(p)
        let data = try gatewayRequest("GET", path, nil, v)
        let obj = data as? [String: Any] ?? [:]
        var uid = str(obj, "userId"); if uid.isEmpty { uid = str(obj, "ssoId") }
        return [
            "vin": v, "phoneMasked": maskPhone(p), "userId": uid,
            "comment": str(obj, "comment"), "shareStatus": optNum(obj, "shareStatus"), "found": !uid.isEmpty,
        ]
    }

    private func bleKeyShareQuery(_ vin: String, _ userType: String) throws -> [Any] {
        let body = GwmCrypto.jsonString(GwmOrderedPairs([
            ("vin", vin), ("sharingStatus", 1), ("pageIndex", 1), ("pageSize", 50), ("userType", userType),
        ]))
        let data = try gatewayRequest("POST", btShareQueryPath, body, vin)
        var page: [[String: Any]]? = nil
        if let dict = data as? [String: Any] { page = dict["pageData"] as? [[String: Any]] }
        else if let arr = data as? [[String: Any]] { page = arr }
        var out: [Any] = []
        for item in page ?? [] {
            var s: [String: Any] = [:]
            let sid = str(item, "shareId")
            let keyId = str(item, "keyId")
            s["shareId"] = sid
            s["mobileMasked"] = maskPhone(str(item, "mobileNo"))
            s["userId"] = str(item, "userId")
            s["shareStatus"] = optNum(item, "shareStatus")
            s["control"] = flagOf(item, "bluetoothControlStatus")
            s["induction"] = flagOf(item, "bluetoothInductionStatus")
            s["keyless"] = flagOf(item, "hasKeylessAccessPermission", "keylessEntryStatus")
            s["remote"] = flagOf(item, "remoteControlStatus")
            s["gps"] = flagOf(item, "gpsServiceStatus")
            s["startTime"] = optNum(item, "startTime")
            s["endTime"] = optNum(item, "endTime")
            s["keyTail"] = keyId.isEmpty ? "" : keyTail(keyId)
            out.append(s)
            if !sid.isEmpty {
                lock.lock()
                if shareCache.count > 100 { shareCache.removeAll() }
                shareCache[sid] = item
                lock.unlock()
            }
        }
        return out
    }

    func digitalKeyList(_ vin: String) throws -> [String: Any] {
        let v = try requireVin(vin)
        let path = "/mabdm/digital-key/v1/key/list/" + GwmCrypto.urlEncode(v)
        let data = try gatewayRequest("GET", path, nil, v)
        var items: [Any] = []
        if let list = data as? [[String: Any]] {
            for item in list {
                let keyId = str(item, "keyId")
                items.append([
                    "keyId": keyId, "keyTail": keyTail(keyId),
                    "keyType": optNum(item, "keyType"), "deviceType": optNum(item, "deviceType"),
                    "deviceBrand": str(item, "deviceBrand"), "deviceModel": str(item, "deviceModel"),
                    "protocolType": optNum(item, "protocolType"),
                    "startTime": optNum(item, "startTime"), "endTime": optNum(item, "endTime"),
                    "userName": str(item, "userName"), "statusInServer": optNum(item, "statusInServer"),
                    "from": optNum(item, "from"), "customDeviceName": str(item, "customDeviceName"),
                ])
            }
        }
        return ["endpoint": "GET " + path, "items": items, "data": data]
    }

    func bleKeyOverview(_ vin: String) throws -> [String: Any] {
        let v = try requireVin(vin)
        lock.lock(); let hasSec = !securityToken.isEmpty; lock.unlock()
        var out: [String: Any] = [
            "vin": v, "hasSecurityToken": hasSec,
            "fetchedAt": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
        do { out["config"] = try bleKeyConfig(v) }
        catch {
            out["config"] = NSNull()
            let msg = error.localizedDescription
            if msg.contains("607005") {
                out["configError"] = "官方 bluetooth/key 为非车主分享状态查询接口，车主账号返回 607005 不影响下方钥匙编号下发与分享操作（" + msg + "）"
            } else {
                out["configError"] = msg
            }
        }

        var keys: [Any] = []
        var suggested = ""
        do {
            let list = try digitalKeyList(v)
            for var item in (list["items"] as? [[String: Any]] ?? []) {
                let full = item["keyId"] as? String ?? ""
                item["keyTail"] = full.isEmpty ? "" : keyTail(full)
                keys.append(item)
                if suggested.isEmpty && !full.isEmpty { suggested = full }
            }
        } catch { out["keysError"] = error.localizedDescription }
        out["keys"] = keys
        out["suggestedKeyId"] = suggested

        do { out["incomingShares"] = try bleKeyShareQuery(v, "1") }
        catch { out["incomingShares"] = []; out["incomingError"] = error.localizedDescription }
        do {
            out["outgoingShares"] = try bleKeyShareQuery(v, "0")
            out["isOwner"] = true
        } catch {
            let msg = error.localizedDescription
            out["outgoingShares"] = []
            if msg.contains("309004") || msg.contains("非车主") {
                out["isOwner"] = false
            } else {
                out["outgoingError"] = msg
            }
        }
        var keyCandidates: [[String: Any]] = []
        if let outgoing = out["outgoingShares"] as? [[String: Any]] {
            for item in outgoing {
                let kid = (item["keyId"] as? String ?? "").trimmingCharacters(in: .whitespaces)
                if !kid.isEmpty {
                    let mobile = item["mobileMasked"] as? String ?? item["mobileNo"] as? String ?? item["sharerName"] as? String ?? item["comment"] as? String ?? "被分享人"
                    keyCandidates.append([
                        "keyId": kid,
                        "keyTail": keyTail(kid),
                        "label": "\(mobile)（分享钥匙）",
                    ])
                }
            }
        }
        if !keyCandidates.isEmpty {
            out["keyCandidates"] = keyCandidates
            if suggested.isEmpty, let first = keyCandidates.first?["keyId"] as? String {
                out["suggestedKeyId"] = first
            }
            if (out["keysHint"] as? String) == nil {
                out["keysHint"] = "已从「我分享的权限」中提取到 \(keyCandidates.count) 个钥匙 keyId，可直接在下方下拉选择并同步到云端。"
            }
        }
        if (out["isOwner"] as? Bool) == false {
            let ke = out["keysError"] as? String ?? ""
            if ke.contains("551107") || ke.contains("无权") || ke.isEmpty {
                out["keysHint"] = "当前账号是该车的被分享人（非车主），官方数字钥匙列表仅车主可查（551107 属正常权限限制）。被分享人的 keyId 是手机本机激活蓝牙钥匙后本地生成的编号，可在下方手动填写 keyId 后同步到云端。"
                if ke.isEmpty { out["keysError"] = "非车主账号未开放数字钥匙列表" }
            }
        }
        return out
    }

    private func switchStatus(_ enabled: Bool) -> Int { return enabled ? 0 : 1 }

    func bleKeyShareAdd(_ vin: String, _ phone: String, _ flagsJson: String) throws -> [String: Any] {
        let v = try requireOwnedVin(vin)
        let p = try requirePhone(phone)
        lock.lock()
        guard !securityToken.isEmpty else { lock.unlock(); throw GwmCloudException("security_token", "下发分享权限需要先导入官方二次安全验证的 securityToken") }
        lock.unlock()
        let lookup = try bleKeyShareLookup(v, p)
        let targetUid = lookup["userId"] as? String ?? ""
        if targetUid.isEmpty { throw GwmCloudException("not_found", "未查询到该手机号对应的账号用户，请确认对方已注册 GWM App") }
        var flags: [String: Any]? = nil
        if !flagsJson.isEmpty, let d = flagsJson.data(using: .utf8), let f = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { flags = f }
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let start = flags != nil ? optLong(flags, "startTime", now) : now
        let end = flags != nil ? optLong(flags, "endTime", start + 30 * 24 * 3600 * 1000) : start + 30 * 24 * 3600 * 1000
        let control = flagJson(flags, "bluetoothControl", true)
        let induction = flagJson(flags, "bluetoothInduction", false)
        let keyless = flagJson(flags, "keylessEntry", false)
        let remote = flagJson(flags, "remoteControl", true)
        let gps = flagJson(flags, "gps", false)
        let body = GwmCrypto.jsonString(GwmOrderedPairs([
            ("vin", v), ("mobileNo", p),
            ("bluetoothControlStatus", switchStatus(control)),
            ("bluetoothInductionStatus", switchStatus(induction)),
            ("keylessEntryStatus", switchStatus(keyless)),
            ("remoteControlStatus", switchStatus(remote)),
            ("gpsServiceStatus", switchStatus(gps)),
            ("startTime", start), ("endTime", end), ("userId", targetUid),
        ]))
        let data = try gatewayRequest("POST", btSharePath, body, v, ["securityToken": ""])
        return [
            "vin": v, "phoneMasked": maskPhone(p),
            "sent": ["bluetoothControl": control, "bluetoothInduction": induction, "keylessEntry": keyless, "remoteControl": remote, "gps": gps] as [String: Any],
            "data": data, "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000)),
        ]
    }

    func bleKeyShareOperation(_ vin: String, _ operation: String, _ itemJson: String) throws -> [String: Any] {
        let v = try requireOwnedVin(vin)
        let op = operation.trimmingCharacters(in: .whitespaces)
        guard ["modify", "cancel", "delete", "shareAgain"].contains(op) else {
            throw GwmCloudException("input", "不支持的分享操作类型")
        }
        lock.lock()
        guard !securityToken.isEmpty else { lock.unlock(); throw GwmCloudException("security_token", "变更分享权限需要先导入官方二次安全验证的 securityToken") }
        lock.unlock()
        var item: [String: Any] = [:]
        if !itemJson.isEmpty, let d = itemJson.data(using: .utf8), let parsed = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { item = parsed }
        let shareId = str(item, "shareId").trimmingCharacters(in: .whitespaces)
        var targetUid = str(item, "userId").trimmingCharacters(in: .whitespaces)
        if shareId.isEmpty && targetUid.isEmpty { throw GwmCloudException("input", "缺少 shareId") }
        lock.lock(); let original = shareCache[shareId]; lock.unlock()
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let start = original != nil ? optLong(original, "startTime", now) : optLong(item, "startTime", now)
        let end = original != nil ? optLong(original, "endTime", now + 30 * 86400000) : optLong(item, "endTime", now + 30 * 86400000)
        let modify = op == "modify"
        let control = modify ? switchStatus(flagJson(item, "control", true)) : switchStatus(original != nil ? flagOf(original, "bluetoothControlStatus") : flagJson(item, "control", true))
        let induction = modify ? switchStatus(flagJson(item, "induction", false)) : switchStatus(original != nil ? flagOf(original, "bluetoothInductionStatus") : flagJson(item, "induction", false))
        let keyless = modify ? switchStatus(flagJson(item, "keyless", false)) : switchStatus(original != nil ? flagOf(original, "hasKeylessAccessPermission", "keylessEntryStatus") : flagJson(item, "keyless", false))
        let remote = modify ? switchStatus(flagJson(item, "remote", true)) : switchStatus(original != nil ? flagOf(original, "remoteControlStatus") : flagJson(item, "remote", true))
        let gps = modify ? switchStatus(flagJson(item, "gps", false)) : switchStatus(original != nil ? flagOf(original, "gpsServiceStatus") : flagJson(item, "gps", false))
        var mobile = original != nil ? str(original, "mobileNo") : str(item, "mobileNo").trimmingCharacters(in: .whitespaces)
        if mobile.isEmpty { mobile = "" }
        if targetUid.isEmpty && original != nil { targetUid = str(original, "userId") }
        let body = GwmCrypto.jsonString(GwmOrderedPairs([
            ("shareId", shareId), ("operation", op), ("vin", v), ("mobileNo", mobile),
            ("bluetoothControlStatus", control), ("bluetoothInductionStatus", induction), ("keylessEntryStatus", keyless),
            ("remoteControlStatus", remote), ("gpsServiceStatus", gps), ("startTime", start), ("endTime", end), ("userId", targetUid),
        ]))
        let data = try gatewayRequest("PUT", btShareOpPath, body, v, ["securityToken": ""])
        return ["operation": op, "vin": v, "data": data, "at": NSNumber(value: Int64(Date().timeIntervalSince1970 * 1000))]
    }
}
