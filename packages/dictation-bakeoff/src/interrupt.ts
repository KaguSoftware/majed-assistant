import type { Interface } from "node:readline/promises";
import { killAllRecordingsNow } from "./ffmpeg.ts";

/**
 * Raw-mode terminals deliver Ctrl-C to readline, not to the process group, so ffmpeg would keep recording the
 * microphone. On readline's SIGINT: stop every ffmpeg (q, then kill, partial clips deleted), run `after`, then exit 130.
 */
export function attachInterrupt(rl: Pick<Interface, "on">, options: { exit?: (code: number) => void; after?: () => void; log?: (message: string) => void } = {}): void {
  rl.on("SIGINT", () => {
    killAllRecordingsNow();
    options.after?.();
    (options.log ?? console.log)("\nStopped. Nothing half-recorded is kept; run the same command to resume.");
    (options.exit ?? process.exit)(130);
  });
}
