#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${LYRA_REPO_URL:-https://github.com/xxpisal/lyra.git}"
INSTALL_DIR="${LYRA_HOME:-$HOME/.lyra}"
BIN_DIR="${LYRA_BIN_DIR:-$HOME/.local/bin}"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
	PINK=$'\033[38;2;255;77;148m'
	DIM_BAR=$'\033[38;2;68;74;92m'
	MUTED=$'\033[38;2;140;148;166m'
	WHITE=$'\033[97m'
	RED=$'\033[38;2;248;113;113m'
	RESET=$'\033[0m'
else
	PINK=""
	DIM_BAR=""
	MUTED=""
	WHITE=""
	RED=""
	RESET=""
fi

BAR_WIDTH=40
TMP_LOG="$(mktemp)"
cleanup() {
	rm -f "$TMP_LOG"
}
trap cleanup EXIT

draw_progress() {
	local pct="$1"
	local filled=$((pct * BAR_WIDTH / 100))
	local empty=$((BAR_WIDTH - filled))
	local bar_filled=""
	local bar_empty=""
	local i
	for ((i = 0; i < filled; i++)); do bar_filled+="■"; done
	for ((i = 0; i < empty; i++)); do bar_empty+="■"; done
	printf "\r%s%s%s%s %s%3d%%%s" "$PINK" "$bar_filled" "$DIM_BAR" "$bar_empty" "$PINK" "$pct" "$RESET"
}

run_step() {
	local start_pct="$1"
	local end_pct="$2"
	shift 2

	: > "$TMP_LOG"
	"$@" >"$TMP_LOG" 2>&1 &
	local pid=$!
	local cur="$start_pct"
	local cap=$((end_pct - 1))

	draw_progress "$cur"
	while kill -0 "$pid" 2>/dev/null; do
		if [ "$cur" -lt "$cap" ]; then
			cur=$((cur + 1))
			draw_progress "$cur"
		fi
		sleep 0.15
	done

	if ! wait "$pid"; then
		printf "\n%sError:%s command failed: %s\n" "$RED" "$RESET" "$*" >&2
		cat "$TMP_LOG" >&2
		exit 1
	fi
	draw_progress "$end_pct"
}

if ! command -v git >/dev/null 2>&1; then
	printf "%sError:%s git is required to install Lyra.\n" "$RED" "$RESET" >&2
	exit 1
fi

if ! command -v node >/dev/null 2>&1; then
	printf "%sError:%s Node.js >= 22.19.0 is required to install Lyra.\n" "$RED" "$RESET" >&2
	exit 1
fi

NODE_OK="$(node -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 19) ? 0 : 1);' && echo yes || echo no)"
if [ "$NODE_OK" != "yes" ]; then
	printf "%sError:%s Node.js >= 22.19.0 is required (found %s).\n" "$RED" "$RESET" "$(node -v)" >&2
	exit 1
fi

if [ -d "$INSTALL_DIR/.git" ]; then
	# npm can rewrite package-lock.json; that blocks the next fast-forward.
	if ! git -C "$INSTALL_DIR" diff --quiet HEAD -- package-lock.json; then
		git -C "$INSTALL_DIR" checkout HEAD -- package-lock.json >"$TMP_LOG" 2>&1 || {
			printf "%sError:%s failed to restore package-lock.json in %s\n" "$RED" "$RESET" "$INSTALL_DIR" >&2
			cat "$TMP_LOG" >&2
			exit 1
		}
	fi
	git -C "$INSTALL_DIR" pull --ff-only >"$TMP_LOG" 2>&1 || {
		printf "%sError:%s failed to update %s\n" "$RED" "$RESET" "$INSTALL_DIR" >&2
		cat "$TMP_LOG" >&2
		exit 1
	}
else
	git clone --depth 1 "$REPO_URL" "$INSTALL_DIR" >"$TMP_LOG" 2>&1 || {
		printf "%sError:%s failed to clone %s\n" "$RED" "$RESET" "$REPO_URL" >&2
		cat "$TMP_LOG" >&2
		exit 1
	}
fi

LYRA_VER="$(node -e 'const fs = require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version);' "$INSTALL_DIR/packages/super-harness/package.json" 2>/dev/null || echo "latest")"

printf "\n%sInstalling %sLyra %sversion: %s%s%s\n" "$MUTED" "$WHITE" "$MUTED" "$WHITE" "$LYRA_VER" "$RESET"
draw_progress 20

run_step 20 75 npm --prefix "$INSTALL_DIR" ci --ignore-scripts
run_step 75 95 npm --prefix "$INSTALL_DIR/packages/ai" run hydrate-model-data

chmod +x "$INSTALL_DIR/lyra.sh"
mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/lyra.sh" "$BIN_DIR/lyra"
draw_progress 100
printf "\n"

case ":$PATH:" in
	*":$BIN_DIR:"*) ;;
	*)
		SHELL_NAME="$(basename "${SHELL:-}")"
		case "$SHELL_NAME" in
			zsh) RC_FILE="$HOME/.zshrc" ;;
			bash) RC_FILE="$HOME/.bashrc" ;;
			*) RC_FILE="$HOME/.profile" ;;
		esac
		EXPORT_LINE="export PATH=\"$BIN_DIR:\$PATH\""
		if [ ! -f "$RC_FILE" ] || ! grep -Fq "$BIN_DIR" "$RC_FILE"; then
			printf "\n%s\n" "$EXPORT_LINE" >> "$RC_FILE"
			printf "%sSuccessfully added %slyra %sto %s\$PATH %sin %s%s%s\n" "$MUTED" "$WHITE" "$MUTED" "$WHITE" "$MUTED" "$WHITE" "$RC_FILE" "$RESET"
		fi
		;;
esac
