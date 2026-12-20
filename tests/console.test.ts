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
  const api = new Function("document", "fetch", "EventSource", `${script}\nreturn { views, show, entityDetail, stepDetail, setTime, ui, run, drawRun };`)(document, fetch, EventSource);
  return { api, element, streams };
}

for (const [name, entity, source] of [
  ["sanguo", "刘备", "sanguoyanyi/001"],
  ["fallout4", "nick-valentine", "falloutwiki/diamond-city"],
] as const) {
  test(`console views render for ${name}`, async () => {
    const { api, element } = stubPage(join(import.meta.dir, "..", "worlds", name));
    const main = element("main");
    for (const view of ["world", "timeline", "activity", "rules", "run", "models", "providers", "worldsettings"]) {
      await api.views[view]();
      expect(main.innerHTML.length).toBeGreaterThan(200);
      expect(main.innerHTML).not.toContain("undefined");
    }
    // Build: the list of steps, then one step with what it changed and the source text next to what was extracted.
    await api.views.build(source);
    expect(main.innerHTML).toContain("Add a source");
    expect(element("steps").innerHTML).toContain('class="on"');
    // The five stages of the step as tabs, each with a few words; one is open. Under Extract the text sits
    // next to what was extracted from it; under Update, what the step changed in the world.
    for (const stage of ["Source", "Extract", "Check", "Resolve", "Update"]) expect(element("trace").innerHTML).toContain(`<b>${stage}</b>`);
    expect(element("trace").innerHTML.match(/class="stage-pane on"/g)?.length).toBe(1);
    expect(element("trace").innerHTML).toContain("How each name was matched");
    expect(element("trace").innerHTML).toContain("<mark");
    expect(element("trace").innerHTML).toContain("What was extracted");
    expect(element("trace").innerHTML).not.toContain("undefined");
    expect(element("trace").innerHTML).not.toContain("NaN");
    // With no step asked for, the last one is opened.
    await api.views.build();
    expect(element("detail").innerHTML).toMatch(/Step (\d+) of \1 /);
    // Rules: one layer for kworld itself, one per pack, one for the world; and everything in effect.
    await api.views.rules();
    expect(main.innerHTML).toContain("In effect");
    expect(main.innerHTML).toContain("kworld.common");
    expect(main.innerHTML).toContain("world.yaml");
    for (const part of ["Vocabulary", "Checks", "Run", "This world's settings"]) expect(element("rules").innerHTML).toContain(part);
    await api.views.rules("0");
    expect(element("rules").innerHTML).toContain("Always checked");
    await api.views.rules("2");
    expect(element("rules").innerHTML).toContain("pack of this world");
    expect(element("rules").innerHTML).not.toContain("undefined");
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
    // The first page: with nothing picked, the graph of the whole world, and the world's counts in the header.
    await api.show("");
    expect(element("groups").innerHTML).toContain('class="on">World');
    expect(element("tabs").innerHTML).toContain("Events");
    expect(element("eview").innerHTML).toContain("<svg");
    await new Promise((r) => setTimeout(r, 50));
    expect(element("world-stats").innerHTML).toContain("entities");
    // Addresses from before the pages were grouped still open the right page.
    await api.show("check");
    expect(element("groups").innerHTML).toContain('class="on">Build');
    await api.show("vocabulary");
    expect(element("groups").innerHTML).toContain('class="on">Rules');
    await api.show("providers");
    expect(element("tabs").innerHTML).toContain('class="on">Providers');
    await api.show("overview");
    expect(element("groups").innerHTML).toContain('class="on">World');
    // The time bar: one mark per event, and the page follows the moment it is moved to.
    expect(element("timebar").innerHTML).toContain("Go to a date");
    expect(element("tticks").innerHTML).toContain('class="cursor"');
    api.setTime(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(element("twhen").textContent).toContain("after event 1 of");
    // Under the bar: the timeline as a list, and the event that happened last told in full.
    expect(element("timebar").innerHTML).toContain('data-at="1"');
    expect(element("timebar").innerHTML).not.toContain("undefined");
    expect(element("tnow").innerHTML).toContain("Event 1 of");
    expect(element("tnow").innerHTML).toContain("What changed");
    expect(element("tnow").innerHTML).not.toContain("undefined");
    expect(element("detail").innerHTML).toContain("after event 1 of");
    expect(element("eview").innerHTML).not.toContain("undefined");
    api.setTime(null);
    await new Promise((r) => setTimeout(r, 200));
    expect(element("twhen").textContent).toContain("latest state");
    api.setTime(0);
    expect(element("tnow").innerHTML).toContain("Nothing has happened yet");
    api.setTime(null);
    await new Promise((r) => setTimeout(r, 200));
    // One entity, in each of its three views.
    await api.views.world(entity);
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
  // The first answer states a fact about someone it never declared, so it goes back once.
  let calls = 0;
  const llm: LlmClient = { complete: async (req) => ({ text: calls++ ? yaml : yaml.replace("subject: Mira", "subject: Mirra"), provider: "anthropic", model: req.model, usage: { input: 900, output: 80 }, ms: 2 }) };
  const { api, element, streams } = stubPage(dir, llm);
  await api.views.build();
  expect(element("steps").innerHTML).toContain("Nothing yet");
  expect(element("detail").innerHTML).toContain("Add a text");
  element("t-work").value = "tale";
  element("t-name").value = "001";
  element("t-text").value = "Mira kept the ferry at Stonebridge.";
  await element("t-extract").onclick();
  await streams.at(-1)!.done;
  await new Promise((r) => setTimeout(r, 50));
  expect(element("progress").innerHTML).toContain("2 model call(s)");
  expect(element("progress").innerHTML).not.toContain("failed");
  expect(element("detail").innerHTML).toContain("Step 1 of 1");
  // Both calls are in the Extract stage, the first with the check that sent it back.
  const trace = () => element("trace").innerHTML;
  expect(trace()).toContain("Call 1: extract");
  expect(trace()).toContain("sent back for a repair");
  expect(trace()).toContain("Call 2: repair");
  expect(trace()).toContain("1 became new entities");
  expect(trace()).toContain("about entities this source introduced");
  expect(trace()).toContain("<mark");
  // Asking for the exchange shows what each call was sent and what it answered.
  const id = (await runOp("journal", dir)).at(-1).id;
  element("trace").onclick({ target: { closest: () => ({ dataset: { exchange: id } }) } });
  await new Promise((r) => setTimeout(r, 50));
  expect(trace()).toContain("What it was sent");
  expect(trace()).toContain("Mirra");
  expect(trace()).toContain("Sent back to the model");
  expect(trace()).toContain("The instructions every call starts with");
  // The same try is listed under Activity.
  await api.views.activity();
  expect(element("main").innerHTML).toContain("tale/001");
  expect(element("main").innerHTML).toContain("2 calls");

  // A second text raises two questions. The Resolve stage shows each with its answer, the values with their
  // verdicts and quotes, and on request what the judge was sent.
  await runOp("addsource", dir, { work: "tale", name: "002", text: "Later Mira of Stonebridge kept the inn. Some say she kept bees." });
  const second = ["```yaml", 'kworld: "0.1"', "source: { id: tale/002, kind: chapter }", "entities:", "  - { key: Mira of Stonebridge, type: Person }", "claims:", "  - { subject: Mira of Stonebridge, prop: office, value: innkeeper, quote: kept the inn }", "  - { subject: Mira of Stonebridge, prop: office, value: beekeeper, quote: kept bees }", "```"].join("\n");
  const judge: LlmClient = {
    complete: async (req) => ({
      text: req.role === "ingest" ? second : req.prompt.includes("(name)") ? '{"answers": [{"id": "n1", "same": "mira", "reason": "the same Mira"}]}' : '{"answers": [{"id": "v1", "verdicts": {"a": "current", "b": "wrong"}, "reason": "bees are hearsay"}]}',
      provider: "anthropic",
      model: "fake-judge",
      usage: { input: 700, output: 60 },
      ms: 2,
    }),
  };
  expect((await runOp("ingest", dir, { kind: "text", targets: ["tale/002"] }, { llm: judge })).ok).toBe(true);
  await api.views.build("tale/002");
  expect(trace()).toContain("<b>Resolve</b>");
  expect(trace()).toContain("2 questions: 2 settled, 1 statement removed");
  expect(trace()).toContain("the same as Mira (mira)");
  expect(trace()).toContain("<s>beekeeper</s>");
  expect(trace()).toContain("kept bees");
  expect(trace()).toContain("bees are hearsay");
  expect(trace()).not.toContain("undefined");
  const settled = (await runOp("journal", dir)).at(-1).id;
  element("trace").onclick({ target: { closest: () => ({ dataset: { exchange: settled } }) } });
  await new Promise((r) => setTimeout(r, 50));
  expect(trace()).toContain("What the judge was sent, call 2");
  expect(trace()).toContain("The judge's instructions");
  await api.views.activity();
  expect(element("main").innerHTML).toContain("2 questions decided");
  rmSync(join(dir, ".."), { recursive: true, force: true });
});
