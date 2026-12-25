import Foundation

enum JSUtil {
    /// JSON-encode a Swift string as a JS string literal (quotes included).
    static func stringLiteral(_ value: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
           let text = String(data: data, encoding: .utf8) {
            return text
        }
        return "\"\""
    }

    static func errorJSON(_ message: String) -> String {
        let object: [String: Any] = ["__error": message]
        if let data = try? JSONSerialization.data(withJSONObject: object),
           let text = String(data: data, encoding: .utf8) {
            return text
        }
        return "{\"__error\":\"error\"}"
    }
}

struct BridgeError: LocalizedError {
    let message: String

    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? {
        message
    }
}
