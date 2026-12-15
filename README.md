# kworld

A toolkit for AI agents working with open worlds. It gives you:

- a **format** to describe a world as plain files: who and what exists, what is true and when, what happened, and where each fact came from;
- a **checker** that keeps the world valid, with rules written as declarations or as code;
- **ingest** tools that grow a world from wiki pages and from chapters of a story;
- a **run time** that moves the world forward by itself;
- a **CLI**, an **HTTP API** and a **web console** over the same operations, and **skills** that tell an agent how to use them.

kworld is meant as a base for other projects (games, simulations, teaching tools). It is not tied to games.

This is a first working version. The plan is in [docs/roadmap.md](docs/roadmap.md); what this version does and does not do is listed [below](#status-of-this-version).

## Quick start

Needs [Bun](https://bun.sh).

```sh
bun install
bun test

# Look at an example world
bun src/cli.ts overview --world worlds/sanguo
bun src/cli.ts show 刘备 --world worlds/sanguo
bun src/cli.ts show 冀州 --world worlds/sanguo --at 中平元年
bun src/cli.ts validate --world worlds/fallout4

# Let a world run by itself (watch only)
bun src/cli.ts run --world worlds/sanguo --steps 36 --seed 7

# Who is related to whom, around one entity
bun src/cli.ts graph 曹操 --world worlds/sanguo --depth 2

# Web console
bun src/cli.ts serve --world worlds/fallout4      # then open http://127.0.0.1:4173

# Start your own world
bun src/cli.ts new my-world --name "My world"
```

`bun src/cli.ts help` lists every command. Add `--json` for machine-readable output.

In the console, an entity has three views: **Wiki** (an article with a fact box, history and numbered sources), **Graph** (the entities it is related to, drawn as a network you can zoom, filter and click through) and **Data** (every claim with its source and quote). All three follow the "state as of" date. The page address keeps the tab, the entity and the view, for example `#entities/nick-valentine/graph`.

## The two example worlds

| World | Built from | How it was ingested |
|---|---|---|
| `worlds/sanguo` | 三国演义, chapters 1 to 10 (public-domain text from Wikisource) | By an agent following `skills/ingest-chapter`, one chapter at a time |
| `worlds/fallout4` | 53 pages of the Fallout wiki (CC BY-SA 3.0) | By code: infoboxes and links, mapped in `worlds/fallout4/ingest.yaml` |

Each world also has one hand-written file, `claims/authored/setup.yaml`, with what its sources do not say and a run needs: which places are next to each other and how strong each side is.

## How a world is stored

```
world.yaml          settings: packs, calendars, source ranking, rule switches, run settings
ingest.yaml         wiki mapping (optional)
sources/<work>/     raw text, one file per source
claims/<work>/      one claims file per source
claims/authored/    files written by hand
pack/pack.ts        this world's own pack (optional)
runs/               run logs (not in git)
```

A claims file holds what one source says:

```yaml
entities:
  - { key: 刘备, type: Person, names: [玄德] }
claims:
  - { subject: 刘备, prop: courtesyName, value: 玄德, quote: 姓刘，名备，字玄德 }
events:
  - id: e9
    type: oath
    title: 桃园三结义
    participants: [刘备, 关羽, 张飞]
    effects:
      - { subject: 关羽, prop: allegiance, ref: 刘备 }
    quote: 不求同年同月同日生，只愿同年同月同日死
```

On load, kworld matches names across files, puts all events on one timeline and applies their effects in order. From that it can answer "what was true at this date", list conflicts between sources, and show how each name was matched. Nothing is compiled or cached: the files are the world.

Main ideas:

- **Claims, not fields.** Every fact has a source, an optional quote from that source, and the time during which it holds. Sources that disagree are both kept; `sources.ranking` decides which one is read.
- **Events change state.** An event's `effects` start and end claims, so the state at any date follows from the events before it.
- **Time is a line of numbers.** The core knows no calendar. Calendars are plugins that turn a date as written into a span on the line. Shipped: Gregorian (with EDTF syntax), regnal years such as 年号, and calendars declared as data for made-up worlds. An event with no date is placed by its neighbours in the story.
- **One write path.** Ingest, runs and hand edits all become a changeset that is checked and then committed or rejected.

## Rules and packs

A pack adds vocabulary, calendars, rules and mechanics. `kworld.common` is built in; a world can add its own pack in TypeScript:

```ts
export default definePack({
  id: "sanguo",
  constraints: [
    defineConstraint({
      id: "sanguo.holder_alive",
      summary: "A place is not held by a dead person.",
      on: ["world"],
      check({ state }) { /* return violation(...) or nothing */ },
    }),
  ],
  resolvers: [/* how an attack turns out in this world */],
  processes: [/* things that happen on a schedule */],
  policies: [/* scripted agents */],
});
```

- A world switches any rule off or changes its severity under `rules:` in `world.yaml`.
- A later pack replaces an earlier definition that has the same id. `worlds/sanguo/pack` replaces the generic attack with its own battle rules this way.
- A local pack is code and runs with full access to the machine. kworld loads it only when `world.yaml` lists it under `trust:`.

## For agents

- `kworld validate --json` returns diagnostics with a code, file and line, the ids of the claims involved and a suggested fix. `kworld explain <code>` says more.
- `kworld schema`, `kworld rules`, `kworld review` and `kworld context <id> --budget N` give an agent what it needs without reading the files.
- `skills/` holds six skills in Agent Skills format: `new-world`, `ingest-chapter`, `ingest-wiki`, `fix-diagnostics`, `resolve-conflicts`, `author-pack`.

## HTTP API

`kworld serve` exposes the same operations as the CLI:

```
GET  /api/ops                 the operations and their arguments
POST /api/op/<name>           run one; arguments as a JSON body
GET  /api/run/stream?steps=N  run the world and stream the log (server-sent events)
```

## Status of this version

Works:

- world format, name matching, timeline, state at a date, snapshots;
- three calendar kinds;
- checker with schema checks, code rules, hooks, per-world rule settings, pack trust;
- wiki ingest by code; chapter ingest by an agent with the skill;
- runs with scripted agents, seeded and repeatable, for both example worlds;
- CLI, HTTP API, web console, skills, tests.

Not there yet:

- **No language-model provider.** Nothing in kworld calls a model. The interface exists (`src/llm`), including a model-backed agent and model-judged rules, and is tested with a fake client. Until a provider is added, `kworld ingest chapter` refuses, runs use scripted agents, and model-judged rules are skipped.
- The story world covers 10 of 120 chapters.
- The novel gives almost no dates after chapter 4, so later events are placed by story order only.
- No quality measures for ingest, and ingesting in a different order is not tested.
- Everything in the "Later" part of the roadmap.

## Licence

Code: MIT, see [LICENSE](LICENSE). World data is licensed separately: each world's `world.yaml` names its licence, and each source names its origin.
