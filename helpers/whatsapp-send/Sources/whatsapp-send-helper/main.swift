// WhatsApp send helper: the screen steps of an approved WhatsApp send, and
// nothing else. It is the only program that needs the Accessibility
// permission; the brain starts it with `open`.
//
//   whatsapp-send-helper status           installed, running, trusted, has a window. Reads no WhatsApp content.
//   whatsapp-send-helper request-access   shows the macOS Accessibility prompt for this helper
//   whatsapp-send-helper read-screen      reports what the front window shows      } each takes only
//   whatsapp-send-helper open-chat        opens the send's chat with its text typed } {draftId, code}
//                                          (a group: through WhatsApp's search, by its exact name)
//   whatsapp-send-helper press-send       presses send, after every check          } on stdin
//   whatsapp-send-helper self-test        checks its own rules; touches nothing
//
// The three steps never take a number, a text, a header or a deadline from
// whoever starts them. They take a draft id and a one-time code, ask the brain
// on 127.0.0.1 at the fixed port BRAIN_PORT for that step's input, and post
// their result back there. The brain answers only for a send it is running
// right now, once per code; a refusal means the helper does nothing at all.
//
// Before every request it checks who accepted its connection: the one process
// holding the socket whose local port is BRAIN_PORT and whose foreign port is
// the helper's own (getsockname). That process must also serve the brain's API
// port, and its chain up to launchd's pid for com.majed.assistant.brain (in this
// user's gui domain) must be the launcher chain: node and sh only, at most
// MAX_HOPS steps. So tools the brain starts for other work never qualify.
// Sockets come from libproc (the same data lsof reads), parents and names from
// proc_pidinfo and proc_pidpath, and launchd's pid from /bin/launchctl, by its
// absolute system path. If anything of this user's cannot be read, or the brain
// is not running under launchd, the helper does nothing and answers not_brain.
// Other users' processes cannot be read by anyone but root, and are skipped: an
// unreadable process can never be the positive match the check requires.
//
// It only ever acts on the app with bundle id net.whatsapp.WhatsApp, found by
// that id (no process id, path or URL is ever taken from the caller). It has no
// generic click, key or script command: anything else is refused.
//
// Output is one JSON object on stdout. Errors are {"error": CODE} on stderr with
// exit code 1, where CODE is one fixed word, never text from the input.

import AppKit
import ApplicationServices
import Foundation

let BUNDLE_ID = "net.whatsapp.WhatsApp"
let SEND_LABELS: Set<String> = ["Send", "Gönder", "إرسال"]
let CHAT_LIST_HEADINGS: Set<String> = ["Chats", "Search results", "Sohbetler", "Arama sonuçları", "الدردشات", "نتائج البحث"]
let LIST_ROLES: Set<String> = ["AXTable", "AXOutline", "AXList", "AXGrid"]
let MAX_ELEMENTS = 3000
let MAX_TEXT = 2000
let MAX_FIELD_VALUE = 70_000
/** The brain's send-step endpoint, on loopback. Fixed here: never a port or host from the caller. */
let BRAIN_PORT = 8790
let BRAIN_URL = "http://127.0.0.1:\(BRAIN_PORT)/step"
/** The brain's launchd job; only a process launchd started for it, or its descendant, may answer on BRAIN_PORT. */
let BRAIN_LABEL = "com.majed.assistant.brain"
/** The brain's API port. The process that accepts on BRAIN_PORT must also serve this one. */
let BRAIN_API_PORT = 8787
/** What may sit between launchd's job and the brain's process, and how many steps at most. */
let LAUNCHER_NAMES: Set<String> = ["node", "sh"]
let MAX_HOPS = 4

// --done FILE: written as the very last thing, on every exit path. The Node side
// starts this app with `open`, which cannot report when it finishes.
var donePath: String?
if let index = CommandLine.arguments.firstIndex(of: "--done"), index + 1 < CommandLine.arguments.count {
    donePath = CommandLine.arguments[index + 1]
    atexit {
        if let path = donePath { FileManager.default.createFile(atPath: path, contents: Data()) }
    }
}

enum Failure: String {
    case notTrusted = "not_trusted"
    case notRunning = "not_running"
    case noApp = "no_app"
    case badInput = "bad_input"
    case unknownCommand = "unknown_command"
    case openFailed = "open_failed"
    case pressFailed = "press_failed"
    case refused = "refused"
    case notBrain = "not_brain"
}

func fail(_ failure: Failure) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: ["error": failure.rawValue])
    FileHandle.standardError.write(data)
    FileHandle.standardError.write("\n".data(using: .utf8)!)
    exit(1)
}

func emit(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

// ── Input rules (pure, checked by self-test) ────────────────────────────────

func validPhone(_ phone: String) -> Bool {
    phone.count >= 6 && phone.count <= 15 && phone.allSatisfy { $0.isASCII && $0.isNumber }
}

func validText(_ text: String) -> Bool {
    !text.isEmpty && text.count <= MAX_TEXT && text == text.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// The same comparison as ui.ts: exact, apart from Unicode normalisation and line endings.
func normalise(_ text: String) -> String {
    text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").precomposedStringWithCanonicalMapping
}

/// The send link. Everything but letters and digits is percent-encoded, like encodeURIComponent and stricter.
func sendURL(phone: String, text: String) -> URL? {
    guard validPhone(phone), validText(text) else { return nil }
    var allowed = CharacterSet()
    allowed.insert(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    guard let encoded = text.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
    return URL(string: "whatsapp://send?phone=\(phone)&text=\(encoded)")
}

/// A group's name as the brain sends it: one line, not empty, no control characters, no padding.
func validGroupName(_ name: String) -> Bool {
    !name.isEmpty && name.count <= 200 && name == name.trimmingCharacters(in: .whitespacesAndNewlines)
        && !name.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
}

/** The only thing a step reads from stdin: exactly a draft id and a 256-bit code, nothing else. */
func parseRequest(_ data: Data) -> (draftId: String, code: String)? {
    guard data.count <= 4096, let parsed = try? JSONSerialization.jsonObject(with: data), let object = parsed as? [String: Any] else { return nil }
    guard Set(object.keys) == ["draftId", "code"], let draftId = object["draftId"] as? String, let code = object["code"] as? String else { return nil }
    let idOK = !draftId.isEmpty && draftId.count <= 100 && draftId.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    let codeOK = code.count == 64 && code.allSatisfy { "0123456789abcdef".contains($0) }
    return idOK && codeOK ? (draftId, code) : nil
}

// ── Is the listener the brain? ──────────────────────────────────────────────

/** launchd's pid for the running job, from the job's own lines of `launchctl print` (one tab in). */
func parseLaunchctlPid(_ text: String) -> pid_t? {
    var pid: pid_t?
    var running = false
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
        if line == "\tstate = running" { running = true }
        if line.hasPrefix("\tpid = "), let n = Int32(line.dropFirst(7)) { pid = n }
    }
    guard running, let found = pid, found > 1 else { return nil }
    return found
}

/**
 * True only for the brain's own process: it serves the brain's API port, and its chain up to launchd's pid
 * for the label is the launcher chain (node and sh only, at most MAX_HOPS steps). The TypeScript twin is
 * listenerIsBrain in packages/tools-whatsapp/src/port-owner.ts.
 */
func peerIsBrain(peer: pid_t?, brain: pid_t?, parentOf: (pid_t) -> pid_t?, nameOf: (pid_t) -> String?, servesApi: (pid_t) -> Bool) -> Bool {
    guard let peer, let brain, brain > 1, servesApi(peer) else { return false }
    var pid = peer
    for hop in 0...MAX_HOPS {
        guard let name = nameOf(pid), LAUNCHER_NAMES.contains(name) else { return false }
        if pid == brain { return true }
        guard hop < MAX_HOPS, let parent = parentOf(pid), parent > 1, parent != pid else { return false }
        pid = parent
    }
    return false
}

/** launchd's pid for the brain's job in this user's gui domain. /bin/launchctl is on the sealed system volume. */
func brainPid() -> pid_t? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    process.arguments = ["print", "gui/\(getuid())/\(BRAIN_LABEL)"]
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0, let text = String(data: data, encoding: .utf8) else { return nil }
    return parseLaunchctlPid(text)
}

/** A process's parent, from the kernel. */
func parentPid(_ pid: pid_t) -> pid_t? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return pid_t(info.pbi_ppid)
}

/** A process's executable file name, from the kernel. */
func processName(_ pid: pid_t) -> String? {
    var path = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return nil }
    return URL(fileURLWithPath: String(cString: path)).lastPathComponent
}

struct TcpSocket {
    let localPort: Int
    let foreignPort: Int
    let state: Int32
}

/**
 * Every TCP socket of every process of this user, from the kernel's file tables (what lsof reads). Nil when
 * any process's owner, or the file table of any process of this user, cannot be read (one that just exited
 * is fine). Other users' processes are skipped: only root can read them.
 */
func tcpSockets() -> [pid_t: [TcpSocket]]? {
    let needed = proc_listpids(UInt32(PROC_ALL_PIDS), 0, nil, 0)
    guard needed > 0 else { return nil }
    var pids = [pid_t](repeating: 0, count: Int(needed) / MemoryLayout<pid_t>.size + 64)
    let filled = proc_listpids(UInt32(PROC_ALL_PIDS), 0, &pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard filled > 0 else { return nil }
    var found: [pid_t: [TcpSocket]] = [:]
    for pid in pids.prefix(Int(filled) / MemoryLayout<pid_t>.size) where pid > 0 {
        var short = proc_bsdshortinfo()
        let shortSize = Int32(MemoryLayout<proc_bsdshortinfo>.size)
        if proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &short, shortSize) != shortSize {
            if errno == ESRCH { continue }
            return nil
        }
        if short.pbsi_uid != getuid() { continue }
        let fdBytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
        let stride = MemoryLayout<proc_fdinfo>.stride
        var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: max(0, Int(fdBytes)) / stride + 16)
        let got = fdBytes > 0 ? proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, Int32(fds.count * stride)) : fdBytes
        if got <= 0 {
            if errno == ESRCH { continue }
            return nil
        }
        var sockets: [TcpSocket] = []
        for fd in fds.prefix(Int(got) / stride) where fd.proc_fdtype == UInt32(PROX_FDTYPE_SOCKET) {
            var info = socket_fdinfo()
            let size = Int32(MemoryLayout<socket_fdinfo>.size)
            // A descriptor closed since the list was taken is simply gone.
            guard proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDSOCKETINFO, &info, size) == size else { continue }
            guard info.psi.soi_kind == Int32(SOCKINFO_TCP) else { continue }
            let tcp = info.psi.soi_proto.pri_tcp
            let port = { (raw: Int32) in Int(UInt16(bigEndian: UInt16(truncatingIfNeeded: raw))) }
            sockets.append(TcpSocket(localPort: port(tcp.tcpsi_ini.insi_lport), foreignPort: port(tcp.tcpsi_ini.insi_fport), state: tcp.tcpsi_state))
        }
        if !sockets.isEmpty { found[pid] = sockets }
    }
    return found
}

/** The one process holding the brain's side of this connection, or nil if there is none or more than one. */
func acceptingPeer(_ sockets: [pid_t: [TcpSocket]], myPort: Int) -> pid_t? {
    let holders = sockets.filter { $0.value.contains { $0.localPort == BRAIN_PORT && $0.foreignPort == myPort && $0.state == Int32(TSI_S_ESTABLISHED) } }
    return holders.count == 1 ? holders.first?.key : nil
}

/** One POST to the brain's endpoint over a plain socket to 127.0.0.1. The JSON answer, or nil for any refusal. */
func askBrain(_ body: [String: Any]) -> [String: Any]? {
    guard let payload = try? JSONSerialization.data(withJSONObject: body) else { return nil }
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = in_port_t(UInt16(BRAIN_PORT).bigEndian)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { return nil }
    // Whoever accepted this connection must be the brain launchd started, or nothing is said to it.
    var local = sockaddr_in()
    var localLength = socklen_t(MemoryLayout<sockaddr_in>.size)
    let named = withUnsafeMutablePointer(to: &local) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &localLength) }
    }
    guard named == 0 else { fail(.notBrain) }
    let myPort = Int(UInt16(bigEndian: local.sin_port))
    // The brain takes the connection from its queue within moments; until then no process holds it.
    var peer: pid_t?
    var latest: [pid_t: [TcpSocket]] = [:]
    for _ in 0..<50 {
        guard let sockets = tcpSockets() else { fail(.notBrain) }
        latest = sockets
        peer = acceptingPeer(sockets, myPort: myPort)
        if peer != nil { break }
        usleep(20_000)
    }
    let servesApi: (pid_t) -> Bool = { pid in latest[pid]?.contains { $0.localPort == BRAIN_API_PORT && $0.state == Int32(TSI_S_LISTEN) } ?? false }
    guard peerIsBrain(peer: peer, brain: brainPid(), parentOf: parentPid, nameOf: processName, servesApi: servesApi) else { fail(.notBrain) }
    var request = Data("POST /step HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: \(payload.count)\r\n\r\n".utf8)
    request.append(payload)
    let sent = request.withUnsafeBytes { send(fd, $0.baseAddress, request.count, 0) }
    guard sent == request.count else { return nil }
    var response = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while response.count < 1_000_000 {
        let n = recv(fd, &buffer, buffer.count, 0)
        if n <= 0 { break }
        response.append(buffer, count: n)
    }
    guard let split = response.range(of: Data("\r\n\r\n".utf8)),
          let head = String(data: response[..<split.lowerBound], encoding: .utf8),
          head.hasPrefix("HTTP/1.1 200") || head.hasPrefix("HTTP/1.0 200"),
          let parsed = try? JSONSerialization.jsonObject(with: response[split.upperBound...]),
          let answer = parsed as? [String: Any]
    else { return nil }
    return answer
}

struct Ticket {
    let draftId: String
    let code: String
    let step: String
    /** Handed out by the brain at begin; the result is refused without it. */
    let reportKey: String
}

/** Reads the ticket and asks the brain to begin this step. Without the brain's yes, nothing else happens. */
func beginStep(_ step: String) -> (ticket: Ticket, fromBrain: [String: Any]) {
    guard let request = parseRequest(FileHandle.standardInput.readDataToEndOfFile()) else { fail(.badInput) }
    guard let answer = askBrain(["draftId": request.draftId, "code": request.code, "step": step, "phase": "begin"]),
          let fromBrain = answer["input"] as? [String: Any]
    else { fail(.refused) }
    guard let reportKey = answer["reportKey"] as? String else { fail(.refused) }
    return (Ticket(draftId: request.draftId, code: request.code, step: step, reportKey: reportKey), fromBrain)
}

/** Posts this step's result to the brain, which hands it to the send. */
func report(_ ticket: Ticket, _ result: [String: Any]) {
    guard askBrain(["draftId": ticket.draftId, "code": ticket.code, "step": ticket.step, "phase": "result", "reportKey": ticket.reportKey, "result": result]) != nil else { fail(.refused) }
    emit(["ok": true])
}

// ── WhatsApp, by bundle id only ─────────────────────────────────────────────

func whatsAppApp() -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: BUNDLE_ID).first
}

func whatsAppURL() -> URL? {
    NSWorkspace.shared.urlForApplication(withBundleIdentifier: BUNDLE_ID)
}

func requireTrusted() {
    if !AXIsProcessTrusted() { fail(.notTrusted) }
}

func appElement() -> AXUIElement? {
    guard let app = whatsAppApp() else { return nil }
    let element = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(element, 5.0)
    return element
}

func copy(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ name: String) -> String? {
    copy(element, name) as? String
}

func child(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = copy(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (copy(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

// ── The pane around the focused message field ──────────────────────────────

struct Scan {
    var headings: [String] = []
    var sendButtons: [AXUIElement] = []
    var lists = 0
    var chatList = false
}

/// Headings, send buttons and chat-list signs inside one container.
func scan(_ root: AXUIElement) -> Scan {
    var found = Scan()
    var queue = children(root)
    var seen = 0
    while !queue.isEmpty && seen < MAX_ELEMENTS {
        let item = queue.removeFirst()
        seen += 1
        let role = text(item, kAXRoleAttribute) ?? ""
        if role == "AXHeading" {
            let heading = text(item, kAXTitleAttribute) ?? text(item, kAXDescriptionAttribute) ?? text(item, kAXValueAttribute) ?? ""
            if !heading.isEmpty {
                if found.headings.count < 300 { found.headings.append(String(heading.prefix(500))) }
                if CHAT_LIST_HEADINGS.contains(heading.trimmingCharacters(in: .whitespaces)) { found.chatList = true }
            }
        } else if LIST_ROLES.contains(role) {
            found.lists += 1
        } else if role == "AXSearchField" || (role == "AXTextField" && text(item, kAXSubroleAttribute) == "AXSearchField") {
            found.chatList = true
        } else if role == "AXButton" {
            let title = text(item, kAXTitleAttribute) ?? ""
            let description = text(item, kAXDescriptionAttribute) ?? ""
            if SEND_LABELS.contains(title) || SEND_LABELS.contains(description) { found.sendButtons.append(item) }
        }
        queue.append(contentsOf: children(item))
    }
    // The conversation has one list, for its messages. A second one is the chat list or search results.
    if found.lists > 1 { found.chatList = true }
    return found
}

struct Snapshot {
    var windowFound = false
    var windowTitle: String?
    var fieldInWindow = false
    var focusedRole: String?
    var focusedValue: String?
    var pane = Scan()
    var json: [String: Any] {
        [
            "running": true,
            "windowFound": windowFound,
            "windowTitle": windowTitle as Any? ?? NSNull(),
            "fieldInWindow": fieldInWindow,
            "focusedRole": focusedRole as Any? ?? NSNull(),
            "focusedValue": focusedValue as Any? ?? NSNull(),
            "paneHeadings": pane.headings,
            "paneSendButtons": pane.sendButtons.count,
            "paneHasChatList": pane.chatList,
        ]
    }
}

/// The front window, the focused field, and the nearest container around the field that holds a heading.
func snapshot(_ app: AXUIElement) -> Snapshot {
    var shot = Snapshot()
    guard let window = child(app, kAXFocusedWindowAttribute) ?? (copy(app, kAXWindowsAttribute) as? [AXUIElement])?.first else { return shot }
    shot.windowFound = true
    shot.windowTitle = text(window, kAXTitleAttribute)
    guard let field = child(app, kAXFocusedUIElementAttribute) else { return shot }
    shot.focusedRole = text(field, kAXRoleAttribute)
    shot.focusedValue = text(field, kAXValueAttribute).map { String($0.prefix(MAX_FIELD_VALUE)) }
    var node = field
    var pane: Scan?
    var top: Scan?
    for _ in 0..<40 {
        guard let parent = child(node, kAXParentAttribute) else { break }
        if text(parent, kAXRoleAttribute) == "AXWindow" {
            shot.fieldInWindow = CFEqual(parent, window)
            break
        }
        if pane == nil {
            let found = scan(parent)
            top = found
            if !found.headings.isEmpty { pane = found }
        }
        node = parent
    }
    if shot.fieldInWindow, let use = pane ?? top { shot.pane = use }
    return shot
}

let NOT_RUNNING_SCREEN: [String: Any] = [
    "running": false, "windowFound": false, "windowTitle": NSNull(), "fieldInWindow": false, "focusedRole": NSNull(),
    "focusedValue": NSNull(), "paneHeadings": [String](), "paneSendButtons": 0, "paneHasChatList": false,
]

// ── Commands ────────────────────────────────────────────────────────────────

func status() {
    // Whether WhatsApp has a window is counted, never looked into.
    var windowFound = false
    if AXIsProcessTrusted(), let app = whatsAppApp() {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 5.0)
        windowFound = !((copy(element, kAXWindowsAttribute) as? [AXUIElement]) ?? []).isEmpty
    }
    emit(["installed": whatsAppURL() != nil, "running": whatsAppApp() != nil, "trusted": AXIsProcessTrusted(), "windowFound": windowFound])
}

func readScreen() {
    let (ticket, _) = beginStep("read-screen")
    requireTrusted()
    guard let app = appElement() else { report(ticket, NOT_RUNNING_SCREEN); return }
    report(ticket, snapshot(app).json)
}

// ── A group, through WhatsApp's search ─────────────────────────────────────

func label(_ element: AXUIElement) -> String {
    text(element, kAXTitleAttribute) ?? text(element, kAXDescriptionAttribute) ?? text(element, kAXValueAttribute) ?? ""
}

/// Every element under `root`, breadth first, up to MAX_ELEMENTS.
func descendants(_ root: AXUIElement) -> [AXUIElement] {
    var out: [AXUIElement] = []
    var queue = children(root)
    while !queue.isEmpty && out.count < MAX_ELEMENTS {
        let item = queue.removeFirst()
        out.append(item)
        queue.append(contentsOf: children(item))
    }
    return out
}

func isSearchField(_ element: AXUIElement) -> Bool {
    let role = text(element, kAXRoleAttribute) ?? ""
    return role == "AXSearchField" || (role == "AXTextField" && text(element, kAXSubroleAttribute) == "AXSearchField")
}

/// The clickable rows in the window whose text is exactly the group's name. Anything else (a message that
/// mentions the name, a longer name) does not count; the caller needs exactly one.
func exactResults(_ window: AXUIElement, name: String) -> [AXUIElement] {
    let want = normalise(name)
    var rows: [AXUIElement] = []
    for element in descendants(window) {
        let role = text(element, kAXRoleAttribute) ?? ""
        guard ["AXStaticText", "AXCell", "AXRow", "AXButton"].contains(role) else { continue }
        guard normalise(label(element).trimmingCharacters(in: .whitespaces)) == want else { continue }
        var node = element
        var row: AXUIElement?
        for _ in 0..<6 {
            let nodeRole = text(node, kAXRoleAttribute) ?? ""
            if nodeRole == "AXRow" || nodeRole == "AXCell" || nodeRole == "AXButton" {
                row = node
                if nodeRole == "AXRow" { break }
            }
            guard let parent = child(node, kAXParentAttribute) else { break }
            node = parent
        }
        if let found = row, !rows.contains(where: { CFEqual($0, found) }) { rows.append(found) }
    }
    return rows
}

/// Opens a group by typing its exact name into WhatsApp's search, opening the one exact result, and putting the
/// approved text into the empty message field. Any surprise stops it; the brain's screen check and press-send
/// still confirm the header and the text before anything is pressed.
func openGroup(name: String, message: String) {
    guard let running = whatsAppApp() else { fail(.notRunning) }
    running.activate(options: [])
    guard let app = appElement() else { fail(.notRunning) }
    func wait(_ seconds: Double, until done: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if done() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return done()
    }
    var window: AXUIElement?
    _ = wait(3) {
        window = child(app, kAXFocusedWindowAttribute) ?? (copy(app, kAXWindowsAttribute) as? [AXUIElement])?.first
        return window != nil
    }
    guard let window else { fail(.openFailed) }
    guard let search = descendants(window).first(where: isSearchField) else { fail(.openFailed) }
    func clearSearch() { _ = AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, "" as CFString) }
    _ = AXUIElementSetAttributeValue(search, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    guard AXUIElementSetAttributeValue(search, kAXValueAttribute as CFString, name as CFString) == .success else { fail(.openFailed) }
    var results: [AXUIElement] = []
    _ = wait(4) {
        results = exactResults(window, name: name)
        return results.count == 1
    }
    guard results.count == 1, let row = results.first else {
        clearSearch()
        fail(.openFailed)
    }
    if AXUIElementPerformAction(row, kAXPressAction as CFString) != .success,
       AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue) != .success {
        clearSearch()
        fail(.openFailed)
    }
    // When the chat opens, its message field takes the focus.
    var field: AXUIElement?
    _ = wait(4) {
        guard let focused = child(app, kAXFocusedUIElementAttribute), !isSearchField(focused) else { return false }
        let role = text(focused, kAXRoleAttribute) ?? ""
        guard role == "AXTextArea" || role == "AXTextField" else { return false }
        field = focused
        return true
    }
    guard let field else { fail(.openFailed) }
    // Never types over, or sends, what is already in the field.
    if let existing = text(field, kAXValueAttribute), !existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { fail(.openFailed) }
    guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, message as CFString) == .success else { fail(.openFailed) }
}

func openChat() {
    let (ticket, fromBrain) = beginStep("open-chat")
    requireTrusted()
    if let group = fromBrain["group"] as? String {
        guard validGroupName(group), let message = fromBrain["text"] as? String, validText(message), (fromBrain["phone"] as? String) == "" else {
            fail(.badInput)
        }
        openGroup(name: group, message: message)
        report(ticket, ["opened": true])
        return
    }
    guard let phone = fromBrain["phone"] as? String, let message = fromBrain["text"] as? String, let url = sendURL(phone: phone, text: message) else {
        fail(.badInput)
    }
    // Never starts WhatsApp: a closed WhatsApp stops the send.
    guard whatsAppApp() != nil else { fail(.notRunning) }
    guard let appURL = whatsAppURL() else { fail(.noApp) }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    var finished = false
    var failed = false
    // The link goes to WhatsApp itself, never to whatever else claims whatsapp://.
    NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: configuration) { _, error in
        failed = error != nil
        finished = true
    }
    let deadline = Date().addingTimeInterval(10)
    while !finished && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
    if !finished || failed { fail(.openFailed) }
    report(ticket, ["opened": true])
}

func pressSend() {
    let (ticket, fromBrain) = beginStep("press-send")
    requireTrusted()
    guard
        let message = fromBrain["text"] as? String, validText(message),
        let header = fromBrain["header"] as? [String: Any],
        let headings = header["paneHeadings"] as? [String],
        let pressBy = (fromBrain["pressBy"] as? NSNumber)?.doubleValue, pressBy > 0
    else { fail(.badInput) }
    let expectedTitle = header["windowTitle"] as? String
    if !(header["windowTitle"] is NSNull) && expectedTitle == nil { fail(.badInput) }
    func no(_ reason: String) -> Never {
        report(ticket, ["pressed": false, "reason": reason])
        exit(0)
    }
    guard let app = appElement() else { no("WhatsApp desktop is not running") }
    let shot = snapshot(app)
    if !shot.fieldInWindow { no("the message field is no longer in WhatsApp's front window") }
    if shot.pane.chatList { no("the pane around the message field holds the chat list or search results") }
    guard let value = shot.focusedValue, normalise(value) == normalise(message) else { no("the message field changed before send was pressed") }
    if shot.windowTitle != expectedTitle || shot.pane.headings != headings { no("the open chat changed before send was pressed") }
    if shot.pane.sendButtons.count != 1 {
        no(shot.pane.sendButtons.isEmpty ? "the send button was not found beside the message field" : "more than one send button was found")
    }
    let button = shot.pane.sendButtons[0]
    // Last check before pressing: the scan above can be slow, and a press after the deadline is not made.
    if Date().timeIntervalSince1970 * 1000 > pressBy { no("the send deadline passed before send was pressed") }
    // A failed press may still have gone through: it is an error, so the brain checks the database.
    if AXUIElementPerformAction(button, kAXPressAction as CFString) != .success { fail(.pressFailed) }
    report(ticket, ["pressed": true])
}

func json(_ object: [String: Any]) -> Data {
    (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
}

func selfTest() {
    let code = String(repeating: "c", count: 64)
    // pid -> (parent pid, executable name), as the kernel would report them. This Mac's real chain is
    // 18463 -> 18300 -> 18042 -> 17594 (launchd's pid for the label), all node.
    let procs: [pid_t: (pid_t, String)] = [
        18463: (18300, "node"), 18300: (18042, "node"), 18042: (17594, "node"), 17594: (1, "node"),
        20001: (18463, "claude"), 20002: (20001, "node"),
        30001: (30002, "node"), 30002: (17594, "sh"),
        40001: (40002, "node"), 40002: (40003, "node"), 40003: (40004, "node"), 40004: (40005, "node"), 40005: (17594, "node"),
        50001: (1, "node"), 60001: (60001, "node"),
    ]
    let parent: (pid_t) -> pid_t? = { procs[$0]?.0 }
    let name: (pid_t) -> String? = { procs[$0]?.1 }
    let api: (pid_t) -> Bool = { [18463, 30001, 40001, 20002, 50001, 60001].contains($0) }
    let checks: [(String, Bool)] = [
        ("phone ok", validPhone("905551110001")),
        ("phone too short", !validPhone("90555")),
        ("phone with more", !validPhone("905551110001&text=x")),
        ("phone non-ascii digits", !validPhone("٩٠٥٥٥١١١٠٠٠١")),
        ("text ok", validText("On my way")),
        ("text padded", !validText(" padded")),
        ("text empty", !validText("")),
        ("link", sendURL(phone: "905551110001", text: "a & b\nc")?.absoluteString == "whatsapp://send?phone=905551110001&text=a%20%26%20b%0Ac"),
        ("link refuses a group id", sendURL(phone: "1@g.us", text: "x") == nil),
        ("group name ok", validGroupName("Sales team") && validGroupName("Ekip 🚀 2026")),
        ("group name padded or empty", !validGroupName(" Sales") && !validGroupName("")),
        ("group name with a line break or control character", !validGroupName("Sales\nteam") && !validGroupName("Sales\u{0007}")),
        ("normalise", normalise("Go\u{0308}ru\u{0308}s\u{0327}u\u{0308}ru\u{0308}z\r\n") == normalise("G\u{00F6}r\u{00FC}\u{015F}\u{00FC}r\u{00FC}z\n")),
        ("request ok", parseRequest(json(["draftId": "11111111-2222-4333-8444-555555555555", "code": code])) != nil),
        ("request with a number refused", parseRequest(json(["draftId": "d-1", "code": code, "phone": "905551110001"])) == nil),
        ("request with a text refused", parseRequest(json(["draftId": "d-1", "code": code, "text": "hi"])) == nil),
        ("request with a header or deadline refused", parseRequest(json(["draftId": "d-1", "code": code, "pressBy": 1])) == nil),
        ("request with a short code refused", parseRequest(json(["draftId": "d-1", "code": "abc"])) == nil),
        ("request with an odd draft id refused", parseRequest(json(["draftId": "../x", "code": code])) == nil),
        ("brain address fixed", BRAIN_URL == "http://127.0.0.1:8790/step"),
        ("peer: this Mac's real chain", peerIsBrain(peer: 18463, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: a launcher chain through sh", peerIsBrain(peer: 30001, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: a tool the brain started", !peerIsBrain(peer: 20002, brain: 17594, parentOf: parent, nameOf: name, servesApi: api) && !peerIsBrain(peer: 20001, brain: 17594, parentOf: parent, nameOf: name, servesApi: { _ in true })),
        ("peer: more than 4 hops", !peerIsBrain(peer: 40001, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: not serving the API port", !peerIsBrain(peer: 18463, brain: 17594, parentOf: parent, nameOf: name, servesApi: { _ in false })),
        ("peer: no brain under launchd", !peerIsBrain(peer: 18463, brain: nil, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: launchd itself is never the brain", !peerIsBrain(peer: 18463, brain: 1, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: an unrelated process", !peerIsBrain(peer: 50001, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: unknown parent or a loop", !peerIsBrain(peer: 99999, brain: 17594, parentOf: parent, nameOf: name, servesApi: { _ in true }) && !peerIsBrain(peer: 60001, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: no peer found", !peerIsBrain(peer: nil, brain: 17594, parentOf: parent, nameOf: name, servesApi: api)),
        ("peer: the accepting socket is found by both ports", acceptingPeer([18463: [TcpSocket(localPort: BRAIN_PORT, foreignPort: 50123, state: Int32(TSI_S_ESTABLISHED))], 50001: [TcpSocket(localPort: BRAIN_PORT, foreignPort: 50999, state: Int32(TSI_S_ESTABLISHED))]], myPort: 50123) == 18463),
        ("peer: a listener alone is not the accepting socket", acceptingPeer([50001: [TcpSocket(localPort: BRAIN_PORT, foreignPort: 0, state: Int32(TSI_S_LISTEN))]], myPort: 50123) == nil),
        ("launchctl: the job's pid", parseLaunchctlPid("x = {\n\tstate = running\n\tpid = 17594\n\tendpoints = {\n\t\tpid = 9\n\t}\n}") == 17594),
        ("launchctl: not running", parseLaunchctlPid("x = {\n\tstate = not running\n\tpid = 17594\n}") == nil),
        ("launchctl: only a nested pid", parseLaunchctlPid("x = {\n\tstate = running\n\tsub = {\n\t\tpid = 9\n\t}\n}") == nil),
    ]
    let failed = checks.filter { !$0.1 }.map { $0.0 }
    if !failed.isEmpty {
        FileHandle.standardError.write("self-test failed: \(failed.joined(separator: ", "))\n".data(using: .utf8)!)
        exit(1)
    }
    emit(["ok": true])
}

let command = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
switch command {
case "status":
    status()
case "request-access":
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    emit(["trusted": AXIsProcessTrustedWithOptions(options)])
case "read-screen":
    readScreen()
case "open-chat":
    openChat()
case "press-send":
    pressSend()
case "self-test":
    selfTest()
default:
    fail(.unknownCommand)
}
