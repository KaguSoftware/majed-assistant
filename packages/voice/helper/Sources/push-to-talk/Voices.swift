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

/// One recognised word or group of words: when it starts and ends in the recording, and how sure the recogniser is.
struct Part: Equatable {
    var text: String
    var start: TimeInterval
    var end: TimeInterval
    var confidence: Float
}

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
    /// The recognised words with their timing and confidence, in order. Used to cut the wake phrase off a wake question.
    var parts: [Part] = []
}

// ── The hotkey's rule ───────────────────────────────────────────────────────

/// Below this average word confidence a hotkey result is still used, but the panel marks it "not sure" and offers
/// to correct it. It never decides whether the text is used: only the wake phrase has a confidence rule.
let unsureConfidence: Float = 0.5

/// What a hotkey press's text becomes. Only one person holds the key, so nothing they said is thrown away: on 15 Dec
/// the old English rule (3 words or more, an average of 0.5) deleted "push it", "offload" and "open PRs", and
/// jargon, which scores low, most of all. Only empty text asks again.
enum HotkeyOutcome: Equatable {
    /// Nothing was heard (no result, or only spaces): asked to say it again.
    case askAgain
    /// The text is used. `unsure`: a low average or a result that was never finalised, shown so it can be corrected.
    case use(String, unsure: Bool)
}

func hotkeyOutcome(_ heard: Heard?, unsureBelow: Float = unsureConfidence) -> HotkeyOutcome {
    guard let heard else { return .askAgain }
    let text = heard.text.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { return .askAgain }
    return .use(text, unsure: !heard.isFinal || heard.confidence < unsureBelow)
}

/// The outcome in the log's words: "used", "used, not sure" or "empty". Never the text.
func hotkeyVerdict(_ outcome: HotkeyOutcome) -> String {
    switch outcome {
    case .askAgain: return "empty, asked to say it again"
    case .use(_, let unsure): return unsure ? "used, not sure" : "used"
    }
}

/// One line about one hotkey result for the log: locale, words, average and lowest confidence, and the outcome.
func describeHotkeyResult(_ heard: Heard?) -> String {
    let verdict = hotkeyVerdict(hotkeyOutcome(heard))
    guard let heard else { return "no result: \(verdict)" }
    return "\(heard.locale) \(heard.isFinal ? "final" : "partial"), \(heard.words.count) words, average \(rounded(heard.confidence)), lowest \(rounded(heard.words.min() ?? 0)): \(verdict)"
}

/// Whether the hotkey's second try (the whole recording) runs after listening live. It runs when nothing came live,
/// and when the older engine ran out of time with only a partial result (the Arabic and Turkish keys use it until
/// their new-engine model is in). The new engine's results are complete once it answers, even when `.shortForm`
/// leaves them unfinalised, so they never need it.
func needsWholeRecording(_ live: Heard?, engine: HotkeyEngine) -> Bool {
    guard let live, !live.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return true }
    return engine == .old && !live.isFinal
}

/// What the hotkey acts on after the second try: the whole recording's text, or the live partial if that came back
/// empty.
func pickHotkeyHeard(live: Heard?, whole: Heard?) -> Heard? {
    if let whole, !whole.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return whole }
    return live
}

/// How sure the recogniser was of a question: carried to the one place the helper sends a question
/// (`PushToTalk.answer`) and sent to the brain as the `recognition` field (`recognitionField`).
struct QuestionCertainty: Equatable {
    var unsure: Bool
    /// The mean word confidence, 0 to 1.
    var average: Float
    var words: Int
    /// He was already speaking in the first 150 ms (the start may be cut off). For the helper's own decision only:
    /// never in the JSON, since the brain's `recognition` object is strict.
    var clippedStart: Bool

    init(unsure: Bool, average: Float, words: Int, clippedStart: Bool = false) {
        self.unsure = unsure
        self.average = average
        self.words = words
        self.clippedStart = clippedStart
    }

    /// From a hotkey result and its outcome.
    init(_ heard: Heard?, outcome: HotkeyOutcome, clippedStart: Bool = false) {
        var doubt = false
        if case .use(_, let unsure) = outcome { doubt = unsure }
        self.init(unsure: doubt, average: heard?.confidence ?? 0, words: heard?.words.count ?? 0, clippedStart: clippedStart)
    }

    /// A typed or corrected question: sure, its own words.
    static func typed(_ text: String) -> QuestionCertainty {
        QuestionCertainty(unsure: false, average: 1, words: text.split(whereSeparator: { $0.isWhitespace }).count)
    }

    /// A wake question, from what the wake path already has: the result its rule chose and the question's words.
    /// The wake rule has already refused anything unclear, so it is never unsure here. No wake rule changes.
    static func wake(best: Heard?, question: String) -> QuestionCertainty {
        QuestionCertainty(unsure: false, average: best?.confidence ?? 0, words: question.split(whereSeparator: { $0.isWhitespace }).count)
    }
}

/// The `recognition` field of the `/v1/chat` body: `{"unsure": Bool, "average": 0...1, "words": Int}`. The average is
/// kept between 0 and 1 and rounded DOWN to 3 decimals, so 0.4996 goes out as 0.499 and never passes the brain's
/// `< 0.5` check as 0.500. `clippedStart` is not sent.
func recognitionField(_ certainty: QuestionCertainty) -> [String: Any] {
    // No number at all (NaN) is never sure: 0 and unsure.
    let known = certainty.average.isFinite
    // From the Float's shortest decimal form ("0.9", not 0.89999997...), then cut to 3 decimals. A decimal, so the
    // JSON says 0.812 and not 0.81200000000000006.
    let clamped = known ? max(0, min(1, certainty.average)) : 0
    let down = NSDecimalNumberHandler(roundingMode: .down, scale: 3, raiseOnExactness: false, raiseOnOverflow: false, raiseOnUnderflow: false, raiseOnDivideByZero: false)
    let average = NSDecimalNumber(string: "\(clamped)", locale: Locale(identifier: "en_US_POSIX")).rounding(accordingToBehavior: down)
    return ["unsure": certainty.unsure || !known, "average": average, "words": max(0, certainty.words)]
}

/// The `/v1/chat` body. `recognition` is set for every hotkey, wake and corrected question; nil (`--ask`) leaves it
/// out, as on `main`.
func chatBody(message: String, conversationId: String?, voice: String?, certainty: QuestionCertainty?) -> [String: Any] {
    var body: [String: Any] = ["message": message]
    if let conversationId { body["conversationId"] = conversationId }
    if let voice { body["voice"] = voice }
    if let certainty { body["recognition"] = recognitionField(certainty) }
    return body
}

// ── Spoken approval, as the brain matches it ────────────────────────────────
// A copy of `isApprovalCommand` in apps/brain/src/voice-approval.ts (main, 15 Dec): the same words, lead words,
// anchoring, punctuation, 60-character limit and case-insensitivity. JavaScript's `\s` and `trim()` are not ICU's:
// they include U+FEFF and leave out U+0085, so `jsSpace` spells JavaScript's set out. It is kept in step BY HAND: when the brain's
// lists change, change these too (the self-checks hold the brain's own test table).

/// Words that mean "send it" (the brain's YES).
let approvalWords = #"(?:approved?|confirm(?:ed)?|go ahead|do it|send it|send|onaylıyorum|onayla|onaylandı|onaylı|gönder|موافق|ارسل|أرسل|ابعت|ابعث|ابعتها|ارسلها)"#
/// Leading filler that may come before the approval word, never on its own (the brain's LEAD).
let approvalLeadWords = #"(?:yes|yeah|yep|ok(?:ay)?|sure|please|bro|man|then|now|evet|tamam|ايوه|نعم|تمام|yalla|يلا)"#
/// Words that may follow the approval word, besides another approval or lead word (the brain's APPROVAL_TAIL). As a
/// group of its own inside the alternation it matches exactly what the inline words did.
let approvalTailWords = #"(?:it|that|this|the message|now|please)"#
/// JavaScript's `\s`: tab, vertical tab, form feed, U+FEFF, every space separator, and the line terminators.
private let jsSpace = #"\t\x{0B}\f\x{FEFF}\p{Zs}\n\r\x{2028}\x{2029}"#
/// The same set for trimming, as JavaScript's `trim()`.
private let jsTrimSet: CharacterSet = {
    // Every space separator (Zs: space, no-break space, U+1680, U+2000 to U+200A, U+202F, U+205F, U+3000), plus these.
    var set = CharacterSet(charactersIn: "\t\u{0B}\u{0C}\u{FEFF}\n\r\u{2028}\u{2029}")
    for value: UInt32 in [0x20, 0xA0, 0x1680, 0x202F, 0x205F, 0x3000] + Array(0x2000...0x200A) { set.insert(Unicode.Scalar(value)!) }
    return set
}()
private let approvalPattern = try! NSRegularExpression(
    pattern: #"^(?:\#(approvalLeadWords)[\#(jsSpace),.!]+)*\#(approvalWords)(?:[\#(jsSpace),.!]+(?:\#(approvalWords)|\#(approvalLeadWords)|\#(approvalTailWords)))*[\#(jsSpace).!]*$"#,
    options: [.caseInsensitive])

/// True when the brain would take this text as a spoken approval.
func looksLikeApproval(_ message: String) -> Bool {
    let text = message.trimmingCharacters(in: jsTrimSet)
    // JavaScript's length counts UTF-16 units.
    guard !text.isEmpty, text.utf16.count <= 60 else { return false }
    return approvalPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

/// The brain's own answers for the approval matcher: apps/brain/fixtures/voice-approval-cases.json, written by
/// `pnpm --filter brain approval:cases` from isApprovalCommand. The self-test checks `looksLikeApproval` against every one.
func loadApprovalCases(repoRoot: URL?) -> Result<[(input: String, expected: Bool)], ApprovalCasesProblem> {
    guard let repoRoot else { return .failure(ApprovalCasesProblem("no repo root found, so apps/brain/fixtures/voice-approval-cases.json cannot be read")) }
    let url = repoRoot.appendingPathComponent("apps/brain/fixtures/voice-approval-cases.json")
    guard let data = try? Data(contentsOf: url) else { return .failure(ApprovalCasesProblem("\(url.path) is missing; run: pnpm --filter brain approval:cases")) }
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["version"] as? Int == 1,
          let raw = object["cases"] as? [[Any]]
    else { return .failure(ApprovalCasesProblem("\(url.path) is not a version 1 cases file")) }
    var cases: [(input: String, expected: Bool)] = []
    for entry in raw {
        guard entry.count == 2, let input = entry[0] as? String, let expected = entry[1] as? Bool else {
            return .failure(ApprovalCasesProblem("\(url.path) has a case that is not [string, boolean]"))
        }
        cases.append((input, expected))
    }
    return .success(cases)
}

struct ApprovalCasesProblem: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

/// True when a hotkey result must be held back: the recogniser was not sure of it, and it would approve a draft.
/// A clipped "don't send it" heard as "send it" must never approve anything.
func holdsBackApproval(_ outcome: HotkeyOutcome) -> Bool {
    guard case .use(let text, let unsure) = outcome, unsure else { return false }
    return looksLikeApproval(text)
}

/// What the panel shows and the helper says when an unsure approval is held back, in the key's language.
func heldApprovalLines(_ language: DictationLanguage, heard: String) -> (title: String, detail: String, spoken: String) {
    switch language {
    case .en:
        return ("Not sure I heard your approval",
                "I heard \"\(heard)\", but not clearly. Nothing was approved. Hold the key and say it again clearly.",
                "I'm not sure I heard your approval. Say it again clearly.")
    case .tr:
        return ("Onayını duyduğumdan emin değilim",
                "\"\(heard)\" duydum ama net değildi. Hiçbir şey onaylanmadı. Tuşu basılı tut ve tekrar net söyle.",
                "Onayını duyduğumdan emin değilim. Lütfen tekrar net söyle.")
    case .ar:
        return ("لست متأكدًا من أنني سمعت موافقتك",
                "سمعت \"\(heard)\"، لكن ليس بوضوح. لم تتم الموافقة على أي شيء. اضغط على المفتاح باستمرار وقلها مرة أخرى بوضوح.",
                "لست متأكدًا من أنني سمعت موافقتك. قلها مرة أخرى بوضوح.")
    }
}

/// A hotkey press or release while a recording runs.
enum HotkeyEvent { case press, release }

/// What a key event does to the running recording.
enum RecordingEventAction: Equatable {
    case ignore
    /// End it and ask the question.
    case send
    /// End it and throw it away: a question cut short by a second key must not go out.
    case discard
}

/// The panel's line when another language key stopped a question.
let stoppedByAnotherKey = "Stopped. Hold one key and ask again."

/// Its own key's release always ends and sends it. Within the first second every other event is ignored, so brushing
/// a second key while starting does not cut the question off. After that, a lost key-up ends and sends it (any
/// release, as on `main`, or its own key pressed again), and a stuck recording cannot hold the microphone until the
/// 115 s limit; another language key pressed mid-question stops it and sends nothing.
func hotkeyEventAction(_ event: HotkeyEvent, key: DictationLanguage, recording: DictationLanguage, heldFor: TimeInterval) -> RecordingEventAction {
    if event == .release && key == recording { return .send }
    guard heldFor > 1 else { return .ignore }
    if event == .press && key != recording { return .discard }
    return .send
}

/// Why an approval was held back.
enum HeldReason: Equatable {
    /// The recogniser was not sure of it.
    case unsure
    /// He was already speaking in the first 150 ms: the start ("don't") may be cut off.
    case clippedStart
    /// The start could not be measured, so a clipped start cannot be ruled out.
    case onsetUnknown
}

/// What a finished hotkey press does once its recognition is in.
enum FinishedPress: Equatable {
    /// Nothing at all: no panel, no speech, no menu change, nothing sent.
    case nothing
    case askAgain
    case holdBack(String, HeldReason)
    case send(String, unsure: Bool)
}

/// Only a press that is still the current one acts. A cancelled press, or one a newer press replaced (its slow
/// whole-recording pass finished while the next question was being recorded), does nothing at all: a held-back
/// notice spoken then would land on the new recording. An approval is held back when the recogniser was unsure of it,
/// or, whatever its confidence, when the start was clipped. Ordinary questions are sent either way.
/// An unknown onset fails closed: the approval is held back too.
func finishedPressAction(_ outcome: HotkeyOutcome, onset: OnsetState, cancelled: Bool, superseded: Bool) -> FinishedPress {
    if cancelled || superseded { return .nothing }
    switch outcome {
    case .askAgain: return .askAgain
    case .use(let text, let unsure):
        if holdsBackApproval(outcome) { return .holdBack(text, .unsure) }
        if looksLikeApproval(text) {
            if onset == .speech { return .holdBack(text, .clippedStart) }
            if onset == .unknown { return .holdBack(text, .onsetUnknown) }
        }
        return .send(text, unsure: unsure)
    }
}

/// The log code for a held-back approval.
func heldLogCode(_ reason: HeldReason) -> String {
    switch reason {
    case .unsure: return "held: unsure approval"
    case .clippedStart: return "held: clipped start"
    case .onsetUnknown: return "held: onset unknown"
    }
}

/// The panel's words when a language key has no recogniser on this Mac, or nil when it has one.
func missingLanguagePanel(_ language: DictationLanguage, engine: HotkeyEngine, downloading: Bool, key: String) -> (title: String, detail: String)? {
    guard engine == .missing else { return nil }
    let title = "\(language.name) speech recognition is not on this Mac yet"
    if downloading { return (title, "Its model is downloading now. Try \(key) again in a minute or two.") }
    return (title, "Add \(language.name) under System Settings > Keyboard > Dictation, then try \(key) again.")
}

/// The engine name in the timing report. The brain accepts only "apple", "apple_english" and "whisper"
/// (packages/voice/src/timing.ts), so the English key reports "apple_english" and the Arabic and Turkish keys "apple".
func hotkeyEngineName(_ language: DictationLanguage) -> String { language == .en ? "apple_english" : "apple" }

// ── The wake question's rules ───────────────────────────────────────────────
// Everything from here to `chooseTranscript` decides only wake-phrase questions now (`wakeQuestion`, `--ask` no
// longer). Anyone in the room can say the wake phrase, so its rules stay as they were; the hotkey uses `hotkeyOutcome`.

/// VOICE_APPLE_MODE, read for the wake phrase only. `all`: Apple's recognisers run only when English, Arabic and
/// Turkish all work on-device, and the most confident language wins. `english`: only the English recogniser runs, and
/// its answer is used only when it is trustworthy (`trustedEnglish`); anything else is not used and it asks again.
/// The hotkey ignores it: each language has its own key (`DictationLanguage`).
enum AppleMode: String {
    case all, english
    static func parse(_ text: String?) -> AppleMode { AppleMode(rawValue: (text ?? "").lowercased()) ?? .all }
}

/// English-only mode needs the words' average confidence to reach this, since there is no other language to outvote
/// a misreading. Measured on 11 Dec: English, even through a headset-quality line and with a Turkish accent, averaged
/// 0.64 to 0.88; Turkish and Arabic speech heard by the English recogniser averaged 0.13 to 0.25. The old bar of 0.8,
/// plus every word at 0.5, asked again for most of Majed's real questions (they averaged 0.57 to 0.69). Raise
/// VOICE_APPLE_MIN_CONFIDENCE if Turkish or Arabic is ever taken as English.
let defaultEnglishConfidence: Float = 0.5
/// The setting only accepts this range, so a typo such as 0.075 cannot nearly switch the check off.
let acceptedEnglishConfidence: ClosedRange<Float> = 0.5...1
/// A result needs at least this many words in English-only mode.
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

/// A long message is held to a looser bar. With every word at 0.5 or more, one mumbled word threw away a whole
/// message: on 11 Dec a 24-second, 55-word question averaged 0.48 with one word at 0.03, and was asked again. The
/// strict rule is for short phrases, where a misread of Turkish or Arabic ("sugar on yeah") hides in a few words.
let longMessageWords = 12
let longMessageConfidence: Float = 0.4
/// At least this share of a long message's words must carry a score; an utterance Apple never scored counts as 0.
let longMessageScoredShare: Float = 0.5

/// The English recogniser's result when it can be trusted (`englishVerdict` says "used"). Otherwise nil, and you are
/// asked to say it again.
func trustedEnglish(_ candidates: [Heard], minimum: Float = defaultEnglishConfidence) -> Heard? {
    candidates.first { englishVerdict($0, minimum: minimum) == "used" }
}

/// The English-only rule, with the reason when it says no. Every result: en-US, final, not empty, at least 3 words,
/// at least half of them scored. Short (under 12 words): the scored words average at least the minimum (0.5 unless
/// set). Long: they average at least 0.4. No single word decides: one mumbled word used to throw a whole question away.
func englishVerdict(_ heard: Heard, minimum: Float = defaultEnglishConfidence) -> String {
    if heard.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "empty" }
    if heard.locale != "en-US" { return "not en-US" }
    if !heard.isFinal { return "not final" }
    if heard.words.count < minimumEnglishWords { return "\(heard.words.count) words, needs \(minimumEnglishWords)" }
    let scored = heard.words.filter { $0 > 0 }
    if scored.isEmpty || heard.confidence <= 0 { return "every word scored 0" }
    let share = Float(scored.count) / Float(heard.words.count)
    if share < longMessageScoredShare { return "only \(Int(share * 100))% of words scored, needs \(Int(longMessageScoredShare * 100))%" }
    let average = scored.reduce(0, +) / Float(scored.count)
    if heard.words.count >= longMessageWords {
        if average < longMessageConfidence { return "long message: average \(rounded(average)), needs \(rounded(longMessageConfidence))" }
        return "used"
    }
    if average < minimum { return "average \(rounded(average)), needs \(rounded(minimum))" }
    return "used"
}

/// Puts a long question back together. Apple's on-device recogniser treats each pause as the end of an utterance:
/// it sends one scored result for it (real confidences, the words so far) and then starts the next utterance from
/// nothing, so the final result only holds the words after the last pause. Seen on 11 Dec with three sentences: the
/// final result was the third sentence alone. That cut long questions down to their last sentence, and when the last
/// piece was short or weak (or empty, after a pause before letting go) nothing passed and it said "I didn't catch
/// that". It also lost "Hey bro" when a pause followed it. This keeps each finished utterance and joins them.
struct UtteranceJoiner {
    /// Utterances the recogniser has finished with and moved past.
    private(set) var done: [Heard] = []
    /// The current utterance's scored result, kept until the next utterance shows it was the last word on it.
    private var scored: Heard?

    /// Takes the next result and returns the whole question so far.
    mutating func add(_ heard: Heard) -> Heard {
        let empty = heard.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if let previous = scored, !empty, !UtteranceJoiner.sameUtterance(heard, previous) {
            done.append(previous)
            scored = nil
        }
        if !empty && heard.confidence > 0 { scored = heard }
        // An empty last result (a pause before the key was let go) must not throw away the utterance before it.
        let current = empty ? (scored.map { var kept = $0; kept.isFinal = heard.isFinal; return kept } ?? heard) : heard
        return UtteranceJoiner.join(done + [current], isFinal: heard.isFinal, locale: heard.locale)
    }

    /// A revision of the same utterance starts with the same word; the next utterance's timed words start after it ended.
    static func sameUtterance(_ next: Heard, _ previous: Heard) -> Bool {
        if let start = next.parts.first, let end = previous.parts.last, next.confidence > 0, start.start > 0, start.start >= end.end - 0.05 { return false }
        return firstWord(next.text) == firstWord(previous.text)
    }

    private static func firstWord(_ text: String) -> String {
        text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).first.map(String.init) ?? ""
    }

    static func join(_ pieces: [Heard], isFinal: Bool, locale: String) -> Heard {
        let used = pieces.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard used.count > 1 else {
            var only = used.first ?? pieces.last ?? Heard(text: "", confidence: 0, locale: locale, isFinal: isFinal, words: [])
            only.isFinal = isFinal
            return only
        }
        let words = used.flatMap { $0.words }
        // The mean of the scored words. An unscored utterance keeps its zeros in `words`, so the short-message rule
        // (every word at least 0.5) still refuses it, and a long message needs most of its words scored.
        let scored = words.filter { $0 > 0 }
        let confidence = scored.isEmpty ? 0 : scored.reduce(0, +) / Float(scored.count)
        return Heard(text: used.map { $0.text }.joined(separator: " "), confidence: confidence, locale: locale, isFinal: isFinal, words: words, parts: used.flatMap { $0.parts })
    }
}

/// Why one wake-question result was or was not used, in plain words, for the log. Never contains what was said: only
/// counts, confidences and which rule decided. The order matches `trustedEnglish` (English mode) and `chooseTranscript` (all).
func recognitionVerdict(_ heard: Heard?, mode: AppleMode, minimum: Float = defaultEnglishConfidence) -> String {
    guard let heard else { return "no result" }
    if heard.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "empty" }
    if mode == .all {
        return heard.confidence >= minimumConfidence ? "used" : "confidence \(rounded(heard.confidence)) below \(rounded(minimumConfidence))"
    }
    return englishVerdict(heard, minimum: minimum)
}

/// One line about one result for the log: words, average and lowest confidence, final or not, and the verdict.
func describeResult(_ heard: Heard?, mode: AppleMode, minimum: Float = defaultEnglishConfidence) -> String {
    let verdict = recognitionVerdict(heard, mode: mode, minimum: minimum)
    guard let heard else { return verdict }
    return "\(heard.locale) \(heard.isFinal ? "final" : "partial"), \(heard.words.count) words, average \(rounded(heard.confidence)), lowest \(rounded(heard.words.min() ?? 0)): \(verdict)"
}

private func rounded(_ value: Float) -> String { String(format: "%.2f", value) }

/// The loudest moment of a recording in decibels, about -60 for silence and 0 for as loud as it gets. Below
/// `silentMicrophone` nothing was said into the microphone (or it was muted), which the log and the panel say.
let silentMicrophone: Float = -50

/// What Apple's recognisers' results become for a wake question, by mode.
func chooseApple(_ candidates: [Heard], mode: AppleMode, minimum: Float = defaultEnglishConfidence) -> Heard? {
    switch mode {
    case .all: return chooseTranscript(candidates)
    case .english: return trustedEnglish(candidates, minimum: minimum)
    }
}

/// The engine name in the timing report for a wake question: which recogniser answered.
func engineName(mode: AppleMode) -> String { mode == .english ? "apple_english" : "apple" }

/// How long to wait, after the hotkey is let go, for the live recogniser's final result. A fixed two seconds was
/// enough for a short phrase, but a question of two sentences (with three recognisers side by side, as it once ran)
/// often finished later, only partial results were in, and you were asked to say it again. Grows with the recording: two
/// seconds plus 0.4 s per second spoken, at most eight. Whatever is still missing then comes from the whole recording.
func liveWaitSeconds(recordSeconds: TimeInterval) -> TimeInterval {
    min(8, 2 + max(0, recordSeconds) * 0.4)
}

/// Below this, the recogniser is guessing (wrong language, noise) and you are asked to say it again.
let minimumConfidence: Float = 0.45

/// The best of the recognisers that ran side by side (English, Arabic, Turkish), or nil when none is usable,
/// which asks you to say it again. The language that fits the speech scores highest.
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


// ── The wake question, from Apple's results only ────────────────────────────

/// What a wake-started recording turned into.
enum WakeQuestion: Equatable {
    /// The words after the phrase. Empty when only the phrase was said.
    case question(String)
    /// Apple's English result does not have the phrase, so what woke it may be someone else: nothing is sent.
    case noPhrase
    /// The phrase was there but a word of it, or the question, was not recognised confidently enough: nothing is sent.
    case unclear
}

/// The positions in `heard.parts` that hold the wake phrase, or nil.
func phraseParts(in heard: Heard, phrase: String) -> Range<Int>? {
    let groups = heard.parts.map { wakeWords($0.text) }
    guard let index = wakePhraseIndex(groups.flatMap { $0 }, phrase: phrase) else { return nil }
    let last = index + wakeWords(phrase).count - 1
    var seen = 0
    var first: Int?
    for (position, group) in groups.enumerated() {
        let span = seen..<(seen + group.count)
        if first == nil, span.contains(index) { first = position }
        if let first, span.contains(last) { return first..<(position + 1) }
        seen += group.count
    }
    return nil
}

/// The question after the wake phrase in a wake-started recording, using only Apple's on-device results.
/// The phrase is English, so it is looked for in the en-US result, and every word of it must reach `minimum`.
/// The question comes from the recogniser that fits the speech best (`chooseApple`); when that is not English, the
/// phrase is cut off by time, at the end of the English phrase. Nothing here asks any other engine.
func wakeQuestion(from candidates: [Heard], mode: AppleMode, phrase: String, minimum: Float) -> WakeQuestion {
    guard let english = candidates.first(where: { $0.locale == "en-US" && $0.isFinal }),
          let range = phraseParts(in: english, phrase: phrase)
    else { return .noPhrase }
    guard (english.parts[range].map(\.confidence).min() ?? 0) >= minimum else { return .unclear }
    guard let best = chooseApple(candidates, mode: mode, minimum: minimum) else { return .unclear }
    let after: [Part]
    if best.locale == "en-US" {
        after = Array(english.parts[range.upperBound...])
    } else {
        let phraseEnd = english.parts[range].map(\.end).max() ?? 0
        after = best.parts.filter { $0.start >= phraseEnd - 0.05 }
    }
    return .question(after.map(\.text).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines))
}
