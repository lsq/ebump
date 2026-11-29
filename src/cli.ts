#!/usr/bin/env node
import { parseArgs } from "./args.js";
import { runAutobump } from "./run.js";

async function main(): Promise<void> {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }

  try {
    process.exitCode = await runAutobump(options);
  } catch (error) {
    console.error((error as Error).stack ?? (error as Error).message);
    process.exitCode = 2;
  }
}

await main();
