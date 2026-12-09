import UIKit
import WebKit

final class WebViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var webView: WKWebView!
    private var player: PlayerBridge!
    private var schemeHandler: AppSchemeHandler!

    // Injecté avant config.js / api.js / app.js. Le pont ne expose que le
    // lecteur : isNative reste false, donc les appels /api passent par le
    // schéma flxsl:// et non par le pont natif Android.
    private static let bridgeJS = #"""
    (function () {
      window.FLX_NATIVE_APP = true;
      window.FLX_IOS = true;
      window.FLX_YT_DIRECT = true;

      function send(cmd, args) {
        try {
          if (!window.webkit || !window.webkit.messageHandlers || !window.webkit.messageHandlers.flx) return;
          var payload = args || {};
          payload.cmd = cmd;
          window.webkit.messageHandlers.flx.postMessage(payload);
        } catch (e) {}
      }

      window.FLX_PLAYER_BRIDGE = {
        play: function (url, meta) { send("play", { url: String(url || ""), meta: String(meta || "") }); },
        playRef: function (url, meta, referer) {
          send("play", {
            url: String(url || ""),
            meta: String(meta || ""),
            referer: String(referer || "")
          });
        },
        stop: function () { send("stop"); },
        seek: function (position) { send("seek", { position: Number(position) || 0 }); },
        toggle: function () { send("toggle"); },
        volume: function (value) { send("volume", { value: Number(value) || 0 }); },
        setOverlay: function (value) { send("overlay", { value: !!value }); },
        sync: function () { send("sync"); },
        pickCover: function () {},
        pickImage: function () {},
        pickVideo: function () {}
      };
    })();
    """#

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
    override var prefersHomeIndicatorAutoHidden: Bool { false }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let api = APIService()
        schemeHandler = AppSchemeHandler(api: api)
        player = PlayerBridge()

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(schemeHandler, forURLScheme: "flxsl")
        config.userContentController.add(self, name: "flx")
        config.userContentController.addUserScript(
            WKUserScript(
                source: Self.bridgeJS,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false

        player.attach(to: webView)
        view.addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        guard let start = URL(string: "flxsl://app/index.html") else { return }
        webView.load(URLRequest(url: start))
    }

    deinit {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "flx")
    }

    // MARK: - Pont JS

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "flx",
              let body = message.body as? [String: Any],
              let cmd = body["cmd"] as? String else { return }

        switch cmd {
        case "play":
            let url = body["url"] as? String ?? ""
            let meta = body["meta"] as? String ?? ""
            let referer = body["referer"] as? String
            player.play(url: url, meta: meta, referer: referer)
        case "stop":
            player.stop()
        case "seek":
            player.seek(body["position"] as? Double ?? 0)
        case "toggle":
            player.toggle()
        case "volume":
            player.setVolume(body["value"] as? Double ?? 1)
        case "sync":
            player.sync()
        default:
            break
        }
    }

    // MARK: - Navigation

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.scheme == "flxsl" {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme != "flxsl" {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

    private func showLoadError(_ error: Error) {
        guard presentedViewController == nil else { return }
        let alert = UIAlertController(
            title: "FLXSL Sound",
            message: "La page locale n'a pas pu être chargée. Réessayez.",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Réessayer", style: .default) { [weak self] _ in
            guard let self else { return }
            self.webView.load(URLRequest(url: URL(string: "flxsl://app/index.html")!))
        })
        alert.addAction(UIAlertAction(title: "Fermer", style: .cancel))
        present(alert, animated: true)
    }
}
