/**
 * File-based README translation — the disk-writing layer over translateAll.
 *
 * Reads a source README.md, translates it into the target languages, writes the
 * README.<suffix>.md files to disk, and refreshes the language nav bar in both
 * the source and the translated files. Returns a STATUS SUMMARY (per-language
 * ok/fail, timings, files written) — never the translated content. This is the
 * in-process equivalent of scripts/translate-all.mjs, so it ships in dist/ and
 * is reachable from the MCP server.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import {
  translateAll,
  buildNavBar,
  injectNavBar,
  resolveNavBarLangCodes,
  TRANSLATE_ALL_LANGUAGES,
} from "./translateAll.js";
import { DEFAULT_MODEL } from "./translate.js";
import { loadProtectedTerms } from "./protectedTerms.js";
import { loadPins } from "./pins.js";
import type { LostSpan, LostSpanPolicy, UntranslatedPolicy, UntranslatedSegment } from "./survival.js";

export interface TranslateReadmeOptions {
  /** Source language code (default: "en"). */
  sourceLang?: string;
  /** Subset of target language codes (default: all 7). */
  targetLangs?: string[];
  /** Ollama model override (e.g. "translategemma:27b"). */
  model?: string;
  /** Max concurrent language translations (default: 2). */
  concurrency?: number;
  /** Inject/refresh the language nav bar in source + translated READMEs (default: true). */
  navBar?: boolean;
  /** Progress callback — fired after each language completes. */
  onProgress?: (completed: number, total: number, lang: string) => void;
  /**
   * "report" (default) writes every translation and lists lost protected
   * spans; "fail" leaves a language with any lost span unwritten, as an error.
   */
  onLostSpan?: LostSpanPolicy;
  /**
   * "report" (default) writes every translation and lists prose that came back
   * in English after its retry; "fail" leaves a language with any unwritten, as an error.
   */
  onUntranslated?: UntranslatedPolicy;
}

export interface TranslateReadmeLanguageResult {
  lang: string;
  name: string;
  status: "ok" | "error";
  /** Output filename for this language (e.g. "README.ja.md"). */
  file: string;
  durationMs: number;
  error?: string;
  /** Protected spans this language's translation lost (the survival check). */
  lostSpans?: LostSpan[];
  /** Prose lines this language's translation still has in English after the retry. */
  untranslated?: UntranslatedSegment[];
}

export interface TranslateReadmeResult {
  /** Absolute path of the source README that was translated. */
  readme: string;
  /** Model actually used. */
  model: string;
  /** Number of target languages attempted. */
  languages: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  /** Filenames written to disk (successes only). */
  outputFiles: string[];
  /** Whether the source README's nav bar was (re)written. */
  sourceNavBarUpdated: boolean;
  /** Every language's lost protected spans, in language order. */
  lostSpans: LostSpan[];
  /** Every language's untranslated prose lines, in language order. */
  untranslated: UntranslatedSegment[];
  results: TranslateReadmeLanguageResult[];
}

/**
 * Translate a README FILE into the target languages and write the results to disk.
 *
 * Writes README.<suffix>.md siblings of the source (only for languages that
 * succeed) and refreshes the source README's nav bar to link every successful
 * translation. Returns a status summary; the translated bytes stay on disk.
 */
export async function translateReadme(
  readmePath: string,
  options: TranslateReadmeOptions = {}
): Promise<TranslateReadmeResult> {
  const absPath = resolve(readmePath);
  const dir = dirname(absPath);
  const markdown = await readFile(absPath, "utf-8");

  // The repository's protected terms and pinned hand fixes sit beside the README.
  const all = await translateAll(markdown, {
    sourceLang: options.sourceLang,
    targetLangs: options.targetLangs,
    model: options.model,
    concurrency: options.concurrency,
    navBar: options.navBar,
    onProgress: options.onProgress,
    terms: loadProtectedTerms(absPath),
    pins: loadPins(absPath),
    onLostSpan: options.onLostSpan ?? "report",
    onUntranslated: options.onUntranslated ?? "report",
  });

  const addNavBar = options.navBar !== false;
  const succeededCodes = new Set(
    all.results.filter((r) => r.status === "ok").map((r) => r.lang)
  );
  // Preserve already-linked, structurally valid sibling translations on disk during partial runs (d90945e6).
  const navBarCodes = addNavBar && all.succeeded > 0
    ? resolveNavBarLangCodes(dir, markdown, succeededCodes, TRANSLATE_ALL_LANGUAGES)
    : succeededCodes;

  // Write each successful translation to disk; record every language's outcome.
  const results: TranslateReadmeLanguageResult[] = [];
  const outputFiles: string[] = [];
  for (const r of all.results) {
    const file = `README.${r.fileSuffix}.md`;
    if (r.status === "ok" && r.markdown !== undefined) {
      const content = addNavBar
        ? injectNavBar(r.markdown, buildNavBar(TRANSLATE_ALL_LANGUAGES, navBarCodes, r.lang))
        : r.markdown;
      await writeFile(resolve(dir, file), content, "utf-8");
      outputFiles.push(file);
    }
    results.push({
      lang: r.lang,
      name: r.name,
      status: r.status,
      file,
      durationMs: r.durationMs,
      error: r.error,
      ...(r.lostSpans && r.lostSpans.length > 0 ? { lostSpans: r.lostSpans } : {}),
      ...(r.untranslated && r.untranslated.length > 0 ? { untranslated: r.untranslated } : {}),
    });
  }

  // Refresh the source README's nav bar (links English + every successful or kept sibling translation).
  let sourceNavBarUpdated = false;
  if (addNavBar && all.succeeded > 0) {
    const newSource = injectNavBar(markdown, buildNavBar(TRANSLATE_ALL_LANGUAGES, navBarCodes));
    if (newSource !== markdown) {
      await writeFile(absPath, newSource, "utf-8");
      sourceNavBarUpdated = true;
    }
  }

  return {
    readme: absPath,
    model: options.model ?? DEFAULT_MODEL,
    languages: all.results.length,
    succeeded: all.succeeded,
    failed: all.failed,
    durationMs: all.durationMs,
    outputFiles,
    sourceNavBarUpdated,
    lostSpans: results.flatMap((r) => r.lostSpans ?? []),
    untranslated: results.flatMap((r) => r.untranslated ?? []),
    results,
  };
}
