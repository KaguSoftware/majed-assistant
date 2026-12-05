/** Runs a command without a shell (unless asked) and collects its output. */
import { spawn } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Only for commands Majed wrote himself in the repo list, such as a test command. */
  shell?: boolean;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type Exec = (cmd: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

const MAX_OUTPUT = 1_000_000;

/** Keeps the end of a long output, which is where errors and test summaries are. */
export function tail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;
}

export const exec: Exec = (cmd, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: options.shell ?? false,
      // Its own process group, so a timeout or stop also ends whatever it started.
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const kill = (): void => killGroup(child.pid);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, options.timeoutMs)
      : undefined;
    options.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = tail(stdout + chunk.toString(), MAX_OUTPUT);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString(), MAX_OUTPUT);
    });
    const done = (): void => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
    };
    child.on("error", (error) => {
      done();
      reject(new Error(`Could not run ${cmd}: ${error.message}`));
    });
    child.on("close", (code) => {
      done();
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });

/** SIGTERM to the whole process group, then SIGKILL if it is still there after a few seconds. */
export function killGroup(pid: number | undefined): void {
  if (!pid) return;
  const send = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch {
      // Already gone.
    }
  };
  send("SIGTERM");
  setTimeout(() => send("SIGKILL"), 5_000).unref();
}
