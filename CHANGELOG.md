# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.14.0] - 2026-12-13

### Added
- **Tool Compass (`v2.6.0+`) progressive semantic gateway integration (`polyglot-mcp compass`, `@mcptoolshop/polyglot-mcp/compass`):** Pure in-memory gateway manifest and MCP client snippet generator supporting `--mode <dev-bench|solo|full-studio>` presets, `--servers <csv>` subset selection, `--embedder <ollama|npu|openai-compatible|hash>` (including Intel AI Boost NPU on `127.0.0.1:11491` with `bge-base-en-v1.5` so GPU VRAM stays dedicated to `translategemma`), `--provider <ollama|colab>` (`POLYGLOT_PROVIDER`), and `--client <claude|antigravity|cursor|vscode>` / `--runner <npx|uvx|python|docker>` manifest output while keeping the 6-tool MCP surface and behavior-accurate `ToolAnnotations` unchanged.

## [1.13.0] - 2026-12-11

### Added
- **Google Colab Compute Units backend & `2× T4` horizontal language sharding (`POLYGLOT_PROVIDER=colab`, [#111](https://github.com/mcp-tool-shop-org/polyglot-mcp/pull/111)):** Integrates `@mcptoolshop/colab-compute@^0.1.0` (also exported at `@mcptoolshop/polyglot-mcp/colab`), defaulting to `T4` (16 GB VRAM) + `translategemma:12b` (`8.1 GB`) with `auto`/`L4,T4` capacity fallback chains, non-billing `check_status` probing, and automatic `SIGINT`/`SIGTERM` VM teardown.
- **Parallel 7-language `translateAll()` sharding:** Shards multi-language README translations across `2× T4` Colab workers via `ColabShardPool` with zero shared semaphore contention, automatic `HTTP 412`/`503` worker degradation, and guaranteed `stopAllOwned()` cleanup in `finally`.

## [1.12.3] - 2026-12-08

### Security & Verification
- Added OpenSSF Scorecard workflow, pinned GitHub Actions to commit SHAs with least-privilege permissions, configured Dependabot, and added OpenSSF Best Practices Passing documentation/badge ([#107](https://github.com/mcp-tool-shop-org/polyglot-mcp/pull/107), [#108](https://github.com/mcp-tool-shop-org/polyglot-mcp/pull/108), [#109](https://github.com/mcp-tool-shop-org/polyglot-mcp/pull/109)).
- Added `fast-check` property/fuzz test suite (`src/fuzz.test.ts`) and hardened `chunkText` (`maxChars` bounds/sentence-split edge cases) and `segmentMarkdown` (`---` boundary matching).

## [1.12.2] - 2026-12-06

### Fixed
- Added behavior-accurate 4-hint `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 6 MCP tools ([#105](https://github.com/mcp-tool-shop-org/polyglot-mcp/pull/105)).
- Bumped `@modelcontextprotocol/sdk` to `1.32.2`, added M8ven Live Score badge, replaced wall-clock scaling guards, and cleared HIGH/CRITICAL lockfile advisories.

## [1.12.1] - 2026-12-01

- feat(translate-all): kept-linked partial re-runs, receipt path check, and stale-source signal (#68) (#90)
- fix(colab): persist wall_watcher_pid.txt and reap detached watcher in test teardown (#71) (#91)
- fix(deps): patch cross-spawn critical + hono advisories and sync Colab SHA pins (#92)
- fix(pins,survival): re-slug stale pinned anchors and allow spelled-out table numbers (#53) (#93)
- fix(colab): keep pre_source outside tarred out_root (#74) and pin #73/#77 tests (#94)

## [1.12.0] - 2026-11-25

**README translations can run on a Colab GPU, and most dense inline-code lines now translate instead of falling back to English.** The Colab lane launches headless windows with per-README refusals and salvaged output; `scripts/translate-all.mjs` and the Colab lane build the README nav bar only from verified files (the `translate_all` and `translate_readme` MCP tools still build it from per-language status); and `scripts/translate-readme.mjs` accepts `pt-BR` as an alias for `pt`.

### Added

- **Span-bounded fallback rung, model-tag context resolution, and `pt-BR` CLI alias** (`splitSpanBounded`, `translateSentenceSpanBounded`, `exceedsSingleCallContext` in `src/translateMarkdown.ts`; `parseModelContextTag`, `resolveNumCtx` in `src/numCtx.ts`; `scripts/translate-readme.mjs`) — dense prose sentences carrying many inline code spans now fall back past `sentence by sentence` into span-bounded clauses (`<= 3` then `<= 1` placeholder per call, cutting outside links, HTML tags, placeholders, and short bold spans in bounded `n × atomic ranges` time without regex backtracking), while multi-block segments that exceed the single-call context window go straight into the piecewise ladder using exact single-item prompt sizing and `-<N>k` model-tag context limits (e.g. `-16k`). `scripts/translate-readme.mjs` now accepts `pt-BR` as an alias of `pt`, writing `README.pt-BR.md` while sharing canonical `pt` cache and pin entries.
- **Colab translation lane (`scripts/colab/`, `docs/colab-translations.md`, `docs/colab-cli-contract.md`)** — headless Colab launcher (`scripts/colab/launch_translate.sh`) and shared window lifecycle library (`scripts/colab/colab_window.sh`, `scripts/colab/launch_guards.py`, `scripts/colab/remote_runner.py`, `scripts/colab/translate_bundle_now.py`) to run `scripts/translate-all.mjs` against `translategemma:27b` on a metered Colab GPU (`L4`, `A100`, `G4`) or CPU stub. Pins Node `v22.22.3`, Ollama `v0.40.15`, `translategemma:27b` (`sha256:21b597a243ec4fd2f05bc0ce8ef9ef174a89b09255c330d670852dfaaaa74f72`), and all kit/translator script SHA256s; runs a VM-side GPU Fit Probe (`nvidia-smi` + `ollama ps` `100% GPU` check, refusing `MODEL_NOT_FULLY_ON_GPU` on any CPU/GPU split); enforces pre-open GPU `--max-rate` and `--shape` gates, volatile/non-empty `--out-dir` checks, live pin-override refusal (`PIN_OVERRIDE_IN_LIVE_RUN`), mode-600 token staging, live vitals/stall/dead-harness/private-RAM supervision, and bounded post-failure salvage + teardown (`cleanup_stop_attempted_by_s = 1150`, `cleanup_bound_s = 1290`).
- **Structural translation comparison helper (`scripts/colab/compare_translations.py`)** — compares two sets of translated READMEs across all target languages by ATX heading count, paragraph count, fenced code-block count and byte-for-byte contents, Markdown link/URL sets, and top nav-bar entries.
- **Verified-file README nav-bar builder, written-file SHA-256 receipt, and structural verifier (#65)** (`parseMarkdownStructure`, `parseWriteReceipt`, `verifyTranslatedMarkdown`, `verifyTranslatedFile`, `resolveNavBarLangCodes`, `extractTopNavBarBlock`, `checkSourceNavBar` in `src/translateAll.ts`; `scripts/translate-readme.mjs`, `scripts/translate-all.mjs`) — `scripts/translate-readme.mjs` now prints `POLYGLOT_WRITTEN <relative-path> <sha256-of-bytes-written>` immediately after writing `README.<lang>.md`, and `scripts/translate-all.mjs` counts a file as written in this run only when its current on-disk SHA-256 equals the receipt's SHA-256 and it passes structural verification against the source `README.md` (non-empty, same ATX heading count outside fenced code blocks, same fenced code block count, and every fenced code block byte-identical). The nav bar (and the `checkSourceNavBar` / `NAV_BAR_INCOMPLETE` post-injection backstop) is built across all target languages (`ALL_LANGUAGES`) from verified receipts from this run plus files that were already linked in the source `README.md` nav bar, still exist on disk, and pass the structure check against the source `README.md`, so an already-linked language is never dropped just because it wasn't re-run. Added `--timeout=<seconds>`, `POLYGLOT_TIMEOUT_MS`, and `--help`.

### Changed

- **Requests send a context size, and oversize segments are refused.** Ollama requests now send `num_ctx` 8192 by default, and a single-line segment too large for it throws `PROMPT_EXCEEDS_CONTEXT` instead of being truncated; raise `POLYGLOT_NUM_CTX` for such inputs.
- **`translate-all` verifies more code blocks.** `~~~` fences and indented fences (` ``` ` or `~~~` after leading spaces) are now checked byte-for-byte in the written translation, so a translation that alters one is rejected where 1.11 accepted it.

### Fixed

- **Dense inline code-span prose lists no longer fall back whole-list to English, multi-backtick spans mask cleanly, code spans are verified byte-equal in order, and rejected span diffs are reported** (`findInlineCodeSpans`, `extractCodeSpans`, `strayBacktickCount`, `codeSpansMatch`, `restoreCodeSpans`, `diffCandidateSpans`, `escapeForTerminal`, `formatSpanDiff` in `src/codeSpans.ts`; `SegmentFallback.spanDiffs`, `formatFallbacks` in `src/survival.ts`; `unusableReason`, final assembly, and per-block piecewise retention in `src/translateMarkdown.ts`) — inline code spans now follow CommonMark's matching-backtick-run rule so single- and multi-backtick spans (` ``x`` `, `` ``foo `bar` baz`` ``) mask and restore as whole spans. `restoreCodeSpans`, `unusableReason`, and final assembly verify inline code spans match source spans byte-for-byte in exact order with no stray or wrapper backticks across both masked and unmasked (`spans.length === 0`) segments, rejecting wrapped (`\`⟦0⟧\``), injected, altered, or reordered spans instead of trusting placeholder counts alone. When a candidate is rejected for spans, `fallbacks` and `formatFallbacks` record terminal-safe expected vs received byte diffs and stray-backtick counts (`spanDiffs`). Piecewise recovery retains each block that passes rather than discarding an entire multi-bullet segment when a single line fails, warning when source text was kept for some lines alongside translated sibling blocks.
- **Colab translate lane: refusals are per README and per language, and every exit path returns what was written (windows polyglot-rb-a, rb-b, rb-d)** — a README that finished 7/7 clean was thrown away because `_fail_translate` removed `_staging_translations` when a later README was refused, and the first refusal ended the window with the rest unreached. Now a gate refusal marks that README and language refused with its reasons, keeps its raw output in `refused_raw/<slug>/` for a hand-fix and a pin, and the next README runs; the window ends `partial` (exit 0, per-README results in `window.json` `readme_results` and `manifest.json`), and only a window with zero passed languages fails. A failure or salvage bundle is unpacked and published like a success (staged translations, refused raw output, every summary and log), and `translate_bundle_now.py` also collects in-flight `README.<lang>.md` files from `readmes_in` and the per-README results. The summary counts languages that passed every gate (`succeeded`, with `modelReturned` and `gate.refused`), and `translate-all.mjs` no longer counts a `lost-span` language as succeeded (fx-dub reported 7/7 with 12 lost spans; offrig reported 6 with 1 usable).
- **Colab lane throughput (2026-11-12 G4 window stalled on a 21.7 KB README)** — the pinned context was never sent to Ollama, so it served `translategemma:27b` at context 131072 (a 49,152 MiB KV cache, one slot) and the languages queued on that slot. Now: `OLLAMA_CONTEXT_LENGTH` and `num_ctx` carry the pin (raised 4096 to 8192: the largest batch is about 2,200 prompt tokens plus up to 3x the source in output, measured on this repo's README and `offrig`'s 52.9 KB one); the fit probe refuses `CONTEXT_PIN_MISMATCH`; `OLLAMA_NUM_PARALLEL` and `translate-all --concurrency` are one slot per language (fewer when the card's VRAM cannot hold that many KV caches), recorded in `fit_probe.json`; each request has an output cap of max(256, 3 x source tokens) and a prompt that cannot fit is refused (`PROMPT_EXCEEDS_CONTEXT`), a cut-off output is reported untranslated, never kept; the stall guard counts per-segment progress (`SEGMENTS_DONE` in the vitals) so a slow run that keeps finishing segments is not killed.
- **Languages whose child process errors or times out after writing a valid file are no longer dropped from the README nav bar (#65).** Such languages are included in the nav bar and reported with status `written-after-error`; files on disk that lack a write receipt (`no_write_receipt`), mismatch their receipt SHA-256 (`receipt_sha_mismatch`), or fail structural verification (`heading_count_mismatch`, `code_block_count_mismatch`, `unclosed_code_block`, `code_block_bytes_mismatch`, `empty_file`) are reported with status `written-unverified` and their `failedChecks` / `failed_checks` list, and unlinked or structurally invalid files are excluded from the nav bar.
- **Child timeout error message in `scripts/translate-all.mjs` (#65)** — reports the configured timeout (`timeout (900s)` by default, or the `--timeout=` / `POLYGLOT_TIMEOUT_MS` value) instead of a hardcoded `timeout (300s)` string.

## [1.11.0] - 2026-11-05

Prose that comes back from the model still in English is now caught, retried and reported, and the dependency tree resolves patched versions (#56, #57, #58).

### Added

- **Untranslated-prose check (`--on-untranslated=fail|report`)** (`isProseLine`, `survivingProse`, `UntranslatedError`, `enforceUntranslatedPolicy`, `parseUntranslatedPolicy`, `untranslatedBlockText` in `src/survival.ts`; `unusableReason` in `src/translateMarkdown.ts`; `scripts/translate-readme.mjs`, `scripts/translate-all.mjs`) — a prose sentence of 6 or more words (a link counted by its label; code spans, URLs and protected spans left out; not a run of proper names) that is still a whole sentence of the translation of its segment fails its language, with status `untranslated` in `translate-all` and exit code 3 in `translate-readme`. Default `fail` in the scripts, `report` in the library and the MCP tools. Matching ignores case and a closing stop and works by sentence, so a reflow or a half-translated line is caught. The result carries `untranslated`, `fallbacks` and `retries`; `translateBatch` returns per-item `details` (`single`, `batch` or `fallback`).
- **Retry** — an unusable model answer (empty, an echo of the English, or code-span placeholders that did not come back) is retried once on its own; a segment that already took the one-call-per-item fallback counts that call as its retry; a segment still unusable is translated line by line (several lines), then sentence by sentence (a line with several sentences), each piece with its own placeholders. What is still unusable keeps the English source and is reported with every step tried, never silently. Each fallback is reported with its reason.
- **Piecewise retry is safer** — one placeholder pattern is used to renumber and to restore, so a decorated placeholder (`⟦ 0 ⟧`) can no longer swap two code spans; a line or sentence is never cut inside a link, whose label may contain a stop or a line break; a piecewise result is re-checked as a whole segment, so pieces that each pass but add up to the English are not reported as recovered; and the sentence step joins hard-wrapped lines first. The four limits of the check (under 6 words, Title-Case headings, partly translated sentences, wrong-language output) are stated in the README and handbook.
- **MCP tools** — `translate_markdown`, `translate_all` and `translate_readme` take `onUntranslated` and append the untranslated list to their output; `translateAll` and `translateReadme` return `untranslated` per language.

### Fixed

- **`translate-all` no longer reports a language "ok" while prose segments are still English.** On the cognate README into Italian, 12 of 14 English lines were the deliberate source fallback for code-span placeholders that did not survive in long, code-dense segments (the threat-model list, the signing bullet list); one was an echoed code line in a batch. All paths are now caught, retried and reported with their reason.
- **Nothing English or broken is cached or served from the cache.** A model answer that is empty, English, or has lost its placeholders is not written to the cache, and an unusable cached entry (including one from an earlier run) is ignored, deleted and translated again. The check compares the English with its code spans restored on both sides, so a segment with a protected term or an "N of M" count is judged by the words on the page.
- **`pin-translation.mjs` pins a prose paragraph translated by hand without `--include-uncached`** — an untranslated segment is no longer cached, so it has nothing to compare with.
- **`translate-all` summary** counts a language marked `untranslated` outside `succeeded` and reports `untranslatedLanguages`.

### Changed

- **Dependencies (#57)** — the six `overrides` in `package.json` (`fast-uri`, `hono`, `@hono/node-server`, `body-parser`, `ip-address`, `qs`) are removed; the patched versions now resolve from the parents' own ranges. `vitest` and `@vitest/coverage-v8` move to 4.1.12. `npm audit` (production and dev) reports 0 vulnerabilities, and the `dep-audit` job passes on main.
- **Tests (#58)** — the linear-time guards in `src/protectedTerms.test.ts` and `src/survival.test.ts` get a 1 s budget instead of 100 ms, so they no longer fail on a slow runner while still failing on quadratic work.

## [1.10.1] - 2026-10-21

Survival check catches broken Markdown links, leaked `⟦n⟧` placeholders, and anchor-count mismatches, and `link-target` masks relative and non-HTTP link targets (#50, #51).

### Added

- **Segment and whole-file Markdown link structure survival check (`kind: "link"`)** (`extractRefDefinitions`, `extractLinks`, `checkLinks` in `src/survival.ts`, `checkSurvival` in `src/translateMarkdown.ts`) — during the 1.10.0 README translation run, TranslateGemma mangled the `[text](url)` Markdown link wrapper in 6 segments across `README.es.md`, `README.fr.md`, and `README.ja.md` while keeping the protected URL or code span intact inside the mangled syntax (`([Ollama](https://ollama.com)` missing its closing `)`; `[TranslateGemma](https://ollama.com/library/translategemma` missing its closing `)`; `([Ollama)` dropping `(https://ollama.com)` when the URL occurred twice in the segment; and `(#存続チェック--on-lost-span)` dropping `[存続チェック]` after a leaked `⟦0⟧` placeholder). `checkSurvival` now parses inline links (`[text](target)` and `[text](target "title")`), images (`![alt](src)`), reference links (`[text][label]`, collapsed `[text][]`, and shortcut `[label]`, resolved case-insensitively with whitespace collapsed against each file's own `[label]: target` definitions), and HTML `href="#…"` anchor attributes outside fenced code blocks, HTML comments, and inline code spans in strictly linear time $O(n)$. For each aligned segment (and in the whole-file fallback when segment alignment fails), the multiset of non-anchor link targets and the count of in-page `#slug` anchor links in the translation must match the source; any mismatch is reported as a `LostSpan` of `kind: "link"` with `span` set to the missing target (or `"N anchor links"`) and `found` listing the translated segment's links.
- **Protected non-HTTP link targets (`link-target`)** (`LINK_TARGET_PATTERN`, `DEFAULT_PATTERNS`, `linkTargetsEnabled`, `urlsEnabled` in `src/protectedTerms.ts`; `expectedSpans`, `checkLinks`, `checkSegment` in `src/survival.ts`; `checkSurvival` in `src/translateMarkdown.ts`) — masks every inline-link, image, and reference-definition target that isn't `http(s)` (left to `url`) or `#slug` (left to `anchor`), covering relative paths (`../facet`, `./docs/guide.md`), bare filenames (`LICENSE`), `mailto:`, `<path with spaces>`, and paths with one level of balanced parentheses (`docs/Foo_(bar).md`) while never matching link titles or HTML attributes (**F8**). Placed in `DEFAULT_PATTERNS` right after `anchor` and before `caps-id`, `camel-case`, and `model-id` so paths like `docs/Kimi-K3.md` are masked as one span. `expectedSpans` skips a `link-target` span only when `extractLinks(source)` extracted that target (stripping outer `<…>`), keeping unextracted `link-target` spans (such as multi-line links) in the exact-text check so nothing escapes both checks; switching `"link-target"` off via `"disable": ["link-target"]` in `.polyglot-terms.json` skips non-HTTP targets in `checkLinks` so repositories linking to localized files (`./docs/guide.fr.md`) pass, and `"disable": ["url"]` skips HTTP(S) targets the same way. Extended `url` to allow one level of balanced parentheses so URLs like `https://en.wikipedia.org/wiki/Foo_(bar)` are masked whole.
- **Placeholder delimiter leakage check (`kind: "placeholder"`)** (`PLACEHOLDER_LEAK_PATTERN`, `checkPlaceholders` in `src/survival.ts`) — any `⟦` or `⟧` delimiter remaining outside fenced and inline code in a finished translation segment (or whole file) beyond the count present outside code in the source is reported as a `LostSpan` of `kind: "placeholder"`, catching corruptions where a pin or model output leaves a raw `⟦0⟧` or bare bracket in the prose.
- **Anchor-count mismatch fails when a source-valid anchor was involved (`kind: "anchor"`)** (`checkAnchors` in `src/survival.ts`) — when source and translation in-page anchor counts differ and `checkAnchors` falls back to plain resolution checking, it keeps the diagnostic warning and now also records a `LostSpan` (`kind: "anchor"`, `span: "anchor count <src> → <tgt>"`) whenever a source-valid anchor was lost (`tgtResolvedCount = tgtNonSourceBrokenCount - plainLost.length < srcValidCount` or an expected target slug from the source has fewer resolved occurrences in the translation) (**F5**). `skipCountMismatch` is set only when per-segment `link` anchor-count losses account for the whole-file difference rather than via a file-wide boolean.
- **Coverage gate** (`vitest.config.ts`, `codecov.yml`) — enforced `coverage.thresholds.lines: 90` in `vitest.config.ts` and a 90% `project` (1% threshold) and 90% `patch` target in `codecov.yml`.

### Fixed

- **F1 (`[tag][text](url)` inline links)** (`extractLinks` in `src/survival.ts`) — branch 2 of `extractLinks` no longer consumes `[j+1..k]` as a reference label when it is followed by a valid inline target `(…)`, and only sets `skipBracketAt[j+1]` when the label resolves in `resolvedDefs`, so `[WIP][Ollama](https://ollama.com)` extracts `https://ollama.com`.
- **F2 (`parseInlineTarget` and `REF_DEF_LINE_PATTERN` CommonMark edge cases and linear-time bound)** (`parseInlineTarget`, `REF_DEF_LINE_PATTERN`, `extractLinks`, `expectedSpans`, `checkSegment` in `src/survival.ts`; `ANCHOR_PATTERN`, `LINK_TARGET_PATTERN` in `src/protectedTerms.ts`; `DOC_ANCHOR_PATTERN` in `src/survival.ts`; `REWRITE_LINE_PATTERN`, `checkSurvival` in `src/translateMarkdown.ts`) — `<…>` destinations in inline links and reference definitions scan to the closing `>` (skipping `\.` escapes and forbidding unescaped `<`), allowing spaces, escaped `\>`, and unbalanced parentheses inside `<…>` (`[doc](<path with spaces/file.md>)`, `[doc](<https://example.com/a)b>)`, `[doc](<https://example.com/a(b>)`, `[ref]: <docs/Kimi-K3\>guide.md>`). Bare URL targets allow `[` and `]` (`?filter[a]=1`, `http://[::1]:8080`) and non-whitespace `\[^\s]` escapes (`a\)b`, while `[a](C:\ "title")` treats `\` before whitespace as literal per CommonMark §6.3). Link titles scan with a loop that skips `\.` escapes (`"say \"hi\""`) and forbids unescaped `(` inside `(title)`, Pass 1 bracket pairing steps over valid inline destinations so brackets in image titles (`[![CI](badge.svg "a ] b")](url)`) do not close outer links, and an unclosed `(` title reaching end-of-line sets `state.deadFrom = openParenIdx` while `LINK_TARGET_PATTERN` prefixes both branches with `(?=[^\s)>])` and forbids `(` in parenthesised titles so `"[a](b (".repeat(32000)`, `"[a](#b (".repeat(32000)`, `"[a](b (".repeat(32000) + ")"`, `"[a](" + " ".repeat(32000) + "x"`, and `"[a]:" + " ".repeat(32000) + "x"` all stay strictly linear across `findProtectedSpans` and `extractLinks`. `LINK_TARGET_PATTERN` and `ANCHOR_PATTERN` require an unescaped `](` (`(?<!\\)`) and a non-whitespace reference label (`\[[ \t]*[^\][\s][^\][\r\n]*\]`), and `expectedSpans` skips a `link-target` span only when `extractLinks(source)` extracted it, so multi-line links and unextracted spans are checked as exact text.
- **F3 (`ANCHOR_PATTERN` HTML `href="#slug"`, blockquote definitions, and start-of-line anchoring)** (`ANCHOR_PATTERN` in `src/protectedTerms.ts`, `DOC_ANCHOR_PATTERN` in `src/survival.ts`, `REWRITE_LINE_PATTERN` in `src/translateMarkdown.ts`) — `ANCHOR_PATTERN` now matches `href="#slug"` attributes and blockquote reference definitions (`> [label]: #slug`) with `giu` flags so `<a href="#kimi-k3-guide">` is masked as an `anchor` rather than having `Kimi-K3` masked as a `term`. Anchored the `[label]: #slug` branch of `DOC_ANCHOR_PATTERN` and `REWRITE_LINE_PATTERN` to `^[ \t>]*` so prose ending in `See [issue]: #46` is not treated as a definition.
- **F4 (Reordered sentences with source-broken anchors in `checkAnchors`)** (`checkAnchors` in `src/survival.ts`) — moved `srcBrokenDecoded` above the count check and skipped source-broken anchors in the equal-count loop by slug (`srcBrokenDecoded.has(...)`) rather than by position, looking up `foundSlug` via `src.headingIndex.get(tgtA.decoded.toLowerCase())` first so reordered sentences with a source-broken link pass when valid anchors resolve and fail when a translated anchor is broken.
- **F6 (Uppercase source anchors)** (`buildHeadingSlugMap`, `rewriteAnchors` in `src/translateMarkdown.ts`; `extractDocumentAnchors`, `checkAnchors` in `src/survival.ts`; `pinCorrections` in `src/pinCorrections.ts`) — lowercased decoded slugs when indexing and looking up ATX headings so `[FAQ](#FAQ)` beside `## FAQ` resolves without an "unresolved in source" warning and is rewritten to the translated heading slug.
- **F7 (CRLF input handling)** (`ANCHOR_PATTERN` in `src/protectedTerms.ts`; `DOC_ANCHOR_PATTERN` in `src/survival.ts`; `segmentMarkdown`, `parseTable`, `REWRITE_LINE_PATTERN`, `rewriteAnchors` in `src/translateMarkdown.ts`) — lookaheads accept optional `\r` before `\n` or `$`, and `segmentMarkdown`, `parseTable`, and `rewriteAnchors` strip trailing `\r` on split lines so CRLF files with reference-definition anchors work end to end.
- **F8 (`REF_DEF_LINE_PATTERN` cleanup and `package-lock.json` version sync)** (`REF_DEF_LINE_PATTERN` in `src/survival.ts`, `package-lock.json`) — removed the test-mock prefix workaround from `REF_DEF_LINE_PATTERN` (updating the test mock instead) and synced `package-lock.json` root version fields to `1.10.1`.
- **F9 (Deduplicated `#slug` ↔ `slug` shift report)** (`checkLinks` in `src/survival.ts`) — when a link drops or gains its leading `#` (`[Text](#slug)` ↔ `[Text](slug)`), `checkLinks` reports the shift once rather than emitting both a non-anchor count mismatch and an anchor-count mismatch.
- **F10 (Level-1 `# Title` after an HTML block)** (`segmentMarkdown` in `src/translateMarkdown.ts`) — HTML blocks now end on `/^(---|#{1,6}\s)/` instead of `/^(---|##)/`, so a level-1 `# Title` immediately following an HTML block is segmented as a heading.

## [1.10.0] - 2026-10-20

In-page anchor links that survive translation (#46).

### Added

- **Protected in-page anchor targets (`anchor`)** — in 1.9.0, 22 of 28 in-page `#slug` links across the 7 translated READMEs (`README.<lang>.md` at 9fbe43a) did not resolve to any heading in the file they lived in. Two failure modes caused it: (1) the anchor target stayed in English while the heading was translated (`#ollama-cloud-optional` against `### Ollama Cloud（可选）` in Chinese or `### ओलामा क्लाउड (वैकल्पिक)` in Hindi), and (2) TranslateGemma partially translated or corrupted the slug itself (in French, `[Survival Check](#survival-check---on-lost-span)` became `[Vérification de survie](#vérification-de-survie---en-cas-de-portion-manquante)` while the heading became `### Vérification de survie (\`--on-lost-span\`)`, whose GitHub slug is `#vérification-de-survie---on-lost-span`; in Hindi, `#configurable-default-model` dropped the matra in `कॉन्फ़िगर` and came back as `#कनफ़िगर-करने-योग्य-डिफ़ॉल्ट-मॉडल`). Every `#slug` in a Markdown inline link (`[text](#slug)` and `[text](#slug "title")`) and reference link definition (`[label]: #slug`) is now masked as a protected span of kind `"anchor"` (`src/protectedTerms.ts`, on by default) so the model translates the link text and never sees or rewrites the slug. Because segment cache keys fold in the protected-term rules that matched, segments carrying an in-page anchor get a fresh cache key while segments without an anchor keep their 1.9.0 keys.
- **Post-assembly anchor rewrite to translated heading slugs** (`buildHeadingSlugMap`, `rewriteAnchors` in `src/translateMarkdown.ts`, `stripHeadingMarkup`, `slugifyHeadings` in `src/survival.ts`) — after all segments are translated and reassembled, each ATX heading in the source document is paired with its translated ATX heading by segment index (`segIndex`) and slugged in document order with `github-slugger@2.0.0` (the library GitHub's own Markdown pipeline uses, preserving duplicate-heading `-1`, `-2` counters and Unicode letters/combining marks). Inline code spans in headings are masked before stripping links, images, HTML tags, and word-boundary emphasis delimiters so headings like ``## Type `<T>` `` and ``## `__init__` `` keep their literal code text. Every non-code in-page anchor in inline links, reference definitions, and HTML `href="#…"` attributes is rewritten in a single pass per line (so swapped slugs never double-rewrite), with percent-encoded source fragments decoded via a `URIError`-safe wrapper. `scripts/pin-translation.mjs` (`src/pinCorrections.ts`) applies the same rewrite when comparing cached translations against a hand-corrected file.
- **Whole-document anchor survival check** (`checkAnchors` in `src/survival.ts`) — `anchor` spans are exempt from the segment-level exact-text survival check (since they are meant to be rewritten when the target heading changes language) and are instead checked against the finished document. After skipping fenced code blocks and inline code, `checkSurvival` indexes source anchors against source ATX headings and explicit `<a id="…">` / `<a name="…">` / `id="…"` attributes first: an anchor that was already unresolved in the English source (including links to setext headings) emits a warning and never fails `--on-lost-span=fail`. Every source-valid anchor whose corresponding translated anchor does not resolve in the translated file is reported as a `LostSpan` with `kind: "anchor"`, `span` set to the unresolved `#slug`, and `found` set to the `#slug` of the translated heading at the paired heading index. Switching `"anchor"` off via `"disable": ["anchor"]` in `.polyglot-terms.json` disables all three stages (masking, post-assembly rewrite, and anchor survival check). Verified against 228 ground-truth `id="user-content-…"` slugs fetched from GitHub's Markdown renderer across 6 1.9.0 README extracts and 12 synthetic headings (`src/fixtures/issue-46/github-slugs.json`).

### Fixed

- Cleaned up `bin.polyglot-mcp` path in `package.json` (`"./dist/index.js"` → `"dist/index.js"`).

## [1.9.0] - 2026-10-20

Protected terms, a survival check, and hand fixes that stick (#44).

### Added

- **Protected terms in prose** — TranslateGemma respelled bare identifiers in another script, and nothing covered them because they are not in backticks. xrpl-lab's Hindi README wrote its `XLS-nn` spec IDs and `DepositAuth` / `DepositPreauth` in Devanagari (`एक्सएलएस-85`, `डिपॉजिटऑथ`), and ai-jam-sessions' Hindi README wrote `Kimi-K3` as `किमी-के3`. Protected terms now go through the same letter-free `⟦n⟧` placeholders as inline code spans (`maskCodeSpans(text, terms)` in `src/codeSpans.ts`), numbered after the code spans and restored the same way. The default set (`src/protectedTerms.ts`) is URLs; ALL-CAPS identifiers with a digit, hyphen or underscore (`XLS-30`, `HOST_REJECTED`); CamelCase and mixedCase identifiers (`DepositAuth`, `AMMCreate`); and model and product IDs with a letter-and-digit part (`Kimi-K3`, `gemma4:31b`, `Qwen2.5-32B`). Each pattern requires a shape ordinary capitalised English lacks, and tests pin that `README`, `API`, `URLs`, `IDs`, `Node.js`, `Top-10` and plain capitalised words stay prose.
- **"N of M" counts restored as `N/M`** — in Chinese, "218 of 224" came back as `218 首中的 224 首` ("224 of 218") and "285 of 414" as the ordinal `414个中的第285个`. Both were fixed by hand to `218/224` and `285/414` (ai-jam-sessions 5f8d1e2). A count in prose or a table cell is now masked as one span and restored as `N/M` in every language. A cell that is only a count is not sent to the model. On by default.
- **`.polyglot-terms.json`** beside the README: `terms` (exact, case-sensitive, whole-word), `patterns` (regexes), `disable` (default patterns by name) and `nOfM` (`false` switches counts off). Read by the scripts, by `translate_readme`, and by `translateMarkdown` when given a `filePath`. A file that cannot be parsed fails with the new `CONFIG_ERROR` code; the run does not continue without the terms.
- **Survival check** (`src/survival.ts`, `checkSurvival` in `src/translateMarkdown.ts`) — after translation, every protected span in the English must be present, character for character, in the translation of its segment, with inline code spans and fenced blocks counted per file. As a backstop, the multiset of numbers in each table cell must match the source cell, with digits from other scripts normalised. The order of the numbers is not checked: correct Chinese puts the total first, and the reversed slip keeps the English order, so an order check would flag the right answer and pass the wrong one. The check reads the finished file, so it covers the model, the cache, pins and fallbacks alike. Results are in `TranslateMarkdownResult.lostSpans`.
- **`--on-lost-span=fail|report`** — under `fail`, a run with a lost span exits non-zero with a list of language, segment and missing span. The library throws `LostSpanError`, a `PolyglotError` with code `LOST_SPAN` that carries the list and the result. Under `report`, the run writes the list and exits 0. `scripts/translate-all.mjs` (and `translate-readme.mjs`) default to `fail`; they still write the files so they can be fixed by hand and pinned, and the `POLYGLOT_COMPLETE` summary carries `lostSpans` and the structured `error`. The MCP tools (`translate_markdown`, `translate_all`, `translate_readme`, new `onLostSpan` parameter) and `translateMarkdown` default to `report`.
- **Pinned translations, `.polyglot-pins.json`** (`src/pins.ts`) — a pinned translation always wins. An entry is keyed by the hash of the English segment plus the target language, with whitespace laid out canonically so that CRLF and LF checkouts share pins. It beats the cache and the model, survives every rerun including `--cache-clear`, and stops matching once the English changes. In ai-jam-sessions, `Kimi-K3` was fixed by hand in e4cd2fb, came back from the cache on the next run, and was fixed again in 5f8d1e2. A test now replays that sequence end to end.
- **`scripts/pin-translation.mjs <readme> <lang> <corrected-file>`** (`src/pinCorrections.ts`) — pairs each segment of the English with its text in a hand-corrected translation and pins every segment whose text differs from what the cache would produce. `--dry-run`, `--model=`, `--include-uncached`.
- New package exports: `./protectedTerms`, `./survival`, `./pins`, `./pinCorrections`.

### Changed

- **The cache key folds in the protected-term rules** — `cacheKey(text, targetLang, model, termsHash?)` (`src/cache.ts`) now includes a hash of the protected-term rules that fired in the segment. Adding a term changes the key of every segment containing it, so a cached slip that respelled the term is not replayed; segments it does not touch keep their keys. A segment where no rule fires keeps its 1.8 key (`targetLang:model:text`), so caches carry over except for segments that contain protected terms. Those are retranslated once. The `किमी-के3` entry in ai-jam-sessions' cache at 5f8d1e2 is keyed exactly as 1.8 keyed it, and a test asserts it is no longer replayed.
- When a segment's placeholders do not survive translation, it falls back to the source with its counts written as `N/M`. Before, it fell back to the raw source.

### Fixed

- **Placeholder patterns ran in polynomial time on hostile input** — the restore patterns in `src/codeSpans.ts` (`⟦[^⟦⟧]*?(\d+)[^⟦⟧]*?⟧`) backtracked polynomially on an unclosed `⟦` followed by a long digit run (CodeQL js/polynomial-redos, newly reachable through the pin helper). They are rewritten so that no two parts can match the same characters. They match the same placeholders, and a 50,000-digit hostile string is now rejected in linear time (2 new tests).

## [1.8.0] - 2026-09-25

### Added

- **`translate_readme` MCP tool** — translates a README.md *file* into all 7 languages and writes the `README.<lang>.md` files to disk, refreshing the language nav bar in the source and each translation. Returns a per-language status summary (ok/fail, timings, files written) rather than translated text; use `translate_markdown` when you want content returned. Carries a `tier` knob — `quality` (translategemma:27b), `bulk` (12b), `draft` (2b) — with an explicit `model` override. Partial success is not a tool error: only a total failure sets `isError`, since a partial run still wrote files. New `src/translateReadme.ts` + 5 tests; tool count 5 → 6.
- **Ollama Cloud support** — `OllamaClient` reads `OLLAMA_HOST` for its base URL and attaches an `OLLAMA_API_KEY` Bearer header, so translation can run against https://ollama.com with no change to local use. The header is attached only to a **non-loopback** host: a local Ollama 403s when it receives one, and an API key must not leave for a host the operator did not point us at. `ensureModel()` short-circuits on a cloud host — cloud models are served on demand, so the has-model/pull probe is a wasted round trip. 10 tests pin the routing decision, including the loopback forms (`localhost`, `127.0.0.1`, `0.0.0.0`, `[::1]`, port-less, uppercase), trailing-slash stripping, blank-key handling, and that a hostname merely *starting* with `localhost` is correctly treated as remote.

### Fixed

- **Edited segments came back with their previous translation** — the fuzzy translation memory reused a cached translation verbatim for any segment more than 85% similar to a cached source, and its only guard compared SemVer tokens. Caught translating si-rpg-engine's README on 2026-09-25: "174 tests, …" became "197 tests, …" (0.987 similar) and a table cell went from "NaN refused" to "NaN and infinities refused" (0.894), and 4 of 7 languages kept the old count and the old cell. A cached translation is now reused only when its source differs from the new one in whitespace layout alone: runs of spaces or tabs within a line, whitespace at either end, CRLF versus LF. Line breaks, indentation and hard line breaks stay significant, because Markdown gives them meaning. Every other edit goes back to the model, including a changed word, number, punctuation mark, symbol, letter case or inline code span. Punctuation is not exempt, because it can reverse what a line says: text struck through with `~~`, a ✓ that became ✗, or +12% that became -12%. The rule lives in `getFuzzyCached`, so library callers of `./cache` get it too. Exact-key cache hits are unchanged. The cost: an edited segment costs one model call per language, where it used to cost none.
- The invariant-token guard is kept as a floor under that rule. It now covers every run of digits with its separators (`174`, `1,000`, `0.2105`) and inline-code placeholders as well as version tokens, and compares them in source order. Tokens are compared source against source, never against a translation, whose locale may write 1,000 as 1.000. 27 new tests in `src/cache.test.ts`, and 2 in the new `src/translateMarkdown.cache.test.ts`, which runs the real engine twice against an on-disk cache with only the Ollama batch layer mocked (345 tests across 19 files).
- `scripts/translate-readme.mjs` now counts fuzzy reuses in its summary line. Before this, a segment reused through the fuzzy cache appeared in neither the cached nor the to-translate count. A reproduction of the si-rpg-engine edit printed `5 translatable segments (3 cached, 0 to translate)`, and the two stale segments were the two missing from that count.
- **Inline code spans were transliterated into the target script** — `segmentMarkdown` protected fenced code blocks but not inline spans, so a span embedded in a prose sentence reached the model unguarded. Caught in ai-rpg-engine's shipped `README.hi.md`: 105 of 182 spans came back in Devanagari, plus 17 more across two package READMEs — `run <path>` as `रन <पथ>`, `--checkpoint` as `--चेकपॉइंट`, `@ai-rpg-engine/core` as `@ai-rpg-इंजन/कोर`, `buildCombatStack` as `बिल्डकॉम्बैटस्टैक`. A CLI command, a flag, an npm package name, and a function, none of which work when copied out of the docs; it had shipped for at least one release. Every inline span is now masked to a `⟦0⟧` placeholder before translation and restored after (new `src/codeSpans.ts`). The placeholder is a bracket pair around a digit run and nothing else — it carries no letters, so a transliterating model has nothing in it to convert; a word-shaped token like `POLYGLOT_SEP` would itself be transliterable. Restore **fails closed**: if the placeholders do not come back exactly once each, the segment reverts to source text with a warning, because untranslated prose is visible and reportable whereas a sentence that quietly lost its `npm install` target reads as correct.
- Keying the segment cache on the *masked* text invalidates entries written before this protection existed, so a stale cache cannot replay a transliterated identifier — and it widens dedup, collapsing sentences that differ only in which identifier they name.
- **Languages translated at the same time erased each other's cache entries** — `translate-all.mjs` translates two or three languages at once, each in its own child process. Every child loaded `.polyglot-cache.json` when it started and overwrote it when it finished, so the last to finish in each pair kept its entries and the others lost theirs. Half the languages then retranslated every segment on every run, and because TranslateGemma's output varies between runs, unchanged paragraphs churned in the diffs. On the 5090 rig, facet's cache held ja, fr, it and pt, and nothing for zh, es or hi. The same race is why only 4 of 7 languages got the stale fuzzy hits in si-rpg-engine on 2026-09-25. `saveCache` now does a three-way merge under a lock file. It re-reads the file and applies only what this process changed since it loaded: entries added or replaced, and entries removed by clearing, pruning or expiry. Everything else is kept as the file has it, and the result is written to a temporary file that is renamed over the cache. The merge alone is not enough: without the lock, 4 processes each saving 40 entries kept as few as 36 of 160 on Windows. A lock left by a killed process is broken after 10 s. Measured on translategemma:27b, a 7-language `translate-all` run now leaves all 7 languages cached, where it used to leave ja, fr, it and pt. A rerun makes no model calls and rewrites no translated file.
- **`--cache-clear` cleared every language, in every child**, so a full `translate-all --cache-clear` run ended with only Portuguese cached. `cacheClear` in `translateMarkdown`, and so `--cache-clear` in both scripts, now clears only the target language's entries. It also clears entries that carry no language tag (written before v1.7.0), because a lookup for this language could still return them. `clearCache(cache)` with no language still clears everything; `clearCache(cache, lang)` is new.
- `src/cache.concurrency.test.ts` (15 tests) covers interleaved load/save cycles, clears and prunes against a shared file, and four processes saving at once, each checking on every load that none of its earlier entries is gone. `src/translateMarkdown.concurrency.test.ts` (2 tests) translates two languages at once through the real engine and on-disk cache.

### Changed

- **`translategemma:27b` is the default model** across the CLI scripts and the MCP tool descriptions (was 12b), matching the blessed studio default. `scripts/translate-readme.mjs` honours `POLYGLOT_MODEL`; `--fast` still selects 2b.
- Per-language timeout in `scripts/translate-all.mjs` raised 300 s → 900 s. 27b on a long README legitimately exceeds five minutes; the old ceiling killed real work and reported it as a timeout.
- A code-placeholder preservation instruction is appended to the translation prompts **only when the text actually carries placeholders**, so protecting code spans does not churn the translation of every placeholder-free paragraph in the corpus.
- **npm releases publish through Trusted Publishing (OIDC)**, with provenance and no token. The previous workflow read an `NPM_TOKEN` secret that no longer exists and ran with `continue-on-error`, so a release went green without publishing; 1.7.2 was published from a local machine. The publish job now installs a current npm (≥ 11.5.1, which OIDC needs) into a sandbox rather than upgrading Node 22's bundled npm in place, and publishes only from the `v<version>` tag that matches `package.json`.
- **Docs brought up to date with this release.** The README, handbook, landing page, and `SECURITY.md` now cover the sixth tool (`translate_readme`), the 27B default with guidance for smaller GPUs, Ollama Cloud, inline code-span protection, the Node 20 minimum, and the cache behaviour above. The security scope now names the one optional secret (`OLLAMA_API_KEY`), the remote host it may be sent to, and the files `translate_readme` writes. The earlier text said the server handled no secrets and made no network calls beyond localhost, which this release made untrue.

### Security

- Closed 7 transitive advisories that landed after 2026-07-12 by extending the `overrides` block: `fast-uri` → ^4.1.1 (high — host confusion via backslash authority delimiter and failed IDN canonicalization), plus `@hono/node-server` ^2.0.12, `body-parser` ^2.3.0, `ip-address` ^10.3.1, and `qs` ^6.15.3. All arrive under `@modelcontextprotocol/sdk`. `npm audit --omit=dev --audit-level=high` (the CI gate) reports 0. The `fast-uri` bump crosses a major version, so it was smoke-tested beyond the suite: the built server completes a real MCP stdio `initialize` handshake and lists all 6 tools, exercising the ajv schema path `fast-uri` actually serves. The remaining `postcss`/`vite` advisories are dev-only, reached through `vitest`, and excluded by the gate's `--omit=dev` by design.

## [1.7.2] - 2026-05-14

### Fixed

- **Stale version tokens preserved through the fuzzy cache** — `getFuzzyCached()` in `src/cache.ts` now compares SemVer-style version tokens between the query and the candidate cache entry, and rejects the fuzzy match when the tokens disagree. Failure mode caught on the testing-os v1.2.2 release 2026-05-14: every translation pass produced README.{ja,zh,es,fr,hi,it,pt-BR}.md with the `<!-- version:start -->` marker block stamped at the *previous* release's version, because the marker-block segment had ~0.99 Levenshtein similarity to the previous release's cached segment (only the version number changed). The fuzzy cache returned the prior translation verbatim — old version token and all. The new check forces a fresh translation when version tokens differ, restoring correctness at the cost of ~7 extra Ollama calls per release (one per language). Added 4 new tests in the `getFuzzyCached` describe block + 5 in `extractInvariantTokens` + 4 in `hasSameInvariantTokens` (269 total tests across 14 files, up from 256).

### Changed

- **Ollama `generate()` timeout raised from 60 s to 300 s** in `src/ollama.ts`. The 60 s ceiling caught large README segments that legitimately need more time on the cold-load path of `translategemma:12b`. 5 minutes is the new ceiling — generous enough for long prose with cold-cache inference, still bounded so a real hang surfaces.

## [1.7.1] - 2026-03-25

### Added

- `--version` / `-V` flag on CLI entry point
- 5 version consistency tests (semver, >= 1.0.0, package.json match, CHANGELOG, --version flag)

## [1.7.0] - 2026-03-05

### Fixed

- **Cross-language contamination in fuzzy cache** — `getFuzzyCached()` now filters by `targetLang`, preventing translations in one language (e.g. Japanese) from being returned for queries targeting a different language (e.g. Spanish). Added `targetLang` field to `CacheEntry`; backward compatible with pre-v1.6.1 entries.

### Added

- 5 new cache tests for the cross-language fix (251 total tests across 13 files)

## [1.6.0] - 2026-03-05

### Added
- **Concurrency semaphore** — `Semaphore` class in `src/semaphore.ts` guards all Ollama `generate()` and `generateStream()` calls to prevent GPU OOM on systems with limited VRAM. Default limit: 1 (override via `POLYGLOT_CONCURRENCY` env var).
- **Fuzzy cache / translation memory** — `similarity()` (normalised Levenshtein), `getFuzzyCached()` in `src/cache.ts`. Near-miss segments (≥85% similar) reuse existing translations instead of re-translating. Cache entries now store source text for fuzzy comparison.
- **MCP progress tokens** — all 5 tool handlers now accept `extra` and send `notifications/progress` when the client provides a `progressToken`. Reports per-chunk (translate), per-segment-batch (translate_markdown), per-language (translate_all), and per-step (check_status).
- **`translate_all` MCP tool** — translates markdown into multiple languages at once (default: 7 — ja, zh, es, fr, hi, it, pt). Runs concurrently with semaphore-safe limiting. Includes nav bar injection and per-language progress reporting.
- **`src/translateAll.ts`** — core multi-language orchestrator extracted from `scripts/translate-all.mjs`, now a proper TypeScript module with `translateAll()`, `buildNavBar()`, `injectNavBar()` exports.
- **41 new tests** — `semaphore.test.ts` (8), expanded `cache.test.ts` (+16 for similarity & fuzzy), `translateAll.test.ts` (17). Total: 246 tests across 13 files.

### Changed
- `OllamaClient.generate()` and `generateStream()` now acquire a semaphore permit before calling Ollama and release it when done.
- `TranslateMarkdownResult` now includes `fuzzyMatched` field reporting fuzzy cache hits.
- `setCached()` accepts an optional `source` parameter for translation memory.
- `translateMarkdown` reports progress incrementally (cache hits reported immediately, translations after batch completes) instead of a single final callback.
- Server now registers 5 tools (was 4): translate, list_languages, translate_markdown, translate_all, check_status.

## [1.5.1] - 2026-03-05

### Added
- **MCP handler tests** — 13 tests covering all 4 tool handlers (translate, translate_markdown, list_languages, check_status), error propagation, and warning surfacing
- **Integration smoke test** — MCP handshake over stdio: spawns the server, completes initialize, calls list_languages, lists all tools. Runs in CI without Ollama.
- **translate/translateBatch tests** — 16 new tests for `translate()` (mocked Ollama: language validation, same-language rejection, streaming path, validation warnings, ensureRunning/ensureModel failures) and `translateBatch()` (empty input, single item, batch with separator, **fallback path when separators are mangled**)
- **generateStream tests** — 6 tests covering success, retry on 500, MODEL_NOT_FOUND, OLLAMA_UNAVAILABLE, missing response body, malformed NDJSON tolerance
- **Cache path traversal guard** — `getCachePath()` now validates the resolved path stays within the source file's directory; throws on traversal attempts
- **Dependabot configuration** — `.github/dependabot.yml` for weekly npm + GitHub Actions dependency updates

### Fixed
- **Language count discrepancy** — README, package.json, MCP tool descriptions, error hints, and source comments all said "55 languages" but the `LANGUAGES` array contains 57. Corrected to 57 everywhere.

## [1.5.0] - 2026-03-05

### Added
- `translateMarkdown()` core API — markdown-aware translation engine with segmentation, table parsing, caching, and validation
- `translate_markdown` MCP tool — translate entire markdown documents while preserving structure (code blocks, HTML, tables, URLs)
- `generateStream()` on `OllamaClient` — streaming token generation with async NDJSON parsing and retry logic
- `onToken` streaming callback on `translate()` — receive tokens as they arrive for progress/display
- `validate.ts` module — catches empty output, source echo, truncation, hallucination blowup, garbled text, model meta-commentary
- Automatic output validation in `translate()` and `translateMarkdown()` — warnings returned in results
- 50 new unit tests: `validate.test.ts` (15), `translateMarkdown.test.ts` (35)

### Fixed
- **Tagline translation bug** — `<p><strong>text</strong></p>` lines now translate correctly instead of staying in English
- Validation false-positive suppression for short technical strings (backtick terms, values like `~600 ms`)

### Changed
- `translate-readme.mjs` script rewritten as thin CLI wrapper over the core `translateMarkdown()` API (488 → 70 lines)
- `TranslateResult` now includes `warnings: string[]` field
- Package exports now include `./translateMarkdown` and `./validate`

## [1.4.0] - 2026-03-05

### Added
- Retry logic with exponential backoff for transient Ollama failures (`MAX_RETRIES=2`)
- Configurable default model via `POLYGLOT_MODEL` environment variable
- Unit tests for `translate` module (22 tests) and `ollama` module (14 tests)

### Fixed
- High-severity `hono` / `@hono/node-server` transitive dependency vulnerabilities

## [1.3.1] - 2026-03-05

### Added
- Unit tests for all pure modules: languages, polish, glossary, errors, cache (78 tests)
- `vitest.config.ts` configuration file
- `npm test` step in CI workflow (runs on both Node 18 and 22)

### Fixed
- CI `npm audit` no longer swallows failures (`|| true` removed, `--audit-level=high` enforced)
- `verify` script now includes `npm test` before build
- SCORECARD.md updated to honestly reflect the test gap in v1.3.0 remediation

## [1.3.0] - 2026-02-27

### Added
- `PolyglotError` structured error class (code, message, hint, cause, retryable)
- SECURITY.md with vulnerability reporting policy and data scope
- Threat model section in README (data touched, data NOT touched, network)
- CI badge in README
- CI workflow with Node 18 + 22 matrix, typecheck, build, dep audit
- `verify` script — typecheck + build + npm pack in one command
- SHIP_GATE.md and SCORECARD.md for product standards tracking

### Changed
- All error throws now use PolyglotError with structured codes
- `friendlyError` moved to src/errors.ts (consolidated error handling)
- MCP tool error responses use structured error formatting
- Bumped to v1.3.0 — all Shipcheck hard gates pass

## [1.2.1] - 2026-02-27

### Fixed
- Silent hangs during translation (improved timeout handling)
- Version string mismatch between package.json and MCP server

## [1.1.0] - 2026-02-26

### Added
- Batch translation mode (`translateBatch`) for multi-segment efficiency
- Segment-level translation cache with SHA-256 keys and 30-day TTL
- Multi-language parallel translation script (`translate-all.mjs`)
- Post-translation polish module for cleaning common artifacts

## [1.0.0] - 2026-02-25

### Added
- Initial release as MCP server
- 3 MCP tools: `translate`, `list_languages`, `check_status`
- 55 language support via TranslateGemma
- Ollama auto-start and auto-pull
- Built-in software glossary (12 technical terms)
- Text chunking at paragraph/sentence boundaries
- Landing page via @mcptoolshop/site-theme
- 8-language README translations
