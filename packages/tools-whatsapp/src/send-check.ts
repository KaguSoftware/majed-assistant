/**
 * `pnpm --filter @assistant/tools-whatsapp send:check`: a by-hand look at what
 * the send helper can see right now, without a send: whether WhatsApp desktop is
 * installed and open, whether the helper has its Accessibility permission, and
 * whether WhatsApp has a window. It reads nothing in WhatsApp and opens, types
 * and presses nothing. Reading the screen needs a send in progress (a one-time
 * code from the brain), so this cannot show the chat or the message field.
 */
import { HELPER_NAME, macWhatsAppUi } from "./ui.js";

const app = process.env["WHATSAPP_SEND_HELPER_PATH"];
const ui = macWhatsAppUi(app ? { app } : {});
const out = (line: string) => process.stdout.write(`${line}\n`);

out(`WhatsApp desktop installed: ${await ui.installed()}`);
out(`WhatsApp desktop running:   ${await ui.running()}`);
try {
  out(`Accessibility allowed for ${HELPER_NAME}: ${await ui.accessibilityAllowed()}`);
  out(`WhatsApp has a window:      ${await ui.windowFound()}`);
} catch (error) {
  out(`The send helper could not answer: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
