// HTTP API and web console. The API is the operations list served over HTTP:
//   GET  /api/ops               the operations and their arguments
//   GET  /api/worlds            the worlds next to the one served, and which is the default
//   POST /api/op/<name>         run one operation, with its arguments as a JSON body
//   GET  /api/stream/<name>     run one operation and stream its progress (server-sent events);
//                               used for `run` and `ingest`
//   POST /api/run/control       pause, resume, step or stop a run started through the stream
// Every call takes `?world=<name>` to pick one of the listed worlds.
//
// The server listens on this machine only. It can spend money (model calls) and
// write files, so a page from some other site must not be able to drive it: every
// API call needs the token that the console page is served with, and the Host
// header must name this machine.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { KworldError } from "./core/types.ts";
import type { LlmClient } from "./llm/index.ts";
import { findOp, makeContext, ops } from "./ops.ts";
import type { RunHandle } from "./run/engine.ts";

const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/console.js": ["console.js", "text/javascript; charset=utf-8"],
  "/lab.js": ["lab.js", "text/javascript; charset=utf-8"],
  "/console.css": ["console.css", "text/css; charset=utf-8"],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const failure = (e: unknown) => (e instanceof KworldError ? { code: e.code, message: e.message, hint: e.hint } : { code: "internal", message: String(e) });

export interface HandlerOptions {
  /** When set, API calls must carry it (header `x-kworld-token` or `?token=`). `serve` always sets one. */
  token?: string;
  /** Model client for operations that need one; the real one when absent. */
  llm?: LlmClient;
}

export function makeHandler(worldDir: string, opts: HandlerOptions = {}) {
  const first = resolve(worldDir);
  // The page's files are read once, when the server starts. A server that keeps running while the code on disk
  // changes then still serves the page that matches its own operations, not a newer page it cannot answer.
  const pages = new Map(Object.entries(STATIC).map(([route, [name, type]]) => [route, { name, type, body: readFileSync(join(import.meta.dir, "console", name), "utf8") }]));
  // Worlds that can be picked: the directories next to the served one that hold a world.yaml.
  const root = dirname(first);
  const runs = new Map<string, RunHandle>();

  const worlds = () =>
    readdirSync(root)
      .filter((name) => !name.startsWith(".") && statSync(join(root, name)).isDirectory() && existsSync(join(root, name, "world.yaml")))
      .map((name) => {
        let title = name;
        try {
          title = parseYaml(readFileSync(join(root, name, "world.yaml"), "utf8"))?.name ?? name;
        } catch {
          /* an unreadable world.yaml still lists the world, under its directory name */
        }
        return { dir: name, name: title };
      });
  const dirOf = (url: URL) => {
    const name = url.searchParams.get("world");
    if (!name) return first;
    // Only a plain directory name next to the served world: no paths.
    if (name !== basename(name) || !existsSync(join(root, name, "world.yaml"))) throw new KworldError("world.not_found", `no world "${name}" in ${root}`);
    return join(root, name);
  };

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const file = pages.get(url.pathname);
    if (file) {
      // Never cached by the browser either: after a restart the page and its scripts are fetched again together.
      const headers = { "content-type": file.type, "cache-control": "no-store" };
      return new Response(file.name === "index.html" ? file.body.replace("__KWORLD_TOKEN__", opts.token ?? "") : file.body, { headers });
    }
    if (!url.pathname.startsWith("/api/")) return json({ ok: false, error: { code: "not_found", message: url.pathname } }, 404);

    if (opts.token) {
      const host = (req.headers.get("host") ?? url.host).replace(/:\d+$/, "");
      if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return json({ ok: false, error: { code: "forbidden", message: "this server answers on this machine only" } }, 403);
      if ((req.headers.get("x-kworld-token") ?? url.searchParams.get("token")) !== opts.token) {
        return json({ ok: false, error: { code: "forbidden", message: "missing or wrong token", hint: "Open the console page, or pass the token printed when the server started." } }, 403);
      }
    }

    try {
      if (url.pathname === "/api/ops") return json({ ok: true, result: ops.map((o) => ({ name: o.name, summary: o.summary, args: o.args })) });
      if (url.pathname === "/api/worlds") return json({ ok: true, result: { root, default: basename(first), worlds: worlds() } });

      if (url.pathname === "/api/run/control") {
        const body = (await req.json().catch(() => ({}))) as { id?: string; action?: string };
        const run = body.id ? runs.get(body.id) : undefined;
        if (!run) return json({ ok: false, error: { code: "run.not_found", message: `no running run "${body.id}"` } }, 404);
        if (body.action === "pause") run.control.pause();
        else if (body.action === "resume") run.control.resume();
        else if (body.action === "step") run.control.step();
        else if (body.action === "stop") run.control.stop();
        else return json({ ok: false, error: { code: "run.bad_action", message: `unknown action "${body.action}"`, hint: "Use pause, resume, step or stop." } }, 400);
        return json({ ok: true, result: { id: body.id, state: run.control.state } });
      }

      const streamed = url.pathname.match(/^\/api\/stream\/([a-z]+)$/);
      if (streamed) {
        const op = findOp(streamed[1]!);
        if (!op) return json({ ok: false, error: { code: "op.unknown", message: `no operation "${streamed[1]}"` } }, 404);
        const dir = dirOf(url);
        const input: Record<string, unknown> = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "token" && k !== "world"));
        const encoder = new TextEncoder();
        let started: RunHandle | undefined;
        const stream = new ReadableStream({
          async start(controller) {
            const send = (event: string, data: unknown) => {
              try {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
              } catch {
                /* the page went away; the operation still finishes and saves its result */
              }
            };
            const ctx = makeContext(dir, (entry) => send("entry", entry), {
              llm: opts.llm,
              onEvent: send,
              onRun(handle) {
                started = handle;
                runs.set(handle.id, handle);
                send("run", { id: handle.id, agents: handle.agents, state: handle.control.state });
              },
            });
            try {
              const result = await op.run(ctx, input);
              // The log and the frames were already streamed; the closing message carries the rest.
              const { log: _log, ...rest } = result ?? {};
              send("done", rest);
            } catch (e) {
              send("failed", failure(e));
            }
            if (started) runs.delete(started.id);
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          },
          cancel() {
            // Closing the page ends a run that is waiting or still going.
            started?.control.stop();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      }

      const match = url.pathname.match(/^\/api\/op\/([a-z]+)$/);
      if (match) {
        const op = findOp(match[1]!);
        if (!op) return json({ ok: false, error: { code: "op.unknown", message: `no operation "${match[1]}"` } }, 404);
        const input = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : Object.fromEntries(url.searchParams);
        if (op.name === "new") {
          // From the console a new world is always created next to the others, under a plain name.
          const name = String(input.dir ?? "").trim();
          if (!name || name !== basename(name) || name.startsWith(".")) throw new KworldError("world.bad_name", `"${name}" cannot be used as a world directory`, "Use a plain name without slashes.");
          input.dir = join(root, name);
        }
        // "-" means "read the key from standard input", which only the command line has.
        if (input.key === "-") throw new KworldError("models.no_stdin", "a key cannot be read from standard input over HTTP", "Send the key itself.");
        const result = await op.run(makeContext(op.name === "new" ? first : dirOf(url), undefined, { llm: opts.llm }), input);
        return json({ ok: !(op.failed?.(result) ?? false), op: op.name, result });
      }
      return json({ ok: false, error: { code: "not_found", message: url.pathname } }, 404);
    } catch (e) {
      return json({ ok: false, error: failure(e) }, e instanceof KworldError ? 400 : 500);
    }
  };
}

export async function serve(worldDir: string, port: number) {
  const token = process.env.KWORLD_TOKEN ?? crypto.randomUUID().replace(/-/g, "");
  const server = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: makeHandler(worldDir, { token }) });
  console.log(`kworld console: http://${server.hostname}:${server.port}  (world: ${resolve(worldDir)})`);
  console.log(`API token for other programs: ${token}  (send it as the x-kworld-token header)`);
  await new Promise(() => {});
}
