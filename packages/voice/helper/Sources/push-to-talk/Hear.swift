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

/// Plays a recorded clip into the hotkey's live recogniser at normal speed, as if the key were held for its length,
/// then lets go and recognises the whole clip the way the fallback does. Writes every result Apple sent along the
/// way (with its text: the clip is a test recording, not a real question) and what the helper would have done.
/// `push-to-talk --dictate-test clip.m4a [--out result.txt]`
func runDictateTest(audioPath: String, outPath: String?) -> Never {
    var lines: [String] = []
    let lock = NSLock()
    func note(_ line: String) { lock.lock(); lines.append(line); lock.unlock() }
    func finish(_ code: Int32) -> Never {
        lock.lock(); let text = lines.joined(separator: "\n") + "\n"; lock.unlock()
        if let outPath { try? text.write(toFile: outPath, atomically: true, encoding: .utf8) } else { print(text, terminator: "") }
        exit(code)
    }
    let settings = Settings.load()
    SFSpeechRecognizer.requestAuthorization { status in
        guard status == .authorized else { note("not allowed: speech recognition permission is \(status.rawValue)"); finish(1) }
        Task {
            let url = URL(fileURLWithPath: audioPath)
            guard let file = try? AVAudioFile(forReading: url) else { note("could not read \(audioPath)"); finish(1) }
            let format = file.processingFormat
            let seconds = Double(file.length) / format.sampleRate
            note(String(format: "clip %.1fs, mode %@, minimum %.2f", seconds, settings.appleMode.rawValue, settings.appleMinConfidence))
            let began = ProcessInfo.processInfo.systemUptime
            let at = { String(format: "%5.2fs", ProcessInfo.processInfo.systemUptime - began) }
            let live = LiveDictation(mode: settings.appleMode, minimum: settings.appleMinConfidence)
            live.onResult = { index, result in
                let segments = result.bestTranscription.segments
                let first = segments.first.map { String(format: "%.2f", $0.timestamp) } ?? "-"
                let confidences = segments.map { String(format: "%.2f", $0.confidence) }.joined(separator: " ")
                note("\(at()) live[\(index)] \(result.isFinal ? "FINAL  " : "partial") \(segments.count) segs from \(first)s: \"\(result.bestTranscription.formattedString)\" [\(confidences)]")
            }
            guard live.startRecognisers() else { note("no on-device recogniser"); finish(1) }
            let frames: AVAudioFrameCount = 2048
            let pace = Double(frames) / format.sampleRate
            while let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames), (try? file.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0 {
                live.feed(buffer)
                try? await Task.sleep(nanoseconds: UInt64(pace * 1_000_000_000))
            }
            note("\(at()) key let go")
            let chosen = await live.finish(wait: liveWaitSeconds(recordSeconds: seconds))
            note("\(at()) live chose: \(chosen.map { "\"\($0.text)\"" } ?? "nothing usable")")
            guard let audio = try? Data(contentsOf: url) else { finish(1) }
            let results = await recogniseRecording(audio, mode: settings.appleMode, limit: 15)
            for heard in results { note("\(at()) recording: \"\(heard.text)\" — \(describeResult(heard, mode: settings.appleMode, minimum: settings.appleMinConfidence))") }
            if results.isEmpty { note("\(at()) recording: no result") }
            let fallback = chooseApple(results, mode: settings.appleMode, minimum: settings.appleMinConfidence)
            note("old engine would: \(chosen != nil ? "send the live text" : fallback != nil ? "send the recording's text" : "say \"I didn't catch that\"")")
            if #available(macOS 26.0, *) {
                let installed = await DictationTranscriber.installedLocales.map { $0.identifier }.sorted()
                note("new engine: installed \(installed.joined(separator: ", ")); en-US ready: \(await AnalyzerDictation.isReady())")
                if !(await AnalyzerDictation.isReady()) { await AnalyzerDictation.installIfNeeded() }
                let fresh = AnalyzerDictation()
                let liveStart = ProcessInfo.processInfo.systemUptime
                // Like a key press: audio starts at once, while the analyzer is still getting ready.
                let starting = Task { await fresh.startAnalyzer() }
                guard let replay = try? AVAudioFile(forReading: url) else { finish(1) }
                while let buffer = AVAudioPCMBuffer(pcmFormat: replay.processingFormat, frameCapacity: frames), (try? replay.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0 {
                    fresh.feed(buffer)
                    try? await Task.sleep(nanoseconds: UInt64(pace * 1_000_000_000))
                }
                guard await starting.value else { note("new engine: could not start"); finish(1) }
                let letGo = ProcessInfo.processInfo.systemUptime
                let heard = await fresh.finish(wait: 8)
                let after = String(format: "%.2fs after letting go", ProcessInfo.processInfo.systemUptime - letGo)
                _ = liveStart
                if let heard {
                    note("new engine live (\(after)): \"\(heard.text)\"")
                    note("new engine words: [\(heard.words.map { String(format: "%.2f", $0) }.joined(separator: " "))]")
                    note("new engine verdict: \(describeResult(heard, mode: settings.appleMode, minimum: settings.appleMinConfidence))")
                } else {
                    note("new engine live (\(after)): nothing")
                }
                let whole = await analyzeRecording(audio)
                note("new engine recording: \(whole.map { "\"\($0.text)\" — \(describeResult($0, mode: settings.appleMode, minimum: settings.appleMinConfidence))" } ?? "nothing")")
            }
            finish(0)
        }
    }
    dispatchMain()
}
