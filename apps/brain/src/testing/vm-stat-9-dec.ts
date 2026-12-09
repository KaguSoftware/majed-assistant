/**
 * vm_stat on Majed's Mac (36 GB) on 9 Dec 2026, when the brain refused qwen3:30b-a3b with "only 16.6 GB free,
 * needs about 20 GB". Activity Monitor showed about 17 GB of app memory, 15 GB of cached files, no swap and green
 * pressure, and Ollama loaded the model fine when asked directly. File-backed plus anonymous pages equal active,
 * inactive and speculative pages, as they do on a real Mac.
 */
export const VM_STAT_9_DEC = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               126931.",
  "Pages active:                            1090670.",
  "Pages inactive:                           820445.",
  "Pages speculative:                        141081.",
  "Pages throttled:                               0.",
  "Pages wired down:                         137530.",
  "Pages purgeable:                           35403.",
  "File-backed pages:                        947637.",
  "Anonymous pages:                         1104559.",
  "Pages stored in compressor:                    0.",
  "Pages occupied by compressor:                  0.",
].join("\n");
