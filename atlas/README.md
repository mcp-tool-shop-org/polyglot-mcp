# polyglot-mcp: how it works

Mapped at 2027-01-02 from commit f9fe042 by Atlas 1.28.0.

## What this is

8 parts, mostly TypeScript (67 files), JavaScript (7), Python (4), Astro (2), CSS (2) and shell (2). Work enters through 6 doors; the busiest is CI, which reaches 2 parts. It publishes to npm. It deploys a site to GitHub Pages. People run polyglot-mcp. People import @mcptoolshop/polyglot-mcp.

## What changed since 2027-01-02 (7f03b92)

- CI now also runs src/fleet-batch.test.ts.
- Publish to npm now also runs src/fleet-batch.test.ts.
- README.pt-BR.md is now also read by src/fleet-batch.test.ts.
- scripts/translate-fleet.mjs is now read by src/fleet-batch.test.ts.
- 3 files added and 1 changed content, across 2 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main touching 12 paths; or by hand. Runs site/check-site.mjs, site/astro.config.mjs, site/src/ and 40 more; builds src/.
2. **Deploy site to GitHub Pages.** On a pull request to main touching 2 paths; on a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
3. **Publish to npm.** When a release is published; or by hand. Runs src/cache.concurrency.test.ts, src/cache.test.ts, src/cli.test.ts and 37 more; builds src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`13 9 * * 1`), Monday at 09:13 UTC; or by hand. Runs no file this map can see.
5. **@mcptoolshop/polyglot-mcp** (the package people import). Loads src/index.ts, src/cache.ts, src/codeSpans.ts and 15 more.
6. **polyglot-mcp** (a command people run). Runs src/index.ts.

## What happens through CI

1. The workflow runs site/check-site.mjs, site/astro.config.mjs and site/src/ in site and 40 files in src; it builds src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site on a push to main or by hand.

**Publish to npm** runs src/cache.concurrency.test.ts, src/cache.test.ts, src/cli.test.ts and 37 more, builds src/, and publishes to npm.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/polyglot-mcp** (the package people import) loads src/index.ts, src/cache.ts, src/codeSpans.ts and 15 more.

**polyglot-mcp** (a command people run) runs src/index.ts.

## What breaks what

- **src** is imported by 1 part (scripts) and sits on the path of 4 doors.
- **site** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

- **src/pinCorrections.ts** and **src/survival.ts** changed together in 5 of 6 commits, inside the src part.
- **src/protectedTerms.test.ts** and **src/survival.test.ts** changed together in 5 of 7 commits, inside the src part.
- **scripts/translate-all.mjs** and **scripts/translate-readme.mjs** changed together in 7 of 13 commits, inside the scripts part.
- **scripts/translate-all.mjs** and **src/translateAll.ts** changed together in 6 of 12 commits, and the scripts part imports the src part.
- **src/ollama.ts** and **src/translate.ts** changed together in 4 of 8 commits, inside the src part.

1 file changed together with its own test, as expected.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 2 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **site** is imported by no test.

scripts is touched by tests only through a spawn: a test runs its files as a child process.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .claude/, .github/, assets/, docs/ and the repository root; 6 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/index.ts → src/translate.ts → src/colab.ts → src/numCtx.ts → src/codeSpans.ts → src/protectedTerms.ts → src/errors.ts

Read those in order to follow one pull request end to end.

Beside the path, src/translate.ts also calls src/languages.ts, src/glossary.ts, src/polish.ts and src/validate.ts. Beside the path, src/numCtx.ts also calls src/glossary.ts.

## What this map cannot see

- 6 writes and 18 reads use paths built at run time and are not named here.
- 15 writes and 35 reads go to a path their caller passes, not to this repository.
- 2 writes and 6 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 1 read goes to the directory the command is run in (LICENSE), not to this repository.
- 43 commands are built at run time and not followed, 41 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
