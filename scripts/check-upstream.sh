#!/usr/bin/env bash
# Report whether upstream fixes for tracked workarounds have landed, so local
# plugins and config overrides can be retired when they are no longer needed.
set -uo pipefail

echo "== installed billion-context copies =="
found=0
while IFS= read -r pkg; do
  dir="$(dirname "$pkg")"
  version="$(node -e "try{console.log(require('$pkg').version)}catch(e){console.log('?')}" 2>/dev/null)"
  if grep -q "replaceRequestTarget" "$dir/dist/agent/opencode-native.js" 2>/dev/null; then
    rewrite="rewrite present (antigravity-auth still affected)"
  else
    rewrite="no hook-payload rewrite (fixed)"
  fi
  if [[ "$version" == "?" ]]; then
    throttle="429 governor default unknown (version unreadable)"
  elif node -e 'const m=/^(\d+)\.(\d+)\.(\d+)/.exec(process.argv[1]||""); if(!m)process.exit(1); const [a,b,c]=m.slice(1).map(Number); process.exit((a>0||b>1||(b===1&&c>=217))?0:1)' "$version" 2>/dev/null; then
    throttle="429 governor off by default (>= 0.1.217; throttle429Enabled override removable)"
  else
    throttle="429 governor default-on (< 0.1.217; throttle429Enabled: false still needed)"
  fi
  printf '  %-8s %s\n           %s\n           %s\n' "$version" "$pkg" "$rewrite" "$throttle"
  found=1
done < <(find "$HOME" -path '*/node_modules/billion-context/package.json' -not -path '*/.cache/*' 2>/dev/null | sort -u)
[[ $found -eq 0 ]] && echo "  (none found)"

echo
echo "== installed provider plugins =="

# Antigravity: the npm copies OpenCode has installed.
found=0
while IFS= read -r dir; do
  [[ -d "$dir/dist" ]] || continue
  if grep -rqF --include='*.js' 'need the default Google base URL' "$dir/dist" 2>/dev/null; then
    state="rejects rewritten URLs (antigravity hook still needed)"
  else
    state="accepts rewritten URLs (antigravity hook may be removable)"
  fi
  printf '  antigravity %s\n                       %s\n' "$dir" "$state"
  found=1
done < <(find "$HOME/.cache/opencode/npm" -path '*/node_modules/@cortexkit/opencode-antigravity-auth' -type d 2>/dev/null | sort -u)
[[ $found -eq 0 ]] && echo "  antigravity (none found)"

echo
echo "== upstream tracking =="
for url in \
  "https://github.com/ranxianglei/billion-context/pull/5626" \
  "https://github.com/ranxianglei/billion-context/issues/5625"; do
  printf '  %-70s ' "$url"
  if command -v gh >/dev/null 2>&1; then
    case "$url" in
      */pull/*) gh pr view "$url" --json state,mergeable --jq '"pr state=\(.state) mergeable=\(.mergeable)"' 2>/dev/null || echo "?" ;;
      *)       gh issue view "$url" --json state --jq '"issue state=\(.state)"' 2>/dev/null || echo "?" ;;
    esac
  else
    echo "(gh not installed)"
  fi
done

echo
echo "== local plugin state =="
PLUGIN_DIR="${OPENCODE_PLUGIN_DIR:-$HOME/.config/opencode/plugins}"
if [[ -f "$PLUGIN_DIR/antigravity-proxy-compat.js" ]]; then
  echo "  installed: $PLUGIN_DIR/antigravity-proxy-compat.js"
  shasum -a 256 "$PLUGIN_DIR/antigravity-proxy-compat.js" | sed 's/^/  sha256:   /'
else
  echo "  not installed"
fi
if [[ -f "$PLUGIN_DIR/kiro-proxy-compat.js" ]]; then
  echo "  stale:     $PLUGIN_DIR/kiro-proxy-compat.js (safe to delete)"
fi

LOG=/tmp/antigravity-proxy-compat.log
if [[ -f "$LOG" ]]; then
  echo
  echo "== last compat-log lines =="
  tail -3 "$LOG" | sed 's/^/  /'
fi
