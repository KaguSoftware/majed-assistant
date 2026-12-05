import { z } from "zod";

/** Majed's three Gmail accounts. The ids are what the models and the login command use. */
export const ACCOUNTS = ["personal", "bau", "kagu"] as const;
export const AccountSchema = z.enum(ACCOUNTS);
export type AccountId = z.infer<typeof AccountSchema>;

/** Keychain entry names. Values never leave the Keychain except to call Google. */
export const refreshTokenSecret = (account: AccountId): string => `gmail_refresh_token_${account}`;

/** Environment variable names for the Google OAuth client (Desktop app type). */
export const CLIENT_ID_ENV = "GOOGLE_OAUTH_CLIENT_ID";
export const CLIENT_SECRET_ENV = "GOOGLE_OAUTH_CLIENT_SECRET";
