import Foundation
import WebKit

final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
    private let api: APIService
    private let webRoot: URL
    private var running: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var cancelled: Set<ObjectIdentifier> = []

    init(api: APIService) {
        self.api = api
        let base = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        self.webRoot = base.appendingPathComponent("Web", isDirectory: true)
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            fail(urlSchemeTask, message: "URL absente", status: 400)
            return
        }
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        cancelled.remove(key)

        if url.path.hasPrefix("/api/") {
            let task = Task { [weak self] in
                guard let self else { return }
                do {
                    let response = try await self.api.handle(url: url, request: urlSchemeTask.request)
                    await MainActor.run {
                        guard !self.cancelled.contains(key) else { return }
                        self.running.removeValue(forKey: key)
                        self.deliver(urlSchemeTask, response: response)
                    }
                } catch {
                    await MainActor.run {
                        guard !self.cancelled.contains(key) else { return }
                        self.running.removeValue(forKey: key)
                        let message = (error as? APIError)?.message ?? error.localizedDescription
                        self.fail(urlSchemeTask, message: message, status: 502)
                    }
                }
            }
            running[key] = task
            return
        }

        serveStatic(urlSchemeTask, url: url)
        running.removeValue(forKey: key)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        cancelled.insert(key)
        running[key]?.cancel()
        running.removeValue(forKey: key)
    }

    // MARK: - Fichiers embarqués

    private func serveStatic(_ task: WKURLSchemeTask, url: URL) {
        var relative = url.path
        if relative.isEmpty || relative == "/" {
            relative = "/index.html"
        }
        let decoded = relative.removingPercentEncoding ?? relative
        let clean = decoded.hasPrefix("/") ? String(decoded.dropFirst()) : decoded
        let file = webRoot.appendingPathComponent(clean).standardizedFileURL
        let rootPath = webRoot.standardizedFileURL.path
        guard file.path == rootPath || file.path.hasPrefix(rootPath + "/") else {
            fail(task, message: "chemin refusé", status: 403)
            return
        }

        guard let data = try? Data(contentsOf: file) else {
            if !clean.contains(".") {
                // Routage côté client : toute route inconnue revient à l'app.
                if let index = try? Data(contentsOf: webRoot.appendingPathComponent("index.html")) {
                    deliver(task, response: APIResponse(
                        status: 200,
                        headers: [
                            "Content-Type": "text/html; charset=utf-8",
                            "Content-Length": String(index.count),
                            "Cache-Control": "no-cache",
                        ],
                        body: index
                    ))
                    return
                }
            }
            fail(task, message: "fichier introuvable", status: 404)
            return
        }

        let headers = [
            "Content-Type": mimeType(for: file.pathExtension),
            "Content-Length": String(data.count),
            "Cache-Control": cacheControl(for: file.pathExtension),
            "Access-Control-Allow-Origin": "*",
        ]
        deliver(task, response: APIResponse(status: 200, headers: headers, body: data))
    }

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "webmanifest": return "application/manifest+json; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "mp3": return "audio/mpeg"
        case "mp4", "m4a": return "audio/mp4"
        case "webm": return "audio/webm"
        default: return "application/octet-stream"
        }
    }

    private func cacheControl(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "js", "mjs", "css", "webmanifest":
            return "no-cache"
        default:
            return "public, max-age=86400"
        }
    }

    // MARK: - Réponses

    private func deliver(_ task: WKURLSchemeTask, response: APIResponse) {
        guard !cancelled.contains(ObjectIdentifier(task as AnyObject)) else { return }
        guard let http = HTTPURLResponse(
            url: task.request.url ?? URL(string: "flxsl://app/")!,
            statusCode: response.status,
            httpVersion: "HTTP/1.1",
            headerFields: response.headers
        ) else {
            task.didFailWithError(APIError(message: "réponse invalide"))
            return
        }
        task.didReceive(http)
        if !response.body.isEmpty {
            task.didReceive(response.body)
        }
        task.didFinish()
    }

    private func fail(_ task: WKURLSchemeTask, message: String, status: Int) {
        guard !cancelled.contains(ObjectIdentifier(task as AnyObject)) else { return }
        let payload = try? JSONSerialization.data(withJSONObject: ["error": message], options: [])
        let body = payload ?? Data("{\"error\":\"erreur\"}".utf8)
        deliver(task, response: APIResponse(
            status: status,
            headers: [
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(body.count),
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
            ],
            body: body
        ))
    }
}
