#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -I - <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import os
import subprocess
import tempfile
import threading

class Instance(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/version":
            status, body = 200, b'"1.0.0"'
        elif self.path == "/api/overview":
            status, body = self.server.overview
        else:
            status, body = 200, b'{}'
        self.send_response(status)
        self.end_headers()
        self.wfile.write(body)

with tempfile.TemporaryDirectory() as state, HTTPServer(("127.0.0.1", 0), Instance) as server:
    env = dict(os.environ, USINE_STATE=state, USINE_URL=f"http://127.0.0.1:{server.server_port}",
               USINE_TOKEN="expired", USINE_REPOS="", USINE_SSH="", NO_PROXY="127.0.0.1")
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def run(*args):
        return subprocess.run(args, env=env, text=True, capture_output=True, timeout=10)

    # In #1849, the public version check passed and a rejected token made a busy factory look idle.
    server.overview = 401, b'{"code":"auth.unauthenticated","data":{},"message":"Sign in to continue."}'
    refusal = ("instance API refused the request: 401 auth.unauthenticated"
               " - re-read the admin token into env.sh (discover.md, Token)\n")
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == refusal, result

    # The monitor must report a rejected token immediately or it can poll forever.
    result = run("./wait-change.sh")
    assert result.returncode == 0 and result.stdout == refusal, result

    # Even at HTTP 400, the helper must fail and keep the field details that config-edit.sh needs.
    invalid = b'{"code":"request.invalid","data":{"field":"limit"},"message":"Expected a number."}'
    server.overview = 400, invalid
    result = run("./usine-api.sh", "GET", "/api/overview")
    assert result.returncode != 0 and not result.stdout, result
    assert result.stderr == f"400 request.invalid\n{invalid.decode()}\n", result

    # A service outage must not prompt the operator to replace the admin token.
    server.overview = 503, b'{"code":"usine.unavailable"}'
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == "instance API refused the request: 503 usine.unavailable\n", result

    # An empty error body must not cause a JSON parse failure that hides the HTTP status.
    server.overview = 500, b''
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == "instance API refused the request: 500 unknown\n", result

    # A genuinely idle factory still needs a successful report with zero running attempts.
    server.overview = 200, b'{"needsYou":[]}'
    result = run("./overview.sh")
    assert result.returncode == 0 and "### Running (0)" in result.stdout, result

    # A connection failure must leave the GitHub sections available for diagnosis.
    server.shutdown()
    server.server_close()

    gh = Path(state) / "gh"
    gh.write_text("""#!/bin/sh
case "$1" in
    pr) echo '[]' ;;
    repo) echo main ;;
    run) exit "${GH_RUN_STATUS:-0}" ;;
esac
""")
    gh.chmod(0o700)
    env.update(PATH=f"{state}:{env['PATH']}", USINE_REPOS="example/repo", GH_RUN_STATUS="0")
    result = run("./overview.sh")
    assert result.returncode == 0 and "overview unreachable\n" in result.stdout, result
    assert "### Open agent PRs" in result.stdout and "### Failed default-branch workflows" in result.stdout, result

    # Even if a failed workflow lookup makes the report exit nonzero, the monitor waits four polls.
    env["GH_RUN_STATUS"] = "1"
    result = run("./wait-change.sh", "1")
    assert result.returncode == 0 and result.stdout.endswith("has not answered for 4 polls\n"), result
PY
