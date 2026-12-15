import AVFoundation
import Foundation
import Speech

/// Plays a recorded clip into the wake listener and reports what happened: whether it woke, how long the recorded
/// question is, and where it was saved. `push-to-talk --wake-test clip.m4a --out result.txt --question question.m4a`
func runWakeTest(audioPath: String, phrase: String, outPath: String?, questionPath: String?) -> Never {
    func finish(_ lines: [String], _ code: Int32) -> Never {
        let text = lines.joined(separator: "\n") + "\n"
        if let outPath { try? text.write(toFile: outPath, atomically: true, encoding: .utf8) } else { print(text, terminator: "") }
        exit(code)
    }
    let started = Date()
    let since = { String(format: "%.1fs", Date().timeIntervalSince(started)) }
    var lines: [String] = []
    let listener = WakeListener(phrase: phrase)
    listener.onWake = {
        let lag = listener.lastPhraseLag.map { String(format: "the phrase had started %.1fs earlier", $0) } ?? "the recogniser gave no timing"
        lines.append("woke at \(since()); \(lag)")
    }
    listener.onQuestion = { audio in
        lines.append("question recorded, ended at \(since()), \(audio.count) bytes")
        if let questionPath { try? audio.write(to: URL(fileURLWithPath: questionPath)) }
        finish(lines, 0)
    }
    listener.onNothing = {
        lines.append("woke, but no question followed (gave up at \(since()))")
        finish(lines, 0)
    }
    SFSpeechRecognizer.requestAuthorization { status in
        DispatchQueue.main.async {
            guard status == .authorized else { finish(["not allowed: speech recognition permission is \(status.rawValue)"], 1) }
            do {
                try listener.startFromFile(URL(fileURLWithPath: audioPath))
            } catch {
                finish(["failed: \(error.localizedDescription)"], 1)
            }
            let length = (try? AVAudioFile(forReading: URL(fileURLWithPath: audioPath))).map { Double($0.length) / $0.processingFormat.sampleRate } ?? 10
            DispatchQueue.main.asyncAfter(deadline: .now() + length + 12) {
                finish(lines.isEmpty ? ["did not wake"] : lines + ["no end of question found"], 0)
            }
        }
    }
    dispatchMain()
}

/// Runs Apple's on-device recogniser over a recorded file and writes what it heard, one alternative per line.
/// It refuses to run when recognition cannot happen on this Mac.
/// For checking how the wake phrase is heard, with no microphone. `push-to-talk --hear clip.m4a --out heard.txt`
func runHear(audioPath: String, outPath: String?) -> Never {
    func finish(_ lines: [String], _ code: Int32) -> Never {
        let text = lines.joined(separator: "\n") + "\n"
        if let outPath { try? text.write(toFile: outPath, atomically: true, encoding: .utf8) } else { print(text, terminator: "") }
        exit(code)
    }
    SFSpeechRecognizer.requestAuthorization { status in
        guard status == .authorized else { finish(["not allowed: speech recognition permission is \(status.rawValue)"], 1) }
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        // Like the wake listener, it never falls back to Apple's servers.
        if let problem = onDeviceProblem(available: recognizer?.isAvailable ?? false, onDevice: recognizer?.supportsOnDeviceRecognition ?? false) {
            finish(["refused: \(problem)"], 1)
        }
        guard let recognizer else { finish(["refused: the en-US recogniser is not available"], 1) }
        let request = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: audioPath))
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        let phrase = Settings.load().wakePhrase
        request.contextualStrings = [phrase.capitalized, wakeWords(phrase).last?.capitalized ?? ""]
        recognizer.recognitionTask(with: request) { result, error in
            if let result, result.isFinal {
                var lines = ["on-device: \(recognizer.supportsOnDeviceRecognition)"]
                lines += result.transcriptions.map { "heard: \($0.formattedString)" }
                lines.append("wakes: \(result.transcriptions.contains { heardWakePhrase($0.formattedString, phrase: phrase) } ? "yes" : "no")")
                finish(lines, 0)
            } else if let error {
                finish(["failed: \(error.localizedDescription)"], 1)
            }
        }
    }
    dispatchMain()
}

/// Plays a recorded clip into one language key's recogniser at normal speed, as if the key were held for its length,
/// with the same engine, hints and vocabulary the key uses, then lets go. Then recognises the whole clip the way the
/// hotkey's second try does. Writes every result Apple sent along the way (with its text: the clip is a test
/// recording, not a real question) and the outcome the hotkey would act on: the live result, or the whole clip's
/// when nothing came live. Lines the bake-off harness reads (ENGINE is "new" or "old"):
///   ENGINE engine live (0.12s after letting go): "<text>"        ("" when nothing was heard)
///   ENGINE engine recording: "<text>" — <describeHotkeyResult>   (for example `en-US final, 2 words, average 0.81, lowest 0.62: used`)
///   onset peak -41.2 dB, speech at start: no (threshold -30.0 dBFS)
///   outcome: used | used, not sure (…) | held back, unsure approval (…) | held back, clipped start (…)
///            | asked to say it again | not on this Mac
/// It never asks for the speech-recognition permission (a prompt from a process with no window hangs): the new engine
/// does not need it, and the older one is refused with a line saying so.
/// The whole clip is always recognised too, for the harness; the outcome follows the hotkey's own rule
/// (`needsWholeRecording`, `pickHotkeyHeard`).
/// `push-to-talk --dictate-test clip.m4a [--locale en|ar|tr] [--vocabulary f.json | --no-vocabulary]
///  [--short-form | --no-short-form] [--out result.txt]`
func runDictateTest(_ options: DictateTestOptions) -> Never {
    var lines: [String] = []
    let lock = NSLock()
    func note(_ line: String) { lock.lock(); lines.append(line); lock.unlock() }
    func finish(_ code: Int32) -> Never {
        lock.lock(); let text = lines.joined(separator: "\n") + "\n"; lock.unlock()
        if let outPath = options.out { try? text.write(toFile: outPath, atomically: true, encoding: .utf8) } else { print(text, terminator: "") }
        exit(code)
    }
    let language = options.language
    var settings = Settings.load()
    if let shortForm = options.shortForm { settings.shortForm = shortForm }
    let quote = { (heard: Heard?) in "\"\(heard?.text ?? "")\"" }
    // However Apple behaves, the test ends: what was found so far is written.
    DispatchQueue.global().asyncAfter(deadline: .now() + 120) { note("gave up after 120s"); finish(3) }
    Task {
        let permission = SFSpeechRecognizer.authorizationStatus()
        note("speech recognition permission: \(permission == .authorized ? "allowed" : "not allowed (\(permission.rawValue)); the older engine cannot run, the new one does not need it")")
        let url = URL(fileURLWithPath: options.clip)
        guard let file = try? AVAudioFile(forReading: url) else { note("could not read \(options.clip)"); finish(1) }
        let format = file.processingFormat
        let seconds = Double(file.length) / format.sampleRate
        if #available(macOS 26.0, *) {
            // As at launch: the English model is fetched if missing; another language is only checked here.
            if language == .en { await AnalyzerDictation.installIfNeeded() }
            NewEngine.shared.set(language, ready: await AnalyzerDictation.isReady(locale: Locale(identifier: language.locale)))
        }
        let vocabulary: VocabularyLoad
        switch options.vocabulary {
        case .dataDir:
            vocabulary = VocabularyStore(url: settings.vocabularyFile).current()
            note("vocabulary \(settings.vocabularyFile?.path ?? "no repo root found"): \(vocabulary.summary)")
        case .file(let path):
            vocabulary = VocabularyStore(url: URL(fileURLWithPath: path)).current()
            note("vocabulary \(path) (--vocabulary): \(vocabulary.summary)")
        case .none:
            vocabulary = .none("off")
            note("vocabulary off (--no-vocabulary)")
        }
        let engine = hotkeyEngine(language)
        note(String(format: "clip %.1fs, locale %@ (%@), engine %@, short form %@", seconds, language.rawValue, language.locale, "\(engine)", settings.shortForm ? "on" : "off"))
        guard engine != .missing else {
            note("new engine: the \(language.locale) model is not installed; old engine: not on this Mac or not allowed")
            note("outcome: not on this Mac (the panel would say so)")
            finish(1)
        }
        // The clip is fed directly, so the onset is the clip's own first 150 ms, measured as the tap does.
        let onset = OnsetMeter()
        if let head = try? AVAudioFile(forReading: url) {
            while let buffer = AVAudioPCMBuffer(pcmFormat: head.processingFormat, frameCapacity: 2048), (try? head.read(into: buffer, frameCount: 2048)) != nil, buffer.frameLength > 0 {
                onset.add(buffer)
                let now = onset.reading
                if now.windowFull || now.unknown { break }
            }
        }
        let onsetNow = onsetState(onset.reading, settings: settings)
        note("\(describeOnset(onset.reading, settings: settings)) (threshold \(String(format: "%.1f", settings.onsetDB)) dBFS)")
        let name = engine == .new ? "new" : "old"
        let began = ProcessInfo.processInfo.systemUptime
        let at = { String(format: "%5.2fs", ProcessInfo.processInfo.systemUptime - began) }
        let listener = HotkeyListener(language: language, settings: settings, vocabulary: vocabulary.strings)
        guard listener.startForTest(onResult: { text in note("\(at()) piece: \"\(text)\"") }) else { note("could not start the \(language.locale) recogniser"); finish(1) }
        let frames: AVAudioFrameCount = 2048
        let pace = Double(frames) / format.sampleRate
        while let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), (try? file.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0 {
            listener.feed(buffer)
            try? await Task.sleep(nanoseconds: UInt64(pace * 1_000_000_000))
        }
        note("\(at()) key let go")
        let letGo = ProcessInfo.processInfo.systemUptime
        let live = await listener.finish(wait: liveWaitSeconds(recordSeconds: seconds))
        note("\(name) engine live (\(String(format: "%.2fs", ProcessInfo.processInfo.systemUptime - letGo)) after letting go): \(quote(live))")
        note("live verdict: \(describeHotkeyResult(live))")
        guard let audio = try? Data(contentsOf: url) else { finish(1) }
        let whole = await recogniseHotkeyRecording(audio, language: language, settings: settings, vocabulary: vocabulary.strings)
        note("\(name) engine recording: \(quote(whole)) — \(describeHotkeyResult(whole))")
        // What the hotkey acts on: the live result, or the whole recording when the hotkey would run it.
        let used = needsWholeRecording(live, engine: listener.kind) ? pickHotkeyHeard(live: live, whole: whole) : live
        if let used { note("words: [\(used.words.map { String(format: "%.2f", $0) }.joined(separator: " "))]") }
        let outcome = hotkeyOutcome(used)
        if case .holdBack(let text, let reason) = finishedPressAction(outcome, onset: onsetNow, cancelled: false, superseded: false) {
            let why = reason == .unsure ? "unsure approval" : reason == .clippedStart ? "clipped start" : "onset unknown"
            note("outcome: held back, \(why) (asked to say it again clearly)")
            note("text: \"\(text)\"")
            finish(0)
        }
        switch outcome {
        case .askAgain:
            note("outcome: asked to say it again")
        case .use(let text, let unsure):
            note("outcome: \(unsure ? "used, not sure (shown with a way to correct it)" : "used")")
            note("text: \"\(text)\"")
        }
        finish(0)
    }
    dispatchMain()
}
