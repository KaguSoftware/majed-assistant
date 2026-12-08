import AVFoundation
import Foundation
import Speech

/// Apple's on-device speech recognition for questions. Every request requires on-device recognition, so audio
/// never goes to Apple's servers; a language that cannot be recognised on this Mac is simply left out.
/// English, Arabic and Turkish are recognised side by side and the language that fits the speech wins
/// (`chooseTranscript`); when none is usable the caller asks Whisper instead. With VOICE_APPLE_MODE=english only the
/// English recogniser runs and its result must pass `trustedEnglish`.
let dictationLocales = ["en-US", "ar-SA", "tr-TR"]

/// The languages that have no on-device recogniser on this Mac, for the doctor and for the choice below.
func missingOnDeviceLocales() -> [String] {
    dictationLocales.filter { identifier in
        guard let recogniser = SFSpeechRecognizer(locale: Locale(identifier: identifier)) else { return true }
        return onDeviceProblem(available: recogniser.isAvailable, onDevice: recogniser.supportsOnDeviceRecognition) != nil
    }
}

/// The recognisers to run side by side, or none. They are used only when English, Arabic and Turkish all have
/// an on-device recogniser: with one missing, speech in that language would be guessed by another language's
/// recogniser and look confident, so every question goes to Whisper instead, as before.
private func onDeviceRecognisers(mode: AppleMode) -> [SFSpeechRecognizer] {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else { return [] }
    let missing = missingOnDeviceLocales()
    // English mode needs only en-US; the other languages are caught by the confidence check, not by a second recogniser.
    let wanted = mode == .english ? ["en-US"] : dictationLocales
    guard wanted.allSatisfy({ !missing.contains($0) }) else { return [] }
    return wanted.compactMap { SFSpeechRecognizer(locale: Locale(identifier: $0)) }
}

/// The mean confidence of the words. Zero when the recogniser reported none (partial results), which counts as unusable.
private func makeHeard(_ result: SFSpeechRecognitionResult, locale: String) -> Heard {
    let segments = result.bestTranscription.segments
    let total = segments.reduce(Float(0)) { $0 + $1.confidence }
    let confidence = segments.isEmpty ? 0 : total / Float(segments.count)
    return Heard(text: result.bestTranscription.formattedString, confidence: confidence, locale: locale, isFinal: result.isFinal, words: segments.map { $0.confidence })
}

/// Listens while the hotkey is held, on its own microphone tap, and has the text ready the moment it is let go.
/// The hotkey's own recording still runs for Whisper to use as the backup.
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

    /// False when nothing can run on-device (no permission, or no language available), so Whisper is used.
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
                    if error != nil || result?.isFinal == true { self.finished.insert(index) }
                    self.resolveIfDone()
                }
            })
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { cancel(); return false }
        let requests = self.requests
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            for request in requests { request.append(buffer) }
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            cancel()
            return false
        }
        return true
    }

    /// Stops listening and waits (at most two seconds) for the recognisers to finish. Nil means ask Whisper.
    func finish() async -> Heard? {
        stopEngine()
        return await withCheckedContinuation { continuation in
            queue.async {
                self.waiter = continuation
                self.ending = true
                self.resolveIfDone()
            }
            queue.asyncAfter(deadline: .now() + 2) { self.resolve() }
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
