# Contributing to `@mcptoolshop/polyglot-mcp`

Thank you for your interest in contributing to `polyglot-mcp`.

## Development Setup

Requirements:
- Node.js >= 20 (Node 22+ recommended)
- npm

Install dependencies and build:

```bash
npm ci
npm run build
```

## Verification Checks

All unit, integration, and property-based fuzz tests run offline with zero GPU or Ollama instance required:

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

Or run everything in one command:

```bash
npm run verify
```

## Pull Requests

1. Fork the repository and create a branch from `main`.
2. Keep changes focused and add or update tests in `src/*.test.ts` (including property-based tests in `src/fuzz.test.ts` for parser, masking, chunking, or survival changes).
3. Ensure `npm run verify` passes with zero errors and no skipped or failing tests.
4. Open a pull request against `main` with a clear summary of what changed and why.

## Security

Please do not report security vulnerabilities in public issues. See [SECURITY.md](SECURITY.md) for private disclosure instructions and response SLAs.
