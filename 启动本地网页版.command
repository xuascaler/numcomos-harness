#!/bin/zsh
set -e
cd "${0:A:h}"
port="${LOBSTER_WEB_PORT:-5180}"
url="http://127.0.0.1:$port/"
check_web() {
  curl -fsS --max-time 2 -H 'X-Lobster-Web: 1' "${url}api/agent/sessions" 2>/dev/null | grep -q '"configured":'
}
if check_web; then
  open "$url"
  exit
fi
# Finder may start without the user's nvm setup. Keep this PATH local to the launcher.
export PATH="$PWD/.work/web-tools/bin:/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"
has_supported_node() {
  command -v node >/dev/null && node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 && minor >= 15 ? 0 : 1)'
}
if ! has_supported_node && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh" --no-use
  nvm use --silent 24 2>/dev/null || true
fi
if ! has_supported_node; then
  echo "LobsterAI requires Node.js >=24.15.0 <25. See docs/local-web.zh-CN.md." >&2
  exit 1
fi
if [[ ! -f dist-web/ui/index.html || ! -f dist-web/agent.cjs ]]; then
  npm run web:build
fi
node scripts/prepare-web-dsh.cjs
node scripts/run-local-web.cjs &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..60}; do
  kill -0 "$pid" 2>/dev/null || exit 1
  if check_web; then
    open "$url"
    break
  fi
  sleep 0.25
done
wait "$pid"
