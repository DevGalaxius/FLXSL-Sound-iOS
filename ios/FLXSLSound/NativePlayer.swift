import AVFoundation
import MediaPlayer
import UIKit

/// Native AVPlayer stack exposed to the web layer through the same
/// `window.__FLX_PLAYER__` protocol the Android MediaPlayer bridge uses.
/// HLS on SoundCloud and the progressive sources both play here.
final class NativePlayer {
    var onPush: ((String) -> Void)?
    var onNext: (() -> Void)?
    var onPrevious: (() -> Void)?

    private struct Meta {
        var title = ""
        var artist = ""
        var artwork: String?
        var duration: Double = 0
    }

    private let player = AVPlayer()
    private let session = AVAudioSession.sharedInstance()
    private var timeObserver: Any?
    private var itemStatus: NSKeyValueObservation?
    private var timeControl: NSKeyValueObservation?
    private var observers: [NSObjectProtocol] = []
    private var duration: Double = 0
    private var stopped = true
    private var ended = false
    private var hasSession = false
    private var metaTitle = ""
    private var metaArtist = ""
    private var metaArtwork: String?
    private var nowPlaying: [String: Any] = [:]

    init() {
        player.automaticallyWaitsToMinimizeStalling = true
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.4, preferredTimescale: 600),
            queue: .main
        ) { [weak self] _ in
            self?.tick()
        }
        timeControl = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.controlChanged() }
        }
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main) { [weak self] note in
            guard let self, let item = note.object as? AVPlayerItem, item === self.player.currentItem else { return }
            self.ended = true
            self.push(state: "ended")
            self.updateNowPlaying(rate: 0)
        })
        observers.append(center.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: nil, queue: .main) { [weak self] note in
            guard let self, let item = note.object as? AVPlayerItem, item === self.player.currentItem else { return }
            let message = (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)?.localizedDescription ?? "lecture"
            self.push(state: "error", error: message)
        })
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
            self?.interrupted(note)
        })
        configureCommands()
    }

    deinit {
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        itemStatus?.invalidate()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
    }

    // MARK: - Bridge entry points

    func play(urlString: String, referer: String?, meta: String?) {
        DispatchQueue.main.async {
            guard let url = URL(string: urlString) else {
                self.push(state: "error", error: "URL invalide")
                return
            }
            self.start(url: url, referer: referer, meta: meta)
        }
    }

    func toggle() {
        guard !stopped, !ended, player.currentItem != nil else { return }
        if player.timeControlStatus == .paused {
            player.play()
            push(state: "playing")
        } else {
            player.pause()
            push(state: "paused")
        }
    }

    func pause() {
        guard !stopped, player.timeControlStatus != .paused else { return }
        player.pause()
        push(state: "paused")
    }

    func seek(seconds: Double) {
        guard !stopped, player.currentItem != nil else { return }
        let target = max(0, seconds)
        ended = false
        let time = CMTime(seconds: target, preferredTimescale: 600)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, !self.stopped else { return }
                self.push(state: self.player.timeControlStatus == .paused ? "paused" : "playing", position: target)
            }
        }
    }

    func volume(_ value: Double) {
        player.volume = Float(min(1, max(0, value)))
    }

    func stop() {
        DispatchQueue.main.async {
            self.stopped = true
            self.ended = false
            self.detachItem()
            self.duration = 0
            self.nowPlaying = [:]
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            if self.hasSession {
                try? self.session.setActive(false, options: .notifyOthersOnDeactivation)
                self.hasSession = false
            }
            self.push(state: "stopped", position: 0)
        }
    }

    // MARK: - Playback

    private func start(url: URL, referer: String?, meta: String?) {
        activateSession()
        detachItem()
        let parsed = Self.parseMeta(meta)
        metaTitle = parsed.title
        metaArtist = parsed.artist
        metaArtwork = parsed.artwork
        duration = parsed.duration
        ended = false
        stopped = false
        let asset: AVURLAsset
        if let referer, !referer.isEmpty {
            // Field read by AVFoundation for per-asset request headers.
            let headers = ["Referer": referer, "User-Agent": SoundCloudClient.userAgent]
            asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        } else {
            asset = AVURLAsset(url: url)
        }
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 4
        observe(item)
        player.replaceCurrentItem(with: item)
        setupNowPlaying()
        player.play()
        push(state: "playing", position: 0)
    }

    private func observe(_ item: AVPlayerItem) {
        itemStatus?.invalidate()
        itemStatus = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self, item === self.player.currentItem else { return }
                switch item.status {
                case .readyToPlay:
                    self.syncDuration(item)
                    if self.player.timeControlStatus != .paused && !self.ended {
                        self.push(state: "playing")
                    }
                case .failed:
                    self.push(state: "error", error: item.error?.localizedDescription ?? "media")
                case .unknown:
                    break
                @unknown default:
                    break
                }
            }
        }
    }

    private func detachItem() {
        itemStatus?.invalidate()
        itemStatus = nil
        player.pause()
        player.replaceCurrentItem(with: nil)
    }

    private func syncDuration(_ item: AVPlayerItem?) {
        guard let item else { return }
        let seconds = item.duration.seconds
        if seconds.isFinite && seconds > 0 {
            duration = seconds
        }
    }

    private func tick() {
        guard !stopped, !ended, player.currentItem != nil else { return }
        push(state: player.timeControlStatus == .paused ? "paused" : "playing")
        updateNowPlaying(rate: player.timeControlStatus == .paused ? 0 : 1)
    }

    private func controlChanged() {
        guard !stopped, !ended, player.currentItem != nil else { return }
        switch player.timeControlStatus {
        case .playing:
            push(state: "playing")
            updateNowPlaying(rate: 1)
        case .waitingToPlayAtSpecifiedRate:
            push(state: "playing")
        case .paused:
            push(state: "paused")
            updateNowPlaying(rate: 0)
        @unknown default:
            break
        }
    }

    private func push(state: String, error: String? = nil, position: Double? = nil) {
        let seconds = position ?? currentTime()
        var object: [String: Any] = [
            "state": state,
            "position": seconds.isFinite ? max(0, seconds) : 0,
            "duration": duration.isFinite && duration > 0 ? duration : 0,
        ]
        if let error { object["error"] = error }
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return }
        onPush?(text)
    }

    private func currentTime() -> Double {
        let seconds = player.currentTime().seconds
        return seconds.isFinite ? seconds : 0
    }

    private func activateSession() {
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
            hasSession = true
        } catch {
            hasSession = false
        }
    }

    private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            if !stopped {
                player.pause()
                push(state: "paused")
            }
        case .ended:
            let optionsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            if options.contains(.shouldResume), !stopped, !ended, player.currentItem != nil {
                try? session.setActive(true)
                player.play()
            }
        @unknown default:
            break
        }
    }

    private static func parseMeta(_ raw: String?) -> Meta {
        var meta = Meta()
        guard let raw, let data = raw.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return meta
        }
        meta.title = object["title"] as? String ?? ""
        meta.artist = object["artist"] as? String ?? ""
        meta.artwork = object["artwork"] as? String
        if let value = object["duration"] as? NSNumber {
            meta.duration = value.doubleValue
        }
        return meta
    }

    // MARK: - Lock screen / Control Center

    private func setupNowPlaying() {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: metaTitle,
            MPMediaItemPropertyArtist: metaArtist,
            MPMediaItemPropertyAlbumTitle: "FLXSL Sound",
            MPNowPlayingInfoPropertyPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime(),
        ]
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        nowPlaying = info
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        guard let artworkAddress = metaArtwork, let url = URL(string: artworkAddress) else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self, self.metaArtwork == artworkAddress, !self.stopped else { return }
                let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? self.nowPlaying
                current[MPMediaItemPropertyArtwork] = artwork
                MPNowPlayingInfoCenter.default().nowPlayingInfo = current
            }
        }.resume()
    }

    private func updateNowPlaying(rate: Double) {
        guard !nowPlaying.isEmpty else { return }
        nowPlaying[MPNowPlayingInfoPropertyPlaybackRate] = rate
        nowPlaying[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentTime()
        if duration > 0 {
            nowPlaying[MPMediaItemPropertyPlaybackDuration] = duration
        }
        var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? nowPlaying
        for (key, value) in nowPlaying {
            current[key] = value
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = current
    }

    private func configureCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            guard let self, !self.stopped, !self.ended else { return .commandFailed }
            self.player.play()
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            guard let self, !self.stopped else { return .commandFailed }
            self.player.pause()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self, !self.stopped else { return .commandFailed }
            if self.player.timeControlStatus == .paused { self.player.play() } else { self.player.pause() }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.onNext?()
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.onPrevious?()
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let position = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self.seek(seconds: position.positionTime)
            return .success
        }
    }
}
