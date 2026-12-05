/** Reading a password in the terminal without showing any of it. */

/**
 * Reads one line from `input` without echoing a single character, including
 * on backspace or paste. Works on raw keystrokes instead of readline, whose
 * line redraws print the typed text.
 */
export function readHidden(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const tty = input as NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
    const raw = Boolean(tty.isTTY && tty.setRawMode);
    let value = "";

    const finish = (error?: Error): void => {
      input.removeListener("data", onData);
      if (raw) tty.setRawMode?.(false);
      input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };

    const onData = (chunk: Buffer | string): void => {
      for (const char of chunk.toString()) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\x03") return finish(new Error("Cancelled."));
        if (char === "\x7f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };

    output.write(question);
    if (raw) tty.setRawMode?.(true);
    input.on("data", onData);
    input.resume();
  });
}
