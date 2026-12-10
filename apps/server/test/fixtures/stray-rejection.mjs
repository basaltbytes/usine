// Preloaded with `--import` into a real `usine up`: on SIGUSR2, it rejects a promise that nothing
// handles, as stray plugin code running in the server process would.
process.on("SIGUSR2", () => {
  void Promise.reject(new Error("stray plugin promise"));
});
