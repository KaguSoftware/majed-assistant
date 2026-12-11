import AVFoundation
import CoreMedia
import Foundation
import Speech

/// Apple's newer speech engine (macOS 26): `SpeechAnalyzer` with `DictationTranscriber`, the model system dictation
/// uses. On 11 Dec the older `SFSpeechRecognizer` on-device model got Majed's questions wrong or scored them so low that
/// most presses were asked again, while dictation in other apps heard the same voice perfectly. This engine is built
/// for long speech: it does not start over after a pause, it punctuates, and it runs on this Mac only.
///
/// Used for the hotkey while the key is held, and for whole recordings (the hotkey's second try and wake questions).
/// When it cannot run (an older macOS, or its model is not on this Mac yet), the older recogniser is used instead.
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

    init(locale: Locale = Locale(identifier: "en-US")) {
        self.locale = locale
        transcriber = DictationTranscriber(
            locale: locale,
            contentHints: [],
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
        collecting = Task {
            var pieces: [AttributedString] = []
            for try await result in transcriber.results where result.isFinal {
                pieces.append(result.text)
                onResult?(result.text)
            }
            return pieces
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

    private func openMicrophone() -> Bool {
        usesMicrophone = true
        let node = engine.inputNode
        let natural = node.outputFormat(forBus: 0)
        guard natural.sampleRate > 0 else {
            recognitionLog.error("new engine: the microphone gave no audio format")
            usesMicrophone = false
            return false
        }
        node.installTap(onBus: 0, bufferSize: 2048, format: natural) { [weak self] buffer, _ in self?.feed(buffer) }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            let ns = error as NSError
            recognitionLog.error("new engine: listening could not start (\(ns.domain, privacy: .public) \(ns.code, privacy: .public))")
            stopMicrophone()
            usesMicrophone = false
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
        recognitionLog.notice("new engine: \(pieces.count, privacy: .public) pieces after \(took, privacy: .public), loudest \(String(format: "%.0f dB", self.peak.value), privacy: .public); \(describeResult(heard, mode: .english), privacy: .public)")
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

/// The engine the hotkey and whole recordings use: true once the new engine's English model is on this Mac.
/// Checked at launch and after the model is downloaded.
final class NewEngine: @unchecked Sendable {
    static let shared = NewEngine()
    private let lock = NSLock()
    private var isReady = false
    var ready: Bool { lock.lock(); defer { lock.unlock() }; return isReady }
    func set(_ value: Bool) { lock.lock(); isReady = value; lock.unlock() }

    /// At launch: downloads the model if it is missing, then records whether the new engine can run.
    func prepare() {
        guard #available(macOS 26.0, *) else { return }
        Task {
            await AnalyzerDictation.installIfNeeded()
            let ok = await AnalyzerDictation.isReady()
            self.set(ok)
            recognitionLog.notice("new engine: \(ok ? "ready, used for the hotkey and recordings" : "not ready, the older recogniser is used", privacy: .public)")
        }
    }
}

/// What the hotkey listens with while the key is held: the new engine when it is ready, otherwise the older one.
/// `finish` returns a result only when the English rule (or `all` mode's rule) takes it.
final class HotkeyListener {
    private var old: LiveDictation?
    private var fresh: AnyObject?
    private let mode: AppleMode
    private let minimum: Float

    init(mode: AppleMode, minimum: Float) {
        self.mode = mode
        self.minimum = minimum
    }

    var engine: String { fresh != nil ? "new" : "old" }

    /// The loudest the microphone got, in decibels.
    var loudest: Float? {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { return fresh.peak.value }
        return old?.peak.value
    }

    func start() -> Bool {
        if #available(macOS 26.0, *), mode == .english, NewEngine.shared.ready {
            let dictation = AnalyzerDictation()
            if dictation.begin() {
                fresh = dictation
                return true
            }
        }
        let dictation = LiveDictation(mode: mode, minimum: minimum)
        guard dictation.start() else { return false }
        old = dictation
        return true
    }

    func finish(wait: TimeInterval) async -> Heard? {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation {
            guard let heard = await fresh.finish(wait: wait) else { return nil }
            return chooseApple([heard], mode: mode, minimum: minimum)
        }
        return await old?.finish(wait: wait)
    }

    func cancel() {
        if #available(macOS 26.0, *), let fresh = fresh as? AnalyzerDictation { Task { await fresh.cancel() } }
        old?.cancel()
    }
}

/// Recognises a finished recording with the new engine. Nil when it cannot run; empty text is returned as nil too.
@available(macOS 26.0, *)
func analyzeRecording(_ audio: Data, limit: TimeInterval = 15) async -> Heard? {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("analyze-\(UUID().uuidString).m4a")
    guard (try? audio.write(to: url)) != nil else { return nil }
    defer { try? FileManager.default.removeItem(at: url) }
    guard let file = try? AVAudioFile(forReading: url) else { return nil }
    let dictation = AnalyzerDictation()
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
