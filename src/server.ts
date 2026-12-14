// HTTP API and web console. The API is the operations list served over HTTP:
//   GET  /api/ops              the operations and their arguments
//   POST /api/op/<name>        run one, with its arguments as a JSON body
//   GET  /api/run/stream       run the world and stream log entries (server-sent events)

import { join, resolve } from "node:path";
import { KworldError } from "./core/types.ts";
import { findOp, makeContext, ops } from "./ops.ts";

const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/console.js": ["console.js", "text/javascript; charset=utf-8"],
  "/console.css": ["console.css", "text/css; charset=utf-8"],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export function makeHandler(worldDir: string) {
  const dir = resolve(worldDir);
  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const file = STATIC[url.pathname];
    if (file) return new Response(Bun.file(join(import.meta.dir, "console", file[0])), { headers: { "content-type": file[1] } });

    if (url.pathname === "/api/ops") {
      return json({ ok: true, result: ops.map((o) => ({ name: o.name, summary: o.summary, args: o.args })) });
    }

    if (url.pathname === "/api/run/stream") {
      const input = Object.fromEntries(url.searchParams);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const send = (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          try {
            const result = await findOp("run")!.run(makeContext(dir, (entry) => send("entry", entry)), input);
            send("done", { id: result.id, dir: result.dir, events: result.events, rejected: result.rejected });
          } catch (e) {
            send("failed", e instanceof KworldError ? { code: e.code, message: e.message, hint: e.hint } : { code: "internal", message: String(e) });
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    }

    const match = url.pathname.match(/^\/api\/op\/([a-z]+)$/);
    if (match) {
      const op = findOp(match[1]);
      if (!op) return json({ ok: false, error: { code: "op.unknown", message: `no operation "${match[1]}"` } }, 404);
      if (op.name === "new") return json({ ok: false, error: { code: "op.cli_only", message: "`new` is available from the command line only" } }, 400);
      try {
        const input = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : Object.fromEntries(url.searchParams);
        const result = await op.run(makeContext(dir), input);
        return json({ ok: !(op.failed?.(result) ?? false), op: op.name, result });
      } catch (e) {
        if (e instanceof KworldError) return json({ ok: false, op: op.name, error: { code: e.code, message: e.message, hint: e.hint } }, 400);
        return json({ ok: false, op: op.name, error: { code: "internal", message: String(e) } }, 500);
      }
    }
    return json({ ok: false, error: { code: "not_found", message: url.pathname } }, 404);
  };
}

export async function serve(worldDir: string, port: number) {
  const server = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: makeHandler(worldDir) });
  console.log(`kworld console: http://${server.hostname}:${server.port}  (world: ${resolve(worldDir)})`);
  await new Promise(() => {});
}
