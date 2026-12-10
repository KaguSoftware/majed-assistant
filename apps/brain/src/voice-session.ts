/**
 * One shared voice conversation for push-to-talk, the wake phrase and live talk (10 Dec, my call): it continues
 * if I spoke in the last 30 minutes, otherwise the next question starts a new one. Saying "new conversation"
 * starts fresh at once. The pointer lives in the brain's SQLite file, so it survives app and Mac restarts.
 */

export const VOICE_CONTINUE_MS = 30 * 60_000;

/** "new conversation", "start over", "let's start fresh", as a whole message. */
const NEW_CONVERSATION =
  /^\s*(?:(?:hey|ok(?:ay)?|so|bro|please|let's|lets)[\s,]+)*(?:(?:start\s+)?(?:a\s+)?new\s+(?:conversation|chat)|start\s+(?:over|fresh|again)|fresh\s+start|reset\s+(?:the\s+)?(?:conversation|chat))(?:[\s,]+(?:please|bro|now))*\s*[.!?]*\s*$/i;

export function isNewConversationCommand(message: string): boolean {
  return NEW_CONVERSATION.test(message);
}
