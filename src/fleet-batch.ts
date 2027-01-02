/**
 * Multi-repo fleet README translation engine with warm Google Colab worker pooling
 * and per-repo failure isolation.
 *
 * Designed for bulk `full-treatment` README localization waves:
 * - Shares a single warm Colab GPU worker pool (up to 5 workers, e.g. 3x L4 + 2x T4)
 *   across the entire multi-repo batch so `translategemma:12b` is pulled and loaded
 *   once per worker instead of cold-starting and tearing down per repo.
 * - Guarantees `stopAllOwned()` / pool teardown in `finally` AND on `SIGINT`/`SIGTERM`.
 * - Isolates failures per repository so one repo tripping `--on-lost-span`,
 *   `--on-untranslated`, or a translation error never aborts or discards passing repos.
 * - Emits a structured `fleet-translation-receipt.json` and exits 1 if any repo failed.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  COLAB_CARDS,
  ColabComputeError,
  ColabOllamaClient,
  ColabSessionManager,
  isValidCard,
  parseCardChain,
  resolveCardShape,
  scrubColabSecrets,
  type CardShape,
  type ColabCard,
  type ColabExecutor,
} from "@mcptoolshop/colab-compute";
import {
  ColabPolyglotClient,
  loadPolyglotColabConfig,
  type PolyglotColabConfig,
  type TranslateOllamaLike,
} from "./colab.js";
import { PolyglotError } from "./errors.js";
import { OllamaClient } from "./ollama.js";
import { loadPins } from "./pins.js";
import { loadProtectedTerms } from "./protectedTerms.js";
import { Semaphore } from "./semaphore.js";
import {
  LostSpanError,
  UntranslatedError,
  type LostSpan,
  type LostSpanPolicy,
  type UntranslatedPolicy,
  type UntranslatedSegment,
} from "./survival.js";
import { DEFAULT_MODEL } from "./translate.js";
import {
  TRANSLATE_ALL_LANGUAGES,
  buildNavBar,
  checkSourceNavBar,
  computeSourceContentHash,
  injectNavBar,
  upsertSourceShaMarker,
  type TargetLanguage,
} from "./translateAll.js";
import { translateMarkdown, type TranslateMarkdownOptions, type TranslateMarkdownResult } from "./translateMarkdown.js";

/** Hard ceiling on concurrent Colab workers for a single fleet wave (e.g. 3x L4 + 2x T4). */
export const MAX_FLEET_WORKERS = 5;

/** Default structured receipt filename written to the current working directory. */
export const DEFAULT_FLEET_RECEIPT = "fleet-translation-receipt.json";

/** Policy for lost protected spans or untranslated prose in fleet batch mode. */
export type FleetPolicy = "fail" | "warn" | "report";

export interface FleetTarget {
  readonly repoPath: string;
  readonly readmePath: string;
}

export interface PlannedColabWorker {
  readonly workerIndex: number;
  readonly session: string;
  readonly primaryCard: ColabCard;
  readonly cardChain: readonly ColabCard[];
  readonly shape: CardShape;
}

export interface ColabWorkerPlan {
  readonly cards: readonly ColabCard[];
  readonly requestedWorkers: number;
  readonly effectiveWorkers: number;
  readonly maxAllowedWorkers: number;
  readonly capped: boolean;
  readonly cardCounts: Partial<Record<ColabCard, number>>;
  readonly workers: readonly PlannedColabWorker[];
}

export interface WarmWorkerHandle {
  readonly workerIndex: number;
  readonly session: string;
  readonly card: ColabCard;
  readonly client: TranslateOllamaLike;
}

export interface WarmColabPool {
  warm(model: string): Promise<readonly WarmWorkerHandle[]>;
  getWorkers(): readonly WarmWorkerHandle[];
  teardown(): Promise<{ attempted: number; stopped: number; allStopped: boolean }>;
}

export interface FleetRepoReceipt {
  readonly repoPath: string;
  readonly readmePath: string;
  readonly status: "passed" | "failed" | "planned";
  readonly languages: readonly string[];
  readonly outputFiles: readonly string[];
  readonly navBarVerified: boolean;
  readonly lostSpans: readonly LostSpan[];
  readonly untranslated: readonly UntranslatedSegment[];
  readonly elapsedMs: number;
  readonly error?: string;
}

export interface FleetTranslationReceipt {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly elapsedMs: number;
  readonly provider: "colab" | "local";
  readonly model: string;
  readonly dryRun: boolean;
  readonly totalRepos: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly passed: readonly string[];
  readonly failed: readonly string[];
  readonly workerPlan?: ColabWorkerPlan;
  readonly targetLanguages: readonly string[];
  readonly repos: readonly FleetRepoReceipt[];
}

export type TranslateMarkdownFn = (
  markdown: string,
  from: string,
  to: string,
  options?: TranslateMarkdownOptions
) => Promise<TranslateMarkdownResult>;

export interface FleetBatchOptions {
  /** Positional repo directories or `<repo>/README.md` paths. */
  readonly inputs?: readonly string[];
  /** Path(s) to newline-delimited repo/README list files (`#` comments and blanks ignored). */
  readonly fromFile?: string | readonly string[];
  /** Base working directory used to resolve relative paths and default receipt path. */
  readonly cwd?: string;
  /** Enable Google Colab warm worker pool (equivalent to `POLYGLOT_PROVIDER=colab`). */
  readonly colab?: boolean;
  /** Explicit GPU card priority list (e.g. `["L4", "T4"]` or `"L4,T4"`). */
  readonly cards?: string | readonly ColabCard[];
  /** Requested Colab worker count (1..5, e.g. 5 for 3x L4 + 2x T4). */
  readonly workers?: number;
  /** Explicit Colab config override (otherwise resolved from env + CLI flags). */
  readonly colabConfig?: PolyglotColabConfig;
  /** Ollama/Colab model override (defaults to `translategemma:12b` on Colab). */
  readonly model?: string;
  /** Source language code (default: `"en"`). */
  readonly sourceLang?: string;
  /** Target language code subset (default: all 7 languages). */
  readonly targetLangs?: readonly string[];
  /** Local-mode concurrency when not using Colab (default: 2, max: 3). */
  readonly concurrency?: number;
  /** Inject/refresh the language nav bar on source + translated READMEs (default: true). */
  readonly navBar?: boolean;
  /** Policy when protected spans are lost (default: `"fail"`). */
  readonly onLostSpan?: FleetPolicy;
  /** Policy when prose lines come back untranslated (default: `"fail"`). */
  readonly onUntranslated?: FleetPolicy;
  /** Output path for `fleet-translation-receipt.json` (default: `<cwd>/fleet-translation-receipt.json`). */
  readonly receiptPath?: string;
  /** Whether to write the receipt file to disk (default: true). */
  readonly writeReceipt?: boolean;
  /** Validate inputs and compute plan/receipt with zero network, Colab, or Ollama calls. */
  readonly dryRun?: boolean;
  /** Environment variables (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional clock provider for deterministic tests. */
  readonly now?: () => number;
  /** Test seam — inject a fake `colab` CLI executor for `$0.00` tests. */
  readonly colabExecutor?: ColabExecutor;
  /** Test seam — inject a mock warm Colab pool factory for `$0.00` tests. */
  readonly createColabPool?: (
    plan: ColabWorkerPlan,
    config: PolyglotColabConfig,
    model: string
  ) => WarmColabPool;
  /** Test seam — inject a mock local `TranslateOllamaLike` client for `$0.00` tests. */
  readonly localClient?: TranslateOllamaLike;
  /** Test seam — inject a mock `translateMarkdown` implementation for `$0.00` tests. */
  readonly translateMarkdownFn?: TranslateMarkdownFn;
  /** Optional progress callback fired after each repo finishes. */
  readonly onRepoComplete?: (repo: FleetRepoReceipt, index: number, total: number) => void;
}

export interface FleetBatchResult {
  readonly receipt: FleetTranslationReceipt;
  readonly exitCode: 0 | 1;
  readonly receiptPath: string;
}

export interface FleetCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// ─── Policy & Language Helpers ───────────────────────────────────

export function parseFleetPolicy(
  raw: string | undefined,
  fallback: FleetPolicy,
  flagName: string
): FleetPolicy {
  if (raw === undefined) return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "fail" || norm === "warn" || norm === "report") {
    return norm;
  }
  throw new PolyglotError({
    code: "CONFIG_ERROR",
    message: `Invalid ${flagName} value: ${JSON.stringify(raw)}.`,
    hint: `Use ${flagName}=fail or ${flagName}=warn (or report).`,
    retryable: false,
  });
}

function toSurvivalLostSpanPolicy(policy: FleetPolicy): LostSpanPolicy {
  return policy === "fail" ? "fail" : "report";
}

function toSurvivalUntranslatedPolicy(policy: FleetPolicy): UntranslatedPolicy {
  return policy === "fail" ? "fail" : "report";
}

function resolveTargetLanguages(targetLangs?: readonly string[]): TargetLanguage[] {
  if (!targetLangs || targetLangs.length === 0) {
    return [...TRANSLATE_ALL_LANGUAGES];
  }
  const byAlias = new Map<string, TargetLanguage>();
  for (const lang of TRANSLATE_ALL_LANGUAGES) {
    byAlias.set(lang.code.toLowerCase(), lang);
    if (lang.file) byAlias.set(lang.file.toLowerCase(), lang);
    byAlias.set(lang.name.toLowerCase(), lang);
  }
  const seen = new Set<string>();
  const resolved: TargetLanguage[] = [];
  for (const raw of targetLangs) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const match = byAlias.get(key);
    if (!match) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Unknown target language "${raw}".`,
        hint: `Supported targets: ${TRANSLATE_ALL_LANGUAGES.map((l) => l.file ?? l.code).join(", ")}.`,
        retryable: false,
      });
    }
    if (!seen.has(match.code)) {
      seen.add(match.code);
      resolved.push(match);
    }
  }
  if (resolved.length === 0) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: "Target language list is empty.",
      hint: "Omit --languages to translate all 7 languages or pass a comma-separated list.",
      retryable: false,
    });
  }
  return resolved;
}

function buildSourceNavBar(languages: readonly TargetLanguage[], succeeded: Set<string>): string {
  const links = languages
    .filter((lang) => succeeded.has(lang.code))
    .map((lang) => {
      const bcp47 = lang.file ?? lang.code;
      return `<a href="README.${bcp47}.md" lang="${bcp47}">${lang.label}</a>`;
    });
  return `<p align="center">\n  <a href="README.md" lang="en">English</a> | ${links.join(" | ")}\n</p>`;
}

// ─── Input & Repo-List Resolution ────────────────────────────────

/**
 * Parse a newline-delimited repo/README list file (`--from-file`), ignoring blank
 * lines and `#` comment lines.
 */
export function parseRepoListFile(filePath: string, baseDir: string = process.cwd()): string[] {
  const absListPath = resolve(baseDir, filePath);
  if (!existsSync(absListPath)) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Repo list file not found: ${absListPath}`,
      hint: "Verify the path passed to --from-file.",
      retryable: false,
    });
  }
  const content = readFileSync(absListPath, "utf-8");
  const entries: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    entries.push(trimmed);
  }
  return entries;
}

/**
 * Resolve positional inputs and `--from-file` lists into deduplicated, validated
 * `{ repoPath, readmePath }` targets. Directories are resolved to `<dir>/README.md`.
 */
export function resolveFleetTargets(
  inputs: readonly string[] = [],
  options: { fromFile?: string | readonly string[]; cwd?: string } = {}
): FleetTarget[] {
  const cwd = options.cwd ?? process.cwd();
  const rawEntries: string[] = [...inputs];

  const listFiles =
    options.fromFile === undefined
      ? []
      : typeof options.fromFile === "string"
        ? [options.fromFile]
        : [...options.fromFile];

  for (const listFile of listFiles) {
    const listEntries = parseRepoListFile(listFile, cwd);
    const listDir = dirname(resolve(cwd, listFile));
    for (const entry of listEntries) {
      // Allow entries relative to cwd first, falling back to relative to the list file directory.
      const fromCwd = resolve(cwd, entry);
      if (existsSync(fromCwd)) {
        rawEntries.push(fromCwd);
      } else {
        rawEntries.push(resolve(listDir, entry));
      }
    }
  }

  if (rawEntries.length === 0) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: "No repositories or README paths provided.",
      hint: "Pass one or more <repo>/README.md paths (or directories) and/or --from-file <list.txt>.",
      retryable: false,
    });
  }

  const seen = new Set<string>();
  const targets: FleetTarget[] = [];

  for (const raw of rawEntries) {
    const absInput = resolve(cwd, raw);
    if (!existsSync(absInput)) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Target path not found: ${absInput}`,
        hint: "Pass an existing repository directory or README.md file.",
        retryable: false,
      });
    }
    const stats = statSync(absInput);
    const readmePath = stats.isDirectory() ? resolve(absInput, "README.md") : absInput;
    const repoPath = stats.isDirectory() ? absInput : dirname(absInput);

    if (!existsSync(readmePath)) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `README.md not found at: ${readmePath}`,
        hint: "Ensure each target directory contains a README.md file.",
        retryable: false,
      });
    }

    const dedupKey = process.platform === "win32" ? readmePath.toLowerCase() : readmePath;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    targets.push({ repoPath, readmePath });
  }

  return targets;
}

// ─── Worker Card Allocation (up to 5 workers, e.g. 3x L4 + 2x T4) ─

function parseCardsInput(cards: string | readonly ColabCard[] | undefined): ColabCard[] {
  if (cards === undefined) return ["L4", "T4"];
  if (typeof cards === "string") {
    const trimmed = cards.trim();
    if (!trimmed) return ["L4", "T4"];
    if (trimmed.toUpperCase() === "AUTO") return parseCardChain("auto");
    const tokens = trimmed
      .split(",")
      .map((t) => t.trim().toUpperCase())
      .filter((t) => t.length > 0);
    const invalid = tokens.filter((t) => !isValidCard(t));
    if (invalid.length > 0 || tokens.length === 0) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Invalid --cards specification: "${cards}".`,
        hint: "Use valid Colab card names such as L4,T4 or T4 (supported: T4, L4, A100, G4, V5E1, V6E1, CPU).",
        retryable: false,
      });
    }
    return [...new Set(tokens)] as ColabCard[];
  }
  if (cards.length === 0) return ["L4", "T4"];
  const out: ColabCard[] = [];
  for (const card of cards) {
    const upper = String(card).trim().toUpperCase();
    if (!isValidCard(upper)) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Invalid Colab card: "${card}".`,
        hint: "Supported cards: T4, L4, A100, G4, V5E1, V6E1, CPU.",
        retryable: false,
      });
    }
    if (!out.includes(upper)) out.push(upper);
  }
  return out;
}

/**
 * Compute a safe multi-pool Google Colab worker allocation across `cards`,
 * respecting each card's empirical pool ceiling (`L4: 3`, `T4: 2`, etc.) and
 * the fleet cap `MAX_FLEET_WORKERS` (`5`).
 *
 * Example: `planColabWorkers("L4,T4", 5)` -> `3x L4 + 2x T4` (5 workers).
 */
export function planColabWorkers(
  cards: string | readonly ColabCard[] | undefined,
  requestedWorkers: number,
  options: { sessionPrefix?: string; shape?: CardShape } = {}
): ColabWorkerPlan {
  if (!Number.isInteger(requestedWorkers) || requestedWorkers < 1) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Invalid worker count: ${String(requestedWorkers)}.`,
      hint: `Specify a positive integer between 1 and ${MAX_FLEET_WORKERS}.`,
      retryable: false,
    });
  }

  const parsedCards = parseCardsInput(cards);
  const sessionPrefix = (options.sessionPrefix ?? "polyglot-fleet").trim() || "polyglot-fleet";
  const requestedShape = options.shape ?? "standard";

  const totalPoolCapacity = parsedCards.reduce((sum, card) => sum + COLAB_CARDS[card].poolCeiling, 0);
  const maxAllowedWorkers = Math.min(MAX_FLEET_WORKERS, Math.max(1, totalPoolCapacity));
  const effectiveWorkers = Math.min(requestedWorkers, maxAllowedWorkers);
  const capped = requestedWorkers > maxAllowedWorkers;

  const workers: PlannedColabWorker[] = [];
  const cardCounts: Partial<Record<ColabCard, number>> = {};

  for (const card of parsedCards) {
    const ceiling = COLAB_CARDS[card].poolCeiling;
    for (let slot = 0; slot < ceiling && workers.length < effectiveWorkers; slot++) {
      const workerIndex = workers.length;
      const fallbackOrder: ColabCard[] = [card, ...parsedCards.filter((c) => c !== card)];
      workers.push({
        workerIndex,
        session: `${sessionPrefix}-w${workerIndex + 1}`,
        primaryCard: card,
        cardChain: fallbackOrder,
        shape: resolveCardShape(card, requestedShape),
      });
      cardCounts[card] = (cardCounts[card] ?? 0) + 1;
    }
    if (workers.length >= effectiveWorkers) break;
  }

  return {
    cards: parsedCards,
    requestedWorkers,
    effectiveWorkers,
    maxAllowedWorkers,
    capped,
    cardCounts,
    workers,
  };
}

// ─── Warm Multi-Repo Colab Worker Pool ───────────────────────────

/**
 * Long-lived Google Colab worker pool shared across an entire multi-repo fleet wave.
 *
 * Provisions each planned GPU worker and pulls the TranslateGemma model ONCE in `warm()`,
 * serves every repository in the batch over the same warm VMs, and guarantees idempotent
 * `stopAllOwned()` cleanup in `teardown()` AND on `SIGINT` / `SIGTERM`.
 */
export class ColabWarmWorkerPool implements WarmColabPool {
  private readonly manager: ColabSessionManager;
  private readonly plan: ColabWorkerPlan;
  private readonly config: PolyglotColabConfig;
  private workers: WarmWorkerHandle[] = [];
  private warmedModel: string | null = null;
  private teardownPromise: Promise<{ attempted: number; stopped: number; allStopped: boolean }> | null = null;
  private signalHandler: (() => void) | null = null;

  constructor(
    plan: ColabWorkerPlan,
    config: PolyglotColabConfig,
    options: { executor?: ColabExecutor; now?: () => number } = {}
  ) {
    this.plan = plan;
    this.config = config;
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
  }

  private installSignalHooks(): void {
    if (this.signalHandler) return;
    this.signalHandler = () => {
      void this.teardown();
    };
    process.once("SIGINT", this.signalHandler);
    process.once("SIGTERM", this.signalHandler);
  }

  private removeSignalHooks(): void {
    if (!this.signalHandler) return;
    process.removeListener("SIGINT", this.signalHandler);
    process.removeListener("SIGTERM", this.signalHandler);
    this.signalHandler = null;
  }

  async warm(model: string): Promise<readonly WarmWorkerHandle[]> {
    if (this.warmedModel === model && this.workers.length > 0) {
      return this.workers;
    }

    this.installSignalHooks();
    const warmed: WarmWorkerHandle[] = [];

    for (const planned of this.plan.workers) {
      try {
        const session = await this.manager.ensureSession({
          session: planned.session,
          cardChain: planned.cardChain,
          shape: planned.shape,
        });
        const ollama = new ColabOllamaClient(this.manager, {
          session: session.name,
          cardChain: [session.card],
          shape: session.shape,
          defaultModel: model,
          keepAlive: this.config.keepAlive,
        });
        await ollama.ensureReady(model);
        const client = new ColabPolyglotClient(this.config, { existingOllama: ollama });
        warmed.push({
          workerIndex: planned.workerIndex,
          session: session.name,
          card: session.card,
          client,
        });
      } catch (err) {
        const code = err instanceof ColabComputeError ? err.code : "SESSION_PROVISION_FAILED";
        const canDegrade =
          warmed.length > 0 &&
          (code === "POOL_CEILING_REACHED" ||
            code === "CAPACITY_UNAVAILABLE" ||
            code === "SESSION_PROVISION_FAILED");
        if (canDegrade) {
          break;
        }
        await this.teardown();
        const safeMsg = scrubColabSecrets(err instanceof Error ? err.message : String(err));
        throw new PolyglotError({
          code: "OLLAMA_UNAVAILABLE",
          message: `Failed to warm Colab fleet worker ${planned.session}: ${safeMsg}`,
          hint: 'Verify "colab usage" and GPU availability, or lower --workers.',
          retryable: err instanceof ColabComputeError ? err.retryable : false,
        });
      }
    }

    if (warmed.length === 0) {
      await this.teardown();
      throw new PolyglotError({
        code: "OLLAMA_UNAVAILABLE",
        message: "No Google Colab workers could be provisioned for the fleet batch.",
        hint: 'Check "colab usage" and try --cards=T4 --workers=2.',
        retryable: true,
      });
    }

    this.workers = warmed;
    this.warmedModel = model;
    return this.workers;
  }

  getWorkers(): readonly WarmWorkerHandle[] {
    return this.workers;
  }

  async teardown(): Promise<{ attempted: number; stopped: number; allStopped: boolean }> {
    if (!this.teardownPromise) {
      this.teardownPromise = (async () => {
        this.removeSignalHooks();
        this.workers = [];
        this.warmedModel = null;
        return this.manager.stopAllOwned();
      })();
    }
    return this.teardownPromise;
  }
}

// ─── Per-Repo Execution & Isolation ──────────────────────────────

interface PerLanguageOutcome {
  readonly lang: TargetLanguage;
  readonly status: "ok" | "error";
  readonly markdown?: string;
  readonly lostSpans: readonly LostSpan[];
  readonly untranslated: readonly UntranslatedSegment[];
  readonly error?: string;
}

async function runLanguagesWithWorkers(
  workers: readonly WarmWorkerHandle[],
  targets: readonly TargetLanguage[],
  runOne: (lang: TargetLanguage, client: TranslateOllamaLike) => Promise<PerLanguageOutcome>
): Promise<PerLanguageOutcome[]> {
  const queue = [...targets];
  const outcomes = new Map<string, PerLanguageOutcome>();

  const workerLoop = async (worker: WarmWorkerHandle): Promise<void> => {
    while (queue.length > 0) {
      const lang = queue.shift();
      if (!lang) break;
      const outcome = await runOne(lang, worker.client);
      outcomes.set(lang.code, outcome);
    }
  };

  const activeCount = Math.min(workers.length, Math.max(1, targets.length));
  await Promise.all(workers.slice(0, activeCount).map((w) => workerLoop(w)));

  return targets.map((lang) => {
    const out = outcomes.get(lang.code);
    if (out) return out;
    return {
      lang,
      status: "error",
      lostSpans: [],
      untranslated: [],
      error: `Worker pool did not produce a result for ${lang.code}`,
    };
  });
}

async function runLanguagesLocally(
  client: TranslateOllamaLike,
  concurrency: number,
  targets: readonly TargetLanguage[],
  runOne: (lang: TargetLanguage, client: TranslateOllamaLike) => Promise<PerLanguageOutcome>
): Promise<PerLanguageOutcome[]> {
  const sem = new Semaphore(Math.min(3, Math.max(1, concurrency)));
  const outcomes = await Promise.all(
    targets.map(async (lang) => {
      const release = await sem.acquire();
      try {
        return await runOne(lang, client);
      } finally {
        release();
      }
    })
  );
  return outcomes;
}

async function translateSingleRepo(
  target: FleetTarget,
  opts: {
    sourceLang: string;
    targetLanguages: readonly TargetLanguage[];
    model: string;
    navBar: boolean;
    onLostSpan: FleetPolicy;
    onUntranslated: FleetPolicy;
    warmWorkers: readonly WarmWorkerHandle[] | null;
    localClient: TranslateOllamaLike | null;
    concurrency: number;
    translateMarkdownFn: TranslateMarkdownFn;
    now: () => number;
  }
): Promise<FleetRepoReceipt> {
  const repoStart = opts.now();
  const langSuffixes = opts.targetLanguages.map((l) => l.file ?? l.code);

  try {
    const sourceMarkdown = readFileSync(target.readmePath, "utf-8");
    const terms = loadProtectedTerms(target.readmePath);
    const pins = loadPins(target.readmePath);
    const survivalLostSpan = toSurvivalLostSpanPolicy(opts.onLostSpan);
    const survivalUntranslated = toSurvivalUntranslatedPolicy(opts.onUntranslated);

    const runOneLanguage = async (
      lang: TargetLanguage,
      client: TranslateOllamaLike
    ): Promise<PerLanguageOutcome> => {
      try {
        const res = await opts.translateMarkdownFn(sourceMarkdown, opts.sourceLang, lang.code, {
          model: opts.model,
          client,
          cache: false,
          terms,
          pins,
          onLostSpan: survivalLostSpan,
          onUntranslated: survivalUntranslated,
        });
        return {
          lang,
          status: "ok",
          markdown: res.markdown,
          lostSpans: res.lostSpans ?? [],
          untranslated: res.untranslated ?? [],
        };
      } catch (err) {
        if (err instanceof LostSpanError) {
          return {
            lang,
            status: "error",
            lostSpans: err.lostSpans,
            untranslated: [],
            error: err.message,
          };
        }
        if (err instanceof UntranslatedError) {
          return {
            lang,
            status: "error",
            lostSpans: [],
            untranslated: err.untranslated,
            error: err.message,
          };
        }
        return {
          lang,
          status: "error",
          lostSpans: [],
          untranslated: [],
          error: scrubColabSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    };

    const outcomes = opts.warmWorkers
      ? await runLanguagesWithWorkers(opts.warmWorkers, opts.targetLanguages, runOneLanguage)
      : await runLanguagesLocally(
          opts.localClient ?? new OllamaClient(),
          opts.concurrency,
          opts.targetLanguages,
          runOneLanguage
        );

    const lostSpans = outcomes.flatMap((o) => o.lostSpans);
    const untranslated = outcomes.flatMap((o) => o.untranslated);
    const langErrors = outcomes.filter((o) => o.status === "error");

    const lostSpanFailed = opts.onLostSpan === "fail" && lostSpans.length > 0;
    const untranslatedFailed = opts.onUntranslated === "fail" && untranslated.length > 0;

    if (langErrors.length > 0 || lostSpanFailed || untranslatedFailed) {
      const reasons: string[] = [];
      if (lostSpanFailed) reasons.push(`${lostSpans.length} lost protected span(s)`);
      if (untranslatedFailed) reasons.push(`${untranslated.length} untranslated prose segment(s)`);
      for (const failedLang of langErrors) {
        if (failedLang.error) {
          reasons.push(`[${failedLang.lang.file ?? failedLang.lang.code}] ${failedLang.error}`);
        }
      }
      return {
        repoPath: target.repoPath,
        readmePath: target.readmePath,
        status: "failed",
        languages: langSuffixes,
        outputFiles: [],
        navBarVerified: false,
        lostSpans,
        untranslated,
        elapsedMs: Math.max(0, opts.now() - repoStart),
        error: reasons.join("; ") || "Translation failed",
      };
    }

    // All target languages succeeded — write README.<suffix>.md files + nav bars + source SHA marker.
    const succeededCodes = new Set(outcomes.map((o) => o.lang.code));
    const sourceHash = computeSourceContentHash(sourceMarkdown);
    const outputFiles: string[] = [];

    for (const outcome of outcomes) {
      const suffix = outcome.lang.file ?? outcome.lang.code;
      const filename = `README.${suffix}.md`;
      const outPath = resolve(target.repoPath, filename);
      let body = outcome.markdown ?? "";
      if (opts.navBar) {
        const nav = buildNavBar([...opts.targetLanguages], succeededCodes, outcome.lang.code);
        body = injectNavBar(body, nav);
      }
      body = upsertSourceShaMarker(body, sourceHash);
      await writeFile(outPath, body, "utf-8");
      outputFiles.push(filename);
    }

    let navBarVerified = true;
    if (opts.navBar) {
      const sourceNav = buildSourceNavBar(opts.targetLanguages, succeededCodes);
      const updatedSource = injectNavBar(sourceMarkdown, sourceNav);
      if (updatedSource !== sourceMarkdown) {
        await writeFile(target.readmePath, updatedSource, "utf-8");
      }
      const check = checkSourceNavBar(
        readFileSync(target.readmePath, "utf-8"),
        succeededCodes,
        [...opts.targetLanguages]
      );
      navBarVerified = check.ok;
      if (!check.ok) {
        return {
          repoPath: target.repoPath,
          readmePath: target.readmePath,
          status: "failed",
          languages: langSuffixes,
          outputFiles,
          navBarVerified: false,
          lostSpans,
          untranslated,
          elapsedMs: Math.max(0, opts.now() - repoStart),
          error: check.why ?? "Source README nav bar verification failed",
        };
      }
    }

    // Confirm every expected README.<suffix>.md exists on disk.
    const missingFiles = outputFiles.filter((f) => !existsSync(resolve(target.repoPath, f)));
    if (missingFiles.length > 0) {
      return {
        repoPath: target.repoPath,
        readmePath: target.readmePath,
        status: "failed",
        languages: langSuffixes,
        outputFiles,
        navBarVerified,
        lostSpans,
        untranslated,
        elapsedMs: Math.max(0, opts.now() - repoStart),
        error: `Missing written translation file(s): ${missingFiles.join(", ")}`,
      };
    }

    return {
      repoPath: target.repoPath,
      readmePath: target.readmePath,
      status: "passed",
      languages: langSuffixes,
      outputFiles,
      navBarVerified,
      lostSpans,
      untranslated,
      elapsedMs: Math.max(0, opts.now() - repoStart),
    };
  } catch (err) {
    return {
      repoPath: target.repoPath,
      readmePath: target.readmePath,
      status: "failed",
      languages: langSuffixes,
      outputFiles: [],
      navBarVerified: false,
      lostSpans: [],
      untranslated: [],
      elapsedMs: Math.max(0, opts.now() - repoStart),
      error: scrubColabSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

// ─── Main Fleet Batch Orchestrator ───────────────────────────────

function writeReceiptFile(receiptPath: string, receipt: FleetTranslationReceipt): void {
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", "utf-8");
}

function buildEffectiveColabConfig(
  options: FleetBatchOptions,
  env: NodeJS.ProcessEnv
): PolyglotColabConfig | null {
  if (options.colabConfig) return options.colabConfig;
  const effectiveEnv: NodeJS.ProcessEnv = options.colab
    ? { ...env, POLYGLOT_PROVIDER: "colab" }
    : env;
  return loadPolyglotColabConfig(effectiveEnv);
}

/**
 * Run a multi-repo README translation wave with warm Colab pool reuse,
 * per-repo failure isolation, and structured JSON receipt output.
 */
export async function runFleetBatch(options: FleetBatchOptions): Promise<FleetBatchResult> {
  const now = options.now ?? (() => Date.now());
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();

  const targets = resolveFleetTargets(options.inputs ?? [], {
    fromFile: options.fromFile,
    cwd,
  });
  const targetLanguages = resolveTargetLanguages(options.targetLangs);
  const targetLangLabels = targetLanguages.map((l) => l.file ?? l.code);

  const onLostSpan = options.onLostSpan ?? "fail";
  const onUntranslated = options.onUntranslated ?? "fail";
  const navBar = options.navBar !== false;
  const sourceLang = options.sourceLang ?? "en";
  const receiptPath = resolve(cwd, options.receiptPath ?? DEFAULT_FLEET_RECEIPT);
  const hasExplicitReceiptPath =
    typeof options.receiptPath === "string" && options.receiptPath.trim().length > 0;
  const shouldWriteReceipt =
    options.writeReceipt !== undefined
      ? options.writeReceipt
      : !options.dryRun || hasExplicitReceiptPath;

  const colabConfig = buildEffectiveColabConfig(options, env);
  const provider: "colab" | "local" = colabConfig ? "colab" : "local";
  const model =
    options.model?.trim() ||
    (colabConfig ? colabConfig.defaultModel : DEFAULT_MODEL);

  let workerPlan: ColabWorkerPlan | undefined;
  if (colabConfig) {
    const requestedWorkers = options.workers ?? colabConfig.workers;
    const requestedCards = options.cards ?? colabConfig.cardChain;
    workerPlan = planColabWorkers(requestedCards, requestedWorkers, {
      sessionPrefix: colabConfig.session,
      shape: colabConfig.shape,
    });
  }

  // Dry-run: validate everything, emit plan/receipt, ZERO live network/Colab/Ollama calls.
  if (options.dryRun) {
    const finishedAtMs = now();
    const plannedRepos: FleetRepoReceipt[] = targets.map((t) => ({
      repoPath: t.repoPath,
      readmePath: t.readmePath,
      status: "planned",
      languages: targetLangLabels,
      outputFiles: targetLangLabels.map((s) => `README.${s}.md`),
      navBarVerified: false,
      lostSpans: [],
      untranslated: [],
      elapsedMs: 0,
    }));
    const receipt: FleetTranslationReceipt = {
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
      provider,
      model,
      dryRun: true,
      totalRepos: targets.length,
      passedCount: 0,
      failedCount: 0,
      passed: [],
      failed: [],
      ...(workerPlan ? { workerPlan } : {}),
      targetLanguages: targetLangLabels,
      repos: plannedRepos,
    };
    if (shouldWriteReceipt) {
      writeReceiptFile(receiptPath, receipt);
    }
    return { receipt, exitCode: 0, receiptPath };
  }

  // Live run: warm Colab pool ONCE across the entire batch and guarantee teardown.
  let pool: WarmColabPool | null = null;
  let warmWorkers: readonly WarmWorkerHandle[] | null = null;
  let signalCleanup: (() => void) | null = null;

  const repoReceipts: FleetRepoReceipt[] = [];

  try {
    if (colabConfig && workerPlan) {
      pool = options.createColabPool
        ? options.createColabPool(workerPlan, colabConfig, model)
        : new ColabWarmWorkerPool(workerPlan, colabConfig, {
            executor: options.colabExecutor,
            now,
          });

      const onSignal = (): void => {
        void pool?.teardown();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      signalCleanup = () => {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
      };

      warmWorkers = await pool.warm(model);
    }

    const localClient =
      provider === "local" ? (options.localClient ?? new OllamaClient()) : null;
    const translateMarkdownFn = options.translateMarkdownFn ?? translateMarkdown;
    const concurrency = options.concurrency ?? 2;

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const repoReceipt = await translateSingleRepo(target, {
        sourceLang,
        targetLanguages,
        model,
        navBar,
        onLostSpan,
        onUntranslated,
        warmWorkers,
        localClient,
        concurrency,
        translateMarkdownFn,
        now,
      });
      repoReceipts.push(repoReceipt);
      options.onRepoComplete?.(repoReceipt, i + 1, targets.length);
    }
  } finally {
    signalCleanup?.();
    if (pool) {
      await pool.teardown();
    }
  }

  const finishedAtMs = now();
  const passed = repoReceipts.filter((r) => r.status === "passed").map((r) => r.repoPath);
  const failed = repoReceipts.filter((r) => r.status === "failed").map((r) => r.repoPath);

  const receipt: FleetTranslationReceipt = {
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
    provider,
    model,
    dryRun: false,
    totalRepos: targets.length,
    passedCount: passed.length,
    failedCount: failed.length,
    passed,
    failed,
    ...(workerPlan ? { workerPlan } : {}),
    targetLanguages: targetLangLabels,
    repos: repoReceipts,
  };

  if (shouldWriteReceipt) {
    writeReceiptFile(receiptPath, receipt);
  }

  return {
    receipt,
    exitCode: failed.length > 0 ? 1 : 0,
    receiptPath,
  };
}

// ─── CLI Argument Parser & Entrypoint Runner ─────────────────────

export interface ParsedFleetCliArgs {
  readonly help: boolean;
  readonly options: FleetBatchOptions;
}

export const FLEET_CLI_USAGE = [
  "Usage: node scripts/translate-fleet.mjs [options] [<repo-or-readme> ...]",
  "",
  "Translate README.md files across multiple repositories using a warm Google Colab",
  "GPU pool (or local Ollama) with per-repo failure isolation and a JSON receipt.",
  "",
  "Options:",
  "  --from-file <list.txt>       Read repo/README paths from file (# comments & blanks ignored)",
  "  --colab                      Use Google Colab GPU pool (or set POLYGLOT_PROVIDER=colab)",
  "  --cards <L4,T4>              Colab GPU priority list (default: L4,T4 when --colab is set)",
  "  --workers <N>                Colab worker count, 1..5 (e.g. 5 = 3x L4 + 2x T4)",
  "  --model <name>               Ollama model (default: translategemma:12b on Colab)",
  "  --languages <c1,c2,...>      Subset of target languages (default: all 7)",
  "  --on-lost-span <fail|warn>   Lost protected-span policy (default: fail)",
  "  --on-untranslated <fail|warn> Untranslated prose policy (default: fail)",
  "  --receipt <path>             Receipt JSON path (default: fleet-translation-receipt.json)",
  "  --no-nav-bar                 Skip language nav bar injection",
  "  --dry-run                    Validate inputs & emit plan JSON to stdout (writes receipt only if --receipt is set)",
  "  -h, --help                   Show this help and exit 0",
].join("\n");

function readFlagValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const token = argv[index]!;
  const eq = token.indexOf("=");
  if (eq !== -1) {
    return { value: token.slice(eq + 1), nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new PolyglotError({
      code: "CONFIG_ERROR",
      message: `Missing value for ${flag}.`,
      hint: `Pass ${flag} <value> or ${flag}=<value>.`,
      retryable: false,
    });
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseFleetCliArgs(argv: readonly string[]): ParsedFleetCliArgs {
  const inputs: string[] = [];
  const fromFiles: string[] = [];
  let help = false;
  let colab = false;
  let cards: string | undefined;
  let workers: number | undefined;
  let model: string | undefined;
  let targetLangs: string[] | undefined;
  let onLostSpan: FleetPolicy = "fail";
  let onUntranslated: FleetPolicy = "fail";
  let receiptPath: string | undefined;
  let navBar = true;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--colab") {
      colab = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--no-nav-bar") {
      navBar = false;
      continue;
    }
    if (arg === "--from-file" || arg.startsWith("--from-file=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--from-file");
      fromFiles.push(value);
      i = nextIndex;
      continue;
    }
    if (arg === "--cards" || arg.startsWith("--cards=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--cards");
      cards = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--workers" || arg.startsWith("--workers=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--workers");
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new PolyglotError({
          code: "CONFIG_ERROR",
          message: `Invalid --workers value: "${value}".`,
          hint: `Specify a positive integer between 1 and ${MAX_FLEET_WORKERS}.`,
          retryable: false,
        });
      }
      workers = parsed;
      i = nextIndex;
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--model");
      model = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--languages" || arg.startsWith("--languages=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--languages");
      targetLangs = value
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      i = nextIndex;
      continue;
    }
    if (arg === "--on-lost-span" || arg.startsWith("--on-lost-span=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--on-lost-span");
      onLostSpan = parseFleetPolicy(value, "fail", "--on-lost-span");
      i = nextIndex;
      continue;
    }
    if (arg === "--on-untranslated" || arg.startsWith("--on-untranslated=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--on-untranslated");
      onUntranslated = parseFleetPolicy(value, "fail", "--on-untranslated");
      i = nextIndex;
      continue;
    }
    if (arg === "--receipt" || arg.startsWith("--receipt=")) {
      const { value, nextIndex } = readFlagValue(argv, i, "--receipt");
      receiptPath = value;
      i = nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new PolyglotError({
        code: "CONFIG_ERROR",
        message: `Unknown option: ${arg}`,
        hint: "Run with --help to see supported options.",
        retryable: false,
      });
    }
    inputs.push(arg);
  }

  return {
    help,
    options: {
      inputs,
      ...(fromFiles.length > 0 ? { fromFile: fromFiles } : {}),
      colab,
      ...(cards !== undefined ? { cards } : {}),
      ...(workers !== undefined ? { workers } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(targetLangs !== undefined ? { targetLangs } : {}),
      onLostSpan,
      onUntranslated,
      ...(receiptPath !== undefined ? { receiptPath } : {}),
      navBar,
      dryRun,
    },
  };
}

/**
 * Execute the `translate-fleet` CLI flow and return the process exit code (`0` or `1`).
 */
export async function runFleetCli(
  argv: readonly string[],
  overrides: Partial<FleetBatchOptions> = {},
  io: FleetCliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }
): Promise<0 | 1> {
  try {
    const parsed = parseFleetCliArgs(argv);
    if (parsed.help) {
      io.stdout(FLEET_CLI_USAGE + "\n");
      return 0;
    }
    const result = await runFleetBatch({
      ...parsed.options,
      ...overrides,
    });
    io.stdout(JSON.stringify(result.receipt, null, 2) + "\n");
    return result.exitCode;
  } catch (err) {
    const msg = err instanceof PolyglotError ? err.toUserString() : err instanceof Error ? err.message : String(err);
    io.stderr(msg + "\n");
    return 1;
  }
}
