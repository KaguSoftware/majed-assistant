import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * One recorder per clips folder. A second one refuses to start while the first process is alive, so a resume can
 * never start on a file another ffmpeg still writes. A stale lock (dead pid) is replaced, and the partial
 * `*.part.wav` files it left are deleted. Returns the release function.
 */
export async function acquireRecorderLock(dir: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true });
  const lock = join(dir, "recording.lock");
  const existing = await readFile(lock, "utf8").then((t) => Number(t.trim()), () => undefined);
  if (existing !== undefined && Number.isInteger(existing) && existing !== process.pid && alive(existing)) {
    throw new Error(`another recorder (pid ${existing}) is already using ${dir}`);
  }
  await writeFile(lock, String(process.pid));
  for (const f of await readdir(dir)) if (f.endsWith(".part.wav") || f.endsWith(".trim.wav")) await rm(join(dir, f), { force: true });
  return () => rm(lock, { force: true });
}
