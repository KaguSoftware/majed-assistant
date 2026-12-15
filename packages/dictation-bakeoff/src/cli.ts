import { parseArgs } from "node:util";
import { z } from "zod";
import { CategorySchema } from "./script.ts";

const BakeoffArgsSchema = z.object({
  engines: z.array(z.string()).optional(),
  category: CategorySchema.optional(),
  limit: z.number().int().positive().optional(),
  vocabulary: z.string().optional(),
  helper: z.string().optional(),
  mlxVenv: z.string().optional(),
  whisperModel: z.string().optional(),
  dir: z.string().optional(),
  allowChanged: z.boolean().optional(),
  help: z.boolean().optional(),
});
export type BakeoffArgs = z.infer<typeof BakeoffArgsSchema>;

/** Parses `dictation:bakeoff` options. Unknown flags, unknown engine names and a non-numeric --limit are errors with a message. */
export function parseBakeoffArgs(argv: string[], knownEngines: readonly string[]): BakeoffArgs {
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    strict: true,
    options: { help: { type: "boolean" }, "allow-changed": { type: "boolean" }, engines: { type: "string" }, category: { type: "string" }, limit: { type: "string" }, vocabulary: { type: "string" }, helper: { type: "string" }, "mlx-venv": { type: "string" }, "whisper-model": { type: "string" }, dir: { type: "string" } },
  });
  const engineNames = values.engines?.split(",").map((e) => e.trim()).filter(Boolean);
  if (values.engines !== undefined && engineNames?.length === 0) throw new Error("--engines needs at least one engine name");
  const known = z.string().superRefine((e, ctx) => {
    if (!knownEngines.includes(e)) ctx.addIssue({ code: "custom", message: `unknown engine "${e}" (known: ${knownEngines.join(", ")})` });
  });
  const parsed = z
    .object({
      engines: z.array(known).optional(),
      category: z.string().optional(),
      limit: z.string().regex(/^[1-9]\d*$/, "--limit must be a whole number of at least 1").transform(Number).optional(),
    })
    .safeParse({ engines: engineNames, category: values.category, limit: values.limit });
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".") || "argument"}: ${i.message}`).join("; "));
  return BakeoffArgsSchema.parse({
    ...parsed.data,
    ...(values.vocabulary ? { vocabulary: values.vocabulary } : {}),
    ...(values.helper ? { helper: values.helper } : {}),
    ...(values["mlx-venv"] ? { mlxVenv: values["mlx-venv"] } : {}),
    ...(values["whisper-model"] ? { whisperModel: values["whisper-model"] } : {}),
    ...(values.dir ? { dir: values.dir } : {}),
    ...(values["allow-changed"] ? { allowChanged: true } : {}),
    ...(values.help ? { help: true } : {}),
  });
}
