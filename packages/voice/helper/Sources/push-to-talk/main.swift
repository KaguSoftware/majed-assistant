// Push to talk for Majed's assistant: a menu bar icon, a floating status panel
// and one global hotkey per language (English VOICE_HOTKEY, Arabic VOICE_HOTKEY_AR,
// Turkish VOICE_HOTKEY_TR). Hold a key, speak, let go. The speech is recognised on
// this Mac in that key's language, the transcript goes into the chat like a typed
// message, and the answer is read back sentence by sentence while it is still
// being written. Anything heard is used; only empty text asks again, and a result
// it is not sure of is shown with a way to correct it.
//
// The optional wake phrase (off unless VOICE_WAKE=on or the menu turns it on)
// keeps the microphone open and recognises the phrase on this Mac; the last
// 15 seconds of audio sit in memory while it waits. The helper only sends audio
// to the brain on 127.0.0.1. The question's text is then logged like a typed
// question, which includes the brain's cloud log unless the turn is private.
// A wake-started answer is only spoken if every tool it used is on the
// VOICE_WAKE_TOOLS allowlist (web search and web fetch by default).
//
// "Start conversation" in the menu (or VOICE_LIVE_HOTKEY, default Control+Option+L)
// starts a hands-free live conversation through the live voice services on this
// Mac (see Live.swift); the wake phrase is off until it ends.
//
//   push-to-talk                              run the menu bar helper
//   push-to-talk --check                      print what it found (hotkey, token, brain), no secrets
//   push-to-talk --ask q.m4a [--out a.m4a]    send a recorded question, no microphone or hotkey needed
//   push-to-talk --demo                       show each state of the status panel for a few seconds
//   push-to-talk --self-test                  check the parsing code and the wake-phrase rules
//   push-to-talk --dictate-test clip.m4a [--locale en|ar|tr] [--vocabulary f.json | --no-vocabulary]
//                                             play a clip into a language key's recogniser
import AppKit
import AVFoundation
import Carbon.HIToolbox
import Speech

/// The live conversation hotkey's id; push to talk is 1.
let liveHotKeyId: UInt32 = 2

struct ApiFailure: Error {
    var message: String
}

/// The calls the helper makes, all to the brain on this Mac.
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

    private func refusal(_ status: Int, _ data: Data) -> ApiFailure {
        ApiFailure(message: parseApiError(data) ?? "The assistant said \(status)")
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw ApiFailure(message: "The assistant is not running on port \(settings.port)")
        }
        guard let http = response as? HTTPURLResponse else { throw ApiFailure(message: "The assistant gave no answer") }
        guard (200..<300).contains(http.statusCode) else { throw refusal(http.statusCode, data) }
        return data
    }

    /// How a chat turn ended for the helper.
    enum ChatOutcome {
        case answered(ChatReply)
        /// The gate stopped the answer (a wake-started turn used a tool off the allowlist or made a draft). The stream was closed there.
        case withheld
    }

    /// Sends a chat message and reads the answer as it streams. `onText` gets each piece the gate lets through, as it is written.
    /// `voice`: "continue" or "new" for push-to-talk, so it shares the brain's one voice conversation (30 minutes,
    /// kept across restarts). `onStarted` hears whether that conversation already had answers.
    /// `certainty`: how sure the recogniser was, sent as `"recognition": {"unsure", "average", "words"}` so the brain
    /// refuses an unsure spoken approval too. Nil (`--ask`) sends no such field, as on `main`.
    func chat(_ message: String, conversationId: String?, voice: String? = nil, certainty: QuestionCertainty? = nil, gate: AnswerGate, onStarted: ((Bool) -> Void)? = nil, onText: @escaping (String) -> Void) async throws -> ChatOutcome {
        let body = chatBody(message: message, conversationId: conversationId, voice: voice, certainty: certainty)
        let request = try request("v1/chat", contentType: "application/json", body: JSONSerialization.data(withJSONObject: body))
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: request)
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw ApiFailure(message: "The assistant is not running on port \(settings.port)")
        }
        guard let http = response as? HTTPURLResponse else { throw ApiFailure(message: "The assistant gave no answer") }
        guard (200..<300).contains(http.statusCode) else {
            var data = Data()
            for try await byte in bytes { data.append(byte) }
            throw refusal(http.statusCode, data)
        }
        var gate = gate
        for try await line in bytes.lines {
            if let onStarted, let continued = turnStartedContinued(line) { onStarted(continued) }
            guard let event = parseChatLine(line) else { continue }
            if case .finished(let reply) = event { return .answered(reply) }
            switch gate.pass(event) {
            case .say(let text): onText(text)
            case .withhold:
                // Nothing more of this answer is read.
                bytes.task.cancel()
                return .withheld
            case .nothing: continue
            }
        }
        throw ApiFailure(message: "The assistant stopped before it answered")
    }

    /// Tells the brain where a question's time went, so its log has the Mac's steps next to its own. Step names and
    /// numbers only. Best effort: a failure here never matters to the question.
    func timings(_ steps: [String: Int], engine: String?) async {
        var body: [String: Any] = ["source": "mac", "steps": steps]
        if let engine { body["engine"] = engine }
        guard let data = try? JSONSerialization.data(withJSONObject: body), let request = try? request("v1/voice/timings", contentType: "application/json", body: data) else { return }
        _ = try? await send(request)
    }

    /// The spoken answer as an audio file, made by the brain. The hotkey speaks on this Mac instead; this is for `--ask --out` and the phone.
    func speak(_ text: String) async throws -> Data {
        try await send(request("v1/voice/speak", contentType: "application/json", body: JSONSerialization.data(withJSONObject: ["text": text])))
    }
}

/// Holds the press's listener until the task takes it, so it is released as soon as it has answered.
final class ListenerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var listener: HotkeyListener?
    init(_ listener: HotkeyListener?) { self.listener = listener }
    func take() -> HotkeyListener? {
        lock.lock(); defer { lock.unlock() }
        let taken = listener
        listener = nil
        return taken
    }
}

final class PushToTalk: NSObject, NSApplicationDelegate {
    private let settings: Settings
    private let api: BrainApi
    private let speaker: Speaker
    private var dictation: HotkeyListener?
    private var turnTimer: TurnTimer?
    private var hud: Hud?
    private var statusItem: NSStatusItem!
    private let stateLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let hintLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var hotKeyRef: EventHotKeyRef?
    /// The Arabic and Turkish keys, when registered.
    private var languageHotKeyRefs: [DictationLanguage: EventHotKeyRef] = [:]
    /// The language of the key being held. Only its release ends the recording.
    private var pressedLanguage: DictationLanguage?
    /// The vocabulary for the recogniser, re-read when the brain rewrites it.
    private let vocabulary: VocabularyStore
    /// The last hotkey question sent, while it can still be corrected. Shown and edited only, never logged.
    private var lastQuestion: String?
    /// The timing report's engine for that question, so a corrected resend reports the same one.
    private var lastQuestionEngine = "apple_english"
    /// The press whose "Tink" has played, so it plays once.
    private var soundedPress = 0
    /// When this press's Tink started (uptime), so "the microphone heard nothing" can leave it out.
    private var tinkStartedAt: TimeInterval?

    /// The key-down sound, once per press and only while that press is still recording.
    private func startSound(_ serial: Int) {
        guard serial == pressSerial, soundedPress != serial, recorder != nil else { return }
        soundedPress = serial
        tinkStartedAt = settings.sounds ? ProcessInfo.processInfo.systemUptime : nil
        play("Tink")
    }

    /// The Tink could not wait for the onset window any longer: it plays now, and this press's start counts as
    /// unknown rather than having the Tink measured as speech.
    private func startSoundEarly(_ serial: Int, meter: OnsetMeter) {
        guard serial == pressSerial, soundedPress != serial, recorder != nil else { return }
        meter.markUnknown()
        startSound(serial)
    }

    /// Counts recordings, so a finished press can tell whether a newer one has started since.
    private var pressSerial = 0
    /// True while a fixed notice (a held-back approval) is spoken: its panel stays, and no answer follows it.
    private var noticeSpeaking = false
    /// The vocabulary the running press started with, for its second try.
    private var pressVocabulary: [String] = []
    private let correctItem = NSMenuItem(title: "Correct last question…", action: nil, keyEquivalent: "")
    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private var recordingStarted: Date?
    private var meter: Timer?
    private var work: Task<Void, Never>?
    private var wake: WakeListener?
    private let wakeItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let liveItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var liveHotKeyRef: EventHotKeyRef?
    /// The live conversation, while one is on.
    private var live: LiveConversation?
    private var liveControl = LiveController()
    private var liveTimer: Timer?
    /// Follow-up questions stay in one conversation until "New conversation" is chosen. Wake-phrase questions keep their own.
    private var conversations = Conversations()
    /// Set by "New conversation" in the menu: the next push-to-talk question starts a new voice conversation.
    private var freshNext = false

    /// A press shorter than this is treated as a slip, not a question.
    private let shortestRecording: TimeInterval = 0.4
    /// The brain refuses audio over 120 seconds; stop a little before.
    private let longestRecording: TimeInterval = 115

    init(settings: Settings) {
        self.settings = settings
        api = BrainApi(settings: settings)
        speaker = Speaker(voiceNames: settings.voiceNames)
        vocabulary = VocabularyStore(url: settings.vocabularyFile)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Read once here, before any key can be pressed, so the first press has the words (and does not log "none
        // (missing)" when the file exists). Every later re-read is on the background queue.
        _ = vocabulary.current()
        if settings.hud { hud = Hud() }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.addItem(stateLine)
        menu.addItem(hintLine)
        menu.addItem(.separator())
        liveItem.action = #selector(toggleLive)
        liveItem.target = self
        menu.addItem(liveItem)
        setLiveItem()
        wakeItem.title = "Listen for “\(wakeName)”"
        wakeItem.action = #selector(toggleWake)
        wakeItem.target = self
        menu.addItem(wakeItem)
        let fresh = NSMenuItem(title: "New conversation", action: #selector(newConversation), keyEquivalent: "")
        fresh.target = self
        menu.addItem(fresh)
        correctItem.target = self
        menu.addItem(correctItem)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Push to Talk", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        statusItem.menu = menu
        hintLine.title = "Hold \(keysLabel) and speak"

        speaker.onSentence = { [weak self] sentence in
            guard let self else { return }
            // A fixed notice keeps its own panel.
            if self.noticeSpeaking { return }
            if let log = self.turnTimer?.sentence() { self.report(log, engine: self.turnTimer?.engine) }
            self.show(.speaking, "Speaking…", detail: sentence)
        }
        speaker.onDone = { [weak self] in
            guard let self else { return }
            if self.noticeSpeaking {
                self.noticeSpeaking = false
                self.setMenu(.idle, "Ready")
                self.resumeWake()
                return
            }
            self.finished()
        }

        if settings.token == nil {
            show(.problem, "BRAIN_LOCAL_TOKEN is not set in .env.local", stayFor: 8)
        } else if !registerHotKey() {
            show(.problem, "\(settings.hotkey.label) is taken by another app", detail: "Set VOICE_HOTKEY in .env.local, then open Push to Talk again.", stayFor: 8)
        } else {
            // Shown briefly at launch, so it is clear the helper is running and how to use it.
            let how = wakeEnabled ? "Hold \(settings.hotkey.label) and speak, or say “\(wakeName)”." : "Hold \(settings.hotkey.label) and speak."
            show(.idle, "Push to talk is ready", detail: settings.hotkeyProblem ?? how, stayFor: 3.5)
            setMenu(.idle, "Ready")
            if wakeEnabled { startWake() }
            if settings.liveHotkeyEnabled && !registerLiveHotKey() {
                NSLog("live conversation hotkey %@ is taken by another app; the menu item still works", settings.liveHotkey.label)
            }
            for language in [DictationLanguage.ar, .tr] {
                if let problem = settings.languageHotkeyProblems[language] { NSLog("%@", problem) }
                guard let key = settings.languageHotkeys[language] else { continue }
                if !registerLanguageHotKey(language, key) {
                    NSLog("%@ hotkey %@ is taken by another app; set VOICE_HOTKEY_%@ in .env.local", language.name, key.label, language.rawValue.uppercased())
                }
            }
            hintLine.title = "Hold \(keysLabel) and speak"
        }
        // Same for speech recognition, which the hotkey now uses while you talk.
        SFSpeechRecognizer.requestAuthorization { _ in }
        // The newer speech engine (the one system dictation uses) for the hotkey, once its model is on this Mac.
        NewEngine.shared.prepare()

        // Ask for the microphone at launch, so the prompt does not appear mid-sentence.
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async {
                if !granted { self.microphoneOff() }
            }
        }
    }

    /// Quitting while the hotkey is held: the recording was never sent, so it is deleted rather than left in the temp folder.
    func applicationWillTerminate(_ notification: Notification) {
        live?.stop()
        dictation?.cancel()
        recorder?.stop()
        recorder = nil
        discardRecording(recordingURL)
        recordingURL = nil
    }

    // ── What is on screen ─────────────────────────────────────────────────────

    private var lastDetail: String?

    private func setMenu(_ phase: Phase, _ text: String) {
        stateLine.title = text
        let image = NSImage(systemSymbolName: phase.symbol, accessibilityDescription: text)
        image?.isTemplate = phase != .recording
        statusItem.button?.image = image
        statusItem.button?.contentTintColor = phase == .recording ? .systemRed : nil
    }

    /// Updates the menu bar icon and the floating panel together.
    private func show(_ phase: Phase, _ text: String, detail: String? = nil, keepDetail: Bool = false, stayFor: TimeInterval? = nil) {
        // Every end state (ready, a problem, an API failure, an error) ends the offer to correct the question.
        if phase == .idle || phase == .problem { hud?.onClick = nil }
        if !keepDetail { lastDetail = detail }
        setMenu(phase, text)
        hud?.show(phase, text, detail: lastDetail, stayFor: stayFor)
    }

    private func microphoneOff() {
        show(.problem, "The microphone is switched off", detail: "Allow Push to Talk in System Settings > Privacy & Security > Microphone.", stayFor: 8)
    }

    /// Where the time went for one question: to the helper's log and to the brain's. Step names and milliseconds only.
    private func report(_ log: StepLog, engine: String?) {
        NSLog("voice timings (mac, %@): %@", engine ?? "unknown", log.line)
        let steps = log.json
        Task { await api.timings(steps, engine: engine) }
    }

    /// Puts the wake phrase back to listening, unless the hotkey is recording or a live conversation is on. A
    /// question that finished late (its press was already replaced by a new one) used to resume it here in the middle
    /// of the next recording, so the wake listener and the hotkey asked Apple's recogniser at the same time.
    private func resumeWake() {
        guard recorder == nil, live == nil else { return }
        wake?.resume()
    }

    /// Opens the last hotkey question to correct it, and asks again with the corrected text in the same conversation.
    /// The panel offers it after a result the recogniser was not sure of; the menu always does.
    @objc private func correctLastQuestion() {
        guard let question = lastQuestion else { return }
        hud?.onClick = nil
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Correct the question"
        alert.informativeText = "Fix what was heard, then send it again. The answer to the old one stops. If the old question made a draft, it is still waiting in the inbox."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 380, height: 24))
        field.stringValue = question
        alert.accessoryView = field
        alert.addButton(withTitle: "Send")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let fixed = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !fixed.isEmpty, recorder == nil, live == nil else { return }
        work?.cancel()
        speaker.stop()
        wake?.pause()
        let engine = lastQuestionEngine
        work = Task { @MainActor in await self.answer(fixed, afterWake: false, certainty: .typed(fixed), log: StepLog(), engine: engine) }
    }

    /// An approval the recogniser was not sure of was held back: the panel and one spoken line, in the key's language,
    /// say it is his approval that was not heard and that nothing was approved. No click to correct it, and "Correct
    /// last question…" is off: an approval is spoken again or pressed in the inbox, never typed.
    private func heldBackApproval(_ heard: String, language: DictationLanguage) {
        lastQuestion = nil
        correctItem.action = nil
        let lines = heldApprovalLines(language, heard: heard)
        show(.idle, lines.title, detail: lines.detail, stayFor: 8)
        setMenu(.idle, "Ready")
        noticeSpeaking = true
        speaker.begin()
        speaker.finish(fallback: lines.spoken)
    }

    /// The answer has been spoken (or there was nothing to say): back to idle.
    private func finished() {
        hud?.onClick = nil
        if let log = turnTimer?.ended() { report(log, engine: turnTimer?.engine) }
        setMenu(.idle, "Ready")
        hud?.hide(after: 1.2)
        resumeWake()
    }

    // ── The wake phrase ───────────────────────────────────────────────────────

    /// The phrase as it is shown, e.g. "Hey Habibi".
    private var wakeName: String { settings.wakePhrase.capitalized }

    /// The menu item's last choice if there is one, otherwise the VOICE_WAKE setting.
    private var wakeEnabled: Bool {
        wakeStartsOn(saved: UserDefaults.standard.object(forKey: "wakeEnabled") as? Bool, setting: settings.wake)
    }

    @objc private func toggleWake() {
        if live != nil {
            show(.idle, "“\(wakeName)” is off during a live conversation", detail: "It comes back on by itself when the conversation ends.", stayFor: 3)
            return
        }
        let on = !(wake?.isRunning ?? false)
        UserDefaults.standard.set(on, forKey: "wakeEnabled")
        if on {
            startWake()
            show(.idle, "Listening for “\(wakeName)”", detail: "Say it, then ask your question. Untick it in the menu to stop.", stayFor: 3)
        } else {
            wake?.stop()
            wake = nil
            wakeItem.state = .off
            show(.idle, "“\(wakeName)” is off", detail: "The microphone is only used while you hold \(settings.hotkey.label).", stayFor: 3)
        }
        setMenu(.idle, "Ready")
    }

    private func startWake() {
        let listener = WakeListener(phrase: settings.wakePhrase)
        listener.onWake = { [weak self] in
            guard let self else { return }
            self.speaker.stop()
            self.play("Tink")
            self.show(.recording, "Listening…", detail: "Ask your question.")
        }
        listener.onLevel = { [weak self] level in self?.hud?.setLevel(level) }
        listener.onQuestion = { [weak self] audio in
            guard let self else { return }
            self.play("Pop")
            self.work = Task { @MainActor in await self.ask(audio, afterWake: true) }
        }
        listener.onNothing = { [weak self] in self?.nothingAsked() }
        listener.onDropped = { [weak self] in
            guard let self else { return }
            self.show(.idle, "The microphone changed", detail: "The question was dropped. Say “\(self.wakeName)” and ask again.", stayFor: 3)
            self.setMenu(.idle, "Ready")
        }
        listener.onProblem = { [weak self] message in
            guard let self else { return }
            self.wake = nil
            self.wakeItem.state = .off
            self.show(.problem, "“\(self.wakeName)” could not start", detail: message, stayFor: 8)
        }
        wake = listener
        wakeItem.state = .on
        listener.start()
    }

    private func nothingAsked() {
        show(.idle, "I didn't hear a question", detail: "Say “\(wakeName)” and then ask.", stayFor: 2.5)
        setMenu(.idle, "Ready")
        resumeWake()
    }

    /// The phrase was heard on this Mac, but Apple's English result for the recording does not have it, so nothing was sent: what it caught may be someone else.
    private func noQuestionCaught() {
        show(.idle, "Heard “\(wakeName)”, but no question was caught", detail: "Nothing was sent. Say “\(wakeName)” and ask again, or hold \(settings.hotkey.label).", stayFor: 3.5)
        setMenu(.idle, "Ready")
        resumeWake()
    }

    /// Apple's on-device recogniser gave nothing usable (empty, partial or low confidence). Nothing is sent, and there is no other recogniser to ask.
    private func didNotCatch(silent: Bool = false) {
        let detail = silent ? "The microphone heard nothing. Check it is not muted, then say it again." : "Say it again."
        show(.idle, "I didn't catch that", detail: detail, stayFor: 3)
        setMenu(.idle, "Ready")
        resumeWake()
    }

    /// A wake-started answer used a tool off the allowlist or made a draft: it is not spoken or shown.
    private func answerNeedsHotkey() {
        speaker.stop()
        show(.idle, "That needs the hotkey", detail: "Anyone can say “\(wakeName)”, so answers that use your data or make drafts are not read out. Hold \(settings.hotkey.label) and ask again.", stayFor: 5)
        setMenu(.idle, "Ready")
        resumeWake()
    }

    @objc private func newConversation() {
        conversations.reset()
        // The brain keeps the shared voice conversation; the next push-to-talk question tells it to start fresh.
        freshNext = true
        show(.idle, "New conversation", detail: "The next question starts fresh.", stayFor: 2)
        setMenu(.idle, "Ready (new conversation)")
    }

    private func play(_ name: String) {
        if settings.sounds { NSSound(named: name)?.play() }
    }

    // ── Hotkey ────────────────────────────────────────────────────────────────

    /// "⌃⌥Space (English), ⌃⌥A (Arabic), ⌃⌥T (Turkish)", or the English key alone when the others are off.
    private var keysLabel: String {
        let others = [DictationLanguage.ar, .tr].filter { languageHotKeyRefs[$0] != nil }
        guard !others.isEmpty else { return settings.hotkey.label }
        return ([settings.hotkey.label + " (English)"] + others.compactMap { language in settings.languageHotkeys[language].map { "\($0.label) (\(language.name))" } }).joined(separator: ", ")
    }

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
            var key = EventHotKeyID()
            GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &key)
            DispatchQueue.main.async {
                if key.id == liveHotKeyId {
                    // The live key toggles on press; its release means nothing.
                    if kind == UInt32(kEventHotKeyPressed) { app.toggleLive() }
                } else if let language = DictationLanguage.from(hotKeyId: key.id) {
                    if kind == UInt32(kEventHotKeyPressed) { app.keyDown(language) } else if kind == UInt32(kEventHotKeyReleased) { app.keyUp(language) }
                }
            }
            return noErr
        }
        let me = Unmanaged.passUnretained(self).toOpaque()
        guard InstallEventHandler(GetApplicationEventTarget(), handler, types.count, &types, me, nil) == noErr else { return false }
        let id = EventHotKeyID(signature: OSType(0x5054_5431), id: DictationLanguage.en.hotKeyId) // "PTT1", id 1
        return RegisterEventHotKey(settings.hotkey.keyCode, settings.hotkey.modifiers, id, GetApplicationEventTarget(), 0, &hotKeyRef) == noErr
    }

    /// The live conversation key, on the same handler as push to talk (registered first).
    private func registerLiveHotKey() -> Bool {
        let id = EventHotKeyID(signature: OSType(0x5054_5431), id: liveHotKeyId)
        return RegisterEventHotKey(settings.liveHotkey.keyCode, settings.liveHotkey.modifiers, id, GetApplicationEventTarget(), 0, &liveHotKeyRef) == noErr
    }

    /// The Arabic or Turkish key, on the same handler as push to talk (registered first).
    private func registerLanguageHotKey(_ language: DictationLanguage, _ key: Hotkey) -> Bool {
        var ref: EventHotKeyRef?
        let id = EventHotKeyID(signature: OSType(0x5054_5431), id: language.hotKeyId)
        guard RegisterEventHotKey(key.keyCode, key.modifiers, id, GetApplicationEventTarget(), 0, &ref) == noErr, let ref else { return false }
        languageHotKeyRefs[language] = ref
        return true
    }

    // ── Live conversation ─────────────────────────────────────────────────────

    private func setLiveItem() {
        let key = settings.liveHotkeyEnabled ? " (\(settings.liveHotkey.label))" : ""
        liveItem.title = live == nil ? "Start conversation\(key)" : "End conversation\(key)"
        liveItem.state = live == nil ? .off : .on
    }

    @objc func toggleLive() {
        if live != nil { apply(liveControl.requestEnd()) } else { startLive() }
    }

    private func apply(_ actions: [LiveAction]) {
        for action in actions {
            switch action {
            case .stopWake:
                wake?.stop()
                wake = nil
                wakeItem.state = .off
            case .stopConversation:
                // The conversation reports back through onEnd, which runs liveEnded: one cleanup for every way of ending.
                live?.stop()
            }
        }
    }

    private func startLive() {
        guard live == nil, !liveControl.active else { return }
        guard settings.token != nil else {
            show(.problem, "BRAIN_LOCAL_TOKEN is not set in .env.local", stayFor: 6)
            return
        }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            microphoneOff()
            return
        }
        // A question in progress is dropped; the conversation takes the microphone and the speaker.
        if recorder != nil { return }
        work?.cancel()
        work = nil
        speaker.stop()
        liveControl.idleLimit = TimeInterval(settings.liveIdleMinutes * 60)
        apply(liveControl.start(now: Date(), wakeRunning: wake?.isRunning ?? false))
        let conversation = LiveConversation()
        conversation.onState = { [weak self] state in
            guard let self, self.live === conversation else { return }
            self.liveControl.state(state, now: Date())
            if let status = liveStatus(state) { self.setMenu(status.phase, status.text) }
        }
        conversation.onEnd = { [weak self] problem in
            guard let self, self.live === conversation else { return }
            self.liveEnded(problem)
        }
        live = conversation
        setLiveItem()
        // The connect timeout and the idle end.
        liveTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.apply(self.liveControl.tick(now: Date()))
        }
        play("Tink")
        let end = settings.liveHotkeyEnabled ? "Press \(settings.liveHotkey.label) or close the panel to end it." : "Close the panel to end it."
        show(.working, "Starting a live conversation…", detail: liveControl.hold.restore ? "“\(wakeName)” is off until it ends. \(end)" : end, stayFor: 3)
        setMenu(.working, "Live: starting…")
        conversation.start()
    }

    /// The conversation is over, however it ended: puts the wake phrase back as it was and says why.
    private func liveEnded(_ problem: String?) {
        live = nil
        liveTimer?.invalidate()
        liveTimer = nil
        setLiveItem()
        guard let end = liveControl.ended(problem: problem) else { return }
        if end.restartWake && wake == nil { startWake() }
        if end.problem, let message = end.message {
            show(.problem, message, stayFor: 8)
            setMenu(.problem, message)
        } else {
            play("Pop")
            let wakeLine = end.restartWake ? "“\(wakeName)” is listening again." : nil
            show(.idle, end.message ?? "Live conversation ended", detail: wakeLine, stayFor: 3)
            setMenu(.idle, "Ready")
        }
    }

    // ── Recording ─────────────────────────────────────────────────────────────

    private func keyDown(_ language: DictationLanguage) {
        if recorder != nil {
            // A press while recording: the key-up was lost, or another key was pressed. See `hotkeyEventAction`.
            if let recording = pressedLanguage, let started = recordingStarted {
                switch hotkeyEventAction(.press, key: language, recording: recording, heldFor: Date().timeIntervalSince(started)) {
                case .ignore: break
                case .send: endRecording(send: true)
                case .discard: endRecording(send: false)
                }
            }
            return
        }
        let key = settings.hotkey(for: language)?.label ?? settings.hotkey.label
        if live != nil {
            let end = settings.liveHotkeyEnabled ? "Press \(settings.liveHotkey.label) to end it first." : "End it from the menu first."
            show(.idle, "A live conversation is on", detail: end, stayFor: 2.5)
            return
        }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            microphoneOff()
            return
        }
        // A language whose recogniser is not on this Mac says so instead of failing silently. Its model download
        // starts now (the new engine's model), so the key works once it is in.
        let engine = hotkeyEngine(language)
        if engine != .new { NewEngine.shared.download(language) }
        if let panel = missingLanguagePanel(language, engine: engine, downloading: NewEngine.shared.isDownloading(language), key: key) {
            recognitionLog.notice("hotkey press: no \(language.locale, privacy: .public) recogniser on this Mac")
            show(.problem, panel.title, detail: panel.detail, stayFor: 5)
            return
        }
        // Pressing the key while it is thinking or talking cuts it off and starts a new question.
        work?.cancel()
        work = nil
        speaker.stop()
        noticeSpeaking = false
        hud?.onClick = nil
        // The hotkey recording is the question now; the wake phrase waits until it is answered.
        wake?.pause()

        let url = FileManager.default.temporaryDirectory.appendingPathComponent("push-to-talk-\(UUID().uuidString).m4a")
        let format: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        guard let made = try? AVAudioRecorder(url: url, settings: format) else {
            show(.problem, "Could not start recording", stayFor: 5)
            return
        }
        made.isMeteringEnabled = true
        // The microphone opens at once; the "Tink" waits until the first 150 ms are captured (see `startSound`).
        guard made.record(forDuration: longestRecording) else {
            show(.problem, "Could not start recording", stayFor: 5)
            return
        }
        recorder = made
        recordingURL = url
        recordingStarted = Date()
        pressedLanguage = language
        pressSerial += 1
        // Apple's recogniser for this key's language listens while you talk, so the text is ready when the key is let go.
        // The vocabulary is what is already in memory; the file is re-checked in the background, never here.
        let words = vocabulary.snapshot()
        pressVocabulary = words.strings
        let live = HotkeyListener(language: language, settings: settings, vocabulary: words.strings)
        let serial = pressSerial
        // The Tink (0.564 s, Tink.aiff) plays only once the clipped-start window is captured, so it is never inside
        // that window; speech in the window means he spoke before the cue. It is still in the rest of the recording.
        // If the tap has delivered no non-zero audio by 0.4 s, or the window is still not full at 1 s, the Tink
        // plays then and this press's start counts as unknown (an approval is then held back), instead of the Tink
        // being measured. With no live tap at all it plays at once, and the start is unknown too.
        tinkStartedAt = nil
        let onsetMeter = live.onset
        onsetMeter.onWindowFilled = { DispatchQueue.main.async { [weak self] in self?.startSound(serial) } }
        dictation = live.start() ? live : nil
        if dictation == nil {
            startSound(serial)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                if !onsetMeter.hasAudio { self?.startSoundEarly(serial, meter: onsetMeter) }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                if !onsetMeter.reading.windowFull { self?.startSoundEarly(serial, meter: onsetMeter) }
            }
        }
        recognitionLog.notice("hotkey press: \(language.locale, privacy: .public) with the \(self.dictation?.engine ?? "no live", privacy: .public) engine, voice processing \(self.dictation?.processed == true ? "on" : "off", privacy: .public), vocabulary \(words.summary, privacy: .public)")
        show(.recording, language == .en ? "Listening…" : "Listening in \(language.name)…", detail: "Let go of \(key) when you are done.")
        meter = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
            guard let self, let recorder = self.recorder else { return }
            recorder.updateMeters()
            // averagePower runs from about -60 dB (silence) to 0 dB (loud).
            let power = recorder.averagePower(forChannel: 0)
            self.hud?.setLevel(CGFloat(max(0, min(1, (power + 50) / 50))))
        }
    }

    private func keyUp(_ language: DictationLanguage) {
        guard recorder != nil, let recording = pressedLanguage, let started = recordingStarted else { return }
        switch hotkeyEventAction(.release, key: language, recording: recording, heldFor: Date().timeIntervalSince(started)) {
        case .ignore: break
        case .send: endRecording(send: true)
        case .discard: endRecording(send: false)
        }
    }

    /// Ends the running recording. `send`: ask the question, in the language of the key that started it; otherwise
    /// (another language key cut it short) throw it away and say so.
    private func endRecording(send: Bool) {
        guard let language = pressedLanguage, let recorder, let url = recordingURL, let started = recordingStarted else { return }
        pressedLanguage = nil
        let serial = pressSerial
        let key = settings.hotkey(for: language)?.label ?? settings.hotkey.label
        let words = pressVocabulary
        pressVocabulary = []
        meter?.invalidate()
        meter = nil
        recorder.stop()
        self.recorder = nil
        recordingURL = nil
        recordingStarted = nil
        play("Pop")
        let length = Date().timeIntervalSince(started)
        // Held in a box the task empties once the listener has answered, so its audio engine (and voice processing)
        // is released then, not kept through the spoken answer.
        let listener = ListenerBox(dictation)
        let live = dictation
        dictation = nil
        // Without the Tink's own sound, so a muted or dead microphone is still reported as hearing nothing.
        let loudest = live?.loudest(excluding: tinkStartedAt.map(tinkInterval))
        // The first 150 ms, measured by the tap: logged as numbers on every press, so VOICE_ONSET_DB can be tuned.
        let onsetReading = live?.onset.reading
        let onset = onsetState(onsetReading, settings: settings)
        recognitionLog.notice("hotkey press: \(describeOnset(onsetReading, settings: self.settings), privacy: .public)")
        if !send {
            // Nothing of it is used or kept.
            listener.take()?.cancel()
            try? FileManager.default.removeItem(at: url)
            recognitionLog.notice("hotkey press: stopped by another language key after \(String(format: "%.1fs", length), privacy: .public), nothing sent")
            show(.idle, stoppedByAnotherKey, stayFor: 3)
            setMenu(.idle, "Ready")
            resumeWake()
            return
        }
        recognitionLog.notice("hotkey press: held \(String(format: "%.1fs", length), privacy: .public), loudest \(loudest.map { String(format: "%.0f dB", $0) } ?? "unknown (live listening was off)", privacy: .public)")
        guard length >= shortestRecording, let audio = try? Data(contentsOf: url) else {
            listener.take()?.cancel()
            try? FileManager.default.removeItem(at: url)
            show(.idle, "Too short", detail: "Hold \(key) while you speak.", stayFor: 2.5)
            setMenu(.idle, "Ready")
            resumeWake()
            return
        }
        // The recording is private. It is sent to the brain on this Mac and deleted here straight away.
        try? FileManager.default.removeItem(at: url)
        _ = live
        work = Task { @MainActor in
            var recognised: Heard?
            var recognitionSeconds: TimeInterval = 0
            var engine = HotkeyEngine.missing
            if let current = listener.take() {
                engine = current.kind
                let began = ProcessInfo.processInfo.systemUptime
                recognised = await current.finish(wait: liveWaitSeconds(recordSeconds: length))
                recognitionSeconds = ProcessInfo.processInfo.systemUptime - began
            }
            // A new press during the wait took over: this question is dropped, and its timer must not replace the new one.
            if Task.isCancelled { return }
            await self.ask(audio, afterWake: false, language: language, press: serial, onset: onset, recordSeconds: length, recognised: recognised, liveEngine: engine, vocabulary: words, recognitionSeconds: recognitionSeconds, loudest: loudest)
        }
    }

    // ── Ask, answer, speak ────────────────────────────────────────────────────

    @MainActor
    private func ask(_ audio: Data, afterWake: Bool, language: DictationLanguage = .en, press serial: Int = 0, onset: OnsetState = .unknown, recordSeconds: TimeInterval? = nil, recognised: Heard? = nil, liveEngine: HotkeyEngine = .missing, vocabulary words: [String] = [], recognitionSeconds: TimeInterval = 0, loudest: Float? = nil) async {
        do {
            show(.working, "Transcribing…")
            var log = StepLog()
            if let recordSeconds { log.add("record", seconds: recordSeconds) }
            let uptime = { ProcessInfo.processInfo.systemUptime }
            var spoken: String?
            var certainty: QuestionCertainty?
            let engine = afterWake ? engineName(mode: settings.appleMode) : hotkeyEngineName(language)
            if afterWake {
                // A wake-started recording is recognised on this Mac by Apple only. The phrase must be in Apple's English
                // result with every word confident; if it is not, nothing is sent: what woke it may be someone else.
                let began = uptime()
                let results = await recogniseRecording(audio, mode: settings.appleMode)
                log.add("apple", seconds: uptime() - began)
                // A new press or the hotkey took over while this was recognised: it shows its own status.
                if Task.isCancelled { return }
                switch wakeQuestion(from: results, mode: settings.appleMode, phrase: settings.wakePhrase, minimum: settings.appleMinConfidence) {
                case .noPhrase:
                    noQuestionCaught()
                    return
                case .unclear:
                    didNotCatch()
                    return
                case .question(let text):
                    spoken = text
                    // Read only, for the recognition field: the same choice `wakeQuestion` made, no rule changes.
                    certainty = .wake(best: chooseApple(results, mode: settings.appleMode, minimum: settings.appleMinConfidence), question: text)
                }
            } else {
                var heard = recognised
                if needsWholeRecording(recognised, engine: liveEngine) {
                    // Listening live gave nothing in time (a longer question often finishes after the wait), or the older
                    // engine ran out of time with only a partial result: recognise the whole recording once, on this
                    // Mac, in the same language. The partial is used only if that comes back empty.
                    let began = uptime()
                    let whole = await recogniseHotkeyRecording(audio, language: language, settings: settings, vocabulary: words)
                    log.add("apple", seconds: recognitionSeconds + uptime() - began)
                    heard = pickHotkeyHeard(live: recognised, whole: whole)
                    // Not one recogniser gave a result, live or from the recording: start the next press with fresh ones.
                    if heard == nil { RecogniserPool.shared.reset() }
                } else {
                    log.add("apple", seconds: recognitionSeconds)
                }
                // Anything heard is used. Only empty text asks again; a low score is shown, not thrown away.
                let outcome = hotkeyOutcome(heard)
                recognitionLog.notice("hotkey press: \(describeHotkeyResult(heard), privacy: .public)")
                // Decided only now, after the wait: a press that was cancelled or replaced (its whole-recording pass
                // ended while the next question was being recorded) does nothing at all, not even the notice below.
                switch finishedPressAction(outcome, onset: onset, cancelled: Task.isCancelled, superseded: serial != pressSerial || recorder != nil) {
                case .nothing:
                    recognitionLog.notice("hotkey press: dropped, a newer press took over")
                    return
                case .holdBack(let text, let reason):
                    // An approval the recogniser was not sure of, or one whose start was clipped ("send it" from a
                    // cut-off "don't send it"), is never sent: he is asked to say it again clearly. The brain refuses
                    // an unsure one as well.
                    recognitionLog.notice("hotkey press: \(heldLogCode(reason), privacy: .public), \(heard?.words.count ?? 0, privacy: .public) words, average \(String(format: "%.2f", heard?.confidence ?? 0), privacy: .public)")
                    heldBackApproval(text, language: language)
                    return
                case .askAgain:
                    break
                case .send(let text, _):
                    spoken = text
                    certainty = QuestionCertainty(heard, outcome: outcome, clippedStart: onset == .speech)
                }
            }
            // The whole-recording try can take up to 15 seconds. If the key was pressed again meanwhile, this question
            // is over: saying "I didn't catch that" now would cover the new recording and resume the wake phrase in it.
            if Task.isCancelled { return }
            guard let transcript = spoken else {
                recognitionLog.notice("hotkey press: nothing heard, asked to say it again")
                didNotCatch(silent: loudest.map { $0 < silentMicrophone } ?? false)
                return
            }
            try Task.checkCancellation()
            guard !transcript.isEmpty else {
                nothingAsked()
                return
            }
            await answer(transcript, afterWake: afterWake, certainty: certainty, log: log, engine: engine)
        } catch is CancellationError {
            // A new press took over; it sets the status itself.
        } catch {
            speaker.stop()
            show(.problem, "Something went wrong. Try again.", stayFor: 6)
            resumeWake()
        }
    }

    /// Sends a question's text to the brain and speaks the answer: the one place the helper sends a question.
    /// `certainty.unsure`: the hotkey's recogniser was not sure of the text, so the panel says so and a click (or
    /// "Correct last question…" in the menu) opens it to fix. The certainty goes to the brain as the `recognition`
    /// field (`api.chat`).
    @MainActor
    private func answer(_ heard: String, afterWake: Bool, certainty: QuestionCertainty? = nil, log: StepLog, engine: String) async {
        let certainty = certainty ?? .typed(heard)
        let unsure = certainty.unsure
        noticeSpeaking = false
        do {
            let timer = TurnTimer(log: log, engine: engine)
            turnTimer = timer
            if afterWake {
                lastQuestion = nil
            } else {
                lastQuestion = heard
                lastQuestionEngine = engine
            }
            correctItem.action = afterWake ? nil : #selector(correctLastQuestion)
            if unsure {
                hud?.onClick = { [weak self] in self?.correctLastQuestion() }
                show(.working, "Thinking… (not sure I heard that right)", detail: "You: \(heard) — click to correct it")
            } else {
                show(.working, "Thinking…", detail: "You: \(heard)")
            }

            speaker.begin()
            timer.chatStarted()
            let turn = work
            // Push-to-talk shares the brain's voice conversation. Wake questions keep their own, so someone else in the
            // room saying the wake phrase can never ask for an answer from my push-to-talk conversation.
            let voiceMode: String? = afterWake ? nil : (freshNext ? "new" : "continue")
            let onStarted: ((Bool) -> Void)? = afterWake ? nil : { [weak self] continued in
                DispatchQueue.main.async {
                    guard let self, self.work == turn else { return }
                    let doubt = unsure ? ", not sure I heard that right" : ""
                    self.show(.working, continued ? "Thinking… (same conversation\(doubt))" : "Thinking… (new conversation\(doubt))", detail: unsure ? "You: \(heard) — click to correct it" : "You: \(heard)")
                }
            }
            let outcome = try await api.chat(heard, conversationId: afterWake ? conversations.id(afterWake: true) : nil, voice: voiceMode, certainty: certainty, gate: AnswerGate(afterWake: afterWake, allowlist: settings.wakeTools), onStarted: onStarted) { [weak self] text in
                // Streamed pieces arrive off the main thread. Each whole sentence is spoken as soon as it is written.
                DispatchQueue.main.async {
                    guard let self, self.work == turn else { return }
                    timer.token()
                    self.speaker.add(text)
                }
            }
            try Task.checkCancellation()
            guard case .answered(let reply) = outcome else {
                conversations.forgetWake()
                // Queued behind any pieces still landing, so nothing starts speaking again after it stops.
                DispatchQueue.main.async {
                    guard self.work == turn else { return }
                    self.answerNeedsHotkey()
                }
                return
            }
            if afterWake { conversations.record(reply.conversationId, afterWake: true) } else { freshNext = false }
            // Queued behind the streamed pieces above, so the answer is closed only after the last of them has landed.
            DispatchQueue.main.async {
                guard self.work == turn else { return }
                // If nothing was streamed (an error message, or the daily Claude limit), the final answer is spoken instead.
                self.speaker.finish(fallback: textToSpeak(reply.answer))
            }
        } catch is CancellationError {
            // A new press took over; it sets the status itself.
        } catch let failure as ApiFailure {
            speaker.stop()
            show(.problem, failure.message, stayFor: 6)
            setMenu(.problem, failure.message)
            resumeWake()
        } catch {
            speaker.stop()
            show(.problem, "Something went wrong. Try again.", stayFor: 6)
            resumeWake()
        }
    }
}

/// Prints what the helper would run with. Never prints the token itself.
func runCheck(_ settings: Settings) -> Bool {
    if let problem = settings.appleMinConfidenceProblem { print("recognition \(problem)") }
    if let note = settings.appleModeNote { print("note        \(note)") }
    print("hotkey      \(settings.hotkey.label) (English)\(settings.hotkeyProblem.map { "  (\($0))" } ?? "")")
    for language in [DictationLanguage.ar, .tr] {
        let key = settings.languageHotkeys[language].map { "\($0.label) (\(language.name))" } ?? "off (\(language.name))"
        print("hotkey \(language.rawValue)   \(key)\(settings.languageHotkeyProblems[language].map { "  (\($0))" } ?? "")")
    }
    // These keys win over any other use of them while Push to Talk runs (VoiceOver, Emacs, Rectangle and the like).
    print("keys        \(([DictationLanguage.en, .ar, .tr].compactMap { language in settings.hotkey(for: language).map { "\($0.label) \(language.name)" } }).joined(separator: ", ")) (taken from any other app that uses them)")
    print("voice proc. \(settings.voiceProcessing ? "on" : "off (VOICE_PROCESSING)")")
    print("short form  \(settings.shortForm ? "on (VOICE_SHORT_FORM)" : "off")")
    print("tune onset  threshold \(String(format: "%.1f", settings.onsetDB)) dBFS; per-press levels: log show --last 1d --predicate 'subsystem == \"com.majed.assistant.push-to-talk\"' | grep 'onset'")
    print("onset check \(settings.onsetCheck ? "on" : "off (VOICE_ONSET_CHECK)"), speech at start from \(String(format: "%.1f", settings.onsetDB)) dBFS peak in the first 150 ms (VOICE_ONSET_DB, an unmeasured starting point)\(settings.onsetDBProblem.map { "  (\($0))" } ?? "")")
    // The path after following symlinks, and a count or a code only: the terms themselves are never printed.
    print("vocabulary  \(settings.vocabularyFile.map { $0.resolvingSymlinksInPath().path } ?? "no repo root found"): \(VocabularyStore(url: settings.vocabularyFile).current().summary)")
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
    print("panel       \(settings.hud ? "on" : "off (VOICE_HUD)")")
    print("sounds      \(settings.sounds ? "on" : "off (VOICE_SOUNDS)")")
    let chosen = UserDefaults.standard.object(forKey: "wakeEnabled") as? Bool
    print("wake phrase \"\(settings.wakePhrase)\", \(wakeStartsOn(saved: chosen, setting: settings.wake) ? "on" : "off")\(chosen == nil ? " (VOICE_WAKE)" : " (set from the menu)")")
    print("wake tools  \(settings.wakeTools.joined(separator: ", "))\(settings.wakeTools == defaultWakeTools ? "" : " (VOICE_WAKE_TOOLS)")")
    return settings.token != nil && reachable
}

/// Sends one recorded question through the same calls the hotkey uses, with the time each step took,
/// and optionally saves a spoken answer. For checking the helper against the brain without a microphone.
/// The text is printed to this terminal only.
func runAsk(_ settings: Settings, audioPath: String, outPath: String?) -> Never {
    let api = BrainApi(settings: settings)
    Task {
        do {
            let audio = try Data(contentsOf: URL(fileURLWithPath: audioPath))
            let clock = ContinuousClock()
            let seconds = { (d: Duration) in String(format: "%.1fs", Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18) }
            var mark = clock.now
            let settings = settings
            guard let recognised = chooseApple(await recogniseRecording(audio, mode: settings.appleMode), mode: settings.appleMode, minimum: settings.appleMinConfidence) else {
                throw ApiFailure(message: "Apple's on-device recogniser heard nothing usable")
            }
            let heard = recognised.text
            print("heard       \(heard)  (\(seconds(clock.now - mark)), apple \(recognised.locale))")
            mark = clock.now
            var firstText: Duration?
            guard case .answered(let reply) = try await api.chat(heard, conversationId: nil, gate: AnswerGate(afterWake: false), onText: { _ in if firstText == nil { firstText = clock.now - mark } }) else {
                throw ApiFailure(message: "the answer was withheld")
            }
            print("answer      \(reply.answer)  (first words after \(firstText.map(seconds) ?? "-"), all of it after \(seconds(clock.now - mark)))")
            if let outPath {
                mark = clock.now
                let speech = try await api.speak(textToSpeak(reply.answer))
                try speech.write(to: URL(fileURLWithPath: outPath))
                print("speech      \(speech.count) bytes, saved to \(outPath)  (\(seconds(clock.now - mark)))")
            }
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

/// Walks the status panel through its states, with no microphone, hotkey or brain, so the look can be checked.
func runDemo() -> Never {
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let hud = Hud()
    var tick = 0.0
    let levels = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { _ in
        tick += 0.35
        hud.setLevel(CGFloat(0.45 + 0.4 * sin(tick)))
    }
    let steps: [(TimeInterval, () -> Void)] = [
        (0, { hud.show(.recording, "Listening…", detail: "Let go of ⌃⌥Space when you are done.") }),
        (3, { levels.invalidate(); hud.show(.working, "Transcribing…") }),
        (5, { hud.show(.working, "Thinking…", detail: "You: What is on my calendar tomorrow?") }),
        (7.5, { hud.show(.speaking, "Speaking…", detail: "Tomorrow you have Software Verification at 10:00 and a call with Parsa at 15:30. Nothing else is on the calendar.") }),
        (10.5, { hud.show(.problem, "The assistant is not running on port 8787", stayFor: 2) }),
        (13.5, { exit(0) }),
    ]
    for (delay, step) in steps { DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: step) }
    application.run()
    exit(0)
}

let arguments = Array(CommandLine.arguments.dropFirst())
func value(after flag: String) -> String? {
    guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}
if arguments.contains("--self-test") { exit(runSelfTest() ? 0 : 1) }
if arguments.contains("--demo") { runDemo() }
if arguments.contains("--recognisers") {
    // For `pnpm run doctor`: one line per language, "ok" or "missing", on-device only. Needs no permission and no microphone.
    let missing = missingOnDeviceLocales()
    for locale in dictationLocales { print("\(locale) \(missing.contains(locale) ? "missing" : "ok")") }
    let loaded = Settings.load()
    print("mode \(loaded.appleMode.rawValue)")
    print("min_confidence \(loaded.appleMinConfidence)")
    // The newer engine per language (added 15 Dec, after the lines above, which stay exactly as they were): a hotkey
    // key works when either engine has its language. The wake phrase uses only the older recogniser above.
    let done = DispatchSemaphore(value: 0)
    var lines: [String] = []
    Task {
        let locales = await newEngineLocales()
        lines = newEngineRecogniserLines(installed: locales.installed, supported: locales.supported)
        done.signal()
    }
    done.wait()
    for line in lines { print(line) }
    exit(0)
}
if arguments.contains("--wake-test") {
    guard let audioPath = value(after: "--wake-test") else {
        print("usage: push-to-talk --wake-test clip.m4a [--out result.txt] [--question question.m4a]")
        exit(2)
    }
    runWakeTest(audioPath: audioPath, phrase: Settings.load().wakePhrase, outPath: value(after: "--out"), questionPath: value(after: "--question"))
}
if arguments.contains("--dictate-test") {
    guard let options = parseDictateTestArguments(arguments) else {
        print("usage: push-to-talk --dictate-test clip.m4a [--locale en|ar|tr] [--vocabulary file.json | --no-vocabulary] [--out result.txt]")
        exit(2)
    }
    runDictateTest(options)
}
if arguments.contains("--hear") {
    guard let audioPath = value(after: "--hear") else {
        print("usage: push-to-talk --hear clip.m4a [--out heard.txt]")
        exit(2)
    }
    runHear(audioPath: audioPath, outPath: value(after: "--out"))
}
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
