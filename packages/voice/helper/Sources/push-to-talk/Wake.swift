import AVFoundation
import Speech

/// Listens for the wake phrase ("Hey Vahide" unless VOICE_WAKE_PHRASE says otherwise) and then records the question that follows, until you stop talking.
///
/// The phrase is recognised on this Mac by Apple's on-device recogniser, and if on-device recognition is not
/// available the listener refuses to start rather than use Apple's servers. Nothing is written to disk while it
/// waits, but the last 15 seconds of audio sit in memory, because the recogniser can report the phrase seconds
/// after it was said and the recording starts where the phrase began. The question goes to the brain on this Mac
/// (127.0.0.1), like a push-to-talk recording; only the words after the phrase in its transcript are sent on to
/// the chat, where they are logged like a typed question.
final class WakeListener {
    /// The phrase was heard and the question is being recorded.
    var onWake: (() -> Void)?
    /// How loud the microphone is while the question is recorded, 0 to 1.
    var onLevel: ((CGFloat) -> Void)?
    /// The question, as an m4a recording that starts just before the phrase.
    var onQuestion: ((Data) -> Void)?
    /// The phrase was heard but no question followed.
    var onNothing: (() -> Void)?
    /// The microphone changed while a question was being recorded, so the question was dropped.
    var onDropped: (() -> Void)?
    /// It could not start, with the reason in plain words.
    var onProblem: ((String) -> Void)?

    private let phrase: String
    private let engine = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    /// Read on the audio thread and replaced on the main thread, so every access goes through the lock.
    private let requestLock = NSLock()
    private var guardedRequest: SFSpeechAudioBufferRecognitionRequest?
    private var request: SFSpeechAudioBufferRecognitionRequest? {
        get { requestLock.lock(); defer { requestLock.unlock() }; return guardedRequest }
        set { requestLock.lock(); guardedRequest = newValue; requestLock.unlock() }
    }
    private var task: SFSpeechRecognitionTask?
    private var refresh: Timer?
    private var configObserver: NSObjectProtocol?

    private var mode: WakeMode = .stopped

    /// The last `keepRecent` seconds of audio, kept in memory only while waiting.
    private var recent: [(buffer: AVAudioPCMBuffer, at: TimeInterval)] = []
    private var captured: [AVAudioPCMBuffer] = []
    private var wokeAt: TimeInterval = 0
    private var heardQuestion = false
    private var quietSince: TimeInterval?
    /// A slow average of the room's level, so "quiet" adapts to the room.
    private var roomLevel: Float = -50

    /// The recogniser reports the phrase a moment after it was said, sometimes seconds after, so recent audio is kept
    /// and the recording starts where the phrase began. `preRoll` is used when the recogniser gives no timing.
    private let keepRecent: TimeInterval = 15
    private let preRoll: TimeInterval = 4
    private var taskStartedAt: TimeInterval = 0
    /// For `--wake-test`: how long before it was recognised the phrase had started, when the recogniser said.
    private(set) var lastPhraseLag: TimeInterval?
    private let quietToStop: TimeInterval = 1.3
    private let waitForQuestion: TimeInterval = 6
    private let longestQuestion: TimeInterval = 30

    var isRunning: Bool { mode != .stopped }

    init(phrase: String) {
        self.phrase = phrase
    }

    // ── Start and stop ────────────────────────────────────────────────────────

    /// Asks for the two permissions if needed, then starts listening. Problems go to `onProblem`.
    func start() {
        guard mode == .stopped else { return }
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else {
                    self.onProblem?("Speech recognition is off. Allow Push to Talk in System Settings > Privacy & Security > Speech Recognition.")
                    return
                }
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async {
                        guard granted else {
                            self.onProblem?("The microphone is switched off. Allow Push to Talk in System Settings > Privacy & Security > Microphone.")
                            return
                        }
                        self.startEngine()
                    }
                }
            }
        }
    }

    private func startEngine() {
        guard mode == .stopped else { return }
        if let problem = onDeviceProblem(available: recognizer?.isAvailable ?? false, onDevice: recognizer?.supportsOnDeviceRecognition ?? false) {
            onProblem?("\(problem) The wake phrase stays off.")
            return
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            onProblem?("No microphone was found.")
            return
        }
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in self?.ingest(buffer) }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            onProblem?("The microphone could not be opened.")
            return
        }
        if configObserver == nil {
            // Plugging in headphones or changing the microphone stops the engine; start it again.
            configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                guard let self else { return }
                let change = microphoneChange(self.mode)
                if change == .ignore { return }
                self.stop()
                self.startEngine()
                switch change {
                case .restart(paused: true): self.pause()
                case .restartAndDropQuestion: self.onDropped?()
                default: break
                }
            }
        }
        mode = .waiting
        beginRecognition()
        // A fresh recognition task every so often keeps its transcript short and its memory small.
        refresh = Timer.scheduledTimer(withTimeInterval: 40, repeats: true) { [weak self] _ in
            guard let self, self.mode == .waiting else { return }
            self.beginRecognition()
        }
    }

    /// One buffer of audio, from the microphone or from a test clip.
    private func ingest(_ buffer: AVAudioPCMBuffer) {
        // The recogniser takes the live buffer; everything else works on a copy, on the main thread.
        request?.append(buffer)
        guard let copy = WakeListener.copy(buffer) else { return }
        let level = WakeListener.decibels(copy)
        DispatchQueue.main.async { self.heard(copy, level: level) }
    }

    /// Plays a recorded clip into the listener at normal speed instead of the microphone, followed by a few seconds of silence.
    /// For `--wake-test`: the same recognition, pre-roll and end-of-speech rules run, with no microphone and no brain.
    func startFromFile(_ url: URL) throws {
        if let problem = onDeviceProblem(available: recognizer?.isAvailable ?? false, onDevice: recognizer?.supportsOnDeviceRecognition ?? false) {
            throw NSError(domain: "wake", code: 1, userInfo: [NSLocalizedDescriptionKey: problem])
        }
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        mode = .waiting
        beginRecognition()
        DispatchQueue.global(qos: .userInitiated).async {
            let frames: AVAudioFrameCount = 4096
            let pace = Double(frames) / format.sampleRate
            while let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), (try? file.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0 {
                self.ingest(buffer)
                Thread.sleep(forTimeInterval: pace)
            }
            for _ in 0..<Int(10 / pace) {
                guard let quiet = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { break }
                quiet.frameLength = frames
                self.ingest(quiet)
                Thread.sleep(forTimeInterval: pace)
            }
        }
    }

    func stop() {
        refresh?.invalidate()
        refresh = nil
        endRecognition()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        recent.removeAll()
        captured.removeAll()
        mode = .stopped
    }

    /// Stops listening for the phrase while the assistant is busy (a hotkey recording, thinking, speaking), so it never wakes itself.
    func pause() {
        guard mode == .waiting || mode == .capturing else { return }
        endRecognition()
        captured.removeAll()
        mode = .paused
    }

    /// Goes back to waiting for the phrase.
    func resume() {
        guard mode == .paused else { return }
        recent.removeAll()
        mode = .waiting
        beginRecognition()
    }

    // ── The phrase ────────────────────────────────────────────────────────────

    private func beginRecognition() {
        endRecognition()
        guard let recognizer else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        // This tells the recogniser to expect the phrase, which matters most for a name that is not an English word.
        request.contextualStrings = [phrase, phrase.split(separator: " ").last.map(String.init) ?? phrase].map { $0.capitalized }
        self.request = request
        taskStartedAt = ProcessInfo.processInfo.systemUptime
        let phrase = self.phrase
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            // Only a yes or no and a time leave this callback: what was said while waiting is never stored or shown.
            var woke = false
            var phraseOffset: TimeInterval?
            for transcription in result?.transcriptions ?? [] where !woke {
                let segments = transcription.segments
                // One recognised segment can hold more than one word, so match on the words and then find the segment.
                let words = segments.map { wakeWords($0.substring) }
                if let index = wakePhraseIndex(words.flatMap { $0 }, phrase: phrase) {
                    woke = true
                    var seen = 0
                    for (i, group) in words.enumerated() {
                        if index < seen + group.count {
                            // Timings are from the start of this recognition task. Zero means the recogniser did not say.
                            if segments[i].timestamp > 0 || i == 0 && segments[i].duration > 0 { phraseOffset = segments[i].timestamp }
                            break
                        }
                        seen += group.count
                    }
                } else if heardWakePhrase(transcription.formattedString, phrase: phrase) {
                    woke = true
                }
            }
            let ended = error != nil || (result?.isFinal ?? false)
            DispatchQueue.main.async {
                guard let self, self.request === request, self.mode == .waiting else { return }
                if woke {
                    self.wake(phraseOffset: phraseOffset)
                } else if ended {
                    // The recogniser closes a task after a pause in speech or on an error. Start the next one.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        if self.mode == .waiting && self.request === request { self.beginRecognition() }
                    }
                }
            }
        }
    }

    private func endRecognition() {
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
    }

    private func wake(phraseOffset: TimeInterval?) {
        endRecognition()
        let now = ProcessInfo.processInfo.systemUptime
        // Start the recording just before the phrase when the recogniser said when that was; otherwise a fixed stretch back.
        let from = phraseOffset.map { taskStartedAt + $0 - 0.4 } ?? (now - preRoll)
        lastPhraseLag = phraseOffset.map { now - (taskStartedAt + $0) }
        captured = recent.filter { $0.at >= from }.map { $0.buffer }
        recent.removeAll()
        wokeAt = now
        heardQuestion = false
        quietSince = nil
        mode = .capturing
        onWake?()
    }

    // ── The question ──────────────────────────────────────────────────────────

    private func heard(_ buffer: AVAudioPCMBuffer, level: Float) {
        let now = ProcessInfo.processInfo.systemUptime
        switch mode {
        case .waiting:
            recent.append((buffer, now))
            while let first = recent.first, now - first.at > keepRecent { recent.removeFirst() }
            // Follow the room slowly, and faster downwards, so a loud moment does not raise the bar for long.
            roomLevel += (level - roomLevel) * (level < roomLevel ? 0.2 : 0.02)
        case .capturing:
            captured.append(buffer)
            let sinceWake = now - wokeAt
            let speaking = level > max(roomLevel + 9, -42)
            onLevel?(CGFloat(max(0, min(1, (level + 50) / 50))))
            if speaking {
                // The first moments may still be the end of the phrase itself.
                if sinceWake > 0.25 { heardQuestion = true }
                quietSince = nil
            } else if quietSince == nil {
                quietSince = now
            }
            let quietFor = quietSince.map { now - $0 } ?? 0
            if heardQuestion && quietFor >= quietToStop || sinceWake >= longestQuestion {
                finishQuestion()
            } else if !heardQuestion && sinceWake >= waitForQuestion {
                captured.removeAll()
                mode = .paused
                onNothing?()
            }
        case .paused, .stopped:
            break
        }
    }

    private func finishQuestion() {
        let buffers = captured
        captured.removeAll()
        mode = .paused
        guard let first = buffers.first, let data = WakeListener.encode(buffers, format: first.format) else {
            onNothing?()
            return
        }
        onQuestion?(data)
    }

    // ── Audio helpers ─────────────────────────────────────────────────────────

    /// The engine reuses its buffer, so anything kept has to be a copy.
    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength),
              let from = buffer.floatChannelData, let to = copy.floatChannelData
        else { return nil }
        copy.frameLength = buffer.frameLength
        for channel in 0..<Int(buffer.format.channelCount) {
            memcpy(to[channel], from[channel], Int(buffer.frameLength) * MemoryLayout<Float>.size)
        }
        return copy
    }

    /// The loudness of a buffer in decibels: about -60 for silence, 0 for as loud as it gets.
    private static func decibels(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return -60 }
        var sum: Float = 0
        let samples = data[0]
        for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        return max(-60, 20 * log10(max(rms, 0.000_001)))
    }

    /// Writes the buffers to a small AAC file and returns its bytes. The file is deleted straight away.
    private static func encode(_ buffers: [AVAudioPCMBuffer], format: AVAudioFormat) -> Data? {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("wake-\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: Int(format.channelCount),
            AVEncoderBitRateKey: 64_000,
        ]
        do {
            // The file is closed when it goes out of scope, before it is read back.
            try autoreleasepool {
                let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
                for buffer in buffers { try file.write(from: buffer) }
            }
            return try Data(contentsOf: url)
        } catch {
            return nil
        }
    }
}
