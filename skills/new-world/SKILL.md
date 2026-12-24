---
name: new-world
description: Start a new kworld world with its directory, world.yaml, calendars, packs and first sources. Use when asked to create or set up a world.
---

# Start a new world

Run kworld as `bun <repo>/src/cli.ts <command>` (shortened to `kworld` below).

1. `kworld new <dir> --name "<Name>"` creates `world.yaml`, `claims/authored/start.yaml` and `sources/`.
2. Edit `world.yaml`:
   - `packs`: keep `kworld.common`. The world learns its own words, calendars and ways from its sources (`rules:` in each claims file). Add a local pack path (for example `./pack`) only when the world needs its own vocabulary or rules, and list it under `trust:` after reading its code.
   - `time.calendars`: the calendars used to read dates, most common first. Earth dates use `kind: gregorian`. A made-up calendar is declared as data with `kind: declared` (months, optional leap rule and eras) under `time.calendarDefs`. Year names like 年号 use `kind: regnal` with a list of eras.
   - `sources.ranking`: works in order of trust, most trusted first.
3. Decide the sources. Stories go in `sources/<work>/NNN.txt`, one file per chapter (see ingest-chapter). Wiki pages need an `ingest.yaml` (see ingest-wiki).
4. Write naming rules for this world in `ingest-notes.md`: how people and places are named, which names to prefer.
5. `kworld validate`, then `kworld overview`.

Layout of a world:

```
world.yaml          settings
ingest.yaml         wiki mapping (optional)
ingest-notes.md     naming rules for agents (optional)
sources/<work>/     raw text, one file per source
claims/<work>/      one claims file per source
claims/authored/    files written by hand
pack/pack.ts        this world's own pack (optional)
runs/               run logs (not in git)
```
