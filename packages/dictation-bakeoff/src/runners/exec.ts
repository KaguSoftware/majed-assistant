import { execFile } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/** Child process with an argv array (no shell). Rejects with the stderr on non-zero exit or timeout. */
export function exec(file: string, args: readonly string[], timeoutMs = 120_000): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} failed: ${error.message}\n${stderr}`.trim()));
      else resolve({ stdout, stderr });
    });
  });
}

export type Exec = typeof exec;
