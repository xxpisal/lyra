#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${LYRA_REPO_URL:-https://github.com/xxpisal/lyra.git}"
INSTALL_DIR="${LYRA_HOME:-$HOME/.lyra}"
BIN_DIR="${LYRA_BIN_DIR:-$HOME/.local/bin}"

if ! command -v git >/dev/null 2>&1; then
	echo "Error: git is required to install Lyra." >&2
	exit 1
fi

if ! command -v node >/dev/null 2>&1; then
	echo "Error: Node.js >= 22.19.0 is required to install Lyra." >&2
	exit 1
fi

NODE_OK="$(node -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 19) ? 0 : 1);' && echo yes || echo no)"
if [ "$NODE_OK" != "yes" ]; then
	echo "Error: Node.js >= 22.19.0 is required (found $(node -v))." >&2
	exit 1
fi

if [ -d "$INSTALL_DIR/.git" ]; then
	echo "Updating Lyra in $INSTALL_DIR..."
	git -C "$INSTALL_DIR" pull --ff-only
else
	echo "Cloning Lyra into $INSTALL_DIR..."
	git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "Installing dependencies..."
npm --prefix "$INSTALL_DIR" install --ignore-scripts

echo "Hydrating provider model data..."
npm --prefix "$INSTALL_DIR/packages/ai" run hydrate-model-data

chmod +x "$INSTALL_DIR/lyra.sh"
mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/lyra.sh" "$BIN_DIR/lyra"

echo ""
echo "Installed: $($BIN_DIR/lyra --version)"
echo "Binary:    $BIN_DIR/lyra"

case ":$PATH:" in
	*":$BIN_DIR:"*) ;;
	*)
		echo ""
		echo "Add $BIN_DIR to your PATH:"
		echo "  export PATH=\"$BIN_DIR:\$PATH\""
		;;
esac

echo ""
echo "Run 'lyra' inside any project, then use /login to connect your AI provider."
