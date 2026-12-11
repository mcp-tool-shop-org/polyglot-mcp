import { describe, it, expect, afterEach } from "vitest";
import type { ColabExecResult, ColabExecutor } from "@mcptoolshop/colab-compute";
import {
  ColabPolyglotClient,
  DEFAULT_COLAB_TRANSLATE_MODEL,
  getSharedColabClient,
  isColabProviderEnabled,
  loadPolyglotColabConfig,
  shutdownSharedColabClient,
} from "./colab.js";
import { PolyglotError } from "./errors.js";
import { translate } from "./translate.js";
import { translateAll } from "./translateAll.js";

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

interface FakeColabOpts {
  balanceCu?: number;
  failCards?: string[];
  failSecondWorkerWith412?: boolean;
  failUsageWith?: string;
  execErrorStatus?: number;
  execErrorBody?: string;
}

function makeFakeColabExecutor(opts: FakeColabOpts = {}) {
  const calls: string[][] = [];
  const generateBySession = new Map<string, number>();
  const activeSessions = new Map<string, string>();
  let provisionedCount = 0;

  const executor: ColabExecutor = async (args, execOpts): Promise<ColabExecResult> => {
    calls.push([...args]);
    if (args[0] === "sessions") {
      const table = [...activeSessions.entries()]
        .map(([name, card]) => `${name}  ${card}  Standard  IDLE`)
        .join("\n");
      return { code: 0, stdout: table ? `${table}\n` : "", stderr: "" };
    }
    if (args[0] === "usage") {
      if (opts.failUsageWith) {
        return { code: 1, stdout: "", stderr: opts.failUsageWith };
      }
      const bal = opts.balanceCu ?? 200.0;
      return {
        code: 0,
        stdout: `Current balance: ${bal.toFixed(2)} compute units\nUsage rate: 0.00/hr\nActive assignments: ${activeSessions.size}\n`,
        stderr: "",
      };
    }
    if (args[0] === "new") {
      const sIdx = args.indexOf("-s");
      const name = sIdx >= 0 ? args[sIdx + 1] : "polyglot-mcp";
      const gIdx = args.indexOf("--gpu");
      const card = gIdx >= 0 ? args[gIdx + 1] : "T4";

      if (opts.failCards?.includes(card)) {
        return { code: 1, stdout: "", stderr: `HTTP 503 Service Unavailable: ${card} unavailable` };
      }
      if (opts.failSecondWorkerWith412 && provisionedCount >= 1) {
        return { code: 1, stdout: "", stderr: "HTTP 412 Precondition Failed: too many assignments" };
      }
      provisionedCount += 1;
      activeSessions.set(name, card);
      return { code: 0, stdout: `Allocated ${card}`, stderr: "" };
    }
    if (args[0] === "stop") {
      const sIdx = args.indexOf("-s");
      const target = sIdx >= 0 ? args[sIdx + 1] : args[1];
      activeSessions.delete(target);
      return { code: 0, stdout: `Stopped ${target}`, stderr: "" };
    }
    if (args[0] === "exec") {
      const sIdx = args.indexOf("-s");
      const session = sIdx >= 0 ? args[sIdx + 1] : "unknown";
      const payload = decodePayload(execOpts?.stdin);

      if (!("path" in payload)) {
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

      if (payload.path === "/api/generate") {
        generateBySession.set(session, (generateBySession.get(session) ?? 0) + 1);
        if (opts.execErrorStatus) {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: opts.execErrorStatus,
              body: { error: opts.execErrorBody ?? "error" },
            }),
            stderr: "",
          };
        }
        const body = payload.body as { model: string; prompt: string };
        // Extract target language name from TranslateGemma prompt so outputs differ per language
        // and pass the untranslated-prose survival check.
        const targetMatch = body.prompt.match(/(?:to|into)\s+([A-Za-z ()-]+?)\s+\(([a-zA-Z-]+)\)/);
        const tag = targetMatch ? targetMatch[2] : "tr";
        const parts = body.prompt.split("\n\n");
        const sourceText = parts[parts.length - 1] ?? "";
        const translated = sourceText
          .split("\n---POLYGLOT_SEP---\n")
          .map((seg) => `[${tag}] ${seg.replace(/[A-Za-z]+/g, (w) => `${tag}_${w.toLowerCase()}`)}`)
          .join("\n---POLYGLOT_SEP---\n");

        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              model: body.model,
              response: translated,
              done: true,
              eval_count: 16,
              total_duration: 1_000_000,
            },
          }),
          stderr: "",
        };
      }

      if (payload.path === "/api/tags") {
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              models: [{ name: DEFAULT_COLAB_TRANSLATE_MODEL, size: 8_100_000_000, digest: "sha256:abc" }],
            },
          }),
          stderr: "",
        };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  return { executor, calls, generateBySession, activeSessions };
}

afterEach(async () => {
  await shutdownSharedColabClient();
});

describe("Polyglot Google Colab config", () => {
  it("returns null when POLYGLOT_PROVIDER is unset or local", () => {
    expect(isColabProviderEnabled({})).toBe(false);
    expect(loadPolyglotColabConfig({})).toBeNull();
    expect(loadPolyglotColabConfig({ POLYGLOT_PROVIDER: "local" })).toBeNull();
    expect(loadPolyglotColabConfig({ POLYGLOT_PROVIDER: "ollama" })).toBeNull();
  });

  it("defaults to T4, 2x workers, and translategemma:12b when POLYGLOT_PROVIDER=colab", () => {
    const cfg = loadPolyglotColabConfig({ POLYGLOT_PROVIDER: "colab" });
    expect(cfg).not.toBeNull();
    expect(cfg!.cardChain).toEqual(["T4"]);
    expect(cfg!.workers).toBe(2);
    expect(cfg!.defaultModel).toBe(DEFAULT_COLAB_TRANSLATE_MODEL);
    expect(cfg!.shape).toBe("standard");
    expect(cfg!.session).toBe("polyglot-mcp");
    expect(isColabProviderEnabled({ POLYGLOT_COLAB_ENABLED: "1" })).toBe(true);
  });

  it("parses custom GPU fallback chains, clamps pool ceiling, and parses budget options", () => {
    const cfg = loadPolyglotColabConfig({
      POLYGLOT_PROVIDER: "colab",
      POLYGLOT_COLAB_GPU: "auto",
      POLYGLOT_COLAB_SHAPE: "high-mem",
      POLYGLOT_COLAB_SESSION: "docs-bot",
      POLYGLOT_COLAB_WORKERS: "5", // T4 poolCeiling = 2
      POLYGLOT_COLAB_MODEL: "translategemma:27b",
      POLYGLOT_COLAB_MIN_BALANCE: "4",
      POLYGLOT_COLAB_MAX_RATE: "2.0",
      POLYGLOT_COLAB_CAP_CU: "6.5",
      POLYGLOT_COLAB_WALL_MS: "900000",
      POLYGLOT_COLAB_AUTO_START: "false",
      POLYGLOT_COLAB_STOP_ON_EXIT: "0",
      POLYGLOT_COLAB_KEEP_ALIVE: "10m",
      POLYGLOT_COLAB_BIN: "/usr/local/bin/colab",
    });
    expect(cfg).toEqual({
      cardChain: ["T4", "L4"],
      shape: "high-mem",
      session: "docs-bot",
      workers: 2,
      defaultModel: "translategemma:27b",
      autoStart: false,
      stopOnExit: false,
      minBalanceCu: 4,
      maxRateCuPerHr: 2,
      capCu: 6.5,
      wallMs: 900_000,
      keepAlive: "10m",
      colabBin: "/usr/local/bin/colab",
    });

    const tpu = loadPolyglotColabConfig({
      POLYGLOT_PROVIDER: "colab",
      POLYGLOT_COLAB_GPU: "V5E1",
      POLYGLOT_COLAB_WORKERS: "2",
    });
    expect(tpu!.workers).toBe(1);
  });

  it("throws CONFIG_ERROR fail-fast on invalid provider/GPU/shape/session/numbers", () => {
    const badEnvs: NodeJS.ProcessEnv[] = [
      { POLYGLOT_PROVIDER: "mystery" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_GPU: "BADGPU" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_SHAPE: "xxl" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_SESSION: "-bad" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_WORKERS: "0" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_CAP_CU: "0" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_WALL_MS: "50" },
      { POLYGLOT_PROVIDER: "colab", POLYGLOT_COLAB_AUTO_START: "idk" },
    ];
    for (const env of badEnvs) {
      let caught: unknown;
      try {
        loadPolyglotColabConfig(env);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PolyglotError);
      expect((caught as PolyglotError).code).toBe("CONFIG_ERROR");
    }
  });
});

describe("ColabPolyglotClient & single translation (zero-spend)", () => {
  it("probe() and listModels() never provision a Colab VM before first translation", async () => {
    const fake = makeFakeColabExecutor({ balanceCu: 180 });
    const cfg = loadPolyglotColabConfig({ POLYGLOT_PROVIDER: "colab" })!;
    const client = new ColabPolyglotClient(cfg, { executor: fake.executor });

    const p = await client.probe();
    expect(p.reachable).toBe(true);
    expect(p.ready).toBe(true);
    expect(await client.listModels()).toEqual([]);
    expect(fake.calls.some((c) => c[0] === "new")).toBe(false);
  });

  it("falls back L4 -> T4 on HTTP 503, translates text & streams, lists models, and stops owned VM", async () => {
    const fake = makeFakeColabExecutor({ failCards: ["L4"] });
    const cfg = loadPolyglotColabConfig({
      POLYGLOT_PROVIDER: "colab",
      POLYGLOT_COLAB_GPU: "L4,T4",
      POLYGLOT_COLAB_SESSION: "polyglot-single",
    })!;
    const client = getSharedColabClient(cfg, { executor: fake.executor });

    const streamed: string[] = [];
    const res = await translate("Hello world from Polyglot.", "en", "fr", {
      model: DEFAULT_COLAB_TRANSLATE_MODEL,
      client,
      onToken: (tok) => streamed.push(tok),
      validate: false,
    });
    expect(res.translation).toContain("[fr]");
    expect(streamed.length).toBeGreaterThan(0);

    const models = await client.listModels();
    expect(models.some((m) => m.name === DEFAULT_COLAB_TRANSLATE_MODEL)).toBe(true);

    await shutdownSharedColabClient();
    expect(fake.activeSessions.size).toBe(0);
  });

  it("enforces PROMPT_EXCEEDS_CONTEXT and maps Colab errors cleanly without secrets", async () => {
    const fake = makeFakeColabExecutor({
      execErrorStatus: 404,
      execErrorBody: "model 'translategemma:99b' not found",
    });
    const cfg = loadPolyglotColabConfig({ POLYGLOT_PROVIDER: "colab" })!;
    const client = new ColabPolyglotClient(cfg, { executor: fake.executor });

    await expect(
      client.generate({
        model: DEFAULT_COLAB_TRANSLATE_MODEL,
        prompt: "x".repeat(40_000),
        options: { num_ctx: 2048 },
      })
    ).rejects.toMatchObject({ code: "PROMPT_EXCEEDS_CONTEXT" });

    await expect(
      client.generate({ model: "translategemma:99b", prompt: "hi" })
    ).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    await client.close();

    const authFake = makeFakeColabExecutor({
      failUsageWith: "401 Unauthorized colab-runtime-proxy-token=eyJhbGciOiJIUzI1NiJ9.secret.sig",
    });
    const c2 = new ColabPolyglotClient(cfg, { executor: authFake.executor });
    let caught: unknown;
    try {
      await c2.ensureModel(DEFAULT_COLAB_TRANSLATE_MODEL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PolyglotError);
    expect((caught as PolyglotError).message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });
});

describe("translateAll() 2x T4 horizontal language sharding (zero-spend)", () => {
  const SAMPLE_MD = [
    "# Sample Tool",
    "",
    "Fast local translation across seven languages.",
    "",
    "## Features",
    "",
    "Preserves code blocks and headings cleanly.",
  ].join("\n");

  it("shards all 7 languages across 2x T4 Colab workers, injects nav bars, and stops all VMs", async () => {
    const fake = makeFakeColabExecutor();
    const cfg = loadPolyglotColabConfig({
      POLYGLOT_PROVIDER: "colab",
      POLYGLOT_COLAB_GPU: "T4",
      POLYGLOT_COLAB_WORKERS: "2",
      POLYGLOT_COLAB_SESSION: "polyglot-shard",
    })!;

    const progress: string[] = [];
    const out = await translateAll(SAMPLE_MD, {
      colab: cfg,
      colabExecutor: fake.executor,
      onProgress: (_done, _total, lang) => progress.push(lang),
    });

    expect(out.succeeded).toBe(7);
    expect(out.failed).toBe(0);
    expect(out.results.map((r) => r.lang)).toEqual(["ja", "zh", "es", "fr", "hi", "it", "pt"]);
    expect(progress.length).toBe(7);

    // Both T4 workers executed work in parallel.
    expect(fake.generateBySession.get("polyglot-shard-w1") ?? 0).toBeGreaterThan(0);
    expect(fake.generateBySession.get("polyglot-shard-w2") ?? 0).toBeGreaterThan(0);

    // Nav bars injected (Japanese page links all sibling languages, omitting self) and all owned VMs stopped automatically in finally.
    expect(out.results[0].markdown).toContain("README.zh.md");
    expect(out.results[0].markdown).toContain("README.pt-BR.md");
    expect(fake.activeSessions.size).toBe(0);
  });

  it("auto-degrades from 2x T4 to 1x T4 on HTTP 412 pool ceiling and still finishes all targets", async () => {
    const fake = makeFakeColabExecutor({ failSecondWorkerWith412: true });
    const cfg = loadPolyglotColabConfig({
      POLYGLOT_PROVIDER: "colab",
      POLYGLOT_COLAB_GPU: "T4",
      POLYGLOT_COLAB_WORKERS: "2",
      POLYGLOT_COLAB_SESSION: "polyglot-412",
    })!;

    const out = await translateAll(SAMPLE_MD, {
      targetLangs: ["ja", "es", "fr"],
      colab: cfg,
      colabExecutor: fake.executor,
    });

    expect(out.succeeded).toBe(3);
    expect(out.failed).toBe(0);
    expect(fake.generateBySession.get("polyglot-412-w1") ?? 0).toBeGreaterThan(0);
    expect(fake.generateBySession.get("polyglot-412-w2") ?? 0).toBe(0);
    expect(fake.activeSessions.size).toBe(0);
  });
});
