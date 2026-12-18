#!/bin/sh
# Runs inside a foreign image as an unprivileged user, with the tool tree
# mounted read-only at /opt/usine and no network. Prints one line per check:
#   <check>|<exit code>|<first line of output>
# Makes no login and no model call.
export PATH="/opt/usine/bin:$PATH"
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 GH_NO_UPDATE_NOTIFIER=1
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "$HOME" || exit 1
check() {
  name=$1
  shift
  out=$("$@" 2>&1 </dev/null)
  code=$?
  printf '%s|%s|%s\n' "$name" "$code" "$(printf '%s' "$out" | grep -v '^$' | head -n 1 | cut -c1-150)"
}
codex_bin=$(ls /opt/usine/lib/node_modules/@openai/codex/node_modules/@openai/*/vendor/*/bin/codex 2>/dev/null | head -n 1)

# What the image provides.
check image.os sh -c '. /etc/os-release; echo "$PRETTY_NAME"'
check image.libc sh -c 'ldd --version 2>&1 | head -n 1'
check image.id sh -c 'echo "uid=$(id -u) gid=$(id -g) passwd=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f1,6 || true) home=$HOME writable=$(touch "$HOME/.probe" 2>/dev/null && echo yes || echo no)"'
for tool in sh bash git base64 find cp mktemp curl du stat; do
  check "image.has.$tool" sh -c "command -v $tool"
done
check image.ca-certificates sh -c 'ls /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem 2>/dev/null | head -n 1 | grep .'
check image.libstdc++ sh -c 'ls /usr/lib/*/libstdc++.so.6 /usr/lib/libstdc++.so.6 2>/dev/null | head -n 1 | grep .'

# The mounted tools.
check node.version node --version
check node.run node -e 'console.log(process.arch, "glibc", process.report.getReport().header.glibcVersionRuntime)'
# Fails when the image has no passwd entry for the user ID.
check node.userinfo node -e 'console.log(require("os").userInfo().username)'
check npm.version npm --version
check npm.prefix npm config get prefix
check pnpm.version pnpm --version
check pnpm.store pnpm store path
check corepack.version corepack --version
# The image keeps pnpm in a corepack cache, since corepack ignores HTTPS_PROXY.
check corepack.pnpm.read-only-cache env COREPACK_HOME=/opt/usine/corepack-cache/corepack corepack pnpm --version
cp -R /opt/usine/corepack-cache/corepack "$HOME/corepack" 2>/dev/null
check corepack.pnpm.copied-cache env COREPACK_HOME="$HOME/corepack" corepack pnpm --version
check claude.version claude --version
check claude.auth-status claude auth status --json
check codex.version codex --version
check codex.login-status codex login status
check codex.binary-without-node "$codex_bin" --version
check opencode.version opencode --version
check opencode.help opencode --help
check gh.version gh --version
check gh.auth-status gh auth status
check balade.version balade --version
check balade.help balade --help
check tini.version tini --version
check tini.run tini -- true
mkdir -p "$HOME/seed-target"
check init-script env HOME="$HOME/seed-target" /opt/usine/libexec/usine-container-init echo started
# The process owner starts as `node -e <program>` through `sh -c`.
check owner.shape sh -c 'exec node -e "process.stdout.write(String(process.pid > 0))"'
if command -v git >/dev/null 2>&1; then
  check git.commit sh -c 'cd "$(mktemp -d)" && git init -q . && GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b git commit -q --allow-empty -m x && git log --oneline | wc -l'
fi
