import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  buildNavBar,
  TRANSLATE_ALL_LANGUAGES,
} from "./translateAll.js";
import {
  createCache,
  setCached,
  getCached,
  getFuzzyCached,
  pruneCache,
  clearCache,
} from "./cache.js";
import { OllamaClient } from "./ollama.js";
import { translate } from "./translate.js";
import { translateMarkdown } from "./translateMarkdown.js";
import { PolyglotError } from "./errors.js";

describe("buildNavBar BCP 47 lang attributes (WCAG 3.1.2)", () => {
  it("emits BCP 47 lang attributes on every language anchor including pt-BR and English", () => {
    const allCodes = new Set(TRANSLATE_ALL_LANGUAGES.map((l) => l.code));
    const nav = buildNavBar(TRANSLATE_ALL_LANGUAGES, allCodes, "ja");
    expect(nav).toContain('<a href="README.md" lang="en">English</a>');
    expect(nav).toContain('<a href="README.zh.md" lang="zh">中文</a>');
    expect(nav).toContain('<a href="README.es.md" lang="es">Español</a>');
    expect(nav).toContain('<a href="README.fr.md" lang="fr">Français</a>');
    expect(nav).toContain('<a href="README.hi.md" lang="hi">हिन्दी</a>');
    expect(nav).toContain('<a href="README.it.md" lang="it">Italiano</a>');
    expect(nav).toContain('<a href="README.pt-BR.md" lang="pt-BR">Português (BR)</a>');
  });
});

describe("indexed getFuzzyCached lookup and invalidation", () => {
  it("updates incrementally on setCached and invalidates on replace, expire, prune, and clear", () => {
    const cache = createCache();
    for (let i = 0; i < 1000; i++) {
      setCached(cache, `k_${i}`, `tr_${i}`, "translategemma:27b", `Source line ${i}`, "ja");
    }

    // Build index on first lookup; verify both miss and whitespace-only hit
    expect(getFuzzyCached(cache, "No such segment", "ja", "translategemma:27b")).toBeUndefined();
    expect(getFuzzyCached(cache, "Source  line 42 ", "ja", "translategemma:27b")?.translation).toBe("tr_42");

    // Fresh insert updates existing index incrementally
    setCached(cache, "k_new", "tr_new", "translategemma:27b", "Fresh line", "ja");
    expect(getFuzzyCached(cache, "Fresh  line", "ja", "translategemma:27b")?.translation).toBe("tr_new");

    // Overwriting an existing key invalidates and rebuilds accurately
    setCached(cache, "k_new", "tr_updated", "translategemma:27b", "Fresh line", "ja");
    expect(getFuzzyCached(cache, "Fresh  line", "ja", "translategemma:27b")?.translation).toBe("tr_updated");

    // Expiry inside getCached invalidates the fuzzy index
    cache.entries["k_new"].timestamp = Date.now() - 10_000;
    expect(getCached(cache, "k_new", 1000)).toBeUndefined();
    expect(getFuzzyCached(cache, "Fresh  line", "ja", "translategemma:27b")).toBeUndefined();

    // pruneCache invalidates expired entries from the fuzzy index
    cache.entries["k_42"].timestamp = Date.now() - 10_000;
    expect(pruneCache(cache, 1000)).toBe(1);
    expect(getFuzzyCached(cache, "Source  line 42", "ja", "translategemma:27b")).toBeUndefined();

    // clearCache invalidates cleared entries from the fuzzy index
    expect(clearCache(cache, "ja")).toBeGreaterThan(0);
    expect(getFuzzyCached(cache, "Source  line 0", "ja", "translategemma:27b")).toBeUndefined();
  });
});

describe("OllamaClient.ensureReady single-probe caching", () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OLLAMA_API_KEY;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = originalKey;
    vi.restoreAllMocks();
  });

  it("verifies local Ollama and model in one /api/tags request and caches subsequent calls", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [{ name: "translategemma:27b", size: 1, digest: "d" }] }),
    });
    globalThis.fetch = fetchSpy;

    const client = new OllamaClient("http://localhost:11434");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("pulls a missing local model after single listModels check and reports failure cleanly", async () => {
    const client = new OllamaClient("http://localhost:11434");
    vi.spyOn(client, "listModels").mockResolvedValue([]);
    const ensureModelSpy = vi.spyOn(client, "ensureModel").mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    expect(await client.ensureReady("translategemma:27b")).toBe("model_pull_failed");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    // Second ok call is cached
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    expect(ensureModelSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to ensureRunning when initial listModels throws", async () => {
    const client = new OllamaClient("http://localhost:11434");
    vi.spyOn(client, "listModels").mockRejectedValue(new Error("ECONNREFUSED"));
    vi.spyOn(client, "ensureRunning").mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    vi.spyOn(client, "ensureModel").mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    expect(await client.ensureReady("translategemma:27b")).toBe("ollama_unavailable");
    expect(await client.ensureReady("translategemma:27b")).toBe("model_pull_failed");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
  });

  it("handles cloud host ensureReady and caches running check", async () => {
    process.env.OLLAMA_API_KEY = "sk-test";
    const client = new OllamaClient("https://ollama.example");
    const ensureRunningSpy = vi.spyOn(client, "ensureRunning").mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    expect(await client.ensureReady("translategemma:27b")).toBe("ollama_unavailable");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    expect(await client.ensureReady("translategemma:27b")).toBe("ok");
    expect(ensureRunningSpy).toHaveBeenCalledTimes(2);
  });

  it("surfaces structured PolyglotError from translate when ensureReady fails", async () => {
    const unavailableClient = {
      ensureRunning: vi.fn(),
      ensureModel: vi.fn(),
      ensureReady: vi.fn().mockResolvedValue("ollama_unavailable" as const),
      generate: vi.fn(),
      generateStream: vi.fn(),
      listModels: vi.fn(),
    };
    await expect(translate("Hello", "en", "ja", { client: unavailableClient })).rejects.toMatchObject({
      code: "OLLAMA_UNAVAILABLE",
    });

    const pullFailedClient = {
      ...unavailableClient,
      ensureReady: vi.fn().mockResolvedValue("model_pull_failed" as const),
    };
    await expect(translate("Hello", "en", "ja", { client: pullFailedClient })).rejects.toMatchObject({
      code: "MODEL_PULL_FAILED",
    });
    expect(new PolyglotError({ code: "MODEL_PULL_FAILED", message: "m", hint: "h", retryable: true }).code).toBe(
      "MODEL_PULL_FAILED",
    );
  });

  it("reuses a single OllamaClient across translateMarkdown batch and fallback retries", async () => {
    let tagsCalls = 0;
    let genCalls = 0;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith("/api/tags")) {
        tagsCalls++;
        return {
          ok: true,
          json: () => Promise.resolve({ models: [{ name: "translategemma:27b", size: 1, digest: "d" }] }),
        };
      }
      genCalls++;
      // First call echoes English (7 words >= 6-word threshold) to trigger the single-item retry.
      const text =
        genCalls === 1
          ? "The local GPU translation server runs offline."
          : "ローカルGPU翻訳サーバーは完全にオフラインで動作します。";
      return {
        ok: true,
        json: () => Promise.resolve({ model: "translategemma:27b", response: text, done: true }),
      };
    });

    const res = await translateMarkdown("The local GPU translation server runs offline.\n", "en", "ja", {
      ollamaUrl: "http://127.0.0.1:11434",
      model: "translategemma:27b",
      cache: false,
      onUntranslated: "report",
    });
    expect(res.markdown).toContain("オフライン");
    expect(genCalls).toBeGreaterThanOrEqual(2);
    expect(tagsCalls).toBe(1);
  });
});

describe("scripts/translate-all.mjs semaphore pool eliminates wave barriers", () => {
  it("starts queued language immediately when a fast language finishes before a slow sibling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-sem-"));
    try {
      const readmePath = join(dir, "README.md");
      writeFileSync(readmePath, "# Title\n\nHello world.\n", "utf-8");

      // Record spawn start/end timestamps per language via a tiny mock child
      const eventLog = join(dir, "events.log");
      const mockChild = join(dir, "mock-child.mjs");
      writeFileSync(
        mockChild,
        [
          'import { appendFileSync, writeFileSync } from "node:fs";',
          'import { createHash } from "node:crypto";',
          'import { dirname, join } from "node:path";',
          'const [readme, lang] = process.argv.slice(2);',
          `const logPath = ${JSON.stringify(eventLog)};`,
          'appendFileSync(logPath, `start:${lang}:${Date.now()}\\n`);',
          'const delay = lang === "ja" ? 900 : 80;',
          'await new Promise((r) => setTimeout(r, delay));',
          'const body = `# ${lang}\\n\\nTranslated ${lang}.\\n`;',
          'const outName = lang === "pt" ? "README.pt.md" : `README.${lang}.md`;',
          'const outPath = join(dirname(readme), outName);',
          'writeFileSync(outPath, body, "utf-8");',
          'const sha = createHash("sha256").update(body, "utf-8").digest("hex");',
          'console.log(`POLYGLOT_WRITTEN ${outName} ${sha}`);',
          'appendFileSync(logPath, `end:${lang}:${Date.now()}\\n`);',
        ].join("\n"),
        "utf-8",
      );

      // Preload hook redirects node spawns of translate-readme.mjs to mockChild
      const preload = join(dir, "preload.cjs");
      writeFileSync(
        preload,
        [
          'const cp = require("node:child_process");',
          'const origSpawn = cp.spawn;',
          `const mock = ${JSON.stringify(mockChild)};`,
          'cp.spawn = function(cmd, args, opts) {',
          '  if (Array.isArray(args) && args[0] && String(args[0]).endsWith("translate-readme.mjs")) {',
          '    return origSpawn.call(this, cmd, [mock, ...args.slice(1)], opts);',
          '  }',
          '  return origSpawn.apply(this, arguments);',
          '};',
        ].join("\n"),
        "utf-8",
      );

      const scriptPath = resolve("scripts/translate-all.mjs");
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn(
          process.execPath,
          ["--require", preload, scriptPath, readmePath, "--concurrency=2", "--languages=ja,zh,es"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        child.on("error", rejectExit);
        child.on("close", resolveExit);
      });

      expect(code).toBe(0);
      const events = readFileSync(eventLog, "utf-8").trim().split("\n");
      const idxStartEs = events.findIndex((e) => e.startsWith("start:es:"));
      const idxEndJa = events.findIndex((e) => e.startsWith("end:ja:"));
      // With a Semaphore pool (no wave barrier), es starts as soon as fast zh exits — BEFORE slow ja finishes.
      expect(idxStartEs).toBeGreaterThan(-1);
      expect(idxEndJa).toBeGreaterThan(-1);
      expect(idxStartEs).toBeLessThan(idxEndJa);

      // And generated source nav bar carries BCP 47 lang attributes on every anchor.
      const updatedReadme = readFileSync(readmePath, "utf-8");
      expect(updatedReadme).toContain('<a href="README.md" lang="en">English</a>');
      expect(updatedReadme).toContain('<a href="README.ja.md" lang="ja">日本語</a>');
      expect(updatedReadme).toContain('<a href="README.zh.md" lang="zh">中文</a>');
      expect(updatedReadme).toContain('<a href="README.es.md" lang="es">Español</a>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
