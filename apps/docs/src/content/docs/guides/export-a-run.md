---
title: Export a run
description: Save a run and its transcript as JSON.
---

Export one run and its full transcript to a JSON file without starting the orchestrator.

## Prerequisites

- Access to the instance folder
- The run ID (from `?run=<id>` in a run drawer URL or `/projects/<project>/runs/<id>` on a run page)
- A destination file path that does not already exist

## Procedure

1. Copy the run ID from the browser URL.
2. From the instance folder, run:

   ```sh
   usine export-run <run-id> --output /evidence/run.json
   ```

3. Review the exported JSON for repository contents, credentials in tool output, or other sensitive data before sharing it.

## Check the result

Confirm that `/evidence/run.json` exists with private permissions and contains the run snapshot, step output references (name, type, commit, size, and SHA-256, excluding output bodies), and complete transcript. `usine export-run` reads `.usine/runtime.sqlite` directly and refuses to overwrite an existing file.
