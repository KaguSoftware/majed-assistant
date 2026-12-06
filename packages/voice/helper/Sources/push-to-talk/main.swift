// Push to talk for Majed's assistant: a menu bar icon and one global hotkey.
// Hold the key, speak, let go. The recording goes to the brain on this Mac,
// the transcript goes into the chat like a typed message, and the answer is
// read back. Nothing is recorded unless the key is held, and nothing leaves
// 127.0.0.1.
//
//   push-to-talk                              run the menu bar helper
//   push-to-talk --check                      print what it found (hotkey, token, brain), no secrets
//   push-to-talk --ask q.m4a [--out a.m4a]    send a recorded question, no microphone or hotkey needed
//   push-to-talk --self-test                  check the parsing code
import AppKit
import AVFoundation
import Carbon.HIToolbox

struct ApiFailure: Error {
    var message: String
}

/// The three calls the helper makes, all to the brain on this Mac.
struct BrainApi {
    let settings: Settings
    let session: URLSession

    init(settings: Settings) {
        self.settings = settings
        let config = URLSessionConfiguration.ephemeral
        // "Ask Claude" turns can take minutes.
        config.timeoutIntervalForRequest = 300
        config.timeoutIntervalForResource = 600
        session = URLSession(configuration: config)
    }

    private func request(_ path: String, contentType: String, body: Data) throws -> URLRequest {
        guard let token = settings.token else { throw ApiFailure(message: "BRAIN_LOCAL_TOKEN is not set in .env.local") }
        var request = URLRequest(url: settings.baseURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        request.setValue(contentType, forHTTPHeaderField: "content-type")
        request.httpBody = body
        return request
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw ApiFailure(message: "The assistant is not running on port \(settings.port)")
        }
        guard let http = response as? HTTPURLResponse else { throw ApiFailure(message: "The assistant gave no answer") }
        guard (200..<300).contains(http.statusCode) else {
            throw ApiFailure(message: parseApiError(data) ?? "The assistant said \(http.statusCode)")
        }
        return data
    }

    func transcribe(_ audio: Data) async throws -> String {
        let data = try await send(request("v1/voice/transcribe", contentType: "audio/m4a", body: audio))
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let text = json["text"] as? String else {
            throw ApiFailure(message: "The transcript came back in an unexpected shape")
        }
        return text
    }

    func chat(_ message: String, conversationId: String?) async throws -> ChatReply {
        var body: [String: Any] = ["message": message]
        if let conversationId { body["conversationId"] = conversationId }
        let data = try await send(request("v1/chat", contentType: "application/json", body: JSONSerialization.data(withJSONObject: body)))
        guard let reply = parseChatStream(String(decoding: data, as: UTF8.self)) else {
            throw ApiFailure(message: "The assistant stopped before it answered")
        }
        return reply
    }

    func speak(_ text: String) async throws -> Data {
        try await send(request("v1/voice/speak", contentType: "application/json", body: JSONSerialization.data(withJSONObject: ["text": text])))
    }
}

enum Phase {
    case idle, recording, working, speaking, problem

    var symbol: String {
        switch self {
        case .idle: return "mic"
        case .recording: return "mic.fill"
        case .working: return "ellipsis.circle"
        case .speaking: return "speaker.wave.2.fill"
        case .problem: return "exclamationmark.triangle"
        }
    }
}

final class PushToTalk: NSObject, NSApplicationDelegate, AVAudioPlayerDelegate {
    private let settings: Settings
    private let api: BrainApi
    private var statusItem: NSStatusItem!
    private let stateLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let hintLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var hotKeyRef: EventHotKeyRef?
    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private var recordingStarted: Date?
    private var player: AVAudioPlayer?
    private var work: Task<Void, Never>?
    /// Follow-up questions stay in one conversation until "New conversation" is chosen.
    private var conversationId: String?

    /// A press shorter than this is treated as a slip, not a question.
    private let shortestRecording: TimeInterval = 0.4
    /// The brain refuses audio over 120 seconds; stop a little before.
    private let longestRecording: TimeInterval = 115

    init(settings: Settings) {
        self.settings = settings
        api = BrainApi(settings: settings)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.addItem(stateLine)
        menu.addItem(hintLine)
        menu.addItem(.separator())
        let fresh = NSMenuItem(title: "New conversation", action: #selector(newConversation), keyEquivalent: "")
        fresh.target = self
        menu.addItem(fresh)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Push to Talk", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        statusItem.menu = menu
        hintLine.title = "Hold \(settings.hotkey.label) and speak"

        if settings.token == nil {
            show(.problem, "BRAIN_LOCAL_TOKEN is not set in .env.local")
        } else if !registerHotKey() {
            show(.problem, "\(settings.hotkey.label) is taken by another app. Set VOICE_HOTKEY in .env.local")
        } else if let problem = settings.hotkeyProblem {
            show(.idle, problem)
        } else {
            show(.idle, "Ready")
        }
        // Ask for the microphone at launch, so the prompt does not appear mid-sentence.
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async {
                if !granted { self.show(.problem, "Microphone is off. Allow it in System Settings > Privacy & Security > Microphone") }
            }
        }
    }

    private func show(_ phase: Phase, _ text: String) {
        stateLine.title = text
        let image = NSImage(systemSymbolName: phase.symbol, accessibilityDescription: text)
        image?.isTemplate = phase != .recording
        statusItem.button?.image = image
        statusItem.button?.contentTintColor = phase == .recording ? .systemRed : nil
    }

    @objc private func newConversation() {
        conversationId = nil
        show(.idle, "Ready (new conversation)")
    }

    // ── Hotkey ────────────────────────────────────────────────────────────────

    /// Registers the hotkey with Carbon, which reports both key down and key up and needs no Accessibility or Input Monitoring permission.
    private func registerHotKey() -> Bool {
        var types = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let handler: EventHandlerUPP = { _, event, userData in
            guard let event, let userData else { return noErr }
            let app = Unmanaged<PushToTalk>.fromOpaque(userData).takeUnretainedValue()
            let kind = GetEventKind(event)
            DispatchQueue.main.async {
                if kind == UInt32(kEventHotKeyPressed) { app.keyDown() } else if kind == UInt32(kEventHotKeyReleased) { app.keyUp() }
            }
            return noErr
        }
        let me = Unmanaged.passUnretained(self).toOpaque()
        guard InstallEventHandler(GetApplicationEventTarget(), handler, types.count, &types, me, nil) == noErr else { return false }
        let id = EventHotKeyID(signature: OSType(0x5054_5431), id: 1) // "PTT1"
        return RegisterEventHotKey(settings.hotkey.keyCode, settings.hotkey.modifiers, id, GetApplicationEventTarget(), 0, &hotKeyRef) == noErr
    }

    // ── Recording ─────────────────────────────────────────────────────────────

    private func keyDown() {
        guard recorder == nil else { return }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            show(.problem, "Microphone is off. Allow it in System Settings > Privacy & Security > Microphone")
            return
        }
        // Pressing the key while it is thinking or talking cuts it off and starts a new question.
        work?.cancel()
        work = nil
        player?.stop()
        player = nil

        let url = FileManager.default.temporaryDirectory.appendingPathComponent("push-to-talk-\(UUID().uuidString).m4a")
        let format: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        guard let made = try? AVAudioRecorder(url: url, settings: format), made.record(forDuration: longestRecording) else {
            show(.problem, "Could not start recording")
            return
        }
        recorder = made
        recordingURL = url
        recordingStarted = Date()
        show(.recording, "Listening…")
    }

    private func keyUp() {
        guard let recorder, let url = recordingURL, let started = recordingStarted else { return }
        recorder.stop()
        self.recorder = nil
        recordingURL = nil
        recordingStarted = nil
        let length = Date().timeIntervalSince(started)
        guard length >= shortestRecording, let audio = try? Data(contentsOf: url) else {
            try? FileManager.default.removeItem(at: url)
            show(.idle, "Hold \(settings.hotkey.label) while you speak")
            return
        }
        // The recording is private. It is sent to the brain on this Mac and deleted here straight away.
        try? FileManager.default.removeItem(at: url)
        work = Task { @MainActor in await self.ask(audio) }
    }

    // ── Ask, answer, speak ────────────────────────────────────────────────────

    @MainActor
    private func ask(_ audio: Data) async {
        do {
            show(.working, "Transcribing…")
            let heard = try await api.transcribe(audio)
            try Task.checkCancellation()
            show(.working, "Thinking…")
            let reply = try await api.chat(heard, conversationId: conversationId)
            try Task.checkCancellation()
            conversationId = reply.conversationId
            let text = textToSpeak(reply.answer)
            guard !text.isEmpty else {
                show(.idle, "Ready")
                return
            }
            show(.working, "Preparing the voice…")
            let speech = try await api.speak(text)
            try Task.checkCancellation()
            let made = try AVAudioPlayer(data: speech)
            made.delegate = self
            player = made
            show(.speaking, "Speaking…")
            made.play()
        } catch is CancellationError {
            // A new press took over; it sets the status itself.
        } catch let failure as ApiFailure {
            show(.problem, failure.message)
        } catch {
            show(.problem, "Something went wrong. Try again")
        }
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        if self.player === player {
            self.player = nil
            show(.idle, "Ready")
        }
    }
}

/// Prints what the helper would run with. Never prints the token itself.
func runCheck(_ settings: Settings) -> Bool {
    print("hotkey      \(settings.hotkey.label)\(settings.hotkeyProblem.map { "  (\($0))" } ?? "")")
    print("env file    \(settings.envFile?.path ?? "not found (looked for .env.local next to pnpm-workspace.yaml)")")
    print("token       \(settings.token == nil ? "missing: set BRAIN_LOCAL_TOKEN in .env.local" : "found")")
    let done = DispatchSemaphore(value: 0)
    var reachable = false
    var request = URLRequest(url: settings.baseURL.appendingPathComponent("health"))
    request.timeoutInterval = 3
    URLSession.shared.dataTask(with: request) { _, response, _ in
        reachable = (response as? HTTPURLResponse)?.statusCode == 200
        done.signal()
    }.resume()
    done.wait()
    print("brain       \(reachable ? "running" : "not running") on port \(settings.port)")
    let microphone: String
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: microphone = "allowed"
    case .denied, .restricted: microphone = "off: allow it in System Settings > Privacy & Security > Microphone"
    default: microphone = "not asked yet; the prompt appears on first launch"
    }
    print("microphone  \(microphone)")
    return settings.token != nil && reachable
}

/// Sends one recorded question through the same three calls the hotkey uses, and optionally saves the spoken answer.
/// For checking the helper against the brain without a microphone. The text is printed to this terminal only.
func runAsk(_ settings: Settings, audioPath: String, outPath: String?) -> Never {
    let api = BrainApi(settings: settings)
    Task {
        do {
            let audio = try Data(contentsOf: URL(fileURLWithPath: audioPath))
            let heard = try await api.transcribe(audio)
            print("heard       \(heard)")
            let reply = try await api.chat(heard, conversationId: nil)
            print("answer      \(reply.answer)")
            let speech = try await api.speak(textToSpeak(reply.answer))
            if let outPath { try speech.write(to: URL(fileURLWithPath: outPath)) }
            print("speech      \(speech.count) bytes\(outPath.map { ", saved to \($0)" } ?? "")")
            exit(0)
        } catch let failure as ApiFailure {
            print("failed      \(failure.message)")
            exit(1)
        } catch {
            print("failed      \(error.localizedDescription)")
            exit(1)
        }
    }
    dispatchMain()
}

let arguments = Array(CommandLine.arguments.dropFirst())
func value(after flag: String) -> String? {
    guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}
if arguments.contains("--self-test") { exit(runSelfTest() ? 0 : 1) }
let settings = Settings.load()
if arguments.contains("--check") { exit(runCheck(settings) ? 0 : 1) }
if arguments.contains("--ask") {
    guard let audioPath = value(after: "--ask") else {
        print("usage: push-to-talk --ask question.m4a [--out answer.m4a]")
        exit(2)
    }
    runAsk(settings, audioPath: audioPath, outPath: value(after: "--out"))
}

let application = NSApplication.shared
let delegate = PushToTalk(settings: settings)
application.delegate = delegate
application.setActivationPolicy(.accessory)
application.run()
