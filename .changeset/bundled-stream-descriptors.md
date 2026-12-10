---
"@usine/orchestrator": minor
---

The GitHub and schedule streams are described as data in `@usine/orchestrator/plugins/bundled`, which exports `bundledStreams` and `bundledStreamCatalog`, the `StreamCatalog` that the runtime gives the configuration parser. The issue and pull request streams are named `github.issue` and `github.pr`, and the loop views carry these names. The runtime layers, the step executors and the configuration editor now require `StreamCatalog`, and item projections record their stream's name as their source.
