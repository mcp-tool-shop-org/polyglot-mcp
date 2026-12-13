/**
 * Tool Compass (v2.6+) progressive semantic MCP gateway & client snippet builders
 * for `@mcptoolshop/polyglot-mcp`.
 *
 * Why this exists:
 *   - Pairing `polyglot-mcp` (6 translation tools) with `ollama-intern-mcp`
 *     (44 tools), `repo-knowledge` (30 tools), or creative studio servers loads
 *     dozens of tool schemas upfront on every turn.
 *   - Routing through `@mcptoolshop/tool-compass` (`v2.6.0+`) collapses all
 *     configured backends into a compact progressive gateway with 2-hop schema
 *     inlining and optional Intel AI Boost NPU embeddings (`--embedder npu` on
 *     `127.0.0.1:11491`), keeping GPU VRAM dedicated to `translategemma:27b` / `12b`.
 *
 * Pure in-memory module:
 *   - Zero network egress, zero filesystem writes, zero added MCP tools
 *     (the 6-tool MCP surface and behavior-accurate annotations stay intact).
 *   - Exact wire parity with `tool-compass` v2.6.0 (`CompassConfig.from_dict`,
 *     `embedding_provider`, `default_timeout`, `TOOL_COMPASS_CONFIG`, and
 *     `tool-compass serve`).
 */

import { resolve as resolvePath } from "node:path";

export const COMPASS_MODES = ["dev-bench", "solo", "full-studio"] as const;
export type CompassMode = (typeof COMPASS_MODES)[number];

export const COMPASS_EMBEDDERS = [
  "ollama",
  "npu",
  "openai-compatible",
  "hash",
] as const;
export type CompassEmbedder = (typeof COMPASS_EMBEDDERS)[number];

export const COMPASS_CLIENTS = [
  "claude",
  "antigravity",
  "cursor",
  "vscode",
] as const;
export type CompassClient = (typeof COMPASS_CLIENTS)[number];

export const COMPASS_RUNNERS = ["npx", "uvx", "python", "docker"] as const;
export type CompassRunner = (typeof COMPASS_RUNNERS)[number];

export const POLYGLOT_PROVIDERS = ["ollama", "colab"] as const;
export type PolyglotCompassProvider = (typeof POLYGLOT_PROVIDERS)[number];

export const STUDIO_SERVER_IDS = [
  "polyglot",
  "intern",
  "knowledge",
  "storyboard",
  "world",
  "voice",
  "humor",
  "jam",
] as const;
export type StudioServerId = (typeof STUDIO_SERVER_IDS)[number];

/**
 * Curated intent and domain keywords covering all 6 `polyglot-mcp` tools
 * (`translate`, `translate_markdown`, `translate_all`, `translate_readme`,
 * `list_languages`, `check_status`), protected spans, pins, caching, and
 * Ollama/Colab TranslateGemma execution.
 */
export const POLYGLOT_COMPASS_KEYWORDS: readonly string[] = Object.freeze([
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
  "survival",
  "protected-terms",
  "localization",
]);

export interface CompassStdioBackend {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly default_timeout: number;
  readonly description: string;
  readonly category: string;
  readonly keywords: readonly string[];
}

export interface CompassGatewayConfig {
  readonly embedding_provider: "ollama" | "openai-compatible" | "hash";
  readonly ollama_url?: string;
  readonly embedding_base_url?: string;
  readonly embedding_model?: string;
  readonly embedding_query_prefix?: string;
  readonly embedding_document_prefix?: string;
  readonly default_top_k: number;
  readonly min_confidence: number;
  readonly hybrid_search: boolean;
  readonly progressive_disclosure: boolean;
  readonly compass_inline_schemas_top_n: number;
  readonly auto_sync: boolean;
  readonly backends: Readonly<Record<string, CompassStdioBackend>>;
}

export interface BuildPolyglotCompassConfigOptions {
  /** `dev-bench` (polyglot + intern + knowledge), `solo` (polyglot only), or `full-studio` (all 8). Default: `dev-bench`. */
  readonly mode?: CompassMode;
  /** Optional explicit server subset (`polyglot`, `intern`, `knowledge`, `storyboard`, `world`, `voice`, `humor`, `jam`). Overrides `mode` when provided. */
  readonly servers?: readonly string[];
  /** Embedding backend (`ollama`, `npu` on `127.0.0.1:11491`, `openai-compatible`, or `hash`). Default: `ollama`. */
  readonly embedder?: CompassEmbedder;
  /** Optional custom embedding endpoint URL. */
  readonly embedUrl?: string;
  /** Optional custom embedding model identifier. */
  readonly embedModel?: string;
  /** Top-N `compass()` matches that inline full JSON schemas automatically (`0..10`). Default: `2`. */
  readonly inlineSchemasTopN?: number;
  /** Optional `POLYGLOT_PROVIDER` (`ollama` | `colab`) injected into `backends.polyglot.env`. */
  readonly provider?: PolyglotCompassProvider;
  /** Optional `POLYGLOT_MODEL` (e.g. `translategemma:27b` or `translategemma:12b`) injected into `backends.polyglot.env`. */
  readonly model?: string;
  /** Optional `POLYGLOT_COLAB_GPU` spec (e.g. `T4`, `L4,T4`, `auto`) injected into `backends.polyglot.env`. */
  readonly colabGpu?: string;
  /** Optional `OLLAMA_HOST` override injected into `backends.polyglot.env`. */
  readonly ollamaHost?: string;
  /** Point `polyglot` backend at a local `dist/index.js` build instead of `npx -y @mcptoolshop/polyglot-mcp`. Default: `false`. */
  readonly local?: boolean;
  /** Explicit path to local `dist/index.js` when `local: true`. */
  readonly localServerPath?: string;
}

export interface BuildPolyglotCompassClientOptions {
  /** Target MCP client (`claude`, `antigravity`, `cursor`, or `vscode`). Default: `claude`. */
  readonly client?: CompassClient;
  /** Gateway launcher (`npx`, `uvx`, `python`, or `docker`). Default: `npx`. */
  readonly runner?: CompassRunner;
  /** Path to `compass_config.json` injected via `TOOL_COMPASS_CONFIG`. Default: `./compass_config.json`. */
  readonly configPath?: string;
  /** Server key registered in the client manifest. Default: `tool-compass`. */
  readonly serverName?: string;
}

export class CompassOptionError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "CompassOptionError";
  }
}

export const POLYGLOT_COMPASS_BACKEND: CompassStdioBackend = Object.freeze({
  type: "stdio",
  command: "npx",
  args: Object.freeze(["-y", "@mcptoolshop/polyglot-mcp"]),
  env: Object.freeze({}),
  default_timeout: 180.0,
  category: "translation",
  description:
    "Polyglot MCP (6 tools across 57 languages via TranslateGemma on local Ollama GPU or Google Colab Compute Units): text, Markdown, and 7-language README translation with inline code-span protection, protected terms, survival checks, segment caching, and pinned translations.",
  keywords: POLYGLOT_COMPASS_KEYWORDS,
});

function buildBackendCatalog(opts: {
  local: boolean;
  localServerPath?: string;
  provider?: PolyglotCompassProvider;
  model?: string;
  colabGpu?: string;
  ollamaHost?: string;
}): Record<StudioServerId, CompassStdioBackend> {
  const polyglotEnv: Record<string, string> = {};
  if (opts.provider) polyglotEnv.POLYGLOT_PROVIDER = opts.provider;
  if (opts.model && opts.model.trim().length > 0) {
    polyglotEnv.POLYGLOT_MODEL = opts.model.trim();
  }
  if (opts.colabGpu && opts.colabGpu.trim().length > 0) {
    polyglotEnv.POLYGLOT_COLAB_GPU = opts.colabGpu.trim();
  }
  if (opts.ollamaHost && opts.ollamaHost.trim().length > 0) {
    polyglotEnv.OLLAMA_HOST = opts.ollamaHost.trim();
  }

  const polyglotCommand = opts.local ? "node" : POLYGLOT_COMPASS_BACKEND.command;
  const polyglotArgs = opts.local
    ? [opts.localServerPath ?? resolvePath("dist", "index.js")]
    : [...POLYGLOT_COMPASS_BACKEND.args];

  return {
    polyglot: {
      ...POLYGLOT_COMPASS_BACKEND,
      command: polyglotCommand,
      args: polyglotArgs,
      env: polyglotEnv,
      keywords: [...POLYGLOT_COMPASS_KEYWORDS],
    },
    intern: {
      type: "stdio",
      command: "npx",
      args: ["-y", "ollama-intern-mcp"],
      env: {},
      default_timeout: 120.0,
      category: "analysis",
      description:
        "Ollama Intern (44 job-shaped local-LLM tools across instant/workhorse/deep/embed tiers + optional Colab Compute Units): log triage, incident/change/repo briefs & durable packs, hybrid lexical+vector corpus RAG, code review & citations, multi-file refactor plans, cross-family claim verification, batch proof checks, and NDJSON economics.",
      keywords: [
        "ollama",
        "intern",
        "local-llm",
        "hermes",
        "qwen3",
        "delegate",
        "bulk-analysis",
        "summarize",
        "triage-logs",
        "incident-pack",
        "change-pack",
        "repo-pack",
        "rag",
        "code-review",
      ],
    },
    knowledge: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/repo-knowledge", "rk", "mcp"],
      env: {},
      default_timeout: 30.0,
      category: "search",
      description:
        "Repo Knowledge (30 tools): SQLite + FTS5 relational repository knowledge base, thesis & architecture notes, 80-control security/quality audit evidence, and dogfood intelligence.",
      keywords: [
        "repo",
        "knowledge",
        "fts5",
        "audit",
        "architecture",
        "posture",
        "findings",
        "dogfood",
        "inventory",
      ],
    },
    storyboard: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@storyboard-os/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Storyboard OS (9 C3-safe tools across RPG, Marketing, Cinematic, and Screenplay verticals): inspect, validate, signals, structural diff, 12 Gold templates, C4 Handoff export, Post-C4 compilers, and contrastive patch proposals.",
      keywords: [
        "storyboard",
        "narrative",
        "quest",
        "screenplay",
        "cinematic",
        "marketing",
        "fountain",
        "fdx",
        "handoff",
        "patch",
      ],
    },
    world: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@world-forge/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "World Forge (7 pure in-memory tools): 2D/2.5D RPG world scaffolding, 89-rule schema validation, export readiness inspection, Unreal pack migration/diffing, and deterministic AI RPG Engine, Godot 4, and UE5 compilation.",
      keywords: [
        "world",
        "world-forge",
        "worldbuilding",
        "rpg",
        "dungeon",
        "godot",
        "unreal",
        "ai-rpg-engine",
        "map",
        "spawn",
      ],
    },
    voice: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/voice-soundboard-mcp"],
      env: {},
      default_timeout: 30.0,
      category: "voice",
      description:
        "Voice Soundboard: low-latency neural TTS table-reads, dialogue synthesis, expressive presets, and -18 LUFS loudness-normalized voice playback.",
      keywords: [
        "tts",
        "voice",
        "speech",
        "speak",
        "dialogue",
        "soundboard",
        "prosody",
        "narrate",
      ],
    },
    humor: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/sensor-humor"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Sensor Humor: character-first writers-room sidekick reactions, punch-up lines, mood direction, and utterance-adaptive voice prosody cues.",
      keywords: [
        "humor",
        "comedy",
        "joke",
        "roast",
        "sidekick",
        "improv",
        "banter",
        "writers-room",
      ],
    },
    jam: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/ai-jam-sessions", "ai-jam-sessions-mcp"],
      env: {},
      default_timeout: 60.0,
      category: "music",
      description:
        "AI Jam Sessions (56 tools): piano, guitar & vocal synthesis, 109 annotated MIDI songs, SVG piano rolls, CQT PNG spectrograms, and BS.1770-4 LUFS audio QA.",
      keywords: [
        "music",
        "piano",
        "guitar",
        "midi",
        "soundtrack",
        "cue",
        "spectrogram",
        "lufs",
        "singing",
      ],
    },
  };
}

/**
 * Build a `tool-compass` v2.6+ gateway configuration object matching `CompassConfig.from_dict()`.
 */
export function buildPolyglotCompassConfig(
  options: BuildPolyglotCompassConfigOptions = {},
): CompassGatewayConfig {
  const mode = options.mode ?? "dev-bench";
  if (!(COMPASS_MODES as readonly string[]).includes(mode)) {
    throw new CompassOptionError(
      `Unknown compass --mode "${String(mode)}". Supported: ${COMPASS_MODES.join(", ")}.`,
    );
  }

  const embedder = options.embedder ?? "ollama";
  if (!(COMPASS_EMBEDDERS as readonly string[]).includes(embedder)) {
    throw new CompassOptionError(
      `Unknown compass --embedder "${String(embedder)}". Supported: ${COMPASS_EMBEDDERS.join(", ")}.`,
    );
  }

  if (
    options.provider !== undefined &&
    !(POLYGLOT_PROVIDERS as readonly string[]).includes(options.provider)
  ) {
    throw new CompassOptionError(
      `Unknown --provider "${String(options.provider)}". Supported: ${POLYGLOT_PROVIDERS.join(", ")}.`,
    );
  }

  const inlineSchemasTopN = options.inlineSchemasTopN ?? 2;
  if (
    !Number.isInteger(inlineSchemasTopN) ||
    inlineSchemasTopN < 0 ||
    inlineSchemasTopN > 10
  ) {
    throw new CompassOptionError(
      `Invalid --inline-schemas "${String(inlineSchemasTopN)}". Expected an integer between 0 and 10.`,
    );
  }

  let selectedIds: StudioServerId[];
  if (options.servers !== undefined) {
    const cleaned = options.servers.map((s) => s.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new CompassOptionError(
        `--servers must list at least one server ID. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
      );
    }
    selectedIds = [];
    for (const raw of cleaned) {
      if (!(STUDIO_SERVER_IDS as readonly string[]).includes(raw)) {
        throw new CompassOptionError(
          `Unknown studio server "${raw}" in --servers. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
        );
      }
      const typed = raw as StudioServerId;
      if (!selectedIds.includes(typed)) {
        selectedIds.push(typed);
      }
    }
  } else if (mode === "solo") {
    selectedIds = ["polyglot"];
  } else if (mode === "dev-bench") {
    selectedIds = ["polyglot", "intern", "knowledge"];
  } else {
    selectedIds = [...STUDIO_SERVER_IDS];
  }

  const catalog = buildBackendCatalog({
    local: Boolean(options.local) || Boolean(options.localServerPath),
    localServerPath: options.localServerPath,
    provider: options.provider,
    model: options.model,
    colabGpu: options.colabGpu,
    ollamaHost: options.ollamaHost,
  });

  const backends: Record<string, CompassStdioBackend> = {};
  for (const id of selectedIds) {
    backends[id] = catalog[id];
  }

  const base = {
    default_top_k: 6,
    min_confidence: 0.25,
    hybrid_search: true,
    progressive_disclosure: true,
    compass_inline_schemas_top_n: inlineSchemasTopN,
    auto_sync: true,
    backends,
  };

  if (embedder === "ollama") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://localhost:11434",
      embedding_model: options.embedModel ?? "nomic-embed-text",
      ...base,
    };
  }

  if (embedder === "npu") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://127.0.0.1:11491",
      embedding_model: options.embedModel ?? "bge-base-en-v1.5",
      embedding_query_prefix: "",
      embedding_document_prefix: "",
      ...base,
    };
  }

  if (embedder === "openai-compatible") {
    return {
      embedding_provider: "openai-compatible",
      embedding_base_url: options.embedUrl ?? "http://127.0.0.1:1234",
      embedding_model: options.embedModel ?? "text-embedding-3-small",
      ...base,
    };
  }

  return {
    embedding_provider: "hash",
    ...base,
  };
}

/** Alias for `buildPolyglotCompassConfig`. */
export const buildCompassConfig = buildPolyglotCompassConfig;

/**
 * Build an MCP client configuration snippet (`mcpServers` or VS Code `mcp.servers`)
 * launching `tool-compass serve` with `TOOL_COMPASS_CONFIG`.
 */
export function buildPolyglotCompassClientConfig(
  options: BuildPolyglotCompassClientOptions = {},
): Record<string, unknown> {
  const client = options.client ?? "claude";
  if (!(COMPASS_CLIENTS as readonly string[]).includes(client)) {
    throw new CompassOptionError(
      `Unknown --client "${String(client)}". Supported: ${COMPASS_CLIENTS.join(", ")}.`,
    );
  }

  const runner = options.runner ?? "npx";
  if (!(COMPASS_RUNNERS as readonly string[]).includes(runner)) {
    throw new CompassOptionError(
      `Unknown --runner "${String(runner)}". Supported: ${COMPASS_RUNNERS.join(", ")}.`,
    );
  }

  const configPath =
    options.configPath && options.configPath.trim().length > 0
      ? options.configPath.trim()
      : "./compass_config.json";
  const serverName =
    options.serverName && options.serverName.trim().length > 0
      ? options.serverName.trim()
      : "tool-compass";

  let serverEntry: Record<string, unknown>;
  if (runner === "npx") {
    serverEntry = {
      command: "npx",
      args: ["-y", "@mcptoolshop/tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "uvx") {
    serverEntry = {
      command: "uvx",
      args: ["tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "python") {
    serverEntry = {
      command: "tool-compass",
      args: ["serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else {
    serverEntry = {
      command: "docker",
      args: [
        "run",
        "--rm",
        "-i",
        "-v",
        `${configPath}:/app/compass_config.json:ro`,
        "-e",
        "TOOL_COMPASS_CONFIG=/app/compass_config.json",
        "ghcr.io/mcp-tool-shop-org/tool-compass:gateway",
      ],
    };
  }

  const serversBlock = { [serverName]: serverEntry };
  if (client === "vscode") {
    return { mcp: { servers: serversBlock } };
  }
  return { mcpServers: serversBlock };
}

/** Alias for `buildPolyglotCompassClientConfig`. */
export const buildCompassClientConfig = buildPolyglotCompassClientConfig;

export const COMPASS_HELP_TEXT = `Usage:
  polyglot-mcp compass [options]

Emit a Tool Compass (v2.6+) progressive MCP gateway manifest (or MCP client
snippet when --client is set) to stdout (printed, never written).

Options:
  --mode <dev-bench|solo|full-studio>                  Preset bundle (default: dev-bench)
  --servers <id1,id2,...>                              Explicit subset (${STUDIO_SERVER_IDS.join(", ")})
  --embedder <ollama|npu|openai-compatible|hash>       Embedding backend (default: ollama; npu uses 127.0.0.1:11491)
  --embed-url <url>                                    Override embedding endpoint URL
  --embed-model <model>                                Override embedding model name
  --inline-schemas <0..10>                             Top-N matches with inlined schemas (default: 2)
  --provider <ollama|colab>                            Set POLYGLOT_PROVIDER on polyglot backend
  --model <model>                                      Set POLYGLOT_MODEL on polyglot backend
  --colab-gpu <spec>                                   Set POLYGLOT_COLAB_GPU on polyglot backend
  --ollama-host <url>                                  Set OLLAMA_HOST on polyglot backend
  --local                                              Point polyglot backend at local dist/index.js
  --local-server-path <path>                           Explicit path to local index.js (implies --local)
  --client <claude|antigravity|cursor|vscode>          Emit MCP client snippet instead of gateway config
  --runner <npx|uvx|python|docker>                     Tool Compass launcher for --client (default: npx)
  --config-path <path>                                 TOOL_COMPASS_CONFIG path for --client (default: ./compass_config.json)
  --server-name <name>                                 Server key for --client (default: tool-compass)
  -h, --help                                           Show this help text and exit 0`;

/**
 * Parse `polyglot-mcp compass ...` flags and return `{ action, message, exitCode }`
 * without touching disk, network, or `process.exit`.
 */
export function runCompassCliArgs(argv: readonly string[]): {
  action: "compass" | "help" | "error";
  message: string;
  exitCode: number;
} {
  let mode: CompassMode | undefined;
  let servers: string[] | undefined;
  let embedder: CompassEmbedder | undefined;
  let embedUrl: string | undefined;
  let embedModel: string | undefined;
  let inlineSchemasTopN: number | undefined;
  let provider: PolyglotCompassProvider | undefined;
  let model: string | undefined;
  let colabGpu: string | undefined;
  let ollamaHost: string | undefined;
  let local = false;
  let localServerPath: string | undefined;
  let client: CompassClient | undefined;
  let runner: CompassRunner | undefined;
  let configPath: string | undefined;
  let serverName: string | undefined;

  const takeValue = (flag: string, index: number): string => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new CompassOptionError(`Missing value for ${flag}.`);
    }
    return next;
  };

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (!arg) continue;
      if (arg === "--help" || arg === "-h") {
        return { action: "help", message: COMPASS_HELP_TEXT, exitCode: 0 };
      }
      if (arg === "--local") {
        local = true;
      } else if (arg === "--local-server-path") {
        localServerPath = takeValue(arg, i);
        local = true;
        i += 1;
      } else if (arg === "--mode") {
        mode = takeValue(arg, i) as CompassMode;
        i += 1;
      } else if (arg === "--servers") {
        servers = takeValue(arg, i).split(",");
        i += 1;
      } else if (arg === "--embedder") {
        embedder = takeValue(arg, i) as CompassEmbedder;
        i += 1;
      } else if (arg === "--embed-url") {
        embedUrl = takeValue(arg, i);
        i += 1;
      } else if (arg === "--embed-model") {
        embedModel = takeValue(arg, i);
        i += 1;
      } else if (arg === "--inline-schemas") {
        const raw = takeValue(arg, i);
        i += 1;
        if (!/^-?\d+$/.test(raw.trim())) {
          throw new CompassOptionError(
            `Invalid --inline-schemas "${raw}". Expected an integer between 0 and 10.`,
          );
        }
        inlineSchemasTopN = Number.parseInt(raw.trim(), 10);
      } else if (arg === "--provider") {
        provider = takeValue(arg, i) as PolyglotCompassProvider;
        i += 1;
      } else if (arg === "--model") {
        model = takeValue(arg, i);
        i += 1;
      } else if (arg === "--colab-gpu") {
        colabGpu = takeValue(arg, i);
        i += 1;
      } else if (arg === "--ollama-host") {
        ollamaHost = takeValue(arg, i);
        i += 1;
      } else if (arg === "--client") {
        client = takeValue(arg, i) as CompassClient;
        i += 1;
      } else if (arg === "--runner") {
        runner = takeValue(arg, i) as CompassRunner;
        i += 1;
      } else if (arg === "--config-path") {
        configPath = takeValue(arg, i);
        i += 1;
      } else if (arg === "--server-name") {
        serverName = takeValue(arg, i);
        i += 1;
      } else {
        throw new CompassOptionError(
          `unknown compass flag(s): ${arg}. Run "polyglot-mcp compass --help" for usage.`,
        );
      }
    }

    const gatewayConfig = buildPolyglotCompassConfig({
      mode,
      servers,
      embedder,
      embedUrl,
      embedModel,
      inlineSchemasTopN,
      provider,
      model,
      colabGpu,
      ollamaHost,
      local,
      localServerPath,
    });

    const payload = client
      ? buildPolyglotCompassClientConfig({
          client,
          runner,
          configPath,
          serverName,
        })
      : gatewayConfig;

    return {
      action: "compass",
      message: JSON.stringify(payload, null, 2),
      exitCode: 0,
    };
  } catch (err) {
    if (err instanceof CompassOptionError) {
      return {
        action: "error",
        message: `polyglot-mcp: ${err.message}`,
        exitCode: err.exitCode,
      };
    }
    throw err;
  }
}
