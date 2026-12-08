/**
 * Property-based fuzz tests (fast-check) across core glossary, chunking,
 * markdown-preservation, protected-term, and parser entrypoints.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cacheKey, canonicalWhitespace } from "./cache.js";
import {
  codeSpansMatch,
  containsCodePlaceholder,
  escapeForTerminal,
  extractCodeSpans,
  findInlineCodeSpans,
  maskCodeSpans,
  restoreCodeSpans,
  strayBacktickCount,
} from "./codeSpans.js";
import { PolyglotError } from "./errors.js";
import { buildGlossaryHint, SOFTWARE_GLOSSARY, type GlossaryEntry } from "./glossary.js";
import { LANGUAGES, resolveLanguage } from "./languages.js";
import { estimateTokens, parseModelContextTag } from "./numCtx.js";
import { pinKey } from "./pins.js";
import { polish, polishCell, polishHeading } from "./polish.js";
import {
  DEFAULT_PROTECTED_TERMS,
  buildProtectedTerms,
  findProtectedSpans,
} from "./protectedTerms.js";
import {
  cellNumbersMatch,
  checkLinks,
  checkPlaceholders,
  checkSegment,
  extractLinks,
  extractRefDefinitions,
  normalizeDigits,
  numberMultiset,
} from "./survival.js";
import { chunkText, getChunkSize } from "./translate.js";
import {
  TRANSLATE_ALL_LANGUAGES,
  buildNavBar,
  buildSourceShaMarker,
  computeSourceContentHash,
  extractSourceShaMarker,
  injectNavBar,
  parseWriteReceipt,
  upsertSourceShaMarker,
} from "./translateAll.js";
import {
  collectUnits,
  parseTable,
  reassembleTable,
  segmentMarkdown,
  splitTableCells,
} from "./translateMarkdown.js";
import { isValidTranslation, validateTranslation } from "./validate.js";

const markdownAtomArb = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.constantFrom(
    "`code`",
    "``multi `tick` span```",
    "``unclosed",
    "```ts\nconst x = 1;\n```",
    "<!-- comment -->",
    "<!-- multi\nline -->",
    "# Heading",
    "## Subheading [link](#heading)",
    "> blockquote line",
    "---",
    "[link](https://example.com/Foo_(bar))",
    "[ref][label]",
    "[label]: https://example.com \"title\"",
    "![img](assets/logo.png)",
    "| col1 | col2 |\n| --- | --- |\n| 218 of 224 | `cmd \\| flag` |",
    "218 of 224",
    "XLS-30 DepositAuth gemma4:31b",
    "⟦0⟧",
    "⟦abc⟧",
    "⟦",
    "⟧",
    "\n\n",
    "\r\n",
    "\\",
    "(",
    ")",
    "[",
    "]",
  ),
);

const markdownDocArb = fc
  .array(markdownAtomArb, { minLength: 0, maxLength: 14 })
  .map((parts) => parts.join(""));

const safeTextNoPlaceholderArb = markdownDocArb.filter((s) => !containsCodePlaceholder(s));

describe("fast-check property fuzzing", () => {
  describe("glossary", () => {
    const entryArb: fc.Arbitrary<GlossaryEntry> = fc.record({
      term: fc.string({ minLength: 1, maxLength: 20 }),
      translations: fc.dictionary(
        fc.constantFrom("ja", "zh", "es", "fr", "hi", "it", "pt", "pt-BR"),
        fc.string({ minLength: 1, maxLength: 20 }),
      ),
    });

    it("buildGlossaryHint is deterministic and only emits terms present in source", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 200 }),
          fc.constantFrom("ja", "zh", "es", "fr", "hi", "it", "pt", "pt-BR", "xx-YY", ""),
          fc.array(entryArb, { maxLength: 8 }),
          (text, lang, custom) => {
            const glossary = [...SOFTWARE_GLOSSARY, ...custom];
            const first = buildGlossaryHint(text, lang, glossary);
            const second = buildGlossaryHint(text, lang, glossary);
            expect(first).toBe(second);

            if (first !== "") {
              const lower = text.toLowerCase();
              const langBase = lang.split("-")[0].toLowerCase();
              const lines = first
                .trim()
                .split("\n")
                .slice(1);
              expect(lines.length).toBeGreaterThan(0);
              for (const line of lines) {
                expect(line).toMatch(/^".*" → ".*"$/);
              }
              for (const entry of glossary) {
                const tr = entry.translations[langBase] ?? entry.translations[lang];
                if (tr && lower.includes(entry.term.toLowerCase())) {
                  expect(first).toContain(`"${entry.term}" → "${tr}"`);
                }
              }
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe("chunking", () => {
    it("chunkText terminates, respects maxChars, and preserves non-whitespace content", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 400 }),
          fc.integer({ min: 1, max: 200 }),
          (text, maxChars) => {
            const chunks = chunkText(text, maxChars);
            expect(chunks.length).toBeGreaterThanOrEqual(1);
            for (const c of chunks) {
              expect(c.length).toBeLessThanOrEqual(maxChars);
            }
            const origCompact = text.replace(/\s+/g, "");
            const chunkCompact = chunks.join("").replace(/\s+/g, "");
            expect(chunkCompact).toBe(origCompact);
          },
        ),
        { numRuns: 200 },
      );
    });

    it("getChunkSize always returns a positive safe chunk bound", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 60 }), (model) => {
          const size = getChunkSize(model);
          expect(size).toBeGreaterThanOrEqual(2000);
          expect(size).toBeLessThanOrEqual(6000);
        }),
        { numRuns: 100 },
      );
    });

    it("handles sentence punctuation at maxChars boundary without exceeding maxChars", () => {
      expect(chunkText(" .", 1)).toEqual(["", "."]);
      expect(chunkText("aaaaa. bbbbb", 6)).toEqual(["aaaaa.", "bbbbb"]);
      expect(() => chunkText("abc", 0)).toThrow(RangeError);
    });
  });

  describe("code spans and markdown preservation", () => {
    it("findInlineCodeSpans returns sorted non-overlapping exact-slice spans", () => {
      fc.assert(
        fc.property(markdownDocArb, (text) => {
          const spans = findInlineCodeSpans(text);
          let lastEnd = 0;
          for (const s of spans) {
            expect(s.start).toBeGreaterThanOrEqual(lastEnd);
            expect(s.end).toBeGreaterThan(s.start);
            expect(s.end).toBeLessThanOrEqual(text.length);
            expect(text.slice(s.start, s.end)).toBe(s.span);
            expect(s.span).not.toContain("\n");
            lastEnd = s.end;
          }
          expect(extractCodeSpans(text)).toEqual(spans.map((s) => s.span));
          expect(strayBacktickCount(text)).toBeGreaterThanOrEqual(0);
        }),
        { numRuns: 200 },
      );
    });

    it("maskCodeSpans + restoreCodeSpans round-trips arbitrary placeholder-free text", () => {
      fc.assert(
        fc.property(safeTextNoPlaceholderArb, (text) => {
          const masked = maskCodeSpans(text);
          const restored = restoreCodeSpans(masked.text, masked.spans);
          expect(restored.intact).toBe(true);
          expect(restored.text).toBe(text);
          expect(
            codeSpansMatch(extractCodeSpans(text), restored.text, strayBacktickCount(text)),
          ).toBe(true);
        }),
        { numRuns: 200 },
      );
    });

    it("maskCodeSpans with DEFAULT_PROTECTED_TERMS preserves code spans and restores intact", () => {
      fc.assert(
        fc.property(safeTextNoPlaceholderArb, (text) => {
          const masked = maskCodeSpans(text, DEFAULT_PROTECTED_TERMS);
          const restored = restoreCodeSpans(masked.text, masked.spans);
          expect(restored.intact).toBe(true);
          expect(
            codeSpansMatch(extractCodeSpans(text), restored.text, strayBacktickCount(text)),
          ).toBe(true);
        }),
        { numRuns: 200 },
      );
    });

    it("escapeForTerminal enforces maxLen and strips control and bidi characters", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 120 }),
          fc.integer({ min: 0, max: 120 }),
          (value, maxLen) => {
            const escaped = escapeForTerminal(value, maxLen);
            expect(escaped.length).toBeLessThanOrEqual(maxLen);
            expect(escaped).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff\ufff9-\ufffb]/);
          },
        ),
        { numRuns: 150 },
      );
    });

    it("segmentMarkdown and collectUnits handle arbitrary markdown without throwing", () => {
      fc.assert(
        fc.property(markdownDocArb, (md) => {
          const segments = segmentMarkdown(md);
          expect(Array.isArray(segments)).toBe(true);
          for (const seg of segments) {
            expect(["protected", "html-tagline", "heading", "text", "table"]).toContain(seg.type);
          }
          const units = collectUnits(segments);
          for (const unit of units) {
            expect(unit.segIndex).toBeGreaterThanOrEqual(0);
            expect(unit.segIndex).toBeLessThan(segments.length);
          }
        }),
        { numRuns: 150 },
      );
      expect(segmentMarkdown("---not-an-hr")).toEqual([{ type: "text", text: "---not-an-hr" }]);
      expect(segmentMarkdown("---POLYGLOT_SEP---")).toEqual([
        { type: "text", text: "---POLYGLOT_SEP---" },
      ]);
    });

    it("parseTable + reassembleTable with no edits preserves valid GFM table rows", () => {
      const cellContentArb = fc
        .string({ maxLength: 20 })
        .map((s) => s.replace(/[|\r\n`\\]/g, "x"));
      const tableRowArb = fc
        .array(cellContentArb, { minLength: 1, maxLength: 5 })
        .map((cells) => `| ${cells.join(" | ")} |`);
      const tableArb = fc
        .array(tableRowArb, { minLength: 1, maxLength: 5 })
        .map((rows) => rows.join("\n"));

      fc.assert(
        fc.property(tableArb, (tableText) => {
          const { parsed } = parseTable(tableText);
          const rebuilt = reassembleTable(parsed, new Map());
          expect(rebuilt).toBe(tableText);
        }),
        { numRuns: 100 },
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 100 }), (row) => {
          const cells = splitTableCells(row);
          expect(Array.isArray(cells)).toBe(true);
        }),
        { numRuns: 100 },
      );
    });
  });

  describe("protected terms and survival parsers", () => {
    it("findProtectedSpans produces non-overlapping ordered slices outside blocked ranges", () => {
      fc.assert(
        fc.property(
          markdownDocArb,
          fc.array(
            fc.tuple(fc.nat({ max: 100 }), fc.nat({ max: 100 })).map(([a, b]) =>
              a <= b ? ([a, b] as const) : ([b, a] as const),
            ),
            { maxLength: 5 },
          ),
          (text, blocked) => {
            const matches = findProtectedSpans(text, DEFAULT_PROTECTED_TERMS, blocked);
            let cursor = 0;
            for (const m of matches) {
              expect(m.start).toBeGreaterThanOrEqual(cursor);
              expect(m.end).toBeGreaterThan(m.start);
              expect(m.end).toBeLessThanOrEqual(text.length);
              expect(text.slice(m.start, m.end)).toBe(m.source);
              for (const [b0, b1] of blocked) {
                expect(m.start < b1 && m.end > b0).toBe(false);
              }
              cursor = m.end;
            }
          },
        ),
        { numRuns: 150 },
      );
    });

    it("buildProtectedTerms rejects invalid terms or regexes with CONFIG_ERROR", () => {
      fc.assert(
        fc.property(fc.array(fc.string({ minLength: 1, maxLength: 12 }), { maxLength: 5 }), (terms) => {
          const set = buildProtectedTerms({ terms });
          expect(set.rules.length).toBeGreaterThanOrEqual(terms.length);
        }),
        { numRuns: 80 },
      );

      expect(() => buildProtectedTerms({ terms: [""] })).toThrow(PolyglotError);
      expect(() => buildProtectedTerms({ patterns: ["["] })).toThrow(PolyglotError);
    });

    it("normalizeDigits is idempotent and cellNumbersMatch is reflexive", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 120 }), (text) => {
          const norm1 = normalizeDigits(text);
          const norm2 = normalizeDigits(norm1);
          expect(norm2).toBe(norm1);
          expect(numberMultiset(text)).toEqual(numberMultiset(norm1));
          expect(cellNumbersMatch(text, text)).toBe(true);
          expect(cellNumbersMatch(text, norm1)).toBe(true);
        }),
        { numRuns: 150 },
      );
    });

    it("extractLinks and extractRefDefinitions never throw and self-survival checks pass", () => {
      const noCountTerms = buildProtectedTerms({ nOfM: false });
      fc.assert(
        fc.property(markdownDocArb, (md) => {
          const defs = extractRefDefinitions(md);
          const links = extractLinks(md, defs);
          expect(links.anchorCount).toBeGreaterThanOrEqual(0);
          expect(checkLinks(md, md, "es")).toEqual([]);
          expect(checkPlaceholders(md, md, "es")).toEqual([]);
          expect(checkSegment(md, md, "es", { terms: noCountTerms, isCell: true })).toEqual([]);
          if (!containsCodePlaceholder(md)) {
            const masked = maskCodeSpans(md);
            const restored = restoreCodeSpans(masked.text, masked.spans);
            expect(checkSegment(md, restored.text, "es", { terms: noCountTerms, isCell: true })).toEqual([]);
          }
        }),
        { numRuns: 150 },
      );
    });
  });

  describe("parsers, hashing, validation, and polish", () => {
    it("SHA markers, nav bar hash invariance, and write receipts parse cleanly", () => {
      const hex64Arb = fc
        .array(fc.constantFrom(..."0123456789abcdef"), { minLength: 64, maxLength: 64 })
        .map((c) => c.join(""));
      const navBar = buildNavBar(TRANSLATE_ALL_LANGUAGES, new Set(["ja", "es"]));
      const nonEmptyDocArb = markdownDocArb.filter((md) => md.trim().length > 0);

      fc.assert(
        fc.property(nonEmptyDocArb, hex64Arb, (md, sha) => {
          const marker = buildSourceShaMarker(sha);
          expect(extractSourceShaMarker(marker)).toBe(sha);

          const withNav = injectNavBar(md, navBar);
          expect(computeSourceContentHash(withNav)).toBe(computeSourceContentHash(md));

          const upserted = upsertSourceShaMarker(withNav, sha);
          expect(extractSourceShaMarker(upserted)).toBe(sha);
        }),
        { numRuns: 100 },
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 120 }), (line) => {
          const receipt = parseWriteReceipt(line);
          if (receipt !== null) {
            expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
            expect(receipt.relPath.length).toBeGreaterThan(0);
          }
        }),
        { numRuns: 150 },
      );
    });

    it("cacheKey and pinKey normalize whitespace and language casing", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 120 }),
          fc.constantFrom("ja", "JA", "es", "ES", "pt-BR", "pt-br"),
          (text, lang) => {
            const crlf = text.replace(/\r?\n/g, "\r\n");
            const lf = text.replace(/\r?\n/g, "\n");
            expect(canonicalWhitespace(crlf)).toBe(canonicalWhitespace(lf));
            expect(pinKey(crlf, lang)).toBe(pinKey(lf, lang.toLowerCase()));
            expect(cacheKey(text, lang, "translategemma:27b")).toMatch(/^[a-f0-9]{16}$/);
          },
        ),
        { numRuns: 100 },
      );
    });

    it("polish, validateTranslation, parseModelContextTag, and resolveLanguage handle arbitrary inputs", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 200 }), (text) => {
          const p = polish(text);
          const ph = polishHeading(text);
          const pc = polishCell(text);
          expect(typeof p).toBe("string");
          expect(typeof ph).toBe("string");
          expect(pc).not.toContain("\n");
          expect(estimateTokens(text)).toBeGreaterThanOrEqual(0);
          const ctx = parseModelContextTag(text);
          if (ctx !== undefined) expect(ctx).toBeGreaterThanOrEqual(1024);
        }),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(
          fc.string({ maxLength: 100 }),
          fc.string({ maxLength: 100 }),
          (src, tgt) => {
            if (tgt.trim().length === 0) {
              expect(() => validateTranslation(src, tgt, "en", "es")).toThrow(PolyglotError);
              expect(isValidTranslation(src, tgt, "en", "es")).toBe(false);
            } else {
              const res = validateTranslation(src, tgt, "en", "es");
              expect(res.valid).toBe(res.warnings.length === 0);
            }
          },
        ),
        { numRuns: 120 },
      );

      fc.assert(
        fc.property(fc.constantFrom(...LANGUAGES), (lang) => {
          expect(resolveLanguage(lang.code.toUpperCase())).toEqual(lang);
          expect(resolveLanguage(lang.name.toLowerCase())).toEqual(lang);
        }),
        { numRuns: 60 },
      );
    });
  });
});
