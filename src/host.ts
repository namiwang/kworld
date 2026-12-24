// What the console talks to: the worlds under one directory, the operations on them and the runs in progress.
// `kworld serve` puts this behind HTTP (server.ts); the page-only build calls it directly (web/main.ts).

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { KworldError } from "./core/types.ts";
import { findOp, makeContext, ops } from "./ops/index.ts";
import type { RunHandle } from "./run/engine.ts";

export const failure = (e: unknown) => (e instanceof KworldError ? { code: e.code, message: e.message, hint: e.hint } : { code: "internal", message: String(e) });

/** `root` holds the worlds, one directory each; `first` names the one used when a call names none. */
export function makeHost(root: string, first: string) {
  const runs = new Map<string, RunHandle>();

  const dirOf = (world?: string | null) => {
    const name = world || first;
    // Only a plain directory name under the root: no paths.
    if (name !== basename(name) || !existsSync(join(root, name, "world.yaml"))) throw new KworldError("world.not_found", `no world "${name}" in ${root}`);
    return join(root, name);
  };
  const need = (name: string) => {
    const op = findOp(name);
    if (!op) throw new KworldError("op.unknown", `no operation "${name}"`);
    return op;
  };

  return {
    ops: () => ops.map((o) => ({ name: o.name, summary: o.summary, args: o.args })),

    /** The directories under the root that hold a world.yaml. */
    worlds: () => ({
      root,
      default: first,
      worlds: readdirSync(root)
        .filter((name) => !name.startsWith(".") && statSync(join(root, name)).isDirectory() && existsSync(join(root, name, "world.yaml")))
        .map((name) => {
          try {
            const file = parseYaml(readFileSync(join(root, name, "world.yaml"), "utf8"));
            return { dir: name, name: String(file?.name ?? name), summary: file?.summary ? String(file.summary) : undefined };
          } catch {
            // An unreadable world.yaml still lists the world, under its directory name.
            return { dir: name, name, summary: undefined };
          }
        }),
    }),

    async op(name: string, world: string | null | undefined, input: Record<string, unknown>) {
      const op = need(name);
      let dir: string;
      if (op.name === "new") {
        // From the console a new world is always created next to the others, under a plain name.
        const made = String(input.dir ?? "").trim();
        if (!made || made !== basename(made) || made.startsWith(".")) throw new KworldError("world.bad_name", `"${made}" cannot be used as a world directory`, "Use a plain name without slashes.");
        // It can start as a copy of one of the others.
        input = { ...input, dir: join(root, made), ...(input.fork ? { fork: dirOf(String(input.fork)) } : {}) };
        dir = root;
      } else dir = dirOf(world);
      // The world a source is taken from is one of the others here, named like them.
      if (input.from) input = { ...input, from: dirOf(String(input.from)) };
      // "-" means "read the key from standard input", which only the command line has.
      if (input.key === "-") throw new KworldError("models.no_stdin", "a key cannot be read from standard input here", "Send the key itself.");
      const result = await op.run(makeContext(dir), input);
      return { ok: !(op.failed?.(result) ?? false), op: op.name, result };
    },

    /**
     * Runs an operation that reports progress as it goes (`run`, `ingest`): every step goes to `send`, and so does
     * the end, as "done" or "failed". `stop` ends a run that is waiting or still going.
     */
    stream(name: string, world: string | null | undefined, input: Record<string, unknown>, send: (event: string, data: unknown) => void) {
      let started: RunHandle | undefined;
      const finished = (async () => {
        try {
          const ctx = makeContext(dirOf(world), (entry) => send("entry", entry), {
            onEvent: send,
            onRun(handle) {
              started = handle;
              runs.set(handle.id, handle);
              send("run", { id: handle.id, state: handle.control.state });
            },
          });
          // The log and the frames were already sent; the closing message carries the rest.
          const { log: _log, ...rest } = (await need(name).run(ctx, input.from ? { ...input, from: dirOf(String(input.from)) } : input)) ?? {};
          send("done", rest);
        } catch (e) {
          send("failed", failure(e));
        }
        if (started) runs.delete(started.id);
      })();
      return { finished, stop: () => started?.control.stop() };
    },

    /** Pause, resume, step or stop a run started through `stream`. */
    control(id: string | undefined, action: string | undefined) {
      const run = id ? runs.get(id) : undefined;
      if (!run) throw new KworldError("run.not_found", `no running run "${id}"`);
      if (action === "pause") run.control.pause();
      else if (action === "resume") run.control.resume();
      else if (action === "step") run.control.step();
      else if (action === "stop") run.control.stop();
      else throw new KworldError("run.bad_action", `unknown action "${action}"`, "Use pause, resume, step or stop.");
      return { id, state: run.control.state };
    },
  };
}

export type Host = ReturnType<typeof makeHost>;
