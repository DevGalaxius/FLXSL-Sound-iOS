import Foundation
import WebKit

/// Serves the bundled web app and the user's wallpapers over `flx://app/...`.
/// Range requests are answered so `<video>` seeking and looping behave.
final class WebSchemeHandler: NSObject, WKURLSchemeHandler {
    private let queue = DispatchQueue(label: "com.flxsl.sound.scheme", qos: .userInitiated)
    private let lock = NSLock()
    private var stopped = Set<ObjectIdentifier>()
    private let documentRoot: URL
    private let webRoot: URL?
    private let chunkSize = 131_072

    override init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let wall = docs.appendingPathComponent("wall", isDirectory: true)
        try? FileManager.default.createDirectory(at: wall, withIntermediateDirectories: true)
        documentRoot = wall
        webRoot = Bundle.main.url(forResource: "web", withExtension: nil)
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask as AnyObject)
        queue.async { [weak self] in
            self?.serve(task: urlSchemeTask, id: id)
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask as AnyObject)
        lock.lock()
        stopped.insert(id)
        lock.unlock()
    }

    private func isStopped(_ id: ObjectIdentifier) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopped.contains(id)
    }

    private func serve(task: WKURLSchemeTask, id: ObjectIdentifier) {
        defer {
            lock.lock()
            stopped.remove(id)
            lock.unlock()
        }
        guard let url = task.request.url, url.host == "app" else {
            respondStatus(task, id, 400, "Bad Request")
            return
        }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let isWall = path.hasPrefix("/wall/")
        let base: URL?
        if isWall {
            base = documentRoot
        } else {
            base = webRoot
        }
        guard let base else {
            respondStatus(task, id, 404, "Not Found")
            return
        }
        let relative = isWall ? String(path.dropFirst("/wall/".count)) : String(path.dropFirst())
        let fileURL = base.appendingPathComponent(relative).standardizedFileURL
        let basePath = base.standardizedFileURL.path
        guard fileURL.path == basePath || fileURL.path.hasPrefix(basePath + "/") else {
            respondStatus(task, id, 403, "Forbidden")
            return
        }
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let size = (attributes[.size] as? NSNumber)?.int64Value else {
            respondStatus(task, id, 404, "Not Found")
            return
        }

        var status = 200
        var start: Int64 = 0
        var end: Int64 = size > 0 ? size - 1 : 0
        if size > 0, let header = task.request.value(forHTTPHeaderField: "Range"),
           let range = Self.parseRange(header, size: size) {
            start = range.0
            end = range.1
            status = 206
        }
        let length: Int64 = size == 0 ? 0 : end - start + 1
        var headers: [String: String] = [
            "Content-Type": Self.mimeType(for: fileURL.pathExtension),
            "Accept-Ranges": "bytes",
            "Content-Length": String(length),
            "Cache-Control": "no-cache",
        ]
        if status == 206 {
            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
        }
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
            respondStatus(task, id, 500, "Internal Server Error")
            return
        }
        if isStopped(id) { return }
        task.didReceive(response)
        guard length > 0, let handle = try? FileHandle(forReadingFrom: fileURL) else {
            if !isStopped(id) { task.didFinish() }
            return
        }
        defer { try? handle.close() }
        do {
            try handle.seek(toOffset: UInt64(start))
        } catch {
            if !isStopped(id) { task.didFinish() }
            return
        }
        var remaining = length
        var failed = false
        while remaining > 0 && !isStopped(id) {
            let want = Int(min(remaining, Int64(chunkSize)))
            guard let chunk = try? handle.read(upToCount: want), !chunk.isEmpty else {
                failed = true
                break
            }
            if isStopped(id) { return }
            task.didReceive(chunk)
            remaining -= Int64(chunk.count)
        }
        if isStopped(id) { return }
        if failed || remaining > 0 {
            task.didFailWithError(BridgeError("flux interrompu"))
        } else {
            task.didFinish()
        }
    }

    private func respondStatus(_ task: WKURLSchemeTask, _ id: ObjectIdentifier, _ code: Int, _ text: String) {
        guard !isStopped(id), let url = task.request.url else { return }
        let body = Data(text.utf8)
        let headers = [
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(body.count),
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
        task.didReceive(response)
        if !body.isEmpty { task.didReceive(body) }
        task.didFinish()
    }

    private static func parseRange(_ header: String, size: Int64) -> (Int64, Int64)? {
        let trimmed = header.trimmingCharacters(in: .whitespaces)
        guard trimmed.lowercased().hasPrefix("bytes=") else { return nil }
        let spec = trimmed.dropFirst("bytes=".count).split(separator: ",", maxSplits: 1).first.map(String.init) ?? ""
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let left = String(parts[0]).trimmingCharacters(in: .whitespaces)
        let right = String(parts[1]).trimmingCharacters(in: .whitespaces)
        if left.isEmpty {
            // suffix range: last N bytes
            guard let suffix = Int64(right), suffix > 0 else { return nil }
            let start = max(0, size - suffix)
            return (start, size - 1)
        }
        guard let start = Int64(left), start >= 0, start < size else { return nil }
        if right.isEmpty {
            return (start, size - 1)
        }
        guard let requestedEnd = Int64(right) else { return nil }
        let end = min(requestedEnd, size - 1)
        guard end >= start else { return nil }
        return (start, end)
    }

    private static func mimeType(for pathExtension: String) -> String {
        switch pathExtension.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "ttf": return "font/ttf"
        case "mp4", "m4v": return "video/mp4"
        case "mov": return "video/quicktime"
        case "webm": return "video/webm"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "wav": return "audio/wav"
        default: return "application/octet-stream"
        }
    }
}
