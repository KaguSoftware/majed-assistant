/** The browser sign-in for one Gmail account: a loopback server that catches Google's redirect. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { GMAIL_BASE } from "./api.js";
import { buildAuthUrl, createPkce, exchangeCode, GmailAuthError, newState, type OAuthClient } from "./oauth.js";

export interface LoginOptions {
  client: OAuthClient;
  fetch: typeof fetch;
  /** Called with the URL to open in the browser. */
  openUrl(url: string): void | Promise<void>;
  timeoutMs?: number;
}

/**
 * Signs in and returns the refresh token and the address that signed in.
 * The server listens on 127.0.0.1 only, takes one request for /callback, and
 * checks the state value, so nothing else on the Mac can finish the sign-in.
 */
export async function signIn(options: LoginOptions): Promise<{ refreshToken: string; email: string }> {
  const pkce = createPkce();
  const state = newState();

  const codePromise = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      const finish = (status: number, message: string, outcome: () => void) => {
        response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(message);
        clearTimeout(timer);
        server.close();
        outcome();
      };
      if (url.searchParams.get("state") !== state) {
        finish(400, "This sign-in did not start here. Close this tab and try again.", () =>
          reject(new GmailAuthError("The sign-in came back with the wrong state value, so it was ignored.")),
        );
      } else if (url.searchParams.get("error")) {
        finish(400, "Sign-in was cancelled. You can close this tab.", () =>
          reject(new GmailAuthError(`Google refused the sign-in (${url.searchParams.get("error")}).`)),
        );
      } else {
        const code = url.searchParams.get("code");
        if (!code) return void finish(400, "No code came back.", () => reject(new GmailAuthError("Google sent no code.")));
        finish(200, "Signed in. You can close this tab and go back to the terminal.", () => resolve({ code, redirectUri }));
      }
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new GmailAuthError("Timed out waiting for the browser sign-in."));
    }, options.timeoutMs ?? 5 * 60_000);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      void Promise.resolve(options.openUrl(buildAuthUrl({ client: options.client, redirectUri, state, challenge: pkce.challenge }))).catch(reject);
    });
  });

  const { code, redirectUri } = await codePromise;
  const tokens = await exchangeCode({ fetch: options.fetch, client: options.client, code, verifier: pkce.verifier, redirectUri });
  const response = await options.fetch(`${GMAIL_BASE}/profile`, {
    headers: { authorization: `Bearer ${tokens.accessToken}` },
    signal: AbortSignal.timeout(20_000),
  });
  const profile = z.object({ emailAddress: z.string() }).safeParse(await response.json().catch(() => undefined));
  if (!response.ok || !profile.success) {
    throw new GmailAuthError("Signed in, but Gmail would not return the account's address. Is the Gmail API enabled for this OAuth client's project?");
  }
  return { refreshToken: tokens.refreshToken, email: profile.data.emailAddress };
}
