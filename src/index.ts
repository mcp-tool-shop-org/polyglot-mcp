#!/usr/bin/env node

/**
 * Polyglot MCP — Local GPU translation via TranslateGemma + Ollama.
 * Zero cloud dependency, 57 languages, runs on your GPU.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { basename } from "node:path";
import { translate, DEFAULT_MODEL } from "./translate.js";
import { translateMarkdown } from "./translateMarkdown.js";
import { translateAll, TRANSLATE_ALL_LANGUAGES } from "./translateAll.js";
import { translateReadme } from "./translateReadme.js";
import { LANGUAGES, resolveLanguage } from "./languages.js";
import { OllamaClient } from "./ollama.js";
import {
  getSharedColabClient,
  loadPolyglotColabConfig,
  shutdownSharedColabClient,
} from "./colab.js";
import { VERSION } from "./version.js";
import { runCompassCliArgs } from "./compass.js";
import { friendlyError, PolyglotError } from "./errors.js";
import { formatLostSpans, untranslatedBlockText, type LostSpan, type UntranslatedSegment } from "./survival.js";

export {
  MAX_FLEET_WORKERS,
  DEFAULT_FLEET_RECEIPT,
  FLEET_CLI_USAGE,
  ColabWarmWorkerPool,
  parseFleetCliArgs,
  parseFleetPolicy,
  parseRepoListFile,
  planColabWorkers,
  resolveFleetTargets,
  runFleetBatch,
  runFleetCli,
  type ColabWorkerPlan,
  type FleetBatchOptions,
  type FleetBatchResult,
  type FleetCliIo,
  type FleetPolicy,
  type FleetRepoReceipt,
  type FleetTarget,
  type FleetTranslationReceipt,
  type ParsedFleetCliArgs,
  type PlannedColabWorker,
  type TranslateMarkdownFn,
  type WarmColabPool,
  type WarmWorkerHandle,
} from "./fleet-batch.js";

const server = new McpServer({
  name: "polyglot-mcp",
  version: VERSION,
});

/** The survival check's policy, as a tool parameter. The MCP path defaults to "report". */
const onLostSpanParam = z
  .enum(["report", "fail"])
  .optional()
  .describe(
    'What to do when a protected span (inline code, a protected term such as XLS-30 or Kimi-K3, or an "N of M" count) is missing from a translation: "report" (default) lists it with the result, "fail" makes it an error.'
  );

/** The untranslated-prose check's policy, as a tool parameter. The MCP path defaults to "report". */
const onUntranslatedParam = z
  .enum(["report", "fail"])
  .optional()
  .describe(
    'What to do when prose (a sentence of 6 or more words) comes back identical to the English after its one retry: "report" (default) lists it with the result, "fail" makes it an error.'
  );

/** A text block listing prose lines that stayed English: language, segment, line, reason. */
function untranslatedBlock(items: UntranslatedSegment[]): { type: "text"; text: string } {
  return { type: "text" as const, text: untranslatedBlockText(items) };
}

/** A text block listing lost spans: language, segment, missing span. */
function lostSpanBlock(lost: LostSpan[]): { type: "text"; text: string } {
  return {
    type: "text" as const,
    text: `\n⚠ ${lost.length} protected span(s) lost in translation:\n${formatLostSpans(lost).map((l) => `  - ${l}`).join("\n")}`,
  };
}

// ─── Helper: send MCP progress notifications ─────────────────────

type Extra = {
  sendNotification: (n: ServerNotification) => Promise<void>;
  _meta?: { progressToken?: string | number };
  [k: string]: unknown;
};

/**
 * Build a progress reporter from the MCP `extra` parameter.
 * Returns a no-op if the client didn't request progress or extra is undefined.
 */
function makeProgress(extra?: Extra) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra) return { report: (_p: number, _t: number, _msg?: string) => {} };

  return {
    report: (progress: number, total: number, message?: string) => {
      extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress, total, ...(message ? { message } : {}) },
      } as ServerNotification).catch(() => {});
    },
  };
}

// --- Tools ---

server.tool(
  "translate",
  "Translate text between any of 57 supported languages using TranslateGemma running locally on your GPU via Ollama. Automatically starts Ollama and pulls the model if needed. Includes a built-in software glossary for accurate technical translations.",
  {
    text: z.string().describe("The text to translate"),
    from: z
      .string()
      .describe(
        'Source language code or name (e.g., "en", "English", "ja", "Japanese")'
      ),
    to: z
      .string()
      .describe(
        'Target language code or name (e.g., "es", "Spanish", "fr", "French")'
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Ollama model (default: "translategemma:27b"). Use "translategemma:12b" or "translategemma:4b" for faster, lower-quality output.'
      ),
    glossary: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Custom term overrides as {"source term": "target translation"}. Merged with the built-in software glossary.'
      ),
  },
  {
    // Returns translated text; starts Ollama (subprocess) and calls the local
    // Ollama HTTP API, but writes nothing to disk.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  async ({ text, from, to, model, glossary }, extra) => {
    try {
      const { report } = makeProgress(extra as Extra);
      report(0, 1, "Starting translation…");

      // Convert flat glossary to GlossaryEntry format
      const targetCode = resolveLanguage(to)?.code ?? to;
      const customGlossary = glossary
        ? Object.entries(glossary).map(([term, translation]) => ({
            term,
            translations: { [targetCode.split("-")[0].toLowerCase()]: translation },
          }))
        : undefined;

      const result = await translate(text, from, to, { model, glossary: customGlossary });
      report(1, 1, "Translation complete");
      const secs = (result.durationMs / 1000).toFixed(1);
      const content: Array<{ type: "text"; text: string }> = [
        {
          type: "text" as const,
          text: result.translation,
        },
        {
          type: "text" as const,
          text: `\n---\n${result.sourceLanguage.name} → ${result.targetLanguage.name} | ${result.model} | ${result.chunks} chunk(s) | ${secs}s`,
        },
      ];
      if (result.warnings.length > 0) {
        content.push({
          type: "text" as const,
          text: `\n⚠ Warnings:\n${result.warnings.map(w => `  - ${w}`).join("\n")}`,
        });
      }
      return { content };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: friendlyError(err),
          },
        ],
        isError: true,
      };
    }
  }
);

server.tool(
  "list_languages",
  "List all 57 languages supported by TranslateGemma for translation.",
  {},
  {
    // Pure in-process read of a static language table: no disk writes, no
    // subprocess, no network. The only genuinely read-only tool here.
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async () => {
    const lines = LANGUAGES.map((l) => `${l.code.padEnd(8)} ${l.name}`);
    return {
      content: [
        {
          type: "text" as const,
          text: `Supported languages (${LANGUAGES.length}):\n\n${lines.join("\n")}`,
        },
      ],
    };
  }
);

server.tool(
  "translate_markdown",
  "Translate a markdown document while preserving its structure. Code blocks, HTML elements, URLs, badges, and table formatting are kept intact. Only prose content (headings, paragraphs, taglines, table cells) is translated. Supports segment-level caching.",
  {
    markdown: z.string().describe("The full markdown content to translate"),
    from: z
      .string()
      .describe('Source language code or name (e.g., "en", "English")'),
    to: z
      .string()
      .describe('Target language code or name (e.g., "ja", "Japanese")'),
    model: z
      .string()
      .optional()
      .describe('Ollama model (default: "translategemma:27b")'),
    onLostSpan: onLostSpanParam,
    onUntranslated: onUntranslatedParam,
  },
  {
    // Returns translated markdown; starts Ollama (subprocess) and calls the
    // Ollama HTTP API. Runs with the file cache disabled, so no disk writes.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  async ({ markdown, from, to, model, onLostSpan, onUntranslated }, extra) => {
    try {
      const { report } = makeProgress(extra as Extra);
      report(0, 1, "Segmenting markdown…");

      const result = await translateMarkdown(markdown, from, to, {
        model,
        cache: false,
        onLostSpan: onLostSpan ?? "report",
        onUntranslated: onUntranslated ?? "report",
        onProgress: (completed, total) => {
          report(completed, total, `Translated ${completed}/${total} segments`);
        },
      });
      const secs = (result.durationMs / 1000).toFixed(1);
      const content: Array<{ type: "text"; text: string }> = [
        {
          type: "text" as const,
          text: result.markdown,
        },
        {
          type: "text" as const,
          text: `\n---\n${result.segments} segments | ${result.translated} translated | ${result.cached} cached | ${result.fuzzyMatched} fuzzy | ${result.ollamaCalls} Ollama call(s) | ${secs}s`,
        },
      ];
      if (result.warnings.length > 0) {
        content.push({
          type: "text" as const,
          text: `\n⚠ Warnings:\n${result.warnings.map(w => `  - ${w}`).join("\n")}`,
        });
      }
      if ((result.lostSpans ?? []).length > 0) content.push(lostSpanBlock(result.lostSpans));
      if ((result.untranslated ?? []).length > 0) content.push(untranslatedBlock(result.untranslated));
      return { content };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: friendlyError(err),
          },
        ],
        isError: true,
      };
    }
  }
);

// Only an omitted list means "all". Reject a bad batch before any model or file I/O.
const BATCH_LANGUAGE_LIST = TRANSLATE_ALL_LANGUAGES.map((l) => l.file ?? l.code).join(", ");

function batchTargets(languages?: string[]): string[] {
  if (!languages) return TRANSLATE_ALL_LANGUAGES.map((lang) => lang.code);
  if (!languages.length) throw new Error("Specify at least one target language.");
  const codes = languages.map((language) => {
    const key = language.trim().toLowerCase().replace(/_/g, "-");
    const target = TRANSLATE_ALL_LANGUAGES.find((lang) =>
      [lang.code, lang.name, lang.file].some((alias) => alias?.toLowerCase() === key)
    );
    if (!target) {
      throw new PolyglotError({
        code: "UNSUPPORTED_LANGUAGE",
        message: `Unsupported batch target language "${language}".`,
        hint: `Supported batch languages (${TRANSLATE_ALL_LANGUAGES.length}): ${BATCH_LANGUAGE_LIST}. Use codes (e.g. "ja", "pt-BR") or names (e.g. "Japanese").`,
      });
    }
    return target.code;
  });
  return [...new Set(codes)];
}

server.tool(
  "translate_all",
  "Translate markdown content into multiple languages at once (default: 7 languages — Japanese, Chinese, Spanish, French, Hindi, Italian, Portuguese). Runs translations concurrently with GPU-safe semaphore limiting. Returns translated content for each language with optional nav bar injection.",
  {
    markdown: z.string().describe("The full markdown content to translate"),
    from: z
      .string()
      .optional()
      .describe('Source language code (default: "en")'),
    languages: z
      .array(z.string())
      .optional()
      .describe(
        'Target language codes to translate into (default: all 7 — ["ja", "zh", "es", "fr", "hi", "it", "pt"])'
      ),
    model: z
      .string()
      .optional()
      .describe('Ollama model (default: "translategemma:27b")'),
    concurrency: z
      .number()
      .optional()
      .describe("Max concurrent language translations (default: 2, max: 3)"),
    navBar: z
      .boolean()
      .optional()
      .describe("Inject a language nav bar at the top of each output (default: true)"),
    onLostSpan: onLostSpanParam,
    onUntranslated: onUntranslatedParam,
  },
  {
    // Returns translated markdown for each language; starts Ollama (subprocess)
    // and calls the Ollama HTTP API. The file cache is disabled, so no disk writes.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  async ({ markdown, from, languages, model, concurrency, navBar, onLostSpan, onUntranslated }, extra) => {
    try {
      const { report } = makeProgress(extra as Extra);
      const targetLangs = batchTargets(languages);
      report(0, targetLangs.length, "Starting multi-language translation…");

      const result = await translateAll(markdown, {
        sourceLang: from ?? "en",
        targetLangs,
        model,
        concurrency,
        navBar,
        onLostSpan: onLostSpan ?? "report",
        onUntranslated: onUntranslated ?? "report",
        onProgress: (completed, total, lang) => {
          report(completed, total, `Completed ${lang} (${completed}/${total})`);
        },
      });

      const secs = (result.durationMs / 1000).toFixed(1);
      const content: Array<{ type: "text"; text: string }> = [];

      // Emit each translated language as a separate text block
      for (const r of result.results) {
        if (r.status === "ok" && r.markdown) {
          content.push({
            type: "text" as const,
            text: `--- README.${r.fileSuffix}.md ---\n${r.markdown}`,
          });
        } else {
          content.push({
            type: "text" as const,
            text: `--- README.${r.fileSuffix}.md --- ERROR: ${r.error}`,
          });
        }
      }

      content.push({
        type: "text" as const,
        text: `\n---\n${result.succeeded} succeeded | ${result.failed} failed | ${secs}s total`,
      });

      const lost = result.results.flatMap((r) => r.lostSpans ?? []);
      if (lost.length > 0) content.push(lostSpanBlock(lost));
      const untranslated = result.results.flatMap((r) => r.untranslated ?? []);
      if (untranslated.length > 0) content.push(untranslatedBlock(untranslated));

      return { content, ...(result.succeeded === 0 ? { isError: true } : {}) };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: friendlyError(err),
          },
        ],
        isError: true,
      };
    }
  }
);

// Model tiers for translate_readme — the ergonomic "bulk vs quality" knob.
const TIER_MODELS: Record<"quality" | "bulk" | "draft", string> = {
  quality: "translategemma:27b",
  bulk: "translategemma:12b",
  draft: "translategemma:2b",
};

server.tool(
  "translate_readme",
  "Translate a README.md FILE into all 7 supported languages and WRITE the README.<lang>.md files to disk (ja, zh, es, fr, hi, it, pt-BR), refreshing the language nav bar in the source and each translation. Runs entirely locally on the GPU via Ollama. Returns a STATUS SUMMARY — per-language ok/fail, timings, and the files written — not the translated text. Use this to localize a repo README; use translate_markdown instead when you want translated content returned to you.",
  {
    readmePath: z
      .string()
      .describe("Absolute path to the source README.md file to translate."),
    tier: z
      .enum(["quality", "bulk", "draft"])
      .optional()
      .describe(
        'Model tier (overrides the configured model default): "quality" = translategemma:27b (best, slower), "bulk" = translategemma:12b (faster — use for many files / bulk runs), "draft" = translategemma:2b (fastest, lowest quality). Ignored when `model` is set.'
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Explicit Ollama model — overrides `tier` (e.g. "translategemma:27b").'
      ),
    languages: z
      .array(z.string())
      .optional()
      .describe(
        'Subset of target language codes (default: all 7 — ["ja","zh","es","fr","hi","it","pt"]).'
      ),
    concurrency: z
      .number()
      .optional()
      .describe("Max concurrent language translations (default: 2, max: 3)."),
    navBar: z
      .boolean()
      .optional()
      .describe(
        "Inject/refresh the language nav bar in the source + translated READMEs (default: true)."
      ),
    onLostSpan: onLostSpanParam,
    onUntranslated: onUntranslatedParam,
  },
  {
    // WRITES README.<lang>.md files to disk and overwrites the source README's
    // nav bar (destructive), starts Ollama (subprocess), and calls the Ollama
    // HTTP API. Re-running rewrites those files, so it is not idempotent.
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  async ({ readmePath, tier, model, languages, concurrency, navBar, onLostSpan, onUntranslated }, extra) => {
    try {
      const { report } = makeProgress(extra as Extra);
      const resolvedModel = model ??
        (tier ? TIER_MODELS[tier] : loadPolyglotColabConfig()?.defaultModel ?? DEFAULT_MODEL);
      const targetLangs = batchTargets(languages);
      const total = targetLangs.length;
      report(0, total, `Translating ${basename(readmePath)} with ${resolvedModel}…`);

      const result = await translateReadme(readmePath, {
        model: resolvedModel,
        targetLangs,
        concurrency,
        navBar,
        onLostSpan: onLostSpan ?? "report",
        onUntranslated: onUntranslated ?? "report",
        onProgress: (completed, t, lang) =>
          report(completed, t, `Translated ${lang} (${completed}/${t})`),
      });

      const secs = (result.durationMs / 1000).toFixed(1);
      const rows = result.results.map((r) =>
        r.status === "ok"
          ? `  ${(r.untranslated ?? []).length > 0 ? "⚠" : "✓"} ${r.file.padEnd(18)} ${(r.durationMs / 1000).toFixed(1)}s${(r.untranslated ?? []).length > 0 ? ` — ${(r.untranslated ?? []).length} prose line(s) still English` : ""}`
          : `  ✗ ${r.file.padEnd(18)} FAILED — ${r.error ?? "unknown error"}`
      );
      const lines: string[] = [
        `${basename(result.readme)} → ${result.succeeded}/${result.languages} languages · model ${result.model}`,
      ];
      if (result.sourceNavBarUpdated) {
        lines.push(`  ✎ refreshed nav bar in ${basename(result.readme)}`);
      }
      lines.push(
        "",
        ...rows,
        "",
        `${result.succeeded} succeeded · ${result.failed} failed · ${secs}s total`
      );
      if ((result.lostSpans ?? []).length > 0) lines.push(lostSpanBlock(result.lostSpans).text);
      if ((result.untranslated ?? []).length > 0) lines.push(untranslatedBlock(result.untranslated).text);

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        // Only a TOTAL failure is a tool error; partial success still wrote files.
        ...(result.succeeded === 0 ? { isError: true } : {}),
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: friendlyError(err) }],
        isError: true,
      };
    }
  }
);

server.tool(
  "check_status",
  "Check if Ollama is running and TranslateGemma models are available. Attempts to auto-start Ollama if not running.",
  {},
  {
    // Looks read-only, but ensureRunning() may spawn `ollama serve` (subprocess)
    // and it queries the Ollama HTTP API — so it is not read-only.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  async (_args, extra) => {
    const { report } = makeProgress(extra as Extra);
    report(0, 3, "Checking backend…");
    const colabConfig = loadPolyglotColabConfig();
    if (colabConfig) {
      const colabClient = getSharedColabClient(colabConfig);
      const probe = await colabClient.probe();
      report(3, 3, probe.reachable ? "Colab ready" : "Colab unreachable");
      if (!probe.reachable || !probe.ready) {
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Google Colab backend unreachable (${probe.errorMessage ?? probe.errorCode ?? "check balance"}).`,
                "",
                "To fix this:",
                "  1. Run: colab login",
                "  2. Verify: colab usage",
                `  3. Configured GPU chain: ${colabConfig.cardChain.join(",")} (workers: ${colabConfig.workers}, model: ${colabConfig.defaultModel})`,
              ].join("\n"),
            },
          ],
          isError: true,
        };
      }
      const bal = probe.usage?.balanceCu !== null && probe.usage?.balanceCu !== undefined
        ? `${probe.usage.balanceCu.toFixed(2)} CU`
        : "unknown";
      return {
        content: [
          {
            type: "text" as const,
            text: [
              `Ready to translate via Google Colab Compute Units (zero VMs billed until first call).`,
              `  GPU chain: ${colabConfig.cardChain.join(",")} (${colabConfig.shape})`,
              `  Sharded workers: ${colabConfig.workers}x for translate_all`,
              `  Default model: ${colabConfig.defaultModel}`,
              `  Balance: ${bal}`,
            ].join("\n"),
          },
        ],
      };
    }

    const client = new OllamaClient();

    const available = await client.ensureRunning();
    report(1, 3, "Ollama checked");
    if (!available) {
      return {
        content: [
          {
            type: "text" as const,
            text: [
              "Ollama is not installed or could not be started.",
              "",
              "To fix this:",
              "  1. Install Ollama from https://ollama.com",
              "  2. Run: ollama serve",
              "  3. Try again",
            ].join("\n"),
          },
        ],
        isError: true,
      };
    }

    const models = await client.listModels();
    report(2, 3, "Models listed");
    const tgModels = models.filter((m) =>
      m.name.startsWith("translategemma")
    );

    if (tgModels.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: [
              "Ollama is running but no TranslateGemma model is installed.",
              "",
              "Pick a model based on your GPU:",
              "  ollama pull translategemma:4b    3.3 GB  (fast, good quality)",
              "  ollama pull translategemma:12b   8.1 GB  (balanced — recommended)",
              "  ollama pull translategemma:27b   17 GB   (slow, best quality)",
              "",
              "Note: The translate tool will auto-pull the model on first use,",
              "so you can also just start translating and it will download automatically.",
            ].join("\n"),
          },
        ],
      };
    }

    const modelList = tgModels
      .map((m) => `  ${m.name} (${(m.size / 1e9).toFixed(1)} GB)`)
      .join("\n");

    report(3, 3, "Ready");

    return {
      content: [
        {
          type: "text" as const,
          text: `Ready to translate. TranslateGemma models installed:\n${modelList}`,
        },
      ],
    };
  }
);

// --- CLI flags ---

const usage = [
  "Usage: polyglot-mcp [--help | --version]",
  "       polyglot-mcp compass [options]",
  "",
  "With no arguments, start the MCP server on stdin and stdout.",
  "  -h, --help       Show this help and exit.",
  "  -V, --version    Print the version and exit.",
  "  compass --help   Show gateway configuration options.",
].join("\n") + "\n";

const args = process.argv.slice(2);
const [arg] = args;
if (arg === "compass") {
  const res = runCompassCliArgs(args.slice(1));
  const stream = res.exitCode === 0 ? process.stdout : process.stderr;
  stream.write(res.message + "\n");
  process.exit(res.exitCode);
}
if (args.length === 1 && (arg === "--help" || arg === "-h")) {
  process.stdout.write(usage);
  process.exit(0);
}
if (args.length === 1 && (arg === "--version" || arg === "-V")) {
  process.stdout.write("polyglot-mcp " + VERSION + "\n");
  process.exit(0);
}
if (args.length > 0) {
  process.stderr.write("Unrecognized arguments.\n" + usage);
  process.exit(1);
}

// --- Start ---

let shuttingDown = false;
function installShutdownHooks() {
  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownSharedColabClient().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

async function main() {
  installShutdownHooks();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `Polyglot MCP failed to start: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
