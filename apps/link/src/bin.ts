#!/usr/bin/env node
import { main } from "./cli.js";
main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stdout.write(`Error: ${(e as Error).message}\n`); process.exit(1); });
