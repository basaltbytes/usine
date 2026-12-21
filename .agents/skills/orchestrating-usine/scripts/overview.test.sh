#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -I - <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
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

    server.overview = 401, b'{"code":"auth.unauthenticated","data":{},"message":"Sign in to continue."}'
    refusal = ("instance API refused the request: 401 auth.unauthenticated"
               " - re-read the admin token into env.sh (discover.md, Token)\n")
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == refusal, result

    result = run("./wait-change.sh")
    assert result.returncode == 0 and result.stdout == refusal, result

    result = run("./usine-api.sh", "GET", "/api/overview")
    assert result.returncode != 0 and not result.stdout, result
    assert result.stderr == "401 auth.unauthenticated\n", result

    server.overview = 503, b'{"code":"usine.unavailable"}'
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == "instance API refused the request: 503 usine.unavailable\n", result

    server.overview = 500, b''
    result = run("./overview.sh")
    assert result.returncode == 1, result
    assert result.stdout == "instance API refused the request: 500 unknown\n", result

    server.overview = 200, b'{"needsYou":[]}'
    result = run("./overview.sh")
    assert result.returncode == 0 and "### Running (0)" in result.stdout, result
    server.shutdown()
PY
