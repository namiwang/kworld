---
name: resolve-conflicts
description: Decide what to do when sources of a kworld world disagree or a name could mean several entities. Use when `kworld review` lists conflicts or unclear names.
---

# Resolve conflicts

kworld keeps both sides of a disagreement as claims with their sources. Resolving a conflict means saying which one reads win, not deleting the other.

Run kworld as `bun <repo>/src/cli.ts <command> --world <world dir>` (shortened to `kworld` below).

1. Run `kworld review`. It lists conflicts, unclear names and links to things not in the world.
2. For each conflict, read both claims and their quotes with `kworld show <entity>` and `kworld source <source id>`.
3. Pick one of these, in order of preference:
   - **Both were true at different times.** Give the claims `from:` and `to:` dates, or record the change as an event with an effect.
   - **One source is more trustworthy for this world.** Put it earlier in `sources.ranking` in `world.yaml`. This settles every conflict between the two sources.
   - **One claim is wrong or outdated.** In a hand-written file, set `rank: deprecated` on it. It stays in the data and is no longer read as current.
   - **The property really has several values.** Ask the world owner to mark it `many` in the pack schema.
4. For an unclear name, add `id:` to the entity in the file that the diagnostic points at.
5. Run `kworld validate` and `kworld review` again.

Leave a conflict open when you cannot tell. An open conflict is visible; a wrong resolution is not.
