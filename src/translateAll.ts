/**
 * Multi-language translation orchestrator.
 *
 * Translates markdown content into multiple languages concurrently,
 * with optional language nav bar injection. This is the engine behind
 * the `translate_all` MCP tool and the `scripts/translate-all.mjs` CLI.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { translateMarkdown, type TranslateMarkdownOptions } from "./translateMarkdown.js";
import { OllamaClient } from "./ollama.js";
import { Semaphore } from "./semaphore.js";
import {
  loadPolyglotColabConfig,
  runShardedColabLanguages,
  type PolyglotColabConfig,
} from "./colab.js";
import type { ColabExecutor } from "@mcptoolshop/colab-compute";
import type { ProtectedTermSet } from "./protectedTerms.js";
import type { PinFile } from "./pins.js";
import {
  LostSpanError,
  UntranslatedError,
  type LostSpan,
  type LostSpanPolicy,
  type SegmentFallback,
  type UntranslatedPolicy,
  type UntranslatedSegment,
} from "./survival.js";

// ─── Language definitions ─────────────────────────────────────────

export interface TargetLanguage {
  code: string;
  name: string;
  label: string;
  /** Override output file suffix (e.g. "pt-BR" instead of "pt"). */
  file?: string;
}

/** Default set of translation targets — matches scripts/translate-all.mjs. */
export const TRANSLATE_ALL_LANGUAGES: TargetLanguage[] = [
  { code: "ja", name: "Japanese", label: "日本語" },
  { code: "zh", name: "Chinese (Simplified)", label: "中文" },
  { code: "es", name: "Spanish", label: "Español" },
  { code: "fr", name: "French", label: "Français" },
  { code: "hi", name: "Hindi", label: "हिन्दी" },
  { code: "it", name: "Italian", label: "Italiano" },
  { code: "pt", name: "Portuguese", label: "Português (BR)", file: "pt-BR" },
];

// ─── Types ────────────────────────────────────────────────────────

/** Per-language status values reported by `scripts/translate-all.mjs`. */
export type CliLanguageStatus =
  | "ok"
  | "lost-span"
  | "untranslated"
  | "written-after-error"
  | "written-unverified"
  | "kept-linked"
  | "error";

/** Distinct outcome logged when a child printed a verified receipt and was killed after silence (#59). */
export const DONE_AFTER_SILENCE = "DONE_AFTER_SILENCE" as const;

/** Default post-receipt silence window (15 s) before `scripts/translate-all.mjs` treats a silent child with a verified on-disk SHA-256 as done (#59). */
export const DEFAULT_POST_WRITE_SILENCE_MS = 15_000;


export interface TranslateAllOptions {
  /** Source language code (default: "en"). */
  sourceLang?: string;
  /** Subset of target language codes to translate. Defaults to all 7. */
  targetLangs?: string[];
  /** Ollama model override. */
  model?: string;
  /** Max concurrent language translations (default: 2). */
  concurrency?: number;
  /** Inject a language nav bar at the top of each output. */
  navBar?: boolean;
  /** Progress callback — called after each language completes. */
  onProgress?: (completed: number, total: number, lang: string) => void;
  /** Protected-term set (default: the built-in defaults; there is no file path here). */
  terms?: ProtectedTermSet;
  /** Pinned translations, which win over the model (default: none). */
  pins?: PinFile;
  /**
   * "report" (default) lists lost protected spans per language; "fail" turns
   * a language with any into an error.
   */
  onLostSpan?: LostSpanPolicy;
  /**
   * "report" (default) lists prose that came back in English after its retry
   * with each language; "fail" turns a language with any into an error.
   */
  onUntranslated?: UntranslatedPolicy;
  /** Explicit Google Colab config override (defaults to `POLYGLOT_PROVIDER=colab` env). */
  colab?: PolyglotColabConfig;
  /** Test seam for zero-spend Colab sharding tests. */
  colabExecutor?: ColabExecutor;
}

export interface TranslateAllLanguageResult {
  lang: string;
  name: string;
  status: "ok" | "error";
  /** Output filename suffix (e.g. "ja", "pt-BR"). */
  fileSuffix: string;
  /** Translated markdown content (undefined on error). */
  markdown?: string;
  /** Error message (undefined on success). */
  error?: string;
  /** Protected spans the translation lost (the survival check). */
  lostSpans?: LostSpan[];
  /** Prose lines still English after the segment's retry. */
  untranslated?: UntranslatedSegment[];
  /** Segments that left the plain batch path, with why and whether the retry recovered them. */
  fallbacks?: SegmentFallback[];
  durationMs: number;
}

export interface TranslateAllResult {
  results: TranslateAllLanguageResult[];
  succeeded: number;
  failed: number;
  durationMs: number;
}

// ─── Nav bar builder, structural verifier & checker ──────────────

export interface NavBarCheckResult {
  ok: boolean;
  /** Target language codes whose `README.<file>.md` exists on disk. */
  written: string[];
  /** Target language codes found in the source README's language nav bar. */
  presentInNavBar: string[];
  /** Target language codes whose file was written on disk but are missing from the source README's nav bar. */
  missingFromNavBar: string[];
  /** Named refusal code (`NAV_BAR_INCOMPLETE`) when `ok` is false. */
  refusalCode?: "NAV_BAR_INCOMPLETE";
  /** Human-readable refusal message (`REFUSED: NAV_BAR_INCOMPLETE: ...`) when `ok` is false. */
  why?: string;
}

export interface MarkdownStructure {
  /** Count of ATX headings (`#` .. `######`) outside fenced code blocks and top nav bar. */
  headingCount: number;
  /** Count of fenced code blocks outside top nav bar. */
  codeBlockCount: number;
  /** Raw fenced code blocks (normalized to LF) in document order. */
  codeBlocks: string[];
  /** Whether a fenced code block was left unclosed at EOF. */
  unclosedFence: boolean;
  /** Remaining body text after stripping top nav bar block(s). */
  bodyText: string;
}

export interface WriteReceipt {
  /** Relative path printed on the `POLYGLOT_WRITTEN` line (e.g. `README.ja.md`). */
  path: string;
  /** Lowercase hex SHA-256 of the bytes written by the child. */
  sha256: string;
}

export interface TranslationVerificationResult {
  verified: boolean;
  exists: boolean;
  writtenThisRun: boolean;
  nonEmpty: boolean;
  headingCount: { source: number; candidate: number };
  codeBlockCount: { source: number; candidate: number };
  codeBlocksByteIdentical: boolean;
  failedChecks: string[];
  failed_checks: string[];
  diskSha256?: string;
  receiptSha256?: string | null;
}

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^#{1,6}\s+\S/;

function isNavBarBlockAt(lines: string[], i: number): boolean {
  if (!/^<p\s+align="center">/.test(lines[i]?.trim() ?? "")) return false;
  for (let j = i; j < Math.min(i + 5, lines.length); j++) {
    if (/href="README\.\w/.test(lines[j]) || /href="README\.md"/.test(lines[j])) {
      return true;
    }
    if (lines[j].includes("</p>")) break;
  }
  return false;
}

export function stripLeadingNavBarLines(lines: string[]): string[] {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      i++;
      continue;
    }
    if (isNavBarBlockAt(lines, i)) {
      while (i < lines.length && !lines[i].includes("</p>")) i++;
      i++; // skip the </p> line itself
      continue;
    }
    break;
  }
  return lines.slice(i);
}

/**
 * Parse structural metrics from a README markdown document:
 * ATX heading count (`#` .. `######` outside fenced code blocks) and
 * fenced code blocks (count and exact contents).
 */
export function parseMarkdownStructure(markdown: string): MarkdownStructure {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const bodyLines = stripLeadingNavBarLines(rawLines);

  const codeBlocks: string[] = [];
  const nonCodeLines: string[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceMarker = "";
  let currentBlock: string[] = [];

  for (const line of bodyLines) {
    if (!inFence) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        inFence = true;
        fenceChar = m[2][0];
        fenceMarker = fenceChar.repeat(m[2].length);
        currentBlock = [line];
        nonCodeLines.push("");
        continue;
      }
      nonCodeLines.push(line);
    } else {
      currentBlock.push(line);
      const stripped = line.trim();
      if (stripped.startsWith(fenceMarker) && stripped.replaceAll(fenceChar, "") === "") {
        codeBlocks.push(currentBlock.join("\n"));
        inFence = false;
        fenceChar = "";
        fenceMarker = "";
        currentBlock = [];
      }
    }
  }

  const unclosedFence = inFence && currentBlock.length > 0;
  if (unclosedFence) {
    codeBlocks.push(currentBlock.join("\n"));
  }

  let headingCount = 0;
  for (const line of nonCodeLines) {
    const stripped = line.trim();
    if (HEADING_RE.test(stripped)) {
      headingCount++;
    }
  }

  return {
    headingCount,
    codeBlockCount: codeBlocks.length,
    codeBlocks,
    unclosedFence,
    bodyText: bodyLines.join("\n"),
  };
}

/**
 * Parse the `POLYGLOT_WRITTEN <relative-path> <sha256-of-bytes-written>` line
 * emitted by `scripts/translate-readme.mjs` immediately after writing its file.
 */
export function parseWriteReceipt(stdout: string): WriteReceipt | null {
  const lines = stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.startsWith("POLYGLOT_WRITTEN "));
  if (lines.length === 0) return null;
  const raw = lines[lines.length - 1].slice("POLYGLOT_WRITTEN ".length).trim();
  const lastSpace = raw.lastIndexOf(" ");
  if (lastSpace <= 0) return null;
  const path = raw.slice(0, lastSpace).trim();
  const sha256 = raw.slice(lastSpace + 1).trim().toLowerCase();
  if (!path || !sha256) return null;
  return { path, sha256 };
}

/**
 * Check whether a `POLYGLOT_WRITTEN` receipt matches the current SHA-256 of
 * the file it names inside `readmeDir` (polyglot-mcp#59).
 */
export function doesReceiptMatchDisk(
  readmeDir: string,
  receipt: WriteReceipt | null | undefined
): boolean {
  if (!receipt || !receipt.path || !receipt.sha256) return false;
  const filePath = resolve(readmeDir, receipt.path);
  if (!existsSync(filePath)) return false;
  try {
    const diskBytes = readFileSync(filePath);
    const diskSha256 = createHash("sha256").update(diskBytes).digest("hex");
    return diskSha256 === receipt.sha256.trim().toLowerCase();
  } catch {
    return false;
  }
}


/**
 * Verify that translated markdown is non-empty and structurally whole against
 * the source markdown (same ATX heading count, same fenced code block count,
 * and every fenced code block byte-identical).
 */
export function verifyTranslatedMarkdown(
  sourceMarkdown: string,
  candidateMarkdown: string
): Omit<TranslationVerificationResult, "exists" | "writtenThisRun"> {
  const srcStruct = parseMarkdownStructure(sourceMarkdown);
  const candStruct = parseMarkdownStructure(candidateMarkdown);
  const failedChecks: string[] = [];

  const nonEmpty = candidateMarkdown.trim().length > 0 && candStruct.bodyText.trim().length > 0;
  if (!nonEmpty) {
    failedChecks.push("empty_file");
  }

  if (candStruct.headingCount !== srcStruct.headingCount) {
    failedChecks.push(
      `heading_count_mismatch (expected ${srcStruct.headingCount}, got ${candStruct.headingCount})`
    );
  }

  if (candStruct.codeBlockCount !== srcStruct.codeBlockCount) {
    failedChecks.push(
      `code_block_count_mismatch (expected ${srcStruct.codeBlockCount}, got ${candStruct.codeBlockCount})`
    );
  }

  if (candStruct.unclosedFence !== srcStruct.unclosedFence) {
    failedChecks.push("unclosed_code_block");
  }

  const mismatchIndices: number[] = [];
  const minBlocks = Math.min(srcStruct.codeBlocks.length, candStruct.codeBlocks.length);
  for (let idx = 0; idx < minBlocks; idx++) {
    const srcBytes = Buffer.from(srcStruct.codeBlocks[idx], "utf-8");
    const candBytes = Buffer.from(candStruct.codeBlocks[idx], "utf-8");
    if (!srcBytes.equals(candBytes)) {
      mismatchIndices.push(idx);
    }
  }

  if (mismatchIndices.length > 0) {
    failedChecks.push(`code_block_bytes_mismatch (index ${mismatchIndices.join(", ")})`);
  }

  const codeBlocksByteIdentical =
    candStruct.codeBlockCount === srcStruct.codeBlockCount &&
    candStruct.unclosedFence === srcStruct.unclosedFence &&
    mismatchIndices.length === 0;

  return {
    verified: failedChecks.length === 0,
    nonEmpty,
    headingCount: { source: srcStruct.headingCount, candidate: candStruct.headingCount },
    codeBlockCount: { source: srcStruct.codeBlockCount, candidate: candStruct.codeBlockCount },
    codeBlocksByteIdentical,
    failedChecks,
    failed_checks: failedChecks,
  };
}

/**
 * The basename(s) a `POLYGLOT_WRITTEN` receipt's `path` is allowed to carry for a
 * given target language. Almost every language has exactly one (`README.<code>.md`);
 * Portuguese is the exception — `scripts/translate-readme.mjs` always writes
 * `README.pt.md` first (the canonical target code `translate-all.mjs` passes its
 * child), and `translate-all.mjs` renames that to `README.pt-BR.md` (`lang.file`)
 * afterwards, so a receipt naming either form is the real file this run wrote.
 */
export function expectedReceiptBasenames(lang: TargetLanguage): string[] {
  const names = new Set<string>([`README.${lang.code}.md`]);
  if (lang.file) {
    names.add(`README.${lang.file}.md`);
  }
  return Array.from(names);
}

/**
 * Verify a written `README.<lang>.md` file on disk against the source `README.md`:
 * must exist, have a `POLYGLOT_WRITTEN` receipt whose SHA-256 equals the current
 * on-disk SHA-256 (written during this run), name the file this language was
 * expected to write (`expectedReceiptBasenames`, when given), be non-empty, and be
 * structurally whole against the source.
 */
export function verifyTranslatedFile(
  filePath: string,
  sourceMarkdown: string,
  receipt?: WriteReceipt | string | null,
  expectedBasenames?: string[] | null
): TranslationVerificationResult {
  if (!existsSync(filePath)) {
    const srcStruct = parseMarkdownStructure(sourceMarkdown);
    const failedChecks = ["missing_file"];
    return {
      verified: false,
      exists: false,
      writtenThisRun: false,
      nonEmpty: false,
      headingCount: { source: srcStruct.headingCount, candidate: 0 },
      codeBlockCount: { source: srcStruct.codeBlockCount, candidate: 0 },
      codeBlocksByteIdentical: false,
      failedChecks,
      failed_checks: failedChecks,
    };
  }

  const diskBytes = readFileSync(filePath);
  const diskSha256 = createHash("sha256").update(diskBytes).digest("hex");
  const rawReceiptSha = typeof receipt === "string" ? receipt : receipt?.sha256;
  const receiptSha256 = rawReceiptSha?.trim().toLowerCase() || null;
  const receiptPath = typeof receipt === "string" ? null : receipt?.path ?? null;

  const failedChecks: string[] = [];
  let writtenThisRun = false;
  if (!receiptSha256) {
    failedChecks.push("no_write_receipt");
  } else if (diskSha256 !== receiptSha256) {
    failedChecks.push("receipt_sha_mismatch");
  } else {
    writtenThisRun = true;
  }

  // A receipt can carry a valid SHA-256 for the *wrong* file — e.g. a ja child's
  // stdout interleaved with another language's POLYGLOT_WRITTEN line — which the
  // SHA check alone cannot catch (two different files rarely share a hash, but a
  // mismatched path is a stronger, cheap signal to check regardless).
  if (receiptPath && expectedBasenames && expectedBasenames.length > 0) {
    const receiptBasename = basename(receiptPath.replace(/\\/g, "/"));
    if (!expectedBasenames.includes(receiptBasename)) {
      failedChecks.push("receipt_path_mismatch");
      writtenThisRun = false;
    }
  }

  const candidateMarkdown = diskBytes.toString("utf-8");
  const mdRes = verifyTranslatedMarkdown(sourceMarkdown, candidateMarkdown);
  failedChecks.push(...mdRes.failedChecks);

  return {
    ...mdRes,
    exists: true,
    writtenThisRun,
    diskSha256,
    receiptSha256,
    verified: failedChecks.length === 0,
    failedChecks,
    failed_checks: failedChecks,
  };
}

/**
 * Resolve the full set of target language codes (`ALL_LANGUAGES`) that belong in
 * the README language nav bar:
 * 1. Target languages with a verified write receipt from this run (`verifiedThisRunCodes`).
 * 2. Target languages that were already linked in the source README's top nav bar,
 *    were not rejected for a receipt SHA mismatch in this run, and whose
 *    `README.<file>.md` still exists on disk and passes the structure check
 *    (`verifyTranslatedMarkdown`) against the source README.
 */
export function resolveNavBarLangCodes(
  readmeDir: string,
  sourceMarkdown: string,
  verifiedThisRunCodes: Iterable<string>,
  languages: TargetLanguage[] = TRANSLATE_ALL_LANGUAGES,
  rejectedReceiptCodes: Iterable<string> = []
): Set<string> {
  const verifiedSet = new Set(Array.from(verifiedThisRunCodes, (c) => c.toLowerCase()));
  const rejectedSet = new Set(Array.from(rejectedReceiptCodes, (c) => c.toLowerCase()));
  const sourceNavBlock = extractTopNavBarBlock(sourceMarkdown) ?? "";
  const navBarCodes = new Set<string>();

  for (const lang of languages) {
    const codeLower = lang.code.toLowerCase();
    if (verifiedSet.has(codeLower)) {
      navBarCodes.add(lang.code);
      continue;
    }
    if (rejectedSet.has(codeLower)) {
      continue;
    }
    const suffix = lang.file ?? lang.code;
    const expectedHref = `href="README.${suffix}.md"`;
    if (!sourceNavBlock.includes(expectedHref)) {
      continue;
    }
    const filePath = resolve(readmeDir, `README.${suffix}.md`);
    if (!existsSync(filePath)) {
      continue;
    }
    const candidateMarkdown = readFileSync(filePath, "utf-8");
    const mdCheck = verifyTranslatedMarkdown(sourceMarkdown, candidateMarkdown);
    if (mdCheck.verified) {
      navBarCodes.add(lang.code);
    }
  }

  return navBarCodes;
}

// ─── Stale-source marker (polyglot-mcp#68) ───────────────────────

/**
 * One HTML comment line, on its own, right after the top nav bar (or at the very
 * top of the file when there is none): `<!-- polyglot:source-sha256=<64 hex> -->`.
 * Written into a translated file whenever `scripts/translate-all.mjs` writes a
 * verified translation for it, holding the SHA-256 of the *source* `README.md`'s
 * content (nav bar stripped — see `computeSourceContentHash`) that translation was
 * produced from. A later run compares this against the current source's hash to
 * tell a kept, un-rerun translation that is still current from one whose source
 * prose has since moved on (`"stale-source"` — see `resolveKeptLinkedLanguages`),
 * without having to re-translate or drop it from the nav bar to find out.
 */
export const SOURCE_SHA_MARKER_RE = /^<!--\s*polyglot:source-sha256=([0-9a-f]{64})\s*-->\s*$/;

/** Build a `polyglot:source-sha256` marker comment line for the given hex SHA-256. */
export function buildSourceShaMarker(sha256: string): string {
  return `<!-- polyglot:source-sha256=${sha256.trim().toLowerCase()} -->`;
}

/**
 * Compute the SHA-256 of a source README's content with its top language nav bar
 * block stripped (`parseMarkdownStructure`'s `bodyText`), so injecting or updating
 * the nav bar across runs never changes this hash — only a change to the
 * translatable content does.
 */
export function computeSourceContentHash(sourceMarkdown: string): string {
  const body = parseMarkdownStructure(sourceMarkdown).bodyText;
  return createHash("sha256").update(Buffer.from(body, "utf-8")).digest("hex");
}

/**
 * Find the first `polyglot:source-sha256` marker comment anywhere in `markdown`
 * and return its hex SHA-256 (lowercased), or `null` if there is none — a
 * translation committed before this marker existed has none, and is never
 * treated as stale for that reason alone (see `resolveKeptLinkedLanguages`).
 */
export function extractSourceShaMarker(markdown: string): string | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  for (const line of normalized.split("\n")) {
    const m = SOURCE_SHA_MARKER_RE.exec(line.trim());
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * Remove any existing `polyglot:source-sha256` marker line from `markdown` and
 * insert a fresh one (for `sha256`) immediately after the top nav bar block, or
 * at the very top when there is none. Idempotent: upserting twice with the same
 * hash reproduces the same bytes.
 */
export function upsertSourceShaMarker(markdown: string, sha256: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const rest = stripLeadingNavBarLines(lines);
  const navLines = lines.slice(0, lines.length - rest.length);
  // stripLeadingNavBarLines also consumes the blank line(s) between the nav bar
  // and whatever follows; drop them from navLines too so re-serializing with a
  // fixed "\n\n" separator below is idempotent instead of growing on every call.
  while (navLines.length > 0 && navLines[navLines.length - 1].trim() === "") {
    navLines.pop();
  }
  const bodyLines = rest.filter((line) => !SOURCE_SHA_MARKER_RE.test(line.trim()));
  while (bodyLines.length > 0 && bodyLines[0].trim() === "") {
    bodyLines.shift();
  }
  const marker = buildSourceShaMarker(sha256);
  const navText = navLines.join("\n");
  const prefix = navText.length > 0 ? `${navText}\n\n` : "";
  return `${prefix}${marker}\n\n${bodyLines.join("\n")}`;
}

/** One already-linked, not-rerun-this-run language kept in the nav bar, with its staleness against the current source. */
export interface KeptLinkedLanguage {
  lang: string;
  file: string;
  /** `true` only when the file carries a `polyglot:source-sha256` marker whose hash differs from the current source's. */
  staleSource: boolean;
  /** Current source's content hash (`computeSourceContentHash`), for reference. */
  sourceHash: string;
  /** The kept file's own marker hash, or `null` when it has none (never flagged stale). */
  markerHash: string | null;
}

/**
 * Resolve the "kept-linked" languages for this run (polyglot-mcp#68): target
 * languages already included in the resolved nav bar set (`navBarLangCodes`,
 * from `resolveNavBarLangCodes`) that were **not** attempted this run
 * (`ranThisRunCodes`) — i.e. an already-linked, still-structurally-valid
 * translation a partial re-run left untouched. For each, checks the kept file's
 * `polyglot:source-sha256` marker (if any) against the current source's content
 * hash and reports `staleSource` without excluding it from the nav bar.
 */
export function resolveKeptLinkedLanguages(
  readmeDir: string,
  sourceMarkdown: string,
  navBarLangCodes: Iterable<string>,
  ranThisRunCodes: Iterable<string>,
  languages: TargetLanguage[] = TRANSLATE_ALL_LANGUAGES
): KeptLinkedLanguage[] {
  const navSet = new Set(Array.from(navBarLangCodes, (c) => c.toLowerCase()));
  const ranSet = new Set(Array.from(ranThisRunCodes, (c) => c.toLowerCase()));
  const sourceHash = computeSourceContentHash(sourceMarkdown);
  const out: KeptLinkedLanguage[] = [];

  for (const lang of languages) {
    const codeLower = lang.code.toLowerCase();
    if (!navSet.has(codeLower) || ranSet.has(codeLower)) continue;
    const suffix = lang.file ?? lang.code;
    const file = `README.${suffix}.md`;
    const filePath = resolve(readmeDir, file);
    if (!existsSync(filePath)) continue;
    const candidateMarkdown = readFileSync(filePath, "utf-8");
    const markerHash = extractSourceShaMarker(candidateMarkdown);
    const staleSource = markerHash !== null && markerHash !== sourceHash;
    out.push({ lang: lang.code, file, staleSource, sourceHash, markerHash });
  }

  return out;
}

/**
 * Extract the first language nav bar `<p align="center">...</p>` block from the
 * top of a markdown document, or `null` if no language nav bar block is present.
 */
export function extractTopNavBarBlock(markdown: string): string | null {
  const lines = markdown.split("\n");
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      i++;
      continue;
    }
    if (isNavBarBlockAt(lines, i)) {
      const blockLines: string[] = [];
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (lines[i].includes("</p>")) break;
        i++;
      }
      return blockLines.join("\n");
    }
    break;
  }
  return null;
}

/**
 * Check that the source README's language nav bar lists every target language
 * whose translated file was written (polyglot-mcp#65).
 *
 * @param sourceMarkdown Full contents of the source `README.md`.
 * @param writtenLangCodes Target language codes (e.g. `["ja", "zh", ...]`) whose `README.<file>.md` was written.
 * @param languages Target language definitions (defaults to `TRANSLATE_ALL_LANGUAGES`).
 */
export function checkSourceNavBar(
  sourceMarkdown: string,
  writtenLangCodes: Iterable<string>,
  languages: TargetLanguage[] = TRANSLATE_ALL_LANGUAGES
): NavBarCheckResult {
  const writtenSet = new Set(Array.from(writtenLangCodes, (c) => c.toLowerCase()));
  const expectedLangs = languages.filter((l) => writtenSet.has(l.code.toLowerCase()));
  const written = expectedLangs.map((l) => l.code);

  const navBlock = extractTopNavBarBlock(sourceMarkdown) ?? "";
  const presentInNavBar: string[] = [];
  const missingFromNavBar: string[] = [];

  for (const lang of expectedLangs) {
    const suffix = lang.file ?? lang.code;
    const expectedHref = `href="README.${suffix}.md"`;
    if (navBlock.includes(expectedHref)) {
      presentInNavBar.push(lang.code);
    } else {
      missingFromNavBar.push(lang.code);
    }
  }

  if (missingFromNavBar.length > 0) {
    return {
      ok: false,
      written,
      presentInNavBar,
      missingFromNavBar,
      refusalCode: "NAV_BAR_INCOMPLETE",
      why: `source README nav bar is missing written target language(s): ${missingFromNavBar.join(", ")}`,
    };
  }

  return {
    ok: true,
    written,
    presentInNavBar,
    missingFromNavBar: [],
  };
}

/**
 * Build a language nav bar HTML block.
 * For the source README (`currentLangCode` omitted), prepends an "English" link
 * matching scripts/translate-all.mjs; for translated READMEs, replaces the
 * self-link with "English" pointing to README.md.
 */
export function buildNavBar(
  languages: TargetLanguage[],
  succeeded: Set<string>,
  currentLangCode?: string
): string {
  const links = languages
    .filter((lang) => succeeded.has(lang.code))
    .map((lang) => {
      const bcp47 = lang.file ?? lang.code;
      const file = `README.${bcp47}.md`;
      if (lang.code === currentLangCode) {
        return `<a href="README.md" lang="en">English</a>`;
      }
      return `<a href="${file}" lang="${bcp47}">${lang.label}</a>`;
    });
  if (currentLangCode === undefined && links.length > 0) {
    links.unshift(`<a href="README.md" lang="en">English</a>`);
  }
  return `<p align="center">\n  ${links.join(" | ")}\n</p>`;
}

/**
 * Inject a nav bar at the top of markdown content, replacing any existing nav bars.
 */
export function injectNavBar(markdown: string, navBar: string): string {
  const lines = markdown.split("\n");
  const rest = stripLeadingNavBarLines(lines);
  return navBar + "\n\n" + rest.join("\n");
}

// ─── Core orchestrator ────────────────────────────────────────────

/**
 * Translate markdown content into multiple languages concurrently.
 *
 * Returns translated content for each language — the caller is responsible
 * for writing files to disk (the MCP tool returns content, doesn't write files).
 */
export async function translateAll(
  markdown: string,
  options: TranslateAllOptions = {}
): Promise<TranslateAllResult> {
  const sourceLang = options.sourceLang ?? "en";
  const concurrency = Math.min(3, Math.max(1, options.concurrency ?? 2));
  const addNavBar = options.navBar !== false;

  // Resolve target languages (normalize underscores e.g. pt_BR -> pt-br)
  let targets = TRANSLATE_ALL_LANGUAGES;
  if (options.targetLangs && options.targetLangs.length > 0) {
    const keys = new Set(options.targetLangs.map((c) => c.trim().toLowerCase().replace(/_/g, "-")));
    targets = TRANSLATE_ALL_LANGUAGES.filter((l) =>
      keys.has(l.code.toLowerCase()) ||
      (l.file !== undefined && keys.has(l.file.toLowerCase()))
    );
  }

  const start = Date.now();
  const results: TranslateAllLanguageResult[] = [];
  let completed = 0;

  const colabConfig = options.colab ?? loadPolyglotColabConfig();
  if (colabConfig) {
    const model = options.model ?? colabConfig.defaultModel;
    const targetByCode = new Map(targets.map((t) => [t.code, t]));
    const summary = await runShardedColabLanguages<TranslateAllLanguageResult>({
      config: colabConfig,
      model,
      items: targets.map((t) => ({ id: t.code, payload: t.code })),
      executor: options.colabExecutor,
      runForWorker: async (langCode, workerClient) => {
        const lang = targetByCode.get(langCode)!;
        const langStart = Date.now();
        try {
          const result = await translateMarkdown(markdown, sourceLang, lang.code, {
            model,
            client: workerClient,
            cache: false,
            terms: options.terms,
            pins: options.pins,
            onLostSpan: options.onLostSpan ?? "report",
            onUntranslated: options.onUntranslated ?? "report",
          });
          const langResult: TranslateAllLanguageResult = {
            lang: lang.code,
            name: lang.name,
            status: "ok",
            fileSuffix: lang.file ?? lang.code,
            markdown: result.markdown,
            lostSpans: result.lostSpans,
            untranslated: result.untranslated,
            fallbacks: result.fallbacks,
            durationMs: Date.now() - langStart,
          };
          completed++;
          options.onProgress?.(completed, targets.length, lang.name);
          return langResult;
        } catch (err) {
          const langResult: TranslateAllLanguageResult = {
            lang: lang.code,
            name: lang.name,
            status: "error",
            fileSuffix: lang.file ?? lang.code,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof LostSpanError ? { lostSpans: err.lostSpans } : {}),
            ...(err instanceof UntranslatedError ? { untranslated: err.untranslated } : {}),
            durationMs: Date.now() - langStart,
          };
          completed++;
          options.onProgress?.(completed, targets.length, lang.name);
          return langResult;
        }
      },
    });

    for (const lang of targets) {
      const okVal = summary.results.get(lang.code);
      if (okVal) {
        results.push(okVal);
      } else {
        results.push({
          lang: lang.code,
          name: lang.name,
          status: "error",
          fileSuffix: lang.file ?? lang.code,
          error: summary.errors.get(lang.code) ?? "Colab shard worker did not produce a result",
          durationMs: Date.now() - start,
        });
      }
    }
  } else {
    const sem = new Semaphore(concurrency);
    const sharedClient = new OllamaClient();

    // Translate all languages with semaphore-limited concurrency
    const promises = targets.map(async (lang) => {
      const release = await sem.acquire();
      const langStart = Date.now();
      try {
        const translateOptions: TranslateMarkdownOptions = {
          model: options.model,
          client: sharedClient,
          cache: false, // no file-based cache in MCP tool mode
          terms: options.terms,
          pins: options.pins,
          onLostSpan: options.onLostSpan ?? "report",
          onUntranslated: options.onUntranslated ?? "report",
        };

        const result = await translateMarkdown(markdown, sourceLang, lang.code, translateOptions);

        const langResult: TranslateAllLanguageResult = {
          lang: lang.code,
          name: lang.name,
          status: "ok",
          fileSuffix: lang.file ?? lang.code,
          markdown: result.markdown,
          lostSpans: result.lostSpans,
          untranslated: result.untranslated,
          fallbacks: result.fallbacks,
          durationMs: Date.now() - langStart,
        };

        results.push(langResult);
        completed++;
        options.onProgress?.(completed, targets.length, lang.name);
        return langResult;
      } catch (err) {
        const langResult: TranslateAllLanguageResult = {
          lang: lang.code,
          name: lang.name,
          status: "error",
          fileSuffix: lang.file ?? lang.code,
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof LostSpanError ? { lostSpans: err.lostSpans } : {}),
          ...(err instanceof UntranslatedError ? { untranslated: err.untranslated } : {}),
          durationMs: Date.now() - langStart,
        };

        results.push(langResult);
        completed++;
        options.onProgress?.(completed, targets.length, lang.name);
        return langResult;
      } finally {
        release();
      }
    });

    await Promise.all(promises);
  }

  // Sort results to match language order
  const langOrder = new Map(targets.map((l, i) => [l.code, i]));
  results.sort((a, b) => (langOrder.get(a.lang) ?? 0) - (langOrder.get(b.lang) ?? 0));

  // Inject nav bars if requested
  if (addNavBar) {
    const succeededCodes = new Set(results.filter((r) => r.status === "ok").map((r) => r.lang));
    if (succeededCodes.size > 0) {
      for (const r of results) {
        if (r.status === "ok" && r.markdown) {
          const nav = buildNavBar(targets, succeededCodes, r.lang);
          r.markdown = injectNavBar(r.markdown, nav);
        }
      }
    }
  }

  const succeeded = results.filter((r) => r.status === "ok").length;
  const failed = results.filter((r) => r.status === "error").length;

  return {
    results,
    succeeded,
    failed,
    durationMs: Date.now() - start,
  };
}
