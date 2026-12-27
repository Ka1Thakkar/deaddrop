#!/usr/bin/env node
import { run } from "./cli.ts";

const live = process.stderr.isTTY;
process.exitCode = await run(process.argv.slice(2), process.env, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  ...(live ? { progress: (done: number, total: number) => process.stderr.write(`\r${done} of ${total} files${done === total ? "\n" : ""}`) } : {}),
});
