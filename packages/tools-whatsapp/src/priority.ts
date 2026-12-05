/**
 * Majed's priority contacts: the people whose WhatsApp messages push to his
 * devices straight away. A small JSON file in the local data directory that
 * he edits by hand. It holds names and phone numbers, never message text.
 *
 *   { "contacts": [ { "name": "Leyla", "phone": "+90 555 111 0002" } ] }
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const PRIORITY_FILE = "whatsapp-priority.json";

const ContactSchema = z
  .object({
    name: z.string().min(1).max(100),
    /** Any format with the country code: "+90 555 111 0002" or "905551110002". */
    phone: z.string().min(6).max(30).optional(),
    /**
     * WhatsApp now files many chats under an anonymous id ending in @lid, which
     * does not contain the phone number. Put that id (or just its digits) here.
     */
    lid: z.string().min(6).max(60).optional(),
  })
  .refine((c) => c.phone || c.lid, { message: "each contact needs a phone or a lid" });
const PriorityFileSchema = z.object({ contacts: z.array(ContactSchema).max(500) });

export const digitsOf = (phone: string): string => phone.replace(/\D/g, "");

export interface PriorityList {
  /** The contact's name when this phone number is on the list. */
  match(senderNumber: string | null): string | undefined;
  readonly size: number;
}

export function priorityListOf(contacts: readonly { name: string; phone?: string | undefined; lid?: string | undefined }[]): PriorityList {
  const byNumber = new Map<string, string>();
  for (const c of contacts) for (const id of [c.phone, c.lid]) if (id && digitsOf(id)) byNumber.set(digitsOf(id), c.name);
  return {
    match: (senderNumber) => (senderNumber ? byNumber.get(digitsOf(senderNumber)) : undefined),
    size: byNumber.size,
  };
}

/** Reads the file fresh each time, so edits apply without a restart. A missing file is an empty list. */
export function loadPriorityList(dataDir: string): PriorityList {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, PRIORITY_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return priorityListOf([]);
    throw error;
  }
  const parsed = PriorityFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${PRIORITY_FILE} is not valid: ${parsed.error.issues[0]?.message ?? "bad shape"}`);
  return priorityListOf(parsed.data.contacts);
}
