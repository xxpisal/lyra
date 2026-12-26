#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${LYRA_HOME:-$HOME/.lyra}"
BIN_DIR="${LYRA_BIN_DIR:-$HOME/.local/bin}"
BIN_PATH="$BIN_DIR/lyra"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/lyra"
PURGE_ALL=0

for arg in "$@"; do
	case "$arg" in
		--purge-all)
			PURGE_ALL=1
			;;
		-h|--help)
			echo "Usage: uninstall.sh [--purge-all]"
			echo "  Removes Lyra binary symlink, ~/.lyra (repo, node_modules, model data, caches), and ~/.cache/lyra."
			echo "  --purge-all  Also removes saved custom harnesses (~/.pi/agent/harnesses) and custom OAuth providers (~/.pi/agent/oauth-providers.json)."
			exit 0
			;;
	esac
done

# Safety check: never rm -rf empty, /, or $HOME.
if [ -z "$INSTALL_DIR" ] || [ "$INSTALL_DIR" = "/" ] || [ "$INSTALL_DIR" = "$HOME" ]; then
	echo "Error: refusing to remove unsafe LYRA_HOME path: '$INSTALL_DIR'" >&2
	exit 1
fi

if [ -L "$BIN_PATH" ] || [ -f "$BIN_PATH" ]; then
	rm -f "$BIN_PATH"
	echo "Removed binary: $BIN_PATH"
else
	echo "Binary not found at $BIN_PATH (skipped)"
fi

if [ -d "$INSTALL_DIR" ]; then
	rm -rf "$INSTALL_DIR"
	echo "Removed installation directory and all caches: $INSTALL_DIR"
else
	echo "Install directory not found at $INSTALL_DIR (skipped)"
fi

if [ -d "$CACHE_DIR" ]; then
	rm -rf "$CACHE_DIR"
	echo "Removed cache directory: $CACHE_DIR"
fi

if [ "$PURGE_ALL" -eq 1 ]; then
	AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
	if [ -d "$AGENT_DIR/harnesses" ]; then
		rm -rf "$AGENT_DIR/harnesses"
		echo "Removed custom harnesses: $AGENT_DIR/harnesses"
	fi
	if [ -f "$AGENT_DIR/oauth-providers.json" ]; then
		rm -f "$AGENT_DIR/oauth-providers.json"
		echo "Removed custom OAuth config: $AGENT_DIR/oauth-providers.json"
	fi
fi

echo ""
echo "Lyra has been uninstalled."
