---
name: new-world
description: Start a new kworld world with its directory, world.yaml and first sources. Use when asked to create or set up a world.
---

# Start a new world

Run kworld as `bun <repo>/src/cli.ts <command>` (shortened to `kworld` below).

1. `kworld new <dir> --name "<Name>"` creates `world.yaml`, `claims/authored/start.yaml` and `sources/`.
2. Edit `world.yaml`:
   - Do not describe the world there. A world starts with a few general words and learns the rest from its sources: its own kinds of things and facts, its calendars, how it works and what moves it (`rules:` in each claims file).
   - `sources.ranking`: works in order of trust, most trusted first. Needed only when sources disagree.
   - `wikis`: the wikis pages are taken from (see ingest-wiki).
3. Decide the sources. Stories go in `sources/<work>/NNN.txt`, one file per chapter (see ingest-chapter). Wiki pages are fetched (see ingest-wiki).
4. `kworld validate`, then `kworld overview`.

Layout of a world:

```
world.yaml          settings
sources/<work>/     raw text, one file per source
claims/<work>/      one claims file per source
claims/authored/    files written by hand
runs/               run logs (not in git)
```
