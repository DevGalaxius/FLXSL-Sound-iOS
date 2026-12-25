import Foundation
import CoreFoundation

/// SoundCloud web API client mirroring the Android bridge: client_id scraping,
/// path allowlist, transcoding resolve, and the two restricted JSON proxies.
final class SoundCloudClient {
    static let shared = SoundCloudClient()

    static let userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    private static let apiBase = "https://api-v2.soundcloud.com"
    private static let allowedPath = #"^/(search/(tracks|users|playlists)|tracks/\d+|users/\d+(/tracks)?|playlists/\d+)$"#

    private let session: URLSession
    private let lock = NSLock()
    private var clientIdValue: String?
    private var clientIdAt = Date.distantPast

    private init() {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 25
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration)
    }

    // MARK: - HTTP

    private func makeRequest(_ url: URL, accept: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(accept, forHTTPHeaderField: "Accept")
        return request
    }

    private func httpGet(_ url: URL, retried: Bool = false) async throws -> String {
        let (data, response) = try await session.data(for: makeRequest(url, accept: "application/json, text/javascript, */*"))
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (code == 401 || code == 403) && !retried {
            _ = try await refreshClientId()
            return try await httpGet(url, retried: true)
        }
        let text = String(decoding: data, as: UTF8.self)
        if code >= 400 {
            throw BridgeError("HTTP \(code) <- \(url.absoluteString)")
        }
        return text
    }

    private func restrictedGet(_ address: String, prefix: String, accept: String) async throws -> String {
        guard address.hasPrefix(prefix), let url = URL(string: address) else {
            throw BridgeError("domaine refusé")
        }
        let (data, response) = try await session.data(for: makeRequest(url, accept: accept))
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code >= 400 {
            throw BridgeError("HTTP \(code)")
        }
        return String(decoding: data, as: UTF8.self)
    }

    func openverse(_ address: String) async throws -> String {
        try await restrictedGet(address, prefix: "https://api.openverse.org/", accept: "application/json, text/html")
    }

    func ccmixter(_ address: String) async throws -> String {
        guard let url = URL(string: address), let host = url.host?.lowercased(),
              host == "ccmixter.org" || host == "www.ccmixter.org" else {
            throw BridgeError("domaine refusé")
        }
        return try await restrictedGet(address, prefix: "https://\(host)/", accept: "application/json, text/html")
    }

    // MARK: - client_id

    private func clientId() async throws -> String {
        lock.lock()
        let cached = clientIdValue
        let at = clientIdAt
        lock.unlock()
        if let cached, Date().timeIntervalSince(at) < 6 * 3600 {
            return cached
        }
        return try await refreshClientId()
    }

    @discardableResult
    private func refreshClientId() async throws -> String {
        guard let home = URL(string: "https://soundcloud.com/") else {
            throw BridgeError("client_id introuvable")
        }
        let html = try await httpGet(home)
        let scripts = Self.capture(#"src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#, in: html, group: 1)
        var scanned = 0
        let patterns = [
            #"client_id:"([A-Za-z0-9]{20,})""#,
            #"client_id="([A-Za-z0-9]{20,})""#,
        ]
        for script in scripts {
            if scanned >= 40 { break }
            scanned += 1
            guard let scriptURL = URL(string: script), let js = try? await httpGet(scriptURL) else { continue }
            for pattern in patterns {
                guard let found = Self.capture(pattern, in: js, group: 1).first else { continue }
                lock.lock()
                clientIdValue = found
                clientIdAt = Date()
                lock.unlock()
                return found
            }
        }
        throw BridgeError("client_id introuvable")
    }

    // MARK: - API

    func api(path: String, paramsJSON: String?) async throws -> String {
        guard path.range(of: Self.allowedPath, options: .regularExpression) != nil else {
            throw BridgeError("chemin refusé")
        }
        let query = Self.buildQuery(Self.parseParams(paramsJSON))
        let cid = try await clientId()
        var address = Self.apiBase + path
        address += query.isEmpty ? "" : "?" + query
        address += (query.isEmpty ? "?" : "&") + "client_id=" + cid
        guard let url = URL(string: address) else {
            throw BridgeError("URL invalide")
        }
        return try await httpGet(url)
    }

    func resolve(id: String) async throws -> String {
        guard let trackId = Int64(id) else {
            throw BridgeError("identifiant invalide")
        }
        let cid = try await clientId()
        guard let trackURL = URL(string: "\(Self.apiBase)/tracks/\(trackId)?client_id=\(cid)") else {
            throw BridgeError("URL invalide")
        }
        let body = try await httpGet(trackURL)
        guard let track = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any] else {
            throw BridgeError("réponse invalide")
        }
        var out: [String: Any] = [
            "id": trackId,
            "preview": (track["policy"] as? String) == "SNIP",
            "hls": NSNull(),
            "progressive": NSNull(),
            "errors": [String](),
            "cid": cid,
        ]
        guard let media = track["media"] as? [String: Any],
              let list = media["transcodings"] as? [[String: Any]] else {
            return try Self.serialize(out)
        }
        let authorization = track["track_authorization"] as? String ?? ""
        var hasClear = false
        var errors: [String] = []
        for transcoding in list {
            let format = transcoding["format"] as? [String: Any]
            let proto = format?["protocol"] as? String ?? ""
            if proto != "hls" && proto != "progressive" { continue }
            hasClear = true
            let key = proto == "hls" ? "hls" : "progressive"
            if let existing = out[key], !(existing is NSNull) { continue }
            let address = transcoding["url"] as? String ?? ""
            if address.isEmpty { continue }
            do {
                let encodedAuth = authorization.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
                let target = address + "?client_id=" + cid + "&track_authorization=" + encodedAuth
                guard let resolvedURL = URL(string: target) else { continue }
                let resolved = try await httpGet(resolvedURL)
                if let object = (try? JSONSerialization.jsonObject(with: Data(resolved.utf8))) as? [String: Any],
                   let stream = object["url"] as? String, !stream.isEmpty {
                    out[key] = stream
                }
            } catch {
                errors.append(error.localizedDescription)
            }
        }
        if !hasClear && !list.isEmpty {
            out["encrypted"] = true
        }
        out["errors"] = errors
        return try Self.serialize(out)
    }

    // MARK: - Helpers

    private static func capture(_ pattern: String, in text: String, group: Int) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        let source = text as NSString
        return regex.matches(in: text, range: NSRange(location: 0, length: source.length)).compactMap { match in
            guard match.numberOfRanges > group else { return nil }
            let range = match.range(at: group)
            guard range.location != NSNotFound else { return nil }
            return source.substring(with: range)
        }
    }

    private static func parseParams(_ json: String?) -> [String: Any] {
        guard let json, let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let dictionary = object as? [String: Any] else { return [:] }
        return dictionary
    }

    private static func stringify(_ value: Any) -> String? {
        if value is NSNull { return nil }
        if let string = value as? String { return string }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return number.boolValue ? "true" : "false"
            }
            return number.stringValue
        }
        return String(describing: value)
    }

    private static func encodeQueryComponent(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._*")
        let encoded = value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
        return encoded.replacingOccurrences(of: "%20", with: "+")
    }

    private static func buildQuery(_ params: [String: Any]) -> String {
        var parts: [String] = []
        for (key, raw) in params {
            guard let value = stringify(raw), !value.isEmpty, value != "null" else { continue }
            parts.append(encodeQueryComponent(key) + "=" + encodeQueryComponent(value))
        }
        return parts.joined(separator: "&")
    }

    private static func serialize(_ object: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: object)
        return String(decoding: data, as: UTF8.self)
    }
}
