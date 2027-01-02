# Essential local instance example

A minimal local usine instance configured in **essential mode** (`settings.web_pages: essential`) with the default local worker, one Claude Code developer agent, and one `implement-issue` loop that requires approval.

## Use this example

1. Install the CLI. During the beta, usine is published as pre-releases, under the `next` tag on npm.

   ```sh
   npm install --global @usine/server@next
   ```

2. Copy the folder to persistent storage:

   ```sh
   npx --yes degit basaltbytes/usine/examples/essential ~/usine-instance
   cd ~/usine-instance
   ```

3. Edit `usine.yaml` and replace `YOUR_ORG/YOUR_REPO` with your GitHub repository.
4. Optional: edit `agents/developer.md` if you use Codex or Pi instead of Claude Code.
5. Sign GitHub CLI in to your GitHub account, and check that `gh auth status` shows it:

   ```sh
   gh auth login
   gh auth status
   ```

6. Start setup:

   ```sh
   usine up
   ```

   Open the printed sign-in link. Setup asks how usine acts on GitHub: **Use my GitHub login** acts as the account of your `gh` login, and **Create a GitHub App** creates an App with its own bot account. Select **Continue as** followed by your login to use your account.

See the [Quickstart](https://docs.usine.dev/get-started/quickstart/) for the full walkthrough, and [Use your GitHub login](https://docs.usine.dev/guides/use-your-github-login/) for the trade-offs.
