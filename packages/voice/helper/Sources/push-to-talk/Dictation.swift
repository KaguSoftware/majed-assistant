import AVFoundation
import Foundation
import OSLog
import Speech

/// The helper's recognition log, readable in Console (filter on subsystem com.majed.assistant.push-to-talk) or with
/// `log show --predicate 'subsystem == "com.majed.assistant.push-to-talk"'`. Counts, confidences, error codes and
/// loudness only, marked public so they are not hidden as <private>; what was said is never logged.
let recognitionLog = Logger(subsystem: "com.majed.assistant.push-to-talk", category: "recognition")

/// Apple's on-device speech recognition for questions. Every request requires on-device recognition, so audio
/// never goes to Apple's servers; a language that cannot be recognised on this Mac is simply left out.
/// The hotkey runs one language per key (`DictationLanguage`). Wake questions keep VOICE_APPLE_MODE: in `all`,
/// English, Arabic and Turkish are recognised side by side and the language that fits the speech wins
/// (`chooseTranscript`); with `english` only the English recogniser runs and its result must pass `trustedEnglish`.
let dictationLocales = DictationLanguage.allCases.map(\.locale)

/// The languages that have no on-device recogniser on this Mac, for the doctor and for the choice below.
func missingOnDeviceLocales() -> [String] {
    dictationLocales.filter { identifier in
        guard let recogniser = RecogniserPool.shared.recogniser(identifier) else { return true }
        return onDeviceProblem(available: recogniser.isAvailable, onDevice: recogniser.supportsOnDeviceRecognition) != nil
    }
}

/// One recogniser per language for the life of the app. Every press used to make six new ones (three to check which
/// languages work, three to listen), and after a couple of questions new recognition tasks stopped giving results.
/// `reset()` drops them after a question where every recogniser failed, so the next press starts fresh.
final class RecogniserPool: @unchecked Sendable {
    static let shared = RecogniserPool()
    private let lock = NSLock()
    private var made: [String: SFSpeechRecognizer] = [:]

    func recogniser(_ identifier: String) -> SFSpeechRecognizer? {
        lock.lock(); defer { lock.unlock() }
        if let existing = made[identifier] { return existing }
        guard let fresh = SFSpeechRecognizer(locale: Locale(identifier: identifier)) else { return nil }
        made[identifier] = fresh
        return fresh
    }

    func reset() {
        lock.lock(); defer { lock.unlock() }
        made.removeAll()
    }
}

/// A recognition error, by domain and code only: what was said is never logged.
func logRecognitionError(_ error: Error, where place: String, locale: String) {
    let ns = error as NSError
    recognitionLog.error("speech recognition failed (\(place, privacy: .public), \(locale, privacy: .public)): \(ns.domain, privacy: .public) \(ns.code, privacy: .public)")
}

/// The loudest moment of one buffer in decibels (-60 for silence, 0 for full scale).
func peakDecibels(_ buffer: AVAudioPCMBuffer) -> Float {
    guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return -60 }
    var peak: Float = 0
    let samples = data[0]
    for i in 0..<Int(buffer.frameLength) { peak = max(peak, abs(samples[i])) }
    return max(-60, 20 * log10(max(peak, 0.000_001)))
}

// ── The start of a recording: was he already speaking? ──────────────────────
// A clipped "don't send it" comes back as a confident "Send it". If speech is already loud in the first 150 ms of
// the recording, the start was cut off, and an approval-looking result is held back (Majed's call, 15 Dec).

/// One stretch of audio at the start of a recording: when it starts (seconds from the tap's first sample), how long it
/// is, and its peak level in dBFS (-60 for silence).
typealias OnsetLevel = (start: TimeInterval, duration: TimeInterval, decibels: Float)

/// The length of the window at the start of a recording that is checked for speech.
let onsetWindow: TimeInterval = 0.15

/// True when any slice that overlaps the first `window` seconds reaches `threshold` dBFS. No slices: false.
func speechAtStart(_ levels: [OnsetLevel], window: TimeInterval = onsetWindow, threshold: Float) -> Bool {
    levels.contains { $0.start < window && $0.start + $0.duration > 0 && $0.decibels >= threshold }
}

/// The loudest slice in the window, for the log. Nil when there were no slices.
func onsetPeak(_ levels: [OnsetLevel], window: TimeInterval = onsetWindow) -> Float? {
    levels.filter { $0.start < window && $0.start + $0.duration > 0 }.map(\.decibels).max()
}

/// Splits samples into slices of `slice` seconds (10 ms; a 2048-frame buffer is 43 ms at 48 kHz), each with its peak level.
func onsetSlices(_ samples: [Float], sampleRate: Double, startingAt start: TimeInterval, slice: TimeInterval = 0.01) -> [OnsetLevel] {
    guard sampleRate > 0, !samples.isEmpty else { return [] }
    let size = max(1, Int((sampleRate * slice).rounded()))
    return stride(from: 0, to: samples.count, by: size).map { from in
        let to = min(samples.count, from + size)
        let peak = samples[from..<to].reduce(Float(0)) { max($0, abs($1)) }
        return (start + Double(from) / sampleRate, Double(to - from) / sampleRate, max(-60, 20 * log10(max(peak, 0.000_001))))
    }
}

/// What the start of a press says. Unknown fails closed: an approval is held back.
enum OnsetState: Equatable, CustomStringConvertible {
    /// Quiet in the first 150 ms.
    case clear
    /// Speech in the first 150 ms: the start may be cut off.
    case speech
    /// Not measured: no live tap, a press shorter than the window, more than a second of exact zeros, or the Tink
    /// had to play before the window was captured.
    case unknown

    var description: String {
        switch self {
        case .clear: return "no"
        case .speech: return "yes"
        case .unknown: return "unknown"
        }
    }
}

/// What an `OnsetMeter` captured.
struct OnsetReading {
    var levels: [OnsetLevel]
    /// The whole window was captured after the first non-zero sample.
    var windowFull: Bool
    /// Given up (over a second of exact zeros) or marked unknown (the Tink had to play first).
    var unknown: Bool
    /// Exact-zero frames before the first non-zero sample (voice-processing warm-up), in seconds.
    var leadingZeroSeconds: TimeInterval
    /// Some non-zero audio arrived.
    var hasAudio: Bool
}

/// The start of a press: speech, clear, or unknown. VOICE_ONSET_CHECK=off always gives clear.
func onsetState(_ reading: OnsetReading?, settings: Settings) -> OnsetState {
    guard settings.onsetCheck else { return .clear }
    guard let reading, !reading.unknown, reading.windowFull else { return .unknown }
    return speechAtStart(reading.levels, threshold: settings.onsetDB) ? .speech : .clear
}

/// The log's onset line for a press: "onset peak -41.2 dB, leading zeros 12 ms, speech at start: no". Numbers only.
func describeOnset(_ reading: OnsetReading?, settings: Settings) -> String {
    let state = onsetState(reading, settings: settings)
    let check = settings.onsetCheck ? "" : " (check off)"
    guard let reading else { return "onset unknown (no live tap), speech at start: \(state)\(check)" }
    let zeros = "leading zeros \(Int((reading.leadingZeroSeconds * 1000).rounded())) ms"
    guard let peak = onsetPeak(reading.levels), !reading.unknown else { return "onset unknown, \(zeros), speech at start: \(state)\(check)" }
    return "onset peak \(String(format: "%.1f", peak)) dB, \(zeros), speech at start: \(state)\(check)"
}

/// Collects the first `window` seconds of a hotkey tap in 10 ms slices, then stops. The window starts at the tap's
/// first non-zero sample: voice processing can deliver exact zeros while it warms up, and those would fill the window
/// with -60 dB and blind the check. More than `zeroCap` seconds of zeros gives up (unknown). `onWindowFilled` runs
/// once, on the audio thread, when the window is full (the key-down sound waits for it).
final class OnsetMeter: @unchecked Sendable {
    let window: TimeInterval
    let zeroCap: TimeInterval
    private let lock = NSLock()
    private var collected: [OnsetLevel] = []
    private var elapsed: TimeInterval = 0
    private var zeroSeconds: TimeInterval = 0
    private var started = false
    private var full = false
    private var unknown = false
    var onWindowFilled: (() -> Void)?

    init(window: TimeInterval = onsetWindow, zeroCap: TimeInterval = 1) {
        self.window = window
        self.zeroCap = zeroCap
    }

    var levels: [OnsetLevel] { lock.lock(); defer { lock.unlock() }; return collected }

    var reading: OnsetReading {
        lock.lock(); defer { lock.unlock() }
        return OnsetReading(levels: collected, windowFull: full, unknown: unknown, leadingZeroSeconds: zeroSeconds, hasAudio: started)
    }

    /// True once the first non-zero sample has arrived.
    var hasAudio: Bool { lock.lock(); defer { lock.unlock() }; return started }

    /// The start can no longer be measured cleanly (the Tink had to play first): the reading is unknown from now on.
    func markUnknown() {
        lock.lock(); defer { lock.unlock() }
        if !full { unknown = true }
    }

    func add(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return }
        lock.lock(); let done = full || unknown; lock.unlock()
        if done { return }
        add(Array(UnsafeBufferPointer(start: data[0], count: Int(buffer.frameLength))), sampleRate: buffer.format.sampleRate)
    }

    func add(_ samples: [Float], sampleRate: Double) {
        lock.lock()
        guard !full, !unknown, sampleRate > 0 else { lock.unlock(); return }
        var audio = samples[...]
        if !started {
            guard let first = samples.firstIndex(where: { $0 != 0 }) else {
                zeroSeconds += Double(samples.count) / sampleRate
                if zeroSeconds > zeroCap { unknown = true }
                lock.unlock()
                return
            }
            zeroSeconds += Double(first) / sampleRate
            if zeroSeconds > zeroCap { unknown = true; lock.unlock(); return }
            started = true
            audio = samples[first...]
        }
        collected += onsetSlices(Array(audio), sampleRate: sampleRate, startingAt: elapsed).filter { $0.start < window }
        elapsed += Double(audio.count) / sampleRate
        let filledNow = elapsed >= window
        if filledNow { full = true }
        let callback = onWindowFilled
        lock.unlock()
        if filledNow { callback?() }
    }
}

// ── "The microphone heard nothing", without the Tink ────────────────────────

/// Tink.aiff's length, measured with `afinfo /System/Library/Sounds/Tink.aiff` (0.564104 s).
let tinkSeconds: TimeInterval = 0.564
/// Room for the sound to reach the speaker and come back through the microphone.
let tinkMargin: TimeInterval = 0.1

/// When the Tink can be heard, on the uptime clock.
func tinkInterval(startedAt: TimeInterval) -> ClosedRange<TimeInterval> { startedAt...(startedAt + tinkSeconds + tinkMargin) }

/// The loudest buffer outside `excluding`, -60 when there is none. Each buffer is (end on the uptime clock, length, peak dB).
func loudestOutside(_ levels: [(end: TimeInterval, duration: TimeInterval, decibels: Float)], excluding interval: ClosedRange<TimeInterval>?) -> Float {
    levels.filter { level in
        guard let interval else { return true }
        return !(level.end - level.duration < interval.upperBound && level.end > interval.lowerBound)
    }.map(\.decibels).max() ?? -60
}

/// The loudest level seen, written on the audio thread and read on another, so it goes through a lock.
final class PeakMeter: @unchecked Sendable {
    private let lock = NSLock()
    private var loudest: Float = -60
    /// Each buffer's end (uptime), length and peak, so the Tink's stretch can be left out. At most about 2700 for 115 s.
    private var history: [(end: TimeInterval, duration: TimeInterval, decibels: Float)] = []
    func add(_ decibels: Float) { lock.lock(); loudest = max(loudest, decibels); lock.unlock() }
    func add(_ buffer: AVAudioPCMBuffer) {
        let level = peakDecibels(buffer)
        let duration = buffer.format.sampleRate > 0 ? Double(buffer.frameLength) / buffer.format.sampleRate : 0
        lock.lock()
        loudest = max(loudest, level)
        if history.count < 4000 { history.append((ProcessInfo.processInfo.systemUptime, duration, level)) }
        lock.unlock()
    }
    var value: Float { lock.lock(); defer { lock.unlock() }; return loudest }
    /// The loudest level outside the Tink's stretch, for "the microphone heard nothing".
    func value(excluding interval: ClosedRange<TimeInterval>?) -> Float {
        lock.lock(); defer { lock.unlock() }
        return loudestOutside(history, excluding: interval)
    }
}

/// One language's older recogniser when it runs on this Mac and recognition is allowed, otherwise nil.
func onDeviceRecogniser(_ locale: String) -> SFSpeechRecognizer? {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized, let recogniser = RecogniserPool.shared.recogniser(locale),
          onDeviceProblem(available: recogniser.isAvailable, onDevice: recogniser.supportsOnDeviceRecognition) == nil
    else { return nil }
    return recogniser
}

/// For a wake question: the recognisers to run side by side, or none. They are used only when English, Arabic and
/// Turkish all have an on-device recogniser: with one missing, speech in that language would be guessed by another language's
/// recogniser and look confident, so nothing is recognised and you are asked to say it again.
private func onDeviceRecognisers(mode: AppleMode) -> [SFSpeechRecognizer] {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else { return [] }
    let missing = missingOnDeviceLocales()
    // English mode needs only en-US; the other languages are caught by the confidence check, not by a second recogniser.
    let wanted = mode == .english ? ["en-US"] : dictationLocales
    guard wanted.allSatisfy({ !missing.contains($0) }) else { return [] }
    return wanted.compactMap { RecogniserPool.shared.recogniser($0) }
}

/// The mean confidence of the words. Zero when the recogniser reported none (partial results), which counts as unusable.
private func makeHeard(_ result: SFSpeechRecognitionResult, locale: String) -> Heard {
    let segments = result.bestTranscription.segments
    let total = segments.reduce(Float(0)) { $0 + $1.confidence }
    let confidence = segments.isEmpty ? 0 : total / Float(segments.count)
    let parts = segments.map { Part(text: $0.substring, start: $0.timestamp, end: $0.timestamp + $0.duration, confidence: $0.confidence) }
    return Heard(text: result.bestTranscription.formattedString, confidence: confidence, locale: locale, isFinal: result.isFinal, words: segments.map { $0.confidence }, parts: parts)
}

/// The older engine for one hotkey language: listens while the key is held, on its own microphone tap, and has the
/// text ready the moment it is let go.
final class LiveDictation {
    private let engine = AVAudioEngine()
    private let queue = DispatchQueue(label: "dictation")
    private var requests: [SFSpeechAudioBufferRecognitionRequest] = []
    private var tasks: [SFSpeechRecognitionTask] = []
    private var latest: [Int: Heard] = [:]
    /// Each recogniser's utterances so far, joined: Apple restarts after every pause (see `UtteranceJoiner`).
    private var joiners: [Int: UtteranceJoiner] = [:]
    private var finished: Set<Int> = []
    private var waiter: CheckedContinuation<Heard?, Never>?
    private var ending = false
    private var resolved = false
    private let locale: String
    /// Contextual strings for the recogniser. Never logged.
    private let vocabulary: [String]
    private let voiceProcessing: Bool
    /// True once voice processing is on for this press, for the log.
    private(set) var processed = false
    /// How many results each recogniser sent and the first error each one gave, for the log.
    private var resultCounts: [Int: Int] = [:]
    private var errors: [Int: String] = [:]
    private var locales: [Int: String] = [:]
    private var endedAt: TimeInterval?
    private var startedAt: TimeInterval = 0
    private var usesMicrophone = false
    /// When each recogniser finished, in seconds after the key was pressed. A finish before the key was let go means
    /// Apple stopped listening in the middle of the question.
    private var finishedAt: [Int: TimeInterval] = [:]
    /// The loudest the microphone got while the key was held.
    let peak = PeakMeter()

    /// The first 150 ms of the microphone tap, for the clipped-start check. Nil when not measured.
    private let onset: OnsetMeter?

    init(locale: String, vocabulary: [String] = [], voiceProcessing: Bool = false, onset: OnsetMeter? = nil) {
        self.locale = locale
        self.vocabulary = vocabulary
        self.voiceProcessing = voiceProcessing
        self.onset = onset
    }

    /// Every result as it arrives, with its recogniser's index. For `--dictate-test` only; never set in the app.
    var onResult: ((Int, SFSpeechRecognitionResult) -> Void)?

    /// False when the language cannot run on-device (no permission, or not on this Mac), so the question cannot be recognised.
    func start() -> Bool {
        guard startRecognisers() else { return false }
        return startMicrophone()
    }

    /// Starts the recognisers without the microphone. `feed` then gives them audio (for `--dictate-test`).
    func startRecognisers() -> Bool {
        guard let recogniser = onDeviceRecogniser(locale) else {
            recognitionLog.notice("hotkey live \(self.locale, privacy: .public): no on-device recogniser is available")
            return false
        }
        let recognisers = [recogniser]
        startedAt = ProcessInfo.processInfo.systemUptime
        for (index, recogniser) in recognisers.enumerated() {
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.taskHint = .dictation
            if !vocabulary.isEmpty { request.contextualStrings = Array(vocabulary.prefix(vocabularyLimit)) }
            let locale = recogniser.locale.identifier(.bcp47)
            locales[index] = locale
            requests.append(request)
            tasks.append(recogniser.recognitionTask(with: request) { [weak self] result, error in
                self?.queue.async {
                    guard let self else { return }
                    if let result {
                        self.onResult?(index, result)
                        self.latest[index] = self.joiners[index, default: UtteranceJoiner()].add(makeHeard(result, locale: locale))
                        self.resultCounts[index, default: 0] += 1
                    }
                    if let error, !self.resolved {
                        logRecognitionError(error, where: "hotkey", locale: locale)
                        let ns = error as NSError
                        if self.errors[index] == nil { self.errors[index] = "\(ns.domain) \(ns.code)" }
                    }
                    if error != nil || result?.isFinal == true {
                        self.finished.insert(index)
                        if self.finishedAt[index] == nil { self.finishedAt[index] = ProcessInfo.processInfo.systemUptime }
                    }
                    self.resolveIfDone()
                }
            })
        }
        return true
    }

    /// Audio from a file instead of the microphone, for `--dictate-test`.
    func feed(_ buffer: AVAudioPCMBuffer) {
        for request in requests { request.append(buffer) }
        peak.add(buffer)
    }

    private func startMicrophone() -> Bool {
        usesMicrophone = true
        if voiceProcessing {
            processed = enableVoiceProcessing(engine)
            if processed, startTap() { return true }
            if processed {
                recognitionLog.notice("hotkey live: voice processing would not start, listening without it")
                if engine.isRunning { engine.stop() }
                engine.inputNode.removeTap(onBus: 0)
                disableVoiceProcessing(engine)
                processed = false
            }
        }
        if startTap() { return true }
        cancel()
        return false
    }

    private func startTap() -> Bool {
        let input = engine.inputNode
        // Read after voice processing is set: it changes the format (one channel becomes nine on this Mac).
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { recognitionLog.error("hotkey live: the microphone gave no audio format; using the recording instead"); return false }
        let requests = self.requests
        let peak = self.peak
        let onset = self.onset
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            // The first channel is the voice; the recogniser wants one.
            guard let mono = firstChannel(buffer) else { return }
            onset?.add(mono)
            for request in requests { request.append(mono) }
            peak.add(mono)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            recognitionLog.error("hotkey live: listening could not start (\((error as NSError).domain, privacy: .public) \((error as NSError).code, privacy: .public)); using the recording instead")
            input.removeTap(onBus: 0)
            return false
        }
        return true
    }

    /// Stops listening and waits (at most `wait` seconds, see `liveWaitSeconds`) for the recognisers to finish.
    /// Nil means nothing usable was heard in time; the caller then recognises the whole recording.
    func finish(wait: TimeInterval) async -> Heard? {
        stopEngine()
        return await withCheckedContinuation { continuation in
            queue.async {
                self.waiter = continuation
                self.ending = true
                self.endedAt = ProcessInfo.processInfo.systemUptime
                self.resolveIfDone()
            }
            queue.asyncAfter(deadline: .now() + wait) { self.resolve(timedOut: true) }
        }
    }

    func cancel() {
        stopEngine()
        tasks.forEach { $0.cancel() }
        queue.async {
            self.resolved = true
            self.waiter?.resume(returning: nil)
            self.waiter = nil
        }
    }

    /// Every way out (finish, cancel, a failed start) comes through here, so voice processing never outlives the press.
    private func stopEngine() {
        if usesMicrophone {
            if engine.isRunning { engine.stop() }
            engine.inputNode.removeTap(onBus: 0)
            if processed {
                disableVoiceProcessing(engine)
                processed = false
            }
        }
        requests.forEach { $0.endAudio() }
    }

    private func resolveIfDone() {
        if ending && finished.count == tasks.count { resolve() }
    }

    /// Runs on the queue. Answers once, with whatever the recogniser had by now, however confident: the caller
    /// decides with `hotkeyOutcome`. Empty text comes back as nil.
    private func resolve(timedOut: Bool = false) {
        guard !resolved, let waiter else { return }
        resolved = true
        self.waiter = nil
        tasks.forEach { $0.cancel() }
        let heard = latest[0]
        let chosen = heard.flatMap { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        logOutcome(timedOut: timedOut, used: chosen != nil)
        waiter.resume(returning: chosen)
    }

    /// One line per recogniser: how many results it sent, whether it finished or the wait ran out, any error, the
    /// last result's numbers and why it was or was not used, and how loud the microphone got.
    private func logOutcome(timedOut: Bool, used: Bool) {
        let waited = endedAt.map { String(format: "%.2fs", ProcessInfo.processInfo.systemUptime - $0) } ?? "-"
        let level = String(format: "%.0f dB", peak.value)
        for index in 0..<tasks.count {
            let locale = locales[index] ?? "?"
            var state = finished.contains(index) ? "finished" : (timedOut ? "still running when the wait ran out" : "still running")
            if let at = finishedAt[index] {
                let early = endedAt.map { at < $0 } ?? true
                state += String(format: " %.2fs after the key went down%@", at - startedAt, early ? ", BEFORE the key was let go" : "")
            }
            let error = errors[index].map { ", error \($0)" } ?? ""
            recognitionLog.notice("hotkey live \(locale, privacy: .public): \(self.resultCounts[index] ?? 0, privacy: .public) results, \(state, privacy: .public)\(error, privacy: .public), after \(waited, privacy: .public), loudest \(level, privacy: .public); last: \(describeHotkeyResult(self.latest[index]), privacy: .public)")
        }
        if tasks.isEmpty { recognitionLog.notice("hotkey live: no recogniser was running") }
        recognitionLog.notice("hotkey live: \(used ? "heard something" : "nothing heard, trying the whole recording", privacy: .public)")
    }
}

/// Recognises a finished wake-question recording with Apple's on-device recognisers, side by side, and returns each
/// final result. Empty when nothing can run on-device or nothing finished within `limit` seconds.
func recogniseRecording(_ audio: Data, mode: AppleMode, limit: TimeInterval = 10) async -> [Heard] {
    // English mode uses the newer engine when it is ready: it hears long questions whole and scores them fairly.
    if #available(macOS 26.0, *), mode == .english, NewEngine.shared.ready {
        if let heard = await analyzeRecording(audio, limit: limit) { return [heard] }
        recognitionLog.notice("recording: the new engine heard nothing, trying the older one")
    }
    let recognisers = onDeviceRecognisers(mode: mode)
    guard !recognisers.isEmpty else {
        recognitionLog.notice("recording: no on-device recogniser is available, nothing recognised")
        return []
    }
    return await recogniseWithOlder(audio, recognisers: recognisers, limit: limit) { describeResult($0, mode: mode) }
}

/// The hotkey's second try, when nothing came from listening live: the whole recording, with the same language's
/// recogniser and vocabulary. Nil when nothing was heard.
func recogniseHotkeyRecording(_ audio: Data, language: DictationLanguage, settings: Settings, vocabulary: [String], limit: TimeInterval = 15) async -> Heard? {
    if #available(macOS 26.0, *), NewEngine.shared.isReady(language) {
        if let heard = await analyzeRecording(audio, limit: limit, plan: .hotkey(language, settings: settings, vocabulary: vocabulary, microphone: false)) { return heard }
        recognitionLog.notice("hotkey recording: the new engine heard nothing, trying the older one")
    }
    guard let recogniser = onDeviceRecogniser(language.locale) else {
        recognitionLog.notice("hotkey recording: no on-device \(language.locale, privacy: .public) recogniser, nothing recognised")
        return nil
    }
    return await recogniseWithOlder(audio, recognisers: [recogniser], limit: limit, vocabulary: vocabulary, describe: describeHotkeyResult).first
}

/// Runs the older recognisers over a recording, side by side, and returns each final result.
private func recogniseWithOlder(_ audio: Data, recognisers: [SFSpeechRecognizer], limit: TimeInterval, vocabulary: [String] = [], describe: @escaping @Sendable (Heard) -> String) async -> [Heard] {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("recognise-\(UUID().uuidString).m4a")
    guard (try? audio.write(to: url)) != nil else { return [] }
    defer { try? FileManager.default.removeItem(at: url) }
    return await withTaskGroup(of: Heard?.self) { group in
        for recogniser in recognisers {
            group.addTask {
                await withCheckedContinuation { continuation in
                    let request = SFSpeechURLRecognitionRequest(url: url)
                    request.requiresOnDeviceRecognition = true
                    // Needed to see each utterance's scored result: the final one only holds the words after the last pause.
                    request.shouldReportPartialResults = true
                    if !vocabulary.isEmpty { request.contextualStrings = Array(vocabulary.prefix(vocabularyLimit)) }
                    let joiner = JoinerBox()
                    request.taskHint = .dictation
                    let locale = recogniser.locale.identifier(.bcp47)
                    let once = OnceFlag()
                    let began = ProcessInfo.processInfo.systemUptime
                    let took = { String(format: "%.2fs", ProcessInfo.processInfo.systemUptime - began) }
                    let task = recogniser.recognitionTask(with: request) { result, error in
                        let joined = result.map { joiner.add(makeHeard($0, locale: locale)) }
                        if let result, result.isFinal, let joined {
                            if once.take() {
                                let heard = joined
                                recognitionLog.notice("recording \(locale, privacy: .public): finished after \(took(), privacy: .public); \(describe(heard), privacy: .public)")
                                continuation.resume(returning: heard)
                            }
                        } else if let error {
                            logRecognitionError(error, where: "recording", locale: locale)
                            if once.take() { continuation.resume(returning: nil) }
                        }
                    }
                    DispatchQueue.global().asyncAfter(deadline: .now() + limit) {
                        if once.take() {
                            recognitionLog.notice("recording \(locale, privacy: .public): no final result within \(Int(limit), privacy: .public)s")
                            task.cancel()
                            continuation.resume(returning: nil)
                        }
                    }
                }
            }
        }
        var heard: [Heard] = []
        for await item in group { if let item { heard.append(item) } }
        return heard
    }
}

/// An `UtteranceJoiner` shared with a recognition callback, behind a lock.
final class JoinerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var joiner = UtteranceJoiner()
    func add(_ heard: Heard) -> Heard { lock.lock(); defer { lock.unlock() }; return joiner.add(heard) }
}

/// True for the first caller only, so a continuation is resumed exactly once.
final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var taken = false
    func take() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if taken { return false }
        taken = true
        return true
    }
}
