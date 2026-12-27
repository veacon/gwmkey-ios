import Foundation
import Security

/// A single device-only record keeps the API key, coordinate system and aliases consistent.
final class GwmIosLocation {
    private struct Place: Codable {
        let name: String
        let lat: Double
        let lon: Double
    }
    private struct Settings: Codable {
        var key = ""
        var gps = true
        var places: [Place] = []
    }
    private enum Failure: Error { case read, write(OSStatus), input }
    private let queue = DispatchQueue(label: "com.leapmore.gwm.location", qos: .utility)
    private let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.leapmore.gwm.location",
        kSecAttrAccount as String: "settings.v1"
    ]
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config)
    }()

    private func read() throws -> Settings {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return Settings() }
        guard status == errSecSuccess, let data = result as? Data,
              let settings = try? JSONDecoder().decode(Settings.self, from: data) else { throw Failure.read }
        return settings
    }

    private func write(_ settings: Settings) throws {
        let data = try JSONEncoder().encode(settings)
        let values = [kSecValueData as String: data]
        var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure.write(status) }
    }

    func perform(_ method: String, args: [Any], completion: @escaping (Any) -> Void) {
        queue.async {
            do {
                var settings = try self.read()
                switch method {
                case "locationSettingsJson":
                    let places = settings.places.map { ["name": $0.name, "lat": $0.lat, "lon": $0.lon] as [String: Any] }
                    let view: [String: Any] = ["enabled": !settings.key.isEmpty, "gps": settings.gps, "places": places]
                    let data = try JSONSerialization.data(withJSONObject: view)
                    completion(String(decoding: data, as: UTF8.self))
                case "saveLocationSettings":
                    // Capacitor serialises JS booleans as NSNumber (either __NSCFBoolean or NSNumber);
                    // a plain `as? Bool` cast fails for NSNumber(value: 1). Accept both forms.
                    guard args.count == 3, let key = args[0] as? String,
                          let gps = Self.asBool(args[1]),
                          let json = args[2] as? String,
                          let places = try? JSONDecoder().decode([Place].self, from: Data(json.utf8)),
                          places.allSatisfy({ !$0.name.isEmpty && Self.valid($0.lon, $0.lat) }) else { throw Failure.input }
                    if !key.isEmpty {
                        guard key.utf8.count == 32, key.range(of: "^[A-Za-z0-9]{32}$", options: .regularExpression) != nil
                        else { throw Failure.input }
                        settings.key = key
                    }
                    settings.gps = gps
                    settings.places = places
                    try self.write(settings)
                    completion(true)
                case "disableAmap":
                    settings.key = ""
                    try self.write(settings)
                    completion(true)
                case "resolveLocation":
                    guard args.count == 2, let lon = args[0] as? Double, let lat = args[1] as? Double,
                          Self.valid(lon, lat), !settings.key.isEmpty else { throw Failure.input }
                    self.resolve(settings.key, lon, lat, completion)
                default: throw Failure.input
                }
            } catch Failure.input {
                completion("err:请检查高德 Key 和地点数据")
            } catch Failure.write(let status) {
                completion("err:本机钥匙串写入失败（\(status)），请解锁手机并在「设置→通用→关于本机」确认系统正常后重试")
            } catch {
                completion("err:无法读取本机设置，请解锁手机后重试")
            }
        }
    }

    private static func valid(_ lon: Double, _ lat: Double) -> Bool {
        (-180...180).contains(lon) && (-90...90).contains(lat)
    }

    /// Capacitor may deliver a JS boolean as NSNumber or Bool; normalise safely.
    private static func asBool(_ value: Any) -> Bool? {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        if let s = value as? String { return s == "true" || s == "1" }
        return nil
    }

    private func resolve(_ key: String, _ lon: Double, _ lat: Double, _ completion: @escaping (Any) -> Void) {
        let point = String(format: "%.6f,%.6f", locale: Locale(identifier: "en_US_POSIX"), lon, lat)
        var parts = URLComponents(string: "https://restapi.amap.com/v3/geocode/regeo")
        parts?.queryItems = [URLQueryItem(name: "key", value: key), URLQueryItem(name: "location", value: point)]
        guard let url = parts?.url else { completion(""); return }
        session.dataTask(with: url) { data, response, error in
            guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200, let data = data,
                  let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                completion("err:高德请求失败，请检查网络后重试")
                return
            }
            guard json["status"] as? String == "1" else {
                let code = json["infocode"] as? String ?? ""
                let suffix = code.count == 5 && code.allSatisfy({ $0.isNumber }) ? "（\(code)）" : ""
                completion("err:高德查询失败\(suffix)，请核对 Web 服务 Key 和配额")
                return
            }
            let result = json["regeocode"] as? [String: Any]
            completion(result?["formatted_address"] as? String ?? "")
        }.resume()
    }
}
