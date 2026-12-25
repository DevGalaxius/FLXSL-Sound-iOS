import UIKit
import PhotosUI
import UniformTypeIdentifiers

/// PHPicker replaces the Android file chooser: wallpaper image, wallpaper
/// video, or playlist cover. Everything is processed off the main thread and
/// delivered as the same payloads the Android bridge sends.
final class MediaPicker: NSObject, PHPickerViewControllerDelegate {
    enum Kind {
        case image
        case video
        case cover
    }

    var onWall: ((String) -> Void)?
    var onCover: ((String) -> Void)?
    var onWallError: (() -> Void)?
    var onCoverError: (() -> Void)?

    private var kind: Kind = .image

    private var wallDirectory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let directory = docs.appendingPathComponent("wall", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    func pick(_ kind: Kind, from presenter: UIViewController?) {
        guard let presenter else { return }
        self.kind = kind
        var configuration = PHPickerConfiguration(photoLibrary: .shared())
        configuration.filter = kind == .video ? .videos : .images
        configuration.selectionLimit = 1
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        presenter.present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let provider = results.first?.itemProvider else { return }
        let name = provider.suggestedName ?? "media"
        switch kind {
        case .cover:
            loadImage(provider) { [weak self] image in
                guard let self else { return }
                guard let image, let data = Self.coverJPEG(image) else {
                    DispatchQueue.main.async { self.onCoverError?() }
                    return
                }
                let payload: [String: Any] = [
                    "kind": "cover",
                    "url": "data:image/jpeg;base64," + data.base64EncodedString(),
                    "name": name,
                ]
                guard let json = Self.serialize(payload) else {
                    DispatchQueue.main.async { self.onCoverError?() }
                    return
                }
                DispatchQueue.main.async { self.onCover?(json) }
            }
        case .image:
            loadImage(provider) { [weak self] image in
                guard let self else { return }
                guard let image, let data = Self.wallJPEG(image) else {
                    DispatchQueue.main.async { self.onWallError?() }
                    return
                }
                let target = self.wallDirectory.appendingPathComponent("wall-image.jpg")
                do {
                    try data.write(to: target, options: .atomic)
                } catch {
                    DispatchQueue.main.async { self.onWallError?() }
                    return
                }
                let payload: [String: Any] = [
                    "kind": "image",
                    "url": "flx://app/wall/wall-image.jpg?v=\(Self.stamp())",
                    "name": name,
                ]
                guard let json = Self.serialize(payload) else {
                    DispatchQueue.main.async { self.onWallError?() }
                    return
                }
                DispatchQueue.main.async { self.onWall?(json) }
            }
        case .video:
            loadVideo(provider) { [weak self] savedName in
                guard let self else { return }
                guard let savedName else {
                    DispatchQueue.main.async { self.onWallError?() }
                    return
                }
                let payload: [String: Any] = [
                    "kind": "video",
                    "url": "flx://app/wall/\(savedName)?v=\(Self.stamp())",
                    "name": name,
                ]
                guard let json = Self.serialize(payload) else {
                    DispatchQueue.main.async { self.onWallError?() }
                    return
                }
                DispatchQueue.main.async { self.onWall?(json) }
            }
        }
    }

    // MARK: - Loading

    private func loadImage(_ provider: NSItemProvider, completion: @escaping (UIImage?) -> Void) {
        guard provider.canLoadObject(ofClass: UIImage.self) else {
            completion(nil)
            return
        }
        provider.loadObject(ofClass: UIImage.self) { object, _ in
            completion(object as? UIImage)
        }
    }

    private func loadVideo(_ provider: NSItemProvider, completion: @escaping (String?) -> Void) {
        let type = provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
            ? UTType.movie.identifier
            : UTType.video.identifier
        provider.loadFileRepresentation(forTypeIdentifier: type) { [weak self] url, _ in
            guard let self, let url else {
                completion(nil)
                return
            }
            let ext = url.pathExtension.isEmpty ? "mp4" : url.pathExtension.lowercased()
            let name = "wall-video.\(ext)"
            let target = self.wallDirectory.appendingPathComponent(name)
            let manager = FileManager.default
            for old in (try? manager.contentsOfDirectory(at: self.wallDirectory, includingPropertiesForKeys: nil)) ?? [] {
                if old.lastPathComponent.hasPrefix("wall-video.") {
                    try? manager.removeItem(at: old)
                }
            }
            do {
                try manager.copyItem(at: url, to: target)
                completion(name)
            } catch {
                completion(nil)
            }
        }
    }

    // MARK: - Image transforms

    private static func render(_ image: UIImage, width: CGFloat, height: CGFloat, quality: CGFloat, fill: Bool) -> Data? {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let size = CGSize(width: width, height: height)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.jpegData(withCompressionQuality: quality) { context in
            UIColor.black.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let sourceWidth = image.size.width
            let sourceHeight = image.size.height
            guard sourceWidth > 0, sourceHeight > 0 else { return }
            let scale = fill
                ? max(width / sourceWidth, height / sourceHeight)
                : min(width / sourceWidth, height / sourceHeight)
            let drawWidth = sourceWidth * scale
            let drawHeight = sourceHeight * scale
            image.draw(in: CGRect(
                x: (width - drawWidth) / 2,
                y: (height - drawHeight) / 2,
                width: drawWidth,
                height: drawHeight
            ))
        }
    }

    private static func coverJPEG(_ image: UIImage) -> Data? {
        render(image, width: 720, height: 720, quality: 0.84, fill: true)
    }

    private static func wallJPEG(_ image: UIImage) -> Data? {
        let sourceWidth = image.size.width
        let sourceHeight = image.size.height
        guard sourceWidth > 0, sourceHeight > 0 else { return nil }
        let longest = max(sourceWidth, sourceHeight)
        let cap: CGFloat = 4096
        let scale = longest > cap ? cap / longest : 1
        return render(
            image,
            width: max(1, (sourceWidth * scale).rounded()),
            height: max(1, (sourceHeight * scale).rounded()),
            quality: 0.92,
            fill: false
        )
    }

    private static func serialize(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func stamp() -> Int {
        Int(Date().timeIntervalSince1970 * 1000)
    }
}
