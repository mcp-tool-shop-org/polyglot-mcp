/**
 * Tests for MCP tool handlers defined in index.ts.
 *
 * We mock the core modules (translate, translateMarkdown, ollama)
 * and test that the MCP wrappers properly format responses, surface
 * errors with isError: true, and pass options through.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────

// Mock translate module
vi.mock("./translate.js", () => ({
  translate: vi.fn(),
}));

// Mock translateMarkdown module
vi.mock("./translateMarkdown.js", () => ({
  translateMarkdown: vi.fn(),
}));

// Mock translateAll module
vi.mock("./translateAll.js", () => ({
  translateAll: vi.fn(),
  TRANSLATE_ALL_LANGUAGES: [
    { code: "ja", name: "Japanese", label: "日本語" },
    { code: "es", name: "Spanish", label: "Español" },
    { code: "pt", name: "Portuguese", label: "Português (BR)", file: "pt-BR" },
  ],
}));

// Mock ollama module
vi.mock("./ollama.js", () => {
  const MockOllamaClient = vi.fn().mockImplementation(function() { return {
    ensureRunning: vi.fn().mockResolvedValue(true),
    listModels: vi.fn().mockResolvedValue([
      { name: "translategemma:12b", size: 8.1e9, digest: "abc" },
    ]),
  };});
  return { OllamaClient: MockOllamaClient };
});

import { translate } from "./translate.js";
import { translateMarkdown } from "./translateMarkdown.js";
import { OllamaClient } from "./ollama.js";
import { LANGUAGES } from "./languages.js";
import { PolyglotError } from "./errors.js";

// Real SDK pieces (deliberately NOT mocked) — used to replay the captured
// registrations through an actual tools/list round-trip.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// ── Helpers ──────────────────────────────────────────────────────

// We can't easily import the McpServer tool handlers directly.
// Instead, we capture the handlers registered via server.tool() by
// intercepting the McpServer constructor.
//
// Strategy: We mock @modelcontextprotocol/sdk to capture tool registrations,
// then call the handlers directly.

interface ToolRegistration {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

const registeredTools: ToolRegistration[] = [];

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => {
  return {
    McpServer: vi.fn().mockImplementation(function() { return {
      tool: (name: string, description: string, schema: unknown, annotations: unknown, handler: unknown) => {
        registeredTools.push({
          name,
          description,
          schema: schema as Record<string, unknown>,
          annotations: annotations as Record<string, unknown>,
          handler: handler as ToolRegistration["handler"],
        });
      },
      connect: vi.fn().mockResolvedValue(undefined),
    };}),
  };
});

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: vi.fn(),
}));

// ── Load index.ts (triggers tool registrations) ──────────────────

// Suppress the main() startup by mocking process.exit
const originalExit = process.exit;
beforeEach(() => {
  registeredTools.length = 0;
});

function getToolHandler(name: string): ToolRegistration["handler"] {
  // Re-import index.ts to populate registeredTools if needed
  const tool = registeredTools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool "${name}" not registered`);
  return tool.handler;
}

// ── Tests ────────────────────────────────────────────────────────

describe("MCP tool handlers", () => {
  // Load index module once (triggers tool registrations)
  beforeEach(async () => {
    registeredTools.length = 0;
    vi.resetModules();
    // Re-apply mocks since resetModules clears them
    vi.doMock("./translate.js", () => ({ translate: vi.fn(), DEFAULT_MODEL: "configured:1" }));
    vi.doMock("./translateReadme.js", () => ({ translateReadme: vi.fn() }));
    vi.doMock("./translateMarkdown.js", () => ({ translateMarkdown: vi.fn() }));
    vi.doMock("./translateAll.js", () => ({
      translateAll: vi.fn(),
      TRANSLATE_ALL_LANGUAGES: [
        { code: "ja", name: "Japanese", label: "日本語" },
        { code: "es", name: "Spanish", label: "Español" },
        { code: "pt", name: "Portuguese", label: "Português (BR)", file: "pt-BR" },
      ],
    }));
    vi.doMock("./ollama.js", () => ({
      OllamaClient: vi.fn().mockImplementation(function() { return {
        ensureRunning: vi.fn().mockResolvedValue(true),
        listModels: vi.fn().mockResolvedValue([
          { name: "translategemma:12b", size: 8.1e9, digest: "abc" },
        ]),
      };}),
    }));
    vi.doMock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
      McpServer: vi.fn().mockImplementation(function() { return {
        tool: (name: string, description: string, schema: unknown, annotations: unknown, handler: unknown) => {
          registeredTools.push({
            name,
            description,
            schema: schema as Record<string, unknown>,
            annotations: annotations as Record<string, unknown>,
            handler: handler as ToolRegistration["handler"],
          });
        },
        connect: vi.fn().mockResolvedValue(undefined),
      };}),
    }));
    vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: vi.fn(),
    }));
    await import("./index.js");
  });

  describe("tool registration", () => {
    it("registers exactly 6 tools", () => {
      expect(registeredTools.length).toBe(6);
    });

    it("registers translate, translate_markdown, translate_all, translate_readme, list_languages, check_status", () => {
      const names = registeredTools.map((t) => t.name);
      expect(names).toContain("translate");
      expect(names).toContain("translate_markdown");
      expect(names).toContain("translate_all");
      expect(names).toContain("translate_readme");
      expect(names).toContain("list_languages");
      expect(names).toContain("check_status");
    });
  });

  describe("tool annotation hints (tools/list)", () => {
    const HINTS = [
      "readOnlyHint",
      "destructiveHint",
      "idempotentHint",
      "openWorldHint",
    ] as const;

    // Behaviour-accurate expectations, derived from auditing each handler and
    // helper for disk writes / subprocesses / network (see the inline rationale
    // on each tool in index.ts). list_languages is the only pure read; every
    // other tool either spawns Ollama (subprocess) or writes files.
    const EXPECTED: Record<
      string,
      Record<(typeof HINTS)[number], boolean>
    > = {
      translate: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      list_languages: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      translate_markdown: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      translate_all: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      translate_readme: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      check_status: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };

    it("declares all four boolean hints on 100% of registered tools", () => {
      expect(registeredTools.length).toBeGreaterThan(0);
      for (const tool of registeredTools) {
        expect(tool.annotations, `${tool.name} is missing annotations`).toBeDefined();
        for (const hint of HINTS) {
          expect(
            typeof tool.annotations[hint],
            `${tool.name}.${hint} must be an explicit boolean`
          ).toBe("boolean");
        }
      }
    });

    it("sets behaviour-accurate hint values per tool", () => {
      for (const tool of registeredTools) {
        expect(EXPECTED[tool.name], `unexpected tool ${tool.name}`).toBeDefined();
        expect(tool.annotations).toMatchObject(EXPECTED[tool.name]);
      }
      const names = registeredTools.map((t) => t.name).sort();
      expect(names).toEqual(Object.keys(EXPECTED).sort());
    });

    it("emits all four hints through a real tools/list response", async () => {
      // Replay the captured registrations onto a REAL McpServer and read them
      // back the way a client does — through tools/list — proving the hints
      // survive the SDK round-trip, not merely the registration call.
      const { McpServer: RealMcpServer } = await vi.importActual<
        typeof import("@modelcontextprotocol/sdk/server/mcp.js")
      >("@modelcontextprotocol/sdk/server/mcp.js");

      const realServer = new RealMcpServer({ name: "polyglot-mcp", version: "test" });
      for (const t of registeredTools) {
        realServer.tool(t.name, t.description, t.schema, t.annotations, t.handler);
      }

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-client", version: "0.0.0" });
      await Promise.all([
        realServer.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
        for (const tool of tools) {
          for (const hint of HINTS) {
            expect(
              typeof tool.annotations?.[hint],
              `${tool.name}.${hint} absent from tools/list`
            ).toBe("boolean");
          }
          expect(tool.annotations).toMatchObject(EXPECTED[tool.name]);
        }
      } finally {
        await client.close();
        await realServer.close();
      }
    });
  });

  describe("list_languages", () => {
    it("returns all language codes", async () => {
      const handler = getToolHandler("list_languages");
      const result = (await handler({})) as {
        content: Array<{ type: string; text: string }>;
      };
      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toContain("Supported languages");
      // Check a few specific languages
      expect(result.content[0].text).toContain("en");
      expect(result.content[0].text).toContain("English");
      expect(result.content[0].text).toContain("ja");
      expect(result.content[0].text).toContain("Japanese");
    });

    it("includes all languages from LANGUAGES array", async () => {
      const handler = getToolHandler("list_languages");
      const result = (await handler({})) as {
        content: Array<{ type: string; text: string }>;
      };
      for (const lang of LANGUAGES) {
        expect(result.content[0].text).toContain(lang.code);
        expect(result.content[0].text).toContain(lang.name);
      }
    });
  });

  describe("MCP option handling", () => {
    it("maps language names to glossary language keys", async () => {
      const { translate } = await import("./translate.js");
      vi.mocked(translate).mockRejectedValue(new Error("stop after options"));
      await getToolHandler("translate")({
        text: "OrbitToken", from: "en", to: "Japanese", glossary: { OrbitToken: "custom" },
      });
      expect(translate).toHaveBeenCalledWith("OrbitToken", "en", "Japanese", expect.objectContaining({
        glossary: [{ term: "OrbitToken", translations: { ja: "custom" } }],
      }));
    });

    it("rejects empty and partially invalid batches before calling either translator", async () => {
      for (const tool of ["translate_all", "translate_readme"]) {
        for (const languages of [[], ["ja", "unknown"]]) {
          const result = await getToolHandler(tool)({ markdown: "Hello", readmePath: "README.md", languages });
          expect(result).toMatchObject({ isError: true });
        }
      }
      expect((await import("./translateAll.js")).translateAll).not.toHaveBeenCalled();
      expect((await import("./translateReadme.js")).translateReadme).not.toHaveBeenCalled();
    });

    it("dfb5bc1d: normalizes underscore batch targets (pt_BR) and lists supported batch languages on error", async () => {
      const { translateAll } = await import("./translateAll.js");
      const { translateReadme } = await import("./translateReadme.js");
      vi.mocked(translateAll).mockResolvedValue({
        results: [{ lang: "pt", name: "Portuguese", status: "ok", fileSuffix: "pt-BR", markdown: "Olá", durationMs: 10 }],
        succeeded: 1,
        failed: 0,
        durationMs: 10,
      });
      vi.mocked(translateReadme).mockResolvedValue({
        readme: "README.md",
        model: "configured:1",
        languages: 1,
        succeeded: 1,
        failed: 0,
        durationMs: 10,
        outputFiles: ["README.pt-BR.md"],
        sourceNavBarUpdated: true,
        lostSpans: [],
        untranslated: [],
        results: [{ lang: "pt", name: "Portuguese", status: "ok", file: "README.pt-BR.md", durationMs: 10 }],
      });

      const okAll = await getToolHandler("translate_all")({ markdown: "Hello", languages: ["pt_BR"] });
      expect(okAll).not.toMatchObject({ isError: true });
      expect(translateAll).toHaveBeenCalledWith("Hello", expect.objectContaining({ targetLangs: ["pt"] }));

      const okReadme = await getToolHandler("translate_readme")({ readmePath: "README.md", languages: ["PT_br"] });
      expect(okReadme).not.toMatchObject({ isError: true });
      expect(translateReadme).toHaveBeenCalledWith("README.md", expect.objectContaining({ targetLangs: ["pt"] }));

      for (const tool of ["translate_all", "translate_readme"]) {
        const bad = (await getToolHandler(tool)({
          markdown: "Hello",
          readmePath: "README.md",
          languages: ["ko"],
        })) as { isError?: boolean; content: Array<{ text: string }> };
        expect(bad.isError).toBe(true);
        const msg = bad.content[0].text;
        expect(msg).toContain('Unsupported batch target language "ko"');
        expect(msg).toContain("ja, es, pt-BR");
        expect(msg).not.toContain("57 supported languages");
      }
    });

    it("defaults only omitted targets and distinguishes total failure from partial success", async () => {
      const { translateAll } = await import("./translateAll.js");
      const run = getToolHandler("translate_all");
      const failed = { status: "error", fileSuffix: "ja", error: "declined" };
      const ok = { status: "ok", fileSuffix: "es", markdown: "Hola" };
      const batch = vi.mocked(translateAll);
      batch.mockResolvedValueOnce({ durationMs: 10, results: [failed, ok], succeeded: 1, failed: 1 } as Awaited<ReturnType<typeof translateAll>>);
      const partial = await run({ markdown: "Hello" });
      expect(partial).not.toHaveProperty("isError");
      expect(batch.mock.calls[0][1]?.targetLangs).toEqual(["ja", "es", "pt"]);
      batch.mockResolvedValueOnce({ durationMs: 10, results: [failed], succeeded: 0, failed: 1 } as Awaited<ReturnType<typeof translateAll>>);
      expect(await run({ markdown: "Hello", languages: [" Japanese ", "JA"] })).toMatchObject({ isError: true });
      expect(batch.mock.calls[1][1]?.targetLangs).toEqual(["ja"]);
    });

    it("applies configured default, tier and explicit model in increasing priority", async () => {
      const { translateReadme } = await import("./translateReadme.js");
      const readme = vi.mocked(translateReadme);
      readme.mockRejectedValue(new Error("stop before disk access"));
      for (const [options, expected] of [
        [{}, "configured:1"],
        [{ tier: "bulk" }, "translategemma:12b"],
        [{ tier: "bulk", model: "custom:1" }, "custom:1"],
      ] as const) {
        await getToolHandler("translate_readme")({ readmePath: "README.md", languages: ["Spanish"], ...options });
        expect(readme).toHaveBeenLastCalledWith("README.md", expect.objectContaining({
          targetLangs: ["es"], model: expected,
        }));
      }
    });
  });

  describe("translate", () => {
    it("returns translated text on success", async () => {
      const handler = getToolHandler("translate");
      const { translate: mockTranslate } = await import("./translate.js");
      vi.mocked(mockTranslate).mockResolvedValue({
        translation: "Bonjour",
        sourceLanguage: { code: "en", name: "English" },
        targetLanguage: { code: "fr", name: "French" },
        model: "translategemma:12b",
        chunks: 1,
        durationMs: 1234,
        warnings: [],
      });

      const result = (await handler({
        text: "Hello",
        from: "en",
        to: "fr",
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toBe("Bonjour");
      expect(result.content[1].text).toContain("English → French");
      expect(result.content[1].text).toContain("1.2s");
    });

    it("surfaces warnings in response", async () => {
      const handler = getToolHandler("translate");
      const { translate: mockTranslate } = await import("./translate.js");
      vi.mocked(mockTranslate).mockResolvedValue({
        translation: "output",
        sourceLanguage: { code: "en", name: "English" },
        targetLanguage: { code: "fr", name: "French" },
        model: "translategemma:12b",
        chunks: 1,
        durationMs: 500,
        warnings: ["Translation may be truncated"],
      });

      const result = (await handler({
        text: "Hello",
        from: "en",
        to: "fr",
      })) as { content: Array<{ type: string; text: string }> };

      const warningText = result.content.find((c) =>
        c.text.includes("Warning")
      );
      expect(warningText).toBeDefined();
      expect(warningText!.text).toContain("truncated");
    });

    it("returns isError: true on PolyglotError", async () => {
      const handler = getToolHandler("translate");
      const { translate: mockTranslate } = await import("./translate.js");
      vi.mocked(mockTranslate).mockRejectedValue(
        new PolyglotError({
          code: "UNSUPPORTED_LANGUAGE",
          message: 'Unsupported source language: "klingon".',
          hint: "Use the list_languages tool to see all supported languages.",
          retryable: false,
        })
      );

      const result = (await handler({
        text: "Hello",
        from: "klingon",
        to: "fr",
      })) as {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("klingon");
    });

    it("returns isError: true for generic errors", async () => {
      const handler = getToolHandler("translate");
      const { translate: mockTranslate } = await import("./translate.js");
      vi.mocked(mockTranslate).mockRejectedValue(new Error("Unexpected crash"));

      const result = (await handler({
        text: "Hello",
        from: "en",
        to: "fr",
      })) as { isError: boolean };

      expect(result.isError).toBe(true);
    });
  });

  describe("translate_markdown", () => {
    it("returns translated markdown on success", async () => {
      const handler = getToolHandler("translate_markdown");
      const { translateMarkdown: mockMd } = await import(
        "./translateMarkdown.js"
      );
      vi.mocked(mockMd).mockResolvedValue({
        markdown: "# Bonjour\n\nLe monde",
        segments: 4,
        cached: 1,
        translated: 2,
        deduplicated: 0,
        fuzzyMatched: 0,
        ollamaCalls: 1,
        durationMs: 2000,
        warnings: [],
      });

      const result = (await handler({
        markdown: "# Hello\n\nWorld",
        from: "en",
        to: "fr",
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toBe("# Bonjour\n\nLe monde");
      expect(result.content[1].text).toContain("4 segments");
      expect(result.content[1].text).toContain("2 translated");
    });

    it("returns isError: true on failure", async () => {
      const handler = getToolHandler("translate_markdown");
      const { translateMarkdown: mockMd } = await import(
        "./translateMarkdown.js"
      );
      vi.mocked(mockMd).mockRejectedValue(
        new PolyglotError({
          code: "OLLAMA_UNAVAILABLE",
          message: "Could not start Ollama.",
          retryable: true,
        })
      );

      const result = (await handler({
        markdown: "# Hello",
        from: "en",
        to: "fr",
      })) as { isError: boolean };

      expect(result.isError).toBe(true);
    });
  });

  describe("check_status", () => {
    it("returns ready message when Ollama and models present", async () => {
      const handler = getToolHandler("check_status");
      const result = (await handler({})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Ready to translate");
      expect(result.content[0].text).toContain("translategemma:12b");
    });

    it("returns error when Ollama not available", async () => {
      const handler = getToolHandler("check_status");
      // check_status creates new OllamaClient() at call time —
      // mock the next instantiation to return unavailable.
      const { OllamaClient: MockClient } = await import("./ollama.js");
      vi.mocked(MockClient).mockImplementationOnce(
        function() {
          return ({
            ensureRunning: vi.fn().mockResolvedValue(false),
            listModels: vi.fn(),
          }) as unknown as OllamaClient;
        }
      );

      const result = (await handler({})) as {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not installed");
    });

    it("shows pull instructions when no TranslateGemma models", async () => {
      const handler = getToolHandler("check_status");
      const { OllamaClient: MockClient } = await import("./ollama.js");
      vi.mocked(MockClient).mockImplementationOnce(
        function() {
          return ({
            ensureRunning: vi.fn().mockResolvedValue(true),
            listModels: vi.fn().mockResolvedValue([
              { name: "llama3:8b", size: 4e9, digest: "xyz" },
            ]),
          }) as unknown as OllamaClient;
        }
      );

      const result = (await handler({})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0].text).toContain("no TranslateGemma model");
    });
  });
});
