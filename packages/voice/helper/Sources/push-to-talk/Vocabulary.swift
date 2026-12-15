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

/// The file's shape, version 1. Strict: a wrong type, a missing field, an unknown version or source, or a priority
/// outside 0 to 100 makes the whole file invalid. Fields this version does not know are ignored.
struct VocabularyFile: Decodable {
    var version: Int
    var generatedAt: String
    var terms: [VocabularyTerm]
}

struct VocabularyTerm: Decodable {
    enum Source: String, Decodable { case repo, branch, pr, person, terms, manual }
    /// How it is written. This is what goes to the recogniser.
    var term: String
    /// How it is said, and how the recogniser used to mishear it. Read for validation only: Apple's hints are written
    /// forms, and spoken forms would bias it towards writing "touch padel" instead of "TouchPadel".
    var spoken: [String]?
    var heardAs: [String]?
    var source: Source
    var priority: Int
}

/// What reading the vocabulary gave: the contextual strings, or why there are none (a code for the log).
enum VocabularyLoad: Equatable {
    case terms([String])
    /// "missing", "unreadable", "too_large", "not_json", "bad_version", "bad_shape", "bad_priority".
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

/// Reads vocabulary.json and keeps it until the file's modification date changes (the brain rewrites it hourly), so a
/// key press costs one `stat`, not a parse. Never throws and never blocks dictation: any problem gives no strings.
final class VocabularyStore: @unchecked Sendable {
    let url: URL?
    private let lock = NSLock()
    private var stamp: Date?
    private var cached: VocabularyLoad = .none("missing")
    private var loadedOnce = false

    init(url: URL?) { self.url = url }

    /// The current list, re-read only when the file changed. Logs a count or a code when that changes, never a term.
    func current() -> VocabularyLoad {
        lock.lock(); defer { lock.unlock() }
        guard let url else { return remember(.none("missing"), stamp: nil) }
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { return remember(.none("missing"), stamp: nil) }
        let modified = attributes[.modificationDate] as? Date
        if loadedOnce, modified == stamp { return cached }
        if let size = attributes[.size] as? Int, size > vocabularyFileLimit { return remember(.none("too_large"), stamp: modified) }
        guard let data = try? Data(contentsOf: url) else { return remember(.none("unreadable"), stamp: modified) }
        return remember(parseVocabulary(data), stamp: modified)
    }

    /// Called with `lock` held.
    private func remember(_ load: VocabularyLoad, stamp modified: Date?) -> VocabularyLoad {
        if !loadedOnce || load != cached {
            recognitionLog.notice("vocabulary: \(load.summary, privacy: .public)")
        }
        loadedOnce = true
        stamp = modified
        cached = load
        return load
    }
}
