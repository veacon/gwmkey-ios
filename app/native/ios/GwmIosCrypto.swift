import Foundation
import Security
import GwmCrypto

enum GwmCryptoError: Error, LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let m): return m }
    }
}

enum GwmCrypto {
    static let envPwd1 = "Qin.1^0123456789abcdef0123456789abcdef0123456789abcdef012345cdef"
    static let envPwd2 = "Gwn*9$0123456789abcdef0123456789abcdef0189abcdef0123456789abcdef"

    static func sha256Hex(_ text: String) -> String {
        sha256Hex(Data(text.utf8))
    }

    static func sha256Hex(_ data: Data) -> String {
        var out = [CChar](repeating: 0, count: 65)
        if data.isEmpty { gwm_sha256_hex("", 0, &out) }
        else { data.withUnsafeBytes { raw in gwm_sha256_hex(raw.baseAddress, data.count, &out) } }
        return String(cString: out)
    }

    static func md5Hex(_ text: String) -> String {
        md5Hex(Data(text.utf8))
    }

    static func md5Hex(_ data: Data) -> String {
        var out = [CChar](repeating: 0, count: 33)
        if data.isEmpty { gwm_md5_hex("", 0, &out) }
        else { data.withUnsafeBytes { raw in gwm_md5_hex(raw.baseAddress, data.count, &out) } }
        return String(cString: out)
    }

    static func hmacSha1Base64(message: String, key: String) -> String {
        let m = Data(message.utf8)
        let k = Data(key.utf8)
        var out = [UInt8](repeating: 0, count: 20)
        m.withUnsafeBytes { mr in
            k.withUnsafeBytes { kr in
                gwm_hmac_sha1_raw(kr.baseAddress, k.count, mr.baseAddress, m.count, &out)
            }
        }
        return Data(out).base64EncodedString()
    }

    private static func evpBytesToKey(password: String, salt: Data) -> (Data, Data) {
        let pass = Data(password.utf8)
        var material = [UInt8](repeating: 0, count: 48)
        material.withUnsafeMutableBufferPointer { mp in
            pass.withUnsafeBytes { pr in
                salt.withUnsafeBytes { sr in
                    gwm_evp_bytes_to_key(
                        pr.baseAddress?.assumingMemoryBound(to: UInt8.self), pass.count,
                        sr.baseAddress?.assumingMemoryBound(to: UInt8.self), salt.count,
                        mp.baseAddress, 48
                    )
                }
            }
        }
        return (Data(material[0..<32]), Data(material[32..<48]))
    }

    static func encryptEnvelope(plain: String, keyId: Int) throws -> String {
        let pwd = keyId == 2 ? envPwd2 : envPwd1
        var saltBytes = [UInt8](repeating: 0, count: 8)
        _ = SecRandomCopyBytes(kSecRandomDefault, 8, &saltBytes)
        let salt = Data(saltBytes)
        let (key, iv) = evpBytesToKey(password: pwd, salt: salt)
        let plainData = Data(plain.utf8)
        var out = [UInt8](repeating: 0, count: plainData.count + 16)
        let written: Int = out.withUnsafeMutableBufferPointer { op in
            plainData.withUnsafeBytes { pr in
                key.withUnsafeBytes { kr in
                    iv.withUnsafeBytes { ivr in
                        Int(gwm_aes_cbc_encrypt(
                            kr.baseAddress?.assumingMemoryBound(to: UInt8.self), key.count,
                            ivr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                            pr.baseAddress?.assumingMemoryBound(to: UInt8.self), plainData.count,
                            op.baseAddress
                        ))
                    }
                }
            }
        }
        if written <= 0 { throw GwmCryptoError.message("G_A 信封 AES 加密失败") }
        var payload = Data("Salted__".utf8)
        payload.append(salt)
        payload.append(Data(out.prefix(written)))
        return "G_A(\(payload.base64EncodedString()),\(keyId))"
    }

    static func decryptEnvelope(_ raw: String) throws -> String {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.hasPrefix("G_A(") || !text.hasSuffix(")") { return raw }
        guard let comma = text.lastIndex(of: ",") else { throw GwmCryptoError.message("G_A 信封格式错误") }
        let keyIdStr = String(text[text.index(after: comma)..<text.index(before: text.endIndex)]).trimmingCharacters(in: .whitespaces)
        guard let keyId = Int(keyIdStr), keyId == 1 || keyId == 2 else {
            throw GwmCryptoError.message("G_A keyId 非法")
        }
        let startIdx = text.index(text.startIndex, offsetBy: 3)
        let rawBody = String(text[startIdx..<comma])
        // Pure Swift Base64 decoder: never fails on '=' placement, missing padding, URL-safe chars or
        // whitespace (Foundation Data(base64Encoded:) returned nil on iOS 27 for a 2496-char string).
        let (payload, badChars) = GwmCrypto.decodeBase64Lenient(rawBody)
        guard payload.count >= 32, payload.count % 16 == 0 else {
            let badDesc = badChars.prefix(8).map { String(format: "0x%02X", $0) }.joined(separator: ",")
            throw GwmCryptoError.message("G_A 载荷字节数异常 (\(payload.count)B, 原串\(rawBody.count)字符, 非字母表字符[\(badDesc)])")
        }
        let magic = String(data: payload.prefix(8), encoding: .utf8) ?? ""
        guard magic == "Salted__" else { throw GwmCryptoError.message("G_A 魔数不是 Salted__") }
        let salt = Data(payload[8..<16])
        let cipher = Data(payload[16...])
        let (key, iv) = evpBytesToKey(password: keyId == 2 ? envPwd2 : envPwd1, salt: salt)
        var out = [UInt8](repeating: 0, count: cipher.count)
        let written: Int = out.withUnsafeMutableBufferPointer { op in
            cipher.withUnsafeBytes { cr in
                key.withUnsafeBytes { kr in
                    iv.withUnsafeBytes { ivr in
                        Int(gwm_aes_cbc_decrypt(
                            kr.baseAddress?.assumingMemoryBound(to: UInt8.self), key.count,
                            ivr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                            cr.baseAddress?.assumingMemoryBound(to: UInt8.self), cipher.count,
                            op.baseAddress
                        ))
                    }
                }
            }
        }
        guard written > 0, let result = String(data: Data(out.prefix(written)), encoding: .utf8) else {
            throw GwmCryptoError.message("G_A 解密失败")
        }
        return result
    }

    /// Decode Base64 ignoring '=', whitespace and non-alphabet characters; maps '-'->62 and '_'->63.
    static func decodeBase64Lenient(_ raw: String) -> (Data, [UInt32]) {
        var out = Data(capacity: raw.count * 3 / 4)
        var badChars: [UInt32] = []
        var acc = 0
        var bits = 0
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if v > 127 { if badChars.count < 16 { badChars.append(v) }; continue }
            let c = UInt8(v)
            var val = -1
            switch c {
            case 65...90: val = Int(c) - 65
            case 97...122: val = Int(c) - 97 + 26
            case 48...57: val = Int(c) - 48 + 52
            case 43: val = 62          // '+'
            case 47: val = 63          // '/'
            case 45: val = 62          // '-' url-safe
            case 95: val = 63          // '_' url-safe
            default: break
            }
            if val < 0 {
                // Skip '=', whitespace and record what non-alphabet characters appeared.
                if c != 61 && c != 32 && c != 9 && c != 10 && c != 13 && badChars.count < 16 {
                    badChars.append(UInt32(c))
                }
                continue
            }
            acc = (acc << 6) | val
            bits += 6
            if bits >= 8 {
                bits -= 8
                out.append(UInt8((acc >> bits) & 0xff))
                acc &= (1 << bits) - 1
            }
        }
        return (out, badChars)
    }

    // ------------------------------------------------------ Java-compatible encoding

    private static let hexUp: [Character] = Array("0123456789ABCDEF")

    static func urlEncode(_ text: String) -> String {
        let bytes = Array(text.utf8)
        var sb = String()
        for b in bytes {
            let c = Int(b)
            if (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || b == 45 || b == 95 || b == 46 || b == 42 {
                sb.append(Character(UnicodeScalar(UInt32(c))!))
            } else if b == 32 {
                sb.append("+")
            } else {
                sb.append("%")
                sb.append(hexUp[c >> 4])
                sb.append(hexUp[c & 0x0f])
            }
        }
        return sb
    }

    static func urlEncodeFull(_ text: String) -> String {
        return urlEncode(text)
            .replacingOccurrences(of: "+", with: "%20")
            .replacingOccurrences(of: "*", with: "%2A")
            .replacingOccurrences(of: "%7E", with: "~")
    }

    static func urlDecodeForm(_ text: String) -> String {
        let plus = text.replacingOccurrences(of: "+", with: " ")
        return plus.removingPercentEncoding ?? plus
    }

    /// Deterministic ordered JSON writer matching GwmGateway.writeJsonString escaping.
    static func jsonString(_ value: Any?) -> String {
        if value == nil || value is NSNull { return "null" }
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            let d = n.doubleValue
            if d.rounded() == d && d.isFinite && abs(d) < 9.0e15 { return String(Int64(d)) }
            return String(describing: d)
        }
        if let s = value as? String { return quote(s) }
        if let dict = value as? [String: Any] {
            let parts = dict.keys.sorted().map { "\(quote($0)):\(jsonString(dict[$0]))" }
            return "{" + parts.joined(separator: ",") + "}"
        }
        if let pairs = value as? GwmOrderedPairs {
            var parts: [String] = []
            for (k, v) in pairs.items { parts.append("\(quote(k)):\(jsonString(v))") }
            return "{" + parts.joined(separator: ",") + "}"
        }
        if let arr = value as? [Any] {
            return "[" + arr.map { jsonString($0) }.joined(separator: ",") + "]"
        }
        if let arr = value as? NSArray {
            return "[" + (arr.compactMap { $0 } as [Any]).map { jsonString($0) }.joined(separator: ",") + "]"
        }
        return quote(String(describing: value!))
    }

    static func quote(_ s: String) -> String {
        var out = "\""
        for scalar in s.unicodeScalars {
            let v = UInt32(scalar.value)
            switch v {
            case 34: out += "\\\""
            case 92: out += "\\\\"
            case 8: out += "\\b"
            case 12: out += "\\f"
            case 10: out += "\\n"
            case 13: out += "\\r"
            case 9: out += "\\t"
            default:
                if v < 0x20 || v > 0x7E || v == 38 || v == 39 || v == 43 || v == 60 || v == 62 || v == 96 {
                    if v <= 0xFFFF {
                        out += "\\u" + hex4(UInt16(v))
                    } else {
                        // Surrogate pair encoding just like Java UTF-16 char loop.
                        let off = v - 0x10000
                        let hi = UInt16(0xD800 + (off >> 10))
                        let lo = UInt16(0xDC00 + (off & 0x3FF))
                        out += "\\u" + hex4(hi) + "\\u" + hex4(lo)
                    }
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        return out + "\""
    }

    private static func hex4(_ v: UInt16) -> String {
        var s = String(v, radix: 16, uppercase: true)
        while s.count < 4 { s = "0" + s }
        return s
    }
}

struct GwmOrderedPairs {
    var items: [(String, Any?)] = []
    init(_ items: [(String, Any?)]) { self.items = items }
    mutating func set(_ key: String, _ value: Any?) {
        for i in 0..<items.count where items[i].0 == key { items[i].1 = value; return }
        items.append((key, value))
    }
}
