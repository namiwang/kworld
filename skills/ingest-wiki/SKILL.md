---
name: ingest-wiki
description: Add wiki pages to a kworld world (infobox and links read by code; a model says what a new kind of infobox means), then check the result. Use when asked to ingest wiki pages or grow a world from a wiki.
---

# Ingest wiki pages

Wiki pages are read by code. Nobody writes down beforehand what the infoboxes of a wiki mean: the first page that shows a kind of infobox or a field has the ingest model say what it means, and that page's claims file keeps the answer under `rules.wiki`, with the words it needs. Later pages with the same fields are read without a model. Your job is to choose pages, run the ingest and deal with what it reports.

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

## Steps

1. Check that `world.yaml` names the wiki: `wikis: { <id>: { api: "https://<site>/api.php", page: "https://<site>/wiki/", license: "..." } }`. The id is the folder name under `sources/` and `claims/`.
2. Run `kworld ingest wiki "<Page title>" "<Another title>"`. Each page becomes `sources/<id>/<slug>.wikitext` and `claims/<id>/<slug>.yaml`. It needs a model (see `kworld models`) whenever a page shows something new.
3. Read the output:
   - `FAILED`: the title does not exist, or the model could not say how to read the page. Search the wiki for the right title, or try again.
   - diagnostics: fix them (see the fix-diagnostics skill).
   - "Linked but not in the world yet": pages this one points at. They are candidates for the next round.
4. Run `kworld review` to see what ingest decided where a page gave several values, anything still open, and the most-linked missing pages.
5. Run `kworld validate`. `kworld rules` shows how the world reads the wiki and which page taught each part.

## Notes

- `kworld ingest wiki --offline` reads the saved pages again without the network. A page keeps what it taught.
- `kworld ingest wiki --from <other world dir> "<Page title>"` takes a page as another world saved it, with what that world learned about reading it.
- To have a field read differently, change its entry under `rules.wiki.fields` in the claims file of the page that taught it (`kworld rules` names it), then re-extract with `--offline`.
- Other hand-edits of generated claims files are overwritten on re-extraction. Put corrections in a file under `claims/authored/`.
