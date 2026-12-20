#!/usr/bin/env bun
// The kworld command line. Built for agents as much as for people:
//   --json prints one JSON object: { ok, op, result } or { ok: false, error }
//   exit codes: 0 done, 1 the operation reports a failure (e.g. validation errors),
//               2 wrong usage, 3 unexpected internal error.

import { KworldError } from "./core/types.ts";
import { findOp, makeContext, ops, showEntry, type Op } from "./ops/index.ts";

const EXIT = { ok: 0, failed: 1, usage: 2, internal: 3 } as const;

function usage(): string {
  const width = Math.max(...ops.map((o) => o.name.length), "serve".length);
  return [
    "kworld <command> [arguments] [--world <dir>] [--json]",
    "",
    ...ops.map((o) => `  ${o.name.padEnd(width)}  ${o.summary}`),
    `  ${"serve".padEnd(width)}  Start the HTTP API and the web console (--port, default 4173).`,
    "",
    "`kworld <command> --help` shows a command's arguments.",
    "Exit codes: 0 done, 1 failed check, 2 wrong usage, 3 internal error.",
  ].join("\n");
}

function opHelp(op: Op): string {
  const pos = op.args.filter((a) => a.positional).map((a) => (a.required ? `<${a.name}${a.rest ? "..." : ""}>` : `[${a.name}${a.rest ? "..." : ""}]`));
  return [
    `kworld ${op.name} ${pos.join(" ")}`,
    op.summary,
    ...op.args.map((a) => `  ${a.positional ? a.name : `--${a.name}`}${a.type === "boolean" ? "" : a.positional ? "" : " <value>"}  ${a.summary}`),
    "  --world <dir>  World directory (default: current directory).",
    "  --json  Print JSON.",
  ].join("\n");
}

class UsageError extends Error {}

function parseArgs(op: Op, argv: string[]) {
  const input: Record<string, unknown> = {};
  const positionals = op.args.filter((a) => a.positional);
  const rest: string[] = [];
  let json = false;
  let help = false;
  let world = process.env.KWORLD_WORLD ?? ".";
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (!word.startsWith("--")) {
      rest.push(word);
      continue;
    }
    const [name, inline] = word.slice(2).split(/=(.*)/s);
    if (name === "json") json = true;
    else if (name === "help") help = true;
    else if (name === "world") world = inline ?? argv[++i];
    else {
      const arg = op.args.find((a) => a.name === name && !a.positional);
      if (!arg) throw new UsageError(`unknown option --${name} for "${op.name}"`);
      if (arg.type === "boolean") input[name] = true;
      else {
        const value = inline ?? argv[++i];
        if (value === undefined) throw new UsageError(`--${name} needs a value`);
        input[name] = arg.type === "number" ? Number(value) : value;
      }
    }
  }
  for (const arg of positionals) {
    if (arg.rest) input[arg.name] = rest.splice(0);
    else if (rest.length) input[arg.name] = rest.shift();
    if (arg.required && (input[arg.name] === undefined || (Array.isArray(input[arg.name]) && !(input[arg.name] as unknown[]).length))) {
      if (!help) throw new UsageError(`missing <${arg.name}>`);
    }
  }
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
  return { input, json, help, world };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(usage());
    return EXIT.ok;
  }
  const wantsJson = rest.includes("--json");
  const fail = (code: string, message: string, hint: string | undefined, exit: number) => {
    if (wantsJson) console.log(JSON.stringify({ ok: false, op: command, error: { code, message, hint } }));
    else console.error(`error ${code}: ${message}${hint ? `\n  ${hint}` : ""}`);
    return exit;
  };

  if (command === "serve") {
    const { serve } = await import("./server.ts");
    const port = Number(rest[rest.indexOf("--port") + 1]) || 4173;
    const worldAt = rest.indexOf("--world");
    await serve(worldAt >= 0 ? rest[worldAt + 1] : (process.env.KWORLD_WORLD ?? "."), port);
    return EXIT.ok;
  }

  const op = findOp(command);
  if (!op) return fail("op.unknown", `no command "${command}"`, "Run `kworld help`.", EXIT.usage);
  try {
    const { input, json, help, world } = parseArgs(op, rest);
    if (help) {
      console.log(opHelp(op));
      return EXIT.ok;
    }
    const live = !json && op.name === "run";
    const print = (line: string) => line && console.log(line);
    const ctx = makeContext(world, live ? (e) => print(showEntry(e, input.trace === true)) : undefined, {
      onEvent: !json && op.name === "ingest" ? (name, data: any) => name === "step" && console.error(`  ${data.ok ? "ok  " : "FAIL"} ${data.step}: ${data.note}`) : undefined,
    });
    const result = await op.run(ctx, input);
    const failed = op.failed?.(result) ?? false;
    if (json) console.log(JSON.stringify({ ok: !failed, op: op.name, result }));
    else if (live) console.log(`Log saved to ${result.dir}/log.jsonl`);
    else console.log(op.text ? op.text(result) : JSON.stringify(result, null, 2));
    return failed ? EXIT.failed : EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) return fail("usage", e.message, `Run \`kworld ${command} --help\`.`, EXIT.usage);
    if (e instanceof KworldError) return fail(e.code, e.message, e.hint, EXIT.failed);
    return fail("internal", (e as Error).stack ?? String(e), undefined, EXIT.internal);
  }
}

process.exitCode = await main(process.argv.slice(2));
