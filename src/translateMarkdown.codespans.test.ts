/**
 * Round-trip test — inline code spans must survive translation byte-for-byte.
 *
 * Regression guard for the ai-rpg-engine README.hi.md defect: TranslateGemma
 * transliterated the identifiers inside inline code spans, so the shipped Hindi
 * README told readers to run `रन <पथ>` instead of `run <path>`, pass
 * `--चेकपॉइंट` instead of `--checkpoint`, and `npm install @ai-rpg-इंजन/कोर`
 * instead of `@ai-rpg-engine/core`. 122 spans across three files, shipped for at
 * least one release. Fenced blocks were fine — `segmentMarkdown` protects them;
 * inline spans had no protection at all.
 *
 * The mock below is the failure, not a stand-in for it: it transliterates every
 * ASCII letter it is handed. If masking regresses, these tests fail the same way
 * the real pipeline did.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

/** Crude but faithful: map ASCII letters to Devanagari, like the model did. */
const transliterate = (s: string) =>
  s.replace(/[a-z]/gi, (ch) => String.fromCharCode(0x0915 + (ch.toLowerCase().charCodeAt(0) - 97)));

vi.mock("./translate.js", () => ({
  translateBatch: vi.fn(async (items: Array<{ text: string }>) => ({
    translations: items.map((it) => transliterate(it.text)),
    model: "mock-transliterator",
    ollamaCalls: 1,
    durationMs: 0,
  })),
}));

import { translateMarkdown, splitTableCells } from "./translateMarkdown.js";
import { translateBatch } from "./translate.js";
import { extractCodeSpans } from "./codeSpans.js";

const DEVANAGARI = /[ऀ-ॿ]/;
const inlineSpans = (md: string) => extractCodeSpans(md);

describe("translateMarkdown — inline code-span protection", () => {
  beforeEach(() => {
    vi.mocked(translateBatch).mockClear();
  });

  it("keeps identifiers in the source script even when the model transliterates everything", async () => {
    const md = [
      "# AI RPG Engine",
      "",
      "Run `run <path>` to play, and pass `--checkpoint` to resume.",
      "",
      "Install `@ai-rpg-engine/core` and `@ai-rpg-engine/modules` from npm.",
      "",
      "| Verb | Notes |",
      "| --- | --- |",
      "| Combat | Composed by `buildCombatStack` at pack-load time. |",
    ].join("\n");

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    // Every identifier comes back exactly as authored.
    for (const span of [
      "`run <path>`",
      "`--checkpoint`",
      "`@ai-rpg-engine/core`",
      "`@ai-rpg-engine/modules`",
      "`buildCombatStack`",
    ]) {
      expect(result.markdown).toContain(span);
    }

    // And no code span anywhere carries the target script — the assertion the
    // shipped README.hi.md would have failed 105 times.
    const contaminated = inlineSpans(result.markdown).filter((s) => DEVANAGARI.test(s));
    expect(contaminated).toEqual([]);

    // The prose around them WAS translated, proving the pipeline really ran and
    // this is not a "nothing happened" pass.
    expect(DEVANAGARI.test(result.markdown)).toBe(true);
  });

  it("never hands a raw code span to the model", async () => {
    const md = "Install `@ai-rpg-engine/ledger-adapter` before settling a checkpoint.";
    await translateMarkdown(md, "en", "hi", { cache: false });

    const sent = vi.mocked(translateBatch).mock.calls.flatMap(([items]) => items.map((i) => i.text));
    expect(sent.some((t) => t.includes("`"))).toBe(false);
    expect(sent.some((t) => t.includes("@ai-rpg-engine"))).toBe(false);
    // What it saw instead was the placeholder.
    expect(sent.some((t) => t.includes("⟦0⟧"))).toBe(true);
  });

  it("falls back to source text when the model destroys the placeholders", async () => {
    // A model that drops the placeholder loses the identifier entirely. Shipping
    // untranslated prose is the honest outcome; shipping a sentence that quietly
    // lost its `npm install` target is not.
    // The segment is retried once on its own, so the model destroys it twice here.
    for (let i = 0; i < 2; i++) {
      vi.mocked(translateBatch).mockResolvedValueOnce({
        translations: ["प्लेसहोल्डर गायब"],
        model: "mock",
        ollamaCalls: 1,
        durationMs: 0,
      });
    }

    const md = "Install `@ai-rpg-engine/core` first.";
    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toBe(md);
    expect(result.warnings.join("\n")).toMatch(/placeholders did not survive/);
    expect(result.retries).toBe(1);
    expect(result.fallbacks[0]).toMatchObject({ retried: true, recovered: false });
    expect(result.fallbacks[0]!.reason).toContain("placeholders");
  });

  it("recovers on the retry when the second answer keeps the placeholders", async () => {
    vi.mocked(translateBatch).mockResolvedValueOnce({
      translations: ["प्लेसहोल्डर गायब"],
      model: "mock",
      ollamaCalls: 1,
      durationMs: 0,
    });

    const md = "Install `@ai-rpg-engine/core` first.";
    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toContain("`@ai-rpg-engine/core`");
    expect(result.markdown).not.toBe(md);
    expect(result.retries).toBe(1);
    expect(result.fallbacks[0]).toMatchObject({ retried: true, recovered: true });
  });

  it("still protects spans inside headings and table cells", async () => {
    const md = [
      "## The `reconcile()` pass",
      "",
      "| Package | Purpose |",
      "| --- | --- |",
      "| `@ai-rpg-engine/equipment` | Chronicle via `item-chronicle-core` at tick time. |",
    ].join("\n");

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toContain("`reconcile()`");
    expect(result.markdown).toContain("`item-chronicle-core`");
    expect(inlineSpans(result.markdown).filter((s) => DEVANAGARI.test(s))).toEqual([]);
  });

  it("leaves a fenced block untouched and still protects the prose around it", async () => {
    const md = [
      "Call `createGame()` like so:",
      "",
      "```ts",
      "const game = createGame({ starter: 'starter-pirate' });",
      "```",
    ].join("\n");

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toContain("const game = createGame({ starter: 'starter-pirate' });");
    expect(result.markdown).toContain("`createGame()`");
  });

  it("dedups sentences that differ only in which identifier they name", async () => {
    // Masking collapses these to one unique text, so the model is called once
    // and each sentence restores its own span. A regression here shows up as a
    // second batch item, not as wrong output.
    const md = ["Pass `--checkpoint` to resume.", "", "Pass `--list-checkpoints` to resume."].join(
      "\n",
    );

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    const sent = vi.mocked(translateBatch).mock.calls.flatMap(([items]) => items.map((i) => i.text));
    expect(sent).toHaveLength(1);
    expect(result.deduplicated).toBe(1);
    expect(result.markdown).toContain("`--checkpoint`");
    expect(result.markdown).toContain("`--list-checkpoints`");
  });

  it("keeps source text when the model wraps a placeholder in backticks", async () => {
    const md = "Run `first_cmd` in sequence.";
    for (let i = 0; i < 2; i++) {
      vi.mocked(translateBatch).mockResolvedValueOnce({
        translations: ["चलाएँ `⟦0⟧` क्रम में।"],
        model: "mock",
        ollamaCalls: 1,
        durationMs: 0,
      });
    }

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toBe(md);
    expect(result.warnings.join("\n")).toMatch(/placeholders did not survive/);
  });

  it("translates lines containing double-backtick code spans with spans byte-equal", async () => {
    const md = "Use ``x`` and ``foo `bar` baz`` to start the local server today.";
    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.untranslated).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.markdown).toContain("``x``");
    expect(result.markdown).toContain("``foo `bar` baz``");
    expect(inlineSpans(result.markdown)).toEqual(["``x``", "``foo `bar` baz``"]);
    expect(inlineSpans(result.markdown).filter((s) => DEVANAGARI.test(s))).toEqual([]);
    expect(DEVANAGARI.test(result.markdown)).toBe(true);
  });

  it("keeps escaped table pipes inside a code span byte-for-byte (#69)", async () => {
    // The #69 defect: a command-table cell `cast-preset save\|list\|apply\|delete` came
    // back with a space after each backslash (`save\ | list\ ...`), unescaping the pipes
    // and splitting the row into extra columns in every language. `\|` in the literals is
    // a literal backslash + pipe. The transliterating mock stands in for the model.
    const md = [
      "| Command | Notes |",
      "| --- | --- |",
      "| `cast-preset save\\|list\\|apply\\|delete` | Manage casting presets. |",
      "| `new <file\\|folder>` | Scaffold a file or folder. |",
    ].join("\n");

    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    // The two spans come back exactly as authored — backslash-pipes intact, no spaces inserted.
    expect(result.markdown).toContain("`cast-preset save\\|list\\|apply\\|delete`");
    expect(result.markdown).toContain("`new <file\\|folder>`");
    expect(inlineSpans(result.markdown)).toEqual([
      "`cast-preset save\\|list\\|apply\\|delete`",
      "`new <file\\|folder>`",
    ]);
    // No `\ |` unescaped pipe-with-space leaked out: the defect inserted a space after each
    // backslash, which is what unescapes the pipe and splits the row into extra columns.
    expect(result.markdown).not.toMatch(/\\ \|/);
    // The table keeps its shape: two code-span rows plus a header and separator, and each data
    // row splits into exactly two cells once the escaped pipes are honoured (splitTableCells).
    const rows = result.markdown.split("\n").filter((l) => l.startsWith("|"));
    expect(rows).toHaveLength(4);
    for (const line of rows.filter((l) => l.includes("cast-preset") || l.includes("<file"))) {
      expect(splitTableCells(line)).toHaveLength(2);
    }
  });

  it("does not translate a <placeholder> that lives inside a code span (#69)", async () => {
    // `<file\|folder>` inside a code span is literal text, not a token to localize; #69 saw it
    // become `<archivo\|carpeta>`, `<fichier\|dossier>`, `<ファイル\|フォルダ>` and so on. It must
    // survive byte-for-byte and carry none of the target script, while the prose around it is translated.
    const md = "Run `new <file\\|folder>` to scaffold a new entry before you start.";
    const result = await translateMarkdown(md, "en", "hi", { cache: false });

    expect(result.markdown).toContain("`new <file\\|folder>`");
    expect(inlineSpans(result.markdown)).toEqual(["`new <file\\|folder>`"]);
    expect(inlineSpans(result.markdown).filter((s) => DEVANAGARI.test(s))).toEqual([]);
    // Proof the pipeline really ran rather than passing on a no-op: the prose was translated.
    expect(DEVANAGARI.test(result.markdown)).toBe(true);
  });
});
