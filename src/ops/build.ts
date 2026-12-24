// Operations that build a world: add sources, settle what they leave open, and show how the world was made.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse as parseYamlText, parseDocument } from "yaml";
import { checkWorld, hasErrors, sourceReport } from "../core/check.ts";
import { showValue, viewClaim, viewEvent } from "../core/context.ts";
import { FORMAT_VERSION, listFiles } from "../core/files.ts";
import { appendJournal, buildOrder, readJournal, type Decision, type JournalStep } from "../core/journal.ts";
import { LEARNED } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { ingestWiki, slug } from "../ingest/wiki.ts";
import { findNameCases, findValueCases, resolveSources } from "../ingest/resolve.ts";
import { addSourceText, ingestText } from "../ingest/text.ts";
import { createLlm, spendText, withBudget, type Spend } from "../llm/index.ts";
import { showDiagnostic, type Op } from "./op.ts";

const showDecision = (d: Decision) => `  ${d.settled ? "" : "OPEN "}${d.kind} ${d.name}${d.prop ? `.${d.prop}` : ""}: ${d.outcome}${d.reason ? `  (${d.reason})` : ""}  [${d.source}, ${d.by}]`;

const NEW_WORLD = (id: string, name: string) => `kworld: "${FORMAT_VERSION}"
id: ${id}
name: ${name}
packs:
  - kworld.common
time:
  calendars: [ce]
  calendarDefs:
    - id: ce
      kind: gregorian
`;

const NEW_CLAIMS = `kworld: "${FORMAT_VERSION}"
source:
  id: authored/start
  kind: authored
  title: First notes
entities:
  - key: Ada
    type: Person
    summary: The first person in this world.
  - key: Harbour Town
    type: Place
claims:
  - subject: Ada
    prop: location
    ref: Harbour Town
events:
  - id: e1
    type: birth
    title: Ada is born
    time: "1970"
    participants: [Ada]
    place: Harbour Town
    effects:
      - { subject: Ada, prop: alive, value: true }
`;

/** Claims files in the order they entered the world, as paths relative to the world directory. */
function orderedFiles(worldDir: string): string[] {
  const files = listFiles(join(worldDir, "claims"), ".yaml").map((f) => relative(worldDir, f));
  return buildOrder(files, readJournal(worldDir));
}

const keyOf = (d: Diagnostic) => `${d.code}\u0000${d.file ?? ""}\u0000${d.message}`;

export const buildOps: Op[] = [
  {
    name: "new",
    summary: "Create a new world directory: with a world.yaml and one example claims file, empty, or as a copy of another world to experiment on.",
    args: [
      { name: "dir", summary: "Directory to create.", positional: true, required: true },
      { name: "name", summary: "Display name of the world." },
      { name: "blank", summary: "Create no example claims file: start from an empty world.", type: "boolean" },
      { name: "fork", summary: "Directory of another world. Start as a copy of it: its sources, claims, journal, packs and settings, without its saved runs. The other world is not touched." },
    ],
    run(_ctx, { dir, name, blank, fork }) {
      const root = resolve(dir);
      if (existsSync(join(root, "world.yaml"))) throw new KworldError("world.exists", `${root} already has a world.yaml`);
      if (fork) {
        const from = resolve(String(fork));
        if (!existsSync(join(from, "world.yaml"))) throw new KworldError("world.not_found", `no world.yaml in ${from}`);
        const files = listFiles(from, "").map((f) => relative(from, f)).filter((f) => !f.startsWith("runs/"));
        for (const f of files) {
          mkdirSync(dirname(join(root, f)), { recursive: true });
          writeFileSync(join(root, f), readFileSync(join(from, f), "utf8"));
        }
        // The copy is a world of its own: its own id and name, and the journal says where it came from.
        const doc = parseDocument(readFileSync(join(root, "world.yaml"), "utf8"));
        const id = slug(basename(root)) || "world";
        const origin = String(doc.get("name") ?? basename(from));
        doc.set("id", id);
        doc.set("name", name ?? `${origin} (copy)`);
        writeFileSync(join(root, "world.yaml"), doc.toString({ lineWidth: 0 }));
        appendJournal(root, { op: "new", by: "user", note: `world "${doc.get("name")}" created as a copy of "${origin}"` });
        return { dir: root, id, files, next: `kworld steps --world ${dir}` };
      }
      mkdirSync(join(root, "claims", "authored"), { recursive: true });
      mkdirSync(join(root, "sources"), { recursive: true });
      const id = slug(root.split("/").pop() ?? "world") || "world";
      writeFileSync(join(root, "world.yaml"), NEW_WORLD(id, name ?? id));
      if (!blank) writeFileSync(join(root, "claims", "authored", "start.yaml"), NEW_CLAIMS);
      writeFileSync(join(root, ".gitignore"), "runs/\njournal/raw/\n");
      appendJournal(root, { op: "new", by: "user", note: `world "${name ?? id}" created${blank ? ", empty" : " with an example claims file"}` });
      return { dir: root, id, files: ["world.yaml", ...(blank ? [] : ["claims/authored/start.yaml"])], next: `kworld validate --world ${dir}` };
    },
    text: (r) => `Created ${r.dir}\n  ${r.files.length > 12 ? `${r.files.length} files` : r.files.join("\n  ")}\nNext: ${r.next}`,
  },
  {
    name: "adopt",
    summary:
      "Take on what another world uses to read its sources, so that its sources can be added to this world too: its own packs (code that world trusts, copied and trusted here), its calendars, its wiki mapping and its naming notes. None of its sources or claims are taken.",
    args: [{ name: "from", summary: "Directory of the other world.", positional: true, required: true }],
    async run(ctx, { from }) {
      const dir = resolve(String(from));
      const other = await World.load(dir);
      const doc = parseDocument(readFileSync(join(ctx.worldDir, "world.yaml"), "utf8"));
      const mine = doc.toJS() ?? {};
      const taken: string[] = [];
      // Packs: a copy of each pack that world trusts, unless this world has the very same code already.
      const codeOf = (worldDir: string, entry: string) => (existsSync(join(worldDir, entry, "pack.ts")) ? readFileSync(join(worldDir, entry, "pack.ts"), "utf8") : null);
      const packs: string[] = mine.packs ?? [];
      const have = new Set(packs.map((entry) => codeOf(ctx.worldDir, entry)));
      for (const entry of other.config.trust ?? []) {
        if (!other.config.packs.includes(entry) || have.has(codeOf(dir, entry))) continue;
        // Next to the world file, as in that world: a pack finds kworld by its place on disk.
        let name = `./pack-${basename(dir)}`;
        for (let n = 2; existsSync(join(ctx.worldDir, name)); n++) name = `./pack-${basename(dir)}-${n}`;
        for (const f of listFiles(join(dir, entry), ".ts")) {
          const to = join(ctx.worldDir, name, relative(join(dir, entry), f));
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, readFileSync(f, "utf8"));
        }
        packs.push(name);
        doc.setIn(["packs"], packs);
        doc.setIn(["trust"], [...((doc.toJS().trust as string[] | undefined) ?? []), name]);
        taken.push(`pack ${name}`);
      }
      // Calendars: that world's are tried after this world's own.
      const calendars: string[] = mine.time?.calendars ?? [];
      const more = (other.config.time?.calendars ?? []).filter((id) => !calendars.includes(id));
      if (more.length) {
        doc.setIn(["time", "calendars"], [...calendars, ...more]);
        taken.push(`calendars ${more.join(", ")}`);
      }
      if (taken.length) writeFileSync(join(ctx.worldDir, "world.yaml"), doc.toString({ lineWidth: 0 }));
      // The wiki mapping. A world reads one wiki.
      const site = (worldDir: string) => (existsSync(join(worldDir, "ingest.yaml")) ? (parseYamlText(readFileSync(join(worldDir, "ingest.yaml"), "utf8"))?.wiki?.site?.id ?? "") : null);
      if (site(dir) !== null && site(ctx.worldDir) !== site(dir)) {
        if (site(ctx.worldDir) !== null) throw new KworldError("adopt.other_wiki", `this world already reads the wiki "${site(ctx.worldDir)}", and "${other.config.name}" reads "${site(dir)}"`, "A world has one wiki mapping (ingest.yaml).");
        writeFileSync(join(ctx.worldDir, "ingest.yaml"), readFileSync(join(dir, "ingest.yaml"), "utf8"));
        taken.push("ingest.yaml");
      }
      // The naming notes go after this world's own.
      const notes = existsSync(join(dir, "ingest-notes.md")) ? readFileSync(join(dir, "ingest-notes.md"), "utf8").trim() : "";
      const own = existsSync(join(ctx.worldDir, "ingest-notes.md")) ? readFileSync(join(ctx.worldDir, "ingest-notes.md"), "utf8").trim() : "";
      if (notes && !own.includes(notes)) {
        writeFileSync(join(ctx.worldDir, "ingest-notes.md"), `${own ? `${own}\n\n` : ""}${notes}\n`);
        taken.push("ingest-notes.md");
      }
      return { from: other.config.name, taken };
    },
    text: (r) => (r.taken.length ? `Taken from ${r.from}: ${r.taken.join("; ")}` : `Nothing to take: this world already reads what ${r.from} reads`),
  },
  {
    name: "addsource",
    summary: "Save a text as sources/<work>/<name>.txt, ready for `ingest text <work>/<name>`.",
    args: [
      { name: "work", summary: "The work the text belongs to, e.g. a novel's short name.", positional: true, required: true },
      { name: "name", summary: "Name of this part, e.g. 011.", positional: true, required: true },
      { name: "file", summary: "Read the text from this file." },
      { name: "text", summary: "The text itself (used by the console)." },
    ],
    run(ctx, { work, name, file, text }) {
      const body = typeof text === "string" ? text : file ? readFileSync(String(file), "utf8") : "";
      return addSourceText(ctx.worldDir, String(work), String(name), body);
    },
    text: (r) => `Saved ${r.path}. Next: kworld ingest text ${r.id}`,
  },
  {
    name: "ingest",
    summary: "Add sources. `ingest wiki <titles...>` fetches wiki pages and extracts them by code. `ingest text <work>/<name>...` has the ingest model extract sources/<work>/<name>.txt.",
    args: [
      { name: "kind", summary: "wiki or text.", positional: true, required: true },
      { name: "targets", summary: "Page titles (wiki), or <work>/<name> of saved texts (text).", positional: true, rest: true },
      { name: "offline", summary: "Wiki: re-extract from the raw pages already saved under sources/.", type: "boolean" },
      { name: "repairs", summary: "Text: how many times the checker's findings go back to the model for a corrected file (default 2).", type: "number" },
    ],
    async run(ctx, { kind, targets, offline, repairs }) {
      const list: string[] = Array.isArray(targets) ? targets : String(targets ?? "").split(";").map((t) => t.trim()).filter(Boolean);
      const llm = ctx.llm ?? createLlm();
      const onStep = (target: string, step: JournalStep) => ctx.onEvent?.("step", { target, ...step });
      if (kind === "wiki") return ingestWiki(ctx.worldDir, list, llm, { offline: offline === true || offline === "true", onStep });
      if (kind !== "text") throw new KworldError("ingest.unknown_kind", `unknown ingest kind "${kind}"`, "Use wiki or text.");
      if (!list.length) throw new KworldError("ingest.no_targets", "give at least one <work>/<name>", "`kworld steps` lists the texts not ingested yet.");
      const pages: any[] = [];
      const diagnostics: Diagnostic[] = [];
      for (const target of list) {
        ctx.onEvent?.("source", { target });
        try {
          const r = await ingestText(ctx.worldDir, target, llm, { repairs: repairs === undefined ? undefined : Number(repairs), onStep: (step) => onStep(target, step) });
          pages.push({ title: r.source, source: r.source, type: "text", claims: r.counts.claims, events: r.counts.events, files: [join("sources", `${r.source}.txt`), r.file], attempts: r.attempts, model: r.model, ...(r.resolved.length ? { resolved: r.resolved } : {}) });
          diagnostics.push(...r.diagnostics);
        } catch (e) {
          // What the failed attempt used is still reported: a cut-off reply was paid for.
          const used = (e as { model?: Spend }).model;
          pages.push({ title: target, error: e instanceof KworldError ? `${e.message}.${e.hint ? ` ${e.hint}` : ""}` : String(e), ...(used?.calls ? { model: used } : {}) });
          // A missing or rejected key fails every remaining text the same way.
          if (e instanceof KworldError && /^llm\.(no_key|bad_key)|^budget\./.test(e.code)) break;
        }
      }
      return { ok: !pages.some((p) => p.error) && !hasErrors(diagnostics), pages, diagnostics, notIngested: [] };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      [
        ...r.pages.map((p: any) => (p.error ? `FAILED ${p.title}: ${p.error}${p.model ? `  Used: ${spendText(p.model)}` : ""}` : [`${p.title} -> ${p.type}, ${p.claims} claims, ${p.events} events  (${p.files[1]})${p.model ? `  ${p.attempts} attempt(s), ${spendText(p.model)}` : ""}`, ...(p.resolved ?? []).map(showDecision)].join("\n"))),
        ...r.diagnostics.map(showDiagnostic),
        r.notIngested.length ? `Linked but not in the world yet: ${r.notIngested.slice(0, 30).join(", ")}${r.notIngested.length > 30 ? ", ..." : ""}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "resolve",
    summary: "Settle what sources already in the world leave open: entities that may be one and the same under close names, and properties with several stated values. The judge model decides, the claims files are rewritten, and the journal notes each decision. Ingest does this for every source it adds.",
    args: [
      { name: "sources", summary: "Source ids. Without any, the whole world is searched.", positional: true, rest: true },
      { name: "dry", summary: "Only list the open questions: ask no model and change nothing.", type: "boolean" },
    ],
    async run(ctx, { sources, dry }) {
      const given: string[] = Array.isArray(sources) ? sources : sources ? String(sources).split(";").map((t) => t.trim()).filter(Boolean) : [];
      const world = await ctx.world();
      for (const id of given) if (!world.sources.has(id)) throw new KworldError("source.not_found", `no source "${id}"`, "`kworld steps` lists them.");
      const questions = () => [...(given.length ? given : [...world.sources.keys()]).flatMap((id) => findNameCases(world, id)), ...findValueCases(world, { sources: given.length ? given : undefined })];
      const open = questions();
      if (dry === true || dry === "true") {
        return {
          ok: true,
          dry: true,
          open: open.length,
          questions: open.map((q) =>
            q.kind === "name"
              ? { kind: q.kind, source: q.source, name: q.key, candidates: q.candidates.map((c) => c.id) }
              : { kind: q.kind, source: q.source, subject: q.subject, name: world.entities.get(q.subject)?.names[0] ?? q.subject, prop: q.prop, values: q.options.map((o) => o.text) },
          ),
          sources: [],
          decisions: [],
        };
      }
      // One journal entry per source that raised questions, in the order the sources entered the world.
      const raised = new Set(open.map((q) => q.source));
      const fileOf = (id: string) => world.sources.get(id)?.file ?? "";
      const order = buildOrder([...raised].map(fileOf), readJournal(ctx.worldDir));
      const done: any[] = [];
      for (const id of [...raised].sort((a, b) => order.indexOf(fileOf(a)) - order.indexOf(fileOf(b)))) {
        const llm = withBudget(ctx.llm ?? createLlm());
        ctx.onEvent?.("source", { target: id });
        const r = await resolveSources(ctx.worldDir, [id], llm, { onStep: (step: JournalStep) => ctx.onEvent?.("step", { target: id, ...step }) });
        if (!r.decisions.length && !r.calls.length) continue;
        const entry = appendJournal(
          ctx.worldDir,
          { op: "resolve", source: id, file: fileOf(id), by: r.decisions[0]?.by ?? r.calls[0]?.model, steps: r.steps, model: { ...llm.spend }, ...(r.decisions.length ? { resolved: r.decisions } : {}) },
          r.calls.length ? { exchanges: r.calls } : undefined,
        );
        done.push({ source: id, journal: entry.id, decisions: r.decisions, changed: r.changed, model: { ...llm.spend }, failed: r.steps.some((s) => !s.ok) });
        // A model that cannot be reached fails every remaining source the same way.
        if (!r.decisions.length) break;
      }
      const after = await ctx.world();
      const left = [...(given.length ? given : [...after.sources.keys()]).flatMap((id) => findNameCases(after, id)), ...findValueCases(after, { sources: given.length ? given : undefined })].length;
      return { ok: !done.some((d) => d.failed), dry: false, open: left, questions: [], sources: done, decisions: done.flatMap((d) => d.decisions) };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      r.dry
        ? [`Open questions: ${r.open}`, ...r.questions.map((q: any) => (q.kind === "name" ? `  name ${q.name} (${q.source}): the same as one of ${q.candidates.join(", ")}?` : `  value ${q.name}.${q.prop} (${q.source}): ${q.values.join(" | ")}`))].join("\n")
        : [
            ...r.sources.flatMap((s: any) => [`${s.source}: ${s.decisions.length} question(s), ${spendText(s.model)}${s.changed.length ? `; rewrote ${s.changed.join(", ")}` : ""}`, ...s.decisions.map(showDecision)]),
            r.sources.length ? "" : "Nothing to settle.",
            `Still open: ${r.open}`,
          ]
            .filter(Boolean)
            .join("\n"),
  },
  {
    name: "review",
    summary: "Show what the build decided where sources were unclear or disagreed, and what is still open: conflicts, unclear names, and links to things not in the world yet. `kworld resolve` settles open conflicts and names.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const diags = checkWorld(world);
      const wanted = new Map<string, number>();
      for (const d of world.dangling) wanted.set(d.target, (wanted.get(d.target) ?? 0) + 1);
      return {
        decided: readJournal(ctx.worldDir).flatMap((e) => (e.resolved ?? []).map((d) => ({ ...d, at: e.at, entry: e.id }))),
        conflicts: diags.filter((d) => d.code === "conflict.values"),
        names: diags.filter((d) => d.code.startsWith("merge.") || d.code === "ref.ambiguous"),
        notIngested: [...wanted].sort((a, b) => b[1] - a[1]).map(([target, links]) => ({ target, links })),
      };
    },
    text: (r) =>
      [
        `Decided while building: ${r.decided.length}`,
        ...r.decided.map(showDecision),
        `Open conflicts: ${r.conflicts.length}`,
        ...r.conflicts.map(showDiagnostic),
        `Unclear names: ${r.names.length}`,
        ...r.names.map(showDiagnostic),
        `Linked but not in the world: ${r.notIngested.length}`,
        ...r.notIngested.slice(0, 40).map((n: any) => `  ${n.links}x  ${n.target}`),
      ].join("\n"),
  },
  {
    name: "steps",
    summary: "List the sources in the order they entered the world, with what each one added, and the texts not ingested yet.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const journal = readJournal(ctx.worldDir);
      const all = checkWorld(world);
      const steps = orderedFiles(ctx.worldDir).map((file, i) => {
        const source = [...world.sources.values()].find((s) => s.file === file);
        const report = sourceReport(world, source?.id ?? "", file, all);
        const tries = journal.filter((e) => e.op === "ingest" && e.file === file);
        const last = tries.at(-1);
        return {
          attempts: tries.length,
          failedAttempts: tries.filter((e) => e.note === "failed").length,
          n: i + 1,
          file,
          source: source?.id ?? null,
          title: source?.title ?? file,
          kind: source?.kind ?? null,
          by: last?.by ?? source?.wasAttributedTo ?? null,
          at: last?.at ?? source?.generatedAt ?? null,
          journalled: !!last,
          names: report.counts.entities,
          newEntities: world.decisions.filter((d) => d.source === source?.id && d.how === "new entity").length,
          claims: report.counts.claims,
          events: report.counts.events,
          // A word counts for the source that declared it first; a calendar or a statement for every source that added to it.
          taught: [...world.registry.taughtBy].filter(([key, from]) => !!source && (/^(calendars|ways|actions|processes):/.test(key) ? from.includes(source.id) : from[0] === source.id)).length,
          errors: report.errors,
          warnings: report.warnings,
        };
      });
      // Raw texts that have no claims file yet.
      const have = new Set(steps.map((s) => s.file));
      const pending = listFiles(join(ctx.worldDir, "sources"), ".txt")
        .map((f) => relative(join(ctx.worldDir, "sources"), f).replace(/\.txt$/, ""))
        .filter((id) => id.split("/").length === 2 && !have.has(join("claims", `${id}.yaml`)))
        .map((id) => ({ id, path: join("sources", `${id}.txt`), chars: statSync(join(ctx.worldDir, "sources", `${id}.txt`)).size, failed: journal.filter((e) => e.op === "ingest" && e.source === id && e.note === "failed").map((e) => e.id) }));
      // Findings that belong to no step: about world.yaml, a pack, or a file that is not in the build order.
      const loose = all.filter((d) => d.severity !== "info" && !(d.file && have.has(d.file)));
      return { steps, pending, loose, totals: { entities: world.entities.size, claims: world.claims.length, events: world.events.length } };
    },
    text: (r) =>
      [
        ...r.steps.map((s: any) => `${String(s.n).padStart(3)}  ${s.file}  +${s.newEntities} entities (${s.names} names), ${s.claims} claims, ${s.events} events${s.taught ? `, ${s.taught} rules` : ""}${s.errors ? `, ${s.errors} errors` : ""}${s.by ? `  [${s.by}]` : ""}`),
        r.pending.length ? `Not ingested yet: ${r.pending.map((p: any) => p.id).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "step",
    summary: "Show what one step of the build changed: the world with the first N sources, compared with the first N-1.",
    args: [{ name: "n", summary: "Step number, from `kworld steps`.", positional: true, required: true, type: "number" }],
    async run(ctx, { n }) {
      const files = orderedFiles(ctx.worldDir);
      const at = Number(n);
      if (!(at >= 1 && at <= files.length)) throw new KworldError("step.out_of_range", `there are ${files.length} steps`, "`kworld steps` lists them.");
      const abs = (list: string[]) => list.map((f) => join(ctx.worldDir, f));
      const [before, after] = await Promise.all([World.load(ctx.worldDir, { files: abs(files.slice(0, at - 1)) }), World.load(ctx.worldDir, { files: abs(files.slice(0, at)) })]);
      const file = files[at - 1]!;
      const source = [...after.sources.values()].find((s) => s.file === file);
      const was = new Map(checkWorld(before).map((d) => [keyOf(d), d]));
      const now = new Map(checkWorld(after).map((d) => [keyOf(d), d]));
      const serious = (d: Diagnostic) => d.severity !== "info";
      const totals = (w: World) => ({ entities: w.entities.size, claims: w.claims.length, events: w.events.length });
      // What each claim of this source did to the world as it stood before the step.
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      const eventTitle = (id?: string) => (id ? after.events.find((e) => e.id === id)?.title : undefined);
      const mine = source ? after.claims.filter((c) => c.source === source.id) : [];
      const claims = mine.map((c) => {
        // A fact that an event of this source started is a change of state: it may have ended what held before.
        // Any other fact is a statement, compared with what the other sources state about the same thing.
        const prior = before.entities.has(c.subject) ? before.claims.filter((p) => p.subject === c.subject && p.prop === c.prop && !p.startedBy) : null;
        const effect = c.startedBy ? "event" : !prior ? "new entity" : !prior.length ? "new fact" : prior.some((p) => same(p.value, c.value)) ? "confirms" : after.registry.props.get(c.prop)?.many ? "adds" : "differs";
        const replaced = c.startedBy ? after.claims.filter((p) => p.subject === c.subject && p.prop === c.prop && p.endedBy === c.startedBy) : [];
        return {
          subject: c.subject,
          subjectName: after.entities.get(c.subject)?.names[0] ?? c.subject,
          prop: c.prop,
          value: c.value,
          text: showValue(after, c.value),
          effect,
          ...(effect === "differs" || effect === "adds" ? { was: [...new Set(prior!.map((p) => showValue(after, p.value)))] } : {}),
          ...(replaced.length ? { was: [...new Set(replaced.map((p) => showValue(after, p.value)))] } : {}),
          ...(c.startedBy ? { byEvent: eventTitle(c.startedBy) } : {}),
          quote: c.quote,
        };
      });
      const myEvents = new Set(source ? after.events.filter((e) => e.source === source.id).map((e) => e.id) : []);
      // Facts an event ended without putting another value in their place; the replaced ones are listed with what replaced them.
      const ended = after.claims
        .filter((c) => c.endedBy && myEvents.has(c.endedBy) && !mine.some((m) => m.startedBy === c.endedBy && m.subject === c.subject && m.prop === c.prop))
        .map((c) => ({ subject: c.subject, subjectName: after.entities.get(c.subject)?.names[0] ?? c.subject, prop: c.prop, text: showValue(after, c.value), source: c.source, byEvent: eventTitle(c.endedBy) }));
      // What the world learned about itself in this step: words and calendars it did not have, and statements of
      // how it works that are new or reworded.
      const fresh = <T extends { pack: string }>(now: Map<string, T>, was: Map<string, unknown>) => [...now].filter(([id, v]) => v.pack === LEARNED && !was.has(id)).map(([id, v]) => ({ ...v, id }));
      const eras = (w: World, id: string) => ((w.registry.calendars.get(id)?.eras as { name: string }[] | undefined) ?? []).map((e) => e.name);
      const taught = {
        types: fresh(after.registry.types, before.registry.types),
        eventTypes: fresh(after.registry.eventTypes, before.registry.eventTypes),
        props: fresh(after.registry.props, before.registry.props),
        calendars: [...after.registry.calendars.values()]
          .map((c) => ({ id: c.id, kind: c.kind, isNew: !before.registry.calendars.has(c.id), eras: eras(after, c.id).filter((name) => !eras(before, c.id).includes(name)) }))
          .filter((c) => c.isNew || c.eras.length),
        ways: [...after.registry.ways.values()]
          .filter((w) => w.pack === LEARNED && before.registry.ways.get(w.id)?.text !== w.text)
          .map((w) => ({ id: w.id, text: w.text, ...(before.registry.ways.has(w.id) ? { was: before.registry.ways.get(w.id)!.text } : {}) })),
        actions: [...after.registry.actions.values()].filter((a) => a.pack === LEARNED && before.registry.actions.get(a.id)?.how !== a.how).map((a) => ({ id: a.id, summary: a.summary, params: a.params ?? {}, how: a.how, isNew: !before.registry.actions.has(a.id) })),
        processes: [...after.registry.processes.values()].filter((p) => p.pack === LEARNED && before.registry.processes.get(p.id)?.how !== p.how).map((p) => ({ id: p.id, summary: p.summary, every: p.every, how: p.how, isNew: !before.registry.processes.has(p.id) })),
      };
      const journal = readJournal(ctx.worldDir);
      const about = journal.filter((e) => e.file === file || (source && e.source === source.id));
      // Decisions made when this source was added (by the try that is in the world) and by a later `resolve`,
      // and decisions other sources' steps made about statements of this one.
      const keptAt = about.findLastIndex((e) => e.op === "ingest" && e.note !== "failed");
      const stamped = (entries: typeof journal) => entries.flatMap((e) => (e.resolved ?? []).map((d) => ({ ...d, at: e.at, entry: e.id, step: e.source })));
      const touches = (d: { values?: { claims: { source: string }[] }[] }) => !!source && !!d.values?.some((v) => v.claims.some((c) => c.source === source.id));
      return {
        n: at,
        of: files.length,
        file,
        source: source ?? null,
        journal: about,
        resolve: { own: stamped(about.slice(Math.max(keptAt, 0))), later: stamped(journal.filter((e) => !about.includes(e))).filter(touches) },
        before: totals(before),
        after: totals(after),
        names: source ? after.decisions.filter((d) => d.source === source.id) : [],
        newEntities: [...after.entities.values()].filter((e) => !before.entities.has(e.id)).map((e) => ({ id: e.id, name: e.names[0] ?? e.id, type: e.type })),
        events: source ? after.events.filter((e) => e.source === source.id).map((e) => viewEvent(after, e)) : [],
        claims: mine.length,
        update: { claims, ended },
        taught,
        diagnostics: {
          // Everything the checker says about this step's own file.
          own: [...now.values()].filter((d) => d.file === file && serious(d)),
          added: [...now].filter(([k, d]) => !was.has(k) && serious(d)).map(([, d]) => d),
          gone: [...was].filter(([k, d]) => !now.has(k) && serious(d)).map(([, d]) => d),
        },
      };
    },
    text: (r) =>
      [
        `Step ${r.n} of ${r.of}: ${r.file}${r.source?.title ? `  (${r.source.title})` : ""}`,
        `World: ${r.before.entities} -> ${r.after.entities} entities, ${r.before.claims} -> ${r.after.claims} claims, ${r.before.events} -> ${r.after.events} events`,
        `Taught: ${[...r.taught.types, ...r.taught.eventTypes, ...r.taught.props, ...r.taught.calendars].map((x: any) => x.id).join(", ") || "no new words"}; ${r.taught.ways.length} statements of how the world works; ${[...r.taught.actions, ...r.taught.processes].map((x: any) => x.id).join(", ") || "nothing"} for a run`,
        ...r.taught.ways.map((w: any) => `  ${w.id}: ${w.text}`),
        `Names: ${r.names.filter((d: any) => d.how === "new entity").length} new, ${r.names.filter((d: any) => d.how === "matched by name").length} matched by name, ${r.names.filter((d: any) => d.how === "explicit id").length} by id, ${r.names.filter((d: any) => d.how === "ambiguous name").length} unclear`,
        ...r.diagnostics.added.map((d: any) => `  new ${d.severity} ${d.code}: ${d.message}`),
        ...r.diagnostics.gone.map((d: any) => `  gone ${d.severity} ${d.code}: ${d.message}`),
      ].join("\n"),
  },
  {
    name: "source",
    summary: "Show one source: its raw text, what was extracted from it, how names were matched, and its diagnostics.",
    args: [{ name: "id", summary: "Source id.", positional: true, required: true }],
    async run(ctx, { id }) {
      const world = await ctx.world();
      const source = world.sources.get(id);
      if (!source) throw new KworldError("source.not_found", `no source "${id}"`, "`kworld steps` lists them.");
      return {
        source,
        text: world.sourceText(id),
        extracted: world.drafts.get(id) ?? null,
        decisions: world.decisions.filter((d) => d.source === id),
        dangling: world.dangling.filter((d) => d.source === id),
        events: world.events.filter((e) => e.source === id).map((e) => viewEvent(world, e)),
        claims: world.claims.filter((c) => c.source === id).map((c) => ({ subject: c.subject, ...viewClaim(world, c) })),
        diagnostics: checkWorld(world).filter((d) => d.file === source.file),
      };
    },
    text: (r) =>
      [
        `${r.source.id}: ${r.source.title ?? ""}`,
        "Names:",
        ...r.decisions.map((d: any) => `  ${d.key} -> ${d.entity}  (${d.how}${d.detail ? `: ${d.detail}` : ""})`),
        "Events:",
        ...r.events.map((e: any) => `  ${e.date}${e.inferred ? " (about)" : ""}  ${e.title}`),
        `Claims: ${r.claims.length}`,
        ...r.diagnostics.map(showDiagnostic),
      ].join("\n"),
  },
  {
    name: "journal",
    summary: "Show the world's journal: what was added and ingested, in order, by whom and with what result.",
    args: [
      { name: "limit", summary: "Show only the last N entries.", type: "number" },
      { name: "id", summary: "Show one entry with the full exchange kept for it: what the model was sent and what it answered, call by call." },
    ],
    run(ctx, { limit, id }) {
      const all = readJournal(ctx.worldDir);
      if (id) {
        const entry = all.find((e) => e.id === id);
        if (!entry) throw new KworldError("journal.not_found", `no journal entry "${id}"`, "`kworld journal` lists them.");
        // The raw exchange is not committed with the world, so it can be missing on another computer.
        const rawPath = entry.raw ? join(ctx.worldDir, entry.raw) : null;
        return { ...entry, exchange: rawPath && existsSync(rawPath) ? JSON.parse(readFileSync(rawPath, "utf8")) : null };
      }
      return limit ? all.slice(-Number(limit)) : all;
    },
    text: (r) =>
      !Array.isArray(r)
        ? [
            `${r.at}  ${r.op}${r.kind ? ` ${r.kind}` : ""}  ${r.source ?? ""}${r.by ? `  by ${r.by}` : ""}${r.note ? `  (${r.note})` : ""}`,
            ...(r.steps ?? []).map((s: any) => `    ${s.ok ? "ok  " : "FAIL"} ${s.step}: ${s.note}`),
            ...(r.exchange?.exchanges ?? []).flatMap((x: any, i: number) => [`--- call ${i + 1}${x.step ? ` (${x.step})` : ""}: sent ---`, x.prompt, `--- call ${i + 1}: answered ---`, x.reply ?? `(no answer: ${x.error ?? "unknown"})`]),
            r.exchange ? "" : "No full exchange is kept for this entry.",
          ]
            .filter(Boolean)
            .join("\n")
        : r.length
        ? r
            .map((e: any) =>
              [
                `${e.at}  ${e.op}${e.kind ? ` ${e.kind}` : ""}  ${e.source ?? ""}${e.by ? `  by ${e.by}` : ""}${e.note ? `  (${e.note})` : ""}`,
                ...(e.steps ?? []).map((s: any) => `    ${s.ok ? "ok  " : "FAIL"} ${s.step}: ${s.note}`),
                e.result ? `    -> ${e.result.entities} names, ${e.result.claims} claims, ${e.result.events} events, ${e.result.errors} errors, ${e.result.warnings} warnings` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n")
        : "The journal is empty: nothing was added through kworld yet.",
  },
  {
    name: "record",
    summary: "Write a journal entry for a claims file made outside kworld (by an agent or by hand), so the build history shows it.",
    args: [
      { name: "source", summary: "Source id of the claims file.", positional: true, required: true },
      { name: "by", summary: "Who made it, e.g. \"Claude (agent), skill ingest-chapter\"." },
      { name: "note", summary: "Anything worth keeping about how it was done." },
    ],
    async run(ctx, { source, by, note }) {
      const world = await ctx.world();
      const src = world.sources.get(String(source));
      if (!src?.file) throw new KworldError("source.not_found", `no source "${source}"`, "`kworld steps` lists them.");
      const report = sourceReport(world, src.id);
      return appendJournal(ctx.worldDir, {
        op: "ingest",
        kind: "manual",
        source: src.id,
        file: src.file,
        by: by ?? src.wasAttributedTo ?? "unknown",
        steps: [{ step: "check", ok: !report.errors, note: report.note }],
        result: { ...report.counts, errors: report.errors, warnings: report.warnings },
        ...(note ? { note: String(note) } : {}),
      });
    },
    text: (r) => `Recorded ${r.source} in the journal (${r.result.entities} names, ${r.result.claims} claims, ${r.result.events} events, ${r.result.errors} errors).`,
  },
  {
    name: "skills",
    summary: "List the agent skills that ship with kworld.",
    args: [],
    run() {
      const dir = join(import.meta.dir, "..", "..", "skills");
      return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "SKILL.md")))
        .map((name) => {
          const head = readFileSync(join(dir, name, "SKILL.md"), "utf8").match(/^---\n([\s\S]*?)\n---/);
          const meta = head ? parseYamlText(head[1]) : {};
          return { name: meta.name ?? name, description: meta.description ?? "", path: join(dir, name, "SKILL.md") };
        });
    },
    text: (r) => r.map((s: any) => `${s.name}\n  ${s.description}\n  ${s.path}`).join("\n"),
  },
];
