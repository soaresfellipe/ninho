#!/usr/bin/env bun
/**
 * Ninho — entrypoint CLI.
 *
 * Uso: bun run src/index.ts [run "<prompt>" | doctor] [flags]
 */

import { runCli } from './surfaces/cli.ts';

process.exitCode = await runCli(process.argv.slice(2));
