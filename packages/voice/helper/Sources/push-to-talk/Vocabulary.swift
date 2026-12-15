import Foundation

// Majed's words for the recogniser: repo names, branches, people, Kagu OS terms. The brain writes them hourly to
// <data dir>/vocabulary.json, and the hotkey passes the top ones to Apple's recogniser as contextual strings, so
// "offload", "TouchPadel" or "Kagu OS" are expected instead of guessed.
//
// The terms are untrusted data: some come from PR titles and Kagu OS names. They are only ever handed to the
// recogniser as contextual strings. They are never logged, never shown, and never acted on.

/// Apple: "Limit the total number of phrases across all tags to no more than 100" (AnalysisContext.contextualStrings).
let vocabularyLimit = 100
/// A longer term is dropped, not cut: half a name is a worse hint than none, and Apple advises one or two words.
let vocabularyTermLength = 60
/// A file over this size is treated as no vocabulary (100 terms with their forms are a few kilobytes).
let vocabularyFileLimit = 1_000_000

/// The file's shape, version 1, as the contract fixes it. Strict: a missing field, a wrong type, an unknown version
/// or source, a `generatedAt` that is not an ISO 8601 date, a `spoken` list that is empty or not lowercase, or a
/// priority that is not a whole number from 0 to 100 makes the whole file invalid. Fields it does not know are ignored.
struct VocabularyFile: Decodable {
    var version: Int
    var generatedAt: String
    var terms: [VocabularyTerm]
}

struct VocabularyTerm: Decodable {
    enum Source: String, Decodable { case repo, branch, pr, person, terms, manual }
    /// How it is written. This is what goes to the recogniser.
    var term: String
    /// How it is said (at least one, lowercase), and how the recogniser used to mishear it. Validated only: Apple's
    /// hints are written forms, and spoken forms would bias it towards writing "touch padel" instead of "TouchPadel".
    var spoken: [String]
    var heardAs: [String]
    var source: Source
    var priority: Int
}

/// True for an ISO 8601 date and time, with or without fractional seconds ("2026-12-15T10:00:00Z").
func isISO8601Date(_ text: String) -> Bool {
    let plain = ISO8601DateFormatter()
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return plain.date(from: text) != nil || fractional.date(from: text) != nil
}

/// What reading the vocabulary gave: the contextual strings, or why there are none (a code for the log).
enum VocabularyLoad: Equatable {
    case terms([String])
    /// "missing", "not_a_file", "unreadable", "too_large", "not_json", "bad_version", "bad_shape", "bad_date",
    /// "bad_spoken", "bad_priority".
    case none(String)

    var strings: [String] {
        if case .terms(let list) = self { return list }
        return []
    }

    /// For the log and `--check`: a count or a code, never a term.
    var summary: String {
        switch self {
        case .terms(let list): return "\(list.count) terms"
        case .none(let code): return "none (\(code))"
        }
    }
}

/// Cleans one term for the recogniser: control and format characters (including bidirectional overrides and
/// zero-width marks) are dropped, runs of spaces become one, and a term that is then empty or longer than
/// `vocabularyTermLength` characters is dropped (nil).
func cleanVocabularyTerm(_ raw: String) -> String? {
    let kept = raw.unicodeScalars.filter { scalar in
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .surrogate, .unassigned: return false
        default: return true
        }
    }
    let text = String(String.UnicodeScalarView(kept))
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
    guard !text.isEmpty, text.count <= vocabularyTermLength else { return nil }
    return text
}

/// Parses the file's bytes into at most `vocabularyLimit` contextual strings: highest priority first (the file is
/// sorted already; a stable sort here keeps a hand-edited file right too), cleaned, without repeats.
func parseVocabulary(_ data: Data) -> VocabularyLoad {
    if data.count > vocabularyFileLimit { return .none("too_large") }
    struct Versioned: Decodable { var version: Int }
    guard (try? JSONSerialization.jsonObject(with: data)) != nil else { return .none("not_json") }
    // The version first, so a newer file with another shape says so instead of "bad_shape".
    guard let versioned = try? JSONDecoder().decode(Versioned.self, from: data), versioned.version == 1 else { return .none("bad_version") }
    guard let file = try? JSONDecoder().decode(VocabularyFile.self, from: data) else { return .none("bad_shape") }
    guard isISO8601Date(file.generatedAt) else { return .none("bad_date") }
    guard file.terms.allSatisfy({ !$0.spoken.isEmpty && $0.spoken.allSatisfy { !$0.isEmpty && $0.lowercased() == $0 } }) else { return .none("bad_spoken") }
    guard file.terms.allSatisfy({ (0...100).contains($0.priority) }) else { return .none("bad_priority") }
    let ranked = file.terms.enumerated().sorted { a, b in
        a.element.priority != b.element.priority ? a.element.priority > b.element.priority : a.offset < b.offset
    }
    var seen = Set<String>()
    var out: [String] = []
    for (_, entry) in ranked {
        guard let term = cleanVocabularyTerm(entry.term), seen.insert(term.lowercased()).inserted else { continue }
        out.append(term)
        if out.count == vocabularyLimit { break }
    }
    return .terms(out)
}

/// The data folder, as the brain resolves it (apps/brain/src/config.ts: `path.resolve(REPO_ROOT, BRAIN_DATA_DIR ?? "data")`):
/// an absolute BRAIN_DATA_DIR is used as it is, a relative one is under the repo root.
func dataDirectory(repoRoot: URL, brainDataDir: String?) -> URL {
    let setting = (brainDataDir ?? "").trimmingCharacters(in: .whitespaces)
    let dir = setting.isEmpty ? "data" : setting
    if dir.hasPrefix("/") { return URL(fileURLWithPath: dir).standardizedFileURL }
    return repoRoot.appendingPathComponent(dir).standardizedFileURL
}

/// What reading a vocabulary file found on disk, before parsing. Symlinks are followed and the checks (a regular
/// file, the size cap, the modification date) apply to the file they lead to.
struct VocabularyFileState: Equatable {
    /// The file after following symlinks.
    var resolved: URL
    var modified: Date?
    /// A code when the file cannot be used ("missing", "not_a_file", "too_large"), else nil.
    var problem: String?
}

func vocabularyFileState(_ url: URL) -> VocabularyFileState {
    let resolved = url.resolvingSymlinksInPath()
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: resolved.path) else {
        return VocabularyFileState(resolved: resolved, modified: nil, problem: "missing")
    }
    let modified = attributes[.modificationDate] as? Date
    guard attributes[.type] as? FileAttributeType == .typeRegular else { return VocabularyFileState(resolved: resolved, modified: modified, problem: "not_a_file") }
    if let size = attributes[.size] as? Int, size > vocabularyFileLimit { return VocabularyFileState(resolved: resolved, modified: modified, problem: "too_large") }
    return VocabularyFileState(resolved: resolved, modified: modified, problem: nil)
}

/// Reads vocabulary.json and keeps it until the file's modification date changes (the brain rewrites it hourly).
/// The app never reads it on the main thread: `snapshot()` hands back what is kept and re-checks the file in the
/// background, so a key press costs nothing. Never throws and never blocks dictation: any problem gives no strings.
final class VocabularyStore: @unchecked Sendable {
    let url: URL?
    private let lock = NSLock()
    private var stamp: (path: String, modified: Date?)?
    private var cached: VocabularyLoad = .none("missing")
    private var loadedOnce = false
    private let queue = DispatchQueue(label: "vocabulary", qos: .utility)

    init(url: URL?) { self.url = url }

    /// What is kept now, at once, and a background re-check for the next press. For the app.
    func snapshot() -> VocabularyLoad {
        lock.lock(); let kept = cached; lock.unlock()
        refreshInBackground()
        return kept
    }

    func refreshInBackground() {
        queue.async { _ = self.current() }
    }

    /// Re-checks the file and returns the list, re-reading it only when it changed. Reads the disk: for the
    /// background queue, `--check` and `--dictate-test`. Logs a count or a code when that changes, never a term.
    func current() -> VocabularyLoad {
        guard let url else { return remember(.none("missing"), stamp: nil) }
        let state = vocabularyFileState(url)
        let key = (path: state.resolved.path, modified: state.modified)
        lock.lock()
        let unchanged = loadedOnce && stamp?.path == key.path && stamp?.modified == key.modified && state.modified != nil
        let kept = cached
        lock.unlock()
        if unchanged { return kept }
        if let problem = state.problem { return remember(.none(problem), stamp: key) }
        guard let data = try? Data(contentsOf: state.resolved) else { return remember(.none("unreadable"), stamp: key) }
        return remember(parseVocabulary(data), stamp: key)
    }

    private func remember(_ load: VocabularyLoad, stamp key: (path: String, modified: Date?)?) -> VocabularyLoad {
        lock.lock(); defer { lock.unlock() }
        if !loadedOnce || load != cached {
            recognitionLog.notice("vocabulary: \(load.summary, privacy: .public)")
        }
        loadedOnce = true
        stamp = key
        cached = load
        return load
    }
}
