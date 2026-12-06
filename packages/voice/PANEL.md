# Voice: what the Kagu OS panel must call

Two endpoints on the brain, reached the same way as `/v1/chat`: through Kagu OS's server, the Tailscale Funnel and the gate key, with the Kagu OS bearer token. No token or no admin role gives 401. `VOICE_ACCESS=owner` on the brain limits both to Majed (403 for other admins).

## Mic button: hold, speak, let go

1. Record on the phone or browser as `audio/mp4` (m4a, what iOS and Safari produce) or `audio/webm` (Chrome). Max 120 seconds and 10 MB.
2. `POST /v1/voice/transcribe` with the raw audio as the body and its `Content-Type` set to the recording's type. No multipart. Optional `?language=en|ar|tr` skips auto-detection.
3. Response: `{ "text": string, "language": "en"|"ar"|"tr", "durationMs": number }`.
4. Put `text` into the chat as if typed: `POST /v1/chat`.

Errors are `{ "error": { "code", "message" } }`: 413 too_long, 415 unsupported_media, 422 unsupported_language, bad_audio or no_speech (show "I didn't catch that"), 403 forbidden, 500 engine_failed.

## Reading the answer aloud

When the chat reply finishes, `POST /v1/voice/speak` with JSON `{ "text": string (max 2000 chars), "language"?: "en"|"ar"|"tr" }`. The voice follows the text's script unless `language` is given. The response body is `audio/mp4`, with the language used in the `X-Voice-Language` header. Play it with an `<audio>` element or `expo-av`. Send the reply text only, never tool output, and split long replies by paragraph to stay under the limit.

## Notes

- First transcription after the brain starts takes about 8 seconds while the model loads; later ones about 2 seconds.
- Both calls are plain request and response, so the Kagu OS server can proxy them without streaming. Pass the audio through as bytes and do not log it.
- On iOS, ask for microphone permission up front, and set the audio session to play and record so the spoken reply is audible with the silent switch on.
