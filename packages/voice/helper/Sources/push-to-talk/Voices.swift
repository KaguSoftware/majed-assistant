import Foundation

/// The voice chosen for each language: VOICE_EN, VOICE_AR and VOICE_TR, the same settings the brain reads for the phone.
/// A value is a voice name ("Jamie"), a name with its quality ("Jamie (Premium)") or a full identifier.
let defaultVoiceNames: [String: String] = ["en": "Jamie", "ar": "Majed", "tr": "Yelda"]
/// Spoken instead when the chosen voice is not installed at all.
let fallbackVoiceNames: [String: String] = ["en": "Samantha", "ar": "Majed", "tr": "Yelda"]
let voiceLocales: [String: String] = ["en": "en-US", "ar": "ar-001", "tr": "tr-TR"]

/// An installed voice, reduced to what choosing needs. Quality: 1 compact, 2 enhanced, 3 premium
/// (AVSpeechSynthesisVoiceQuality's raw values).
struct VoiceCandidate: Equatable {
    var identifier: String
    var name: String
    var quality: Int
}

/// "Jamie (Premium)" and "Jamie" are both the voice Jamie.
func baseVoiceName(_ name: String) -> String {
    var base = name.trimmingCharacters(in: .whitespaces)
    for suffix in [" (premium)", " (enhanced)"] where base.lowercased().hasSuffix(suffix) {
        base = String(base.dropLast(suffix.count))
    }
    return base
}

/// The voice to use: an exact identifier if one was given, otherwise the best quality of the voice with that name
/// (Premium, then Enhanced, then compact). Nil when it is not installed. The display name alone is never trusted
/// for quality: the quality comes from the voice itself.
func pickVoice(_ candidates: [VoiceCandidate], wanted: String) -> VoiceCandidate? {
    if let exact = candidates.first(where: { $0.identifier.lowercased() == wanted.lowercased() }) { return exact }
    let base = baseVoiceName(wanted).lowercased()
    return candidates.filter { baseVoiceName($0.name).lowercased() == base }.max { $0.quality < $1.quality }
}

/// The wanted voice, else the language's fallback voice, else nil (the caller then uses the system voice for the language).
func chooseVoice(_ candidates: [VoiceCandidate], language: String, names: [String: String]) -> VoiceCandidate? {
    let wanted = names[language] ?? defaultVoiceNames[language] ?? defaultVoiceNames["en"]!
    return pickVoice(candidates, wanted: wanted) ?? pickVoice(candidates, wanted: fallbackVoiceNames[language] ?? fallbackVoiceNames["en"]!)
}

// ── Recognition choice ──────────────────────────────────────────────────────

/// What Apple's recogniser heard, in one language.
struct Heard: Equatable {
    var text: String
    /// 0...1, the mean over the words. 0 when the recogniser gave none (a partial result), which is never used.
    var confidence: Float
    var locale: String
    /// A final result, not a partial one that the recogniser may still change.
    var isFinal: Bool
    /// The confidence of each word, in order, for the English-only check.
    var words: [Float]
}

/// VOICE_APPLE_MODE. `all`: Apple's recognisers run only when English, Arabic and Turkish all work on-device, and the
/// most confident language wins. `english`: only the English recogniser runs, and its answer is used only when it is
/// trustworthy (`trustedEnglish`); anything else goes to Whisper.
enum AppleMode: String {
    case all, english
    static func parse(_ text: String?) -> AppleMode { AppleMode(rawValue: (text ?? "").lowercased()) ?? .all }
}

/// English-only mode is stricter than `all` (0.45) because there is no other language to outvote a misreading:
/// Arabic or Turkish speech heard by the English recogniser has to fall below the bar and go to Whisper.
/// 0.8 is an unmeasured starting point, not a known property of Apple's recogniser: it has not been checked
/// against real Arabic or Turkish speech. Raise VOICE_APPLE_MIN_CONFIDENCE if such speech is ever taken as English.
let defaultEnglishConfidence: Float = 0.8
/// The setting only accepts this range, so a typo such as 0.075 cannot nearly switch the check off.
let acceptedEnglishConfidence: ClosedRange<Float> = 0.5...1
/// In English-only mode every word must reach this, and a result needs at least this many words: a short misread
/// ("sugar on yeah" for a Turkish phrase) can have a passing average while one word is clearly a guess.
let minimumWordConfidence: Float = 0.5
let minimumEnglishWords = 3

/// VOICE_APPLE_MIN_CONFIDENCE: a number from 0.5 to 1, otherwise the default.
func parseAppleConfidence(_ text: String?) -> Float {
    guard let text, let value = Float(text), acceptedEnglishConfidence.contains(value) else { return defaultEnglishConfidence }
    return value
}

/// Why a VOICE_APPLE_MIN_CONFIDENCE value was not used, or nil when it is unset or fine.
func appleConfidenceProblem(_ text: String?) -> String? {
    guard let text, !text.isEmpty else { return nil }
    if let value = Float(text), acceptedEnglishConfidence.contains(value) { return nil }
    return "VOICE_APPLE_MIN_CONFIDENCE \"\(text)\" is not a number from 0.5 to 1; using \(defaultEnglishConfidence)"
}

/// The English recogniser's result when it can be trusted: en-US, a final result, at least 3 words, every word at
/// least 0.5, and an average that is above zero (partial results report zero) and at or above the minimum.
/// Otherwise nil, and the audio goes to Whisper.
func trustedEnglish(_ candidates: [Heard], minimum: Float = defaultEnglishConfidence) -> Heard? {
    candidates.first { heard in
        heard.locale == "en-US" && heard.isFinal && heard.confidence > 0 && heard.confidence >= minimum
            && !heard.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && heard.words.count >= minimumEnglishWords && (heard.words.min() ?? 0) >= minimumWordConfidence
    }
}

/// What Apple's recognisers' results become, by mode.
func chooseApple(_ candidates: [Heard], mode: AppleMode, minimum: Float = defaultEnglishConfidence) -> Heard? {
    switch mode {
    case .all: return chooseTranscript(candidates)
    case .english: return trustedEnglish(candidates, minimum: minimum)
    }
}

/// The engine name in the timing report: which recogniser answered.
func engineName(apple: Bool, mode: AppleMode) -> String { apple ? (mode == .english ? "apple_english" : "apple") : "whisper" }

/// Below this, the recogniser is guessing (wrong language, noise) and Whisper is asked instead.
let minimumConfidence: Float = 0.45

/// The best of the recognisers that ran side by side (English, Arabic, Turkish), or nil when none is usable,
/// which sends the question to Whisper. The language that fits the speech scores highest.
func chooseTranscript(_ candidates: [Heard], minimum: Float = minimumConfidence) -> Heard? {
    let usable = candidates.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    // Ties go to the longer text, then the locale name, so the winner never depends on which recogniser answered first.
    let ranked = usable.sorted { a, b in
        if a.confidence != b.confidence { return a.confidence > b.confidence }
        if a.text.count != b.text.count { return a.text.count > b.text.count }
        return a.locale < b.locale
    }
    guard let best = ranked.first, best.confidence >= minimum else { return nil }
    return best
}

/// Step timings for one question, in milliseconds. Names and numbers only: nothing that was said is ever in here.
struct StepLog {
    private(set) var steps: [(name: String, ms: Int)] = []
    mutating func add(_ name: String, seconds: TimeInterval) { steps.append((name, max(0, Int((seconds * 1000).rounded())))) }
    var line: String { steps.map { "\($0.name) \($0.ms)ms" }.joined(separator: ", ") }
    var json: [String: Int] { Dictionary(steps.map { ($0.name, $0.ms) }, uniquingKeysWith: { $1 }) }
}

/// Which recogniser to use first. VOICE_RECOGNITION=whisper skips Apple's.
enum Recognition: String {
    case apple, whisper
    static func parse(_ text: String?) -> Recognition { Recognition(rawValue: (text ?? "").lowercased()) ?? .apple }
}

/// Times one question from the recogniser to the first spoken sentence. Reported once, to the log and the brain.
final class TurnTimer {
    private(set) var log: StepLog
    let engine: String
    private var chatSent: TimeInterval?
    private var firstToken: TimeInterval?
    private(set) var reported = false

    init(log: StepLog, engine: String) {
        self.log = log
        self.engine = engine
    }

    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    func chatStarted() { chatSent = now }

    /// The brain's first piece of the answer arrived.
    func token() {
        guard firstToken == nil, let sent = chatSent else { return }
        firstToken = now
        log.add("brain_first_token", seconds: now - sent)
    }

    /// The first sentence started being spoken. Returns the finished log, once.
    func sentence() -> StepLog? {
        guard !reported, let first = firstToken else { return nil }
        reported = true
        log.add("speech_first", seconds: now - first)
        return log
    }

    /// The turn ended without a sentence being spoken (an error, or nothing to say). Returns what was timed, once.
    func ended() -> StepLog? {
        guard !reported else { return nil }
        reported = true
        return log
    }
}
