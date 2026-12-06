# Essential local instance example

A minimal local usine instance configured in **essential mode** (`settings.web_pages: essential`) with the default local worker, one Claude Code developer agent, and one `implement-issue` loop that requires approval.

## Use this example

1. Copy the folder to persistent storage:

   ```sh
   npx degit basaltbytes/usine/examples/essential ~/usine-instance
   cd ~/usine-instance
   ```

2. Edit `usine.yaml` and replace `YOUR_ORG/YOUR_REPO` with your GitHub repository.
3. Optional: edit `agents/developer.md` if you use Codex or Pi instead of Claude Code.
4. Start setup:

   ```sh
   usine up
   ```

See the [Quickstart](https://docs.usine.dev/get-started/quickstart/) for the full walkthrough.
