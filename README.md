# kworld

A toolkit for AI agents working with open worlds. It gives you:

- a **format** to describe a world as plain files: who and what exists, what is true and when, what happened, and where each fact came from;
- a **checker** that keeps the world valid, with rules written as declarations or as code;
- **ingest** tools that grow a world from wiki pages and from chapters of a story;
- a **run time** that moves the world forward by itself;
- a **CLI**, an **HTTP API** and a **web console** over the same operations, and **skills** that tell an agent how to use them.

kworld is meant as a base for other projects (games, simulations, teaching tools). It is not tied to games. This is a first working version; the plan is in [docs/roadmap.md](docs/roadmap.md).

**Try it without installing anything: <https://nami.land/kworld/>.** The console runs there in your browser: look at the two example worlds, or start a world of your own and add texts with your own model host and key. See [In a browser](#in-a-browser).

## Quick start

Needs [Bun](https://bun.sh).

```sh
bun install

# Look at an example world
bun src/cli.ts overview --world worlds/sanguo
bun src/cli.ts show 刘备 --world worlds/sanguo
bun src/cli.ts show 冀州 --world worlds/sanguo --at 建宁二年
bun src/cli.ts graph 曹操 --world worlds/sanguo --depth 2
bun src/cli.ts validate --world worlds/fallout4

# How the world was built, source by source
bun src/cli.ts steps --world worlds/sanguo
bun src/cli.ts step 3 --world worlds/sanguo

# Let a world run by itself (watch only)
bun src/cli.ts run --world worlds/sanguo --steps 36 --seed 7 --trace

# Web console
bun src/cli.ts serve --world worlds/sanguo      # then open http://127.0.0.1:4173

# Start your own world
bun src/cli.ts new my-world --name "My world"
bun src/cli.ts new worlds/lab --fork worlds/sanguo      # a copy of another world, to experiment on
bun src/cli.ts adopt worlds/sanguo --world my-world    # take on what that world uses to read its sources, so they can be added here too

# Use a language model (bring your own host and key)
bun src/cli.ts setprovider mine --protocol openai --url https://example.com/v1 --key -   # reads the key from standard input
bun src/cli.ts setmodel ingest mine/some-model --world worlds/sanguo
bun src/cli.ts testmodel ingest --world worlds/sanguo
bun src/cli.ts ingest text sanguoyanyi/011 --world worlds/sanguo   # a model extracts sources/sanguoyanyi/011.txt
bun src/cli.ts run --world worlds/sanguo --agents model --steps 5  # a model decides for each character
```

`bun src/cli.ts help` lists every command; `<command> --help` shows its arguments. Add `--json` for machine-readable output: `{ ok, op, result }`, or `{ ok: false, error }`. Exit codes: 0 done, 1 the operation reports a failure, 2 wrong usage, 3 internal error.

## The two example worlds

| World | Built from | How it was ingested |
|---|---|---|
| `worlds/sanguo` | 三国演义, chapters 1 to 10 (public-domain text from Wikisource) | By a model through `kworld ingest text`, one chapter at a time (kimi-for-coding at low effort). Every call is in the world's journal. |
| `worlds/fallout4` | 53 pages of the Fallout wiki (CC BY-SA 3.0) | By code, one page at a time: infoboxes and links, mapped in `worlds/fallout4/ingest.yaml`. The eleven questions the pages raised were settled by the judge model (kimi-for-coding). |

Each world also has one hand-written file, `claims/authored/setup.yaml`, with what its sources do not say and a run needs: which places are next to each other and how strong each side is. Both worlds are test data and are rebuilt freely.

## How a world is stored

```
world.yaml          settings: packs, calendars, source ranking, rule switches, models, run settings
ingest.yaml         wiki mapping (optional)
ingest-notes.md     naming rules given to whoever extracts a text (optional)
sources/<work>/     raw text, one file per source
claims/<work>/      one claims file per source
claims/authored/    files written by hand
pack/pack.ts        this world's own pack (optional)
journal.jsonl       what was added and ingested, in order, by whom and with what result
journal/raw/        full model input and output of each ingest (a new world keeps it out of git)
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

On load, kworld matches names across files, puts all events on one timeline and applies their effects in order. From that it answers "what was true at this date", finds where sources disagree, and shows how each name was matched. Nothing is compiled or cached: the files are the world.

- **Claims, not fields.** Every fact has a source, an optional quote from that source, and the time during which it holds.
- **Events change state.** An event's `effects` start and end claims, so the state at any moment follows from the events before it.
- **Time is a line of numbers.** The core knows no calendar. Calendars are plugins that turn a date as written into a span on the line. Shipped: Gregorian (with EDTF syntax), regnal years such as 年号, and calendars declared as data. An event with no date is placed by its neighbours in the story.
- **Rules come from packs.** A pack adds vocabulary, calendars, rules, actions, processes and scripted agents. `kworld.common` is built in; a world adds its own in `pack/pack.ts`, and a later pack replaces an earlier definition that has the same id. A local pack is code with full access to the machine, so it loads only when `world.yaml` lists it under `trust:`. `rules:` in `world.yaml` switches any rule off or changes its severity.

## Ingest

- **Text** (`kworld ingest text <work>/<name>`): one model call reads the text and replies with a claims file. The model gets the format and rules in `skills/ingest-chapter/format.md`, the world's vocabulary, the names already known and the current state of those the text names. The reply is checked like any claims file; what the checker finds goes back to the model, twice at most (`--repairs`), and the reply that checked best is kept. If that one still has errors, the try fails and the world stays as it was; the replies are in the journal.
- **Wiki** (`kworld ingest wiki <titles>`): code reads the infobox and links; no model.
- **By an agent**: the skills in `skills/` let an agent do the same with its own model and the CLI.

Adding a source can leave two kinds of question open, and ingest settles both at once with the judge model, without waiting for a person:

- **Is a new name an entity the world already has?** Asked when a new entity's name contains, or is contained in, a name of an existing entity of the same type (玄德 and 刘玄德). "The same" writes the existing id into the source's file.
- **Which of several stated values holds?** Asked when a property that holds one value at a time has more than one. Each value gets a verdict: *current*; *former* (kept as `rank: deprecated`); *also* (kept beside the current one, which is marked `rank: preferred`); or *wrong* (the quoted text does not say it: removed from the file).

Code finds the questions, so a source that raises none costs no model call. The world keeps only the result; the journal keeps every question, verdict, reason and removed statement, and `kworld review` lists them. `kworld resolve` does the same for sources already in the world. A decision is made once: the result depends on the order in which sources are added, and a wrong decision stays until someone changes the file.

## The console

`kworld serve` opens a page that does what the CLI does. Its pages are in five groups:

- **World**: the world as a graph, with a time bar that moves the graph and every entity page to any moment of the timeline and tells the event that happened last in full. An entity has three views: wiki, graph and data.
- **Build**: one step per source, in the order they were added. A step is five stages: Source, Extract (every model call, what it was sent and answered), Check, Resolve (each question and how it was settled) and Update (what the source changed in the world). **Activity** is the journal.
- **Rules**: what the world is held to, layer by layer: kworld itself, each pack, the world's own `world.yaml`.
- **Run**: start, pause, step and stop a run; a map of who holds what, a chart over time, and every actor's decision with what it saw, weighed and rolled.
- **Settings**: the model of each role, and your providers.

The **Worlds** page (the name `kworld` in the top bar, or the last line of the world picker) lists the worlds and makes a new one: empty, or a copy of another one to experiment on. The copy has its sources, facts, rules and build history, and the original stays as it is.

On the Build page a source is a text or wiki pages of your own, or one **taken from another world**: the chapters and pages the other worlds were built from are listed ready to pick, and each is watched through its stages as it is added. Sources of different worlds can be mixed in one world; what a world uses to read its sources (its packs, calendars, wiki mapping and naming notes) comes along the first time (`kworld adopt`).

### In a browser

The same console is published as a page with no server behind it. `bun scripts/build-web.ts` builds it into `dist/` as static files (the console, the engine as one script, the example worlds as data), and every push to `main` puts it on GitHub Pages.

- The operations run in the page. A world is the same set of files, kept in memory.
- The two example worlds come with the page. What you add or change, your own worlds, and your providers and keys are saved in that browser and nowhere else. The page opens on the list of worlds; there, **Reset** forgets the changes to an example world and **Delete** removes one of yours.
- A model call goes from your browser straight to the provider's address, so the host must accept calls from a web page. The APIs of most vendors do; a host that does not shows as unreachable.
- A pack is code. The page runs the packs of the two example worlds and no others: a world gets a copy of one when it takes a source from that example, and the copy runs because it is the published code to the letter.

## Language models

kworld calls a model for three roles: `ingest` reads a text into claims, `judge` settles the questions a new source raises, and `agent` decides for a character in a run. Each role has its own model, set under `models:` in `world.yaml`.

You bring the host and the key. A provider is a name, a protocol (`anthropic` Messages API or `openai` chat completions), a base URL, a key and optional headers; its models are written `<name>/<model>`. Two exist without setup: `anthropic` (a bare model id) and `openai`, with keys from `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. Both protocols go through [xsai](https://xsai.js.org), a small library with no vendor SDK underneath.

- Hosts, keys and headers are saved in `~/.config/kworld/config.json`, readable only by you. Keys are never written into a world, and no operation returns a key or a header's value.
- A program that embeds kworld passes its own providers: `createLlm({ providers })`. Any object with a `complete` method can stand in for the client.
- `kworld setmodel <role> --effort low|medium|high|xhigh|max` sets how much a role's model thinks. Without a setting, `judge` and `agent` ask for low effort and `ingest` uses the model's default.
- Every call records its tokens (input, cached, output, thinking). kworld knows no prices: to log, price or cap calls, point a provider at a gateway that does it. `run.budget.maxModelCalls` (default 200) stops a run that makes too many calls.
- Without a key everything else still works: runs use scripted agents, and an agent can do ingest with the skills.

## For agents

- `kworld validate --json` returns diagnostics with a code, file and line, the ids of the claims involved and a suggested fix; `kworld explain <code>` says more.
- `kworld schema`, `rules`, `review`, `steps` and `context <id> --budget N` give an agent what it needs without reading the files.
- `skills/` holds five skills in Agent Skills format: `new-world`, `ingest-chapter`, `ingest-wiki`, `fix-diagnostics`, `author-pack`.

## HTTP API

```
GET  /api/ops                 the operations and their arguments
GET  /api/worlds              the worlds next to the served one
POST /api/op/<name>           run one; arguments as a JSON body
GET  /api/stream/<name>       run one and stream its progress (server-sent events); for run and ingest
POST /api/run/control         {id, action}: pause, resume, step or stop a streamed run
```

Add `?world=<name>` to pick a world. The server listens on this machine only, and every API call must carry the token printed at start-up (header `x-kworld-token`). The console page gets the token by itself.

## Status

Not there yet:

- **There are no automated tests.** Changes are checked by running the CLI and the console against the two example worlds.
- **Real model calls have been tried on one OpenAI-compatible provider only**: text ingest of the ten chapters, the settling of a few dozen questions, and 40 model-decided turns of a run. The Anthropic protocol has never reached a real server, and model-decided turns have not been run again since the model client was simplified.
- With model characters most actors choose the same safe action every step.
- Settling has been tried on a few dozen questions and never scored. How often the judge model is wrong over a long novel is not known, and nothing catches two records of one event, a contradiction across different properties, or a name that matched the wrong entity.
- The story world covers 10 of 120 chapters, and the novel gives almost no dates after chapter 4, so later events are placed by story order only.
- A run cannot be continued after the server stops.
- In the browser version a saved key can be read by any other page served from the same domain.
- Everything in the "Later" part of the roadmap.

## Licence

Code: MIT, see [LICENSE](LICENSE). World data is licensed separately: each world's `world.yaml` names its licence, and each source names its origin.
