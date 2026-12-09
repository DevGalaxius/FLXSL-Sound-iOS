import AVFoundation
import MediaPlayer
import UIKit
import WebKit

/// Lecteur natif de la coquille iOS.
///
/// La page web reste maîtresse de la file et de l'interface ; ce pont ne fait
/// que jouer une URL (HLS ou progressive), publier l'état vers
/// `window.__FLX_PLAYER__` et relayer les commandes de l'écran verrouillé.
/// Toutes les méthodes publiques doivent être appelées depuis le thread
/// principal (le gestionnaire de messages WKWebView le garantit).
final class PlayerBridge {
    private weak var webView: WKWebView?
    private let player = AVPlayer()
    private var item: AVPlayerItem?
    private var timeObserver: Any?
    private var observations: [NSKeyValueObservation] = []
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var interruptionsObserver: NSObjectProtocol?
    private var artworkTask: URLSessionDataTask?
    private var artworkCache: [String: MPMediaItemArtwork] = [:]
    private var currentURL = ""
    private var currentReferer: String?
    private var currentMeta: [String: Any] = [:]
    private var retries = 0
    private var retryWork: DispatchWorkItem?
    private var reportedEnded = false

    private let userAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"

    deinit {
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        if let interruptionsObserver { NotificationCenter.default.removeObserver(interruptionsObserver) }
        retryWork?.cancel()
        artworkTask?.cancel()
    }

    // MARK: - Cycle de vie

    func attach(to webView: WKWebView) {
        self.webView = webView
        player.actionAtItemEnd = .none
        player.volume = 1

        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
            queue: .main
        ) { [weak self] _ in
            self?.publishState()
        }

        interruptionsObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            guard let self else { return }
            let info = note.userInfo ?? [:]
            let type = (info[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 0
            if type == AVAudioSession.InterruptionType.began.rawValue {
                self.player.pause()
                self.publishState()
            } else if type == AVAudioSession.InterruptionType.ended.rawValue {
                let opts = (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
                if AVAudioSession.InterruptionOptions(rawValue: opts).contains(.shouldResume) {
                    self.activateSession()
                    self.player.play()
                }
                self.publishState()
            }
        }

        configureRemoteCommands()
    }

    private func activateSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            // Le pont continue : AVPlayer peut tout de même tenter la lecture.
        }
    }

    // MARK: - Commandes JS

    func play(url raw: String, meta: String, referer: String?) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed) else {
            publishState(force: "error")
            return
        }
        currentURL = trimmed
        currentReferer = referer
        retries = 0
        retryWork?.cancel()
        reportedEnded = false
        artworkTask?.cancel()
        currentMeta = Self.parseMeta(meta)
        activateSession()
        load(url: url, referer: referer)
        publishState()
    }

    func stop() {
        retryWork?.cancel()
        player.pause()
        player.replaceCurrentItem(with: nil)
        item = nil
        currentURL = ""
        currentReferer = nil
        clearNowPlaying()
        publishState(force: "stopped")
    }

    func seek(_ position: Double) {
        guard position.isFinite, position >= 0 else { return }
        player.seek(
            to: CMTime(seconds: position, preferredTimescale: 600),
            toleranceBefore: .zero,
            toleranceAfter: .zero
        ) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self else { return }
                self.reportedEnded = false
                self.publishState()
            }
        }
    }

    func toggle() {
        if player.timeControlStatus != .paused {
            player.pause()
        } else {
            if player.currentItem == nil, let url = URL(string: currentURL) {
                load(url: url, referer: currentReferer)
            }
            activateSession()
            player.play()
        }
        publishState()
    }

    func setVolume(_ value: Double) {
        let safe = value.isFinite ? value : 1
        player.volume = Float(min(1, max(0, safe)))
    }

    func sync() {
        publishState()
    }

    // MARK: - Chargement

    private func load(url: URL, referer: String?) {
        var headers: [String: String] = [
            "User-Agent": userAgent,
            "Accept": "*/*",
        ]
        if let referer, !referer.isEmpty {
            headers["Referer"] = referer
            headers["Origin"] = "https://ccmixter.org"
        }
        // La constante Swift n'existe qu'à partir d'iOS 16 ; la clé brute est
        // acceptée depuis iOS 4.3 et garde la cible à iOS 15.
        let asset = AVURLAsset(
            url: url,
            options: ["AVURLAssetHTTPHeaderFieldsKey": headers]
        )
        let newItem = AVPlayerItem(asset: asset)
        newItem.preferredForwardBufferDuration = 4
        item = newItem
        player.replaceCurrentItem(with: newItem)
        observe(newItem)
        updateNowPlaying()
        player.play()
    }

    private func observe(_ newItem: AVPlayerItem) {
        observations.forEach { $0.invalidate() }
        observations = []

        observations.append(
            newItem.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
                DispatchQueue.main.async {
                    guard let self else { return }
                    switch item.status {
                    case .readyToPlay:
                        self.publishState()
                        self.updateNowPlayingDuration()
                    case .failed:
                        self.handleFailure(item.error)
                    default:
                        break
                    }
                }
            }
        )

        observations.append(
            player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async {
                    self?.publishState()
                }
            }
        )

        observations.append(
            player.observe(\.rate, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async {
                    self?.publishState()
                }
            }
        )

        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: newItem,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.reportedEnded else { return }
            self.reportedEnded = true
            self.publishState(force: "ended")
        }

        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: newItem,
            queue: .main
        ) { [weak self] note in
            let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            self?.handleFailure(error)
        }
    }

    private func handleFailure(_ error: Error?) {
        guard !currentURL.isEmpty else { return }
        if retries < 2 {
            retries += 1
            let work = DispatchWorkItem { [weak self] in
                guard let self, !self.currentURL.isEmpty, let url = URL(string: self.currentURL) else { return }
                self.load(url: url, referer: self.currentReferer)
            }
            retryWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: work)
            return
        }
        player.pause()
        publishState(force: "error")
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    // MARK: - État vers la page

    private func publishState(force: String? = nil) {
        var position = player.currentTime().seconds
        if !position.isFinite { position = 0 }
        var duration = player.currentItem?.duration.seconds ?? 0
        if !duration.isFinite || duration < 0 { duration = 0 }

        let state: String
        if let force {
            state = force
        } else if reportedEnded {
            state = "ended"
        } else if player.timeControlStatus == .paused {
            state = "paused"
        } else {
            state = "playing"
        }

        let payload: [String: Any] = [
            "state": state,
            "position": max(0, position),
            "duration": max(0, duration),
        ]
        guard
            let data = try? JSONSerialization.data(withJSONObject: payload),
            let text = String(data: data, encoding: .utf8)
        else { return }
        evaluate("window.__FLX_PLAYER__ && window.__FLX_PLAYER__(\(Self.jsString(text)));")

        if var info = MPNowPlayingInfoCenter.default().nowPlayingInfo {
            info[MPNowPlayingInfoPropertyPlaybackRate] = player.rate
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, position)
            MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        }

        if state == "playing" {
            MPNowPlayingInfoCenter.default().playbackState = .playing
        } else if state == "paused" {
            MPNowPlayingInfoCenter.default().playbackState = .paused
        } else if state == "ended" || state == "error" {
            MPNowPlayingInfoCenter.default().playbackState = .stopped
        }
    }

    private func evaluate(_ script: String) {
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Écran verrouillé

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true

        // Les gestionnaires de commandes distantes ne sont pas garantis sur le
        // thread principal ; AVPlayer et evaluateJavaScript le réclament.
        center.playCommand.addTarget { [weak self] _ in
            DispatchQueue.main.async {
                guard let self else { return }
                self.activateSession()
                self.player.play()
                self.publishState()
            }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            DispatchQueue.main.async {
                guard let self else { return }
                self.player.pause()
                self.publishState()
            }
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            DispatchQueue.main.async {
                self?.toggle()
            }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            DispatchQueue.main.async {
                self?.evaluate("window.__FLX_REMOTE__ && window.__FLX_REMOTE__('next');")
            }
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            DispatchQueue.main.async {
                self?.evaluate("window.__FLX_REMOTE__ && window.__FLX_REMOTE__('prev');")
            }
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let e = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            DispatchQueue.main.async {
                self?.seek(e.positionTime)
            }
            return .success
        }
    }

    private func updateNowPlaying() {
        guard !currentURL.isEmpty else {
            clearNowPlaying()
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: currentMeta["title"] as? String ?? "FLXSL Sound",
            MPMediaItemPropertyArtist: currentMeta["artist"] as? String ?? "",
            MPMediaItemPropertyAlbumTitle: "FLXSL Sound",
            MPNowPlayingInfoPropertyExternalContentIdentifier: currentURL,
        ]
        if let duration = currentMeta["duration"] as? Double, duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        info[MPNowPlayingInfoPropertyPlaybackRate] = player.rate
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, player.currentTime().seconds)

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info

        guard
            let art = currentMeta["artwork"] as? String,
            !art.isEmpty,
            let url = URL(string: art)
        else { return }
        if let cached = artworkCache[art] {
            setArtwork(cached, url: art)
            return
        }
        artworkTask?.cancel()
        artworkTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self else { return }
                let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.artworkCache[art] = artwork
                if self.currentMeta["artwork"] as? String == art {
                    self.setArtwork(artwork, url: art)
                }
            }
        }
        artworkTask?.resume()
    }

    private func setArtwork(_ artwork: MPMediaItemArtwork, url: String) {
        guard currentMeta["artwork"] as? String == url else { return }
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyArtwork] = artwork
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func updateNowPlayingDuration() {
        guard var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
        let seconds = player.currentItem?.duration.seconds ?? 0
        if seconds.isFinite, seconds > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = seconds
            MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        }
    }

    private func clearNowPlaying() {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    // MARK: - Outils

    private static func parseMeta(_ raw: String) -> [String: Any] {
        guard
            let data = raw.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data),
            let dict = object as? [String: Any]
        else { return [:] }
        return dict
    }

    private static func jsString(_ value: String) -> String {
        guard
            let data = try? JSONSerialization.data(withJSONObject: [value]),
            let array = String(data: data, encoding: .utf8)
        else { return "\"\"" }
        // ["texte"] -> "texte"
        return String(array.dropFirst().dropLast())
    }
}
