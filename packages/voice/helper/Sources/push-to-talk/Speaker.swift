import AVFoundation

/// Reads the answer aloud on this Mac with the built-in voices, sentence by sentence as it is written,
/// so speaking starts before the answer is finished. Samantha for English, Majed for Arabic, Yelda for
/// Turkish: the same three voices the brain uses for the phone.
final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var buffer = SentenceBuffer()
    private var queued = 0
    private var finishedAdding = false
    /// Called on the main thread as each sentence starts, with its text, and once when the last one ends.
    var onSentence: ((String) -> Void)?
    var onDone: (() -> Void)?
    private(set) var spokeAnything = false

    private static let voices: [String: (name: String, locale: String)] = [
        "en": ("Samantha", "en-US"),
        "ar": ("Majed", "ar-001"),
        "tr": ("Yelda", "tr-TR"),
    ]

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    private func voice(for language: String) -> AVSpeechSynthesisVoice? {
        let wanted = Speaker.voices[language] ?? Speaker.voices["en"]!
        let prefix = String(wanted.locale.prefix(2))
        let installed = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix(prefix) }
        return installed.first { $0.name.hasPrefix(wanted.name) } ?? AVSpeechSynthesisVoice(language: wanted.locale) ?? installed.first
    }

    /// Starts a new answer. Anything still being spoken is cut off.
    func begin() {
        synthesizer.stopSpeaking(at: .immediate)
        buffer = SentenceBuffer()
        queued = 0
        finishedAdding = false
        spokeAnything = false
    }

    /// Adds streamed text. Whole sentences are queued to be spoken straight away.
    func add(_ text: String) {
        for sentence in buffer.add(text) { speak(sentence) }
    }

    /// The answer is complete: speak what is left. `fallback` is used when nothing was streamed at all.
    func finish(fallback: String? = nil) {
        if let rest = buffer.flush() { speak(rest) }
        if !spokeAnything, let fallback { speak(fallback) }
        finishedAdding = true
        if queued == 0 { DispatchQueue.main.async { self.onDone?() } }
    }

    /// Stops at once, for when the key is pressed again.
    func stop() {
        finishedAdding = true
        queued = 0
        synthesizer.stopSpeaking(at: .immediate)
    }

    private func speak(_ sentence: String) {
        let text = cleanForSpeech(sentence)
        guard !text.isEmpty else { return }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice(for: speechLanguage(text))
        queued += 1
        spokeAnything = true
        synthesizer.speak(utterance)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        let text = utterance.speechString
        DispatchQueue.main.async { self.onSentence?(text) }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async {
            self.queued = max(0, self.queued - 1)
            if self.queued == 0 && self.finishedAdding { self.onDone?() }
        }
    }
}
