// Renders every console view against the example worlds with a stub page. This
// catches template and data-shape errors; it does not replace looking at the page.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { LlmClient } from "../src/llm/index.ts";
import { runOp } from "../src/ops.ts";
import { makeHandler } from "../src/server.ts";

const read = (name: string) => Bun.file(join(import.meta.dir, "..", "src", "console", name)).text();
// The page loads console.js, then lab.js; the last lines of lab.js start the page and are left out here.
const script = `${await read("console.js")}\n${(await read("lab.js")).replace(/\n\/\/ ---- boot ----[\s\S]*$/, "\n")}`;

function stubPage(worldDir: string, llm?: LlmClient) {
  const handle = makeHandler(worldDir, { token: "page-token", llm });
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: "", textContent: "", value: "", className: "", dataset: { box: "0 0 1 1" }, classList: { toggle() {}, remove() {} }, appendChild() {}, scrollIntoView() {} });
    return elements.get(id);
  };
  // The page reads its API token from a meta tag.
  const document = { getElementById: element, querySelectorAll: () => [], querySelector: () => ({ content: "page-token" }), addEventListener() {}, createElement: () => element(`new-${elements.size}`) };
  const fetch = (url: string, init?: RequestInit) => handle(new Request(`http://127.0.0.1${url}`, init));
  // Stands in for the browser's EventSource: asks the handler, then hands each streamed event to its listeners.
  const streams: { done: Promise<void> }[] = [];
  class EventSource {
    listeners = new Map<string, ((ev: { data: string }) => void)[]>();
    done: Promise<void>;
    constructor(url: string) {
      this.done = (async () => {
        const text = await (await handle(new Request(`http://127.0.0.1${url}`))).text();
        for (const block of text.split("\n\n")) {
          const m = block.match(/^event: (.*)\ndata: (.*)$/s);
          if (m) for (const f of this.listeners.get(m[1]!) ?? []) f({ data: m[2]! });
        }
      })();
      streams.push(this);
    }
    addEventListener(name: string, f: (ev: { data: string }) => void) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), f]);
    }
    close() {}
  }
  const api = new Function("document", "fetch", "EventSource", `${script}\nreturn { views, sourceDetail, entityDetail, stepDetail, ui, run, drawRun };`)(document, fetch, EventSource);
  return { api, element, streams };
}

for (const [name, entity, source] of [
  ["sanguo", "刘备", "sanguoyanyi/001"],
  ["fallout4", "nick-valentine", "falloutwiki/diamond-city"],
] as const) {
  test(`console views render for ${name}`, async () => {
    const { api, element } = stubPage(join(import.meta.dir, "..", "worlds", name));
    const main = element("main");
    for (const view of ["overview", "timeline", "check", "rules", "run", "models"]) {
      await api.views[view]();
      expect(main.innerHTML.length).toBeGreaterThan(200);
      expect(main.innerHTML).not.toContain("undefined");
    }
    // Build: the list of steps, then one step with what it changed and the source text next to what was extracted.
    await api.views.build(source);
    expect(main.innerHTML).toContain("Add a text");
    expect(element("detail").innerHTML).toContain("How it was done");
    expect(element("srcdetail").innerHTML).toContain("<mark");
    expect(element("srcdetail").innerHTML).toContain("Extracted");
    // Run: a saved shape of a run draws a map, a chart and its decisions.
    const result = await (await import("../src/ops.ts")).runOp("run", join(import.meta.dir, "..", "worlds", name), { steps: 4, seed: 2 });
    const saved = await (await import("../src/ops.ts")).runOp("runs", join(import.meta.dir, "..", "worlds", name), { id: result.id });
    await api.views.run();
    Object.assign(api.run, { id: saved.id, frames: saved.frames, log: saved.log, map: saved.map, at: 2, tab: "decisions" });
    api.drawRun();
    expect(element("rmap").innerHTML).toContain("<svg");
    expect(element("rchart").innerHTML).toContain("<polyline");
    expect(element("rlog").innerHTML).toContain("Own state");
    for (const id of ["rmap", "rchart", "rlegend", "rlog"]) {
      expect(element(id).innerHTML).not.toContain("undefined");
      expect(element(id).innerHTML).not.toContain("NaN");
    }
    (await import("node:fs")).rmSync(join(import.meta.dir, "..", "worlds", name, "runs", result.id), { recursive: true });
    // With nothing picked, the pane shows the graph of the whole world.
    await api.views.entities();
    expect(element("eview").innerHTML).toContain("<svg");
    // One entity, in each of its three views.
    await api.views.entities(entity);
    expect(element("eview").innerHTML).toContain('class="infobox"');
    expect(element("eview").innerHTML).toContain("History");
    for (const [view, mark] of [["graph", "<svg"], ["data", "State"], ["wiki", "infobox"]] as const) {
      api.ui.view = view;
      await api.entityDetail(entity);
      expect(element("eview").innerHTML).toContain(mark);
      expect(element("eview").innerHTML).not.toContain("undefined");
      expect(element("eview").innerHTML).not.toContain("NaN");
    }
  });
}

test("pressing Run streams a whole run into the page: frames, map and decisions", async () => {
  const world = join(import.meta.dir, "..", "worlds", "fallout4");
  const { api, element, streams } = stubPage(world);
  await api.views.run();
  element("steps").value = "5";
  element("seed").value = "3";
  element("agents").value = "scripted";
  element("r-go").onclick();
  await streams.at(-1)!.done;
  expect(api.run.state).toBe("done");
  expect(api.run.frames.map((f: any) => f.step)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(api.run.log.some((e: any) => e.kind === "decision")).toBe(true);
  expect(element("rmap").innerHTML).toContain("<svg");
  expect(element("status").textContent).toContain("done");
  // Moving the slider back shows that step's decisions.
  element("rstep").oninput({ target: { value: "1" } });
  expect(element("rlog").innerHTML).toContain("Step 1,");
  rmSync(join(world, "runs", api.run.id), { recursive: true });
});

test("in an empty world, pasting a text and pressing Save and extract adds step 1", async () => {
  const tmp = join(import.meta.dir, ".tmp");
  mkdirSync(tmp, { recursive: true });
  const dir = join(mkdtempSync(join(tmp, "page-")), "blank");
  await runOp("new", dir, { dir, name: "Blank", blank: true });
  const yaml = ["```yaml", 'kworld: "0.1"', "source: { id: tale/001, kind: chapter, title: A short tale }", "entities:", "  - { key: Mira, type: Person }", "claims:", "  - { subject: Mira, prop: occupation, value: ferry keeper, quote: kept the ferry }", "```"].join("\n");
  const llm: LlmClient = { complete: async (req) => ({ text: yaml, provider: "anthropic", model: req.model, usage: { input: 900, output: 80 }, cost: 0.001, ms: 2 }) };
  const { api, element, streams } = stubPage(dir, llm);
  await api.views.build();
  expect(element("main").innerHTML).toContain("Nothing yet");
  element("t-work").value = "tale";
  element("t-name").value = "001";
  element("t-text").value = "Mira kept the ferry at Stonebridge.";
  await element("t-extract").onclick();
  await streams.at(-1)!.done;
  await new Promise((r) => setTimeout(r, 50));
  expect(element("progress").innerHTML).toContain("extract");
  expect(element("progress").innerHTML).not.toContain("failed");
  expect(element("detail").innerHTML).toContain("Step 1 of 1");
  expect(element("detail").innerHTML).toContain("model call");
  expect(element("srcdetail").innerHTML).toContain("<mark");
  rmSync(join(dir, ".."), { recursive: true, force: true });
});
