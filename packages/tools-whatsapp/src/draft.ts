/**
 * Open in WhatsApp links. WhatsApp's wa.me link opens a chat with the text
 * already typed; Majed presses send himself. Nothing here sends anything.
 * Group chats have no such link, so for those the draft carries the text to
 * paste and the link opens WhatsApp itself.
 */
export const DRAFT_TEXT_MAX = 600;

export function openInWhatsAppUrl(chatJid: string, text: string): { url: string; prefilled: boolean } {
  const isPerson = chatJid.endsWith("@s.whatsapp.net");
  const digits = chatJid.split("@")[0]?.replace(/\D/g, "") ?? "";
  if (isPerson && digits) return { url: `https://wa.me/${digits}?text=${encodeURIComponent(text)}`, prefilled: true };
  return { url: "whatsapp://", prefilled: false };
}
