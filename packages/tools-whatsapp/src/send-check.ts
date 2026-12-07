/**
 * `pnpm --filter @assistant/tools-whatsapp send:check`: a by-hand look at what
 * the send steps see in WhatsApp desktop right now. It reads the window through
 * the Accessibility API and prints it. It opens nothing, types nothing and
 * presses nothing. Run it with a chat open to check the chat header, the message
 * field and the send button are found before a first real send.
 */
import { checkScreen, macWhatsAppUi } from "./ui.js";

const ui = macWhatsAppUi();
const out = (line: string) => process.stdout.write(`${line}\n`);

out(`WhatsApp desktop installed: ${await ui.installed()}`);
out(`WhatsApp desktop running:   ${await ui.running()}`);
out(`Accessibility allowed for this process (${process.execPath}): ${await ui.accessibilityAllowed()}`);
try {
  const screen = await ui.readScreen();
  out(`Window found:          ${screen.windowFound}`);
  out(`Window title:          ${screen.windowTitle ?? "(none)"}`);
  out(`Field in front window: ${screen.fieldInWindow}`);
  out(`Focused:               ${screen.focusedRole ?? "(nothing)"}, ${screen.focusedValue === null ? "no text" : `${screen.focusedValue.length} characters`}`);
  out(`Pane headings:         ${screen.paneHeadings.length ? screen.paneHeadings.join(" | ") : "(none)"}`);
  out(`Pane send buttons:     ${screen.paneSendButtons}`);
  out(`Pane holds chat list:  ${screen.paneHasChatList} (must be false: the pane may hold only the open conversation)`);
  const [name, digits, text] = process.argv.slice(2);
  if (name && digits && text !== undefined) {
    const verdict = checkScreen(screen, { chatName: name, phoneDigits: digits, text });
    out(verdict.ok ? "Check: this screen would pass; send would be pressed." : `Check: would stop: ${verdict.reason}`);
  } else {
    out('To test the check too, add: "<chat name>" <number digits> "<text in the field>"');
  }
} catch (error) {
  out(`Reading the window failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
