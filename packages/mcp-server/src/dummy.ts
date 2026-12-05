/**
 * The dummy tool package: one read tool and one draft tool over a list of
 * notes held in memory. It proves the whole path (read, draft, approve, run)
 * and is the template for every lane's package. Off unless
 * BRAIN_ENABLE_DUMMY_TOOLS=1.
 */
import { z } from "zod";
import { defineDraftTool, defineReadTool, type ToolPackage } from "./contract.js";

const NoteSchema = z.object({ id: z.number().int(), text: z.string() });
export type DummyNote = z.infer<typeof NoteSchema>;

export function createDummyPackage(notes: DummyNote[] = []): ToolPackage {
  const listNotes = defineReadTool({
    name: "dummy_list_notes",
    description: "Lists the notes in the dummy notebook. For testing the assistant only.",
    audience: "admin",
    privacy: "standard",
    untrusted: false,
    egress: false,
    input: z.object({}),
    output: z.object({ notes: z.array(NoteSchema) }),
    run: async () => ({ notes: [...notes] }),
  });

  const addNote = defineDraftTool({
    name: "dummy_add_note",
    description: "Adds a note to the dummy notebook. For testing the assistant only.",
    audience: "admin",
    privacy: "standard",
    input: z.object({ text: z.string().min(1).max(500).describe("The note to add") }),
    payload: z.object({ text: z.string().min(1).max(500) }),
    result: z.object({ note: NoteSchema }),
    prepare: async (input) => ({ text: input.text.trim() }),
    preview: (payload) => ({ title: "Add a note to the dummy notebook", body: payload.text }),
    execute: async (payload) => {
      const note = { id: notes.length + 1, text: payload.text };
      notes.push(note);
      return { note };
    },
  });

  return { name: "dummy", tools: [listNotes, addNote] };
}
