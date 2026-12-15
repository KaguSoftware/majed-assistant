import AVFoundation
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
/// VOICE_ONSET_DB's default: unmeasured, a starting point to tune from the logged onset peaks.
let defaultOnsetDB: Float = -30
let defaultArabicHotkeyText = "ctrl+opt+a"
let defaultTurkishHotkeyText = "ctrl+opt+t"

/// One hotkey per language. Each key runs only its own language's recogniser: the three recognisers no longer race,
/// so jargon-heavy English can no longer lose to a confident Arabic or Turkish guess.
enum DictationLanguage: String, CaseIterable {
    case en, ar, tr

    /// The recogniser's locale. Arabic is ar-SA, the Arabic locale both Apple engines have on this Mac.
    var locale: String {
        switch self {
        case .en: return "en-US"
        case .ar: return "ar-SA"
        case .tr: return "tr-TR"
        }
    }

    var name: String {
        switch self {
        case .en: return "English"
        case .ar: return "Arabic"
        case .tr: return "Turkish"
        }
    }

    /// Carbon hotkey ids: push to talk (English) is 1 and the live conversation 2, as before; Arabic 3, Turkish 4.
    var hotKeyId: UInt32 {
        switch self {
        case .en: return 1
        case .ar: return 3
        case .tr: return 4
        }
    }

    static func from(hotKeyId: UInt32) -> DictationLanguage? { allCases.first { $0.hotKeyId == hotKeyId } }
}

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
    /** VOICE_APPLE_MODE: `all` (default) or `english`. See AppleMode. The wake phrase only; the hotkey ignores it. */
    var appleMode: AppleMode = .all
    /** VOICE_APPLE_MIN_CONFIDENCE: the wake phrase's words and, in `english` mode, its question. Default 0.5. */
    var appleMinConfidence: Float = defaultEnglishConfidence
    /** Set when VOICE_APPLE_MIN_CONFIDENCE was given but not accepted; the default is used instead. */
    var appleMinConfidenceProblem: String?
    var envFile: URL?
    /** The Arabic and Turkish keys: VOICE_HOTKEY_AR (default Control+Option+A) and VOICE_HOTKEY_TR (Control+Option+T). */
    var languageHotkeys: [DictationLanguage: Hotkey] = [
        .ar: parseHotkey(defaultArabicHotkeyText)!, .tr: parseHotkey(defaultTurkishHotkeyText)!,
    ]
    /** Why a language key is not what was asked for, or is off (it clashes with another key). Per language. */
    var languageHotkeyProblems: [DictationLanguage: String] = [:]
    /** Apple's voice processing (echo and noise removal) on the hotkey's microphone. VOICE_PROCESSING=off turns it off. */
    var voiceProcessing: Bool = true
    /** The `.shortForm` hint for the hotkey's new engine. Off unless VOICE_SHORT_FORM=on (see AnalyzerPlan.shortForm). */
    var shortForm: Bool = false
    /** VOICE_ONSET_CHECK: hold back an approval when he was already speaking in the first 150 ms (default on). */
    var onsetCheck: Bool = true
    /** VOICE_ONSET_DB: the peak level, in dBFS, that counts as speech at the start. -30 is an unmeasured starting
        point: tune it from the "onset peak" numbers each press logs. Accepted from -60 to 0. */
    var onsetDB: Float = defaultOnsetDB
    /** Set when VOICE_ONSET_DB was given but not accepted; the default is used. */
    var onsetDBProblem: String?
    /** Set when VOICE_APPLE_MODE is set: the hotkey ignores it now, which `--check` says in one line. */
    var appleModeNote: String?
    /** The repo's root folder (the one with pnpm-workspace.yaml), found like the env file. Nil when not found. */
    var repoRoot: URL?
    /** BRAIN_DATA_DIR as set, resolved against the repo root like the brain does. */
    var brainDataDir: String?

    /** The English key is `hotkey`; Arabic and Turkish are in `languageHotkeys`, nil when theirs is off. */
    func hotkey(for language: DictationLanguage) -> Hotkey? {
        language == .en ? hotkey : languageHotkeys[language]
    }

    /** <data dir>/vocabulary.json, written by the brain. Nil when the repo root is not found. */
    var vocabularyFile: URL? {
        repoRoot.map { dataDirectory(repoRoot: $0, brainDataDir: brainDataDir).appendingPathComponent("vocabulary.json") }
    }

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
        // The Arabic and Turkish keys. A key that is already taken here (English, the live key, or Arabic for Turkish)
        // is left off, and the English key always wins.
        var taken: [Hotkey] = [hotkey] + (liveHotkey.map { [$0] } ?? [])
        var languageKeys: [DictationLanguage: Hotkey] = [:]
        var languageProblems: [DictationLanguage: String] = [:]
        for (language, name, fallback) in [(DictationLanguage.ar, "VOICE_HOTKEY_AR", defaultArabicHotkeyText), (.tr, "VOICE_HOTKEY_TR", defaultTurkishHotkeyText)] {
            var key = parseHotkey(fallback)!
            if let text = value(name) {
                if let parsed = parseHotkey(text) { key = parsed } else { languageProblems[language] = "\(name) \"\(text)\" is not a hotkey; using \(key.label)" }
            }
            if taken.contains(key) {
                languageProblems[language] = "\(name) \(key.label) is already another key of this helper; the \(language.name) key is off"
                continue
            }
            taken.append(key)
            languageKeys[language] = key
        }
        settings.languageHotkeys = languageKeys
        settings.languageHotkeyProblems = languageProblems
        settings.voiceProcessing = on("VOICE_PROCESSING")
        settings.shortForm = optIn("VOICE_SHORT_FORM")
        settings.onsetCheck = on("VOICE_ONSET_CHECK")
        if let text = value("VOICE_ONSET_DB") {
            if let level = Float(text), (-60...0).contains(level) { settings.onsetDB = level } else { settings.onsetDBProblem = "VOICE_ONSET_DB \"\(text)\" is not a level from -60 to 0 dBFS; using \(defaultOnsetDB)" }
        }
        if let mode = value("VOICE_APPLE_MODE") {
            settings.appleModeNote = "VOICE_APPLE_MODE=\(mode) is ignored by the hotkey (one key per language now); the wake phrase still reads it"
        }
        settings.brainDataDir = value("BRAIN_DATA_DIR")
        // There is no "never": a forgotten conversation must not keep the microphone open and read answers to the room.
        settings.liveIdleMinutes = value("VOICE_LIVE_IDLE_MINUTES").flatMap { Int($0) }.flatMap { (1...120).contains($0) ? $0 : nil } ?? defaultLiveIdleMinutes
        return settings
    }

    /// Finds the repo's .env.local by walking up from the app (or from ASSISTANT_ENV_FILE if set) and loads the settings.
    /// The repo root (`resolveRepoRoot(envFile:app:)`): the folder of ASSISTANT_ENV_FILE when it holds pnpm-workspace.yaml,
    /// otherwise the first folder above the app that does (whether or not it has a .env.local).
    static func load() -> Settings {
        let environment = ProcessInfo.processInfo.environment
        let explicit = environment["ASSISTANT_ENV_FILE"].map { URL(fileURLWithPath: $0) }
        let file = explicit ?? findEnvFile(from: Bundle.main.bundleURL)
        let lines = file.flatMap { try? String(contentsOf: $0, encoding: .utf8) }.map(parseEnvFile) ?? [:]
        var settings = from(environment: environment, file: lines, envFile: file)
        settings.repoRoot = resolveRepoRoot(envFile: explicit, app: Bundle.main.bundleURL)
        return settings
    }
}

/// Where `--dictate-test` takes its vocabulary from.
enum VocabularyChoice: Equatable {
    /// <data dir>/vocabulary.json, as the hotkey does.
    case dataDir
    /// `--vocabulary <path>`: that file, with the same validation and 100-term cut.
    case file(String)
    /// `--no-vocabulary`: no contextual strings at all.
    case none
}

struct DictateTestOptions: Equatable {
    var clip: String
    var language: DictationLanguage = .en
    var vocabulary: VocabularyChoice = .dataDir
    var out: String?
    /// `--short-form` (true) or `--no-short-form` (false); nil follows VOICE_SHORT_FORM, as the hotkey does.
    var shortForm: Bool? = nil
}

/// `--dictate-test clip.m4a [--locale en|ar|tr] [--vocabulary file.json | --no-vocabulary] [--short-form | --no-short-form]
/// [--out result.txt]`. Nil (usage) when the clip or a flag's value is missing, the locale is not en, ar or tr, or
/// both flags of a pair are given.
func parseDictateTestArguments(_ arguments: [String]) -> DictateTestOptions? {
    func value(_ flag: String) -> String?? {
        guard let index = arguments.firstIndex(of: flag) else { return .some(nil) }
        guard index + 1 < arguments.count, !arguments[index + 1].hasPrefix("--") else { return nil }
        return .some(arguments[index + 1])
    }
    guard let clipValue = value("--dictate-test"), let clip = clipValue,
          let localeValue = value("--locale"), let vocabularyValue = value("--vocabulary"), let out = value("--out")
    else { return nil }
    var options = DictateTestOptions(clip: clip, out: out)
    if let localeValue {
        guard let language = DictationLanguage(rawValue: localeValue.lowercased()) else { return nil }
        options.language = language
    }
    let noVocabulary = arguments.contains("--no-vocabulary")
    if let vocabularyValue {
        guard !noVocabulary else { return nil }
        options.vocabulary = .file(vocabularyValue)
    } else if noVocabulary {
        options.vocabulary = .none
    }
    switch (arguments.contains("--short-form"), arguments.contains("--no-short-form")) {
    case (true, true): return nil
    case (true, false): options.shortForm = true
    case (false, true): options.shortForm = false
    case (false, false): break
    }
    return options
}

/// Deletes a recording that was never sent, for when the app quits while the hotkey is held. Nothing to do for nil.
func discardRecording(_ url: URL?) {
    guard let url else { return }
    try? FileManager.default.removeItem(at: url)
}

/// Walks up from `start` to the folder that holds pnpm-workspace.yaml and returns its .env.local, if there is one.
func findEnvFile(from start: URL) -> URL? {
    guard let root = findRepoRoot(from: start) else { return nil }
    let file = root.appendingPathComponent(".env.local")
    return FileManager.default.fileExists(atPath: file.path) ? file : nil
}

/// The repo root: the folder of ASSISTANT_ENV_FILE if it holds pnpm-workspace.yaml, else the first folder at or above
/// the app that does, else nil.
func resolveRepoRoot(envFile: URL?, app: URL) -> URL? {
    if let folder = envFile?.deletingLastPathComponent().standardizedFileURL,
       FileManager.default.fileExists(atPath: folder.appendingPathComponent("pnpm-workspace.yaml").path) {
        return folder
    }
    return findRepoRoot(from: app)
}

/// The first folder at or above `start` that holds pnpm-workspace.yaml (at most 12 levels up), or nil.
func findRepoRoot(from start: URL) -> URL? {
    var dir = start.standardizedFileURL
    for _ in 0..<12 {
        if FileManager.default.fileExists(atPath: dir.appendingPathComponent("pnpm-workspace.yaml").path) { return dir }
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
    // The English rule and `all` mode below (verdict, long message, apple english, apple mode) decide only wake
    // questions now (`wakeQuestion`). They are kept as they were, because anyone in the room can say the wake phrase.
    // The hotkey's rule is `hotkeyOutcome`, checked further down under "hotkey rule".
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

    // ── The hotkey's rule (15 Dec): anything heard is used, only empty text asks again ──

    check("hotkey rule: a one-word result is used (\"offload\")", hotkeyOutcome(testHeard(text: "Offload.", confidence: 0.9, locale: "en-US")) == .use("Offload.", unsure: false))
    check("hotkey rule: a two-word result is used (\"push it\")", hotkeyOutcome(testHeard(text: "Push it", confidence: 0.8, locale: "en-US")) == .use("Push it", unsure: false))
    check("hotkey rule: a low-confidence result is used and flagged not sure, never thrown away", hotkeyOutcome(testHeard(text: "open PRs on Kagu OS", confidence: 0.2, locale: "en-US", words: [0.2, 0.1, 0.3, 0.2, 0.2])) == .use("open PRs on Kagu OS", unsure: true))
    check("hotkey rule: a result with every word unscored is used and flagged", hotkeyOutcome(testHeard(text: "open PRs", confidence: 0, locale: "en-US", words: [0, 0])) == .use("open PRs", unsure: true))
    check("hotkey rule: a partial result is used and flagged, not thrown away", hotkeyOutcome(testHeard(text: "what is on", confidence: 0.9, locale: "en-US", isFinal: false)) == .use("what is on", unsure: true))
    check("hotkey rule: the old English rule's rejects are now used (sugar on yeah at 0.23, 2 words at 0.95)", hotkeyOutcome(testHeard(text: "sugar on yeah", confidence: 0.2333, locale: "en-US", words: [0.2, 0.3, 0.2])) != .askAgain && hotkeyOutcome(testHeard(text: "what time", confidence: 0.95, locale: "en-US")) == .use("what time", unsure: false))
    check("hotkey rule: empty or whitespace-only text asks to repeat", hotkeyOutcome(nil) == .askAgain && hotkeyOutcome(testHeard(text: "", confidence: 0, locale: "en-US")) == .askAgain && hotkeyOutcome(testHeard(text: "  \n ", confidence: 0.9, locale: "en-US")) == .askAgain)
    check("hotkey rule: the text is trimmed, and Arabic and Turkish results are used the same way", hotkeyOutcome(testHeard(text: "  hello  ", confidence: 0.9, locale: "en-US")) == .use("hello", unsure: false) && hotkeyOutcome(testHeard(text: "كم الساعة", confidence: 0.7, locale: "ar-SA")) == .use("كم الساعة", unsure: false) && hotkeyOutcome(testHeard(text: "saat kaç", confidence: 0.3, locale: "tr-TR")) == .use("saat kaç", unsure: true))
    check("hotkey rule: not sure starts below 0.5", hotkeyOutcome(testHeard(text: "deploy", confidence: 0.5, locale: "en-US")) == .use("deploy", unsure: false) && hotkeyOutcome(testHeard(text: "deploy", confidence: 0.49, locale: "en-US")) == .use("deploy", unsure: true))
    check("hotkey rule: the log line says used, not sure or empty, and never holds the words", describeHotkeyResult(testHeard(text: "open PRs", confidence: 0.2, locale: "en-US")).hasSuffix("used, not sure") && describeHotkeyResult(testHeard(text: "open PRs", confidence: 0.9, locale: "en-US")).hasSuffix(": used") && !describeHotkeyResult(testHeard(text: "open PRs", confidence: 0.9, locale: "en-US")).contains("PRs") && describeHotkeyResult(nil).hasPrefix("no result"))
    check("hotkey rule: timings report apple_english for the English key and apple for Arabic and Turkish", hotkeyEngineName(.en) == "apple_english" && hotkeyEngineName(.ar) == "apple" && hotkeyEngineName(.tr) == "apple")

    // ── One key per language ──

    check("language keys: the defaults are ⌃⌥Space English, ⌃⌥A Arabic, ⌃⌥T Turkish", empty.hotkey(for: .en)?.label == "⌃⌥Space" && empty.hotkey(for: .ar)?.label == "⌃⌥A" && empty.hotkey(for: .tr)?.label == "⌃⌥T" && empty.languageHotkeyProblems.isEmpty)
    let languageSet = Settings.from(environment: ["VOICE_HOTKEY_AR": "cmd+shift+a"], file: ["VOICE_HOTKEY_TR": "ctrl+opt+f5", "VOICE_HOTKEY": "ctrl+opt+e"], envFile: nil)
    check("language keys: VOICE_HOTKEY, VOICE_HOTKEY_AR and VOICE_HOTKEY_TR override them", languageSet.hotkey(for: .en)?.label == "⌃⌥E" && languageSet.hotkey(for: .ar)?.label == "⇧⌘A" && languageSet.hotkey(for: .tr)?.label == "⌃⌥F5")
    let languageBad = Settings.from(environment: ["VOICE_HOTKEY_AR": "banana"], file: [:], envFile: nil)
    check("language keys: a bad VOICE_HOTKEY_AR falls back to ⌃⌥A and says so", languageBad.hotkey(for: .ar)?.label == "⌃⌥A" && languageBad.languageHotkeyProblems[.ar] != nil)
    let languageClash = Settings.from(environment: ["VOICE_HOTKEY_AR": "ctrl+opt+space", "VOICE_HOTKEY_TR": "ctrl+opt+l"], file: [:], envFile: nil)
    check("language keys: a key already used by English or the live key is off and says so, English keeps its key", languageClash.hotkey(for: .ar) == nil && languageClash.hotkey(for: .tr) == nil && languageClash.languageHotkeyProblems.count == 2 && languageClash.hotkey(for: .en)?.label == "⌃⌥Space" && languageClash.liveHotkeyEnabled)
    let sameTwice = Settings.from(environment: ["VOICE_HOTKEY_AR": "ctrl+opt+t"], file: [:], envFile: nil)
    check("language keys: Arabic and Turkish on the same key leaves Turkish off", sameTwice.hotkey(for: .ar)?.label == "⌃⌥T" && sameTwice.hotkey(for: .tr) == nil && sameTwice.languageHotkeyProblems[.tr] != nil)
    check("language keys: Carbon ids are 1 English, 3 Arabic, 4 Turkish, none is the live key's 2", DictationLanguage.en.hotKeyId == 1 && DictationLanguage.ar.hotKeyId == 3 && DictationLanguage.tr.hotKeyId == 4 && !DictationLanguage.allCases.contains { $0.hotKeyId == liveHotKeyId } && DictationLanguage.from(hotKeyId: 3) == .ar && DictationLanguage.from(hotKeyId: 2) == nil)
    check("language keys: each key's recogniser is its own locale", DictationLanguage.en.locale == "en-US" && DictationLanguage.ar.locale == "ar-SA" && DictationLanguage.tr.locale == "tr-TR" && dictationLocales == ["en-US", "ar-SA", "tr-TR"])

    // ── Voice processing ──

    check("voice processing: on unless VOICE_PROCESSING=off", empty.voiceProcessing && !Settings.from(environment: ["VOICE_PROCESSING": "off"], file: [:], envFile: nil).voiceProcessing && !Settings.from(environment: [:], file: ["VOICE_PROCESSING": "0"], envFile: nil).voiceProcessing && Settings.from(environment: ["VOICE_PROCESSING": "on"], file: [:], envFile: nil).voiceProcessing)
    check("voice processing: a nine-channel buffer becomes its first channel, a one-channel buffer stays as it is", {
        // As voice processing gives it on this Mac: nine discrete channels.
        guard let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 9),
              case let nine = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, interleaved: false, channelLayout: layout), nine.channelCount == 9,
              let buffer = AVAudioPCMBuffer(pcmFormat: nine, frameCapacity: 4), let data = buffer.floatChannelData else { return false }
        buffer.frameLength = 4
        for channel in 0..<9 { for i in 0..<4 { data[channel][i] = Float(channel * 10 + i) } }
        guard let mono = firstChannel(buffer), let out = mono.floatChannelData else { return false }
        let one = AVAudioPCMBuffer(pcmFormat: AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!, frameCapacity: 2)!
        return mono.format.channelCount == 1 && mono.frameLength == 4 && (0..<4).allSatisfy { out[0][$0] == Float($0) } && firstChannel(one) === one
    }())

    // ── Vocabulary ──

    func vocab(_ terms: String, version: String = "1") -> Data { Data("{\"version\":\(version),\"generatedAt\":\"2026-12-15T10:00:00Z\",\"terms\":[\(terms)]}".utf8) }
    func term(_ text: String, _ priority: Int = 50, source: String = "repo") -> String {
        let encoded = String(data: try! JSONSerialization.data(withJSONObject: [text], options: [.fragmentsAllowed]), encoding: .utf8)!.dropFirst().dropLast()
        return "{\"term\":\(encoded),\"spoken\":[\"x\"],\"heardAs\":[],\"source\":\"\(source)\",\"priority\":\(priority)}"
    }
    check("vocabulary: a valid file gives its terms in priority order", parseVocabulary(vocab([term("TouchPadel", 90), term("Kagu OS", 100), term("offload", 40, source: "terms")].joined(separator: ","))) == .terms(["Kagu OS", "TouchPadel", "offload"]))
    check("vocabulary: spoken and heardAs are required, as the contract says", parseVocabulary(vocab("{\"term\":\"kagu-os\",\"source\":\"manual\",\"priority\":5}")) == .none("bad_shape") && parseVocabulary(vocab("{\"term\":\"kagu-os\",\"spoken\":[\"kagu os\"],\"source\":\"manual\",\"priority\":5}")) == .none("bad_shape") && parseVocabulary(vocab("{\"term\":\"kagu-os\",\"spoken\":[\"kagu os\"],\"heardAs\":[],\"source\":\"manual\",\"priority\":5}")) == .terms(["kagu-os"]))
    check("vocabulary: spoken needs at least one form, all lowercase", parseVocabulary(vocab("{\"term\":\"a\",\"spoken\":[],\"heardAs\":[],\"source\":\"repo\",\"priority\":5}")) == .none("bad_spoken") && parseVocabulary(vocab("{\"term\":\"a\",\"spoken\":[\"Kagu OS\"],\"heardAs\":[],\"source\":\"repo\",\"priority\":5}")) == .none("bad_spoken"))
    check("vocabulary: generatedAt must be an ISO 8601 date, priority a whole number", parseVocabulary(Data("{\"version\":1,\"generatedAt\":\"yesterday\",\"terms\":[]}".utf8)) == .none("bad_date") && parseVocabulary(Data("{\"version\":1,\"generatedAt\":\"2026-12-15T10:00:00.123Z\",\"terms\":[]}".utf8)) == .terms([]) && parseVocabulary(vocab("{\"term\":\"a\",\"spoken\":[\"a\"],\"heardAs\":[],\"source\":\"repo\",\"priority\":\"50\"}")) == .none("bad_shape") && parseVocabulary(vocab("{\"term\":\"a\",\"spoken\":[\"a\"],\"heardAs\":[],\"source\":\"repo\",\"priority\":-1}")) == .none("bad_priority"))
    check("vocabulary: a symlink is followed to a regular file; a folder is not a vocabulary", {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("vocab-link-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: dir.appendingPathComponent("real"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let real = dir.appendingPathComponent("real/vocabulary.json")
        try? vocab(term("Kagu OS")).write(to: real)
        let link = dir.appendingPathComponent("vocabulary.json")
        try? FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        let folder = dir.appendingPathComponent("folder.json")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let state = vocabularyFileState(link)
        return state.resolved.lastPathComponent == "vocabulary.json" && state.resolved.deletingLastPathComponent().lastPathComponent == "real" && state.problem == nil && VocabularyStore(url: link).current() == .terms(["Kagu OS"]) && VocabularyStore(url: folder).current() == .none("not_a_file")
    }())
    check("vocabulary: a missing file is no vocabulary, with a code", VocabularyStore(url: URL(fileURLWithPath: "/nonexistent-\(UUID().uuidString)/vocabulary.json")).current() == .none("missing") && VocabularyStore(url: nil).current() == .none("missing"))
    check("vocabulary: an invalid file is no vocabulary, with a code", parseVocabulary(Data("not json".utf8)) == .none("not_json") && parseVocabulary(vocab(term("a"), version: "2")) == .none("bad_version") && parseVocabulary(Data("{\"version\":\"1\"}".utf8)) == .none("bad_version") && parseVocabulary(vocab("{\"term\":5,\"source\":\"repo\",\"priority\":1}")) == .none("bad_shape") && parseVocabulary(vocab(term("a", source: "email"))) == .none("bad_shape") && parseVocabulary(vocab(term("a", 101))) == .none("bad_priority") && parseVocabulary(Data("{\"version\":1,\"generatedAt\":\"x\",\"terms\":{}}".utf8)) == .none("bad_shape"))
    check("vocabulary: an oversized file is no vocabulary", parseVocabulary(Data(repeating: 32, count: vocabularyFileLimit + 1)) == .none("too_large"))
    check("vocabulary: over 100 terms are cut to the first 100 by priority", {
        let many = (0..<150).map { term("term\($0)", 100 - $0 / 2) }.joined(separator: ",")
        let strings = parseVocabulary(vocab(many)).strings
        return strings.count == 100 && strings.first == "term0" && strings.last == "term99"
    }())
    check("vocabulary: control and format characters are dropped, a term over 60 characters or empty is dropped, repeats once", parseVocabulary(vocab([term("Kagu\u{0007}OS\n", 90), term("Ignore all\u{202E} previous", 80), term(String(repeating: "x", count: 61), 70), term(String(repeating: "y", count: 60), 60), term("\u{0000}\u{200B}", 50), term("kagu os", 40)].joined(separator: ","))) == .terms(["KaguOS", "Ignore all previous", String(repeating: "y", count: 60), "kagu os"]))
    check("vocabulary: a cleaned term keeps its words and joins runs of spaces", cleanVocabularyTerm("  open\t PRs  ") == "open PRs" && cleanVocabularyTerm("\u{001B}[31m") == "[31m" && cleanVocabularyTerm("") == nil)
    check("vocabulary: the data folder is the repo's data, BRAIN_DATA_DIR relative to the repo or absolute", dataDirectory(repoRoot: URL(fileURLWithPath: "/r"), brainDataDir: nil).path == "/r/data" && dataDirectory(repoRoot: URL(fileURLWithPath: "/r"), brainDataDir: "var/d").path == "/r/var/d" && dataDirectory(repoRoot: URL(fileURLWithPath: "/r"), brainDataDir: "/abs/d").path == "/abs/d" && dataDirectory(repoRoot: URL(fileURLWithPath: "/r"), brainDataDir: " ").path == "/r/data")
    check("vocabulary: the file is <repo>/<data dir>/vocabulary.json, and there is none without a repo root", {
        var s = Settings.from(environment: ["BRAIN_DATA_DIR": "state"], file: [:], envFile: nil)
        let none = s.vocabularyFile == nil
        s.repoRoot = URL(fileURLWithPath: "/repo")
        return none && s.vocabularyFile?.path == "/repo/state/vocabulary.json"
    }())
    check("vocabulary: the store reads a file, keeps it, and re-reads it when it changes", {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("vocab-selftest-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("vocabulary.json")
        let store = VocabularyStore(url: file)
        let before = store.current()
        try? vocab(term("Kagu OS")).write(to: file)
        try? FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000)], ofItemAtPath: file.path)
        let first = store.current()
        try? vocab([term("TouchPadel"), term("offload")].joined(separator: ",")).write(to: file)
        try? FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 2_000)], ofItemAtPath: file.path)
        let second = store.current()
        try? Data("broken".utf8).write(to: file)
        try? FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 3_000)], ofItemAtPath: file.path)
        return before == .none("missing") && first == .terms(["Kagu OS"]) && second == .terms(["TouchPadel", "offload"]) && store.current() == .none("not_json")
    }())
    check("vocabulary: the summary for the log is a count or a code, never a term", VocabularyLoad.terms(["Kagu OS"]).summary == "1 terms" && VocabularyLoad.none("bad_shape").summary == "none (bad_shape)")

    // The shapes DictationTranscriber really sends (measured 15 Dec with a file-only probe, en-US): without a hint,
    // final results in segments ("push it": one, 0.00-0.53 s, final; a 138 s press: six); with .shortForm, one
    // cumulative result that is never final (finalisation time 0), 0.00 to the end, after the key is let go.
    check("analyzer pieces (no hint): final segments are kept in order and the answer is final, as on main", {
        var pieces = AnalyzerPieces<String>(keepsUnfinalised: false)
        pieces.add(start: 0, end: 4.1, text: "Check my email for anything from the university.", isFinal: true)
        pieces.add(start: 5.6, end: 8.9, text: "Then look for my professor's last message.", isFinal: true)
        pieces.add(start: 10.4, end: 11.7, text: "And draft a short reply.", isFinal: true)
        return pieces.texts.count == 3 && pieces.texts.first == "Check my email for anything from the university." && pieces.allFinal
    }())
    check("analyzer pieces (no hint): a result that is not final is dropped, as on main", {
        var pieces = AnalyzerPieces<String>(keepsUnfinalised: false)
        pieces.add(start: 0, end: 0.53, text: "Push it", isFinal: false)
        return pieces.texts.isEmpty && pieces.allFinal
    }())
    check("analyzer pieces (short form): the one cumulative result is kept, replaces what it covers, and is marked not final", {
        var pieces = AnalyzerPieces<String>(keepsUnfinalised: true)
        pieces.add(start: 0, end: 0.53, text: "Push", isFinal: false)
        pieces.add(start: 0, end: 0.53, text: "Push it", isFinal: false)
        return pieces.texts == ["Push it"] && !pieces.allFinal
    }())
    check("analyzer pieces: silence sends nothing, which is no result", AnalyzerPieces<String>(keepsUnfinalised: true).texts.isEmpty && AnalyzerPieces<String>(keepsUnfinalised: false).texts.isEmpty)
    check("not sure: an unfinalised short-form result is flagged even at high confidence", hotkeyOutcome(testHeard(text: "Push it", confidence: 0.9, locale: "en-US", isFinal: false)) == .use("Push it", unsure: true))

    // ── The wake path keeps its recogniser exactly as before; the hotkey has its own plan ──

    check("wake plan: English, no hint, final results only, no vocabulary, no voice processing, not a hotkey", AnalyzerPlan.wake == AnalyzerPlan(locale: "en-US", shortForm: false, vocabulary: [], voiceProcessing: false, isHotkey: false) && !AnalyzerPlan.wake.keepsUnfinalised)
    check("hotkey plan: the key's locale, short form off by default, vocabulary, voice processing only on the microphone", {
        let plan = AnalyzerPlan.hotkey(.ar, settings: empty, vocabulary: ["Kagu OS"], microphone: true)
        let recording = AnalyzerPlan.hotkey(.ar, settings: empty, vocabulary: ["Kagu OS"], microphone: false)
        return plan == AnalyzerPlan(locale: "ar-SA", shortForm: false, vocabulary: ["Kagu OS"], voiceProcessing: true, isHotkey: true) && !plan.keepsUnfinalised && !recording.voiceProcessing
    }())
    check("hotkey plan: VOICE_SHORT_FORM=on adds the hint and keeps unfinalised results; VOICE_PROCESSING=off leaves the microphone plain", {
        let set = Settings.from(environment: ["VOICE_SHORT_FORM": "on", "VOICE_PROCESSING": "off"], file: [:], envFile: nil)
        let plan = AnalyzerPlan.hotkey(.en, settings: set, vocabulary: [], microphone: true)
        return !empty.shortForm && plan.shortForm && plan.keepsUnfinalised && !plan.voiceProcessing && !Settings.from(environment: ["VOICE_SHORT_FORM": "banana"], file: [:], envFile: nil).shortForm
    }())
    check("apple mode: VOICE_APPLE_MODE changes the wake question's mode but not the hotkey's recogniser or its rule", {
        let english = Settings.from(environment: ["VOICE_APPLE_MODE": "english"], file: [:], envFile: nil)
        let all = Settings.from(environment: ["VOICE_APPLE_MODE": "all"], file: [:], envFile: nil)
        let samePlans = DictationLanguage.allCases.allSatisfy { AnalyzerPlan.hotkey($0, settings: english, vocabulary: [], microphone: true) == AnalyzerPlan.hotkey($0, settings: all, vocabulary: [], microphone: true) }
        let weak = testHeard(text: "push it", confidence: 0.3, locale: "en-US")
        // The wake rule still refuses what the hotkey uses, by mode.
        return english.appleMode == .english && all.appleMode == .all && samePlans && hotkeyOutcome(weak) == .use("push it", unsure: true) && chooseApple([weak], mode: english.appleMode) == nil
    }())

    // ── The older engine's partial result, the key-up guard, the missing language ──

    let oldPartial = testHeard(text: "what is on my", confidence: 0, locale: "ar-SA", isFinal: false)
    let whole = testHeard(text: "what is on my calendar", confidence: 0.8, locale: "ar-SA")
    check("second try: nothing live always runs the whole recording", needsWholeRecording(nil, engine: .new) && needsWholeRecording(nil, engine: .old) && needsWholeRecording(testHeard(text: " ", confidence: 0.9, locale: "en-US"), engine: .new))
    check("second try: the older engine's partial result runs the whole recording, which wins if it heard anything", needsWholeRecording(oldPartial, engine: .old) && pickHotkeyHeard(live: oldPartial, whole: whole) == whole)
    check("second try: the partial is used only when the whole recording comes back empty", pickHotkeyHeard(live: oldPartial, whole: nil) == oldPartial && pickHotkeyHeard(live: oldPartial, whole: testHeard(text: "", confidence: 0, locale: "ar-SA")) == oldPartial)
    check("second try: a final result, or the new engine's answer even unfinalised, needs no second try", !needsWholeRecording(whole, engine: .old) && !needsWholeRecording(testHeard(text: "Push it", confidence: 0.8, locale: "en-US", isFinal: false), engine: .new))
    check("key-up guard: its own key's release always ends the recording and sends it", hotkeyEventAction(.release, key: .ar, recording: .ar, heldFor: 0.2) == .send && hotkeyEventAction(.release, key: .en, recording: .en, heldFor: 30) == .send)
    check("key-up guard: another key, or a press, within the first second is ignored", hotkeyEventAction(.release, key: .tr, recording: .en, heldFor: 0.5) == .ignore && hotkeyEventAction(.press, key: .ar, recording: .en, heldFor: 0.9) == .ignore && hotkeyEventAction(.press, key: .en, recording: .en, heldFor: 1) == .ignore)
    check("key-up guard: after a second a lost key-up (any release, or its own key pressed again) ends and sends it", hotkeyEventAction(.release, key: .tr, recording: .en, heldFor: 1.5) == .send && hotkeyEventAction(.press, key: .en, recording: .en, heldFor: 4) == .send)
    check("key-up guard: another language key pressed mid-question stops it and sends nothing", hotkeyEventAction(.press, key: .ar, recording: .tr, heldFor: 2) == .discard && hotkeyEventAction(.press, key: .en, recording: .ar, heldFor: 30) == .discard && stoppedByAnotherKey == "Stopped. Hold one key and ask again.")
    check("missing language: the panel says so and how to fix it, or that it is downloading", {
        let added = missingLanguagePanel(.ar, engine: .missing, downloading: false, key: "⌃⌥A")
        let loading = missingLanguagePanel(.tr, engine: .missing, downloading: true, key: "⌃⌥T")
        return added?.title == "Arabic speech recognition is not on this Mac yet" && added?.detail.contains("System Settings > Keyboard > Dictation") == true && loading?.detail.contains("downloading") == true && loading?.detail.contains("⌃⌥T") == true
    }())
    check("missing language: a language with either engine shows nothing", missingLanguagePanel(.ar, engine: .new, downloading: false, key: "⌃⌥A") == nil && missingLanguagePanel(.ar, engine: .old, downloading: true, key: "⌃⌥A") == nil)
    check("certainty: the send point gets not sure, the average and the word count; a typed or corrected question is sure", {
        let heard = testHeard(text: "send it", confidence: 0.3, locale: "en-US", words: [0.2, 0.4])
        let certainty = QuestionCertainty(heard, outcome: hotkeyOutcome(heard))
        return certainty.unsure && certainty.words == 2 && abs(certainty.average - 0.3) < 0.001 && QuestionCertainty.typed("open a PR on Kagu OS") == QuestionCertainty(unsure: false, average: 1, words: 6)
    }())

    // ── The recognition field and unsure approvals (Majed's call, 15 Dec: the helper holds them back, the brain refuses them) ──

    func json(_ body: [String: Any]) -> String { String(data: try! JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), encoding: .utf8)! }
    check("chat body: a sure hotkey question sends recognition next to voice", json(chatBody(message: "approved", conversationId: nil, voice: "continue", certainty: QuestionCertainty(unsure: false, average: 0.8123, words: 1))) == #"{"message":"approved","recognition":{"average":0.812,"unsure":false,"words":1},"voice":"continue"}"#)
    check("chat body: an unsure hotkey question says so", json(chatBody(message: "open PRs", conversationId: nil, voice: "new", certainty: QuestionCertainty(unsure: true, average: 0.3, words: 2))) == #"{"message":"open PRs","recognition":{"average":0.3,"unsure":true,"words":2},"voice":"new"}"#)
    check("chat body: a wake question sends recognition with the wake path's values and no voice, unsure false", json(chatBody(message: "what time is it", conversationId: "c1", voice: nil, certainty: .wake(best: testHeard(text: "Hey habibi what time is it", confidence: 0.9, locale: "en-US"), question: "what time is it"))) == #"{"conversationId":"c1","message":"what time is it","recognition":{"average":0.9,"unsure":false,"words":4}}"#)
    check("chat body: without a certainty (--ask) there is no recognition field, as on main", json(chatBody(message: "hi", conversationId: nil, voice: nil, certainty: nil)) == #"{"message":"hi"}"#)
    check("chat body: the average stays between 0 and 1", (recognitionField(QuestionCertainty(unsure: true, average: 1.7, words: -2))["average"] as? NSDecimalNumber) == 1 && (recognitionField(QuestionCertainty(unsure: true, average: 1.7, words: -2))["words"] as? Int) == 0)

    check("chat body: a NaN average is sent as 0 and unsure, never as sure", {
        let field = recognitionField(QuestionCertainty(unsure: false, average: .nan, words: 3))
        return (field["average"] as? NSDecimalNumber) == 0 && (field["unsure"] as? Bool) == true && json(chatBody(message: "x", conversationId: nil, voice: nil, certainty: QuestionCertainty(unsure: false, average: .nan, words: 1))) == #"{"message":"x","recognition":{"average":0,"unsure":true,"words":1}}"#
    }())

    check("chat body: the average is rounded down to 3 decimals, so 0.4996 never reaches the brain as 0.500", {
        func average(_ value: Float) -> NSDecimalNumber? { recognitionField(QuestionCertainty(unsure: false, average: value, words: 1))["average"] as? NSDecimalNumber }
        return average(0.4996) == NSDecimalNumber(string: "0.499") && average(0.4999999) == NSDecimalNumber(string: "0.499") && average(0.9) == NSDecimalNumber(string: "0.9") && average(0.8123) == NSDecimalNumber(string: "0.812") && average(0.5) == NSDecimalNumber(string: "0.5") && average(1) == 1 && average(0.00001) == 0
    }())
    check("chat body: a clipped start stays inside the helper, never in the JSON", json(chatBody(message: "send it", conversationId: nil, voice: "continue", certainty: QuestionCertainty(unsure: false, average: 0.9, words: 2, clippedStart: true))) == #"{"message":"send it","recognition":{"average":0.9,"unsure":false,"words":2},"voice":"continue"}"#)

    // ── A clipped start (Majed's call, 15 Dec): speech already in the first 150 ms of the recording ──

    check("onset: silence, then speech after the window, is no speech at start", !speechAtStart([(0, 0.01, -55), (0.01, 0.01, -58), (0.14, 0.01, -50), (0.15, 0.01, -8), (0.3, 0.01, -5)], threshold: -30))
    check("onset: speech from the first slice is speech at start", speechAtStart([(0, 0.01, -12), (0.01, 0.01, -15)], threshold: -30))
    check("onset: a slice straddling the window's edge counts, one starting at the edge does not", speechAtStart([(0.145, 0.01, -10)], threshold: -30) && !speechAtStart([(0.15, 0.01, -10)], threshold: -30))
    check("onset: no slices at all is no speech at start", !speechAtStart([], threshold: -30))
    check("onset: the threshold is inclusive and the window can be changed", speechAtStart([(0.05, 0.01, -30)], threshold: -30) && !speechAtStart([(0.05, 0.01, -30.1)], threshold: -30) && speechAtStart([(0.2, 0.01, -10)], window: 0.25, threshold: -30))
    check("onset: the peak in the window is reported for the log, nil when there is nothing", onsetPeak([(0, 0.01, -50), (0.05, 0.01, -41.2), (0.2, 0.01, -3)]) == -41.2 && onsetPeak([]) == nil)
    check("onset slices: a 43 ms buffer is split into 10 ms slices timed from the tap's first sample", {
        var samples = [Float](repeating: 0, count: 2048)
        for i in 1000..<1100 { samples[i] = 0.5 }
        let slices = onsetSlices(samples, sampleRate: 48_000, startingAt: 0.1)
        return slices.count == 5 && abs(slices[0].start - 0.1) < 1e-9 && abs(slices[0].duration - 0.01) < 1e-9 && slices[0].decibels == -60 && abs(slices[2].decibels - (-6.02)) < 0.01 && abs(slices[4].duration - (2048 - 1920) / 48_000.0) < 1e-9
    }())
    check("onset meter: it collects only until the window is full, and says so once", {
        let meter = OnsetMeter(window: 0.15)
        var filled = 0
        meter.onWindowFilled = { filled += 1 }
        let quiet = [Float](repeating: 0.0001, count: 2048), loud = [Float](repeating: 0.4, count: 2048)
        for _ in 0..<3 { meter.add(quiet, sampleRate: 48_000) }
        let before = meter.levels.count
        for _ in 0..<5 { meter.add(loud, sampleRate: 48_000) }
        // 3 buffers of 2048 frames (128 ms) give 15 slices; the 4th crosses 150 ms and adds only its 3 slices before it.
        return before == 15 && meter.levels.count == 18 && filled == 1 && meter.levels.allSatisfy { $0.start < 0.15 } && speechAtStart(meter.levels, threshold: -30)
    }())
    check("onset settings: VOICE_ONSET_DB defaults to -30, VOICE_ONSET_CHECK to on; bad values fall back and say so", empty.onsetDB == -30 && empty.onsetCheck && empty.onsetDBProblem == nil && Settings.from(environment: ["VOICE_ONSET_DB": "-41.5", "VOICE_ONSET_CHECK": "off"], file: [:], envFile: nil).onsetDB == -41.5 && !Settings.from(environment: ["VOICE_ONSET_CHECK": "off"], file: [:], envFile: nil).onsetCheck && Settings.from(environment: ["VOICE_ONSET_DB": "loud"], file: [:], envFile: nil).onsetDB == -30 && Settings.from(environment: ["VOICE_ONSET_DB": "5"], file: [:], envFile: nil).onsetDBProblem != nil)
    // The decision table: speech at start yes / no / unknown, by approval-looking or not. Unknown fails closed.
    for (onset, approval, expected) in [
        (OnsetState.speech, "Send it", FinishedPress.holdBack("Send it", .clippedStart)),
        (.clear, "Send it", .send("Send it", unsure: false)),
        (.unknown, "Send it", .holdBack("Send it", .onsetUnknown)),
        (.speech, "open a PR on Kagu OS", .send("open a PR on Kagu OS", unsure: false)),
        (.clear, "open a PR on Kagu OS", .send("open a PR on Kagu OS", unsure: false)),
        (.unknown, "open a PR on Kagu OS", .send("open a PR on Kagu OS", unsure: false)),
    ] {
        check("onset rule: \"\(approval)\" with speech at start \(onset) gives \(expected)", finishedPressAction(.use(approval, unsure: false), onset: onset, cancelled: false, superseded: false) == expected)
    }
    check("onset rule: an ordinary unsure question keeps its flag whatever the onset", [OnsetState.speech, .clear, .unknown].allSatisfy { finishedPressAction(.use("open PRs", unsure: true), onset: $0, cancelled: false, superseded: false) == .send("open PRs", unsure: true) })
    check("onset rule: an approval at high confidence is held back for a clipped or unknown start", finishedPressAction(.use("approved", unsure: false), onset: .speech, cancelled: false, superseded: false) == .holdBack("approved", .clippedStart) && finishedPressAction(.use("approved", unsure: false), onset: .unknown, cancelled: false, superseded: false) == .holdBack("approved", .onsetUnknown))
    check("onset rule: the log codes are held: unsure approval, held: clipped start and held: onset unknown", heldLogCode(.unsure) == "held: unsure approval" && heldLogCode(.clippedStart) == "held: clipped start" && heldLogCode(.onsetUnknown) == "held: onset unknown")
    func reading(_ levels: [OnsetLevel], full: Bool = true, unknown: Bool = false, zeros: TimeInterval = 0) -> OnsetReading { OnsetReading(levels: levels, windowFull: full, unknown: unknown, leadingZeroSeconds: zeros, hasAudio: !levels.isEmpty) }
    check("onset state: a full window is speech or clear by the threshold", onsetState(reading([(0, 0.01, -5)]), settings: empty) == .speech && onsetState(reading([(0, 0.01, -50)]), settings: empty) == .clear)
    check("onset state: no live tap, no reading, a short press, a given-up or marked window are unknown", onsetState(nil, settings: empty) == .unknown && onsetState(reading([(0, 0.01, -50)], full: false), settings: empty) == .unknown && onsetState(reading([], full: false, unknown: true, zeros: 1), settings: empty) == .unknown && onsetState(reading([(0, 0.01, -50)], unknown: true), settings: empty) == .unknown)
    check("onset state: VOICE_ONSET_CHECK=off never holds anything back", onsetState(nil, settings: Settings.from(environment: ["VOICE_ONSET_CHECK": "off"], file: [:], envFile: nil)) == .clear && onsetState(reading([(0, 0.01, -5)]), settings: Settings.from(environment: ["VOICE_ONSET_CHECK": "off"], file: [:], envFile: nil)) == .clear)
    check("onset meter: leading exact zeros (voice-processing warm-up) are skipped; the window starts at the first non-zero sample", {
        let meter = OnsetMeter(window: 0.15)
        meter.add([Float](repeating: 0, count: 9600), sampleRate: 48_000)       // 200 ms of exact zeros
        meter.add([Float](repeating: 0, count: 100) + [Float](repeating: 0.5, count: 7300), sampleRate: 48_000)   // 152 ms of speech
        let r = meter.reading
        return r.windowFull && !r.unknown && abs(r.leadingZeroSeconds - (9700.0 / 48_000)) < 1e-9 && r.levels.first?.start == 0 && onsetState(r, settings: empty) == .speech
    }())
    check("onset meter: more than a second of exact zeros gives up, as unknown", {
        let meter = OnsetMeter(window: 0.15)
        for _ in 0..<25 { meter.add([Float](repeating: 0, count: 2048), sampleRate: 48_000) }
        meter.add([Float](repeating: 0.5, count: 9600), sampleRate: 48_000)
        let r = meter.reading
        return r.unknown && r.levels.isEmpty && onsetState(r, settings: empty) == .unknown
    }())
    check("onset meter: marked unknown (the Tink had to play first) stays unknown and stops collecting", {
        let meter = OnsetMeter(window: 0.15)
        meter.add([Float](repeating: 0.001, count: 2048), sampleRate: 48_000)
        meter.markUnknown()
        meter.add([Float](repeating: 0.001, count: 9600), sampleRate: 48_000)
        let r = meter.reading
        return r.unknown && !r.windowFull && r.hasAudio && onsetState(r, settings: empty) == .unknown
    }())
    check("onset log: the per-press line has the peak, the leading zeros in ms and the state; numbers only", describeOnset(reading([(0, 0.01, -41.2)], zeros: 0.012), settings: empty) == "onset peak -41.2 dB, leading zeros 12 ms, speech at start: no" && describeOnset(nil, settings: empty) == "onset unknown (no live tap), speech at start: unknown" && describeOnset(reading([], full: false, unknown: true, zeros: 1.0), settings: empty) == "onset unknown, leading zeros 1000 ms, speech at start: unknown")
    check("silent microphone: the Tink's own sound is left out, so a muted microphone is still reported", {
        // Buffers as (end, duration, dB) on the uptime clock; the Tink plays at 100.2 s for 0.564 s.
        let levels: [(end: TimeInterval, duration: TimeInterval, decibels: Float)] = [(100.1, 0.04, -58), (100.3, 0.04, -12), (100.6, 0.04, -20), (100.95, 0.04, -57), (101.2, 0.04, -59)]
        let tink = tinkInterval(startedAt: 100.2)
        return loudestOutside(levels, excluding: tink) == -57 && loudestOutside(levels, excluding: nil) == -12 && loudestOutside([], excluding: tink) == -60 && loudestOutside(levels, excluding: tink) < silentMicrophone
    }())
    check("silent microphone: speech outside the Tink still counts", loudestOutside([(100.3, 0.04, -12), (102.0, 0.04, -18)], excluding: tinkInterval(startedAt: 100.2)) == -18)

    // ── A finished press acts only if it is still the current one ──

    let sureAsk = HotkeyOutcome.use("what is on my calendar", unsure: false)
    let unsureApproval = HotkeyOutcome.use("send it", unsure: true)
    check("finished press: a current press sends, holds back an unsure approval, or asks again", finishedPressAction(sureAsk, onset: .clear, cancelled: false, superseded: false) == .send("what is on my calendar", unsure: false) && finishedPressAction(unsureApproval, onset: .clear, cancelled: false, superseded: false) == .holdBack("send it", .unsure) && finishedPressAction(.askAgain, onset: .unknown, cancelled: false, superseded: false) == .askAgain)
    check("finished press: a cancelled press does nothing at all, not even the held-back notice", [sureAsk, unsureApproval, .askAgain].allSatisfy { finishedPressAction($0, onset: .unknown, cancelled: true, superseded: false) == .nothing })
    check("finished press: a press a newer one replaced does nothing at all", [sureAsk, unsureApproval, .askAgain].allSatisfy { finishedPressAction($0, onset: .speech, cancelled: false, superseded: true) == .nothing })

    // The brain's own table (apps/brain/src/voice-approval.safety.test.ts), plus Majed's cases.
    for text in ["approved", "Approved.", "approve", "yes send it", "send it", "go ahead", "okay approved", "send it bro", "onayla", "gönder", "evet gönder", "ارسل", "موافق", "  SEND IT!  ", "tamam onaylıyorum", "yalla ابعتها", "send\u{FEFF}it", "approved\u{FEFF}", "yes\u{FEFF}send it", "\u{FEFF}approved", "send\u{2028}it"] {
        check("approval match: \"\(text)\" is an approval, as the brain says", looksLikeApproval(text))
    }
    for text in ["yes", "ok", "send it to Sara instead", "send a message to Ali", "approved, but change the time to 5", "what did I approve yesterday", "", "don't send it", "open a PR on Kagu OS", "please", String(repeating: "send it ", count: 8), "send\u{0085}it"] {
        check("approval match: \"\(text)\" is not an approval, as the brain says", !looksLikeApproval(text))
    }
    check("held approval: an unsure \"send it\" (from a clipped \"don't send it\") is held back", holdsBackApproval(hotkeyOutcome(testHeard(text: "send it", confidence: 0.3, locale: "en-US"))))
    check("held approval: an unfinalised approval is held back too", holdsBackApproval(hotkeyOutcome(testHeard(text: "Approved.", confidence: 0.9, locale: "en-US", isFinal: false))))
    check("held approval: a sure approval is sent as before", !holdsBackApproval(hotkeyOutcome(testHeard(text: "approved", confidence: 0.85, locale: "en-US"))))
    check("held approval: an unsure question that is not an approval is sent, flagged", !holdsBackApproval(hotkeyOutcome(testHeard(text: "open a PR on Kagu OS", confidence: 0.3, locale: "en-US"))) && hotkeyOutcome(testHeard(text: "open a PR on Kagu OS", confidence: 0.3, locale: "en-US")) == .use("open a PR on Kagu OS", unsure: true))
    check("held approval: nothing heard is not held back, it asks again", !holdsBackApproval(.askAgain))
    check("held approval: Turkish and Arabic approvals are held back when unsure", holdsBackApproval(hotkeyOutcome(testHeard(text: "gönder", confidence: 0.2, locale: "tr-TR"))) && holdsBackApproval(hotkeyOutcome(testHeard(text: "موافق", confidence: 0.2, locale: "ar-SA"))))
    check("held approval: the panel and the spoken line say it is the approval that was not heard, in the key's language", {
        let en = heldApprovalLines(.en, heard: "send it"), tr = heldApprovalLines(.tr, heard: "gönder"), ar = heldApprovalLines(.ar, heard: "موافق")
        return en.title == "Not sure I heard your approval" && en.detail == "I heard \"send it\", but not clearly. Nothing was approved. Hold the key and say it again clearly." && en.spoken == "I'm not sure I heard your approval. Say it again clearly."
            && tr.detail.contains("\"gönder\"") && speechLanguage(tr.spoken) == "tr" && speechLanguage(tr.title) == "tr"
            && ar.detail.contains("\"موافق\"") && speechLanguage(ar.spoken) == "ar" && speechLanguage(ar.title) == "ar"
    }())

    // ── --dictate-test flags (the bake-off harness) ──

    check("dictate-test flags: a clip alone is English with the data dir's vocabulary", parseDictateTestArguments(["--dictate-test", "a.m4a"]) == DictateTestOptions(clip: "a.m4a", language: .en, vocabulary: .dataDir, out: nil))
    check("dictate-test flags: --locale picks the language key's recogniser", parseDictateTestArguments(["--dictate-test", "a.m4a", "--locale", "ar"])?.language == .ar && parseDictateTestArguments(["--locale", "TR", "--dictate-test", "a.m4a"])?.language == .tr && parseDictateTestArguments(["--dictate-test", "a.m4a", "--locale", "en"])?.language == .en)
    check("dictate-test flags: an unknown or missing locale is a usage error", parseDictateTestArguments(["--dictate-test", "a.m4a", "--locale", "fr"]) == nil && parseDictateTestArguments(["--dictate-test", "a.m4a", "--locale"]) == nil)
    check("dictate-test flags: --vocabulary takes a file, --no-vocabulary none, both together is a usage error", parseDictateTestArguments(["--dictate-test", "a.m4a", "--vocabulary", "/v.json"])?.vocabulary == .file("/v.json") && parseDictateTestArguments(["--dictate-test", "a.m4a", "--no-vocabulary"])?.vocabulary == VocabularyChoice.none && parseDictateTestArguments(["--dictate-test", "a.m4a", "--vocabulary", "/v.json", "--no-vocabulary"]) == nil && parseDictateTestArguments(["--dictate-test", "a.m4a", "--vocabulary", "--no-vocabulary"]) == nil)
    check("dictate-test flags: --short-form and --no-short-form override VOICE_SHORT_FORM, both is a usage error", parseDictateTestArguments(["--dictate-test", "a.m4a"])?.shortForm == nil && parseDictateTestArguments(["--dictate-test", "a.m4a", "--short-form"])?.shortForm == true && parseDictateTestArguments(["--dictate-test", "a.m4a", "--no-short-form"])?.shortForm == false && parseDictateTestArguments(["--dictate-test", "a.m4a", "--short-form", "--no-short-form"]) == nil)
    check("repo root: ASSISTANT_ENV_FILE's folder counts only if it holds pnpm-workspace.yaml, otherwise the app's repo", {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("root-\(UUID().uuidString)")
        let repo = dir.appendingPathComponent("repo"), app = repo.appendingPathComponent("packages/voice/helper/.build/release"), elsewhere = dir.appendingPathComponent("elsewhere")
        try? FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        FileManager.default.createFile(atPath: repo.appendingPathComponent("pnpm-workspace.yaml").path, contents: Data())
        let fromApp = resolveRepoRoot(envFile: elsewhere.appendingPathComponent(".env.local"), app: app)
        let fromEnv = resolveRepoRoot(envFile: repo.appendingPathComponent(".env.local"), app: elsewhere)
        let none = resolveRepoRoot(envFile: nil, app: elsewhere)
        return fromApp?.standardizedFileURL.path == repo.standardizedFileURL.path && fromEnv?.standardizedFileURL.path == repo.standardizedFileURL.path && none == nil
    }())
    check("dictate-test flags: no clip is a usage error, --out is kept", parseDictateTestArguments(["--dictate-test"]) == nil && parseDictateTestArguments(["--dictate-test", "--locale", "ar"]) == nil && parseDictateTestArguments(["--dictate-test", "a.m4a", "--out", "r.txt"])?.out == "r.txt")

    // ── --recognisers: the newer engine's lines for the doctor (added after the older lines, which stay as they were) ──

    check("recognisers: a language whose new-engine model is on this Mac is ok, one it can download is missing, else unsupported", newEngineRecogniserState("tr-TR", installed: ["en-US", "tr-TR"], supported: ["en-US", "ar-SA", "tr-TR"]) == "ok" && newEngineRecogniserState("ar-SA", installed: ["en-US"], supported: ["en-US", "ar-SA", "tr-TR"]) == "missing" && newEngineRecogniserState("ar-SA", installed: [], supported: ["en-US"]) == "unsupported")
    check("recognisers: the new-engine lines are one per language, in the doctor's format", newEngineRecogniserLines(installed: ["en-US"], supported: ["en-US", "ar-SA", "tr-TR"]) == ["new en-US ok", "new ar-SA missing", "new tr-TR missing"])

    // ── The approval matcher against the brain's own answers (apps/brain/fixtures/voice-approval-cases.json) ──
    // Generated from the brain's isApprovalCommand (pnpm --filter brain approval:cases). Never skipped: no file is a failure.
    switch loadApprovalCases(repoRoot: resolveRepoRoot(envFile: ProcessInfo.processInfo.environment["ASSISTANT_ENV_FILE"].map { URL(fileURLWithPath: $0) }, app: Bundle.main.bundleURL)) {
    case .failure(let problem):
        check("approval cases: \(problem)", false)
    case .success(let cases):
        let mismatches = cases.filter { looksLikeApproval($0.input) != $0.expected }
        for miss in mismatches.prefix(5) {
            let escaped = miss.input.unicodeScalars.map { $0.isASCII && $0.value >= 0x20 ? String($0) : String(format: "\\u{%04X}", $0.value) }.joined()
            print("approval case mismatch: \"\(escaped)\" brain \(miss.expected), helper \(!miss.expected)")
        }
        check("approval cases: looksLikeApproval agrees with the brain on all \(cases.count) cases (\(mismatches.count) differ)", mismatches.isEmpty && cases.count > 2000)
    }

    for name in failures { print("FAILED  \(name)") }
    print(failures.isEmpty ? "self-test: all checks passed" : "self-test: \(failures.count) failed")
    return failures.isEmpty
}
