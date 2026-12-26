# Desktop worker image

The attempt image for tasks that build the desktop app in `apps/rune`. It adds these to the image of [`../worker-image`](../worker-image/Dockerfile):

- Rust with Clippy, rustfmt, cargo-nextest, and cargo-deny.
- The app's Linux libraries, and Mesa's software Vulkan driver for the headless UI tests.
- Clones of `anomalyco/rune` at the revision in `apps/rune/Cargo.toml`, and of `anomalyco/psychoscript`, its JavaScript engine, at the revision in `apps/rune/Cargo.lock`. Behind the gateway, an attempt reaches only its own repository on GitHub, so system Git rules point cargo at these clones. Other crates come from crates.io through the forward proxy.

CI publishes it as `ghcr.io/basaltbytes/usine-worker:desktop-<attempt image tag>-rune-<revision>-<digest>`; the run's summary shows the full tag. To use it, set the tag on the worker:

```yaml
container:
  image: ghcr.io/basaltbytes/usine-worker:desktop-...
```

Set the new tag after a change to the attempt image, such as a harness update, and after a change of the Rune revision. Cargo can't fetch a revision that the image doesn't have, so a pull request that changes the revision needs a worker with direct access to GitHub.

To build it locally:

```sh
docker build -t usine-worker:desktop \
  --build-arg BASE_IMAGE="ghcr.io/basaltbytes/usine-worker:$(cat infra/worker-image/tag.txt)" \
  --build-arg RUNE_REV=<revision> \
  --build-arg PSYCHOSCRIPT_REV=<revision> infra/desktop-worker-image
```
