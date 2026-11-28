---
"@usine/agents": minor
"@usine/durable": minor
"@usine/orchestrator": patch
"@usine/server": patch
---

`@usine/agents/http-dispatcher` exports `installHttpDispatcher`, which installs the process-wide HTTP dispatcher: HTTP/1.1, CONNECT proxy tunnels, five-minute body and header timeouts, and Pi's global `httpProxy` setting as the default for `HTTP_PROXY` and `HTTPS_PROXY`. `runtimeLayer` in `@usine/orchestrator/runtime` installs it before it builds anything else, so the server's requests use the same proxy and timeouts whether or not the Pi parent loads its models. `loadParentModels` and `harnessLayer` in `@usine/durable/live` no longer install it. A Pi settings file that can't be read or parsed is logged as a warning, and the install log records where each scheme's proxy comes from. When the dispatcher can't be installed, `usine up` names the proxy settings to check, including the lowercase `http_proxy` and `https_proxy`, which take precedence.
