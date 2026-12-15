import { MLX_MODELS, mlxAvailable, type MlxServer, type MlxSettings } from "./mlx-server.ts";
import { UnavailableError, type Runner } from "./types.ts";

/** `cohere`: the warm server. English and Arabic; Turkish is unsupported (it returns empty), so Turkish is unavailable. */
export function cohereRunner(settings: MlxSettings, server: MlxServer): Runner {
  return {
    id: "cohere",
    label: "Cohere Transcribe 2.0 (warm server)",
    available: async () => mlxAvailable(settings, MLX_MODELS.cohere, "server"),
    prepare: async () => void (await server.start()),
    async transcribe(clip, { lang }) {
      if (lang === "tr") throw new UnavailableError("Cohere Transcribe does not support Turkish");
      const started = performance.now();
      const r = await server.transcribe(MLX_MODELS.cohere, lang, clip.path);
      return { text: r.text, seconds: (performance.now() - started) / 1000, ...(r.retried ? { retried: true } : {}) };
    },
  };
}
