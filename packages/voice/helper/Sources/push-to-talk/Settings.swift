import Foundation

// The parts with no microphone, window or network in them, so `--self-test`
// can check them on any Mac.

/// A global hotkey as Carbon wants it: a virtual key code and a modifier mask.
struct Hotkey: Equatable {
    var keyCode: UInt32
    var modifiers: UInt32
    /// How to show it in the menu, e.g. "⌃⌥Space".
    var label: String
}

// Carbon modifier masks (cmdKey, shiftKey, optionKey, controlKey).
private let modifierMasks: [String: (mask: UInt32, symbol: String, order: Int)] = [
    "ctrl": (4096, "⌃", 0), "control": (4096, "⌃", 0),
    "opt": (2048, "⌥", 1), "option": (2048, "⌥", 1), "alt": (2048, "⌥", 1),
    "shift": (512, "⇧", 2),
    "cmd": (256, "⌘", 3), "command": (256, "⌘", 3),
]

// ANSI virtual key codes.
private let keyCodes: [String: (code: UInt32, label: String)] = {
    var map: [String: (UInt32, String)] = [
        "space": (49, "Space"), "return": (36, "Return"), "enter": (36, "Return"), "tab": (48, "Tab"),
        "escape": (53, "Esc"), "esc": (53, "Esc"), "grave": (50, "`"),
        "f1": (122, "F1"), "f2": (120, "F2"), "f3": (99, "F3"), "f4": (118, "F4"), "f5": (96, "F5"), "f6": (97, "F6"),
        "f7": (98, "F7"), "f8": (100, "F8"), "f9": (101, "F9"), "f10": (109, "F10"), "f11": (103, "F11"), "f12": (111, "F12"),
    ]
    let letters: [(String, UInt32)] = [
        ("a", 0), ("s", 1), ("d", 2), ("f", 3), ("h", 4), ("g", 5), ("z", 6), ("x", 7), ("c", 8), ("v", 9), ("b", 11),
        ("q", 12), ("w", 13), ("e", 14), ("r", 15), ("y", 16), ("t", 17), ("o", 31), ("u", 32), ("i", 34), ("p", 35),
        ("l", 37), ("j", 38), ("k", 40), ("n", 45), ("m", 46),
    ]
    for (name, code) in letters { map[name] = (code, name.uppercased()) }
    return map
}()

let defaultHotkeyText = "ctrl+opt+space"

/// Parses "ctrl+opt+space". Needs at least one modifier and exactly one key, so a bare letter can never become a global hotkey.
func parseHotkey(_ text: String) -> Hotkey? {
    let parts = text.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
    var mask: UInt32 = 0
    var symbols: [(Int, String)] = []
    var key: (code: UInt32, label: String)?
    for part in parts {
        if let modifier = modifierMasks[part] {
            if mask & modifier.mask == 0 { symbols.append((modifier.order, modifier.symbol)) }
            mask |= modifier.mask
        } else if let found = keyCodes[part], key == nil {
            key = found
        } else {
            return nil
        }
    }
    guard let key, mask != 0 else { return nil }
    let prefix = symbols.sorted { $0.0 < $1.0 }.map { $0.1 }.joined()
    return Hotkey(keyCode: key.code, modifiers: mask, label: prefix + key.label)
}

/// Reads KEY=value lines the way .env.local is written. Comments and blank lines are skipped; quotes around a value are removed.
func parseEnvFile(_ text: String) -> [String: String] {
    var out: [String: String] = [:]
    for raw in text.split(whereSeparator: \.isNewline) {
        var line = raw.trimmingCharacters(in: .whitespaces)
        if line.isEmpty || line.hasPrefix("#") { continue }
        if line.hasPrefix("export ") { line = String(line.dropFirst(7)) }
        guard let eq = line.firstIndex(of: "=") else { continue }
        let key = line[..<eq].trimmingCharacters(in: .whitespaces)
        var value = line[line.index(after: eq)...].trimmingCharacters(in: .whitespaces)
        if value.count >= 2, let first = value.first, first == "\"" || first == "'", value.last == first {
            value = String(value.dropFirst().dropLast())
        }
        if !key.isEmpty { out[key] = value }
    }
    return out
}

/// The end of a chat turn, taken from the brain's event stream.
struct ChatReply: Equatable {
    var answer: String
    var conversationId: String
    var stopReason: String
}

/// Finds the `turn.finished` event in a server-sent-events body. Returns nil if the stream ended without one.
func parseChatStream(_ body: String) -> ChatReply? {
    for block in body.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n") {
        let data = block.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }.joined(separator: "\n")
        guard !data.isEmpty,
              let json = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any],
              json["type"] as? String == "turn.finished",
              let answer = json["answer"] as? String,
              let conversationId = json["conversationId"] as? String
        else { continue }
        return ChatReply(answer: answer, conversationId: conversationId, stopReason: json["stopReason"] as? String ?? "answered")
    }
    return nil
}

/// One event from the brain's chat stream.
enum ChatEvent: Equatable {
    /// A piece of the answer as it is written.
    case delta(String)
    /// A tool has run. The stream names the tool but not its privacy.
    case toolCall(tool: String, errorCode: String?)
    /// A draft now waits for approval. `privacy` is the draft's own, "private" once the turn has read private data.
    case draftCreated(privacy: String?)
    case finished(ChatReply)
}

/// Reads one `data: {...}` line of the chat stream. Other lines (event names, blanks, other events) give nil.
func parseChatLine(_ line: String) -> ChatEvent? {
    guard line.hasPrefix("data: "),
          let json = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
          let type = json["type"] as? String
    else { return nil }
    if type == "text.delta", let text = json["text"] as? String { return .delta(text) }
    if type == "tool.call", let tool = json["tool"] as? String { return .toolCall(tool: tool, errorCode: json["errorCode"] as? String) }
    if type == "draft.created" { return .draftCreated(privacy: (json["draft"] as? [String: Any])?["privacy"] as? String) }
    if type == "turn.finished", let answer = json["answer"] as? String, let conversationId = json["conversationId"] as? String {
        return .finished(ChatReply(answer: answer, conversationId: conversationId, stopReason: json["stopReason"] as? String ?? "answered"))
    }
    return nil
}

/// Collects streamed text and hands back whole sentences, so speaking can start before the answer is finished.
struct SentenceBuffer {
    private var pending = ""
    /// Shorter pieces wait for more text, so "1." or "e.g." is not spoken on its own.
    private let shortest = 12

    /// Adds streamed text and returns the sentences that are now complete.
    mutating func add(_ text: String) -> [String] {
        pending += text
        var out: [String] = []
        var start = pending.startIndex
        var index = pending.startIndex
        while index < pending.endIndex {
            let ch = pending[index]
            let next = pending.index(after: index)
            let endsLine = ch == "\n"
            // A full stop only ends a sentence once the following space has arrived, so "3.5" stays whole.
            let endsSentence = ".!?؟…".contains(ch) && next < pending.endIndex && pending[next].isWhitespace
            if endsLine || endsSentence {
                let piece = pending[start...index].trimmingCharacters(in: .whitespacesAndNewlines)
                if piece.count >= shortest {
                    out.append(piece)
                    start = next
                }
            }
            index = next
        }
        pending = String(pending[start...])
        return out
    }

    /// Whatever is left when the answer ends.
    mutating func flush() -> String? {
        let rest = pending.trimmingCharacters(in: .whitespacesAndNewlines)
        pending = ""
        return rest.isEmpty ? nil : rest
    }
}

/// Makes written text fit to be read aloud: no markdown marks, bullets, links or code fences.
func cleanForSpeech(_ text: String) -> String {
    var out = text
    out = out.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression) // [title](link) -> title
    out = out.replacingOccurrences(of: #"https?://\S+"#, with: "", options: .regularExpression)
    out = out.replacingOccurrences(of: #"(?m)^\s*(?:[-*•]|\d+[.)])\s+"#, with: "", options: .regularExpression) // bullets and "1."
    out = out.replacingOccurrences(of: #"[*_`#>|]+"#, with: "", options: .regularExpression)
    out = out.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    return out.trimmingCharacters(in: .whitespaces)
}

/// Which of the three voices fits a piece of text: "ar" for Arabic script, "tr" for Turkish letters, otherwise "en". The same rule the brain uses.
func speechLanguage(_ text: String) -> String {
    if text.unicodeScalars.contains(where: { (0x0600...0x06FF).contains($0.value) || (0x0750...0x077F).contains($0.value) }) { return "ar" }
    if text.contains(where: { "ğĞşŞıİ".contains($0) }) { return "tr" }
    return "en"
}

let defaultWakePhrase = "hey habibi"

/// The words of a phrase or transcript: lowercase, letters and digits only.
func wakeWords(_ text: String) -> [String] {
    text.lowercased().split(whereSeparator: { !($0.isLetter || $0.isNumber) }).map(String.init)
}

/// How the recognisers write "hey" before the name. Only real mishearings of "hey" count: greetings and fillers such as
/// "hi", "ok", "yo" or "hello" are left out, because "ok bro" or "yo bro" is ordinary speech and must not wake it.
/// (On 6 Dec 2026 "Hey Kagu" also came back as "Play Kagu"; that spelling no longer counts either.)
let wakeOpeners: [String] = ["hey", "hay", "hei", "heyy"]

/// How the recognisers also write the name. "Hey bro" comes back as "Hey bruh" or "Hey brah" often enough to count.
/// "Habibi" is an Arabic word, so the English recogniser spells it several ways.
private let nameSpellings: [String: Set<String>] = [
    "bro": ["bro", "bruh", "brah"],
    "habibi": ["habibi", "habeebi", "habibie", "habibe", "habeeby", "habiby", "habibey", "habbibi"],
]

/// True when a transcript holds the wake phrase. For a phrase that starts with "hey", any of the usual mishearings of "hey" count,
/// but the name must be there and must follow it directly: "my bro called" does not wake it.
func heardWakePhrase(_ transcript: String, phrase: String = defaultWakePhrase) -> Bool {
    wakePhraseIndex(wakeWords(transcript), phrase: phrase) != nil
}

/// The position, in words, where the wake phrase starts in a transcript, or nil. Used to find when the phrase was said.
func wakePhraseIndex(_ words: [String], phrase: String = defaultWakePhrase) -> Int? {
    let wanted = wakeWords(phrase)
    guard !wanted.isEmpty, words.count >= wanted.count else { return nil }
    let sameWord = { (heard: String, want: String) -> Bool in heard == want || nameSpellings[want]?.contains(heard) == true }
    for start in 0...(words.count - wanted.count) {
        let window = Array(words[start..<(start + wanted.count)])
        let rest = zip(window.dropFirst(), wanted.dropFirst()).allSatisfy(sameWord)
        if rest, sameWord(window[0], wanted[0]) { return start }
        if rest, wanted.count >= 2, wanted[0] == "hey", wakeOpeners.contains(window[0]) { return start }
    }
    return nil
}

/// The question in a transcript of a wake-started recording: the words after the wake phrase, or nil when the
/// phrase is not in it. The recording starts a little before the phrase (up to 4 s when the recogniser gives no timing),
/// so anything before the phrase may be someone else talking; it is dropped, and with no phrase found nothing is sent.
/// "Hey bro, what's on tomorrow?" gives "what's on tomorrow?"; the phrase alone gives "".
func textAfterWakePhrase(_ text: String, phrase: String = defaultWakePhrase) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let words = wakeWords(phrase)
    let name = words.last ?? "bro"
    // Whisper spells the name its own way, so the known names are matched by sound.
    let latinName: String
    let arabicName: String?
    switch name {
    case "bro": latinName = "(?:bro|broh|bruh|brah)"; arabicName = "(?:برو|بروه|براه)"
    case "habibi": latinName = "(?:h+a+b+(?:i|ee|e)+b+(?:i|y|ie|ey|e)+)"; arabicName = "(?:حبيبي|حبيبى|هبيبي)"
    case "kagu": latinName = "(?:kagu|[kcgq]h?a+[gkcq]+[aou]+h?)"; arabicName = "(?:كاجو|كاغو|كاقو|كاكو)"
    default: latinName = NSRegularExpression.escapedPattern(for: name); arabicName = nil
    }
    let end = "(?![\\p{L}\\p{N}])[\\s,.:;!?،-]*"
    var patterns: [String] = []
    if words.count >= 2 && words[0] == "hey" {
        // "hey" as the recognisers also hear it, then the name.
        // "hey" as the recognisers mishear it, the same short list the on-device check uses, then the name.
        patterns.append("(?:^|[^\\p{L}])(?:\(wakeOpeners.joined(separator: "|")))[^\\p{L}]+\(latinName)\(end)")
        // In Arabic, Whisper writes the phrase in Arabic letters: "هاي برو". Not "هي" (she) or "يا", which are everyday words.
        if let arabicName { patterns.append("(?:^|[^\\p{L}])(?:هاي|هاى|هيه)[^\\p{L}]+\(arabicName)\(end)") }
    } else {
        let all = (words.dropLast().map { NSRegularExpression.escapedPattern(for: $0) } + [latinName]).joined(separator: "[^\\p{L}]+")
        patterns.append("(?:^|[^\\p{L}])\(all)\(end)")
    }
    // The last time the phrase was said is Majed's: an earlier "hey bro, ..." in the pre-roll may be someone else's.
    var lastEnd: Int?
    let whole = NSRange(trimmed.startIndex..., in: trimmed)
    for pattern in patterns {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { continue }
        if let last = regex.matches(in: trimmed, range: whole).last {
            lastEnd = max(lastEnd ?? 0, NSMaxRange(last.range))
        }
    }
    guard let lastEnd, let from = Range(NSRange(location: lastEnd, length: 0), in: trimmed)?.lowerBound else { return nil }
    return String(trimmed[from...]).trimmingCharacters(in: .whitespacesAndNewlines)
}

// ── Answers to wake-phrase questions ─────────────────────────────────────────

/// The tools a wake-started answer may use and still be spoken: web search and web fetch, which read nothing of Majed's
/// and change nothing. VOICE_WAKE_TOOLS replaces the list. packages/voice/src/voice.safety.test.ts checks that these
/// names exist in the real tool packages and are standard read tools.
let defaultWakeTools: [String] = ["web_search", "web_fetch"]

/// Reads VOICE_WAKE_TOOLS: tool names or prefixes, comma-separated. Missing or empty gives the default list.
func parseWakeTools(_ text: String?) -> [String] {
    let entries = (text ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    return entries.isEmpty ? defaultWakeTools : entries
}

/// True when a tool is on the wake allowlist. An entry ending in "_" or "*" is a prefix ("calendar_" or "calendar_*"),
/// anything else must match the tool's name exactly.
func wakeToolAllowed(_ name: String, allowlist: [String]) -> Bool {
    guard !name.isEmpty else { return false }
    return allowlist.contains { entry in
        if entry.hasSuffix("*") { return name.hasPrefix(String(entry.dropLast())) && entry.count > 1 }
        if entry.hasSuffix("_") { return name.hasPrefix(entry) }
        return name == entry
    }
}

/// True when a stream event means a wake-started answer needs the hotkey: any tool not on the allowlist ran (even if it
/// failed), any draft was made, or an egress tool was blocked, which only happens after a private read.
func needsHotkey(_ event: ChatEvent, allowlist: [String]) -> Bool {
    switch event {
    case .toolCall(let tool, let errorCode): return !wakeToolAllowed(tool, allowlist: allowlist) || errorCode == "egress_blocked"
    case .draftCreated: return true
    case .delta, .finished: return false
    }
}

/// Decides, event by event, what may be spoken and shown. Anyone in the room can say the wake phrase, so a
/// wake-started answer is only spoken and shown while every tool it used is on the allowlist: from the first event
/// that needs the hotkey, nothing more is let through. Hotkey questions are spoken as before.
struct AnswerGate {
    enum Action: Equatable {
        /// Speak and show this piece of the answer.
        case say(String)
        /// Stop: this answer used a tool off the allowlist or made a draft. Given once.
        case withhold
        case nothing
    }

    let afterWake: Bool
    let allowlist: [String]
    private(set) var withheld = false

    init(afterWake: Bool, allowlist: [String] = defaultWakeTools) {
        self.afterWake = afterWake
        self.allowlist = allowlist
    }

    mutating func pass(_ event: ChatEvent) -> Action {
        if withheld { return .nothing }
        if afterWake && needsHotkey(event, allowlist: allowlist) {
            withheld = true
            return .withhold
        }
        if case .delta(let text) = event { return .say(text) }
        return .nothing
    }
}

/// Whether a `turn.started` line says the conversation already had answers. Nil for any other line.
func turnStartedContinued(_ line: String) -> Bool? {
    guard line.hasPrefix("data:"), line.contains("\"turn.started\"") else { return nil }
    let json = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
    guard let data = json.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          object["type"] as? String == "turn.started" else { return nil }
    return (object["continued"] as? Bool) ?? false
}

/// The hotkey and the wake phrase keep separate conversations, so a question someone else asks with the wake phrase
/// never sees what was asked with the hotkey. Since 10 Dec the hotkey's conversation is kept by the brain (shared
/// with live talk, 30 minutes, kept across restarts), so only `wake` is used; `hotkey` stays for the checks below.
struct Conversations: Equatable {
    var hotkey: String?
    var wake: String?

    func id(afterWake: Bool) -> String? { afterWake ? wake : hotkey }

    mutating func record(_ id: String, afterWake: Bool) {
        if afterWake { wake = id } else { hotkey = id }
    }

    /// After a withheld answer: the private text is in that conversation, so the next wake question starts a new one.
    mutating func forgetWake() { wake = nil }

    mutating func reset() {
        hotkey = nil
        wake = nil
    }
}

/// Whether the wake listener starts on: the menu's saved choice if there is one, otherwise VOICE_WAKE (off unless "on").
func wakeStartsOn(saved: Bool?, setting: Bool) -> Bool { saved ?? setting }

/// What the wake listener is doing.
enum WakeMode { case stopped, waiting, capturing, paused }

enum MicrophoneChange: Equatable {
    case ignore
    case restart(paused: Bool)
    /// A question was being recorded: it is dropped, and the app is told so the panel and menu icon reset.
    case restartAndDropQuestion
}

/// What the listener does when the microphone changes (headphones in or out), which stops the audio engine.
func microphoneChange(_ mode: WakeMode) -> MicrophoneChange {
    switch mode {
    case .stopped: return .ignore
    case .waiting: return .restart(paused: false)
    case .paused: return .restart(paused: true)
    case .capturing: return .restartAndDropQuestion
    }
}

/// Why Apple's speech recogniser may not be used, or nil. It is only used when it runs on this Mac, never Apple's servers.
func onDeviceProblem(available: Bool, onDevice: Bool) -> String? {
    if !available { return "Apple's en-US speech recogniser is not available on this Mac." }
    if !onDevice { return "On-device speech recognition is not available on this Mac, and Apple's servers are never used." }
    return nil
}

/// The message in the brain's error body, `{ "error": { "code", "message" } }`, or nil.
func parseApiError(_ data: Data) -> String? {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let error = json["error"] as? [String: Any]
    else { return nil }
    return error["message"] as? String
}

/// The speak endpoint takes at most 2000 characters. Cut at the last sentence end that fits.
func textToSpeak(_ answer: String, limit: Int = 2000) -> String {
    let trimmed = answer.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count > limit else { return trimmed }
    let head = String(trimmed.prefix(limit))
    if let end = head.lastIndex(where: { ".!?؟\n".contains($0) }), head.distance(from: head.startIndex, to: end) > limit / 2 {
        return String(head[...end])
    }
    return head
}

struct Settings {
    var token: String?
    var port: Int
    var hotkey: Hotkey
    /// Set when VOICE_HOTKEY was given but could not be read; the default is used instead.
    var hotkeyProblem: String?
    /** Starts and ends a live conversation. VOICE_LIVE_HOTKEY, default Control+Option+L. */
    var liveHotkey: Hotkey = parseHotkey(defaultLiveHotkeyText)!
    /// Set when VOICE_LIVE_HOTKEY could not be read or is the push-to-talk key; the menu item still works.
    var liveHotkeyProblem: String?
    /// False when the live hotkey would clash with push to talk, so it is not registered.
    var liveHotkeyEnabled: Bool = true
    /** A live conversation ends by itself after this many minutes without speech. VOICE_LIVE_IDLE_MINUTES, 1 to 120, default 5. */
    var liveIdleMinutes: Int = defaultLiveIdleMinutes
    /** Short sounds when listening starts and stops. VOICE_SOUNDS=off turns them off. */
    var sounds: Bool = true
    /** The floating status panel. VOICE_HUD=off leaves only the menu bar icon. */
    var hud: Bool = true
    /** Listening for the wake phrase. Off unless VOICE_WAKE=on; the menu item switches it either way and is remembered. */
    var wake: Bool = false
    /** What to say to wake it. VOICE_WAKE_PHRASE, default "hey habibi". */
    var wakePhrase: String = defaultWakePhrase
    /** The tools a wake-started answer may use and still be spoken. VOICE_WAKE_TOOLS, default web search and web fetch. */
    var wakeTools: [String] = defaultWakeTools
    /** The voice per language: VOICE_EN, VOICE_AR, VOICE_TR. The Premium version is used if it is downloaded, then Enhanced, then compact. */
    var voiceNames: [String: String] = defaultVoiceNames
    /** VOICE_APPLE_MODE: `all` (default) or `english`. See AppleMode. */
    var appleMode: AppleMode = .all
    /** VOICE_APPLE_MIN_CONFIDENCE for `english` mode, default 0.5. */
    var appleMinConfidence: Float = defaultEnglishConfidence
    /** Set when VOICE_APPLE_MIN_CONFIDENCE was given but not accepted; the default is used instead. */
    var appleMinConfidenceProblem: String?
    var envFile: URL?

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    /// Builds the settings from the process environment and the lines of .env.local. The real environment wins, as in the brain.
    static func from(environment: [String: String], file: [String: String], envFile: URL?) -> Settings {
        let value = { (name: String) -> String? in
            if let v = environment[name], !v.isEmpty { return v }
            if let v = file[name], !v.isEmpty { return v }
            return nil
        }
        var problem: String?
        var hotkey = parseHotkey(defaultHotkeyText)!
        if let text = value("VOICE_HOTKEY") {
            if let parsed = parseHotkey(text) { hotkey = parsed } else { problem = "VOICE_HOTKEY \"\(text)\" is not a hotkey; using \(hotkey.label)" }
        }
        var liveHotkey: Hotkey? = parseHotkey(defaultLiveHotkeyText)!
        var liveProblem: String?
        if let text = value("VOICE_LIVE_HOTKEY") {
            if let parsed = parseHotkey(text) { liveHotkey = parsed } else { liveProblem = "VOICE_LIVE_HOTKEY \"\(text)\" is not a hotkey; using \(liveHotkey!.label)" }
        }
        if liveHotkey == hotkey {
            liveProblem = "VOICE_LIVE_HOTKEY is the same key as push to talk; use the menu to start a conversation"
            liveHotkey = nil
        }
        let port = value("BRAIN_PORT").flatMap { Int($0) }.flatMap { (1...65535).contains($0) ? $0 : nil } ?? 8787
        let on = { (name: String) -> Bool in !["off", "false", "0", "no"].contains((value(name) ?? "on").lowercased()) }
        // Opt-in: anything but a clear yes leaves the always-on microphone off.
        let optIn = { (name: String) -> Bool in ["on", "true", "1", "yes"].contains((value(name) ?? "off").lowercased()) }
        let phrase = wakeWords(value("VOICE_WAKE_PHRASE") ?? "").joined(separator: " ")
        var settings = Settings(
            token: value("BRAIN_LOCAL_TOKEN"), port: port, hotkey: hotkey, hotkeyProblem: problem,
            sounds: on("VOICE_SOUNDS"), hud: on("VOICE_HUD"), wake: optIn("VOICE_WAKE"), wakePhrase: phrase.isEmpty ? defaultWakePhrase : phrase,
            wakeTools: parseWakeTools(value("VOICE_WAKE_TOOLS")),
            voiceNames: ["en": value("VOICE_EN") ?? defaultVoiceNames["en"]!, "ar": value("VOICE_AR") ?? defaultVoiceNames["ar"]!, "tr": value("VOICE_TR") ?? defaultVoiceNames["tr"]!],
            appleMode: AppleMode.parse(value("VOICE_APPLE_MODE")),
            appleMinConfidence: parseAppleConfidence(value("VOICE_APPLE_MIN_CONFIDENCE")),
            appleMinConfidenceProblem: appleConfidenceProblem(value("VOICE_APPLE_MIN_CONFIDENCE")), envFile: envFile)
        settings.liveHotkey = liveHotkey ?? settings.liveHotkey
        settings.liveHotkeyEnabled = liveHotkey != nil
        settings.liveHotkeyProblem = liveProblem
        // There is no "never": a forgotten conversation must not keep the microphone open and read answers to the room.
        settings.liveIdleMinutes = value("VOICE_LIVE_IDLE_MINUTES").flatMap { Int($0) }.flatMap { (1...120).contains($0) ? $0 : nil } ?? defaultLiveIdleMinutes
        return settings
    }

    /// Finds the repo's .env.local by walking up from the app (or from ASSISTANT_ENV_FILE if set) and loads the settings.
    static func load() -> Settings {
        let environment = ProcessInfo.processInfo.environment
        let file = environment["ASSISTANT_ENV_FILE"].map { URL(fileURLWithPath: $0) } ?? findEnvFile(from: Bundle.main.bundleURL)
        let lines = file.flatMap { try? String(contentsOf: $0, encoding: .utf8) }.map(parseEnvFile) ?? [:]
        return from(environment: environment, file: lines, envFile: file)
    }
}

/// Deletes a recording that was never sent, for when the app quits while the hotkey is held. Nothing to do for nil.
func discardRecording(_ url: URL?) {
    guard let url else { return }
    try? FileManager.default.removeItem(at: url)
}

/// Walks up from `start` to the folder that holds pnpm-workspace.yaml and returns its .env.local, if there is one.
func findEnvFile(from start: URL) -> URL? {
    var dir = start.standardizedFileURL
    for _ in 0..<12 {
        if FileManager.default.fileExists(atPath: dir.appendingPathComponent("pnpm-workspace.yaml").path) {
            let file = dir.appendingPathComponent(".env.local")
            return FileManager.default.fileExists(atPath: file.path) ? file : nil
        }
        let parent = dir.deletingLastPathComponent()
        if parent.path == dir.path { break }
        dir = parent
    }
    return nil
}

/// A recogniser result for the self-test. Every field is stated; the word confidences default to the mean for each word.
func testHeard(text: String, confidence: Float, locale: String, isFinal: Bool = true, words: [Float]? = nil, parts: [Part] = []) -> Heard {
    Heard(text: text, confidence: confidence, locale: locale, isFinal: isFinal, words: words ?? Array(repeating: confidence, count: max(1, text.split(separator: " ").count)), parts: parts)
}

/// One recognised word for the self-test: its text, when it starts and ends in the recording, and its confidence.
func testPart(_ text: String, _ start: Double, _ end: Double, _ confidence: Float = 0.95) -> Part {
    Part(text: text, start: start, end: end, confidence: confidence)
}

/// Checks the pure parts. Prints the name of each failed check, so a failure says exactly what broke.
func runSelfTest() -> Bool {
    var failures: [String] = []
    func check(_ name: String, _ ok: Bool) { if !ok { failures.append(name) } }

    check("hotkey: ctrl+opt+space is Control+Option+Space", parseHotkey("ctrl+opt+space") == Hotkey(keyCode: 49, modifiers: 4096 | 2048, label: "⌃⌥Space"))
    check("hotkey: order and case of the words do not matter", parseHotkey("Space+OPTION+Control") == parseHotkey("ctrl+opt+space"))
    check("hotkey: cmd+shift+k parses", parseHotkey("cmd+shift+k") == Hotkey(keyCode: 40, modifiers: 256 | 512, label: "⇧⌘K"))
    check("hotkey: a key with no modifier is refused", parseHotkey("space") == nil)
    check("hotkey: modifiers with no key are refused", parseHotkey("ctrl+opt") == nil)
    check("hotkey: two keys are refused", parseHotkey("ctrl+a+b") == nil)
    check("hotkey: an unknown word is refused", parseHotkey("ctrl+banana") == nil)

    let env = parseEnvFile("# comment\nBRAIN_PORT=9000\n\nexport BRAIN_LOCAL_TOKEN=\"abc=def\"\nVOICE_HOTKEY='cmd+shift+k'\nnot a line\n")
    check("env file: plain value", env["BRAIN_PORT"] == "9000")
    check("env file: export prefix, quotes and an equals sign inside the value", env["BRAIN_LOCAL_TOKEN"] == "abc=def")
    check("env file: single quotes", env["VOICE_HOTKEY"] == "cmd+shift+k")
    check("env file: comments and junk lines are skipped", env.count == 3)

    let fromFile = Settings.from(environment: [:], file: env, envFile: nil)
    check("settings: values come from the env file", fromFile.port == 9000 && fromFile.token == "abc=def" && fromFile.hotkey.label == "⇧⌘K")
    let overridden = Settings.from(environment: ["BRAIN_PORT": "9100", "VOICE_HOTKEY": "nonsense"], file: env, envFile: nil)
    check("settings: the real environment wins over the env file", overridden.port == 9100)
    check("settings: a bad VOICE_HOTKEY falls back to the default and says so", overridden.hotkey.label == "⌃⌥Space" && overridden.hotkeyProblem != nil)
    let empty = Settings.from(environment: [:], file: [:], envFile: nil)
    check("settings: defaults are port 8787, Control+Option+Space and no token", empty.port == 8787 && empty.token == nil && empty.hotkey.label == "⌃⌥Space")
    check("settings: a port out of range falls back to 8787", Settings.from(environment: ["BRAIN_PORT": "70000"], file: [:], envFile: nil).port == 8787)

    let stream = "event: turn.started\ndata: {\"type\":\"turn.started\",\"conversationId\":\"c1\"}\n\nevent: text.delta\ndata: {\"type\":\"text.delta\",\"text\":\"Hi\"}\n\nevent: turn.finished\ndata: {\"type\":\"turn.finished\",\"conversationId\":\"c1\",\"answer\":\"Hi there.\",\"stopReason\":\"answered\"}\n\n"
    check("chat stream: the answer comes from turn.finished", parseChatStream(stream) == ChatReply(answer: "Hi there.", conversationId: "c1", stopReason: "answered"))
    check("chat stream: a stream with no turn.finished gives nothing", parseChatStream("event: text.delta\ndata: {\"type\":\"text.delta\",\"text\":\"Hi\"}\n\n") == nil)
    check("chat stream: junk gives nothing", parseChatStream("not sse at all") == nil)

    check("api error: the message is read from the error body", parseApiError(Data("{\"error\":{\"code\":\"no_speech\",\"message\":\"No speech found.\"}}".utf8)) == "No speech found.")
    check("api error: a body that is not an error gives nothing", parseApiError(Data("{}".utf8)) == nil)

    check("speak text: short answers pass through trimmed", textToSpeak("  hello \n") == "hello")
    let long = String(repeating: "This is a sentence. ", count: 200)
    let cut = textToSpeak(long)
    check("speak text: long answers are cut to the limit at a sentence end", cut.count <= 2000 && cut.hasSuffix("."))
    check("speak text: text with no sentence end is cut at the limit", textToSpeak(String(repeating: "a", count: 3000)).count == 2000)

    check("settings: sounds and the status panel are on unless switched off", empty.sounds && empty.hud)
    let quiet = Settings.from(environment: ["VOICE_SOUNDS": "off", "VOICE_HUD": "0"], file: [:], envFile: nil)
    check("settings: VOICE_SOUNDS=off and VOICE_HUD=0 switch them off", !quiet.sounds && !quiet.hud)

    check("chat line: a text.delta line gives its text", parseChatLine("data: {\"type\":\"text.delta\",\"text\":\"Hi \"}") == .delta("Hi "))
    check("chat line: a turn.finished line gives the reply", parseChatLine("data: {\"type\":\"turn.finished\",\"conversationId\":\"c1\",\"answer\":\"Done.\",\"stopReason\":\"answered\"}") == .finished(ChatReply(answer: "Done.", conversationId: "c1", stopReason: "answered")))
    check("chat line: event names, tool calls and junk give nothing", parseChatLine("event: text.delta") == nil && parseChatLine("data: {\"type\":\"tool.call\"}") == nil && parseChatLine("data: nope") == nil)

    var buffer = SentenceBuffer()
    check("sentences: nothing is spoken until a sentence is complete", buffer.add("It is sunny in Istan") == [])
    check("sentences: a sentence is released once the space after its full stop arrives", buffer.add("bul today. Tomor") == ["It is sunny in Istanbul today."])
    check("sentences: the rest comes out when the answer ends", buffer.flush() == "Tomor")
    var numbers = SentenceBuffer()
    check("sentences: a decimal point does not split a number", numbers.add("The high is 3.5 degrees today. ") == ["The high is 3.5 degrees today."])
    var list = SentenceBuffer()
    check("sentences: a list number is not spoken on its own", list.add("1. Buy milk and bread\n2. Call Parsa back\n") == ["1. Buy milk and bread", "2. Call Parsa back"])
    var arabic = SentenceBuffer()
    check("sentences: the Arabic question mark ends a sentence", arabic.add("هل لديك موعد غدا صباحا؟ نعم") == ["هل لديك موعد غدا صباحا؟"])

    check("speech text: markdown marks, bullets and links are removed", cleanForSpeech("**Two** things:\n- see [the plan](https://x.test/a)\n- `code` at https://y.test") == "Two things: see the plan code at")
    check("speech language: Arabic script picks the Arabic voice", speechLanguage("مرحبا بك") == "ar")
    check("speech language: Turkish letters pick the Turkish voice", speechLanguage("Bugün hava güneşli") == "tr")
    check("speech language: anything else picks the English voice", speechLanguage("It is sunny today") == "en")

    check("wake: \"Hey bro\" wakes it", heardWakePhrase("Hey bro", phrase: "hey bro"))
    check("wake: \"Hay bro\", as the recogniser sometimes writes hey, wakes it", heardWakePhrase("Hay bro what is on my calendar tomorrow", phrase: "hey bro"))
    check("wake: greetings and fillers before bro do not wake it", !heardWakePhrase("ok bro see you", phrase: "hey bro") && !heardWakePhrase("yo bro", phrase: "hey bro") && !heardWakePhrase("hi bro how are you", phrase: "hey bro") && !heardWakePhrase("hello bro", phrase: "hey bro") && !heardWakePhrase("okay bro", phrase: "hey bro") && !heardWakePhrase("play bro the song", phrase: "hey bro") && !heardWakePhrase("pay bro back", phrase: "hey bro"))
    check("wake: \"Hey bruh\" and \"hey brah\" wake it", heardWakePhrase("Hey bruh what time is it", phrase: "hey bro") && heardWakePhrase("hey brah", phrase: "hey bro"))
    check("wake: the phrase in the middle of other speech wakes it", heardWakePhrase("so anyway hey bro what time is it", phrase: "hey bro"))
    check("wake: the name without hey does not wake it", !heardWakePhrase("my bro called and said bro you there", phrase: "hey bro"))
    check("wake: similar sounding words do not wake it", !heardWakePhrase("hey brother how are you", phrase: "hey bro") && !heardWakePhrase("hey broccoli is on the list", phrase: "hey bro") && !heardWakePhrase("hey bra shop", phrase: "hey bro"))
    check("wake: \"Hey Habibi\" wakes it, however the name is spelled", heardWakePhrase("Hey Habibi what time is it") && heardWakePhrase("hey habeebi", phrase: "hey habibi") && heardWakePhrase("Hay habiby what is on tomorrow", phrase: "hey habibi"))
    check("wake: habibi without hey does not wake it", !heardWakePhrase("ya habibi come here", phrase: "hey habibi") && !heardWakePhrase("habibi you look great", phrase: "hey habibi"))
    check("wake question: \"Hey Habibi\" is taken off the front in English and in Arabic letters", textAfterWakePhrase("Hey, Habibi. What time is it?", phrase: "hey habibi") == "What time is it?" && textAfterWakePhrase("Hey habeebi what time is it", phrase: "hey habibi") == "what time is it" && textAfterWakePhrase("هاي حبيبي، كم الساعة؟", phrase: "hey habibi") == "كم الساعة؟")
    check("wake question: Arabic حبيبي on its own sends nothing", textAfterWakePhrase("حبيبي وينك", phrase: "hey habibi") == nil && textAfterWakePhrase("يا حبيبي", phrase: "hey habibi") == nil)
    check("wake: the old \"hey bro\" phrase still works when set", heardWakePhrase("Hey bro what time is it", phrase: "hey bro"))
    check("wake: the old phrase still works when set", heardWakePhrase("Hey Kagu what time is it", phrase: "hey kagu") && !heardWakePhrase("I work at Kagu Software", phrase: "hey kagu"))
    check("wake: a custom phrase is matched word for word", heardWakePhrase("okay computer what's up", phrase: "computer") && !heardWakePhrase("okay commuter", phrase: "computer"))
    check("wake: VOICE_WAKE=off starts with it off and VOICE_WAKE_PHRASE changes the phrase", {
        let s = Settings.from(environment: ["VOICE_WAKE": "off", "VOICE_WAKE_PHRASE": "Hey, Jarvis!"], file: [:], envFile: nil)
        return !s.wake && s.wakePhrase == "hey jarvis" && empty.wakePhrase == "hey habibi"
    }())

    check("wake question: the phrase is taken off the front of an English question", textAfterWakePhrase("Hey bro, what is on my calendar tomorrow?", phrase: "hey bro") == "what is on my calendar tomorrow?")
    check("wake question: Whisper's own spellings of the name are taken off too", textAfterWakePhrase("Hey, bruh. What time is it?", phrase: "hey bro") == "What time is it?" && textAfterWakePhrase("Hey Brah what time is it?", phrase: "hey bro") == "what time is it?")
    check("wake question: the old phrase's spellings are still taken off when it is set", textAfterWakePhrase("Hey, Kago. What time is it?", phrase: "hey kagu") == "What time is it?")
    check("wake question: a custom phrase is found word for word", textAfterWakePhrase("okay computer, what's up?", phrase: "computer") == "what's up?" && textAfterWakePhrase("okay commuter", phrase: "computer") == nil)
    check("wake question: words caught from just before the phrase are dropped with it", textAfterWakePhrase("late. Hey bro, what is on my calendar tomorrow?", phrase: "hey bro") == "what is on my calendar tomorrow?")
    check("wake index: the phrase's position in a transcript is found, however hey was heard", wakePhraseIndex(["so", "anyway", "hay", "bro", "what", "time"], phrase: "hey bro") == 2 && wakePhraseIndex(["my", "bro"], phrase: "hey bro") == nil && wakePhraseIndex(["so", "play", "bro"], phrase: "hey bro") == nil)
    check("wake question: a Turkish question keeps its words", textAfterWakePhrase("Hey bro, yarın takvimimde ne var?", phrase: "hey bro") == "yarın takvimimde ne var?")
    check("wake question: in Arabic the phrase in Arabic letters is taken off", textAfterWakePhrase("هاي برو، ما هي مواعدي غدا؟", phrase: "hey bro") == "ما هي مواعدي غدا؟")
    check("wake question: an Arabic question after the phrase in Latin letters keeps its words", textAfterWakePhrase("Hey bro، ما هي مواعدي غدا؟", phrase: "hey bro") == "ما هي مواعدي غدا؟")

    // ── Wake-phrase safety (review findings 1, 2, 8 and 9) ──

    check("chat line: a tool.call line gives the tool's name and error code", parseChatLine("data: {\"type\":\"tool.call\",\"tool\":\"whatsapp_unread\",\"ok\":true,\"kind\":\"read\",\"errorCode\":null,\"durationMs\":5}") == .toolCall(tool: "whatsapp_unread", errorCode: nil))
    check("chat line: a draft.created line gives the draft's privacy", parseChatLine("data: {\"type\":\"draft.created\",\"draft\":{\"id\":\"d1\",\"privacy\":\"private\"}}") == .draftCreated(privacy: "private"))

    check("wake tools: the default allowlist is web search and web fetch", defaultWakeTools == ["web_search", "web_fetch"] && empty.wakeTools == defaultWakeTools)
    check("wake tools: VOICE_WAKE_TOOLS replaces the list, names and prefixes, spaces trimmed", Settings.from(environment: ["VOICE_WAKE_TOOLS": " web_search, calendar_ ,"], file: [:], envFile: nil).wakeTools == ["web_search", "calendar_"])
    check("wake tools: an empty VOICE_WAKE_TOOLS keeps the default", parseWakeTools(" , ") == defaultWakeTools && parseWakeTools(nil) == defaultWakeTools)
    check("wake tools: exact names match only themselves", wakeToolAllowed("web_search", allowlist: defaultWakeTools) && !wakeToolAllowed("web_search_more", allowlist: defaultWakeTools) && !wakeToolAllowed("", allowlist: defaultWakeTools))
    check("wake tools: an entry ending in _ or * is a prefix", wakeToolAllowed("calendar_list_events", allowlist: ["calendar_"]) && wakeToolAllowed("calendar_list_events", allowlist: ["calendar*"]) && !wakeToolAllowed("calendarx", allowlist: ["calendar_"]) && !wakeToolAllowed("anything", allowlist: ["*"]))

    func gate(_ afterWake: Bool, _ events: [ChatEvent], allow: [String] = defaultWakeTools) -> [AnswerGate.Action] {
        var g = AnswerGate(afterWake: afterWake, allowlist: allow)
        return events.map { g.pass($0) }
    }
    let privateTurn: [ChatEvent] = [.delta("Let me look. "), .toolCall(tool: "whatsapp_chat", errorCode: nil), .delta("Sara said she is late.")]
    check("wake gate: after the wake phrase, an answer that read WhatsApp is withheld from the moment the tool ran", gate(true, privateTurn) == [.say("Let me look. "), .withhold, .nothing])
    check("wake gate: with the hotkey, the same answer is spoken as before", gate(false, privateTurn) == [.say("Let me look. "), .nothing, .say("Sara said she is late.")])
    for tool in ["memory_search_notes", "kaguos_search", "kaguos_project_detail", "calendar_list_events", "list_issues", "list_prs", "code_task_result"] {
        check("wake gate: after the wake phrase, an answer that used \(tool) is withheld", gate(true, [.toolCall(tool: tool, errorCode: nil), .delta("Here it is.")]) == [.withhold, .nothing])
    }
    check("wake gate: an unknown tool is withheld too", gate(true, [.toolCall(tool: "brand_new_tool", errorCode: nil)]) == [.withhold])
    check("wake gate: after the wake phrase, an answer that only searched the web is spoken", gate(true, [.toolCall(tool: "web_search", errorCode: nil), .toolCall(tool: "web_fetch", errorCode: nil), .delta("It is 12 degrees.")]) == [.nothing, .nothing, .say("It is 12 degrees.")])
    check("wake gate: an answer that used no tool is spoken", gate(true, [.delta("Hello.")]) == [.say("Hello.")])
    check("wake gate: one tool off the list withholds the answer even after allowed ones", gate(true, [.toolCall(tool: "web_search", errorCode: nil), .delta("a "), .toolCall(tool: "calendar_list_events", errorCode: nil), .delta("b")]) == [.nothing, .say("a "), .withhold, .nothing])
    check("wake gate: a failed tool call off the list still withholds the answer", gate(true, [.toolCall(tool: "gmail_search_mail", errorCode: "tool_failed"), .delta("x")]) == [.withhold, .nothing])
    check("wake gate: any draft withholds the answer, standard or private", gate(true, [.draftCreated(privacy: "standard"), .delta("Drafted.")]) == [.withhold, .nothing] && gate(true, [.draftCreated(privacy: nil)]) == [.withhold])
    check("wake gate: a blocked egress tool withholds the answer even when it is on the list", gate(true, [.toolCall(tool: "web_fetch", errorCode: "egress_blocked")]) == [.withhold])
    check("wake gate: a widened list lets the calendar through", gate(true, [.toolCall(tool: "calendar_list_events", errorCode: nil), .delta("Class at 10.")], allow: ["web_search", "calendar_"]) == [.nothing, .say("Class at 10.")])

    var conversations = Conversations()
    conversations.record("hotkey-1", afterWake: false)
    check("conversations: a wake question does not join the hotkey's conversation", conversations.id(afterWake: true) == nil && conversations.id(afterWake: false) == "hotkey-1")
    conversations.record("wake-1", afterWake: true)
    check("conversations: wake questions follow on in their own conversation", conversations.id(afterWake: true) == "wake-1" && conversations.id(afterWake: false) == "hotkey-1")
    conversations.forgetWake()
    check("conversations: after a withheld answer the wake conversation starts fresh, so a follow-up cannot repeat it", conversations.id(afterWake: true) == nil && conversations.id(afterWake: false) == "hotkey-1")
    conversations.record("wake-2", afterWake: true)
    conversations.reset()
    check("conversations: New conversation clears both", conversations == Conversations())
    check("turn started: reads continued true", turnStartedContinued("data: {\"type\":\"turn.started\",\"conversationId\":\"c1\",\"continued\":true}") == true)
    check("turn started: a missing continued means a new conversation", turnStartedContinued("data: {\"type\":\"turn.started\",\"conversationId\":\"c1\"}") == false)
    check("turn started: other lines give nothing", turnStartedContinued("data: {\"type\":\"text.delta\",\"text\":\"turn.started\"}") == nil && turnStartedContinued("event: turn.started") == nil)

    check("wake setting: the wake phrase is off unless VOICE_WAKE=on", !empty.wake && Settings.from(environment: ["VOICE_WAKE": "on"], file: [:], envFile: nil).wake && !Settings.from(environment: ["VOICE_WAKE": "banana"], file: [:], envFile: nil).wake)
    check("wake setting: VOICE_WAKE=on in the env file turns it on", Settings.from(environment: [:], file: ["VOICE_WAKE": "on"], envFile: nil).wake)
    check("wake setting: the menu's saved choice wins over VOICE_WAKE either way", wakeStartsOn(saved: true, setting: false) && !wakeStartsOn(saved: false, setting: true) && !wakeStartsOn(saved: nil, setting: false) && wakeStartsOn(saved: nil, setting: true))

    check("wake question: only the words after the phrase are sent", textAfterWakePhrase("Hey bro, what is on my calendar tomorrow?", phrase: "hey bro") == "what is on my calendar tomorrow?")
    check("wake question: words said before the phrase, by anyone, are dropped", textAfterWakePhrase("and then she told me the whole story hey bro what time is it", phrase: "hey bro") == "what time is it")
    check("wake question: a transcript without the phrase sends nothing", textAfterWakePhrase("What time is it?", phrase: "hey bro") == nil && textAfterWakePhrase("Hey, can you check my mail?", phrase: "hey bro") == nil)
    check("wake question: \"Hey brother\" is not the phrase, so nothing is sent", textAfterWakePhrase("Hey brother, what time is it?", phrase: "hey bro") == nil)
    check("wake question: Arabic speech without the phrase sends nothing", textAfterWakePhrase("قلت له، شو بدك منه؟", phrase: "hey bro") == nil)
    check("wake question: Arabic words before the phrase are dropped too", textAfterWakePhrase("قلت له هاي برو، ما هي مواعيدي غدا؟", phrase: "hey bro") == "ما هي مواعيدي غدا؟")
    check("wake question: the phrase alone gives an empty question", textAfterWakePhrase(" Hey, bro.", phrase: "hey bro") == "")
    check("wake question: greetings and fillers before bro are not the phrase", textAfterWakePhrase("ok bro what time is it", phrase: "hey bro") == nil && textAfterWakePhrase("Yo bro, what's up?", phrase: "hey bro") == nil && textAfterWakePhrase("Hi bro, what time is it?", phrase: "hey bro") == nil && textAfterWakePhrase("Hello bro, call me", phrase: "hey bro") == nil && textAfterWakePhrase("Okay, bro. Fine.", phrase: "hey bro") == nil)
    check("wake question: \"Hay bro\" as Whisper may write it still counts", textAfterWakePhrase("Hay bro, what time is it?", phrase: "hey bro") == "what time is it?")
    check("wake question: someone else's earlier \"hey bro\" in the pre-roll is dropped, the last phrase counts", textAfterWakePhrase("Hey bro, pass me the salt. Hey bro, what is on my calendar?", phrase: "hey bro") == "what is on my calendar?")
    check("wake question: \"هي بره\" (she is outside) is not the phrase", textAfterWakePhrase("هي بره الحين", phrase: "hey bro") == nil && textAfterWakePhrase("يا برو وينك", phrase: "hey bro") == nil)

    check("microphone change: a question being recorded is dropped and the app told", microphoneChange(.capturing) == .restartAndDropQuestion)
    check("microphone change: waiting restarts waiting, paused restarts paused, stopped stays stopped", microphoneChange(.waiting) == .restart(paused: false) && microphoneChange(.paused) == .restart(paused: true) && microphoneChange(.stopped) == .ignore)

    check("quit: a recording that was never sent is deleted", {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("push-to-talk-selftest-\(UUID().uuidString).m4a")
        FileManager.default.createFile(atPath: url.path, contents: Data([1, 2, 3]))
        discardRecording(url)
        discardRecording(nil)
        return !FileManager.default.fileExists(atPath: url.path)
    }())
    check("on-device: Apple's recogniser is only used when it runs on this Mac", onDeviceProblem(available: true, onDevice: false) != nil && onDeviceProblem(available: false, onDevice: true) != nil && onDeviceProblem(available: true, onDevice: true) == nil)

    let jamie = [
        VoiceCandidate(identifier: "com.apple.voice.compact.en-GB.Jamie", name: "Jamie", quality: 1),
        VoiceCandidate(identifier: "com.apple.voice.premium.en-GB.Malcolm", name: "Jamie (Premium)", quality: 3),
        VoiceCandidate(identifier: "com.apple.voice.enhanced.en-GB.Jamie", name: "Jamie (Enhanced)", quality: 2),
        VoiceCandidate(identifier: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", quality: 1),
        VoiceCandidate(identifier: "com.apple.voice.compact.ar-001.Maged", name: "Majed", quality: 1),
    ]
    check("voice: Jamie premium wins over enhanced and compact", chooseVoice(jamie, language: "en", names: defaultVoiceNames)?.identifier == "com.apple.voice.premium.en-GB.Malcolm")
    check("voice: without premium, enhanced wins, then compact", chooseVoice(jamie.filter { $0.quality < 3 }, language: "en", names: defaultVoiceNames)?.quality == 2 && chooseVoice(jamie.filter { $0.quality < 2 }, language: "en", names: defaultVoiceNames)?.quality == 1)
    check("voice: a missing English voice falls back to Samantha", chooseVoice(jamie.filter { !$0.name.hasPrefix("Jamie") }, language: "en", names: defaultVoiceNames)?.name == "Samantha")
    check("voice: a full identifier picks exactly that voice", pickVoice(jamie, wanted: "com.apple.voice.compact.en-GB.Jamie")?.quality == 1)
    check("voice: a name with its quality still finds the best installed version", pickVoice(jamie, wanted: "Jamie (Enhanced)")?.quality == 3)
    check("voice: Arabic with only the compact voice installed uses it", chooseVoice(jamie, language: "ar", names: defaultVoiceNames)?.name == "Majed")
    check("voice: nothing installed gives none, so the system voice is used", chooseVoice([], language: "tr", names: defaultVoiceNames) == nil)
    let voiceEnv = Settings.from(environment: ["VOICE_EN": "Zoe"], file: ["VOICE_TR": "Cem"], envFile: nil)
    check("settings: VOICE_EN and VOICE_TR override, VOICE_AR keeps its default", voiceEnv.voiceNames == ["en": "Zoe", "ar": "Majed", "tr": "Cem"])
    check("recognition: the language with the highest confidence wins", chooseTranscript([testHeard(text: "ذهب الولد", confidence: 0.2, locale: "tr-TR"), testHeard(text: "what time is it", confidence: 0.9, locale: "en-US")])?.locale == "en-US")
    check("recognition: empty or low-confidence text is not used", chooseTranscript([testHeard(text: "  ", confidence: 0.9, locale: "en-US")]) == nil && chooseTranscript([testHeard(text: "mumble", confidence: 0.2, locale: "en-US")]) == nil && chooseTranscript([]) == nil)
    check("recognition: a tie is won by the longer text, then the locale, in any order", chooseTranscript([testHeard(text: "hi", confidence: 0.8, locale: "tr-TR"), testHeard(text: "hello there friend", confidence: 0.8, locale: "en-US")])?.locale == "en-US" && chooseTranscript([testHeard(text: "hello", confidence: 0.8, locale: "tr-TR"), testHeard(text: "hello", confidence: 0.8, locale: "ar-SA")])?.locale == "ar-SA" && chooseTranscript([testHeard(text: "hello", confidence: 0.8, locale: "ar-SA"), testHeard(text: "hello", confidence: 0.8, locale: "tr-TR")])?.locale == "ar-SA")
    check("recognition: the live wait is two seconds for a short press", liveWaitSeconds(recordSeconds: 0) == 2 && liveWaitSeconds(recordSeconds: -1) == 2)
    check("recognition: the live wait grows for two sentences (8 s spoken waits over 5 s)", liveWaitSeconds(recordSeconds: 8) > 5)
    check("recognition: the live wait never passes eight seconds", liveWaitSeconds(recordSeconds: 120) == 8)
    let goodEnglish = Heard(text: "what is on my calendar", confidence: 0.9, locale: "en-US", isFinal: true, words: [0.9, 0.9, 0.9, 0.9, 0.9])
    check("verdict: a result trustedEnglish takes is logged as used", recognitionVerdict(goodEnglish, mode: .english) == "used" && trustedEnglish([goodEnglish]) != nil)
    check("verdict: nothing back from the recogniser says no result", recognitionVerdict(nil, mode: .english) == "no result")
    var zeroScored = goodEnglish
    zeroScored.confidence = 0
    zeroScored.words = [0, 0, 0, 0, 0]
    check("verdict: a final result with every word at 0 says so, and is not used", recognitionVerdict(zeroScored, mode: .english) == "every word scored 0" && trustedEnglish([zeroScored]) == nil)
    var partial = goodEnglish
    partial.isFinal = false
    check("verdict: a partial result says not final", recognitionVerdict(partial, mode: .english) == "not final")
    var twoWords = goodEnglish
    twoWords.words = [0.9, 0.9]
    check("verdict: two words says it needs three", recognitionVerdict(twoWords, mode: .english) == "2 words, needs 3")
    var oneWeakWord = goodEnglish
    oneWeakWord.words = [0.9, 0.3, 0.9, 0.9, 0.9]
    check("verdict: one weak word no longer throws a question away", recognitionVerdict(oneWeakWord, mode: .english) == "used")
    var lowAverage = goodEnglish
    lowAverage.confidence = 0.3
    lowAverage.words = [0.3, 0.3, 0.3]
    check("verdict: a low average names it and the bar", recognitionVerdict(lowAverage, mode: .english) == "average 0.30, needs 0.50" && trustedEnglish([lowAverage]) == nil)
    check("verdict: a log line never holds the words that were said", !describeResult(goodEnglish, mode: .english).contains("calendar"))

    // What Apple sent on 11 Dec for three sentences with pauses: each utterance ends with a scored result, then restarts.
    func said(_ text: String, _ confidence: Float, from start: TimeInterval = 0, final: Bool = false) -> Heard {
        let words = text.split(separator: " ").map(String.init)
        let parts = words.enumerated().map { Part(text: $0.element, start: confidence > 0 ? start + Double($0.offset) * 0.3 : 0, end: confidence > 0 ? start + Double($0.offset) * 0.3 + 0.25 : 0, confidence: confidence) }
        return Heard(text: text, confidence: confidence, locale: "en-US", isFinal: final, words: words.map { _ in confidence }, parts: parts)
    }
    var joiner = UtteranceJoiner()
    _ = joiner.add(said("OK so I", 0))
    _ = joiner.add(said("OK so I want you to check my email", 0))
    _ = joiner.add(said("OK so I want you to check my email", 0.97, from: 0.1))
    _ = joiner.add(said("Then", 0))
    _ = joiner.add(said("Then look for my professor", 0))
    _ = joiner.add(said("Then look for my professor", 0.95, from: 4.8))
    _ = joiner.add(said("And draft", 0))
    let joined = joiner.add(said("And draft a reply", 0.96, from: 10.1, final: true))
    check("long question: all three sentences are kept, not just the one after the last pause", joined.text == "OK so I want you to check my email Then look for my professor And draft a reply")
    check("long question: the joined result is final with every word's confidence, so trustedEnglish takes it", joined.isFinal && joined.words.count == 18 && trustedEnglish([joined]) != nil)
    var revising = UtteranceJoiner()
    _ = revising.add(said("draft ass short", 0))
    _ = revising.add(said("draft assured short", 0.9, from: 1))
    let revised = revising.add(said("draft a short reply", 0.95, from: 1, final: true))
    check("long question: a revision of the same utterance replaces it, not doubled", revised.text == "draft a short reply")
    var pausedAtEnd = UtteranceJoiner()
    _ = pausedAtEnd.add(said("what is on my calendar", 0.95, from: 0.2))
    let afterPause = pausedAtEnd.add(said("", 0, final: true))
    check("long question: an empty final result after a pause keeps the words said before it", afterPause.text == "what is on my calendar" && afterPause.isFinal && trustedEnglish([afterPause]) != nil)
    func message(_ count: Int, _ confidence: Float, weakest: Float? = nil, unscored: Int = 0) -> Heard {
        var words = Array(repeating: confidence, count: count)
        if let weakest { words[0] = weakest }
        for i in 0..<unscored { words[count - 1 - i] = 0 }
        let scored = words.filter { $0 > 0 }
        return Heard(text: Array(repeating: "word", count: count).joined(separator: " "), confidence: scored.isEmpty ? 0 : scored.reduce(0, +) / Float(scored.count), locale: "en-US", isFinal: true, words: words)
    }
    check("long message: 55 words averaging 0.48 with one word at 0.03 (11 Dec) is used, not asked again", trustedEnglish([message(55, 0.49, weakest: 0.03)]) != nil)
    check("long message: an average under 0.4 is still asked again", recognitionVerdict(message(30, 0.35), mode: .english) == "long message: average 0.35, needs 0.40")
    check("long message: mostly unscored words are asked again", recognitionVerdict(message(20, 0.9, unscored: 15), mode: .english).hasPrefix("only 25% of words scored"))
    check("long message: one unscored utterance in a long joined message does not throw the rest away", trustedEnglish([message(57, 0.8, unscored: 10)]) != nil)
    check("short message: one weak word does not decide, at any length", trustedEnglish([message(11, 0.95, weakest: 0.3)]) != nil && trustedEnglish([message(5, 0.9, weakest: 0.02)]) != nil)
    check("measured 11 Dec: English through a headset line (0.64 to 0.82) is used", trustedEnglish([message(7, 0.82, weakest: 0.49)]) != nil && trustedEnglish([message(16, 0.64, weakest: 0.31)]) != nil)
    check("measured 11 Dec: Turkish (0.13) and Arabic (0.25) heard by the English recogniser are asked again", trustedEnglish([message(8, 0.13, weakest: 0.05)]) == nil && trustedEnglish([message(12, 0.25, weakest: 0.06)]) == nil && trustedEnglish([message(7, 0.16, weakest: 0.06)]) == nil)
    check("real presses 11 Dec: 11 words at 0.59 and 5 words at 0.69 are used, 5 words at 0.23 is asked again", trustedEnglish([message(11, 0.6, weakest: 0.02)]) != nil && trustedEnglish([message(5, 0.7, weakest: 0.39)]) != nil && trustedEnglish([message(5, 0.23, weakest: 0.04)]) == nil)
    var unscoredMiddle = UtteranceJoiner()
    _ = unscoredMiddle.add(said("hello there friend", 0))
    let stillPartial = unscoredMiddle.add(said("hello there friend", 0))
    check("long question: partial results alone stay unscored and are never trusted", stillPartial.confidence == 0 && trustedEnglish([stillPartial]) == nil)
    check("recognition: a result with no confidence (a partial result) is not used", chooseTranscript([testHeard(text: "what time is it", confidence: 0, locale: "en-US")]) == nil)
    let confident = testHeard(text: "what is on my calendar", confidence: 0.9, locale: "en-US")
    check("apple mode: all is the default and behaves as before, the most confident language wins", Settings.from(environment: [:], file: [:], envFile: nil).appleMode == .all && chooseApple([testHeard(text: "ذهب الولد", confidence: 0.6, locale: "ar-SA"), testHeard(text: "hello", confidence: 0.5, locale: "en-US")], mode: .all)?.locale == "ar-SA" && chooseApple([testHeard(text: "hello", confidence: 0.5, locale: "en-US")], mode: .all)?.locale == "en-US")
    check("apple mode: VOICE_APPLE_MODE=english is read, anything else is all", Settings.from(environment: ["VOICE_APPLE_MODE": "english"], file: [:], envFile: nil).appleMode == .english && Settings.from(environment: ["VOICE_APPLE_MODE": "englsh"], file: [:], envFile: nil).appleMode == .all)
    check("apple mode: the English threshold defaults to 0.5, is stricter than all's 0.45, and a bad value falls back", Settings.from(environment: [:], file: [:], envFile: nil).appleMinConfidence == 0.5 && defaultEnglishConfidence > minimumConfidence && parseAppleConfidence("0.9") == 0.9 && parseAppleConfidence("0") == 0.5 && parseAppleConfidence("2") == 0.5 && parseAppleConfidence("high") == 0.5)
    check("apple english: a confident final English result is used", chooseApple([confident], mode: .english)?.text == "what is on my calendar")
    check("apple english: a result between 0.45 and 0.5 is not used, though all mode would take it", chooseApple([testHeard(text: "kind of english", confidence: 0.47, locale: "en-US")], mode: .english) == nil && chooseApple([testHeard(text: "kind of english", confidence: 0.47, locale: "en-US")], mode: .all) != nil)
    check("apple english: a partial result is not used, even a confident-looking one", chooseApple([testHeard(text: "what is on", confidence: 0.9, locale: "en-US", isFinal: false)], mode: .english) == nil)
    check("apple english: zero confidence is not used", chooseApple([testHeard(text: "what is on my calendar", confidence: 0, locale: "en-US")], mode: .english, minimum: 0.0001) == nil)
    check("apple english: empty text is not used", chooseApple([testHeard(text: "   ", confidence: 0.95, locale: "en-US")], mode: .english) == nil)
    check("apple english: nothing from the recogniser (en-US unavailable) is not used", chooseApple([], mode: .english) == nil && chooseApple([testHeard(text: "hello", confidence: 0.95, locale: "tr-TR")], mode: .english) == nil)
    check("apple english: the threshold is the setting's value", chooseApple([testHeard(text: "hello there friend", confidence: 0.8, locale: "en-US")], mode: .english, minimum: 0.9) == nil && chooseApple([testHeard(text: "hello there friend", confidence: 0.8, locale: "en-US")], mode: .english, minimum: 0.8) != nil)
    check("timings: the engine name says which recogniser answered, and is never whisper", engineName(mode: .all) == "apple" && engineName(mode: .english) == "apple_english")
    check("apple english: a short result of fewer than 3 words is not used", chooseApple([testHeard(text: "what time", confidence: 0.95, locale: "en-US")], mode: .english) == nil)
    check("apple english: one low word (under 0.5) no longer rejects a result whose mean passes", chooseApple([testHeard(text: "what is on my calendar", confidence: 0.85, locale: "en-US", words: [0.95, 0.95, 0.95, 0.45, 0.95])], mode: .english) != nil)
    check("apple english: a short misread at 0.2, 0.3, 0.2 is not used", chooseApple([testHeard(text: "sugar on yeah", confidence: 0.2333, locale: "en-US", words: [0.2, 0.3, 0.2])], mode: .english) == nil)
    check("apple english: three confident words are enough", chooseApple([testHeard(text: "open my calendar", confidence: 0.9, locale: "en-US")], mode: .english) != nil)
    check("apple english: the confidence setting only accepts 0.5 to 1, otherwise the default", parseAppleConfidence("0.075") == 0.5 && parseAppleConfidence("0.4") == 0.5 && parseAppleConfidence("0.8") == 0.8 && parseAppleConfidence("1") == 1 && parseAppleConfidence("1.5") == 0.5)
    check("apple english: a rejected confidence value is reported, a good or unset one is not", appleConfidenceProblem("0.075") != nil && appleConfidenceProblem("0.8") == nil && appleConfidenceProblem(nil) == nil && Settings.from(environment: ["VOICE_APPLE_MIN_CONFIDENCE": "0.075"], file: [:], envFile: nil).appleMinConfidenceProblem != nil && Settings.from(environment: [:], file: [:], envFile: nil).appleMinConfidenceProblem == nil)
    let heyBro = [testPart("Hey", 0.4, 0.7), testPart("bro", 0.7, 1.1)]
    let englishAsk = testHeard(text: "Hey bro what time is it", confidence: 0.95, locale: "en-US", parts: heyBro + [testPart("what", 1.2, 1.4), testPart("time", 1.4, 1.6), testPart("is", 1.6, 1.7), testPart("it", 1.7, 1.9)])
    check("wake question (apple only): an English question is the words after the phrase", wakeQuestion(from: [englishAsk], mode: .all, phrase: "hey bro", minimum: 0.8) == .question("what time is it"))
    check("wake question (apple only): no phrase in Apple's English result sends nothing", wakeQuestion(from: [testHeard(text: "what time is it", confidence: 0.95, locale: "en-US", parts: [testPart("what", 0, 0.2), testPart("time", 0.2, 0.4), testPart("is", 0.4, 0.5), testPart("it", 0.5, 0.7)])], mode: .all, phrase: "hey bro", minimum: 0.8) == .noPhrase)
    check("wake question (apple only): a phrase word under the confidence minimum is unclear, not sent", wakeQuestion(from: [testHeard(text: "Hey bro what time is it", confidence: 0.9, locale: "en-US", parts: [testPart("Hey", 0.4, 0.7, 0.6), testPart("bro", 0.7, 1.1), testPart("what", 1.2, 1.4), testPart("time", 1.4, 1.6)])], mode: .all, phrase: "hey bro", minimum: 0.8) == .unclear)
    check("wake question (apple only): the phrase alone gives an empty question", wakeQuestion(from: [testHeard(text: "Hey bro", confidence: 0.95, locale: "en-US", parts: heyBro)], mode: .all, phrase: "hey bro", minimum: 0.8) == .question(""))
    let arabicAsk = testHeard(text: "هاي برو كم الساعة", confidence: 0.9, locale: "ar-SA", parts: [testPart("هاي", 0.4, 0.7), testPart("برو", 0.7, 1.1), testPart("كم", 1.2, 1.4), testPart("الساعة", 1.4, 1.9)])
    let englishOfArabic = testHeard(text: "Hey bro come a sir", confidence: 0.5, locale: "en-US", parts: heyBro + [testPart("come", 1.2, 1.4, 0.4), testPart("a", 1.4, 1.5, 0.3), testPart("sir", 1.5, 1.9, 0.3)])
    check("wake question (apple only): an Arabic question is cut at the end of the English phrase by time", wakeQuestion(from: [englishOfArabic, arabicAsk], mode: .all, phrase: "hey bro", minimum: 0.8) == .question("كم الساعة"))
    check("wake question (apple only): english mode with a weak question is unclear, never guessed", wakeQuestion(from: [englishOfArabic], mode: .english, phrase: "hey bro", minimum: 0.8) == .unclear)
    check("wake question (apple only): no Apple result at all is unclear or no phrase, never a question", wakeQuestion(from: [], mode: .all, phrase: "hey bro", minimum: 0.8) == .noPhrase)
    var log = StepLog()
    log.add("record", seconds: 3.2)
    log.add("apple", seconds: 0.153)
    check("timings: steps are names and whole milliseconds", log.line == "record 3200ms, apple 153ms" && log.json == ["record": 3200, "apple": 153])

    check("live hotkey: the default is Control+Option+L", empty.liveHotkey.label == "⌃⌥L" && empty.liveHotkeyEnabled && empty.liveHotkeyProblem == nil)
    let liveSet = Settings.from(environment: [:], file: ["VOICE_LIVE_HOTKEY": "cmd+shift+l"], envFile: nil)
    check("live hotkey: VOICE_LIVE_HOTKEY sets it", liveSet.liveHotkey.label == "⇧⌘L" && liveSet.liveHotkeyEnabled)
    let liveBad = Settings.from(environment: ["VOICE_LIVE_HOTKEY": "nonsense"], file: [:], envFile: nil)
    check("live hotkey: a bad VOICE_LIVE_HOTKEY falls back to the default and says so", liveBad.liveHotkey.label == "⌃⌥L" && liveBad.liveHotkeyEnabled && liveBad.liveHotkeyProblem != nil)
    let liveClash = Settings.from(environment: ["VOICE_LIVE_HOTKEY": "ctrl+opt+space"], file: [:], envFile: nil)
    check("live hotkey: the push-to-talk key is refused, so one key never does both", !liveClash.liveHotkeyEnabled && liveClash.liveHotkeyProblem != nil)

    check("live page: messages with a known state are read", parseLiveMessage(["state": "listening"]) == LiveMessage(state: .listening, detail: nil) && parseLiveMessage(["state": "problem", "detail": "no worker"]) == LiveMessage(state: .problem, detail: "no worker"))
    check("live page: unknown states and other shapes are ignored", parseLiveMessage(["state": "approve"]) == nil && parseLiveMessage("listening") == nil && parseLiveMessage(["state": 3]) == nil && parseLiveMessage([String: Any]()) == nil)
    check("live page: a long detail is cut to 300 characters", parseLiveMessage(["state": "problem", "detail": String(repeating: "x", count: 900)])?.detail?.count == 300)
    check("live page: only http://127.0.0.1:7890 may load or use the microphone", liveOriginAllowed(scheme: "http", host: "127.0.0.1", port: 7890) && !liveOriginAllowed(scheme: "http", host: "localhost", port: 7890) && !liveOriginAllowed(scheme: "https", host: "127.0.0.1", port: 7890) && !liveOriginAllowed(scheme: "http", host: "127.0.0.1", port: 8787) && !liveOriginAllowed(scheme: "http", host: "evil.example", port: 7890) && !liveOriginAllowed(scheme: nil, host: nil, port: nil))
    check("live page: the panel opens the embedded page on the page server", livePageURL.absoluteString == "http://127.0.0.1:7890/?embedded=1")

    var hold = WakeHold()
    check("live wake: a running wake phrase is stopped when a conversation starts", hold.begin(wakeRunning: true))
    check("live wake: starting twice does not stop it twice or forget it was on", !hold.begin(wakeRunning: false) && hold.restore)
    check("live wake: it comes back on when the conversation ends", hold.end())
    check("live wake: ending twice does not start it twice", !hold.end())
    var offHold = WakeHold()
    check("live wake: a wake phrase that was off stays off after the conversation", !offHold.begin(wakeRunning: false) && !offHold.end())
    check("live status: listening shows the red mic, thinking and speaking show their icons, ended shows nothing", liveStatus(.listening)?.phase == .recording && liveStatus(.thinking)?.phase == .working && liveStatus(.speaking)?.phase == .speaking && liveStatus(.ended) == nil && liveStatus(.problem) == nil)

    check("live idle: the default is 5 minutes, VOICE_LIVE_IDLE_MINUTES changes it, and a bad or zero value keeps 5", empty.liveIdleMinutes == 5 && Settings.from(environment: [:], file: ["VOICE_LIVE_IDLE_MINUTES": "10"], envFile: nil).liveIdleMinutes == 10 && Settings.from(environment: ["VOICE_LIVE_IDLE_MINUTES": "0"], file: [:], envFile: nil).liveIdleMinutes == 5 && Settings.from(environment: ["VOICE_LIVE_IDLE_MINUTES": "never"], file: [:], envFile: nil).liveIdleMinutes == 5)

    // Every way a live conversation ends brings the wake phrase back if it was on, through `ended`.
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    func liveStarted(wake: Bool = true) -> LiveController {
        var c = LiveController()
        _ = c.start(now: t0, wakeRunning: wake)
        c.state(.listening, now: t0.addingTimeInterval(2))
        return c
    }
    var menuEnd = liveStarted()
    check("live end (menu or hotkey): asks the page to stop, then the end restores the wake phrase with no problem shown", menuEnd.requestEnd() == [.stopConversation] && menuEnd.requestEnd() == [] && menuEnd.ended(problem: nil) == LiveEnd(restartWake: true, message: nil, problem: false) && !menuEnd.active)
    var panelClosed = liveStarted()
    check("live end (panel closed): the wake phrase comes back", panelClosed.ended(problem: nil)?.restartWake == true)
    var pageProblem = liveStarted()
    check("live end (worker left, page error): the problem is shown and the wake phrase comes back", pageProblem.ended(problem: "The assistant left the conversation.") == LiveEnd(restartWake: true, message: "The assistant left the conversation.", problem: true))
    var neverConnected = LiveController()
    check("live start: a running wake phrase is stopped", neverConnected.start(now: t0, wakeRunning: true) == [.stopWake])
    check("live timeout: no state from the page for 20 seconds ends it", neverConnected.tick(now: t0.addingTimeInterval(19)) == [] && neverConnected.tick(now: t0.addingTimeInterval(20)) == [.stopConversation])
    let timedOut = neverConnected.ended(problem: nil)
    check("live timeout: shown as a problem that says to run pnpm run doctor, and the wake phrase comes back", timedOut?.problem == true && timedOut?.message?.contains("pnpm run doctor") == true && timedOut?.restartWake == true)
    var idle = liveStarted()
    idle.state(.thinking, now: t0.addingTimeInterval(60))
    idle.state(.speaking, now: t0.addingTimeInterval(70))
    idle.state(.listening, now: t0.addingTimeInterval(90))
    check("live idle: speech or a spoken answer keeps it going", idle.tick(now: t0.addingTimeInterval(90 + 299)) == [])
    check("live idle: 5 minutes without speech after the answer ends it", idle.tick(now: t0.addingTimeInterval(90 + 300)) == [.stopConversation])
    check("live idle: said plainly, not as a problem, and the wake phrase comes back", idle.ended(problem: nil) == LiveEnd(restartWake: true, message: "Live conversation ended after 5 minutes without speech.", problem: false))
    var longAnswer = liveStarted()
    longAnswer.state(.thinking, now: t0.addingTimeInterval(10))
    check("live idle: an ask-Claude answer that stays in thinking longer than the limit is not ended for no speech", longAnswer.tick(now: t0.addingTimeInterval(10 + 400)) == [])
    longAnswer.state(.speaking, now: t0.addingTimeInterval(420))
    check("live idle: a spoken answer longer than the limit is not ended either", longAnswer.tick(now: t0.addingTimeInterval(420 + 400)) == [])
    longAnswer.state(.listening, now: t0.addingTimeInterval(900))
    check("live idle: the idle clock starts when it goes back to listening, and silence for the limit ends it", longAnswer.tick(now: t0.addingTimeInterval(900 + 299)) == [] && longAnswer.tick(now: t0.addingTimeInterval(900 + 300)) == [.stopConversation])
    var wakeWasOff = liveStarted(wake: false)
    check("live end: a wake phrase that was off stays off", wakeWasOff.ended(problem: nil)?.restartWake == false)
    var twice = liveStarted()
    _ = twice.ended(problem: nil)
    check("live end: a second end report is ignored, so the wake phrase is not started twice", twice.ended(problem: nil) == nil)
    var startedTwice = liveStarted()
    check("live start: a second start while one is on does nothing", startedTwice.start(now: t0, wakeRunning: false) == [])

    for name in failures { print("FAILED  \(name)") }
    print(failures.isEmpty ? "self-test: all checks passed" : "self-test: \(failures.count) failed")
    return failures.isEmpty
}
