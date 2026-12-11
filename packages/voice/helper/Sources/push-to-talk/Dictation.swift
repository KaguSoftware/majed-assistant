import AVFoundation
import Foundation
import Speech

/// Apple's on-device speech recognition for questions. Every request requires on-device recognition, so audio
/// never goes to Apple's servers; a language that cannot be recognised on this Mac is simply left out.
/// English, Arabic and Turkish are recognised side by side and the language that fits the speech wins
/// (`chooseTranscript`); when none is usable the caller asks you to say it again. With VOICE_APPLE_MODE=english only the
/// English recogniser runs and its result must pass `trustedEnglish`.
let dictationLocales = ["en-US", "ar-SA", "tr-TR"]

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
    NSLog("speech recognition failed (%@, %@): %@ %ld", place, locale, ns.domain, ns.code)
}

/// The recognisers to run side by side, or none. They are used only when English, Arabic and Turkish all have
/// an on-device recogniser: with one missing, speech in that language would be guessed by another language's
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

/// Listens while the hotkey is held, on its own microphone tap, and has the text ready the moment it is let go.
final class LiveDictation {
    private let engine = AVAudioEngine()
    private let queue = DispatchQueue(label: "dictation")
    private var requests: [SFSpeechAudioBufferRecognitionRequest] = []
    private var tasks: [SFSpeechRecognitionTask] = []
    private var latest: [Int: Heard] = [:]
    private var finished: Set<Int> = []
    private var waiter: CheckedContinuation<Heard?, Never>?
    private var ending = false
    private var resolved = false
    private let mode: AppleMode
    private let minimum: Float

    init(mode: AppleMode = .all, minimum: Float = defaultEnglishConfidence) {
        self.mode = mode
        self.minimum = minimum
    }

    /// False when nothing can run on-device (no permission, or no language available), so the question cannot be recognised.
    func start() -> Bool {
        let recognisers = onDeviceRecognisers(mode: mode)
        guard !recognisers.isEmpty else { return false }
        for (index, recogniser) in recognisers.enumerated() {
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.taskHint = .dictation
            let locale = recogniser.locale.identifier(.bcp47)
            requests.append(request)
            tasks.append(recogniser.recognitionTask(with: request) { [weak self] result, error in
                self?.queue.async {
                    guard let self else { return }
                    if let result { self.latest[index] = makeHeard(result, locale: locale) }
                    if let error, !self.resolved { logRecognitionError(error, where: "hotkey", locale: locale) }
                    if error != nil || result?.isFinal == true { self.finished.insert(index) }
                    self.resolveIfDone()
                }
            })
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { NSLog("push to talk: the microphone gave no audio format; using the recording instead"); cancel(); return false }
        let requests = self.requests
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            for request in requests { request.append(buffer) }
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            NSLog("push to talk: live listening could not start (%@ %ld); using the recording instead", (error as NSError).domain, (error as NSError).code)
            cancel()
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
                self.resolveIfDone()
            }
            queue.asyncAfter(deadline: .now() + wait) { self.resolve() }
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

    private func stopEngine() {
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        requests.forEach { $0.endAudio() }
    }

    private func resolveIfDone() {
        if ending && finished.count == tasks.count { resolve() }
    }

    /// Runs on the queue. Answers once, with whatever the recognisers had by now.
    private func resolve() {
        guard !resolved, let waiter else { return }
        resolved = true
        self.waiter = nil
        tasks.forEach { $0.cancel() }
        waiter.resume(returning: chooseApple(Array(latest.values), mode: mode, minimum: minimum))
    }
}

/// Recognises a finished recording (a wake question, or a file) with Apple's on-device recognisers, side by side,
/// and returns each final result. Empty when nothing can run on-device or nothing finished within `limit` seconds.
func recogniseRecording(_ audio: Data, mode: AppleMode, limit: TimeInterval = 10) async -> [Heard] {
    let recognisers = onDeviceRecognisers(mode: mode)
    guard !recognisers.isEmpty else { return [] }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("recognise-\(UUID().uuidString).m4a")
    guard (try? audio.write(to: url)) != nil else { return [] }
    defer { try? FileManager.default.removeItem(at: url) }
    return await withTaskGroup(of: Heard?.self) { group in
        for recogniser in recognisers {
            group.addTask {
                await withCheckedContinuation { continuation in
                    let request = SFSpeechURLRecognitionRequest(url: url)
                    request.requiresOnDeviceRecognition = true
                    request.shouldReportPartialResults = false
                    request.taskHint = .dictation
                    let locale = recogniser.locale.identifier(.bcp47)
                    let once = OnceFlag()
                    let task = recogniser.recognitionTask(with: request) { result, error in
                        if let result, result.isFinal {
                            if once.take() { continuation.resume(returning: makeHeard(result, locale: locale)) }
                        } else if let error {
                            logRecognitionError(error, where: "recording", locale: locale)
                            if once.take() { continuation.resume(returning: nil) }
                        }
                    }
                    DispatchQueue.global().asyncAfter(deadline: .now() + limit) {
                        if once.take() { task.cancel(); continuation.resume(returning: nil) }
                    }
                }
            }
        }
        var heard: [Heard] = []
        for await item in group { if let item { heard.append(item) } }
        return heard
    }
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
