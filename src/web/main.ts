// The page-only build of kworld: the console and the engine in one page, with no server behind it.
// Worlds are files in memory (files.ts). The published example worlds come with the page; whatever the
// visitor adds or changes, and their providers and keys, is saved in this browser (IndexedDB) and
// nowhere else. Model calls go from the page straight to the provider's address.

// @ts-ignore: made by scripts/build-web.ts: the pack of each published world, keyed by the text of its pack.ts.
import packs from "kworld:packs";
import { join } from "node:path";
import { packCode } from "../core/world.ts";
import { failure, makeHost } from "../host.ts";
import { place, readFileSync, watch } from "./files.ts";

const ROOT = "/worlds";

// A pack is code. A page runs the packs it was published with and no others: a world's pack runs when its
// pack.ts is, to the letter, one of those (a world started like an example has a copy).
packCode.load = async (worldDir, entry) => {
  const pack = (packs as Map<string, { default: any }>).get(readFileSync(join(worldDir, entry, "pack.ts")));
  if (!pack) throw new Error("this page runs only the packs of its example worlds; a world with a pack of its own needs kworld on your computer");
  return pack;
};

// ---------------------------------------------------------------- what this browser saved

const request = <T>(r: IDBRequest<T>) => new Promise<T>((done, fail) => ((r.onsuccess = () => done(r.result)), (r.onerror = () => fail(r.error))));

async function openSaved() {
  const open = indexedDB.open("kworld", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("files");
  const db = await request(open);
  const store = (mode: IDBTransactionMode) => db.transaction("files", mode).objectStore("files");
  // Changes are written together, shortly after they happen: a run appends to its log many times a second.
  const waiting = new Map<string, string | null>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Writes what is waiting. Done when it is safely saved. */
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!waiting.size) return Promise.resolve();
    const s = store("readwrite");
    for (const [path, text] of waiting) s.put(text, path);
    waiting.clear();
    return new Promise<void>((done) => (s.transaction.oncomplete = () => done()));
  };
  return {
    /** Every saved path with its text; null marks a published file the visitor's work removed. */
    async all() {
      const s = store("readonly");
      const [paths, texts] = await Promise.all([request(s.getAllKeys()), request(s.getAll())]);
      return paths.map((path, i) => [String(path), texts[i] as string | null] as const);
    },
    put(path: string, text: string | null) {
      waiting.set(path, text);
      timer ??= setTimeout(flush, 100);
    },
    flush,
    /** Forgets everything saved under a directory. */
    async forget(dir: string) {
      await flush();
      const s = store("readwrite");
      for (const path of await request(s.getAllKeys())) if (String(path).startsWith(`${dir}/`)) s.delete(path);
      await new Promise((done) => (s.transaction.oncomplete = done));
    },
  };
}

// ---------------------------------------------------------------- start

const published = (name: string) => fetch(`worlds/${name}.json`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`worlds/${name}.json did not load`)))) as Promise<Record<string, string>>;

async function start() {
  // Every published world is listed (its world.yaml is in the index); only the one being looked at is loaded whole.
  const index = await published("index");
  for (const [name, worldFile] of Object.entries(index)) place(join(ROOT, name, "world.yaml"), worldFile);
  const first = Object.keys(index)[0] ?? "";
  const saved = await openSaved();
  /** Puts a published world in place whole, with what this browser changed in it on top. Once per world. */
  const whole = new Set<string>();
  const load = async (name: string) => {
    if (!index[name] || whole.has(name)) return;
    whole.add(name);
    for (const [path, text] of Object.entries(await published(name))) place(join(ROOT, name, path), text);
    for (const [path, text] of await saved.all()) if (path.startsWith(`${ROOT}/${name}/`)) place(path, text);
  };
  for (const [path, text] of await saved.all()) place(path, text);
  // Only the world the address names is loaded now; another is loaded when it is first used.
  await load(new URLSearchParams(location.search).get("world") ?? "");
  watch.changed = saved.put;

  const host = makeHost(ROOT, first);
  // Results and errors reach the console as they do over HTTP: as plain data.
  const plain = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
  // An answer is given once what the work wrote is saved: the console often loads another page right after.
  const answer = async <T>(work: () => T | Promise<T>) => {
    try {
      return plain(await work());
    } catch (e) {
      throw Object.assign(new Error(), failure(e));
    } finally {
      await saved.flush();
    }
  };
  return {
    worlds: () =>
      answer(async () => {
        // Which published worlds this browser holds changes to.
        const paths = (await saved.all()).map(([path]) => path);
        const published = Object.keys(index);
        return { ...host.worlds(), published, changed: published.filter((name) => paths.some((p) => p.startsWith(`${ROOT}/${name}/`))) };
      }),
    op: (name: string, world: string | null, input: Record<string, unknown> = {}) =>
      answer(async () => {
        // An operation on a published world, or one that takes from it, needs that world's files.
        await load(world ?? first);
        if (name === "adopt") await load(String(input.from));
        if (name === "new" && input.fork) await load(String(input.fork));
        return (await host.op(name, world, input)).result;
      }),
    control: (id: string, action: string) => answer(() => host.control(id, action)),
    stream(name: string, world: string | null, params: Record<string, unknown>, on: Record<string, (data: any) => void>) {
      // Over HTTP the arguments of a stream are text; the operations get the same here.
      const input = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
      const send = async (event: string, data: unknown) => {
        if (event === "done" || event === "failed") await saved.flush();
        on[event]?.(plain(data));
      };
      let running: { stop(): void } | undefined;
      load(world ?? first).then(() => (running = host.stream(name, world, input, send)));
      return { close: () => running?.stop() };
    },
    /** Forgets what this browser saved for a world: a published world is as published again, another is gone. */
    forget: (world: string) => saved.forget(join(ROOT, world)),
  };
}

const ready = start();
// The console calls these; each waits until the files are in place.
(globalThis as any).kworld = {
  ready,
  worlds: () => ready.then((k) => k.worlds()),
  op: (...a: Parameters<Awaited<typeof ready>["op"]>) => ready.then((k) => k.op(...a)),
  control: (...a: Parameters<Awaited<typeof ready>["control"]>) => ready.then((k) => k.control(...a)),
  stream: (...a: Parameters<Awaited<typeof ready>["stream"]>) => ready.then((k) => k.stream(...a)),
  forget: (world: string) => ready.then((k) => k.forget(world)),
};
