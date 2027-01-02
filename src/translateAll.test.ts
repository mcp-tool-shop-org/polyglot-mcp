/**
 * Tests for translateAll module (src/translateAll.ts).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Mock translateMarkdown — we don't want actual Ollama calls
vi.mock("./translateMarkdown.js", () => ({
  translateMarkdown: vi.fn(),
}));

import {
  translateAll,
  buildNavBar,
  injectNavBar,
  extractTopNavBarBlock,
  checkSourceNavBar,
  parseMarkdownStructure,
  parseWriteReceipt,
  doesReceiptMatchDisk,
  DONE_AFTER_SILENCE,
  DEFAULT_POST_WRITE_SILENCE_MS,
  resolveNavBarLangCodes,
  resolveKeptLinkedLanguages,
  verifyTranslatedMarkdown,
  verifyTranslatedFile,
  expectedReceiptBasenames,
  computeSourceContentHash,
  buildSourceShaMarker,
  extractSourceShaMarker,
  upsertSourceShaMarker,
  TRANSLATE_ALL_LANGUAGES,
  type TargetLanguage,
} from "./translateAll.js";
import { translateMarkdown } from "./translateMarkdown.js";
import { LostSpanError } from "./survival.js";

/** Shared structured-source fixture (same shape as polyglot-mcp#65's), for the #68 test blocks below. */
const sourceMd = [
  "# Main Title",
  "",
  "Intro paragraph.",
  "",
  "## Usage",
  "",
  "```bash",
  "# comment inside fence is not a heading",
  "polyglot-mcp --help",
  "```",
  "",
  "### Notes",
  "",
  "~~~json",
  '{"ok": true}',
  "~~~",
].join("\n");

describe("TRANSLATE_ALL_LANGUAGES", () => {
  it("contains 7 languages", () => {
    expect(TRANSLATE_ALL_LANGUAGES).toHaveLength(7);
  });

  it("includes Japanese, Spanish, Portuguese", () => {
    const codes = TRANSLATE_ALL_LANGUAGES.map((l) => l.code);
    expect(codes).toContain("ja");
    expect(codes).toContain("es");
    expect(codes).toContain("pt");
  });

  it("Portuguese has file override 'pt-BR'", () => {
    const pt = TRANSLATE_ALL_LANGUAGES.find((l) => l.code === "pt");
    expect(pt?.file).toBe("pt-BR");
  });
});

describe("buildNavBar", () => {
  const langs: TargetLanguage[] = [
    { code: "ja", name: "Japanese", label: "日本語" },
    { code: "es", name: "Spanish", label: "Español" },
    { code: "fr", name: "French", label: "Français" },
  ];

  it("builds HTML with English and links for succeeded languages on the source README (d90945e6)", () => {
    const nav = buildNavBar(langs, new Set(["ja", "es", "fr"]));
    expect(nav).toContain('<p align="center">');
    expect(nav).toContain('<a href="README.md" lang="en">English</a>');
    expect(nav).toContain("README.ja.md");
    expect(nav).toContain("日本語");
    expect(nav).toContain("Español");
    expect(nav.indexOf('href="README.md"')).toBeLessThan(nav.indexOf('href="README.ja.md"'));
  });

  it("excludes languages not in succeeded set", () => {
    const nav = buildNavBar(langs, new Set(["ja"]));
    expect(nav).toContain("日本語");
    expect(nav).not.toContain("Español");
  });

  it("replaces self-link with English link", () => {
    const nav = buildNavBar(langs, new Set(["ja", "es", "fr"]), "ja");
    expect(nav).toContain('<a href="README.md" lang="en">English</a>');
    expect(nav).toContain('<a href="README.es.md" lang="es">Español</a>');
    expect(nav).toContain('<a href="README.fr.md" lang="fr">Français</a>');
    expect(nav).not.toContain('href="README.ja.md"');
  });
});

describe("injectNavBar", () => {
  it("prepends nav bar to markdown content", () => {
    const md = "# Hello\n\nWorld";
    const result = injectNavBar(md, '<p align="center">NAV</p>');
    expect(result).toMatch(/^<p align="center">NAV<\/p>/);
    expect(result).toContain("# Hello");
    expect(result).toContain("World");
  });

  it("replaces existing nav bar", () => {
    const md = '<p align="center">\n  <a href="README.ja.md">日本語</a>\n</p>\n\n# Hello';
    const result = injectNavBar(md, '<p align="center">NEW NAV</p>');
    expect(result).toContain("NEW NAV");
    expect(result).toContain("# Hello");
    // Should not have the old nav
    expect(result.match(/<p align="center">/g)?.length).toBe(1);
  });

  it("handles content without existing nav bar", () => {
    const md = "# Title\n\nContent";
    const result = injectNavBar(md, "NAV");
    expect(result.startsWith("NAV")).toBe(true);
    expect(result).toContain("# Title");
  });
});

describe("translateAll", () => {
  beforeEach(() => {
    vi.mocked(translateMarkdown).mockReset();
  });

  it("translates markdown into all requested languages", async () => {
    vi.mocked(translateMarkdown).mockResolvedValue({
      markdown: "# Translated",
      segments: 2,
      cached: 0,
      translated: 2,
      deduplicated: 0,
      fuzzyMatched: 0,
      ollamaCalls: 1,
      durationMs: 500,
      warnings: [],
    });

    const result = await translateAll("# Hello", {
      targetLangs: ["ja", "es"],
    });

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.results).toHaveLength(2);
    expect(result.results[0].lang).toBe("ja");
    expect(result.results[1].lang).toBe("es");
    expect(result.results[0].status).toBe("ok");
    expect(result.results[0].markdown).toContain("# Translated");
  });

  it("handles translation failures gracefully", async () => {
    vi.mocked(translateMarkdown)
      .mockResolvedValueOnce({
        markdown: "# Japanese OK",
        segments: 1,
        cached: 0,
        translated: 1,
        deduplicated: 0,
        fuzzyMatched: 0,
        ollamaCalls: 1,
        durationMs: 300,
        warnings: [],
      })
      .mockRejectedValueOnce(new Error("Ollama connection refused"));

    const result = await translateAll("# Hello", {
      targetLangs: ["ja", "es"],
    });

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(1);

    const ja = result.results.find((r) => r.lang === "ja")!;
    const es = result.results.find((r) => r.lang === "es")!;
    expect(ja.status).toBe("ok");
    expect(es.status).toBe("error");
    expect(es.error).toContain("Ollama connection refused");
  });

  it("maintains language order regardless of completion order", async () => {
    // Make first language slow, second fast
    vi.mocked(translateMarkdown)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  markdown: "# Slow",
                  segments: 1,
                  cached: 0,
                  translated: 1,
                  deduplicated: 0,
                  fuzzyMatched: 0,
                  ollamaCalls: 1,
                  durationMs: 200,
                  warnings: [],
                }),
              50,
            ),
          ),
      )
      .mockResolvedValueOnce({
        markdown: "# Fast",
        segments: 1,
        cached: 0,
        translated: 1,
        deduplicated: 0,
        fuzzyMatched: 0,
        ollamaCalls: 1,
        durationMs: 10,
        warnings: [],
      });

    const result = await translateAll("# Hello", {
      targetLangs: ["ja", "es"],
      concurrency: 2,
    });

    // Should still be in TRANSLATE_ALL_LANGUAGES order: ja, es
    expect(result.results[0].lang).toBe("ja");
    expect(result.results[1].lang).toBe("es");
  });

  it("calls onProgress after each language", async () => {
    vi.mocked(translateMarkdown).mockResolvedValue({
      markdown: "# Done",
      segments: 1,
      cached: 0,
      translated: 1,
      deduplicated: 0,
      fuzzyMatched: 0,
      ollamaCalls: 1,
      durationMs: 100,
      warnings: [],
    });

    const progress: Array<[number, number, string]> = [];
    await translateAll("# Hello", {
      targetLangs: ["ja", "es"],
      concurrency: 1,
      onProgress: (completed, total, lang) => {
        progress.push([completed, total, lang]);
      },
    });

    expect(progress).toHaveLength(2);
    expect(progress[0]).toEqual([1, 2, "Japanese"]);
    expect(progress[1]).toEqual([2, 2, "Spanish"]);
  });

  it("injects nav bars by default", async () => {
    vi.mocked(translateMarkdown).mockResolvedValue({
      markdown: "# Bonjour",
      segments: 1,
      cached: 0,
      translated: 1,
      deduplicated: 0,
      fuzzyMatched: 0,
      ollamaCalls: 1,
      durationMs: 100,
      warnings: [],
    });

    const result = await translateAll("# Hello", {
      targetLangs: ["ja", "es"],
    });

    // Should have nav bars injected
    for (const r of result.results) {
      if (r.status === "ok") {
        expect(r.markdown).toContain('<p align="center">');
        expect(r.markdown).toContain('<a href="README.md" lang="en">English</a>');
      }
    }
  });

  it("skips nav bars when navBar=false", async () => {
    vi.mocked(translateMarkdown).mockResolvedValue({
      markdown: "# Bonjour",
      segments: 1,
      cached: 0,
      translated: 1,
      deduplicated: 0,
      fuzzyMatched: 0,
      ollamaCalls: 1,
      durationMs: 100,
      warnings: [],
    });

    const result = await translateAll("# Hello", {
      targetLangs: ["ja"],
      navBar: false,
    });

    expect(result.results[0].markdown).toBe("# Bonjour");
    expect(result.results[0].markdown).not.toContain('<p align="center">');
  });

  it("uses correct file suffix for Portuguese (pt-BR)", async () => {
    vi.mocked(translateMarkdown).mockResolvedValue({
      markdown: "# Olá",
      segments: 1,
      cached: 0,
      translated: 1,
      deduplicated: 0,
      fuzzyMatched: 0,
      ollamaCalls: 1,
      durationMs: 100,
      warnings: [],
    });

    const result = await translateAll("# Hello", {
      targetLangs: ["pt"],
    });

    expect(result.results[0].fileSuffix).toBe("pt-BR");
  });

  it("returns empty results for unrecognized target language codes", async () => {
    const result = await translateAll("# Hello", {
      targetLangs: ["klingon"],
    });
    // "klingon" doesn't match any TRANSLATE_ALL_LANGUAGES entry
    expect(result.results).toHaveLength(0);
    expect(result.succeeded).toBe(0);
  });

  it("respects concurrency limit", async () => {
    let maxConcurrent = 0;
    let current = 0;

    vi.mocked(translateMarkdown).mockImplementation(async () => {
      current++;
      maxConcurrent = Math.max(maxConcurrent, current);
      await new Promise((r) => setTimeout(r, 20));
      current--;
      return {
        markdown: "# Done",
        segments: 1,
        cached: 0,
        translated: 1,
        deduplicated: 0,
        fuzzyMatched: 0,
        ollamaCalls: 1,
        durationMs: 20,
        warnings: [],
      };
    });

    await translateAll("# Hello", {
      targetLangs: ["ja", "es", "fr", "it"],
      concurrency: 2,
    });

    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  it("passes the survival-check policy (report by default) and each language's lost spans", async () => {
    const lost = { lang: "ja", segment: "Built by Kimi-K3.", span: "Kimi-K3", kind: "term" as const };
    vi.mocked(translateMarkdown).mockReset();
    vi.mocked(translateMarkdown)
      .mockResolvedValueOnce({
        markdown: "# OK",
        segments: 1,
        cached: 0,
        translated: 1,
        deduplicated: 0,
        fuzzyMatched: 0,
        pinned: 0,
        ollamaCalls: 1,
        durationMs: 200,
        warnings: [],
        lostSpans: [lost],
      })
      .mockRejectedValueOnce(new LostSpanError([{ ...lost, lang: "es" }]));

    const result = await translateAll("# Test", { targetLangs: ["ja", "es"], navBar: false });

    expect(vi.mocked(translateMarkdown).mock.calls[0][3]).toMatchObject({ cache: false, onLostSpan: "report" });
    const ja = result.results.find((r) => r.lang === "ja")!;
    const es = result.results.find((r) => r.lang === "es")!;
    expect(ja).toMatchObject({ status: "ok", lostSpans: [lost] });
    expect(es.status).toBe("error");
    expect(es.error).toMatch(/protected span/);
    expect(es.lostSpans).toEqual([{ ...lost, lang: "es" }]);
  });
});

describe("extractTopNavBarBlock & checkSourceNavBar (polyglot-mcp#65)", () => {
  it("extracts the top language nav bar block when present", () => {
    const md = [
      "",
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.pt-BR.md">Português (BR)</a>',
      "</p>",
      "",
      "# Title",
    ].join("\n");
    const block = extractTopNavBarBlock(md);
    expect(block).toContain('href="README.ja.md"');
    expect(block).toContain('href="README.pt-BR.md"');
  });

  it("returns null when no language nav bar block is at the top", () => {
    expect(extractTopNavBarBlock("# Title\n\nBody")).toBeNull();
    expect(extractTopNavBarBlock('<p align="center"><img src="logo.png"></p>\n\n# Title')).toBeNull();
  });

  it("passes when every written target language appears in the source README nav bar", () => {
    const md = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>',
      "</p>",
      "",
      "# Title",
    ].join("\n");
    const res = checkSourceNavBar(md, ["ja", "zh", "es", "fr", "hi", "it", "pt"]);
    expect(res).toEqual({
      ok: true,
      written: ["ja", "zh", "es", "fr", "hi", "it", "pt"],
      presentInNavBar: ["ja", "zh", "es", "fr", "hi", "it", "pt"],
      missingFromNavBar: [],
    });
  });

  it("refuses NAV_BAR_INCOMPLETE with missing languages when a written file is dropped from the nav bar (#65)", () => {
    const mdMissingJaAndPt = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a>',
      "</p>",
      "",
      "# Title",
    ].join("\n");
    const res = checkSourceNavBar(mdMissingJaAndPt, ["ja", "zh", "es", "fr", "hi", "it", "pt"]);
    expect(res.ok).toBe(false);
    expect(res.refusalCode).toBe("NAV_BAR_INCOMPLETE");
    expect(res.missingFromNavBar).toEqual(["ja", "pt"]);
    expect(res.why).toContain("ja, pt");
  });
});

describe("parseMarkdownStructure, verifyTranslatedMarkdown & verifyTranslatedFile (polyglot-mcp#65)", () => {
  const sourceMd = [
    "# Main Title",
    "",
    "Intro paragraph.",
    "",
    "## Usage",
    "",
    "```bash",
    "# comment inside fence is not a heading",
    "polyglot-mcp --help",
    "```",
    "",
    "### Notes",
    "",
    "~~~json",
    '{"ok": true}',
    "~~~",
  ].join("\n");

  it("counts ATX headings outside fenced code blocks and strips top nav bars", () => {
    const withNav = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
      "</p>",
      "",
      sourceMd,
    ].join("\n");
    const struct = parseMarkdownStructure(withNav);
    expect(struct.headingCount).toBe(3);
    expect(struct.codeBlockCount).toBe(2);
    expect(struct.unclosedFence).toBe(false);
  });

  it("detects unclosed fenced code blocks, empty files, heading mismatches, and code block byte mismatches", () => {
    const emptyRes = verifyTranslatedMarkdown(sourceMd, "   \n  ");
    expect(emptyRes.verified).toBe(false);
    expect(emptyRes.failedChecks).toContain("empty_file");

    const missingHeading = sourceMd.replace("### Notes\n\n", "");
    const hRes = verifyTranslatedMarkdown(sourceMd, missingHeading);
    expect(hRes.verified).toBe(false);
    expect(hRes.failedChecks.join("; ")).toMatch(/heading_count_mismatch \(expected 3, got 2\)/);

    const missingFence = sourceMd.replace(/~~~json[\s\S]*?~~~/, "");
    const fRes = verifyTranslatedMarkdown(sourceMd, missingFence);
    expect(fRes.verified).toBe(false);
    expect(fRes.failedChecks.join("; ")).toMatch(/code_block_count_mismatch \(expected 2, got 1\)/);

    const modifiedFence = sourceMd.replace('{"ok": true}', '{"ok": false}');
    const bRes = verifyTranslatedMarkdown(sourceMd, modifiedFence);
    expect(bRes.verified).toBe(false);
    expect(bRes.codeBlocksByteIdentical).toBe(false);
    expect(bRes.failedChecks.join("; ")).toMatch(/code_block_bytes_mismatch \(index 1\)/);

    const unclosedFence = sourceMd.replace(/~~~$/, "");
    const uRes = verifyTranslatedMarkdown(sourceMd, unclosedFence);
    expect(uRes.verified).toBe(false);
    expect(uRes.failedChecks).toContain("unclosed_code_block");
  });

  it("parses POLYGLOT_WRITTEN receipts and returns null when absent or malformed", () => {
    expect(parseWriteReceipt("Done!\nWritten to: README.ja.md\n")).toBeNull();
    expect(parseWriteReceipt("POLYGLOT_WRITTEN onlyonepart\n")).toBeNull();
    expect(parseWriteReceipt("POLYGLOT_WRITTEN   \n")).toBeNull();
    const sha = "a".repeat(64);
    expect(
      parseWriteReceipt(`Translating...\r\nPOLYGLOT_WRITTEN README.ja.md ${sha.toUpperCase()}\r\nWritten to: README.ja.md`),
    ).toEqual({
      path: "README.ja.md",
      sha256: sha,
    });
  });

  it("verifies files with matching receipts and rejects missing, unreceipted, or sha-mismatched files on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-verify-"));
    try {
      const missing = verifyTranslatedFile(join(dir, "README.ja.md"), sourceMd, null);
      expect(missing.verified).toBe(false);
      expect(missing.exists).toBe(false);
      expect(missing.failedChecks).toEqual(["missing_file"]);
      expect(missing.failed_checks).toEqual(["missing_file"]);

      const filePath = join(dir, "README.ja.md");
      const content = sourceMd.replace("# Main Title", "# タイトル");
      writeFileSync(filePath, content, "utf-8");
      const validSha = createHash("sha256").update(Buffer.from(content, "utf-8")).digest("hex");

      const fresh = verifyTranslatedFile(filePath, sourceMd, { path: "README.ja.md", sha256: validSha });
      expect(fresh.verified).toBe(true);
      expect(fresh.writtenThisRun).toBe(true);
      expect(fresh.failedChecks).toEqual([]);
      expect(fresh.failed_checks).toEqual([]);

      const noReceipt = verifyTranslatedFile(filePath, sourceMd, null);
      expect(noReceipt.verified).toBe(false);
      expect(noReceipt.writtenThisRun).toBe(false);
      expect(noReceipt.failedChecks).toEqual(["no_write_receipt"]);
      expect(noReceipt.failed_checks).toEqual(["no_write_receipt"]);

      const mismatch = verifyTranslatedFile(filePath, sourceMd, "0".repeat(64));
      expect(mismatch.verified).toBe(false);
      expect(mismatch.writtenThisRun).toBe(false);
      expect(mismatch.failedChecks).toEqual(["receipt_sha_mismatch"]);
      expect(mismatch.failed_checks).toEqual(["receipt_sha_mismatch"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolveNavBarLangCodes keeps already-linked valid languages and excludes unlinked stale, broken, or sha-rejected files", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-resolve-nav-"));
    try {
      const sourceWithLinks = [
        '<p align="center">',
        '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a>',
        "</p>",
        "",
        sourceMd,
      ].join("\n");

      // ja: already linked + valid on disk, not re-run -> kept
      writeFileSync(join(dir, "README.ja.md"), sourceMd.replace("# Main Title", "# 日本語"), "utf-8");
      // zh: already linked + truncated on disk (missing heading) -> excluded
      writeFileSync(join(dir, "README.zh.md"), sourceMd.replace("### Notes\n\n", ""), "utf-8");
      // es: already linked, missing on disk -> excluded
      // fr: already linked + valid on disk, but rejected for receipt_sha_mismatch -> excluded
      writeFileSync(join(dir, "README.fr.md"), sourceMd.replace("# Main Title", "# Français"), "utf-8");
      // hi: NOT linked in source nav bar, stale valid file on disk -> excluded
      writeFileSync(join(dir, "README.hi.md"), sourceMd.replace("# Main Title", "# हिन्दी"), "utf-8");

      const codes = resolveNavBarLangCodes(
        dir,
        sourceWithLinks,
        ["it", "pt"],
        TRANSLATE_ALL_LANGUAGES,
        ["fr"],
      );
      expect(Array.from(codes)).toEqual(["ja", "it", "pt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("expectedReceiptBasenames & receipt_path_mismatch (polyglot-mcp#68)", () => {
  it("returns just README.<code>.md for a plain language", () => {
    const ja = TRANSLATE_ALL_LANGUAGES.find((l) => l.code === "ja")!;
    expect(expectedReceiptBasenames(ja)).toEqual(["README.ja.md"]);
  });

  it("returns both the pre-rename and renamed form for Portuguese", () => {
    const pt = TRANSLATE_ALL_LANGUAGES.find((l) => l.code === "pt")!;
    expect(expectedReceiptBasenames(pt)).toEqual(["README.pt.md", "README.pt-BR.md"]);
  });

  it("verifyTranslatedFile accepts a receipt naming either pt form, and rejects a mismatched one", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-receipt-path-"));
    try {
      const content = sourceMd.replace("# Main Title", "# Português");
      const filePath = join(dir, "README.pt-BR.md");
      writeFileSync(filePath, content, "utf-8");
      const sha = createHash("sha256").update(Buffer.from(content, "utf-8")).digest("hex");

      // The child always emits the pre-rename "README.pt.md" (translate-all.mjs
      // renames the file on disk afterwards, not the receipt it already printed).
      const preRename = verifyTranslatedFile(filePath, sourceMd, { path: "README.pt.md", sha256: sha }, [
        "README.pt.md",
        "README.pt-BR.md",
      ]);
      expect(preRename.verified).toBe(true);
      expect(preRename.failedChecks).toEqual([]);

      // A direct "pt-BR" invocation's receipt names the final file itself — also accepted.
      const postRename = verifyTranslatedFile(filePath, sourceMd, { path: "README.pt-BR.md", sha256: sha }, [
        "README.pt.md",
        "README.pt-BR.md",
      ]);
      expect(postRename.verified).toBe(true);

      // A mutant receipt naming an unrelated language's file fails verification,
      // even though its SHA-256 is otherwise byte-valid for this file.
      const mutant = verifyTranslatedFile(filePath, sourceMd, { path: "README.zh.md", sha256: sha }, [
        "README.pt.md",
        "README.pt-BR.md",
      ]);
      expect(mutant.verified).toBe(false);
      expect(mutant.failedChecks).toContain("receipt_path_mismatch");
      expect(mutant.failed_checks).toContain("receipt_path_mismatch");
      expect(mutant.writtenThisRun).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a ja file receipted as README.zh.md fails with receipt_path_mismatch even though the SHA-256 matches", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-receipt-path-ja-"));
    try {
      const content = sourceMd.replace("# Main Title", "# 日本語");
      const filePath = join(dir, "README.ja.md");
      writeFileSync(filePath, content, "utf-8");
      const shaOfJa = createHash("sha256").update(Buffer.from(content, "utf-8")).digest("hex");

      const result = verifyTranslatedFile(filePath, sourceMd, { path: "README.zh.md", sha256: shaOfJa }, [
        "README.ja.md",
      ]);
      expect(result.verified).toBe(false);
      expect(result.failedChecks).toEqual(["receipt_path_mismatch"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without expectedBasenames the path is not checked (backwards compatible)", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-receipt-path-compat-"));
    try {
      const content = sourceMd.replace("# Main Title", "# 日本語");
      const filePath = join(dir, "README.ja.md");
      writeFileSync(filePath, content, "utf-8");
      const sha = createHash("sha256").update(Buffer.from(content, "utf-8")).digest("hex");

      const result = verifyTranslatedFile(filePath, sourceMd, { path: "README.zh.md", sha256: sha });
      expect(result.verified).toBe(true);
      expect(result.failedChecks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("source-sha marker: buildSourceShaMarker, extractSourceShaMarker, computeSourceContentHash, upsertSourceShaMarker (polyglot-mcp#68)", () => {
  it("buildSourceShaMarker and extractSourceShaMarker round-trip", () => {
    const sha = "a".repeat(64);
    const marker = buildSourceShaMarker(sha);
    expect(marker).toBe(`<!-- polyglot:source-sha256=${sha} -->`);
    expect(extractSourceShaMarker(`# Title\n\n${marker}\n\nBody`)).toBe(sha);
  });

  it("extractSourceShaMarker returns null when there is no marker", () => {
    expect(extractSourceShaMarker("# Title\n\nBody")).toBeNull();
  });

  it("computeSourceContentHash is invariant to the nav bar: injecting or changing it doesn't change the hash", () => {
    const withoutNav = sourceMd;
    const withNav = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
      "</p>",
      "",
      sourceMd,
    ].join("\n");
    const withDifferentNav = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a>',
      "</p>",
      "",
      sourceMd,
    ].join("\n");
    const hashA = computeSourceContentHash(withoutNav);
    const hashB = computeSourceContentHash(withNav);
    const hashC = computeSourceContentHash(withDifferentNav);
    expect(hashA).toBe(hashB);
    expect(hashA).toBe(hashC);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("computeSourceContentHash changes when the prose changes", () => {
    const edited = sourceMd.replace("Intro paragraph.", "A completely different intro.");
    expect(computeSourceContentHash(sourceMd)).not.toBe(computeSourceContentHash(edited));
  });

  it("upsertSourceShaMarker inserts the marker right after the nav bar, and is idempotent", () => {
    const withNav = [
      '<p align="center">',
      '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
      "</p>",
      "",
      "# Title",
      "",
      "Body text.",
    ].join("\n");
    const sha = "b".repeat(64);
    const once = upsertSourceShaMarker(withNav, sha);
    expect(once).toContain(buildSourceShaMarker(sha));
    expect(extractSourceShaMarker(once)).toBe(sha);
    expect(once).toContain("# Title");
    expect(once).toContain("Body text.");
    // The nav bar block itself is preserved.
    expect(once).toContain('<a href="README.ja.md">日本語</a>');

    // Idempotent: upserting the same hash again reproduces the same bytes.
    const twice = upsertSourceShaMarker(once, sha);
    expect(twice).toBe(once);

    // Updating with a new hash replaces the old marker rather than duplicating it.
    const newSha = "c".repeat(64);
    const updated = upsertSourceShaMarker(once, newSha);
    expect(extractSourceShaMarker(updated)).toBe(newSha);
    expect(updated.match(/polyglot:source-sha256/g)?.length).toBe(1);
  });

  it("upsertSourceShaMarker works with no nav bar present", () => {
    const md = "# Title\n\nBody text.";
    const sha = "d".repeat(64);
    const updated = upsertSourceShaMarker(md, sha);
    expect(updated.startsWith(buildSourceShaMarker(sha))).toBe(true);
    expect(updated).toContain("# Title");
    expect(updated).toContain("Body text.");
  });

  it("upsertSourceShaMarker followed by re-injecting a fresh nav bar does not change the content hash (nav-bar invariance)", () => {
    // Simulate translate-all.mjs's own flow: a freshly translated file (no nav
    // bar yet) gets its marker stamped, then later runs rewrite the nav bar on
    // top. The embedded marker — and the hash it is checked against — must never
    // move because of that nav bar churn.
    const freshlyTranslated = "# タイトル\n\n翻訳された本文です。";
    const sha = computeSourceContentHash("# Title\n\nSource body.");
    const stamped = upsertSourceShaMarker(freshlyTranslated, sha);

    // A later run injects a nav bar at the very top (mirrors injectNavBar in translate-all.mjs).
    const withFreshNavBar = '<p align="center">\n  <a href="README.md">English</a>\n</p>\n\n' + stamped;
    expect(extractSourceShaMarker(withFreshNavBar)).toBe(sha);

    // And re-upserting with the (unchanged) source hash on top of the nav-bar'd content is a no-op for the marker.
    const reupserted = upsertSourceShaMarker(withFreshNavBar, sha);
    expect(extractSourceShaMarker(reupserted)).toBe(sha);
    expect(reupserted).toContain('<a href="README.md">English</a>');
  });
});

describe("resolveKeptLinkedLanguages (polyglot-mcp#68)", () => {
  it("reports a kept, un-rerun, already-linked, valid language as kept-linked and not stale when its marker matches the current source", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-kept-linked-"));
    try {
      const sourceWithLinks = [
        '<p align="center">',
        '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a>',
        "</p>",
        "",
        sourceMd,
      ].join("\n");
      const sha = computeSourceContentHash(sourceWithLinks);
      const jaContent = upsertSourceShaMarker(sourceMd.replace("# Main Title", "# 日本語"), sha);
      writeFileSync(join(dir, "README.ja.md"), jaContent, "utf-8");

      // ja was in the resolved nav bar set (navBarLangCodes) but not run this invocation.
      const kept = resolveKeptLinkedLanguages(dir, sourceWithLinks, ["ja", "zh"], ["zh"], TRANSLATE_ALL_LANGUAGES);
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ lang: "ja", file: "README.ja.md", staleSource: false, markerHash: sha });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags staleSource when the kept file's marker no longer matches the current (edited) source", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-kept-linked-stale-"));
    try {
      const sourceWithLinks = [
        '<p align="center">',
        '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
        "</p>",
        "",
        sourceMd,
      ].join("\n");
      const oldSha = computeSourceContentHash(sourceWithLinks);
      const jaContent = upsertSourceShaMarker(sourceMd.replace("# Main Title", "# 日本語"), oldSha);
      writeFileSync(join(dir, "README.ja.md"), jaContent, "utf-8");

      // The English README's prose has since changed — the nav bar changing alone would not do this
      // (see the computeSourceContentHash nav-bar-invariance test above).
      const editedSource = sourceWithLinks.replace("Intro paragraph.", "A totally different intro paragraph.");

      const kept = resolveKeptLinkedLanguages(dir, editedSource, ["ja"], [], TRANSLATE_ALL_LANGUAGES);
      expect(kept).toHaveLength(1);
      expect(kept[0].lang).toBe("ja");
      expect(kept[0].staleSource).toBe(true);
      expect(kept[0].markerHash).toBe(oldSha);
      expect(kept[0].sourceHash).not.toBe(oldSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a kept file with no marker at all (a pre-existing translation committed before this feature) is never flagged stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-kept-linked-no-marker-"));
    try {
      const sourceWithLinks = [
        '<p align="center">',
        '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
        "</p>",
        "",
        sourceMd,
      ].join("\n");
      writeFileSync(join(dir, "README.ja.md"), sourceMd.replace("# Main Title", "# 日本語"), "utf-8");

      const kept = resolveKeptLinkedLanguages(dir, sourceWithLinks, ["ja"], [], TRANSLATE_ALL_LANGUAGES);
      expect(kept).toHaveLength(1);
      expect(kept[0].staleSource).toBe(false);
      expect(kept[0].markerHash).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a language that ran this invocation even if it is in navBarLangCodes", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-kept-linked-ran-"));
    try {
      const sourceWithLinks = [
        '<p align="center">',
        '  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a>',
        "</p>",
        "",
        sourceMd,
      ].join("\n");
      writeFileSync(join(dir, "README.ja.md"), sourceMd.replace("# Main Title", "# 日本語"), "utf-8");

      const kept = resolveKeptLinkedLanguages(dir, sourceWithLinks, ["ja"], ["ja"], TRANSLATE_ALL_LANGUAGES);
      expect(kept).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("doesReceiptMatchDisk and post-write silence constants (polyglot-mcp#59)", () => {
  it("exports DONE_AFTER_SILENCE and DEFAULT_POST_WRITE_SILENCE_MS", () => {
    expect(DONE_AFTER_SILENCE).toBe("DONE_AFTER_SILENCE");
    expect(DEFAULT_POST_WRITE_SILENCE_MS).toBe(15_000);
  });

  it("returns true only when the receipt's file exists on disk and its SHA-256 matches", () => {
    const dir = mkdtempSync(join(tmpdir(), "polyglot-receipt-disk-"));
    try {
      expect(doesReceiptMatchDisk(dir, null)).toBe(false);
      expect(doesReceiptMatchDisk(dir, { path: "README.ja.md", sha256: "a".repeat(64) })).toBe(false);

      const content = "# タイトル\n\nBody\n";
      const filePath = join(dir, "README.ja.md");
      writeFileSync(filePath, content, "utf-8");
      const sha = createHash("sha256").update(Buffer.from(content, "utf-8")).digest("hex");

      expect(doesReceiptMatchDisk(dir, { path: "README.ja.md", sha256: sha })).toBe(true);
      expect(doesReceiptMatchDisk(dir, { path: "README.ja.md", sha256: sha.toUpperCase() })).toBe(true);
      expect(doesReceiptMatchDisk(dir, { path: "README.ja.md", sha256: "0".repeat(64) })).toBe(false);
      expect(doesReceiptMatchDisk(dir, { path: "", sha256: sha })).toBe(false);
      // Passing "." resolves to the directory itself (existsSync === true), so readFileSync throws EISDIR and hits catch.
      expect(doesReceiptMatchDisk(dir, { path: ".", sha256: sha })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/translate-all.mjs — --languages= partial re-run (polyglot-mcp#68)", () => {
  // Runs the real scripts/translate-all.mjs (which imports dist/, so `npm run
  // build` comes first — same contract as the other CLI-level tests) against a
  // fake translate-readme.mjs child (via NODE_OPTIONS --import), so the suite
  // never needs a real or stubbed Ollama server: the fake child writes a
  // structurally valid translation with a correct POLYGLOT_WRITTEN receipt and
  // exits 0 the instant it is invoked.
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");

  const STRUCTURED_README = [
    "# Title",
    "",
    "The first paragraph explains how the router picks a device for every job.",
    "",
    "## Installation",
    "",
    "```bash",
    "npm install -g @mcptoolshop/polyglot-mcp",
    "polyglot-mcp --help",
    "```",
    "",
    "The third paragraph lists the limits the guard enforces before it starts.",
    "",
  ].join("\n");

  let dir: string;
  let readme: string;
  let preloadPath: string;

  const setup = () => {
    dir = mkdtempSync(join(tmpdir(), "polyglot-kept-linked-e2e-"));
    readme = join(dir, "README.md");
    writeFileSync(readme, STRUCTURED_README, "utf-8");

    const fakeBinDir = join(dir, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    preloadPath = join(fakeBinDir, "fake-ok-preload.mjs");
    writeFileSync(
      preloadPath,
      [
        'import { createHash } from "node:crypto";',
        'import { writeFileSync } from "node:fs";',
        'import { basename } from "node:path";',
        "",
        "const entryScript = process.argv[1] || '';",
        "if (entryScript.endsWith('translate-readme.mjs')) {",
        "  const readmeArg = process.argv[2];",
        "  const langCode = process.argv[3];",
        '  const outPath = readmeArg ? readmeArg.replace(/README\\.md$/, "README." + langCode + ".md") : "";',
        "  const validMd = (l) => [",
        '    "# [" + l + "] Title",',
        '    "",',
        '    "[" + l + "] The first paragraph explains how the router picks a device for every job.",',
        '    "",',
        '    "## [" + l + "] Installation",',
        '    "",',
        '    "```bash",',
        '    "npm install -g @mcptoolshop/polyglot-mcp",',
        '    "polyglot-mcp --help",',
        '    "```",',
        '    "",',
        '    "[" + l + "] The third paragraph lists the limits the guard enforces before it starts.",',
        '    "",',
        '  ].join("\\n");',
        "  const bytes = Buffer.from(validMd(langCode), 'utf-8');",
        "  writeFileSync(outPath, bytes);",
        "  const sha = createHash('sha256').update(bytes).digest('hex');",
        "  console.log('POLYGLOT_WRITTEN ' + basename(outPath) + ' ' + sha);",
        "  process.exit(0);",
        "}",
      ].join("\n"),
      "utf-8",
    );
  };

  const cleanup = () => rmSync(dir, { recursive: true, force: true });

  const runTranslateAll = (extraArgs: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((done) => {
      const preloadUrl = pathToFileURL(preloadPath).href;
      const child = spawn(process.execPath, [join(root, "scripts", "translate-all.mjs"), readme, ...extraArgs], {
        cwd: dir,
        env: { ...process.env, NODE_OPTIONS: `--import "${preloadUrl}"` },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("close", (code) => done({ code, stdout, stderr }));
    });

  const parseSummary = (stdout: string) =>
    JSON.parse(stdout.slice(stdout.indexOf('{\n  "polyglot"')).split("\n====")[0]);

  const OTHER_CODES = ["zh", "es", "fr", "hi", "it", "pt"];

  it("a full run then a --languages= subset re-run: the rerun language is ok, the rest are kept-linked, the nav bar keeps all 7, and it exits 0", async () => {
    setup();
    try {
      const first = await runTranslateAll(["--no-cache", "--concurrency=3"]);
      expect(first.code).toBe(0);
      const firstSummary = parseSummary(first.stdout);
      expect(firstSummary.results).toHaveLength(7);
      expect(firstSummary.results.every((r: { status: string }) => r.status === "ok")).toBe(true);
      expect(firstSummary.keptLinked).toEqual([]);
      expect(firstSummary.staleSource).toEqual([]);

      const second = await runTranslateAll(["--no-cache", "--concurrency=3", "--languages=ja"]);
      expect(second.code).toBe(0);
      const secondSummary = parseSummary(second.stdout);

      const ja = secondSummary.results.find((r: { lang: string }) => r.lang === "ja");
      expect(ja.status).toBe("ok");

      for (const code of OTHER_CODES) {
        const r = secondSummary.results.find((x: { lang: string }) => x.lang === code);
        expect(r.status).toBe("kept-linked");
        expect(r.staleSource).toBe(false);
      }
      expect(secondSummary.failed).toBe(0);
      expect(secondSummary.succeeded).toBe(1);
      expect(secondSummary.keptLinked.map((k: { lang: string }) => k.lang).sort()).toEqual([...OTHER_CODES].sort());
      expect(secondSummary.navBarCheck.ok).toBe(true);
      expect(secondSummary.staleSource).toEqual([]);
      expect(second.stderr).toContain("kept-linked");

      const srcAfter = readFileSync(readme, "utf-8");
      for (const code of ["ja", ...OTHER_CODES]) {
        const file = code === "pt" ? "README.pt-BR.md" : `README.${code}.md`;
        expect(srcAfter).toContain(`href="${file}"`);
      }
    } finally {
      cleanup();
    }
  }, 30_000);

  it("a no-op subset re-run (nav bar only churns) never flags any kept language stale-source", async () => {
    setup();
    try {
      const first = await runTranslateAll(["--no-cache", "--concurrency=3"]);
      expect(first.code).toBe(0);

      const second = await runTranslateAll(["--no-cache", "--concurrency=3", "--languages=ja"]);
      expect(second.code).toBe(0);
      const summary = parseSummary(second.stdout);
      expect(summary.staleSource).toEqual([]);
      expect(summary.keptLinked.every((k: { staleSource: boolean }) => k.staleSource === false)).toBe(true);
    } finally {
      cleanup();
    }
  }, 30_000);

  it("editing the source prose (not the nav bar) between runs flags the kept, un-rerun languages stale-source without dropping their link", async () => {
    setup();
    try {
      const first = await runTranslateAll(["--no-cache", "--concurrency=3"]);
      expect(first.code).toBe(0);

      const beforeEdit = readFileSync(readme, "utf-8");
      const edited = beforeEdit.replace(
        "The first paragraph explains how the router picks a device for every job.",
        "A totally different first paragraph that changes the English prose.",
      );
      expect(edited).not.toBe(beforeEdit);
      writeFileSync(readme, edited, "utf-8");

      const second = await runTranslateAll(["--no-cache", "--concurrency=3", "--languages=ja"]);
      expect(second.code).toBe(0);
      const summary = parseSummary(second.stdout);

      const zh = summary.results.find((r: { lang: string }) => r.lang === "zh");
      expect(zh.status).toBe("kept-linked");
      expect(zh.staleSource).toBe(true);
      expect(summary.staleSource.map((s: { lang: string }) => s.lang)).toContain("zh");
      expect(summary.failed).toBe(0);
      expect(summary.navBarCheck.ok).toBe(true);
      expect(summary.navBarCheck.presentInNavBar).toContain("zh");
      expect(second.stderr).toContain("stale-source");

      const srcAfter = readFileSync(readme, "utf-8");
      expect(srcAfter).toContain('href="README.zh.md"');
    } finally {
      cleanup();
    }
  }, 30_000);

  it("--help documents --languages=", async () => {
    setup();
    try {
      const r = await runTranslateAll(["--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("--languages=");
    } finally {
      cleanup();
    }
  }, 15_000);
});
