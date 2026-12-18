/**
 * Which tool Majed is clearly asking for, found in code, so the local model is told to use it this turn.
 * Qwen often answered "send a message to Mohammed" with "which chat is that?" or "what should I say?" and no
 * tool call, and "send this task to Claude" with "say ask Claude first" (11 to 18 Dec). The nudge only says
 * which tool to call: the tool still makes a draft, and nothing goes out until Majed approves it.
 * Kept narrow on purpose: a miss costs one question, a false nudge costs a wrong tool call.
 */

export type ToolIntent = "whatsapp_send" | "code_task";

/** A question about something already done: "did you send a message to Ali?" asks, it does not send. */
const PAST_QUESTION = /^\s*(?:(?:ok(?:ay)?|so|and|bro|wait|hey|yo)[\s,]+)*(?:did|didn['’]t|have|haven['’]t|has|had|was|were|why did|when did|what did)(?![\p{L}])/iu;

// Claude as the recogniser writes it: "Claud", "Cloud".
const CLAUDE = String.raw`(?:claude|claud|cloud|clod)`;
const HAS_CLAUDE = new RegExp(String.raw`(?<![\p{L}])${CLAUDE}(?![\p{L}])`, "iu");
const ARTICLES = String.raw`(?:(?:a|an|the|this|that|my|new|code|quick|small)\s+)*`;
/** "send a task", "send the new task": sending a task always means Claude Code. */
const SEND_TASK = new RegExp(String.raw`(?<![\p{L}])send\s+${ARTICLES}task(?![\p{L}])`, "iu");
/** "make a task", "create a task": only with Claude in the message, since Kagu OS has tasks of its own. */
const MAKE_TASK = new RegExp(String.raw`(?<![\p{L}])(?:give|make|create|start|open)\s+${ARTICLES}task(?![\p{L}])`, "iu");
const SEND_CLAUDE_TASK = new RegExp(String.raw`(?<![\p{L}])send\s+${CLAUDE}\s+${ARTICLES}task(?![\p{L}])`, "iu");
/** "send a text to Claude": a message to Claude is a task for Claude, not a WhatsApp message. */
const MESSAGE_CLAUDE = new RegExp(String.raw`(?<![\p{L}])(?:send|write)\s+(?:(?:a|an)\s+)?(?:message|text|msg)\s+(?:to\s+)?${CLAUDE}(?![\p{L}])`, "iu");

/** Another channel named: mail and Teams have their own tools. */
const OTHER_CHANNEL = /(?<![\p{L}])(?:e-?mails?|mail|gmail|outlook|teams|slack|sms)(?![\p{L}])/iu;
const WHATSAPP = /whats\s?app|واتس|vatsap/iu;
/** With WhatsApp named, any of these is a send: "reply to Nora on WhatsApp". */
const SEND_VERB = /(?<![\p{L}])(?:send|reply|write|tell|answer|ping)(?![\p{L}])/iu;
/** Where an ask starts: the start, after punctuation, or after "can you", "please", "bro" and the like. */
const ASK_START = String.raw`(?:^|[,.;!?]\s*|(?<![\p{L}])(?:can you|could you|would you|will you|please|pls|plz|go ahead and|and|then|just|now|bro|also|i want you to|i need you to)\s+)`;
/** "send a message", "send her a quick text", "send a message with WhatsApp". */
const SEND_MESSAGE = /(?<![\p{L}])(?:send|write|drop|shoot)\s+(?:(?:him|her|them|a|an|quick|short|little)\s+)*(?:message|text|msg|whatsapp)(?![\p{L}])/iu;
/** "text Kemal", "message Leyla", "whatsapp Parsa"; not "message from Kemal" or "text me". */
const VERB_PERSON = new RegExp(
  String.raw`${ASK_START}(?:text|message|msg|ping|whatsapp)\s+(?!(?:me|us|you|the|a|an|is|was|from|that|this|it|on|in|of|for|to|about|says?|said)(?![\p{L}]))\p{L}`,
  "iu",
);
/** "tell my girlfriend I love her", "tell Kemal that ..."; not "tell me a joke" or "tell what time it is". */
const TELL = new RegExp(
  String.raw`${ASK_START}tell\s+(?!(?:me|us|you|what|how|when|where|why|who|which|if|whether|the|a|an|about|${CLAUDE})(?![\p{L}]))(?:my\s+)?[\p{L}'’-]+\s+(?:that|to|i|i['’]m|im|i['’]ll|i['’]ve|we|we['’]re|about|he|she|it['’]s|the)(?![\p{L}])`,
  "iu",
);
/** Turkish "mesaj at", "Parsa'ya yaz"; Arabic "ابعث رسالة", "ارسل". */
const TURKISH = /mesaj\s*(?:at|gönder|yaz|yolla|çek)|['’]y?[ae]\s+(?:yaz|söyle|mesaj)/iu;
const ARABIC = /(?:ابعث|ارسل|أرسل|ابعت|بعت|راسل)/u;

/** The tool Majed is clearly asking for in this message, if any. */
export function toolIntent(message: string): ToolIntent | undefined {
  if (PAST_QUESTION.test(message)) return undefined;
  const claude = HAS_CLAUDE.test(message);
  if (SEND_TASK.test(message) || SEND_CLAUDE_TASK.test(message) || MESSAGE_CLAUDE.test(message) || (claude && MAKE_TASK.test(message))) {
    return "code_task";
  }
  if (OTHER_CHANNEL.test(message) || claude) return undefined;
  if (WHATSAPP.test(message) && SEND_VERB.test(message)) return "whatsapp_send";
  if (SEND_MESSAGE.test(message) || VERB_PERSON.test(message) || TELL.test(message) || TURKISH.test(message) || ARABIC.test(message)) {
    return "whatsapp_send";
  }
  return undefined;
}

// Everything before the send itself: "bro, can you ...".
const LEAD = /^(?:\s*(?:hey|yo|ok(?:ay)?|so|bro|habibi|please|pls|can you|could you|would you|will you|i want you to|i need you to|go ahead and|just|now)(?![\p{L}])[\s,]*)*/iu;
// The send and who it is for, up to the recipient's name: "send a message with WhatsApp to my", "text", "tell my".
const SEND_PART =
  /^(?:(?:send|write|drop|shoot)\s+(?:(?:him|her|them|a|an|quick|short|little)\s+)*(?:message|text|msg|whatsapp)(?:\s+(?:on|with|via|over|through)\s+whats\s?app)?\s+to|text|message|msg|ping|whatsapp|tell)\s+(?:my\s+)?/iu;
// What may follow the name without being the message: "on WhatsApp", "please", "?".
const TAIL = /(?:\s+(?:on|with|via|over|through)\s+whats\s?app)?(?:\s+(?:please|pls|bro|now|for me))*[\s?.!؟]*$/iu;
const MARKERS = "saying|that|and|to say|telling|tell|asking|about|let";
// A name of one or two words, then what starts the message: "Mohammed saying ...", "Kemal, tell him ...".
const NAME_THEN_TEXT = new RegExp(
  String.raw`^[\p{L}'’.-]+(?:\s+(?!(?:${MARKERS}|to)(?![\p{L}]))[\p{L}'’.-]+)?(?:\s*([,:;–—-])|\s+(${MARKERS})(?![\p{L}]))\s*(\S[\s\S]*)$`,
  "iu",
);
// What still stands before the words themselves: "tell him", "let her know that", "saying that".
const WORDS_LEAD = /^(?:(?:tell|telling)\s+(?:him|her|them)|let\s+(?:him|her|them)\s+know|say(?:ing)?)?\s*(?:that\s+)?/iu;

/** The send ask without its lead-in, and what follows the recipient's name, or undefined when it can't be read. */
function afterName(message: string): string | undefined {
  const ask = message.replace(LEAD, "");
  const send = SEND_PART.exec(ask);
  return send ? ask.slice(send[0].length).replace(TAIL, "").trim() : undefined;
}

/**
 * The words Majed said to send, when a clear marker sets them apart: "text Parsa that I'll be late" gives
 * "I'll be late". Qwen otherwise sent his whole request as the message (live check, 18 Dec). Undefined when there
 * is no such marker, or it only names a topic ("tell Kemal about the invoice"): the model words it then.
 */
export function wordsToSend(message: string): string | undefined {
  const rest = afterName(message);
  const match = rest === undefined ? null : NAME_THEN_TEXT.exec(rest);
  if (!match || match[2] === "about" || match[2] === "asking") return undefined;
  const words = (match[3] ?? "").replace(WORDS_LEAD, "").replace(/[[\]]/g, "").trim();
  return words || undefined;
}

/**
 * Whether a WhatsApp send ask says what to write. "Send a message to Mohammed" does not; "text Parsa that I'm
 * late" does. Only says no when the whole message is the send and a name of at most two words: anything it can't
 * read counts as yes, and the model decides. A no makes the model ask instead of making the text up.
 */
export function saysWhatToWrite(message: string): boolean {
  const rest = afterName(message);
  if (rest === undefined || NAME_THEN_TEXT.test(rest)) return true;
  return rest.split(/\s+/).filter(Boolean).length > 2;
}

export interface ToolNudgeInput {
  /** What Majed wrote this turn, without "ask Claude". */
  message: string;
  /** The turn before this one in the conversation, if any. */
  previous?: { request: string; answer: string } | undefined;
  /** The tools this caller is offered this turn. */
  tools: ReadonlySet<string>;
}

/**
 * One line for the context packet telling the model which tool to call now, or nothing. Also covers Majed
 * answering the question the model asked about such a request ("what should I say?"), so that answer is
 * acted on instead of asked about again.
 */
export function toolNudge(input: ToolNudgeInput): string | undefined {
  const now = toolIntent(input.message);
  const before = input.previous ? toolIntent(input.previous.request) : undefined;
  const answering = before !== undefined && (now === undefined || now === before) && /[?؟]/.test(input.previous?.answer ?? "");
  const intent = answering ? before : now;
  if (intent === "whatsapp_send") {
    return whatsappNudge(input.tools, answering, answering || saysWhatToWrite(input.message), answering ? undefined : wordsToSend(input.message));
  }
  if (intent === "code_task") return codeTaskNudge(input.tools, answering);
  return undefined;
}

function whatsappNudge(tools: ReadonlySet<string>, answering: boolean, hasText: boolean, words: string | undefined): string | undefined {
  const tool = tools.has("whatsapp_draft_send") ? "whatsapp_draft_send" : tools.has("whatsapp_draft") ? "whatsapp_draft" : undefined;
  if (!tool) return undefined;
  if (!hasText) {
    return (
      "Majed is asking you to send a WhatsApp message, but he hasn't said what to write yet. Ask him only what to write, in one short " +
      "question. Call no tool this turn, and never make up the text."
    );
  }
  const lookup = tools.has("whatsapp_chat")
    ? " If you don't have the chat's exact name, call whatsapp_chat with the name he used first and take the chat it returns."
    : "";
  const off = tool === "whatsapp_draft" ? " Sending is off, so it gives him an Open in WhatsApp link to send himself." : "";
  const text = words
    ? ` He said to write: "${words}". Send those words as \`text\`, only turned to speak to them directly, never his whole request.`
    : " `text` is only the words to send, written to them, not his request to you. Never make up the text.";
  if (answering) {
    return (
      `Majed is answering your question about the WhatsApp message he asked for in his last message. Do it now, in this turn, with ${tool}, ` +
      `using the chat and the text from both messages.${lookup}${off}${text} Ask nothing else unless no chat or several chats match.`
    );
  }
  return (
    `Majed is asking you to send a WhatsApp message. Do it in this turn with ${tool}: he already said what he wants, so never ask him ` +
    `to confirm the tool or repeat himself.${lookup}${off}${text} Otherwise ask only if no chat or several chats match.`
  );
}

function codeTaskNudge(tools: ReadonlySet<string>, answering: boolean): string | undefined {
  if (!tools.has("code_task_start")) return undefined;
  const lead = answering
    ? "Majed is answering your question about the Claude Code task he asked for in his last message. Call code_task_start now, in this turn,"
    : "Majed is asking you to start a Claude Code task. Call code_task_start in this turn,";
  return (
    `${lead} with the repo and the instruction from what he said here and in the earlier turns. He does not need to say "ask Claude". ` +
    "Ask one short question only if you can't tell which repo or what to change."
  );
}
