import { execFile } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/** A failed child process, keeping what it printed (the Apple helper explains itself on stdout). */
export class ExecError extends Error {
  constructor(
    message: string,
    readonly code: number | string | null,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** Child process with an argv array (no shell). Rejects with an ExecError on non-zero exit or timeout. */
export function exec(file: string, args: readonly string[], timeoutMs = 120_000, env?: Record<string, string>): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) }, (error, stdout, stderr) => {
      if (error) reject(new ExecError(`${file.split("/").pop()} failed (${(error as NodeJS.ErrnoException).code ?? "killed"}; ${stdout.length} chars on stdout, ${stderr.length} on stderr)`, (error as NodeJS.ErrnoException).code ?? null, stdout, stderr));
      else resolve({ stdout, stderr });
    });
  });
}

export type Exec = typeof exec;
