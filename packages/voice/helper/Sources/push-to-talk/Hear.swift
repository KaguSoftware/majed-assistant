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
        request.contextualStrings = [defaultWakePhrase.capitalized, wakeWords(defaultWakePhrase).last?.capitalized ?? ""]
        recognizer.recognitionTask(with: request) { result, error in
            if let result, result.isFinal {
                var lines = ["on-device: \(recognizer.supportsOnDeviceRecognition)"]
                lines += result.transcriptions.map { "heard: \($0.formattedString)" }
                lines.append("wakes: \(result.transcriptions.contains { heardWakePhrase($0.formattedString) } ? "yes" : "no")")
                finish(lines, 0)
            } else if let error {
                finish(["failed: \(error.localizedDescription)"], 1)
            }
        }
    }
    dispatchMain()
}
