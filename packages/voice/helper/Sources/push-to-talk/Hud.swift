import AppKit

/// What the helper is doing, shown in the menu bar icon and the floating panel.
enum Phase {
    case idle, recording, working, speaking, problem

    var symbol: String {
        switch self {
        case .idle: return "mic"
        case .recording: return "mic.fill"
        case .working: return "ellipsis.circle"
        case .speaking: return "speaker.wave.2.fill"
        case .problem: return "exclamationmark.triangle.fill"
        }
    }

    var tint: NSColor {
        switch self {
        case .recording: return .systemRed
        case .problem: return .systemYellow
        case .speaking: return .systemBlue
        default: return .labelColor
        }
    }
}

/// A thin bar that follows how loud the microphone is, so it is clear the assistant hears you.
final class LevelBar: NSView {
    private let fill = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.tertiaryLabelColor.cgColor
        layer?.cornerRadius = 2
        fill.backgroundColor = NSColor.systemRed.cgColor
        fill.cornerRadius = 2
        fill.anchorPoint = .zero
        layer?.addSublayer(fill)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// `level` runs from 0 (silence) to 1 (loud).
    func set(_ level: CGFloat) {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.08)
        fill.frame = CGRect(x: 0, y: 0, width: bounds.width * max(0.02, min(1, level)), height: bounds.height)
        CATransaction.commit()
    }
}

/// A small floating panel near the bottom of the screen: Listening, Transcribing, Thinking, Speaking, or what went wrong.
/// It never takes the keyboard, shows on every Space and over full-screen apps, and hides itself when the assistant is
/// done. It ignores the mouse too, except while `onClick` is set (after a hotkey question it was not sure of: a click
/// opens the question to correct it).
final class Hud {
    private let panel: NSPanel
    private let icon = NSImageView()
    private let title = NSTextField(labelWithString: "")
    private let detail = NSTextField(wrappingLabelWithString: "")
    private let level = LevelBar(frame: .zero)
    private var hideWork: DispatchWorkItem?
    private let clickTarget = ClickTarget()
    /// Set while a click on the panel should do something; nil makes the panel ignore the mouse again.
    var onClick: (() -> Void)? {
        didSet { panel.ignoresMouseEvents = onClick == nil }
    }
    private let width: CGFloat = 460
    /// The panel's width less its side padding, the icon and the gap after it.
    private var textWidth: CGFloat { width - 18 - 34 - 14 - 18 }

    init() {
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: width, height: 84), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false

        let backdrop = NSVisualEffectView()
        backdrop.material = .hudWindow
        backdrop.blendingMode = .behindWindow
        backdrop.state = .active
        backdrop.wantsLayer = true
        backdrop.layer?.cornerRadius = 16
        backdrop.layer?.masksToBounds = true
        panel.contentView = backdrop

        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 26, weight: .semibold)
        icon.translatesAutoresizingMaskIntoConstraints = false
        title.font = .systemFont(ofSize: 16, weight: .semibold)
        title.lineBreakMode = .byTruncatingTail
        detail.font = .systemFont(ofSize: 13)
        detail.textColor = .secondaryLabelColor
        detail.maximumNumberOfLines = 3
        detail.cell?.wraps = true
        detail.cell?.truncatesLastVisibleLine = true
        detail.preferredMaxLayoutWidth = textWidth
        detail.translatesAutoresizingMaskIntoConstraints = false
        level.translatesAutoresizingMaskIntoConstraints = false

        let text = NSStackView(views: [title, detail, level])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 5
        text.translatesAutoresizingMaskIntoConstraints = false
        // The panel is exactly as tall as its text: these must not stretch or squash.
        text.setHuggingPriority(.required, for: .vertical)
        for label in [title, detail] {
            label.setContentCompressionResistancePriority(.required, for: .vertical)
            label.setContentHuggingPriority(.required, for: .vertical)
        }
        backdrop.addSubview(icon)
        backdrop.addSubview(text)
        NSLayoutConstraint.activate([
            backdrop.widthAnchor.constraint(equalToConstant: width),
            icon.leadingAnchor.constraint(equalTo: backdrop.leadingAnchor, constant: 18),
            icon.centerYAnchor.constraint(equalTo: backdrop.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 34),
            text.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 14),
            text.trailingAnchor.constraint(equalTo: backdrop.trailingAnchor, constant: -18),
            text.topAnchor.constraint(equalTo: backdrop.topAnchor, constant: 16),
            text.bottomAnchor.constraint(equalTo: backdrop.bottomAnchor, constant: -16),
            level.heightAnchor.constraint(equalToConstant: 4),
            level.widthAnchor.constraint(equalToConstant: textWidth),
            detail.widthAnchor.constraint(equalToConstant: textWidth),
        ])
        clickTarget.action = { [weak self] in self?.onClick?() }
        backdrop.addGestureRecognizer(NSClickGestureRecognizer(target: clickTarget, action: #selector(ClickTarget.clicked)))
    }

    /// Shows the panel with a state and an optional second line. `stayFor` hides it again after that many seconds.
    func show(_ phase: Phase, _ headline: String, detail text: String? = nil, stayFor: TimeInterval? = nil) {
        hideWork?.cancel()
        icon.image = NSImage(systemSymbolName: phase.symbol, accessibilityDescription: headline)
        icon.contentTintColor = phase.tint
        title.stringValue = headline
        detail.stringValue = text ?? ""
        detail.isHidden = (text ?? "").isEmpty
        level.isHidden = phase != .recording
        if phase == .recording { level.set(0) }
        pulse(phase == .recording || phase == .working)

        panel.contentView?.layoutSubtreeIfNeeded()
        let size = panel.contentView?.fittingSize ?? NSSize(width: width, height: 84)
        let screen = NSScreen.screens.first { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.main
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        panel.setFrame(NSRect(x: area.midX - size.width / 2, y: area.minY + 90, width: size.width, height: size.height), display: true)
        panel.alphaValue = 1
        panel.orderFrontRegardless()

        if let stayFor { hide(after: stayFor) }
    }

    /// Follows the microphone while listening. `level` runs from 0 to 1.
    func setLevel(_ value: CGFloat) {
        level.set(value)
    }

    func hide(after delay: TimeInterval = 0) {
        hideWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.25
                self.panel.animator().alphaValue = 0
            }, completionHandler: { self.panel.orderOut(nil) })
        }
        hideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// A slow pulse on the icon while the assistant is listening or working, so the panel never looks frozen.
    private func pulse(_ on: Bool) {
        icon.wantsLayer = true
        icon.layer?.removeAnimation(forKey: "pulse")
        guard on else { return }
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = 1
        animation.toValue = 0.35
        animation.duration = 0.7
        animation.autoreverses = true
        animation.repeatCount = .infinity
        icon.layer?.add(animation, forKey: "pulse")
    }
}

/// Receives the panel's click for the gesture recogniser, which needs an Objective-C target.
final class ClickTarget: NSObject {
    var action: (() -> Void)?
    @objc func clicked() { action?() }
}
