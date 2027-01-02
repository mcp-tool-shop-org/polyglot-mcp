#!/usr/bin/env node

/**
 * Bulk multi-repo README translation CLI with warm Google Colab worker pooling
 * and per-repo failure isolation.
 *
 * Usage:
 *   node scripts/translate-fleet.mjs --colab --cards=L4,T4 --workers=5 --from-file repos.txt
 *   node scripts/translate-fleet.mjs --dry-run --colab --cards=L4,T4 --workers=5 repoA/README.md repoB
 */

import { runFleetCli } from "../dist/fleet-batch.js";

const exitCode = await runFleetCli(process.argv.slice(2));
process.exit(exitCode);
