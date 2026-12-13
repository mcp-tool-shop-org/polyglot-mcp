import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPASS_CLIENTS,
  COMPASS_EMBEDDERS,
  COMPASS_HELP_TEXT,
  COMPASS_MODES,
  COMPASS_RUNNERS,
  CompassOptionError,
  POLYGLOT_COMPASS_BACKEND,
  POLYGLOT_COMPASS_KEYWORDS,
  POLYGLOT_PROVIDERS,
  STUDIO_SERVER_IDS,
  buildCompassClientConfig,
  buildCompassConfig,
  buildPolyglotCompassClientConfig,
  buildPolyglotCompassConfig,
  runCompassCliArgs,
  type CompassClient,
  type CompassEmbedder,
  type CompassMode,
  type CompassRunner,
  type PolyglotCompassProvider,
} from "./compass.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const cliEntry = join(repoRoot, "dist", "index.js");

describe("Tool Compass v2.6+ integration (src/compass.ts)", () => {
  describe("constants and backend catalog", () => {
    it("exposes expected presets, embedders, clients, runners, providers, and studio servers", () => {
      expect(COMPASS_MODES).toEqual(["dev-bench", "solo", "full-studio"]);
      expect(COMPASS_EMBEDDERS).toEqual([
        "ollama",
        "npu",
        "openai-compatible",
        "hash",
      ]);
      expect(COMPASS_CLIENTS).toEqual([
        "claude",
        "antigravity",
        "cursor",
        "vscode",
      ]);
      expect(COMPASS_RUNNERS).toEqual(["npx", "uvx", "python", "docker"]);
      expect(POLYGLOT_PROVIDERS).toEqual(["ollama", "colab"]);
      expect(STUDIO_SERVER_IDS).toEqual([
        "polyglot",
        "intern",
        "knowledge",
        "storyboard",
        "world",
        "voice",
        "humor",
        "jam",
      ]);
      expect(buildCompassConfig).toBe(buildPolyglotCompassConfig);
      expect(buildCompassClientConfig).toBe(buildPolyglotCompassClientConfig);
    });

    it("carries rich polyglot routing keywords and default stdio launcher", () => {
      const requiredKeywords = [
        "translate",
        "translation",
        "i18n",
        "l10n",
        "polyglot",
        "readme",
        "markdown",
        "translategemma",
        "languages",
        "locale",
        "glossary",
        "pins",
        "cache",
      ];
      for (const kw of requiredKeywords) {
        expect(POLYGLOT_COMPASS_KEYWORDS).toContain(kw);
      }
      expect(POLYGLOT_COMPASS_BACKEND.type).toBe("stdio");
      expect(POLYGLOT_COMPASS_BACKEND.command).toBe("npx");
      expect(POLYGLOT_COMPASS_BACKEND.args).toEqual([
        "-y",
        "@mcptoolshop/polyglot-mcp",
      ]);
      expect(POLYGLOT_COMPASS_BACKEND.category).toBe("translation");
      expect(POLYGLOT_COMPASS_BACKEND.default_timeout).toBe(180);
    });
  });

  describe("buildPolyglotCompassConfig presets and server selection", () => {
    it("defaults to dev-bench mode (polyglot, intern, knowledge) and ollama embedder", () => {
      const cfg = buildPolyglotCompassConfig();
      expect(Object.keys(cfg.backends)).toEqual([
        "polyglot",
        "intern",
        "knowledge",
      ]);
      expect(cfg.embedding_provider).toBe("ollama");
      expect(cfg.ollama_url).toBe("http://localhost:11434");
      expect(cfg.embedding_model).toBe("nomic-embed-text");
      expect(cfg.default_top_k).toBe(6);
      expect(cfg.min_confidence).toBe(0.25);
      expect(cfg.hybrid_search).toBe(true);
      expect(cfg.progressive_disclosure).toBe(true);
      expect(cfg.compass_inline_schemas_top_n).toBe(2);
      expect(cfg.auto_sync).toBe(true);
    });

    it("builds solo mode with only polyglot", () => {
      const cfg = buildPolyglotCompassConfig({ mode: "solo" });
      expect(Object.keys(cfg.backends)).toEqual(["polyglot"]);
      expect(cfg.backends.polyglot.command).toBe("npx");
      expect(cfg.backends.polyglot.args).toEqual([
        "-y",
        "@mcptoolshop/polyglot-mcp",
      ]);
    });

    it("builds full-studio mode with exact verified studio backend commands and args", () => {
      const cfg = buildPolyglotCompassConfig({ mode: "full-studio" });
      expect(Object.keys(cfg.backends)).toEqual([
        "polyglot",
        "intern",
        "knowledge",
        "storyboard",
        "world",
        "voice",
        "humor",
        "jam",
      ]);
      expect(cfg.backends.polyglot.args).toEqual([
        "-y",
        "@mcptoolshop/polyglot-mcp",
      ]);
      expect(cfg.backends.intern.args).toEqual(["-y", "ollama-intern-mcp"]);
      expect(cfg.backends.knowledge.args).toEqual([
        "-y",
        "-p",
        "@mcptoolshop/repo-knowledge",
        "rk",
        "mcp",
      ]);
      expect(cfg.backends.storyboard.args).toEqual(["-y", "@storyboard-os/mcp"]);
      expect(cfg.backends.world.args).toEqual(["-y", "@world-forge/mcp"]);
      expect(cfg.backends.voice.args).toEqual([
        "-y",
        "@mcptoolshop/voice-soundboard-mcp",
      ]);
      expect(cfg.backends.humor.args).toEqual([
        "-y",
        "@mcptoolshop/sensor-humor",
      ]);
      expect(cfg.backends.jam.args).toEqual([
        "-y",
        "-p",
        "@mcptoolshop/ai-jam-sessions",
        "ai-jam-sessions-mcp",
      ]);
    });

    it("supports explicit --servers subset with trimming and deduplication", () => {
      const cfg = buildPolyglotCompassConfig({
        mode: "solo",
        servers: [" polyglot ", "", "jam", "polyglot", " world "],
      });
      expect(Object.keys(cfg.backends)).toEqual(["polyglot", "jam", "world"]);
    });

    it("supports --local and --local-server-path for local polyglot development", () => {
      const defaultLocal = buildPolyglotCompassConfig({
        mode: "solo",
        local: true,
      });
      expect(defaultLocal.backends.polyglot.command).toBe("node");
      expect(defaultLocal.backends.polyglot.args).toEqual([
        resolvePath("dist", "index.js"),
      ]);

      const customLocal = buildPolyglotCompassConfig({
        mode: "solo",
        localServerPath: "/custom/build/index.js",
      });
      expect(customLocal.backends.polyglot.command).toBe("node");
      expect(customLocal.backends.polyglot.args).toEqual([
        "/custom/build/index.js",
      ]);
    });

    it("forwards provider, model, colabGpu, and ollamaHost into backends.polyglot.env", () => {
      const cfg = buildPolyglotCompassConfig({
        mode: "dev-bench",
        provider: "colab",
        model: " translategemma:12b ",
        colabGpu: " L4,T4 ",
        ollamaHost: " http://127.0.0.1:11434 ",
      });
      expect(cfg.backends.polyglot.env).toEqual({
        POLYGLOT_PROVIDER: "colab",
        POLYGLOT_MODEL: "translategemma:12b",
        POLYGLOT_COLAB_GPU: "L4,T4",
        OLLAMA_HOST: "http://127.0.0.1:11434",
      });
      expect(cfg.backends.intern.env).toEqual({});

      const ollamaProvider = buildPolyglotCompassConfig({
        mode: "solo",
        provider: "ollama",
        model: "   ",
        colabGpu: "",
        ollamaHost: "  ",
      });
      expect(ollamaProvider.backends.polyglot.env).toEqual({
        POLYGLOT_PROVIDER: "ollama",
      });
    });
  });

  describe("embedding provider configurations", () => {
    it("configures Intel AI Boost NPU embedder on 127.0.0.1:11491 with bge-base-en-v1.5 and empty prefixes", () => {
      const cfg = buildPolyglotCompassConfig({ embedder: "npu" });
      expect(cfg.embedding_provider).toBe("ollama");
      expect(cfg.ollama_url).toBe("http://127.0.0.1:11491");
      expect(cfg.embedding_model).toBe("bge-base-en-v1.5");
      expect(cfg.embedding_query_prefix).toBe("");
      expect(cfg.embedding_document_prefix).toBe("");
    });

    it("configures openai-compatible embedder with embedding_base_url", () => {
      const cfg = buildPolyglotCompassConfig({
        embedder: "openai-compatible",
      });
      expect(cfg.embedding_provider).toBe("openai-compatible");
      expect(cfg.embedding_base_url).toBe("http://127.0.0.1:1234");
      expect(cfg.embedding_model).toBe("text-embedding-3-small");
      expect(cfg.ollama_url).toBeUndefined();
    });

    it("configures zero-GPU deterministic hash embedder", () => {
      const cfg = buildPolyglotCompassConfig({ embedder: "hash" });
      expect(cfg.embedding_provider).toBe("hash");
      expect(cfg.ollama_url).toBeUndefined();
      expect(cfg.embedding_base_url).toBeUndefined();
      expect(cfg.embedding_model).toBeUndefined();
    });

    it("respects embedUrl, embedModel, and inlineSchemasTopN overrides", () => {
      const ollamaCustom = buildPolyglotCompassConfig({
        embedder: "ollama",
        embedUrl: "http://127.0.0.1:22434",
        embedModel: "mxbai-embed-large",
        inlineSchemasTopN: 0,
      });
      expect(ollamaCustom.ollama_url).toBe("http://127.0.0.1:22434");
      expect(ollamaCustom.embedding_model).toBe("mxbai-embed-large");
      expect(ollamaCustom.compass_inline_schemas_top_n).toBe(0);

      const npuCustom = buildPolyglotCompassConfig({
        embedder: "npu",
        embedUrl: "http://127.0.0.1:11499",
        embedModel: "bge-small-en-v1.5",
        inlineSchemasTopN: 10,
      });
      expect(npuCustom.ollama_url).toBe("http://127.0.0.1:11499");
      expect(npuCustom.embedding_model).toBe("bge-small-en-v1.5");
      expect(npuCustom.compass_inline_schemas_top_n).toBe(10);

      const oaiCustom = buildPolyglotCompassConfig({
        embedder: "openai-compatible",
        embedUrl: "http://127.0.0.1:8080/v1",
        embedModel: "custom-embed",
      });
      expect(oaiCustom.embedding_base_url).toBe("http://127.0.0.1:8080/v1");
      expect(oaiCustom.embedding_model).toBe("custom-embed");
    });

    it("rejects invalid mode, embedder, provider, inlineSchemasTopN, and servers", () => {
      expect(() =>
        buildPolyglotCompassConfig({ mode: "bogus" as CompassMode }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ embedder: "bogus" as CompassEmbedder }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({
          provider: "bogus" as PolyglotCompassProvider,
        }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ inlineSchemasTopN: -1 }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ inlineSchemasTopN: 11 }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ inlineSchemasTopN: 2.5 }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ servers: ["  ", ""] }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassConfig({ servers: ["polyglot", "unknown-srv"] }),
      ).toThrow(CompassOptionError);
    });
  });

  describe("buildPolyglotCompassClientConfig", () => {
    it("emits mcpServers for claude, antigravity, and cursor, and mcp.servers for vscode", () => {
      for (const client of ["claude", "antigravity", "cursor"] as const) {
        const snippet = buildPolyglotCompassClientConfig({ client }) as {
          mcpServers: Record<string, Record<string, unknown>>;
        };
        expect(snippet.mcpServers["tool-compass"]).toEqual({
          command: "npx",
          args: ["-y", "@mcptoolshop/tool-compass", "serve"],
          env: { TOOL_COMPASS_CONFIG: "./compass_config.json" },
        });
      }

      const vscode = buildPolyglotCompassClientConfig({
        client: "vscode",
        configPath: " /opt/compass/config.json ",
        serverName: " studio-compass ",
      }) as {
        mcp: { servers: Record<string, Record<string, unknown>> };
      };
      expect(vscode.mcp.servers["studio-compass"]).toEqual({
        command: "npx",
        args: ["-y", "@mcptoolshop/tool-compass", "serve"],
        env: { TOOL_COMPASS_CONFIG: "/opt/compass/config.json" },
      });
    });

    it("supports uvx, python, and docker runners and blank fallbacks", () => {
      const uvx = buildPolyglotCompassClientConfig({
        runner: "uvx",
        configPath: "   ",
        serverName: "   ",
      }) as { mcpServers: Record<string, unknown> };
      expect(uvx.mcpServers["tool-compass"]).toEqual({
        command: "uvx",
        args: ["tool-compass", "serve"],
        env: { TOOL_COMPASS_CONFIG: "./compass_config.json" },
      });

      const py = buildPolyglotCompassClientConfig({
        runner: "python",
        configPath: "./my_compass.json",
      }) as { mcpServers: Record<string, unknown> };
      expect(py.mcpServers["tool-compass"]).toEqual({
        command: "tool-compass",
        args: ["serve"],
        env: { TOOL_COMPASS_CONFIG: "./my_compass.json" },
      });

      const docker = buildPolyglotCompassClientConfig({
        runner: "docker",
        configPath: "/workspace/compass_config.json",
      }) as { mcpServers: Record<string, unknown> };
      expect(docker.mcpServers["tool-compass"]).toEqual({
        command: "docker",
        args: [
          "run",
          "--rm",
          "-i",
          "-v",
          "/workspace/compass_config.json:/app/compass_config.json:ro",
          "-e",
          "TOOL_COMPASS_CONFIG=/app/compass_config.json",
          "ghcr.io/mcp-tool-shop-org/tool-compass:gateway",
        ],
      });
    });

    it("rejects unknown client or runner", () => {
      expect(() =>
        buildPolyglotCompassClientConfig({ client: "emacs" as CompassClient }),
      ).toThrow(CompassOptionError);
      expect(() =>
        buildPolyglotCompassClientConfig({ runner: "bunx" as CompassRunner }),
      ).toThrow(CompassOptionError);
    });
  });

  describe("runCompassCliArgs CLI parser", () => {
    it("handles --help and -h cleanly", () => {
      expect(runCompassCliArgs(["--help"])).toEqual({
        action: "help",
        message: COMPASS_HELP_TEXT,
        exitCode: 0,
      });
      expect(runCompassCliArgs(["-h"]).exitCode).toBe(0);
    });

    it("parses all gateway config CLI flags end-to-end", () => {
      const res = runCompassCliArgs([
        "",
        "--mode",
        "dev-bench",
        "--servers",
        "polyglot,intern",
        "--embedder",
        "npu",
        "--embed-url",
        "http://127.0.0.1:11491",
        "--embed-model",
        "bge-base-en-v1.5",
        "--inline-schemas",
        "3",
        "--provider",
        "colab",
        "--model",
        "translategemma:12b",
        "--colab-gpu",
        "T4,L4",
        "--ollama-host",
        "http://127.0.0.1:11434",
        "--local",
        "--local-server-path",
        "/tmp/polyglot/index.js",
      ]);
      expect(res.action).toBe("compass");
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.message);
      expect(Object.keys(parsed.backends)).toEqual(["polyglot", "intern"]);
      expect(parsed.compass_inline_schemas_top_n).toBe(3);
      expect(parsed.backends.polyglot.command).toBe("node");
      expect(parsed.backends.polyglot.args).toEqual(["/tmp/polyglot/index.js"]);
      expect(parsed.backends.polyglot.env).toEqual({
        POLYGLOT_PROVIDER: "colab",
        POLYGLOT_MODEL: "translategemma:12b",
        POLYGLOT_COLAB_GPU: "T4,L4",
        OLLAMA_HOST: "http://127.0.0.1:11434",
      });
    });

    it("parses all client snippet CLI flags end-to-end", () => {
      const res = runCompassCliArgs([
        "--client",
        "vscode",
        "--runner",
        "uvx",
        "--config-path",
        "./studio-compass.json",
        "--server-name",
        "polyglot-gateway",
      ]);
      expect(res.action).toBe("compass");
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.message);
      expect(parsed).toEqual({
        mcp: {
          servers: {
            "polyglot-gateway": {
              command: "uvx",
              args: ["tool-compass", "serve"],
              env: { TOOL_COMPASS_CONFIG: "./studio-compass.json" },
            },
          },
        },
      });
    });

    it("returns exitCode 1 and structured message on missing or invalid CLI arguments", () => {
      const badCases = [
        ["--mode"],
        ["--mode", "--local"],
        ["--inline-schemas", "not-an-int"],
        ["--inline-schemas", "99"],
        ["--unknown-flag"],
        ["--provider", "aws"],
      ];
      for (const argv of badCases) {
        const res = runCompassCliArgs(argv);
        expect(res.action).toBe("error");
        expect(res.exitCode).toBe(1);
        expect(res.message).toMatch(/^polyglot-mcp:/);
      }
    });
  });

  describe("shipped CLI entrypoint (dist/index.js compass)", () => {
    it("prints valid gateway JSON on stdout with exit 0", () => {
      const run = spawnSync(
        process.execPath,
        [
          cliEntry,
          "compass",
          "--mode",
          "solo",
          "--embedder",
          "hash",
          "--provider",
          "colab",
        ],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
      );
      expect(run.status).toBe(0);
      expect(run.stderr).toBe("");
      const parsed = JSON.parse(run.stdout);
      expect(parsed.embedding_provider).toBe("hash");
      expect(Object.keys(parsed.backends)).toEqual(["polyglot"]);
      expect(parsed.backends.polyglot.env.POLYGLOT_PROVIDER).toBe("colab");
    });

    it("prints help on stdout with exit 0 and invalid flag error on stderr with exit 1", () => {
      const helpRun = spawnSync(
        process.execPath,
        [cliEntry, "compass", "--help"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
      );
      expect(helpRun.status).toBe(0);
      expect(helpRun.stdout).toContain("polyglot-mcp compass [options]");

      const errRun = spawnSync(
        process.execPath,
        [cliEntry, "compass", "--bad-flag"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
      );
      expect(errRun.status).toBe(1);
      expect(errRun.stderr).toContain("unknown compass flag(s): --bad-flag");
    });
  });
});
