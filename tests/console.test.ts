// Renders every console view against the example worlds with a stub page. This
// catches template and data-shape errors; it does not replace looking at the page.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeHandler } from "../src/server.ts";

const read = (name: string) => Bun.file(join(import.meta.dir, "..", "src", "console", name)).text();
// The page loads console.js, then lab.js; the last lines of lab.js start the page and are left out here.
const script = `${await read("console.js")}\n${(await read("lab.js")).replace(/\n\/\/ ---- boot ----[\s\S]*$/, "\n")}`;

function stubPage(worldDir: string) {
  const handle = makeHandler(worldDir);
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: "", textContent: "", value: "", className: "", dataset: { box: "0 0 1 1" }, classList: { toggle() {}, remove() {} }, appendChild() {}, scrollIntoView() {} });
    return elements.get(id);
  };
  const document = { getElementById: element, querySelectorAll: () => [], addEventListener() {}, createElement: () => element(`new-${elements.size}`) };
  const fetch = (url: string, init?: RequestInit) => handle(new Request(`http://console${url}`, init));
  const api = new Function("document", "fetch", "EventSource", `${script}\nreturn { views, sourceDetail, entityDetail, stepDetail, ui, run, drawRun };`)(document, fetch, class {});
  return { api, element };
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
