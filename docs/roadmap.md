# kworld roadmap

kworld is a toolkit for AI agents working with open worlds: a format to describe a world, a checker that keeps it valid, tools to grow it from sources, and a run time that moves it forward. It is a base dependency for other projects, and it is not only for games.

This file has two parts: what is in v1, and what comes later.

## v1

v1 is done when two worlds, built from their sources, run by themselves and can be watched, and other people can install kworld and run the public demo.

### Worlds

| World | Source | Shipped | Used for |
|---|---|---|---|
| Fallout 4 | Fallout wiki pages | Public, CC BY-SA with attribution | Wiki ingest, running demo |
| 三国演义 | Full text, 120 回 | Public, source text is public domain | Novel ingest, running demo |

About 1k entities per world is a guide, not a limit. 三国演义 is already past it.

### World format

- Source of truth is Markdown and YAML files in git. The server may load them straight into memory; how data is stored and indexed is not a v1 concern.
- One claims file per source (one wiki page or one 回). Entity pages are compiled from them. A hand-written file is a source written by a person.
- Every entity uses the same envelope: an id, a type, and a payload namespaced by pack.
- Relations are named and have stable ids.
- Facts are claims. Each claim has a source, a trust status, a record time, and a start and end in world time.
- Events are append-only, with stable ids and parent pointers.
- Places are entities with containment, adjacency and travel time. Adjacency for key places may be hand-written or imported.
- Conflicting claims are settled when a source is added, by a model, with no review queue: the current value is kept, a former one is kept as former, a statement the text does not support is removed. The journal records each decision. Each world can also rank its sources.

### Existing standards reused (proposed)

kworld keeps its own small file format and borrows single parts from existing standards. It does not adopt a whole ontology.

| Part | Reused | How |
|---|---|---|
| Shape of a claim | Wikibase statement model (value, qualifiers, references, rank) | Copy the shape in YAML |
| Type and field names | schema.org (`Person`, `Place`, `Organization`, `Event`, `name`, `alternateName`, `sameAs`) | Borrow names where they fit |
| Dates on Earth | EDTF (ISO 8601-2): uncertain, approximate and open-ended dates | Date syntax of the Earth calendar plugin, not of the core |
| Made-up calendars | Calendar definitions as in Calendarium and Fantasy-Calendar (months, weekdays, leap days, eras) | Copy the shape for declaring a calendar as data |
| Order between events | Allen's interval relations, as used in TimeML (`before`, `includes`, `simultaneous`) | Borrow the relation names |
| Pointing a claim at source text | W3C Web Annotation selectors (quote with prefix and suffix) | Use as is |
| Provenance terms | W3C PROV (`wasDerivedFrom`, `wasGeneratedBy`, `wasAttributedTo`) | Borrow the terms |
| Schema files | JSON Schema 2020-12 | Publish the format as schemas |
| Files on disk | YAML front matter and `[[links]]`, as in Obsidian | A world opens in existing Markdown tools |
| Actions in packs | Preconditions and effects, as in PDDL | Copy the shape |
| External ids | Wikidata ids through `sameAs` | Optional, helps name matching |

Looked at and not adopted for v1: RDF, OWL and SHACL; CIDOC-CRM and GOLEM; a JSON-LD export; GeoJSON and Linked Places (with map geometry, later); GEDCOM and Character Card V3 (export targets, later).

### Time

- The core knows no calendar. Each world has one linear time axis, and a point in time is a span on it (earliest, latest), so "some time in that year" needs no special case.
- Calendars are plugins that come in packs. A calendar turns a date as written into a span on the axis and back. A world can use several calendars on the same axis.
- Calendars shipped in v1: Earth's Gregorian calendar with EDTF syntax (used by Fallout), and Chinese regnal years layered on top of it (used by 三国演义).
- A made-up calendar is declared as data (months, weekdays, leap rules, eras); it needs code only when the data form is not enough.
- A claim keeps the date as written in the source next to the resolved span.
- Story time: an event may have no date at all, only a position in its source (回 and paragraph) and an order relative to other events. A world with no calendar works on order alone.
- Query the world as it was at a given time, and start a run from that time.

### Checker

- One write path for every change: changeset, evaluate, then commit or reject with diagnostics.
- Rules can be declarative (schema level) or TypeScript code. These can block.
- LLM judge rules only warn in v1. Verdicts are cached in a lockfile.
- Packs add schema, constraints, actions, resolvers, hooks and processes. A later pack overrides an earlier one by id.
- `kworld.common` holds common-sense rules. Each rule can be switched off or tuned per world.
- Pack code runs only if the project trusts the pack. Ingest never writes code.

### Ingest

- Ingest is a skill run by an agent. `kworld ingest <file>` runs it without a person.
- Each source is extracted alone into its own claims file.
- A merge step in code matches names and builds the timeline. Code also finds what a new source leaves open (a new name close to a known one, a single-valued property with several values); the judge model settles it at once.
- Wiki ingest: code extractors for links and infoboxes; page types are characters, factions, locations, and history and lore.
- Novel ingest: per-chapter extraction of people, places, events and changes of state; name matching without links; close names are settled by the judge model. Extraction is given the current state of the entities a text names.
- v1 sets no quality requirement for ingest: no pass threshold and no order-independence test.

### Agent tools

- Operations are defined once and exposed as CLI, HTTP API and library.
- The CLI is built for agents: `--json`, stable exit codes, and diagnostics that carry a code, file and line, rule id, evidence claim ids and a suggested fix.
- Commands include `validate`, `schema`, `rules`, `explain` and `context <id> --budget N`.
- Skills in Agent Skills format: new world, ingest chapter, ingest wiki, fix diagnostics, resolve conflicts, author pack.

### Run time

- Time advances on a linear, append-only event log.
- Processes are code, pure, with seeded randomness.
- Character agents propose actions; each role can use a different model. Agents see the whole world state in v1.
- A limit on model calls per run. Token use is recorded; pricing and cost limits are left to a gateway in front of the provider.
- Every actor's turn is recorded: what it saw, what it weighed, the exchange with the model, the dice and the outcome.
- A run can be paused and stepped by hand. Watch only: the user does not change the world during a run.
- The 三国演义 run starts at one fixed point, just before 赤壁 (建安十三年). The Fallout 4 run starts at the world's present, 2287.
- A run is free to diverge from its source. Events it produces are stored as generated, separate from source claims.

### Surface

- HTTP API for queries, operations and an event stream.
- A web console, plain in looks, that is a lab for the whole toolkit and not only a viewer. Everything it does is an operation that the CLI and the API also have:
  - the first page is the world itself, drawn as a graph, with a time bar that moves it to any moment of the timeline; the pages are grouped as World, Build, Rules, Run and Settings;
  - the rules of a world are shown in layers: kworld itself, each pack, the world's own settings;
  - start from an empty world and add sources one at a time; each source is shown as five stages (source, extract, check, resolve, update) with every model call, every try, every question that was settled, and what the source changed in the world;
  - a journal in the world records these steps; full model input and output stay out of git;
  - bring your own model host and key: any number of providers (name, protocol, base URL, key, headers) live outside worlds; models and thinking effort are chosen per role;
  - run the checker and read diagnostics;
  - browse entities, claims and their sources, with several views of one entity: a wiki-style page, a relation graph and the raw data;
  - start, pause and step a run; watch a map of who holds what and a chart over time; open any decision.

### Release

- Open-source code under the MIT licence, with install instructions and docs.
- Both worlds shipped as public examples. World data is licensed separately from the code; the Fallout 4 world carries wiki attribution and stays CC BY-SA.

### Stack

- TypeScript on Bun.
- Storage is files loaded into memory. SQLite is added only if that becomes too slow.
- Chinese name search through an in-memory alias index.

## Later

- Ingest quality: thresholds, skill evals scored by code, and order independence (sources fed in any order give a similar world).
- Settling more kinds of open question: two records of one event, contradictions across properties (found by pack rules), names that matched the wrong entity; reopening a decision when later sources speak against it; a measure of how often the judge model is right.
- A compiled store (SQLite) and search indexes.
- LLM judge rules that can block.
- Character agents limited to what their character knows.
- Fallout quests as possible events; Fallout items and creatures.
- User intervention during a run; playing as a character.
- Fork and diff of worlds; timeline branching and merging.
- Time that is not one line: places where time runs at different speeds, time travel.
- Zoom: generate detail inside a coarse event without contradicting it.
- Map geometry and generated layouts.
- An LLM director or storyteller.
- More sources: 三国志 as a second, conflicting source on the same world; other novels; other wikis.
- A world that is not a story (economy, education or simulation), to prove the core is domain-neutral.
- Multiplayer.
- Node support; evaluators written in other languages.

## Known risks

- **v1 is large.** Two ingest paths and two running worlds, each needing its own pack of rules, actions and processes.
- **Novel ingest is unproven.** Name matching and state changes across 120 回 are settled by a model with nobody checking; wrong decisions stay and add up. Prove the pipeline on about 10 回 before running the rest.
- **No answer key for the novel, and no quality threshold in v1.** Errors in the ingested world will show up as odd behaviour in the run, with no measure of how many there are.
- **Pack code is arbitrary code.** The trust list is a policy, not a sandbox, and source text may carry prompt injection.
- **"Valid" covers structured claims only**, not prose.
