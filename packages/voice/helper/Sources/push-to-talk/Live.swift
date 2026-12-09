// Live conversation from the menu bar: "Start conversation" (or its hotkey)
// opens a small panel with the live voice page from the page server on this Mac
// (http://127.0.0.1:7890, a launchd service). The page joins a LiveKit room with
// the microphone and plays the answer, so no browser and no terminal are needed.
// The LiveKit server, the worker and the page server are launchd services; see
// packages/voice-live/README.md. The wake phrase is off while a conversation is on.
import AppKit
import WebKit

/// Where the page server listens. Only this origin may load in the panel or use the microphone.
let livePageHost = "127.0.0.1"
let livePagePort = 7890
let livePageURL = URL(string: "http://\(livePageHost):\(livePagePort)/?embedded=1")!
let defaultLiveHotkeyText = "ctrl+opt+l"

/// What the page tells the helper, through `window.webkit.messageHandlers.live`.
enum LiveState: String {
    case connecting, initializing, listening, thinking, speaking, ended, problem
}

struct LiveMessage: Equatable {
    var state: LiveState
    var detail: String?
}

/// Reads one message from the page. Anything else (an unknown state, a wrong type) is ignored, never trusted.
func parseLiveMessage(_ body: Any) -> LiveMessage? {
    guard let dict = body as? [String: Any], let raw = dict["state"] as? String, let state = LiveState(rawValue: raw) else { return nil }
    let detail = (dict["detail"] as? String).map { String($0.prefix(300)) }
    return LiveMessage(state: state, detail: detail)
}

/// True only for the page server on this Mac. The panel loads nothing else and grants the microphone to nothing else.
func liveOriginAllowed(scheme: String?, host: String?, port: Int?) -> Bool {
    scheme == "http" && host == livePageHost && port == livePagePort
}

/// The wake phrase is switched off while a live conversation is on, and back on afterwards only if it was on before.
/// The menu's saved choice is not touched, so quitting mid-conversation does not lose it.
struct WakeHold: Equatable {
    private(set) var held = false
    private(set) var restore = false

    /// Returns true when the wake phrase is running and must be stopped now.
    mutating func begin(wakeRunning: Bool) -> Bool {
        guard !held else { return false }
        held = true
        restore = wakeRunning
        return wakeRunning
    }

    /// Returns true when the wake phrase should be started again.
    mutating func end() -> Bool {
        guard held else { return false }
        let again = restore
        held = false
        restore = false
        return again
    }
}

/// The default for VOICE_LIVE_IDLE_MINUTES: a forgotten conversation ends after this long without speech.
let defaultLiveIdleMinutes = 5
/// How long the page may take to connect before the helper gives up.
let liveConnectTimeout: TimeInterval = 20

/// What the helper must do after something happens to a live conversation.
enum LiveAction: Equatable {
    case stopWake
    /// Ask the page to leave the room and close the panel. The conversation then reports its end, which runs `ended`.
    case stopConversation
}

/// How a conversation ended, for the status panel and the wake phrase.
struct LiveEnd: Equatable {
    var restartWake: Bool
    var message: String?
    var problem: Bool
}

/// The live conversation's rules, without any UI, so every way it can end is tested: the menu or hotkey, the panel's
/// close button, a problem the page reports, the page never connecting, and no speech for too long. Every one of them
/// ends in `ended`, which is the only place the wake phrase comes back.
struct LiveController {
    var connectTimeout: TimeInterval = liveConnectTimeout
    var idleLimit: TimeInterval = TimeInterval(defaultLiveIdleMinutes * 60)
    private(set) var hold = WakeHold()
    private(set) var active = false
    private(set) var ending = false
    private var startedAt = Date.distantPast
    private var connected = false
    private var lastActivity = Date.distantPast
    /// Thinking or speaking: the assistant is busy, so no idle time counts until it is listening again.
    private var busy = false
    private var endReason: String?

    /// A new conversation. Returns `.stopWake` when the wake phrase is running.
    mutating func start(now: Date, wakeRunning: Bool) -> [LiveAction] {
        guard !active else { return [] }
        active = true
        ending = false
        connected = false
        busy = false
        endReason = nil
        startedAt = now
        lastActivity = now
        return hold.begin(wakeRunning: wakeRunning) ? [.stopWake] : []
    }

    /// The page's state. Thinking means Majed said something. While thinking or speaking (a long "ask Claude" answer,
    /// a long spoken answer) no idle time counts; the idle clock starts again when it goes back to listening.
    mutating func state(_ state: LiveState, now: Date) {
        guard active else { return }
        switch state {
        case .initializing, .listening:
            if !connected || busy { lastActivity = now }
            connected = true
            busy = false
        case .thinking, .speaking:
            connected = true
            busy = true
        case .connecting, .ended, .problem: break
        }
    }

    /// Majed ends it (menu, hotkey), or the helper does (`reason` says why).
    mutating func requestEnd(reason: String? = nil) -> [LiveAction] {
        guard active, !ending else { return [] }
        ending = true
        endReason = reason
        return [.stopConversation]
    }

    /// Called every second while a conversation is on.
    mutating func tick(now: Date) -> [LiveAction] {
        guard active, !ending else { return [] }
        if !connected && now.timeIntervalSince(startedAt) >= connectTimeout {
            return requestEnd(reason: "The live conversation did not start within \(Int(connectTimeout)) seconds. Run pnpm run doctor.")
        }
        if connected && !busy && now.timeIntervalSince(lastActivity) >= idleLimit {
            let minutes = Int((idleLimit / 60).rounded())
            return requestEnd(reason: "Live conversation ended after \(minutes) minute\(minutes == 1 ? "" : "s") without speech.")
        }
        return []
    }

    /// The conversation is over, however it ended. `problem` is what the page or the panel reported.
    mutating func ended(problem: String?) -> LiveEnd? {
        guard active else { return nil }
        let reason = endReason
        active = false
        ending = false
        endReason = nil
        let restart = hold.end()
        if let problem { return LiveEnd(restartWake: restart, message: problem, problem: true) }
        // A timeout is a problem; ending after a quiet spell is not.
        return LiveEnd(restartWake: restart, message: reason, problem: reason.map { !$0.hasPrefix("Live conversation ended") } ?? false)
    }
}

/// How each state shows in the menu bar.
func liveStatus(_ state: LiveState) -> (phase: Phase, text: String)? {
    switch state {
    case .connecting, .initializing: return (.working, "Live: starting…")
    case .listening: return (.recording, "Live: listening")
    case .thinking: return (.working, "Live: thinking…")
    case .speaking: return (.speaking, "Live: speaking…")
    case .ended, .problem: return nil
    }
}

/// Breaks the retain cycle between WKUserContentController and the conversation.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

/// One live conversation: a small floating panel holding the page. Closing the panel ends it.
final class LiveConversation: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
    var onState: ((LiveState) -> Void)?
    /// Called once when the conversation is over: nil when it ended normally, or what went wrong.
    var onEnd: ((String?) -> Void)?

    private var panel: NSPanel?
    private var webView: WKWebView?
    private var ended = false
    private var stopping = false

    func start() {
        let config = WKWebViewConfiguration()
        config.userContentController.add(WeakMessageHandler(self), name: "live")
        // The answer is played as soon as it arrives, with no click.
        config.mediaTypesRequiringUserActionForPlayback = []
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 280, height: 120), configuration: config)
        web.uiDelegate = self
        web.navigationDelegate = self

        let made = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 280, height: 120), styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel], backing: .buffered, defer: false)
        made.title = "Live conversation"
        made.level = .floating
        made.hidesOnDeactivate = false
        made.isReleasedWhenClosed = false
        made.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        made.contentView = web
        made.delegate = self
        if let screen = NSScreen.main?.visibleFrame {
            made.setFrameTopLeftPoint(NSPoint(x: screen.maxX - 300, y: screen.maxY - 20))
        }
        made.orderFrontRegardless()
        panel = made
        webView = web
        web.load(URLRequest(url: livePageURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
    }

    /// Leaves the room first, so the agent stops at once, then closes the panel. Gives the page two seconds at most.
    /// Every way of ending (menu, hotkey, the panel's close button, the helper's timers) comes through here or `finish`.
    /// The closures hold the conversation strongly, so it cannot be freed before `finish` has cleaned up and told the helper.
    func stop() {
        guard !ended, !stopping else { return }
        stopping = true
        guard let web = webView else { finish(nil); return }
        web.callAsyncJavaScript("if (window.stopLive) { await window.stopLive(); }", arguments: [:], in: nil, in: .page) { _ in self.finish(nil) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.finish(nil) }
    }

    private func finish(_ problem: String?) {
        guard !ended else { return }
        ended = true
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "live")
        webView?.stopLoading()
        // Unloading the page releases the microphone even if the room did not close cleanly.
        webView?.loadHTMLString("", baseURL: nil)
        panel?.delegate = nil
        panel?.close()
        panel = nil
        webView = nil
        let report = onEnd
        // The helper's closures hold this conversation; dropping them after the cleanup lets it be freed.
        onEnd = nil
        onState = nil
        report?(problem)
    }

    // ── From the page ────────────────────────────────────────────────────────

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard liveOriginAllowed(scheme: origin.protocol, host: origin.host, port: origin.port), let parsed = parseLiveMessage(message.body) else { return }
        switch parsed.state {
        case .ended: finish(nil)
        case .problem: finish(parsed.detail ?? "The live conversation stopped.")
        default: onState?(parsed.state)
        }
    }

    // ── Microphone and navigation: the page server on this Mac only ──────────

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(type == .microphone && liveOriginAllowed(scheme: origin.protocol, host: origin.host, port: origin.port) ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let allowed = url?.absoluteString == "about:blank" || liveOriginAllowed(scheme: url?.scheme, host: url?.host, port: url?.port)
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let http = navigationResponse.response as? HTTPURLResponse, http.statusCode != 200 {
            decisionHandler(.cancel)
            finish("The live voice page server answered \(http.statusCode). Run pnpm run doctor.")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !stopping else { return }
        finish("The live voice page server is not running on port \(livePagePort). Run pnpm run doctor.")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !stopping else { return }
        finish("The live voice page did not load. Run pnpm run doctor.")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish("The live conversation page stopped. Start it again.")
    }

    func windowWillClose(_ notification: Notification) {
        stop()
    }
}
