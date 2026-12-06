// EventKit helper: reads Apple Calendar and creates, changes and deletes
// events, as JSON on stdout.
//
//   eventkit-helper status                       permission state, never prompts
//   eventkit-helper request-access               asks macOS for calendar access
//   eventkit-helper calendars                    every calendar, all accounts
//   eventkit-helper events --from ISO --to ISO   events overlapping the window
//   eventkit-helper create                       reads one event as JSON on stdin
//   eventkit-helper update                       changes one occurrence (JSON on stdin)
//   eventkit-helper delete                       deletes occurrences (JSON on stdin)
//
// An occurrence is named by its event id plus its start: a repeating event
// shares one id across every occurrence. Changes and deletes only ever touch
// that one occurrence (span .thisEvent), never the whole series.
//
// Errors are one JSON object on stderr, {"error": "..."}, and exit code 1.
// Dates in and out are ISO 8601 instants. The Node side owns time zones.

import EventKit
import Foundation

let store = EKEventStore()

// --done FILE: write the file as the very last thing, on every exit path. The
// Node side starts this app with `open`, which cannot report when it finishes.
var donePath: String?
if let index = CommandLine.arguments.firstIndex(of: "--done"), index + 1 < CommandLine.arguments.count {
    donePath = CommandLine.arguments[index + 1]
    atexit {
        if let path = donePath { FileManager.default.createFile(atPath: path, contents: Data()) }
    }
}

func fail(_ message: String) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: ["error": message])
    FileHandle.standardError.write(data)
    FileHandle.standardError.write("\n".data(using: .utf8)!)
    exit(1)
}

func emit(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

let plain = ISO8601DateFormatter()
plain.formatOptions = [.withInternetDateTime]
let fractional = ISO8601DateFormatter()
fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

func parseDate(_ text: String, _ field: String) -> Date {
    guard let date = plain.date(from: text) ?? fractional.date(from: text) else {
        fail("\(field) is not an ISO 8601 date: \(text)")
    }
    return date
}

func authorizationName() -> String {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .fullAccess: return "fullAccess"
    case .writeOnly: return "writeOnly"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func requireFullAccess() {
    if EKEventStore.authorizationStatus(for: .event) != .fullAccess {
        fail("calendar access is \(authorizationName()); run eventkit-helper request-access, or allow it in System Settings > Privacy & Security > Calendars")
    }
}

func calendarType(_ type: EKCalendarType) -> String {
    switch type {
    case .local: return "local"
    case .calDAV: return "caldav"
    case .exchange: return "exchange"
    case .subscription: return "subscription"
    case .birthday: return "birthday"
    @unknown default: return "other"
    }
}

func describe(_ calendar: EKCalendar) -> [String: Any] {
    [
        "id": calendar.calendarIdentifier,
        "title": calendar.title,
        "source": calendar.source?.title ?? "",
        "type": calendarType(calendar.type),
        "writable": calendar.allowsContentModifications,
        "isDefault": calendar.calendarIdentifier == store.defaultCalendarForNewEvents?.calendarIdentifier,
    ]
}

func describe(_ event: EKEvent) -> [String: Any] {
    // Free time, declined and cancelled events do not block the diary.
    let declined = event.attendees?.contains { $0.isCurrentUser && $0.participantStatus == .declined } ?? false
    let busy = event.availability != .free && !declined && event.status != .canceled
    var out: [String: Any] = [
        "id": event.eventIdentifier ?? "",
        "title": event.title ?? "",
        "start": plain.string(from: event.startDate),
        "end": plain.string(from: event.endDate),
        "allDay": event.isAllDay,
        "calendarId": event.calendar.calendarIdentifier,
        "calendar": event.calendar.title,
        "busy": busy,
        "recurring": event.hasRecurrenceRules,
    ]
    if let location = event.location, !location.isEmpty { out["location"] = location }
    if let notes = event.notes, !notes.isEmpty { out["notes"] = notes }
    return out
}

func arg(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let index = args.firstIndex(of: name), index + 1 < args.count else { return nil }
    return args[index + 1]
}

/// The occurrence of event `id` that starts at `startText`, in a writable calendar.
func occurrence(_ id: String, _ startText: String) -> EKEvent {
    let start = parseDate(startText, "start")
    let predicate = store.predicateForEvents(withStart: start.addingTimeInterval(-1), end: start.addingTimeInterval(2 * 86_400), calendars: nil)
    guard let event = store.events(matching: predicate).first(where: {
        $0.eventIdentifier == id && abs($0.startDate.timeIntervalSince(start)) < 1
    }) else {
        fail("that event is no longer in the calendar at \(startText); list the events again")
    }
    if !event.calendar.allowsContentModifications { fail("calendar \"\(event.calendar.title)\" is read-only") }
    return event
}

func readJSON() -> [String: Any] {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let json = try? JSONSerialization.jsonObject(with: input) as? [String: Any] else { fail("expected a JSON object on stdin") }
    return json
}

let command = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""

switch command {
case "status":
    emit(["authorization": authorizationName()])

case "request-access":
    let done = DispatchSemaphore(value: 0)
    var failure: String?
    store.requestFullAccessToEvents { _, error in
        failure = error?.localizedDescription
        done.signal()
    }
    done.wait()
    if let failure = failure { fail(failure) }
    emit(["authorization": authorizationName()])

case "calendars":
    requireFullAccess()
    emit(store.calendars(for: .event).map(describe))

case "events":
    requireFullAccess()
    guard let from = arg("--from"), let to = arg("--to") else { fail("events needs --from and --to") }
    let start = parseDate(from, "--from")
    let end = parseDate(to, "--to")
    if end <= start { fail("--to must be after --from") }
    let predicate = store.predicateForEvents(withStart: start, end: end, calendars: nil)
    let events = store.events(matching: predicate).sorted { $0.startDate < $1.startDate }
    emit(events.map(describe))

case "create":
    requireFullAccess()
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let json = try? JSONSerialization.jsonObject(with: input) as? [String: Any],
          let title = json["title"] as? String,
          let startText = json["start"] as? String,
          let endText = json["end"] as? String
    else { fail("create needs a JSON object on stdin with title, start and end") }

    let event = EKEvent(eventStore: store)
    event.title = title
    event.startDate = parseDate(startText, "start")
    event.endDate = parseDate(endText, "end")
    if event.endDate < event.startDate { fail("end is before start") }
    event.isAllDay = (json["allDay"] as? Bool) ?? false
    event.location = json["location"] as? String
    event.notes = json["notes"] as? String

    if let calendarId = json["calendarId"] as? String {
        guard let calendar = store.calendar(withIdentifier: calendarId) else { fail("no calendar with id \(calendarId)") }
        if !calendar.allowsContentModifications { fail("calendar \"\(calendar.title)\" is read-only") }
        event.calendar = calendar
    } else if let calendar = store.defaultCalendarForNewEvents {
        event.calendar = calendar
    } else {
        fail("there is no default calendar for new events")
    }

    do {
        try store.save(event, span: .thisEvent)
    } catch {
        fail("could not save the event: \(error.localizedDescription)")
    }
    emit(["id": event.eventIdentifier ?? "", "calendarId": event.calendar.calendarIdentifier, "calendar": event.calendar.title])

case "update":
    requireFullAccess()
    let json = readJSON()
    guard let id = json["id"] as? String, let occurrenceStart = json["occurrenceStart"] as? String
    else { fail("update needs id and occurrenceStart") }
    let event = occurrence(id, occurrenceStart)
    // Only the keys that are present change. An empty location or notes clears it.
    if let title = json["title"] as? String { event.title = title }
    if let allDay = json["allDay"] as? Bool { event.isAllDay = allDay }
    if let startText = json["start"] as? String { event.startDate = parseDate(startText, "start") }
    if let endText = json["end"] as? String { event.endDate = parseDate(endText, "end") }
    if event.endDate < event.startDate { fail("end is before start") }
    if let location = json["location"] as? String { event.location = location.isEmpty ? nil : location }
    if let notes = json["notes"] as? String { event.notes = notes.isEmpty ? nil : notes }
    do {
        try store.save(event, span: .thisEvent)
    } catch {
        fail("could not save the event: \(error.localizedDescription)")
    }
    emit(["id": event.eventIdentifier ?? "", "calendarId": event.calendar.calendarIdentifier, "calendar": event.calendar.title])

case "delete":
    requireFullAccess()
    let json = readJSON()
    guard let items = json["events"] as? [[String: Any]], !items.isEmpty else { fail("delete needs a non-empty events list") }
    // Find every occurrence first, so a missing one deletes nothing.
    let events = items.map { item -> EKEvent in
        guard let id = item["id"] as? String, let start = item["start"] as? String else { fail("each event needs id and start") }
        return occurrence(id, start)
    }
    do {
        for event in events { try store.remove(event, span: .thisEvent, commit: false) }
        try store.commit()
    } catch {
        store.reset()
        fail("could not delete the events: \(error.localizedDescription)")
    }
    emit(["deleted": events.count])

default:
    fail("unknown command \"\(command)\"; use status, request-access, calendars, events, create, update or delete")
}
