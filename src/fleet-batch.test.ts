/**
 * Zero-spend ($0.00) offline unit & CLI tests for multi-repo fleet batching
 * (`src/fleet-batch.ts` and `scripts/translate-fleet.mjs`).
 *
 * Uses injectable mock pools, mock `translateMarkdownFn`, and a fake `ColabExecutor`
 * — zero live Google Colab or Ollama network calls.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ColabExecResult, ColabExecutor } from "@mcptoolshop/colab-compute";
import {
  ColabWarmWorkerPool,
  DEFAULT_FLEET_RECEIPT,
  MAX_FLEET_WORKERS,
  parseFleetCliArgs,
  parseFleetPolicy,
  parseRepoListFile,
  planColabWorkers,
  resolveFleetTargets,
  runFleetBatch,
  runFleetCli,
  type ColabWorkerPlan,
  type TranslateMarkdownFn,
  type WarmColabPool,
  type WarmWorkerHandle,
} from "./fleet-batch.js";
import { PolyglotError } from "./errors.js";
import { LostSpanError, UntranslatedError, type LostSpan, type UntranslatedSegment } from "./survival.js";
import type { TranslateOllamaLike } from "./colab.js";
import type { TranslateMarkdownResult } from "./translateMarkdown.js";

const EXPECTED_FILES = [
  "README.ja.md",
  "README.zh.md",
  "README.es.md",
  "README.fr.md",
  "README.hi.md",
  "README.it.md",
  "README.pt-BR.md",
] as const;

const SAMPLE_README = [
  "# Sample Repo",
  "",
  "Fast local translation across seven languages with zero cloud lock-in.",
  "",
  "## Usage",
  "",
  "```bash",
  "npx @mcptoolshop/sample --help",
  "```",
  "",
].join("\n");

let tempDirs: string[] = [];

function makeTempDir(prefix = "polyglot-fleet-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRepo(root: string, name: string, readmeContent = SAMPLE_README): { repoDir: string; readmePath: string } {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  const readmePath = join(repoDir, "README.md");
  writeFileSync(readmePath, readmeContent, "utf-8");
  return { repoDir, readmePath };
}

function makeStubClient(): TranslateOllamaLike {
  return {
    ensureRunning: vi.fn().mockResolvedValue(true),
    ensureModel: vi.fn().mockResolvedValue(true),
    generate: vi.fn().mockResolvedValue({ model: "translategemma:12b", response: "ok", done: true }),
    generateStream: vi.fn().mockResolvedValue({ model: "translategemma:12b", response: "ok", done: true }),
    listModels: vi.fn().mockResolvedValue([]),
  };
}

function makeOkMarkdownResult(markdown: string, extras: Partial<TranslateMarkdownResult> = {}): TranslateMarkdownResult {
  return {
    markdown,
    segments: 2,
    cached: 0,
    translated: 2,
    deduplicated: 0,
    fuzzyMatched: 0,
    pinned: 0,
    ollamaCalls: 1,
    durationMs: 12,
    warnings: [],
    lostSpans: [],
    untranslated: [],
    fallbacks: [],
    retries: 0,
    ...extras,
  };
}

function makeMockColabPool(workerCount = 2) {
  const warm = vi.fn(async (_model: string): Promise<readonly WarmWorkerHandle[]> => {
    return Array.from({ length: workerCount }, (_, idx) => ({
      workerIndex: idx,
      session: `polyglot-fleet-w${idx + 1}`,
      card: idx < 3 ? ("L4" as const) : ("T4" as const),
      client: makeStubClient(),
    }));
  });
  const teardown = vi.fn(async () => ({ attempted: workerCount, stopped: workerCount, allStopped: true }));
  const pool: WarmColabPool = {
    warm,
    getWorkers: () => [],
    teardown,
  };
  const createColabPool = vi.fn((_plan: ColabWorkerPlan) => pool);
  return { pool, warm, teardown, createColabPool };
}

function extractSentinelAndRespond(stdin: string | undefined, responseObj: unknown): string {
  const startMatch = stdin?.match(/__CC_START_[0-9a-f]+__/);
  const endMatch = stdin?.match(/__CC_END_[0-9a-f]+__/);
  if (!startMatch || !endMatch) {
    throw new Error("Expected colab-compute sentinel markers in stdin");
  }
  return `${startMatch[0]}${JSON.stringify(responseObj)}${endMatch[0]}\n`;
}

function decodePayload(stdin: string | undefined): Record<string, unknown> {
  const m = stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
  if (!m?.[1]) return {};
  const parsed = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function makeFakeColabExecutor(opts: { failSecondWorkerWith412?: boolean; failAllNew?: boolean } = {}) {
  const calls: string[][] = [];
  const activeSessions = new Map<string, string>();
  let newCalls = 0;
  let bootstrapCalls = 0;
  let stopCalls = 0;

  const executor: ColabExecutor = async (args, execOpts): Promise<ColabExecResult> => {
    calls.push([...args]);
    if (args[0] === "sessions") {
      const table = [...activeSessions.entries()]
        .map(([name, card]) => `${name}  ${card}  Standard  IDLE`)
        .join("\n");
      return { code: 0, stdout: table ? `${table}\n` : "", stderr: "" };
    }
    if (args[0] === "usage") {
      return {
        code: 0,
        stdout: `Current balance: 180.00 compute units\nUsage rate: 0.00/hr\nActive assignments: ${activeSessions.size}\n`,
        stderr: "",
      };
    }
    if (args[0] === "new") {
      const sIdx = args.indexOf("-s");
      const name = sIdx >= 0 ? args[sIdx + 1] : "polyglot-fleet-w1";
      const gIdx = args.indexOf("--gpu");
      const card = gIdx >= 0 ? args[gIdx + 1] : "T4";
      if (opts.failAllNew) {
        return { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable: no GPU capacity" };
      }
      if (opts.failSecondWorkerWith412 && newCalls >= 1) {
        return { code: 1, stdout: "", stderr: "HTTP 412 Precondition Failed: too many assignments" };
      }
      newCalls += 1;
      activeSessions.set(name, card);
      return { code: 0, stdout: `Allocated ${card}`, stderr: "" };
    }
    if (args[0] === "stop") {
      const sIdx = args.indexOf("-s");
      const target = sIdx >= 0 ? args[sIdx + 1] : args[1];
      activeSessions.delete(target);
      stopCalls += 1;
      return { code: 0, stdout: `Stopped ${target}`, stderr: "" };
    }
    if (args[0] === "exec") {
      const payload = decodePayload(execOpts?.stdin);
      if (!("path" in payload)) {
        bootstrapCalls += 1;
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            ok: true,
            model: payload.model,
            pulled: false,
          }),
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: extractSentinelAndRespond(execOpts?.stdin, {
          status: 200,
          body: { model: "translategemma:12b", response: "ok", done: true },
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  return {
    executor,
    calls,
    activeSessions,
    getCounts: () => ({ newCalls, bootstrapCalls, stopCalls }),
  };
}

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

// ─── 1. --from-file & Target Resolution ──────────────────────────

describe("parseRepoListFile & resolveFleetTargets", () => {
  it("parses --from-file ignoring blank lines and # comments, resolves dirs and READMEs, and deduplicates", () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-alpha");
    const r2 = makeFakeRepo(root, "repo-beta");
    const listPath = join(root, "wave.txt");
    writeFileSync(
      listPath,
      [
        "# Full-treatment Wave 1",
        "",
        "   # indented comment",
        r1.repoDir,
        "   ",
        r2.readmePath,
        r1.readmePath, // duplicate of r1.repoDir
      ].join("\n"),
      "utf-8"
    );

    const parsed = parseRepoListFile(listPath);
    expect(parsed).toEqual([r1.repoDir, r2.readmePath, r1.readmePath]);

    const targets = resolveFleetTargets([r2.repoDir], { fromFile: listPath, cwd: root });
    expect(targets).toEqual([
      { repoPath: r2.repoDir, readmePath: r2.readmePath },
      { repoPath: r1.repoDir, readmePath: r1.readmePath },
    ]);
  });

  it("throws CONFIG_ERROR on missing --from-file, empty target list, missing path, or dir without README.md", () => {
    const root = makeTempDir();
    const emptyDir = join(root, "no-readme");
    mkdirSync(emptyDir, { recursive: true });

    expect(() => parseRepoListFile(join(root, "missing.txt"))).toThrow(PolyglotError);
    expect(() => resolveFleetTargets([], { cwd: root })).toThrow(PolyglotError);
    expect(() => resolveFleetTargets([join(root, "does-not-exist")], { cwd: root })).toThrow(PolyglotError);
    expect(() => resolveFleetTargets([emptyDir], { cwd: root })).toThrow(PolyglotError);
  });
});

// ─── 2. Worker Card Allocation & Cap Enforcement ─────────────────

describe("planColabWorkers", () => {
  it("allocates 3x L4 + 2x T4 for --cards=L4,T4 --workers=5", () => {
    const plan = planColabWorkers("L4,T4", 5, { sessionPrefix: "wave" });
    expect(plan.effectiveWorkers).toBe(5);
    expect(plan.maxAllowedWorkers).toBe(MAX_FLEET_WORKERS);
    expect(plan.capped).toBe(false);
    expect(plan.cardCounts).toEqual({ L4: 3, T4: 2 });
    expect(plan.workers.map((w) => w.primaryCard)).toEqual(["L4", "L4", "L4", "T4", "T4"]);
    expect(plan.workers.map((w) => w.session)).toEqual([
      "wave-w1",
      "wave-w2",
      "wave-w3",
      "wave-w4",
      "wave-w5",
    ]);
    expect(plan.workers[0]!.cardChain).toEqual(["L4", "T4"]);
    expect(plan.workers[3]!.cardChain).toEqual(["T4", "L4"]);
  });

  it("enforces MAX_FLEET_WORKERS (5) and per-card pool ceilings", () => {
    const cappedFleet = planColabWorkers("L4,T4", 9);
    expect(cappedFleet.effectiveWorkers).toBe(5);
    expect(cappedFleet.capped).toBe(true);
    expect(cappedFleet.cardCounts).toEqual({ L4: 3, T4: 2 });

    const cappedT4 = planColabWorkers("T4", 5);
    expect(cappedT4.effectiveWorkers).toBe(2);
    expect(cappedT4.maxAllowedWorkers).toBe(2);
    expect(cappedT4.capped).toBe(true);
    expect(cappedT4.cardCounts).toEqual({ T4: 2 });

    const autoPlan = planColabWorkers("auto", 4);
    expect(autoPlan.cards).toEqual(["T4", "L4"]);
    expect(autoPlan.cardCounts).toEqual({ T4: 2, L4: 2 });
  });

  it("rejects invalid cards and invalid worker counts", () => {
    expect(() => planColabWorkers("INVALID_GPU", 2)).toThrow(PolyglotError);
    expect(() => planColabWorkers("L4,T4", 0)).toThrow(PolyglotError);
    expect(() => planColabWorkers("L4,T4", 2.5)).toThrow(PolyglotError);
  });
});

// ─── 3. Warm Pool Reuse & Guaranteed Teardown ────────────────────

describe("warm Colab pool reuse & teardown", () => {
  it("calls createColabPool/warm ONCE across a 3-repo batch and teardown ONCE in finally", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-1");
    const r2 = makeFakeRepo(root, "repo-2");
    const r3 = makeFakeRepo(root, "repo-3");
    const mockPool = makeMockColabPool(5);

    const translateMarkdownFn: TranslateMarkdownFn = vi.fn(async (_md, _from, to) =>
      makeOkMarkdownResult(`# [${to}] Translated\n\nTranslated body for ${to}.\n`)
    );

    const res = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir, r3.repoDir],
      cwd: root,
      colab: true,
      cards: "L4,T4",
      workers: 5,
      createColabPool: mockPool.createColabPool,
      translateMarkdownFn,
    });

    expect(res.exitCode).toBe(0);
    expect(res.receipt.provider).toBe("colab");
    expect(res.receipt.passedCount).toBe(3);
    expect(res.receipt.failedCount).toBe(0);
    expect(mockPool.createColabPool).toHaveBeenCalledTimes(1);
    expect(mockPool.warm).toHaveBeenCalledTimes(1);
    expect(mockPool.warm).toHaveBeenCalledWith("translategemma:12b");
    expect(mockPool.teardown).toHaveBeenCalledTimes(1);
    // 3 repos * 7 languages = 21 markdown translations over the single warm pool
    expect(translateMarkdownFn).toHaveBeenCalledTimes(21);

    // Every repo has all 7 README.<lang>.md files + refreshed nav bar on source README.md
    for (const repo of [r1, r2, r3]) {
      for (const file of EXPECTED_FILES) {
        expect(existsSync(join(repo.repoDir, file))).toBe(true);
      }
      const src = readFileSync(repo.readmePath, "utf-8");
      expect(src).toContain('href="README.pt-BR.md"');
      expect(src).toContain('href="README.ja.md"');
    }
  });

  it("provisions ColabWarmWorkerPool sessions ONCE across 3 repos and stops all owned VMs in finally", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-a");
    const r2 = makeFakeRepo(root, "repo-b");
    const r3 = makeFakeRepo(root, "repo-c");
    const fake = makeFakeColabExecutor();

    const translateMarkdownFn: TranslateMarkdownFn = vi.fn(async (_md, _from, to) =>
      makeOkMarkdownResult(`# [${to}] Translated\n\nBody.\n`)
    );

    const res = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir, r3.repoDir],
      cwd: root,
      colab: true,
      cards: "T4",
      workers: 2,
      colabExecutor: fake.executor,
      translateMarkdownFn,
    });

    expect(res.exitCode).toBe(0);
    const counts = fake.getCounts();
    // 2 workers provisioned & bootstrapped ONCE for all 3 repos (NOT 6x!)
    expect(counts.newCalls).toBe(2);
    expect(counts.bootstrapCalls).toBe(2);
    expect(counts.stopCalls).toBe(2);
    expect(fake.activeSessions.size).toBe(0);
  });

  it("degrades gracefully when worker 2 hits HTTP 412 and keeps teardown idempotent", async () => {
    const fake = makeFakeColabExecutor({ failSecondWorkerWith412: true });
    const plan = planColabWorkers("T4", 2, { sessionPrefix: "degrade" });
    const pool = new ColabWarmWorkerPool(
      plan,
      {
        cardChain: ["T4"],
        shape: "standard",
        session: "degrade",
        workers: 2,
        defaultModel: "translategemma:12b",
        autoStart: true,
        stopOnExit: true,
        minBalanceCu: 1,
        maxRateCuPerHr: null,
        capCu: null,
        wallMs: null,
        keepAlive: "20m",
      },
      { executor: fake.executor }
    );

    const workers = await pool.warm("translategemma:12b");
    expect(workers).toHaveLength(1);
    expect(pool.getWorkers()).toHaveLength(1);
    // Calling warm again with same model is idempotent
    expect(await pool.warm("translategemma:12b")).toHaveLength(1);

    // Calling teardown twice only stops once
    await pool.teardown();
    await pool.teardown();
    expect(fake.getCounts().stopCalls).toBe(1);
    expect(fake.activeSessions.size).toBe(0);
  });
});

// ─── 4. Per-Repo Failure Isolation & Receipt Schema ──────────────

describe("per-repo failure isolation", () => {
  it("isolates a repo tripping --on-lost-span=fail, preserves passing repos, writes receipt, and exits 1", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-1", "# Repo One\n\nAlpha description.\n");
    const r2 = makeFakeRepo(root, "repo-2", "# Repo Two\n\nBeta description with `XLS-30`.\n");
    const r3 = makeFakeRepo(root, "repo-3", "# Repo Three\n\nGamma description.\n");
    const mockPool = makeMockColabPool(3);
    const receiptPath = join(root, "custom-receipt.json");

    const lostSpan: LostSpan = {
      lang: "ja",
      segment: "Beta description with `XLS-30`.",
      span: "`XLS-30`",
      kind: "code",
    };

    const translateMarkdownFn: TranslateMarkdownFn = vi.fn(async (md, _from, to) => {
      if (md.includes("Repo Two") && to === "ja") {
        throw new LostSpanError([lostSpan]);
      }
      return makeOkMarkdownResult(`# [${to}] Translated\n\nTranslated prose for ${to}.\n`);
    });

    let tick = 1_700_000_000_000;
    const res = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir, r3.repoDir],
      cwd: root,
      colab: true,
      cards: "L4,T4",
      workers: 3,
      onLostSpan: "fail",
      receiptPath,
      now: () => (tick += 25),
      createColabPool: mockPool.createColabPool,
      translateMarkdownFn,
    });

    expect(res.exitCode).toBe(1);
    expect(mockPool.warm).toHaveBeenCalledTimes(1);
    expect(mockPool.teardown).toHaveBeenCalledTimes(1);

    // Repos 1 & 3 preserved all 7 files + nav bar
    for (const repo of [r1, r3]) {
      for (const file of EXPECTED_FILES) {
        expect(existsSync(join(repo.repoDir, file))).toBe(true);
      }
      expect(readFileSync(repo.readmePath, "utf-8")).toContain("README.pt-BR.md");
    }

    // Repo 2 did not write partial files
    expect(existsSync(join(r2.repoDir, "README.ja.md"))).toBe(false);

    // Verify receipt JSON on disk matches required schema
    expect(existsSync(receiptPath)).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf-8"));
    expect(receipt.totalRepos).toBe(3);
    expect(receipt.passedCount).toBe(2);
    expect(receipt.failedCount).toBe(1);
    expect(receipt.passed).toEqual([r1.repoDir, r3.repoDir]);
    expect(receipt.failed).toEqual([r2.repoDir]);
    expect(receipt.dryRun).toBe(false);
    expect(receipt.provider).toBe("colab");

    const r2Entry = receipt.repos.find((r: { repoPath: string }) => r.repoPath === r2.repoDir);
    expect(r2Entry.status).toBe("failed");
    expect(r2Entry.lostSpans).toEqual([lostSpan]);
    expect(r2Entry.untranslated).toEqual([]);
    expect(r2Entry.elapsedMs).toBeGreaterThan(0);
    expect(r2Entry.error).toContain("1 lost protected span");
  });

  it("isolates a repo tripping --on-untranslated=fail and allows --on-untranslated=warn to pass", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-ok", "# Repo Ok\n\nClean prose.\n");
    const r2 = makeFakeRepo(root, "repo-untranslated", "# Repo Untranslated\n\nUntranslated prose.\n");

    const untranslatedSeg: UntranslatedSegment = {
      lang: "es",
      segment: "Untranslated prose.",
      line: "This sentence came back in English after retry.",
      words: 8,
      reason: "still-english",
      retried: true,
    };

    const failFn: TranslateMarkdownFn = vi.fn(async (md, _from, to) => {
      if (md.includes("Repo Untranslated") && to === "es") {
        throw new UntranslatedError([untranslatedSeg]);
      }
      return makeOkMarkdownResult(`# [${to}] Translated\n\nTranslated.\n`);
    });

    const failRes = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir],
      cwd: root,
      onUntranslated: "fail",
      localClient: makeStubClient(),
      translateMarkdownFn: failFn,
    });

    expect(failRes.exitCode).toBe(1);
    expect(failRes.receipt.provider).toBe("local");
    expect(failRes.receipt.passed).toEqual([r1.repoDir]);
    expect(failRes.receipt.failed).toEqual([r2.repoDir]);
    expect(failRes.receipt.repos[1]!.untranslated).toEqual([untranslatedSeg]);

    // Under warn policy, repo passes and records untranslated in receipt
    const warnFn: TranslateMarkdownFn = vi.fn(async (md, _from, to) =>
      makeOkMarkdownResult(`# [${to}] Translated\n\nTranslated.\n`, {
        untranslated: md.includes("Repo Untranslated") && to === "es" ? [untranslatedSeg] : [],
      })
    );

    const warnRes = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir],
      cwd: root,
      onUntranslated: "warn",
      localClient: makeStubClient(),
      translateMarkdownFn: warnFn,
    });

    expect(warnRes.exitCode).toBe(0);
    expect(warnRes.receipt.passedCount).toBe(2);
    expect(warnRes.receipt.repos[1]!.untranslated).toEqual([untranslatedSeg]);
  });

  it("isolates unexpected translation exceptions without aborting sibling repos", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-1", "# First\n\nHello.\n");
    const r2 = makeFakeRepo(root, "repo-2", "# Second\n\nBoom.\n");
    const r3 = makeFakeRepo(root, "repo-3", "# Third\n\nWorld.\n");

    const translateMarkdownFn: TranslateMarkdownFn = vi.fn(async (md, _from, to) => {
      if (md.includes("Second") && to === "fr") {
        throw new Error("Transient model crash");
      }
      return makeOkMarkdownResult(`# [${to}] Ok\n\nDone.\n`);
    });

    const res = await runFleetBatch({
      inputs: [r1.repoDir, r2.repoDir, r3.repoDir],
      cwd: root,
      localClient: makeStubClient(),
      translateMarkdownFn,
    });

    expect(res.exitCode).toBe(1);
    expect(res.receipt.passed).toEqual([r1.repoDir, r3.repoDir]);
    expect(res.receipt.failed).toEqual([r2.repoDir]);
    expect(res.receipt.repos[1]!.error).toContain("Transient model crash");
  });
});

// ─── 5. --dry-run & CLI Entrypoint ───────────────────────────────

describe("CLI parsing, --dry-run, and scripts/translate-fleet.mjs", () => {
  it("parses all CLI flags cleanly and rejects invalid options", () => {
    const parsed = parseFleetCliArgs([
      "--from-file",
      "repos.txt",
      "--colab",
      "--cards=L4,T4",
      "--workers",
      "5",
      "--model=translategemma:12b",
      "--on-lost-span=warn",
      "--on-untranslated",
      "fail",
      "--receipt=out/receipt.json",
      "--dry-run",
      "extra/README.md",
    ]);

    expect(parsed.help).toBe(false);
    expect(parsed.options).toMatchObject({
      inputs: ["extra/README.md"],
      fromFile: ["repos.txt"],
      colab: true,
      cards: "L4,T4",
      workers: 5,
      model: "translategemma:12b",
      onLostSpan: "warn",
      onUntranslated: "fail",
      receiptPath: "out/receipt.json",
      dryRun: true,
    });

    expect(parseFleetPolicy("warn", "fail", "--on-lost-span")).toBe("warn");
    expect(parseFleetPolicy("report", "fail", "--on-lost-span")).toBe("report");
    expect(() => parseFleetPolicy("nope", "fail", "--on-lost-span")).toThrow(PolyglotError);
    expect(() => parseFleetCliArgs(["--unknown-flag"])).toThrow(PolyglotError);
    expect(() => parseFleetCliArgs(["--workers", "0"])).toThrow(PolyglotError);
    expect(() => parseFleetCliArgs(["--from-file"])).toThrow(PolyglotError);
  });

  it("runs --dry-run via runFleetCli with zero network/Colab/Ollama calls and skips default receipt write unless --receipt is set", async () => {
    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "repo-1");
    const r2 = makeFakeRepo(root, "repo-2");
    const listPath = join(root, "fleet.txt");
    writeFileSync(listPath, `# comment\n${r1.repoDir}\n${r2.readmePath}\n`, "utf-8");

    const createColabPool = vi.fn();
    const translateMarkdownFn = vi.fn();
    let stdout = "";
    let stderr = "";

    const code = await runFleetCli(
      ["--dry-run", "--colab", "--cards=L4,T4", "--workers=5", "--from-file", listPath],
      { cwd: root, createColabPool, translateMarkdownFn },
      {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
      }
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(createColabPool).not.toHaveBeenCalled();
    expect(translateMarkdownFn).not.toHaveBeenCalled();

    const parsed = JSON.parse(stdout);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.provider).toBe("colab");
    expect(parsed.totalRepos).toBe(2);
    expect(parsed.targetLanguages).toEqual(["ja", "zh", "es", "fr", "hi", "it", "pt-BR"]);
    expect(parsed.workerPlan.effectiveWorkers).toBe(5);
    expect(parsed.workerPlan.cardCounts).toEqual({ L4: 3, T4: 2 });
    expect(existsSync(join(root, DEFAULT_FLEET_RECEIPT))).toBe(false);

    // Explicit --receipt under --dry-run DOES write the receipt file
    const explicitReceipt = join(root, "explicit-plan.json");
    let explicitStdout = "";
    const explicitCode = await runFleetCli(
      ["--dry-run", "--colab", "--cards=L4,T4", "--workers=5", "--receipt", explicitReceipt, r1.repoDir],
      { cwd: root, createColabPool, translateMarkdownFn },
      {
        stdout: (t) => {
          explicitStdout += t;
        },
        stderr: () => {},
      }
    );
    expect(explicitCode).toBe(0);
    expect(JSON.parse(explicitStdout).dryRun).toBe(true);
    expect(existsSync(explicitReceipt)).toBe(true);

    // Programmatic writeReceipt: true under dryRun writes default receipt; writeReceipt: false suppresses even explicit receiptPath
    const forcedDir = makeTempDir();
    await runFleetBatch({ inputs: [r1.repoDir], cwd: forcedDir, dryRun: true, writeReceipt: true });
    expect(existsSync(join(forcedDir, DEFAULT_FLEET_RECEIPT))).toBe(true);

    const suppressedPath = join(forcedDir, "suppressed.json");
    await runFleetBatch({
      inputs: [r1.repoDir],
      cwd: forcedDir,
      dryRun: true,
      receiptPath: suppressedPath,
      writeReceipt: false,
    });
    expect(existsSync(suppressedPath)).toBe(false);
  });

  it("handles --help and error exit codes cleanly in runFleetCli", async () => {
    let stdout = "";
    let stderr = "";
    const helpCode = await runFleetCli(["--help"], {}, {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
    });
    expect(helpCode).toBe(0);
    expect(stdout).toContain("scripts/translate-fleet.mjs");
    expect(stderr).toBe("");

    let errOut = "";
    const badCode = await runFleetCli(["--bogus"], {}, {
      stdout: () => {},
      stderr: (t) => {
        errOut += t;
      },
    });
    expect(badCode).toBe(1);
    expect(errOut).toContain("Unknown option");
  });

  it("executes scripts/translate-fleet.mjs --dry-run when dist/fleet-batch.js is built", async () => {
    const distEntry = resolve("dist/fleet-batch.js");
    if (!existsSync(distEntry)) return;

    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "cli-repo");
    const receiptPath = join(root, "cli-dry-run.json");
    const scriptPath = resolve("scripts/translate-fleet.mjs");

    const child = spawn(
      process.execPath,
      [scriptPath, "--dry-run", "--colab", "--cards=L4,T4", "--workers=5", "--receipt", receiptPath, r1.repoDir],
      { cwd: root, timeout: 15_000 }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => {
      stdout += c;
    });
    child.stderr.setEncoding("utf8").on("data", (c) => {
      stderr += c;
    });
    const [status, signal] = await once(child, "close");

    expect(signal).toBeNull();
    expect(status).toBe(0);
    expect(stderr).toBe("");
    const receipt = JSON.parse(stdout);
    expect(receipt.dryRun).toBe(true);
    expect(receipt.workerPlan.cardCounts).toEqual({ L4: 3, T4: 2 });
    expect(existsSync(receiptPath)).toBe(true);

    // Without --receipt, scripts/translate-fleet.mjs --dry-run must leave CWD clean
    const cleanCwd = makeTempDir();
    const childDefault = spawn(
      process.execPath,
      [scriptPath, "--dry-run", "--colab", "--cards=L4,T4", "--workers=5", r1.repoDir],
      { cwd: cleanCwd, timeout: 15_000 }
    );
    let defaultOut = "";
    let defaultErr = "";
    childDefault.stdout.setEncoding("utf8").on("data", (c) => {
      defaultOut += c;
    });
    childDefault.stderr.setEncoding("utf8").on("data", (c) => {
      defaultErr += c;
    });
    const [defaultStatus, defaultSignal] = await once(childDefault, "close");
    expect(defaultSignal).toBeNull();
    expect(defaultStatus).toBe(0);
    expect(defaultErr).toBe("");
    expect(JSON.parse(defaultOut).dryRun).toBe(true);
    expect(existsSync(join(cleanCwd, DEFAULT_FLEET_RECEIPT))).toBe(false);
  });

  it("handles --languages, --no-nav-bar, array card specs, and validation errors", async () => {
    const parsed = parseFleetCliArgs(["--no-nav-bar", "--languages=ja,pt-BR,French", "repo-a"]);
    expect(parsed.options.navBar).toBe(false);
    expect(parsed.options.targetLangs).toEqual(["ja", "pt-BR", "French"]);

    expect(planColabWorkers(["L4", "T4", "L4"], 5).cardCounts).toEqual({ L4: 3, T4: 2 });
    expect(planColabWorkers([], 2).cards).toEqual(["L4", "T4"]);
    expect(() => planColabWorkers(["INVALID" as unknown as "L4"], 2)).toThrow(PolyglotError);

    const root = makeTempDir();
    const r1 = makeFakeRepo(root, "lang-repo");
    const dry = await runFleetBatch({
      inputs: [r1.repoDir],
      cwd: root,
      targetLangs: ["ja", "pt-BR", "French", "ja"],
      dryRun: true,
    });
    expect(dry.receipt.targetLanguages).toEqual(["ja", "pt-BR", "fr"]);

    await expect(
      runFleetBatch({ inputs: [r1.repoDir], cwd: root, targetLangs: ["klingon"], dryRun: true })
    ).rejects.toThrow(PolyglotError);
    await expect(
      runFleetBatch({ inputs: [r1.repoDir], cwd: root, targetLangs: ["  "], dryRun: true })
    ).rejects.toThrow(PolyglotError);
  });
});
