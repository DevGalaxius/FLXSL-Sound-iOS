import Foundation
import UIKit
import WebKit

/// Receives `window.webkit.messageHandlers.flx` calls from the injected
/// FlxNative shim and dispatches them to the client, player and picker.
final class Bridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?

    private let client = SoundCloudClient.shared
    private let player = NativePlayer()
    private let picker = MediaPicker()

    override init() {
        super.init()
        player.onPush = { [weak self] payload in
            self?.eval("window.__FLX_PLAYER__ && window.__FLX_PLAYER__(\(JSUtil.stringLiteral(payload)))")
        }
        player.onNext = { [weak self] in
            self?.eval("window.playNext && window.playNext(true)")
        }
        player.onPrevious = { [weak self] in
            self?.eval("window.playPrev && window.playPrev()")
        }
        picker.onWall = { [weak self] payload in
            self?.eval("window.__FLX_WALL__ && window.__FLX_WALL__(\(JSUtil.stringLiteral(payload)))")
        }
        picker.onCover = { [weak self] payload in
            self?.eval("window.__FLX_COVER__ && window.__FLX_COVER__(\(JSUtil.stringLiteral(payload)))")
        }
        picker.onWallError = { [weak self] in
            self?.eval("window.__FLX_WALL_ERROR__ && window.__FLX_WALL_ERROR__()")
        }
        picker.onCoverError = { [weak self] in
            self?.eval("window.__FLX_COVER_ERROR__ && window.__FLX_COVER_ERROR__()")
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "flx",
              let body = message.body as? [String: Any],
              let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []
        switch method {
        case "apiAsync":
            guard let path = args.first as? String else { return }
            let params = args.count > 1 ? (args[1] as? String) : nil
            let callback = args.count > 2 ? args[2] : nil
            Task { [weak self] in
                guard let self else { return }
                do {
                    let result = try await self.client.api(path: path, paramsJSON: params)
                    self.deliver(callback, result)
                } catch {
                    self.deliver(callback, JSUtil.errorJSON(error.localizedDescription))
                }
            }
        case "httpAsync":
            guard let address = args.first as? String else { return }
            let callback = args.count > 1 ? args[1] : nil
            Task { [weak self] in
                guard let self else { return }
                do {
                    let result = try await self.client.ccmixter(address)
                    self.deliver(callback, result)
                } catch {
                    self.deliver(callback, JSUtil.errorJSON(error.localizedDescription))
                }
            }
        case "openverseAsync":
            guard let address = args.first as? String else { return }
            let callback = args.count > 1 ? args[1] : nil
            Task { [weak self] in
                guard let self else { return }
                do {
                    let result = try await self.client.openverse(address)
                    self.deliver(callback, result)
                } catch {
                    self.deliver(callback, JSUtil.errorJSON(error.localizedDescription))
                }
            }
        case "resolveAsync":
            guard let id = args.first as? String else { return }
            let callback = args.count > 1 ? args[1] : nil
            Task { [weak self] in
                guard let self else { return }
                do {
                    let result = try await self.client.resolve(id: id)
                    self.deliver(callback, result)
                } catch {
                    self.deliver(callback, JSUtil.errorJSON(error.localizedDescription))
                }
            }
        case "play":
            guard let address = args.first as? String else { return }
            let meta = args.count > 1 ? (args[1] as? String) : nil
            player.play(urlString: address, referer: nil, meta: meta)
        case "playRef":
            guard let address = args.first as? String else { return }
            let meta = args.count > 1 ? (args[1] as? String) : nil
            let referer = args.count > 2 ? (args[2] as? String) : nil
            player.play(urlString: address, referer: referer, meta: meta)
        case "toggle":
            player.toggle()
        case "pause":
            player.pause()
        case "seek":
            if let value = args.first as? NSNumber {
                player.seek(seconds: value.doubleValue)
            }
        case "volume":
            if let value = args.first as? NSNumber {
                player.volume(value.doubleValue)
            }
        case "stop":
            player.stop()
        case "setOverlay":
            break
        case "pickImage":
            picker.pick(.image, from: presenter())
        case "pickVideo":
            picker.pick(.video, from: presenter())
        case "pickCover":
            picker.pick(.cover, from: presenter())
        default:
            break
        }
    }

    // MARK: - Results

    private func deliver(_ callback: Any?, _ text: String) {
        let id = callback as? String ?? ""
        eval("window.__flxNativeResult && window.__flxNativeResult(\(JSUtil.stringLiteral(id)), \(JSUtil.stringLiteral(text)))")
    }

    private func eval(_ script: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func presenter() -> UIViewController? {
        webView?.window?.rootViewController
    }
}
