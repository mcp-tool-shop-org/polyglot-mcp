/**
 * Google Colab Compute Units backend for `@mcptoolshop/polyglot-mcp`.
 *
 * Opt-in via `POLYGLOT_PROVIDER=colab`. Runs `translategemma:12b` (default on
 * 16 GB T4 VRAM — overrides easily with `POLYGLOT_COLAB_MODEL` or `POLYGLOT_MODEL`)
 * inside managed Google Colab GPU VM(s) via `@mcptoolshop/colab-compute`:
 *
 * - Single-document `translate()` / `translateMarkdown()` share a warm process-level
 *   `ColabPolyglotClient` (lazy-booted on first call, stopped automatically on exit).
 * - Multi-language `translateAll()` horizontally shards the 7 target languages
 *   (`ja`, `zh`, `es`, `fr`, `hi`, `it`, `pt-BR`) across **`2× T4`** workers via
 *   `ColabShardPool` (zero shared semaphore contention between independent Colab GPUs,
 *   automatic `HTTP 412` / `503` worker degradation, guaranteed `stopAllOwned()` in `finally`).
 */

import {
  COLAB_CARDS,
  ColabComputeError,
  ColabOllamaClient,
  ColabSessionManager,
  ColabShardPool,
  DEFAULT_CARD,
  isValidCard,
  parseCardChain,
  scrubColabSecrets,
  type CardShape,
  type ColabCard,
  type ColabExecutor,
  type ColabProbeResult,
  type ShardItem,
  type ShardWorkerContext,
} from "@mcptoolshop/colab-compute";
import { PolyglotError } from "./errors.js";
import { MIN_NUM_PREDICT, estimateTokens, resolveNumCtx } from "./numCtx.js";
import type {
  OllamaGenerateRequest,
  OllamaGenerateResponse,
  OllamaModel,
  StreamCallback,
} from "./ollama.js";

/** Default TranslateGemma size sized for a 16 GB Colab T4 (8.1 GB Q4 + KV cache headroom). */
export const DEFAULT_COLAB_TRANSLATE_MODEL = "translategemma:12b";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/** Duck-typed Ollama client contract shared by local `OllamaClient` and `ColabPolyglotClient`. */
export interface TranslateOllamaLike {
  ensureRunning(): Promise<boolean>;
  ensureModel(model: string): Promise<boolean>;
  /** Optional combined readiness check that avoids duplicate /api/tags probes. */
  ensureReady?(model: string): Promise<"ok" | "ollama_unavailable" | "model_pull_failed">;
  generate(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse>;
  generateStream(req: OllamaGenerateRequest, onToken: StreamCallback): Promise<OllamaGenerateResponse>;
  listModels(): Promise<OllamaModel[]>;
}

export interface PolyglotColabConfig {
  readonly cardChain: readonly ColabCard[];
  readonly shape: CardShape;
  readonly session: string;
  readonly workers: number;
  readonly defaultModel: string;
  readonly autoStart: boolean;
  readonly stopOnExit: boolean;
  readonly minBalanceCu: number;
  readonly maxRateCuPerHr: number | null;
  readonly capCu: number | null;
  readonly wallMs: number | null;
  readonly keepAlive: string;
  readonly colabBin?: string;
}

export interface ColabPolyglotClientOptions {
  /** Test seam — inject a fake CLI executor for zero-spend unit tests. */
  executor?: ColabExecutor;
  /** Optional clock provider for deterministic budget tests. */
  now?: () => number;
  /** Existing worker client from `ColabShardPool` (lifecycle owned by the pool). */
  existingOllama?: ColabOllamaClient;
}

export function isColabProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const provider = (env.POLYGLOT_PROVIDER ?? "").trim().toLowerCase();
  if (provider === "colab") return true;
  const legacy = (env.POLYGLOT_COLAB_ENABLED ?? "").trim().toLowerCase();
  return TRUE_VALUES.has(legacy);
}

function parseBoolEnv(varName: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const norm = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(norm)) return true;
  if (FALSE_VALUES.has(norm)) return false;
  throw new PolyglotError({
    code: "CONFIG_ERROR",
    message: `Invalid boolean in ${varName}: "${raw}".`,
    hint: `Set ${varName} to true/false (or 1/0, yes/no, on/off).`,
    retryable: false,
  });
}

function parseOptionalNumberEnv(
  varName: string,
  raw: string | undefined,
  opts: { min: number; integer?: boolean }
): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < opts.min || (opts.integer && !Number.isInteger(n))) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Invalid number in ${varName}: "${raw}".`,
      hint: `Set ${varName} to a ${opts.integer ? "whole " : ""}number >= ${opts.min}.`,
      retryable: false,
    });
  }
  return n;
}

/**
 * Parse Google Colab configuration from environment variables.
 * Returns `null` when `POLYGLOT_PROVIDER` is unset or `local`/`ollama`.
 */
export function loadPolyglotColabConfig(
  env: NodeJS.ProcessEnv = process.env
): PolyglotColabConfig | null {
  const rawProvider = (env.POLYGLOT_PROVIDER ?? "").trim().toLowerCase();
  if (
    rawProvider !== "" &&
    rawProvider !== "local" &&
    rawProvider !== "ollama" &&
    rawProvider !== "colab"
  ) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Unknown POLYGLOT_PROVIDER: "${env.POLYGLOT_PROVIDER}".`,
      hint: 'Set POLYGLOT_PROVIDER to "local" (default) or "colab".',
      retryable: false,
    });
  }
  if (!isColabProviderEnabled(env)) return null;

  const rawGpu = env.POLYGLOT_COLAB_GPU?.trim();
  if (rawGpu && rawGpu.toUpperCase() !== "AUTO") {
    const bad = rawGpu
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((t) => t.length === 0 || !isValidCard(t));
    if (bad.length > 0) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Invalid POLYGLOT_COLAB_GPU: "${rawGpu}".`,
        hint: "Use T4 (default), auto (T4,L4), L4, A100, G4, V5E1, V6E1, CPU, or a comma chain like L4,T4.",
        retryable: false,
      });
    }
  }
  const cardChain = parseCardChain(rawGpu);

  const rawShape = (env.POLYGLOT_COLAB_SHAPE ?? "standard").trim().toLowerCase();
  if (rawShape !== "standard" && rawShape !== "high-mem") {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Invalid POLYGLOT_COLAB_SHAPE: "${env.POLYGLOT_COLAB_SHAPE}".`,
      hint: 'Set POLYGLOT_COLAB_SHAPE to "standard" or "high-mem".',
      retryable: false,
    });
  }

  const session = (env.POLYGLOT_COLAB_SESSION ?? "polyglot-mcp").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(session)) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Invalid POLYGLOT_COLAB_SESSION: "${session}".`,
      hint: "Session names must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ (no leading dash).",
      retryable: false,
    });
  }

  const primarySpec = COLAB_CARDS[cardChain[0]];
  const parsedWorkers = parseOptionalNumberEnv("POLYGLOT_COLAB_WORKERS", env.POLYGLOT_COLAB_WORKERS, {
    min: 1,
    integer: true,
  });
  const workers = Math.min(parsedWorkers ?? Math.min(2, primarySpec.poolCeiling), Math.max(1, primarySpec.poolCeiling));

  const defaultModel =
    env.POLYGLOT_COLAB_MODEL?.trim() ||
    env.POLYGLOT_MODEL?.trim() ||
    DEFAULT_COLAB_TRANSLATE_MODEL;

  const minBalanceCu =
    parseOptionalNumberEnv("POLYGLOT_COLAB_MIN_BALANCE", env.POLYGLOT_COLAB_MIN_BALANCE, {
      min: 0,
    }) ?? 1.0;
  const maxRateCuPerHr = parseOptionalNumberEnv(
    "POLYGLOT_COLAB_MAX_RATE",
    env.POLYGLOT_COLAB_MAX_RATE,
    { min: 0.01 }
  );
  const capCu = parseOptionalNumberEnv("POLYGLOT_COLAB_CAP_CU", env.POLYGLOT_COLAB_CAP_CU, {
    min: 0.01,
  });
  const wallMs = parseOptionalNumberEnv("POLYGLOT_COLAB_WALL_MS", env.POLYGLOT_COLAB_WALL_MS, {
    min: 1_000,
    integer: true,
  });

  const keepAlive = (env.POLYGLOT_COLAB_KEEP_ALIVE ?? "20m").trim() || "20m";
  const colabBin = env.POLYGLOT_COLAB_BIN?.trim() || undefined;

  return {
    cardChain,
    shape: rawShape,
    session,
    workers,
    defaultModel,
    autoStart: parseBoolEnv("POLYGLOT_COLAB_AUTO_START", env.POLYGLOT_COLAB_AUTO_START, true),
    stopOnExit: parseBoolEnv("POLYGLOT_COLAB_STOP_ON_EXIT", env.POLYGLOT_COLAB_STOP_ON_EXIT, true),
    minBalanceCu,
    maxRateCuPerHr,
    capCu,
    wallMs,
    keepAlive,
    ...(colabBin ? { colabBin } : {}),
  };
}

function mapColabError(err: unknown): PolyglotError {
  if (err instanceof PolyglotError) return err;
  if (err instanceof ColabComputeError) {
    const safeMsg = scrubColabSecrets(err.message);
    switch (err.code) {
      case "TIMEOUT":
      case "ABORTED":
        return new PolyglotError({
          code: "OLLAMA_TIMEOUT",
          message: safeMsg,
          hint: "Colab translation timed out. Retry or use translategemma:12b on T4.",
          retryable: true,
        });
      case "MODEL_NOT_FOUND":
        return new PolyglotError({
          code: "MODEL_NOT_FOUND",
          message: safeMsg,
          hint: `Verify the model name (default on T4 is "${DEFAULT_COLAB_TRANSLATE_MODEL}").`,
          retryable: false,
        });
      case "BOOTSTRAP_FAILED":
        return new PolyglotError({
          code: "MODEL_PULL_FAILED",
          message: safeMsg,
          hint: "Could not bootstrap Ollama or pull TranslateGemma inside the Colab VM.",
          retryable: err.retryable,
        });
      default:
        return new PolyglotError({
          code: "OLLAMA_UNAVAILABLE",
          message: safeMsg,
          hint: `Colab backend error (${err.code}). Verify "colab usage" and POLYGLOT_COLAB_GPU (${DEFAULT_CARD} is most consistently available).`,
          retryable: err.retryable,
        });
    }
  }
  const safeMsg = scrubColabSecrets(err instanceof Error ? err.message : String(err));
  return new PolyglotError({
    code: "OLLAMA_ERROR",
    message: `Colab backend failed: ${safeMsg}`,
    hint: 'Check Google Colab CLI login ("colab usage") and GPU availability.',
    retryable: false,
  });
}

function withContextGuard(req: OllamaGenerateRequest): OllamaGenerateRequest {
  const numCtx = req.options?.num_ctx ?? resolveNumCtx(req.model);
  const promptTokens = estimateTokens(req.prompt);
  let numPredict = req.options?.num_predict;
  if (numPredict === undefined) numPredict = numCtx - promptTokens;
  if (promptTokens + numPredict > numCtx || numPredict < MIN_NUM_PREDICT) {
    throw new PolyglotError({
      code: "PROMPT_EXCEEDS_CONTEXT",
      message: `Prompt of about ${promptTokens} tokens plus num_predict ${numPredict} does not fit num_ctx ${numCtx}.`,
      hint: "Use a smaller batch or raise POLYGLOT_NUM_CTX together with the server's OLLAMA_CONTEXT_LENGTH.",
      retryable: false,
    });
  }
  return { ...req, options: { ...req.options, num_ctx: numCtx, num_predict: numPredict } };
}

/**
 * `TranslateOllamaLike` backed by a managed Google Colab GPU VM running Ollama on loopback.
 */
export class ColabPolyglotClient implements TranslateOllamaLike {
  readonly config: PolyglotColabConfig;
  private readonly manager: ColabSessionManager | null;
  private readonly ollama: ColabOllamaClient;
  private ready = false;

  constructor(config: PolyglotColabConfig, options: ColabPolyglotClientOptions = {}) {
    this.config = config;
    if (options.existingOllama) {
      this.manager = null;
      this.ollama = options.existingOllama;
      this.ready = true;
    } else {
      this.manager = new ColabSessionManager({
        executor: options.executor,
        colabBin: config.colabBin,
        minBalanceCu: config.minBalanceCu,
        maxRateCuPerHr: config.maxRateCuPerHr,
        capCu: config.capCu,
        wallMs: config.wallMs,
        autoStart: config.autoStart,
        stopOnExit: config.stopOnExit,
        now: options.now,
      });
      this.ollama = new ColabOllamaClient(this.manager, {
        session: config.session,
        cardChain: config.cardChain,
        shape: config.shape,
        defaultModel: config.defaultModel,
        keepAlive: config.keepAlive,
      });
    }
  }

  /** Non-billing preflight check (`colab usage` + `colab sessions` only — zero VM allocation). */
  async probe(timeoutMs = 15_000): Promise<ColabProbeResult> {
    return this.ollama.probe(this.config.defaultModel, Math.max(timeoutMs, 15_000));
  }

  async ensureRunning(): Promise<boolean> {
    if (this.ready) return true;
    const p = await this.probe();
    return p.reachable && p.ready;
  }

  async ensureModel(model: string): Promise<boolean> {
    try {
      await this.ollama.ensureReady(model);
      this.ready = true;
      return true;
    } catch (err) {
      if (err instanceof ColabComputeError && (err.code === "AUTH_FAILED" || err.code === "INSUFFICIENT_BALANCE" || err.code === "CAP_EXCEEDED" || err.code === "WALL_EXCEEDED")) {
        throw mapColabError(err);
      }
      return false;
    }
  }

  async generate(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse> {
    const guarded = withContextGuard(req);
    try {
      const res = await this.ollama.generate({
        model: guarded.model,
        prompt: guarded.prompt,
        options: guarded.options,
        keep_alive: this.config.keepAlive,
      });
      this.ready = true;
      return {
        model: res.model,
        response: res.response,
        done: res.done,
        total_duration: res.totalDurationNs,
        load_duration: res.loadDurationNs,
        eval_count: res.evalCount,
        eval_duration: res.evalDurationNs,
      };
    } catch (err) {
      throw mapColabError(err);
    }
  }

  async generateStream(
    req: OllamaGenerateRequest,
    onToken: StreamCallback
  ): Promise<OllamaGenerateResponse> {
    const res = await this.generate(req);
    if (res.response) onToken(res.response);
    return res;
  }

  async listModels(): Promise<OllamaModel[]> {
    // Non-billing before first translation: only query /api/tags once a VM is warm.
    if (!this.ready) return [];
    try {
      const tags = await this.ollama.tags();
      return tags.map((t) => ({
        name: t.name || t.model || "",
        size: t.size ?? 0,
        digest: t.digest ?? "",
      }));
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {
    this.ready = false;
    if (this.manager) {
      await this.manager.stopAllOwned();
    }
  }
}

// ─── Shared process-level singleton for single-call tools ─────────

let sharedColabClient: ColabPolyglotClient | null = null;
let sharedColabSignature: string | null = null;

export function getSharedColabClient(
  config: PolyglotColabConfig,
  options?: ColabPolyglotClientOptions
): ColabPolyglotClient {
  const sig = JSON.stringify({
    cardChain: config.cardChain,
    shape: config.shape,
    session: config.session,
    defaultModel: config.defaultModel,
    colabBin: config.colabBin ?? "",
  });
  if (!sharedColabClient || sharedColabSignature !== sig || options?.executor) {
    sharedColabClient = new ColabPolyglotClient(config, options);
    sharedColabSignature = sig;
  }
  return sharedColabClient;
}

export async function shutdownSharedColabClient(): Promise<void> {
  if (!sharedColabClient) return;
  const current = sharedColabClient;
  sharedColabClient = null;
  sharedColabSignature = null;
  await current.close();
}

// ─── 2× T4 Horizontal Sharding for translateAll() ─────────────────

export interface ShardedColabTranslateOptions<TResult> {
  readonly config: PolyglotColabConfig;
  readonly model: string;
  readonly items: readonly ShardItem<string>[];
  readonly runForWorker: (langCode: string, client: ColabPolyglotClient, worker: ShardWorkerContext) => Promise<TResult>;
  readonly executor?: ColabExecutor;
  readonly now?: () => number;
}

export interface ShardedColabTranslateSummary<TResult> {
  readonly results: Map<string, TResult>;
  readonly errors: Map<string, string>;
  readonly provisionedWorkers: number;
  readonly workerSessions: readonly string[];
  readonly allSessionsStopped: boolean;
  readonly estimatedCuSpent: number;
}

/**
 * Horizontally shard multi-language translations across `1..N` Google Colab GPUs
 * (defaults to `2× T4` with `HTTP 412` / `503` automatic worker degradation) via
 * `ColabShardPool`. Guarantees all process-owned Colab VMs are stopped in `finally`.
 */
export async function runShardedColabLanguages<TResult>(
  opts: ShardedColabTranslateOptions<TResult>
): Promise<ShardedColabTranslateSummary<TResult>> {
  const manager = new ColabSessionManager({
    executor: opts.executor,
    colabBin: opts.config.colabBin,
    minBalanceCu: opts.config.minBalanceCu,
    maxRateCuPerHr: opts.config.maxRateCuPerHr,
    capCu: opts.config.capCu,
    wallMs: opts.config.wallMs,
    autoStart: opts.config.autoStart,
    stopOnExit: opts.config.stopOnExit,
    now: opts.now,
  });

  const pool = new ColabShardPool(manager);
  const results = new Map<string, TResult>();
  const errors = new Map<string, string>();
  const workerClients = new Map<string, ColabPolyglotClient>();

  try {
    const summary = await pool.run<string, TResult>(
      opts.items,
      async (item, workerCtx) => {
        let client = workerClients.get(workerCtx.session.name);
        if (!client) {
          client = new ColabPolyglotClient(opts.config, { existingOllama: workerCtx.ollama });
          workerClients.set(workerCtx.session.name, client);
        }
        return opts.runForWorker(item.payload, client, workerCtx);
      },
      {
        sessionPrefix: opts.config.session,
        maxWorkers: Math.min(opts.config.workers, Math.max(1, opts.items.length)),
        cardChain: opts.config.cardChain,
        shape: opts.config.shape,
        autoDegradeWorkers: true,
        maxItemRetries: 1,
        onWorkerStart: async (workerCtx) => {
          await workerCtx.ollama.ensureReady(opts.model);
        },
      }
    );

    for (const outcome of summary.outcomes) {
      if (outcome.ok && outcome.value !== undefined) {
        results.set(outcome.id, outcome.value);
      } else {
        errors.set(
          outcome.id,
          scrubColabSecrets(outcome.errorMessage ?? outcome.errorCode ?? "Colab shard worker failed")
        );
      }
    }

    return {
      results,
      errors,
      provisionedWorkers: summary.provisionedWorkers,
      workerSessions: summary.workerCards.map((w) => w.session),
      allSessionsStopped: summary.allSessionsStopped,
      estimatedCuSpent: summary.estimatedCuSpent,
    };
  } finally {
    await manager.stopAllOwned();
  }
}
