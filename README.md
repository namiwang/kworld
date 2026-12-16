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

# Use a language model (bring your own key)
bun src/cli.ts setkey anthropic --key -            # reads the key from standard input
bun src/cli.ts testmodel ingest --world worlds/sanguo
bun src/cli.ts ingest text sanguoyanyi/011 --world worlds/sanguo   # a model extracts sources/sanguoyanyi/011.txt
bun src/cli.ts run --world worlds/sanguo --agents model --steps 5  # a model decides for each character
bun src/cli.ts cost --world worlds/sanguo          # tokens and cost so far, and an estimate for texts not ingested yet

# How the world was built, and every decision of a run
bun src/cli.ts steps --world worlds/sanguo
bun src/cli.ts step 3 --world worlds/sanguo
bun src/cli.ts run --world worlds/sanguo --steps 3 --trace
```

`bun src/cli.ts help` lists every command. Add `--json` for machine-readable output.

### The console is a lab

`kworld serve` opens a page that does everything the CLI does:

- **Build**: start from an empty world (New world), paste a text or name wiki pages, and watch each source go in. For every step it shows what the source added, how each name was matched, which checks appeared or went away, how the extraction was done (model, attempts, cost) and the source text next to what was extracted from it.
- **Run**: start, pause, single-step and stop a run. A map shows who holds which place, a chart follows each side's strength, and a slider moves through the steps. Every actor's turn can be opened: what it saw, what it weighed, the model's prompt and reply, the dice rolled and what came of it. Saved runs can be opened again.
- **Models**: enter your own API key, choose the model for each role, test it, and choose whether scripts or a model decide for characters.
- **Entities**, **Timeline**, **Check**, **Rules** for looking around.

An entity has three views: **Wiki** (an article with a fact box, history and numbered sources), **Graph** (the entities it is related to, drawn as a network you can zoom, filter and click through) and **Data** (every claim with its source and quote). All three follow the "state as of" date. The page address keeps the tab, the entity and the view, for example `#entities/nick-valentine/graph`.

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
journal.jsonl       what was added and ingested, in order, by whom and with what result
journal/raw/        full model input and output of each ingest (not in git)
runs/               run logs, decision records and map frames (not in git)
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
- `kworld steps`, `kworld step <n>` and `kworld journal` show how the world was built; `kworld runs <id>` gives a saved run with its decisions.
- `skills/` holds six skills in Agent Skills format: `new-world`, `ingest-chapter`, `ingest-wiki`, `fix-diagnostics`, `resolve-conflicts`, `author-pack`.

## Language models

kworld calls a model for three things: reading a text into claims (`ingest`), deciding for a character in a run (`agent`), and rules that a model checks (`judge`). Each role has its own model, set under `models:` in `world.yaml` or in the console.

- **Providers.** Claude models use the Anthropic Messages API; an OpenAI-compatible provider covers other services and local servers: write the model as `openai/<model>` and set the base URL. Both go through [xsai](https://xsai.js.org), a small library with one interface over several wire formats and no vendor SDK underneath, so adding a provider is one adapter in `src/llm/index.ts`.
- **Your key stays yours.** Keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) or from `~/.config/kworld/config.json`, which only you can read. They are never written into a world, and no operation returns them.
- **Limits.** `run.budget.maxModelCalls` (default 200) and `run.budget.maxCost` (US dollars) stop a run or an ingest that spends too much.
- **Usage and cost.** Every call records its tokens: input (and how much of it came from the provider's cache) and output (and how much of it was thinking), including calls that failed after the model answered. The journal keeps them per ingest and each saved run keeps its total. `kworld cost` adds them up and estimates the texts not ingested yet, or `--chars <n>` characters of text, from what this world's own extractions took. Costs are estimates from list prices; kworld knows the prices of Claude models, and `kworld setprice <model> <input> <output>` sets one for any other model. Without a price you see tokens only.
- **Thinking is most of the bill.** With a model that thinks a lot, one chapter of about 5,000 characters took 9,000 tokens in and 30,000 to 50,000 out, nearly all of it thinking; a character's decision takes about 1,000 in and 200 out. Runs ask for little thinking; ingest uses the model's own default.
- **Text ingest** gives the model the same instructions an agent gets (`skills/ingest-chapter`), the world's vocabulary and the names already known. The reply is checked like any claims file; checker errors go back to the model for a corrected file, twice at most.
- Without a key everything else still works: runs use scripted agents, and an agent can do ingest with the skills.

## HTTP API

`kworld serve` exposes the same operations as the CLI:

```
GET  /api/ops                 the operations and their arguments
GET  /api/worlds              the worlds next to the served one
POST /api/op/<name>           run one; arguments as a JSON body
GET  /api/stream/<name>       run one and stream its progress (server-sent events); for run and ingest
POST /api/run/control         {id, action}: pause, resume, step or stop a streamed run
```

Add `?world=<name>` to pick a world. The server listens on this machine only, and since it can write files and spend money on model calls, every API call must carry the token printed at start-up (header `x-kworld-token`). The console page gets the token by itself.

## Status of this version

Works:

- world format, name matching, timeline, state at a date, snapshots;
- three calendar kinds;
- checker with schema checks, code rules, hooks, per-world rule settings, pack trust;
- wiki ingest by code; text ingest by a model, or by an agent with the skill;
- a journal of how each world was built, and a step-by-step view of it;
- runs with scripted or model-backed agents, seeded, with pause and single step, a record of every decision, and a map and chart;
- CLI, HTTP API, web console, skills, tests.

Not there yet:

- **Real model calls have been tried on one provider only.** Text ingest (two chapters, including one repair round) and model-decided runs (40 decisions) were run by hand against one OpenAI-compatible service. The Anthropic path has only been checked up to the key being rejected; its request settings are tested with a stand-in. The repository's tests never call a real API.
- With model characters most actors choose the same safe action every step. The prompt and the action list need work before such runs are interesting.
- The example worlds were built before the journal existed, so their steps show no journal entries.
- The story world covers 10 of 120 chapters.
- The novel gives almost no dates after chapter 4, so later events are placed by story order only.
- No quality measures for ingest, and ingesting in a different order is not tested.
- A run's map and decisions are kept with the run's log; a run cannot be continued after the server stops.
- Everything in the "Later" part of the roadmap.

## Licence

Code: MIT, see [LICENSE](LICENSE). World data is licensed separately: each world's `world.yaml` names its licence, and each source names its origin.
