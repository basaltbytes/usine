---
"@usine/server": patch
---

The web UI renders walkthroughs and diffs with `@balade/viewer` 0.21.0, the version of the balade CLI in the worker images.

The viewer reads payload formats 1 and 2. A walkthrough built by balade 0.21 leaves out the base copy of each changed file, and the content of generated files and of files over 256 KiB.
