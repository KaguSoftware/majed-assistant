import { MLX_MODELS, mlxAvailable, type MlxServer, type MlxSettings } from "./mlx-server.ts";
import type { Runner } from "./types.ts";

/** `nemotron`: the warm server with the language code given (without one it returned nothing for Arabic and Turkish). */
export function nemotronRunner(settings: MlxSettings, server: MlxServer): Runner {
  return {
    id: "nemotron",
    label: "Nemotron 3.5 ASR streaming 0.6B (warm server)",
    available: async () => mlxAvailable(settings, MLX_MODELS.nemotron, "server"),
    prepare: async () => void (await server.start()),
    async transcribe(clip, { lang }) {
      const started = performance.now();
      const r = await server.transcribe(MLX_MODELS.nemotron, lang, clip.path);
      return { text: r.text, seconds: (performance.now() - started) / 1000, ...(r.retried ? { retried: true } : {}) };
    },
  };
}

/**
 * `nemotron-stream`: the realtime WebSocket at a 320 ms delay, audio paced at real time in 100 ms chunks. Language is
 * auto-detected (the endpoint cannot take one), so its Arabic and Turkish rows are shown as they come out. `seconds`
 * is the lag between the last audio chunk and the completed transcript; time to first delta is reported beside it.
 */
export function nemotronStreamRunner(settings: MlxSettings, server: MlxServer): Runner {
  return {
    id: "nemotron-stream",
    label: "Nemotron 3.5 streaming, realtime WebSocket (320 ms, language auto-detected)",
    speedComparable: false,
    available: async () => mlxAvailable(settings, MLX_MODELS.nemotron, "server"),
    prepare: async () => void (await server.start()),
    async transcribe(clip) {
      const r = await server.stream(MLX_MODELS.nemotron, clip.path);
      return { text: r.text, seconds: r.lagSeconds, lagSeconds: r.lagSeconds, ...(r.firstDeltaSeconds !== undefined ? { firstDeltaSeconds: r.firstDeltaSeconds } : {}) };
    },
  };
}
