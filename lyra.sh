#!/usr/bin/env bash
set -euo pipefail

# Resolve symlinks so `ln -s /path/to/lyra/lyra.sh ~/.local/bin/lyra` works on macOS and Linux.
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
	DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
	TARGET="$(readlink "$SOURCE")"
	[[ "$TARGET" != /* ]] && SOURCE="$DIR/$TARGET" || SOURCE="$TARGET"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"

if [ ! -d "$SCRIPT_DIR/packages/ai/src/providers/data" ]; then
	echo "Hydrating Lyra model catalog data (first run)..." >&2
	npm --prefix "$SCRIPT_DIR/packages/ai" run hydrate-model-data >/dev/null
fi

# --import takes a module specifier, so pass the resolver as a file URL (raw paths break on #, ?, %).
RESOLVER_URL="$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "$SCRIPT_DIR/packages/coding-agent/src/experimental/source-resolver.ts")"
exec node --import "$RESOLVER_URL" "$SCRIPT_DIR/packages/super-harness/src/cli.ts" "$@"
