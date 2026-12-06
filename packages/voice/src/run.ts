import { execFile } from "node:child_process";

export interface RunResult {
  stdout: string;
  stderr: string;
}
/** Runs a program with an argument list, never a shell. Tests pass a fake. */
export type Run = (command: string, args: readonly string[], options?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>;

export const systemRun: Run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(command, [...args], { timeout: options.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stderr })) : resolve({ stdout, stderr }),
    );
    child.stdin?.end(options.stdin ?? "");
  });
