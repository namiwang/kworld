---
name: ingest-wiki
description: Add wiki pages to a kworld world with the code extractor (infobox and links, no model), then check the result. Use when asked to ingest wiki pages or grow a world from a wiki.
---

# Ingest wiki pages

Wiki pages are extracted by code. Your job is to choose pages, run the extractor and deal with what it reports.

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

## Steps

1. Check that the world has an `ingest.yaml`. It names the wiki and maps infobox fields to properties. Without it, write one first (copy `worlds/fallout4/ingest.yaml` and adjust).
2. Run `kworld ingest wiki "<Page title>" "<Another title>"`. Each page becomes `sources/<site>/<slug>.wikitext` and `claims/<site>/<slug>.yaml`.
3. Read the output:
   - `FAILED`: the title does not exist. Search the wiki for the right title.
   - diagnostics: fix them (see the fix-diagnostics skill).
   - "Linked but not in the world yet": pages this one points at. They are candidates for the next round.
4. Run `kworld review` to see what ingest decided where a page gave several values, anything still open, and the most-linked missing pages.
5. Run `kworld validate`.

## Improving extraction

- A useful infobox field that ends up only in the entity's `payload` is not mapped yet. Add it under `fields:` in `ingest.yaml`, then run `kworld ingest wiki --offline` to re-extract all saved pages without the network.
- An infobox kind with no entry under `infoboxes:` becomes a `Concept`. Add the kind and its entity type.
- Do not hand-edit generated claims files; they are overwritten on re-extraction. Put corrections in a file under `claims/authored/`.
