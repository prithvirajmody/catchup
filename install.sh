#!/usr/bin/env bash
# Catch-up installer for macOS and Linux. Nothing needs an admin password: everything goes in your home folder.
#
#   curl -fsSL https://raw.githubusercontent.com/prithvirajmody/catchup/main/install.sh | bash
#
# Run it again any time to update Catch-up. Your profile, courses, notes and chats are never touched.
# Options (environment): CATCHUP_DIR (default ~/Catch-up), CATCHUP_BRANCH (default main),
# CATCHUP_SRC (install from a local folder instead of downloading), CATCHUP_NO_LAUNCHER=1, CATCHUP_NO_OPEN=1.
set -euo pipefail

REPO="prithvirajmody/catchup"
BRANCH="${CATCHUP_BRANCH:-main}"
DIR="${CATCHUP_DIR:-$HOME/Catch-up}"
STEP=0
step() { STEP=$((STEP + 1)); printf '\n\033[1m%s/5  %s\033[0m\n' "$STEP" "$*"; }
fail() { printf '\n\033[1mCatch-up could not be installed.\033[0m %s\n' "$*" >&2; exit 1; }
trap 'fail "Something went wrong in step $STEP (see the message above). Check your internet connection and run the same command again."' ERR

case "$(uname -s)" in Darwin|Linux) ;; *) fail "Catch-up runs on macOS and Linux." ;; esac
command -v curl >/dev/null || fail "It needs curl, which is missing."

step "Downloading Catch-up into $DIR"
mkdir -p "$DIR"
if [ -n "${CATCHUP_SRC:-}" ]; then
  cp -R "$CATCHUP_SRC/." "$DIR/"
else
  # Your own files (profile.json, courses/, calendar.json, chats) aren't in the download, so this never overwrites them.
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" | tar -xz -C "$DIR" --strip-components=1
fi

# An older Catch-up from this folder may still be running: stop it, so the new version starts at the end.
for pid in $(pgrep -f "$DIR/app/server.py" 2>/dev/null); do
  case "$(ps -o comm= -p "$pid" 2>/dev/null)" in [Pp]ython*) kill "$pid" 2>/dev/null || true ;; esac
done

step "Setting up Python (this can take a minute)"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if ! command -v uv >/dev/null; then
  curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null
fi
uv venv -q -p 3.11 --allow-existing "$DIR/.venv"
uv pip install -q -p "$DIR/.venv" -r "$DIR/requirements.txt"

step "Downloading the app's display libraries"
"$DIR/.venv/bin/python" "$DIR/tools/vendor.py"

step "Checking for the AI tutor (Claude Code)"
if command -v claude >/dev/null || command -v codex >/dev/null; then
  echo "Found $(command -v claude || command -v codex)"
else
  curl -fsSL https://claude.ai/install.sh | bash
fi

step "Opening Catch-up"
[ -n "${CATCHUP_NO_LAUNCHER:-}" ] || "$DIR/.venv/bin/python" "$DIR/tools/cli.py" launcher
if [ -n "${CATCHUP_NO_OPEN:-}" ]; then
  "$DIR/.venv/bin/python" "$DIR/app/launch.py" --no-open
else
  "$DIR/.venv/bin/python" "$DIR/app/launch.py"
fi
trap - ERR
printf '\n\033[1mDone.\033[0m Catch-up is open in your browser and finishes setting up there.\n'
printf 'Next time, open it from your %s.\n' "$([ "$(uname -s)" = Darwin ] && echo "Applications folder or Desktop" || echo "app menu or Desktop")"
