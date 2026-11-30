import { z } from 'zod';
import { serverIdSchema } from './servers.js';

/**
 * M36: Lokale KI (optional, docs/M36-LOKALE-KI-PLAN.md). Part of the module `ai`.
 *
 * - Ollama runs as the built-in app template `ollama` on one chosen server, bound
 *   to that server's Tailscale IP only (never 0.0.0.0), CPU only, with a CPU
 *   limit and priority `niedrig`.
 * - The core talks to it only on http://<tailscale ip>:OLLAMA_PORT and only on
 *   the paths of OLLAMA_PATHS; no redirects, capped answers, fixed timeouts.
 * - Models only from LOCAL_AI_MODELS (pinned tags).
 * - Routing decides local vs cloud; changing it needs step-up (it decides where
 *   data goes).
 *
 * Routes (admin session, module `ai`):
 * GET    /api/ai/local                         -> LocalAiStatus
 * POST   /api/ai/local/check   { serverId }    -> LocalAiCheck
 * POST   /api/ai/local/install { serverId, model } (step-up) -> 202 LocalAiStatus
 * POST   /api/ai/local/model   { model }       -> 202 LocalAiStatus (pull another listed model)
 * POST   /api/ai/local/benchmark {}            -> LocalAiBenchmark
 * PUT    /api/ai/local/routing { routing } (step-up) -> LocalAiStatus
 * DELETE /api/ai/local { confirmName } (step-up) -> 202 LocalAiStatus
 */

/** Pinned image of the template `ollama` (templates/apps/ollama/compose.yml). */
export const OLLAMA_IMAGE = 'ollama/ollama:0.40.19';
/** The only port the core calls (host port of the app, container port 11434). */
export const OLLAMA_PORT = 11434;
/** Template id and the fixed app folder on the server (/opt/homelab/apps/ki-ollama). */
export const LOCAL_AI_TEMPLATE_ID = 'ollama';
export const LOCAL_AI_APP_ID = 'ki-ollama';

/** Method + path the core may call on Ollama. Nothing else. */
export const OLLAMA_PATHS = {
  tags: { method: 'GET', path: '/api/tags' },
  show: { method: 'POST', path: '/api/show' },
  pull: { method: 'POST', path: '/api/pull' },
  generate: { method: 'POST', path: '/api/generate' },
  chat: { method: 'POST', path: '/api/chat' },
} as const;
export type OllamaCall = keyof typeof OLLAMA_PATHS;

/** Hard limits of the local model (CPU only: smaller than the cloud ones). */
export const LOCAL_AI_LIMITS = {
  /** One request at a time. */
  concurrency: 1,
  requestTimeoutMs: 240_000,
  pullTimeoutMs: 30 * 60_000,
  benchmarkTimeoutMs: 120_000,
  /** Status calls (/api/tags, /api/show). */
  infoTimeoutMs: 10_000,
  maxAnswerBytes: 1024 * 1024,
  maxOutputTokens: 800,
  /** Characters of the context text sent to the local model (and its cloud fallback). */
  maxContextChars: 24_000,
  numCtx: 8192,
  benchmarkTokens: 64,
} as const;

export interface LocalAiModel {
  /** Ollama name with pinned tag. */
  id: string;
  label: string;
  /** "1,5B", "3B". */
  params: string;
  sizeBytes: number;
  /** RAM the model needs while answering (weights + context + runtime). */
  ramMb: number;
  /** Minimum cores to recommend it. */
  minCores: number;
}

const GB = 1_000_000_000;

/** The allowlist. Small, q4 quantized models for CPU only. */
export const LOCAL_AI_MODELS: readonly LocalAiModel[] = [
  {
    id: 'qwen2.5:1.5b-instruct-q4_K_M',
    label: 'Qwen 2.5 1,5B',
    params: '1,5B',
    sizeBytes: Math.round(0.99 * GB),
    ramMb: 2048,
    minCores: 2,
  },
  {
    id: 'gemma2:2b-instruct-q4_K_M',
    label: 'Gemma 2 2B',
    params: '2B',
    sizeBytes: Math.round(1.71 * GB),
    ramMb: 2816,
    minCores: 2,
  },
  {
    id: 'qwen2.5:3b-instruct-q4_K_M',
    label: 'Qwen 2.5 3B',
    params: '3B',
    sizeBytes: Math.round(1.93 * GB),
    ramMb: 3584,
    minCores: 4,
  },
  {
    id: 'llama3.2:3b-instruct-q4_K_M',
    label: 'Llama 3.2 3B',
    params: '3B',
    sizeBytes: Math.round(2.02 * GB),
    ramMb: 3584,
    minCores: 4,
  },
];
export const LOCAL_AI_MODEL_IDS = LOCAL_AI_MODELS.map((m) => m.id) as [string, ...string[]];
export const localAiModelSchema = z.enum(LOCAL_AI_MODEL_IDS);
export type LocalAiModelId = z.infer<typeof localAiModelSchema>;
/** Recommended first: the small one for weak servers, the 3B one otherwise. */
export const LOCAL_AI_SMALL: LocalAiModelId = 'qwen2.5:1.5b-instruct-q4_K_M';
export const LOCAL_AI_LARGE: LocalAiModelId = 'qwen2.5:3b-instruct-q4_K_M';

export function localAiModel(id: string): LocalAiModel | null {
  return LOCAL_AI_MODELS.find((m) => m.id === id) ?? null;
}

/** Image and model layers need this much besides the model (MB). */
export const LOCAL_AI_DISK_EXTRA_MB = 2048;
/** Below this the server is refused, whatever the model. */
export const LOCAL_AI_MIN = { cores: 2, freeRamMb: 2048, freeDiskMb: 4096 } as const;

// ---------------------------------------------------------------------------
// Routing

export const LOCAL_AI_ROUTINGS = ['local_only', 'local_then_cloud', 'cloud_only'] as const;
export const localAiRoutingSchema = z.enum(LOCAL_AI_ROUTINGS);
export type LocalAiRouting = z.infer<typeof localAiRoutingSchema>;
export const LOCAL_AI_ROUTING_LABELS: Record<LocalAiRouting, string> = {
  local_only: 'Nur lokal',
  local_then_cloud: 'Lokal, dann Cloud',
  cloud_only: 'Nur Cloud',
};

// ---------------------------------------------------------------------------
// Performance check

export const localAiVerdictSchema = z.enum(['ok', 'weak', 'too_weak']);
export type LocalAiVerdict = z.infer<typeof localAiVerdictSchema>;

export const localAiCheckRequestSchema = z.strictObject({ serverId: serverIdSchema });

export const localAiCheckSchema = z.strictObject({
  serverId: serverIdSchema,
  serverName: z.string().max(64),
  verdict: localAiVerdictSchema,
  /** null when too weak. */
  recommended: localAiModelSchema.nullable(),
  /** Models that fit this server (RAM, disk, cores). */
  fits: z.array(localAiModelSchema),
  cores: z.number().int().nonnegative().nullable(),
  cpuModel: z.string().max(160).nullable(),
  arch: z.string().max(20).nullable(),
  /** null: unknown (agent older than M36). */
  avx2: z.boolean().nullable(),
  /** Free RAM minus the M10 reserve. */
  freeRamMb: z.number().int().nonnegative().nullable(),
  totalRamMb: z.number().int().nonnegative().nullable(),
  freeDiskMb: z.number().int().nonnegative().nullable(),
  online: z.boolean(),
  hasTailscaleIp: z.boolean(),
  /** German reasons ("4 Kerne mit AVX2", "Nur 1,2 GB RAM frei"). */
  reasons: z.array(z.string().max(200)).max(12),
});
export type LocalAiCheck = z.infer<typeof localAiCheckSchema>;

// ---------------------------------------------------------------------------
// Status

export const localAiStateSchema = z.enum([
  'none',
  'installing',
  'pulling',
  'ready',
  'error',
  'removing',
]);
export type LocalAiState = z.infer<typeof localAiStateSchema>;

export const localAiBenchmarkSchema = z.strictObject({
  model: localAiModelSchema,
  at: z.iso.datetime(),
  tokensPerSec: z.number().nonnegative(),
  promptTokensPerSec: z.number().nonnegative().nullable(),
  /** Seconds until the first token (load + prompt). */
  firstTokenSec: z.number().nonnegative().nullable(),
  verdict: z.enum(['ok', 'slow', 'too_slow']),
  /** German line ("8,4 Tokens/s: gut für Vorschläge"). */
  text: z.string().max(200),
});
export type LocalAiBenchmark = z.infer<typeof localAiBenchmarkSchema>;

export const localAiStatusSchema = z.strictObject({
  state: localAiStateSchema,
  serverId: serverIdSchema.nullable(),
  serverName: z.string().max(64).nullable(),
  /** Installed app (M21), its folder name is LOCAL_AI_APP_ID. */
  appId: z.string().max(64).nullable(),
  model: localAiModelSchema.nullable(),
  /** Models present on the Ollama instance (only listed ones). */
  pulled: z.array(localAiModelSchema),
  routing: localAiRoutingSchema,
  /** A cloud key is set (fallback possible). */
  cloudReady: z.boolean(),
  /** Host of that cloud provider ("api.anthropic.com"), null without key. */
  cloudHost: z.string().max(200).nullable(),
  /** "100.64.0.9:11434", null when not installed. */
  host: z.string().max(64).nullable(),
  benchmark: localAiBenchmarkSchema.nullable(),
  /** German error text of the last step. */
  lastError: z.string().max(300).nullable(),
  models: z.array(
    z.strictObject({
      id: localAiModelSchema,
      label: z.string().max(40),
      params: z.string().max(10),
      sizeBytes: z.number().int().nonnegative(),
      ramMb: z.number().int().nonnegative(),
    }),
  ),
  /** A local request is running right now (concurrency 1). */
  busy: z.boolean(),
});
export type LocalAiStatus = z.infer<typeof localAiStatusSchema>;

export const localAiInstallRequestSchema = z.strictObject({
  serverId: serverIdSchema,
  model: localAiModelSchema,
});
export const localAiModelRequestSchema = z.strictObject({ model: localAiModelSchema });
export const localAiRoutingRequestSchema = z.strictObject({ routing: localAiRoutingSchema });
/** The admin types the app folder name (LOCAL_AI_APP_ID). */
export const localAiRemoveRequestSchema = z.strictObject({ confirmName: z.string().max(64) });

/** Benchmark verdict thresholds (tokens per second of the answer). */
export const LOCAL_AI_SPEED = { ok: 5, slow: 2 } as const;
