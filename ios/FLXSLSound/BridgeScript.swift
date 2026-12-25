import Foundation

enum BridgeScript {
    /// Injected at document start: exposes the same `window.FlxNative` surface
    /// the Android WebView provides, backed by the `flx` message handler.
    static let source = """
    (function () {
      if (window.FlxNative) return;
      function post(method, args) {
        try {
          window.webkit.messageHandlers.flx.postMessage({ method: method, args: Array.prototype.slice.call(args) });
        } catch (e) {}
      }
      var names = ["apiAsync", "httpAsync", "openverseAsync", "resolveAsync", "play", "playRef", "toggle", "pause", "seek", "volume", "stop", "setOverlay", "pickImage", "pickVideo", "pickCover"];
      var bridge = {};
      names.forEach(function (name) {
        bridge[name] = function () { post(name, arguments); };
      });
      window.FlxNative = bridge;
    })();
    """
}
