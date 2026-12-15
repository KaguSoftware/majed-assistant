import AVFoundation
import CoreMedia
import Foundation
import Speech

/// Apple's newer speech engine (macOS 26): `SpeechAnalyzer` with `DictationTranscriber`, the model system dictation
/// uses. On 11 Dec the older `SFSpeechRecognizer` on-device model got Majed's questions wrong or scored them so low that
/// most presses were asked again, while dictation in other apps heard the same voice perfectly. This engine is built
/// for long speech: it does not start over after a pause, it punctuates, and it runs on this Mac only.
///
/// Used for the hotkey while the key is held (English, and Arabic and Turkish once their models are on this Mac), and
/// for whole recordings (the hotkey's second try and wake questions). When it cannot run (an older macOS, or its model
/// is not on this Mac yet), the older recogniser is used instead.
@available(macOS 26.0, *)
final class AnalyzerDictation: @unchecked Sendable {
    let locale: Locale
    private let transcriber: DictationTranscriber
    private let analyzer: SpeechAnalyzer
    private var format: AVAudioFormat?
    private var converter: AVAudioConverter?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var collecting: Task<[AttributedString], Error>?
    private let engine = AVAudioEngine()
    private var usesMicrophone = false
    /// Guards `format`, `pending` and the converter, and keeps every buffer in order: audio that arrives before the
    /// analyzer is ready waits in `pending` and goes in first, so the first word is not cut off.
    private let lock = NSLock()
    private var pending: [AVAudioPCMBuffer] = []
    private var readiness: Task<Bool, Never>?
    /// The loudest the microphone got while the key was held.
    let peak = PeakMeter()
    /// Each finished piece of text, as it arrives. For `--dictate-test` only.
    var onResult: ((AttributedString) -> Void)?
    /// The log line's verdict for the result. Wake recordings keep the English rule's words; the hotkey sets its own.
    var describe: (Heard) -> String = { describeResult($0, mode: .english) }
    /// Contextual strings for the recogniser (the hotkey's vocabulary). Never logged.
    private let vocabulary: [String]
    /// Apple's voice processing on the microphone (the hotkey only).
    private let voiceProcessing: Bool
    /// True once voice processing is on for this press, for the log.
    private(set) var processed = false
    /// For the hotkey: keep results the analyzer never marks final, and drain the format converter at the end.
    /// Keep results the analyzer never marks final. On macOS 27.2 (15 Dec, `--dictate-test` and a bare SpeechAnalyzer
    /// probe) every result of a clip came back with isFinal false, even after finalizeAndFinishThroughEndOfInput, so
    /// keeping only final ones gave nothing and the press fell back to the older recogniser or "I didn't catch that".
    /// The converter also kept the last moment of audio (about 0.1 s of an 8192-frame read) until it was asked for
    /// it, which it never was: "Kagu OS" at the end of a clip came back as "Cagro S". The hotkey sets this; wake
    /// recordings keep the old behaviour, unchanged.
    var isHotkey = false

    /// The wake question's recordings use the defaults (no hints, no vocabulary, no voice processing), as before.
    /// The hotkey passes `.shortForm` (Apple: audio "only expected to be a minute or so long"), its vocabulary, and
    /// voice processing unless VOICE_PROCESSING=off.
    init(locale: Locale = Locale(identifier: "en-US"), contentHints: Set<DictationTranscriber.ContentHint> = [], vocabulary: [String] = [], voiceProcessing: Bool = false) {
        self.locale = locale
        self.vocabulary = vocabulary
        self.voiceProcessing = voiceProcessing
        transcriber = DictationTranscriber(
            locale: locale,
            contentHints: contentHints,
            transcriptionOptions: [.punctuation],
            reportingOptions: [],
            attributeOptions: [.transcriptionConfidence, .audioTimeRange]
        )
        analyzer = SpeechAnalyzer(modules: [transcriber])
    }

    /// True when the model for this language is on this Mac. It is never downloaded here, mid-question.
    static func isReady(locale: Locale = Locale(identifier: "en-US")) async -> Bool {
        let probe = DictationTranscriber(locale: locale, preset: .shortDictation)
        return await AssetInventory.status(forModules: [probe]) == .installed
    }

    /// Asks macOS to download the model if it is missing. Run once at launch, in the background.
    static func installIfNeeded(locale: Locale = Locale(identifier: "en-US")) async {
        let probe = DictationTranscriber(locale: locale, preset: .shortDictation)
        guard await AssetInventory.status(forModules: [probe]) != .installed else { return }
        do {
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
                recognitionLog.notice("new engine: downloading the \(locale.identifier, privacy: .public) model")
                try await request.downloadAndInstall()
                recognitionLog.notice("new engine: the \(locale.identifier, privacy: .public) model is installed")
            }
        } catch {
            let ns = error as NSError
            recognitionLog.error("new engine: model download failed: \(ns.domain, privacy: .public) \(ns.code, privacy: .public)")
        }
    }

    /// Starts the analyzer, with no audio yet. False when it cannot run; the caller then uses the older recogniser.
    func startAnalyzer() async -> Bool {
        guard await AnalyzerDictation.isReady(locale: locale) else {
            recognitionLog.notice("new engine: the \(self.locale.identifier, privacy: .public) model is not installed yet")
            return false
        }
        guard let best = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            recognitionLog.error("new engine: no audio format")
            return false
        }
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        input = continuation
        let transcriber = self.transcriber
        let onResult = self.onResult
        let isHotkey = self.isHotkey
        collecting = Task {
            guard isHotkey else {
                var pieces: [AttributedString] = []
                for try await result in transcriber.results where result.isFinal {
                    pieces.append(result.text)
                    onResult?(result.text)
                }
                return pieces
            }
            // The hotkey: every result counts, a later one replacing any earlier one for the same stretch of audio.
            var pieces = AnalyzerPieces()
            for try await result in transcriber.results {
                pieces.add(start: CMTimeGetSeconds(result.range.start), end: CMTimeGetSeconds(CMTimeRangeGetEnd(result.range)), text: result.text)
                onResult?(result.text)
            }
            return pieces.texts
        }
        if !vocabulary.isEmpty {
            // Apple's limit is about 100 phrases in all; the store hands over at most that many.
            let context = AnalysisContext()
            context.contextualStrings[.general] = Array(vocabulary.prefix(vocabularyLimit))
            do {
                try await analyzer.setContext(context)
            } catch {
                // Never blocks dictation: it runs on without the words.
                let ns = error as NSError
                recognitionLog.error("new engine: vocabulary not set: \(ns.domain, privacy: .public) \(ns.code, privacy: .public)")
            }
        }
        do {
            try await analyzer.prepareToAnalyze(in: best)
            try await analyzer.start(inputSequence: stream)
        } catch {
            let ns = error as NSError
            recognitionLog.error("new engine: could not start: \(ns.domain, privacy: .public) \(ns.code, privacy: .public)")
            continuation.finish()
            collecting?.cancel()
            return false
        }
        goLive(format: best, into: continuation)
        return true
    }

    /// From here on audio goes straight in; what came before goes in first, in order.
    private func goLive(format best: AVAudioFormat, into continuation: AsyncStream<AnalyzerInput>.Continuation) {
        lock.lock(); defer { lock.unlock() }
        format = best
        for buffer in pending { if let converted = convert(buffer, to: best) { continuation.yield(AnalyzerInput(buffer: converted)) } }
        pending.removeAll()
    }

    /// Opens the microphone at once and starts the analyzer alongside it, for the hotkey: the key press must not wait.
    /// `finish` waits for the analyzer to be ready. False only when the microphone could not be opened.
    func begin() -> Bool {
        guard openMicrophone() else { return false }
        readiness = Task { await self.startAnalyzer() }
        return true
    }

    /// Like `begin`, with `feed` giving the audio instead of the microphone. For `--dictate-test`.
    func beginWithoutMicrophone() -> Bool {
        readiness = Task { await self.startAnalyzer() }
        return true
    }

    private func openMicrophone() -> Bool {
        usesMicrophone = true
        if voiceProcessing {
            processed = enableVoiceProcessing(engine)
            if processed, startTap() { return true }
            if processed {
                // It would not start with voice processing: try once more on the plain microphone.
                recognitionLog.notice("new engine: voice processing would not start, listening without it")
                stopMicrophone()
                try? engine.inputNode.setVoiceProcessingEnabled(false)
                processed = false
            }
        }
        if startTap() { return true }
        usesMicrophone = false
        return false
    }

    private func startTap() -> Bool {
        let node = engine.inputNode
        // Read after voice processing is set: it changes the format (one channel becomes nine on this Mac).
        let natural = node.outputFormat(forBus: 0)
        guard natural.sampleRate > 0, natural.channelCount > 0 else {
            recognitionLog.error("new engine: the microphone gave no audio format")
            return false
        }
        node.installTap(onBus: 0, bufferSize: 2048, format: natural) { [weak self] buffer, _ in
            // The first channel is the voice; the analyzer wants one.
            guard let mono = firstChannel(buffer) else { return }
            self?.feed(mono)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            let ns = error as NSError
            recognitionLog.error("new engine: listening could not start (\(ns.domain, privacy: .public) \(ns.code, privacy: .public))")
            node.removeTap(onBus: 0)
            return false
        }
        return true
    }

    /// One buffer of audio, from the microphone or a test clip, converted to the analyzer's format.
    func feed(_ buffer: AVAudioPCMBuffer) {
        peak.add(peakDecibels(buffer))
        lock.lock(); defer { lock.unlock() }
        guard let format else {
            // Not ready yet. The microphone reuses its buffer, so keep a copy (at most 20 seconds' worth).
            if pending.count < 500, let copy = copyBuffer(buffer) { pending.append(copy) }
            return
        }
        if let converted = convert(buffer, to: format) { input?.yield(AnalyzerInput(buffer: converted)) }
    }

    /// Hands the analyzer what the converter still holds at the end of the audio.
    private func drainConverter() {
        lock.lock(); defer { lock.unlock() }
        guard let converter, let format else { return }
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8192) else { return }
        var problem: NSError?
        converter.convert(to: output, error: &problem) { _, status in
            status.pointee = .endOfStream
            return nil
        }
        if problem == nil, output.frameLength > 0 { input?.yield(AnalyzerInput(buffer: output)) }
    }

    /// Called with `lock` held.
    private func convert(_ buffer: AVAudioPCMBuffer, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
        if buffer.format == format { return copyBuffer(buffer) }
        if converter == nil || converter?.inputFormat != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: format)
        }
        guard let converter else { return nil }
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var given = false
        var problem: NSError?
        converter.convert(to: output, error: &problem) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return buffer
        }
        return problem == nil && output.frameLength > 0 ? output : nil
    }

    /// Stops listening, lets the analyzer finish everything it was given, and returns what was said. Waits at most
    /// `wait` seconds. Nil only when nothing at all was recognised.
    func finish(wait: TimeInterval) async -> Heard? {
        stopMicrophone()
        if let readiness, !(await readiness.value) {
            await cancel()
            return nil
        }
        if isHotkey { drainConverter() }
        input?.finish()
        let began = ProcessInfo.processInfo.systemUptime
        let analyzer = self.analyzer
        let finishing = Task { try await analyzer.finalizeAndFinishThroughEndOfInput() }
        let pieces: [AttributedString]? = await withTaskGroup(of: [AttributedString]?.self) { group in
            group.addTask { [collecting] in
                _ = try? await finishing.value
                return try? await collecting?.value
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        let took = String(format: "%.2fs", ProcessInfo.processInfo.systemUptime - began)
        guard let pieces else {
            recognitionLog.notice("new engine: no answer within \(String(format: "%.1fs", wait), privacy: .public)")
            await analyzer.cancelAndFinishNow()
            return nil
        }
        let heard = heardFromAnalyzer(pieces, locale: locale.identifier(.bcp47))
        recognitionLog.notice("new engine: \(pieces.count, privacy: .public) pieces after \(took, privacy: .public), loudest \(String(format: "%.0f dB", self.peak.value), privacy: .public); \(self.describe(heard), privacy: .public)")
        return heard.text.isEmpty ? nil : heard
    }

    func cancel() async {
        stopMicrophone()
        input?.finish()
        collecting?.cancel()
        await analyzer.cancelAndFinishNow()
    }

    private func stopMicrophone() {
        guard usesMicrophone else { return }
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
    }
}

/// Turns on Apple's voice processing (echo and noise removal, the FaceTime path) for an engine that has not started.
/// Other audio is ducked as little as macOS allows: the helper plays nothing while the key is held, but music or a call
/// may be. False, with a code in the log, when it cannot be turned on; the caller then listens without it.
func enableVoiceProcessing(_ engine: AVAudioEngine) -> Bool {
    let input = engine.inputNode
    do {
        try input.setVoiceProcessingEnabled(true)
    } catch {
        let ns = error as NSError
        recognitionLog.error("voice processing could not be turned on: \(ns.domain, privacy: .public) \(ns.code, privacy: .public)")
        return false
    }
    input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
    return true
}

/// The first channel of a buffer as a one-channel buffer, or the buffer itself when it has one channel. Voice
/// processing gives several channels (nine on this Mac) and puts the processed voice in the first.
func firstChannel(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let format = buffer.format
    guard format.channelCount > 1 else { return buffer }
    guard let source = buffer.floatChannelData, !format.isInterleaved,
          let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: format.sampleRate, channels: 1, interleaved: false),
          let out = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
          let target = out.floatChannelData
    else { return nil }
    out.frameLength = buffer.frameLength
    memcpy(target[0], source[0], Int(buffer.frameLength) * MemoryLayout<Float>.size)
    return out
}

/// The analyzer's results by the stretch of audio they cover: a result replaces any earlier one it overlaps (a
/// revision), and the rest are kept in time order.
struct AnalyzerPieces {
    private var pieces: [(start: Double, end: Double, text: AttributedString)] = []

    mutating func add(start: Double, end: Double, text: AttributedString) {
        if start.isFinite, end.isFinite, end > start {
            pieces.removeAll { $0.end > $0.start && $0.start < end && start < $0.end }
        }
        pieces.append((start, end, text))
    }

    var texts: [AttributedString] {
        pieces.enumerated().sorted { a, b in
            let x = a.element.start.isFinite ? a.element.start : .infinity, y = b.element.start.isFinite ? b.element.start : .infinity
            return x != y ? x < y : a.offset < b.offset
        }.map(\.element.text)
    }
}

/// A copy of a buffer, since the microphone reuses its own.
func copyBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
    copy.frameLength = buffer.frameLength
    let source = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
    let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
    for (from, to) in zip(source, target) {
        guard let src = from.mData, let dst = to.mData else { return nil }
        memcpy(dst, src, Int(min(from.mDataByteSize, to.mDataByteSize)))
    }
    return copy
}

/// Which languages the new engine can run now: true once that language's model is on this Mac. English is checked
/// (and downloaded if missing) at launch; Arabic and Turkish are checked at launch and downloaded the first time
/// their key is pressed, so nothing large is fetched for a language that is never used.
final class NewEngine: @unchecked Sendable {
    static let shared = NewEngine()
    private let lock = NSLock()
    private var readyLocales: Set<String> = []
    private var downloading: Set<String> = []

    /// English: the wake question's recordings and `--ask` use this.
    var ready: Bool { isReady(.en) }
    func isReady(_ language: DictationLanguage) -> Bool { lock.lock(); defer { lock.unlock() }; return readyLocales.contains(language.locale) }
    func isDownloading(_ language: DictationLanguage) -> Bool { lock.lock(); defer { lock.unlock() }; return downloading.contains(language.locale) }
    func set(_ language: DictationLanguage, ready value: Bool) {
        lock.lock()
        if value { readyLocales.insert(language.locale) } else { readyLocales.remove(language.locale) }
        lock.unlock()
    }
    /// Kept for the English check at launch.
    func set(_ value: Bool) { set(.en, ready: value) }

    /// At launch: downloads the English model if it is missing, then records which languages the new engine can run.
    func prepare() {
        guard #available(macOS 26.0, *) else { return }
        Task {
            await AnalyzerDictation.installIfNeeded()
            for language in DictationLanguage.allCases {
                let ok = await AnalyzerDictation.isReady(locale: Locale(identifier: language.locale))
                self.set(language, ready: ok)
                recognitionLog.notice("new engine \(language.locale, privacy: .public): \(ok ? "ready" : "not ready, the older recogniser is used if it is on this Mac", privacy: .public)")
            }
        }
    }

    private func finishedDownloading(_ language: DictationLanguage) {
        lock.lock(); downloading.remove(language.locale); lock.unlock()
    }

    /// Starts downloading a language's model in the background, once. Its key works with it after that.
    func download(_ language: DictationLanguage) {
        guard #available(macOS 26.0, *) else { return }
        lock.lock()
        let started = downloading.insert(language.locale).inserted
        lock.unlock()
        guard started else { return }
        Task {
            let locale = Locale(identifier: language.locale)
            await AnalyzerDictation.installIfNeeded(locale: locale)
            let ok = await AnalyzerDictation.isReady(locale: locale)
            self.set(language, ready: ok)
            self.finishedDownloading(language)
        }
    }
}

/// What a language key can listen with right now.
enum HotkeyEngine: Equatable {
    /// The new engine (`DictationTranscriber`).
    case new
    /// The older on-device `SFSpeechRecognizer`.
    case old
    /// Neither has this language on this Mac: the panel says so.
    case missing
}

/// The new engine when its model for the language is on this Mac, else the older one if it runs on-device, else missing.
func hotkeyEngine(_ language: DictationLanguage) -> HotkeyEngine {
    if #available(macOS 26.0, *), NewEngine.shared.isReady(language) { return .new }
    return onDeviceRecogniser(language.locale) != nil ? .old : .missing
}

/// What the hotkey listens with while one language's key is held: only that language's recogniser, the new engine
/// when it is ready, otherwise the older one. `finish` returns what was heard, whatever its confidence: the caller
/// decides with `hotkeyOutcome`, which only refuses empty text.
final class HotkeyListener {
    let language: DictationLanguage
    private var old: LiveDictation?
    private var fresh: AnyObject?
    private let vocabulary: [String]
    private let voiceProcessing: Bool

    init(language: DictationLanguage, vocabulary: [String], voiceProcessing: Bool) {
        self.language = language
        self.vocabulary = vocabulary
        self.voiceProcessing = voiceProcessing
    }

    var engine: String { fresh != nil ? "new" : old != nil ? "old" : "none" }

    /// Whether voice processing ended up on for this press, for the log.
    var processed: Bool {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { return fresh.processed }
        return old?.processed ?? false
    }

    /// The loudest the microphone got, in decibels.
    var loudest: Float? {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { return fresh.peak.value }
        return old?.peak.value
    }

    /// Opens the microphone and starts listening. False when nothing could start.
    func start() -> Bool { begin(microphone: true) }

    /// Starts without the microphone; `feed` then gives it audio. For `--dictate-test`.
    func startForTest(onResult: ((String) -> Void)? = nil) -> Bool { begin(microphone: false, onResult: onResult) }

    private func begin(microphone: Bool, onResult: ((String) -> Void)? = nil) -> Bool {
        if #available(macOS 26.0, *), NewEngine.shared.isReady(language) {
            let dictation = AnalyzerDictation(locale: Locale(identifier: language.locale), contentHints: [.shortForm], vocabulary: vocabulary, voiceProcessing: voiceProcessing)
            dictation.describe = describeHotkeyResult
            dictation.isHotkey = true
            if let onResult { dictation.onResult = { onResult(String($0.characters)) } }
            if microphone ? dictation.begin() : dictation.beginWithoutMicrophone() {
                fresh = dictation
                return true
            }
        }
        let dictation = LiveDictation(locale: language.locale, vocabulary: vocabulary, voiceProcessing: voiceProcessing)
        if let onResult { dictation.onResult = { _, result in onResult((result.isFinal ? "final: " : "partial: ") + result.bestTranscription.formattedString) } }
        guard microphone ? dictation.start() : dictation.startRecognisers() else { return false }
        old = dictation
        return true
    }

    /// Audio from a clip instead of the microphone, for `--dictate-test`.
    func feed(_ buffer: AVAudioPCMBuffer) {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { fresh.feed(buffer); return }
        old?.feed(buffer)
    }

    func finish(wait: TimeInterval) async -> Heard? {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { return await fresh.finish(wait: wait) }
        return await old?.finish(wait: wait)
    }

    func cancel() {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { Task { await fresh.cancel() } }
        old?.cancel()
    }
}

/// Recognises a finished recording with the new engine. Nil when it cannot run; empty text is returned as nil too.
/// The wake question uses the defaults (English, no hints, no vocabulary); the hotkey's second try passes its own.
@available(macOS 26.0, *)
func analyzeRecording(_ audio: Data, limit: TimeInterval = 15, hotkey language: DictationLanguage? = nil, vocabulary: [String] = []) async -> Heard? {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("analyze-\(UUID().uuidString).m4a")
    guard (try? audio.write(to: url)) != nil else { return nil }
    defer { try? FileManager.default.removeItem(at: url) }
    guard let file = try? AVAudioFile(forReading: url) else { return nil }
    let dictation: AnalyzerDictation
    if let language {
        dictation = AnalyzerDictation(locale: Locale(identifier: language.locale), contentHints: [.shortForm], vocabulary: vocabulary)
        dictation.describe = describeHotkeyResult
        dictation.isHotkey = true
    } else {
        dictation = AnalyzerDictation()
    }
    guard await dictation.startAnalyzer() else { return nil }
    let frames: AVAudioFrameCount = 8192
    while let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames), (try? file.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0 {
        dictation.feed(buffer)
    }
    return await dictation.finish(wait: limit)
}

/// Turns the analyzer's finished pieces into a `Heard`: the text, and each word's confidence and timing from the
/// attributes. A piece with no confidence attribute counts as 0 for its words.
@available(macOS 26.0, *)
func heardFromAnalyzer(_ pieces: [AttributedString], locale: String) -> Heard {
    var words: [Float] = []
    var parts: [Part] = []
    var texts: [String] = []
    for piece in pieces {
        let whole = String(piece.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        if !whole.isEmpty { texts.append(whole) }
        for run in piece.runs {
            let text = String(piece[run.range].characters)
            let confidence = Float(run[AttributeScopes.SpeechAttributes.ConfidenceAttribute.self] ?? 0)
            let range = run[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self]
            let start = range.map { CMTimeGetSeconds($0.start) } ?? 0
            let end = range.map { CMTimeGetSeconds(CMTimeRangeGetEnd($0)) } ?? 0
            for word in text.split(whereSeparator: { $0.isWhitespace }) where word.contains(where: { $0.isLetter || $0.isNumber }) {
                words.append(confidence)
                parts.append(Part(text: String(word), start: start, end: end, confidence: confidence))
            }
        }
    }
    let scored = words.filter { $0 > 0 }
    let confidence = scored.isEmpty ? 0 : scored.reduce(0, +) / Float(scored.count)
    return Heard(text: texts.joined(separator: " "), confidence: confidence, locale: locale, isFinal: true, words: words, parts: parts)
}
