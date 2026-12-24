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

import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { KworldError } from "./core/types.ts";
import { failure, makeHost } from "./host.ts";

const CONSOLE = join(import.meta.dir, "console");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

/** `token` is what every API call must carry (header `x-kworld-token` or `?token=`). */
function makeHandler(worldDir: string, token: string) {
  const first = resolve(worldDir);
  // The worlds that can be picked are the directories next to the served one.
  const host = makeHost(dirname(first), basename(first));
  // The page's files are read once, when the server starts. A server that keeps running while the code on disk
  // changes then still serves the page that matches its own operations, not a newer page it cannot answer.
  const pages = new Map(
    readdirSync(CONSOLE)
      .filter((name) => TYPES[extname(name)])
      .map((name) => [name === "index.html" ? "/" : `/${name}`, { name, type: TYPES[extname(name)]!, body: readFileSync(join(CONSOLE, name), "utf8") }]),
  );

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const file = pages.get(url.pathname);
    if (file) {
      // Never cached by the browser either: after a restart the page and its scripts are fetched again together.
      const headers = { "content-type": file.type, "cache-control": "no-store" };
      return new Response(file.name === "index.html" ? file.body.replace("__KWORLD_TOKEN__", token) : file.body, { headers });
    }
    if (!url.pathname.startsWith("/api/")) return json({ ok: false, error: { code: "not_found", message: url.pathname } }, 404);

    const from = (req.headers.get("host") ?? url.host).replace(/:\d+$/, "");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(from)) return json({ ok: false, error: { code: "forbidden", message: "this server answers on this machine only" } }, 403);
    if ((req.headers.get("x-kworld-token") ?? url.searchParams.get("token")) !== token) {
      return json({ ok: false, error: { code: "forbidden", message: "missing or wrong token", hint: "Open the console page, or pass the token printed when the server started." } }, 403);
    }

    const world = url.searchParams.get("world");
    const [, , kind, name] = url.pathname.split("/");
    try {
      if (url.pathname === "/api/ops") return json({ ok: true, result: host.ops() });
      if (url.pathname === "/api/worlds") return json({ ok: true, result: host.worlds() });
      if (url.pathname === "/api/run/control") {
        const body = (await req.json().catch(() => ({}))) as { id?: string; action?: string };
        return json({ ok: true, result: host.control(body.id, body.action) });
      }
      if (kind === "stream" && name) {
        const input = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "token" && k !== "world"));
        const encoder = new TextEncoder();
        let running: { stop(): void } | undefined;
        const stream = new ReadableStream({
          start(controller) {
            running = host.stream(name, world, input, (event, data) => {
              try {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
                if (event === "done" || event === "failed") controller.close();
              } catch {
                /* the page went away; the operation still finishes and saves its result */
              }
            });
          },
          // Closing the page ends a run that is waiting or still going.
          cancel: () => running?.stop(),
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      }
      if (kind === "op" && name) {
        const input = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : Object.fromEntries(url.searchParams);
        return json(await host.op(name, world, input));
      }
      return json({ ok: false, error: { code: "not_found", message: url.pathname } }, 404);
    } catch (e) {
      return json({ ok: false, error: failure(e) }, e instanceof KworldError ? 400 : 500);
    }
  };
}

export async function serve(worldDir: string, port: number) {
  const token = process.env.KWORLD_TOKEN ?? crypto.randomUUID().replace(/-/g, "");
  const server = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: makeHandler(worldDir, token) });
  console.log(`kworld console: http://${server.hostname}:${server.port}  (world: ${resolve(worldDir)})`);
  console.log(`API token for other programs: ${token}  (send it as the x-kworld-token header)`);
  await new Promise(() => {});
}
