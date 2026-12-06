/**
 * What the brain is asked each morning. The sections are decided here, not by the model, so a source that is not
 * set up (Teams today) is never mentioned: no section, no error line. Teams joins by itself once a sign-in exists.
 */
export interface Sections {
  teamsSignedIn: boolean;
}

export function buildPrompt(sections: Sections, todayLabel: string): string {
  const items = [
    "today's events from my calendar, with times, and any gap of 90 minutes or more",
    "mail that needs me today (not newsletters or receipts), one line each with the sender",
    "open client items: Kagu OS reminders due, open debug tasks, and any milestone or invoice that is overdue",
    "open pull requests across KaguSoftware",
    "unread WhatsApp chats, priority contacts first, naming the chat only",
    ...(sections.teamsSignedIn ? ["Teams posts from professors and assignments due soon"] : []),
  ];
  return [
    `Give me my morning summary for ${todayLabel}. Use your tools to check each of these, in this order:`,
    ...items.map((item, i) => `${i + 1}. ${item}`),
    "",
    "Keep it short: a heading per item, bullets, no more than about 25 lines in all. If an item has nothing, write \"nothing\" for it.",
    "If a tool fails for one of these items, say which item could not be checked, so a quiet day is not confused with a broken source.",
    "Do not draft, send or change anything.",
  ].join("\n");
}
