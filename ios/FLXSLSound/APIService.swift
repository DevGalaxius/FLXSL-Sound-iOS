import Foundation

struct APIResponse: Sendable {
    let status: Int
    let headers: [String: String]
    let body: Data
}

enum APIError: LocalizedError {
    case message(String)

    var errorDescription: String? {
        if case .message(let value) = self { return value }
        return "erreur réseau"
    }
}

actor APIService {
    private let ua =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"
    private let scAPI = "https://api-v2.soundcloud.com"
    private let fallbackClientId = "ZQwbK1JR6Svs9xsJzQ0oDqiegz0A2U8d"
    private let allowedSC = try! NSRegularExpression(
        pattern: "^/(search/(tracks|users|playlists)|tracks/\\d+|users/\\d+(/tracks)?|playlists/\\d+)$"
    )
    private let session: URLSession
    private var clientId: String?
    private var clientIdAt: Date = .distantPast
    private let clientIdTTL: TimeInterval = 6 * 3600

    init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 90
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: config)
    }

    func handle(url: URL, request: URLRequest) async throws -> APIResponse {
        let q = query(url)
        switch url.path {
        case "/api/health":
            return try json([
                "ok": true,
                "app": "FLXSL Sound",
                "service": "iOS",
                "version": "1.5.3-ios",
            ])
        case "/api/sc":
            guard let path = q["path"], !path.isEmpty else {
                throw APIError.message("chemin SoundCloud absent")
            }
            var params = q
            params.removeValue(forKey: "path")
            let value = try await scJSON(path: path, params: params, retried: false)
            return try json(value)
        case "/api/resolve":
            guard let raw = q["id"], let id = Int(raw) else {
                throw APIError.message("identifiant SoundCloud invalide")
            }
            return try await resolve(id: id)
        case "/api/cc/audio":
            guard let target = q["url"] else {
                throw APIError.message("flux ccMixter absent")
            }
            return try await ccAudio(target: target, range: request.value(forHTTPHeaderField: "Range"))
        case "/api/proxy":
            guard let target = q["url"] else {
                throw APIError.message("URL absente")
            }
            return try await proxy(target: target)
        case "/api/yt/search", "/api/yt/resolve":
            throw APIError.message("YouTube passe par Invidious en direct sur iOS")
        default:
            throw APIError.message("route inconnue")
        }
    }

    // MARK: - SoundCloud

    private func scJSON(path: String, params: [String: String], retried: Bool) async throws -> Any {
        let full = path.hasPrefix("/") ? path : "/" + path
        let range = NSRange(location: 0, length: (full as NSString).length)
        guard allowedSC.firstMatch(in: full, options: [], range: range) != nil else {
            throw APIError.message("chemin SoundCloud refusé")
        }
        let cid = await ensureClientId()
        guard var comps = URLComponents(string: scAPI + full) else {
            throw APIError.message("URL SoundCloud invalide")
        }
        var items = comps.queryItems ?? []
        for (key, value) in params where !value.isEmpty && key != "fresh" {
            items.append(URLQueryItem(name: key, value: value))
        }
        items.append(URLQueryItem(name: "client_id", value: cid))
        comps.queryItems = items
        guard let target = comps.url else {
            throw APIError.message("URL SoundCloud invalide")
        }

        var req = URLRequest(url: target)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.timeoutInterval = 30

        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (status == 401 || status == 403) && !retried {
            _ = try? await refreshClientId()
            return try await scJSON(path: path, params: params, retried: true)
        }
        guard status == 200 else {
            throw APIError.message("API SoundCloud \(status)")
        }
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    private func resolve(id: Int) async throws -> APIResponse {
        let value = try await scJSON(path: "/tracks/\(id)", params: [:], retried: false)
        guard let track = value as? [String: Any] else {
            throw APIError.message("titre SoundCloud illisible")
        }
        let media = track["media"] as? [String: Any]
        let list = media?["transcodings"] as? [[String: Any]] ?? []
        let auth = track["track_authorization"] as? String ?? ""
        let cid = await ensureClientId()

        func protocolOf(_ tr: [String: Any]) -> String {
            ((tr["format"] as? [String: Any])?["protocol"] as? String) ?? ""
        }
        func clear(_ tr: [String: Any]) -> Bool {
            let p = protocolOf(tr)
            return p == "hls" || p == "progressive"
        }

        let hlsTr = list.first { protocolOf($0) == "hls" }
        let progTr = list.first { protocolOf($0) == "progressive" }

        async let hlsValue = resolveTranscoding(hlsTr, cid: cid, auth: auth)
        async let progValue = resolveTranscoding(progTr, cid: cid, auth: auth)
        let (hls, progressive) = await (hlsValue, progValue)

        let encrypted = hls == nil && progressive == nil && !list.isEmpty && !list.contains(where: clear)
        var out: [String: Any] = [
            "id": id,
            "hls": hls ?? NSNull(),
            "progressive": progressive ?? NSNull(),
            "preview": (track["policy"] as? String) == "SNIP",
            "encrypted": encrypted,
        ]
        if let title = track["title"] as? String { out["title"] = title }
        if let duration = track["duration"] as? Int { out["duration"] = duration / 1000 }
        return try json(out)
    }

    private func resolveTranscoding(_ tr: [String: Any]?, cid: String, auth: String) async -> String? {
        guard let tr, let raw = tr["url"] as? String, var comps = URLComponents(string: raw) else {
            return nil
        }
        var items = comps.queryItems ?? []
        items.append(URLQueryItem(name: "client_id", value: cid))
        items.append(URLQueryItem(name: "track_authorization", value: auth))
        comps.queryItems = items
        guard let target = comps.url else { return nil }
        var req = URLRequest(url: target)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.timeoutInterval = 30
        do {
            let (data, response) = try await session.data(for: req)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            return obj?["url"] as? String
        } catch {
            return nil
        }
    }

    private func ensureClientId() async -> String {
        if let id = clientId, Date().timeIntervalSince(clientIdAt) < clientIdTTL {
            return id
        }
        let defaults = UserDefaults.standard
        if let stored = defaults.string(forKey: "flxsl.sc.clientId"),
           let at = defaults.object(forKey: "flxsl.sc.clientIdAt") as? Date,
           Date().timeIntervalSince(at) < clientIdTTL {
            clientId = stored
            clientIdAt = at
            return stored
        }
        return fallbackClientId
    }

    private func refreshClientId() async throws -> String {
        let html = try await fetchText("https://soundcloud.com/")
        let sources = matches(
            pattern: "src=\"(https://a-v2\\.sndcdn\\.com/assets/[^\"]+\\.js)\"",
            in: html
        )
        for src in sources.prefix(40) {
            guard let js = try? await fetchText(src) else { continue }
            if let id = matches(pattern: "client_id\\s*[:=]\\s*[\"']([A-Za-z0-9]{20,})[\"']", in: js).first {
                clientId = id
                clientIdAt = Date()
                let defaults = UserDefaults.standard
                defaults.set(id, forKey: "flxsl.sc.clientId")
                defaults.set(clientIdAt, forKey: "flxsl.sc.clientIdAt")
                return id
            }
        }
        throw APIError.message("client_id SoundCloud introuvable")
    }

    // MARK: - ccMixter

    private func ccAudio(target: String, range: String?) async throws -> APIResponse {
        guard let url = URL(string: target),
              let host = url.host,
              host == "ccmixter.org" || host == "www.ccmixter.org",
              url.path.hasPrefix("/content/") else {
            throw APIError.message("flux ccMixter refusé")
        }
        var req = URLRequest(url: url)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("https://ccmixter.org/", forHTTPHeaderField: "Referer")
        req.setValue("*/*", forHTTPHeaderField: "Accept")
        if let range { req.setValue(range, forHTTPHeaderField: "Range") }
        req.timeoutInterval = 45

        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.message("réponse ccMixter invalide")
        }
        guard http.statusCode == 200 || http.statusCode == 206 else {
            throw APIError.message("flux ccMixter indisponible \(http.statusCode)")
        }
        var headers: [String: String] = [
            "Content-Type": http.value(forHTTPHeaderField: "Content-Type") ?? "audio/mpeg",
            "Content-Length": String(data.count),
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
        ]
        if let cr = http.value(forHTTPHeaderField: "Content-Range") {
            headers["Content-Range"] = cr
        }
        return APIResponse(status: http.statusCode, headers: headers, body: data)
    }

    private func proxy(target: String) async throws -> APIResponse {
        guard let url = URL(string: target),
              let host = url.host,
              host == "ccmixter.org" || host == "www.ccmixter.org" else {
            throw APIError.message("proxy ccMixter refusé")
        }
        var req = URLRequest(url: url)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json, text/plain, */*", forHTTPHeaderField: "Accept")
        req.setValue("https://ccmixter.org/", forHTTPHeaderField: "Referer")
        req.timeoutInterval = 30

        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, http.statusCode < 400 else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw APIError.message("ccMixter HTTP \(code)")
        }
        var body = data
        if body.isEmpty, let xjson = http.value(forHTTPHeaderField: "X-JSON") {
            body = Data(xjson.utf8)
        }
        guard !body.isEmpty else {
            throw APIError.message("réponse ccMixter vide")
        }
        return APIResponse(
            status: 200,
            headers: [
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(body.count),
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
            ],
            body: body
        )
    }

    // MARK: - Outils

    private func query(_ url: URL) -> [String: String] {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return [:] }
        // URLSearchParams encode les espaces en "+" ; URLComponents ne les
        // décode pas comme un formulaire.
        if let raw = comps.percentEncodedQuery {
            comps.percentEncodedQuery = raw.replacingOccurrences(of: "+", with: "%20")
        }
        var out: [String: String] = [:]
        for item in comps.queryItems ?? [] {
            if let value = item.value { out[item.name] = value }
        }
        return out
    }

    private func json(_ value: Any) throws -> APIResponse {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
        return APIResponse(
            status: 200,
            headers: [
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(data.count),
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
            ],
            body: data
        )
    }

    private func fetchText(_ raw: String) async throws -> String {
        guard let url = URL(string: raw) else { throw APIError.message("URL invalide") }
        var req = URLRequest(url: url)
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        req.setValue("text/html,application/javascript,*/*", forHTTPHeaderField: "Accept")
        req.timeoutInterval = 25
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status < 400 else { throw APIError.message("HTTP \(status)") }
        return String(data: data, encoding: .utf8) ?? ""
    }

    private func matches(pattern: String, in text: String) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return [] }
        let ns = text as NSString
        let range = NSRange(location: 0, length: ns.length)
        return regex.matches(in: text, options: [], range: range).compactMap { match in
            for index in 1..<match.numberOfRanges {
                let r = match.range(at: index)
                if r.location != NSNotFound { return ns.substring(with: r) }
            }
            return nil
        }
    }
}
