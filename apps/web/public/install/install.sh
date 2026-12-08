#!/bin/sh
# Kazini Link installer for macOS and Linux.  Usage: curl -fsSL https://YOUR-KAZINI/install/install.sh | sh
# It downloads one signed-release binary into ~/.local/bin, checks its SHA-256 against the release manifest, and prints what to do next.
# It never needs sudo and installs nothing else. Read it before you run it; it is short on purpose.
# Set KAZINI_RELEASE_URL to the release location your organisation publishes, and KAZINI_UPDATE_KEY to its public release key.
set -eu
RELEASE_URL="${KAZINI_RELEASE_URL:-}"
[ -n "$RELEASE_URL" ] || { echo "Set KAZINI_RELEASE_URL to your Kazini release location (your admin has it)." >&2; exit 2; }
case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "Unsupported OS: $(uname -s). On Windows use install.ps1." >&2; exit 2 ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) echo "Unsupported CPU: $(uname -m)" >&2; exit 2 ;; esac
dest="${KAZINI_INSTALL_DIR:-$HOME/.local/bin}"; mkdir -p "$dest"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
name="kazini-link-$os-$arch"
echo "Downloading $name ..."
curl -fsSL "$RELEASE_URL/manifest.json" -o "$tmp/manifest.json"
curl -fsSL "$RELEASE_URL/$name" -o "$tmp/$name"
want="$(grep -A4 "\"os\": \"$os\"" "$tmp/manifest.json" | grep '"sha256"' | head -1 | sed 's/.*"sha256": *"\([0-9a-f]*\)".*/\1/')"
if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/$name" | cut -d' ' -f1)"; else got="$(shasum -a 256 "$tmp/$name" | cut -d' ' -f1)"; fi
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "Checksum mismatch. Nothing was installed." >&2; exit 1; }
chmod +x "$tmp/$name"
if [ -n "${KAZINI_UPDATE_KEY:-}" ]; then "$tmp/$name" verify-manifest "$tmp/manifest.json" "$KAZINI_UPDATE_KEY" >/dev/null || { echo "The release manifest signature is not valid. Nothing was installed." >&2; exit 1; }; else echo "Note: KAZINI_UPDATE_KEY not set, so the manifest signature was not checked." >&2; fi
mv "$tmp/$name" "$dest/kazini-link"
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$dest/kazini-link" 2>/dev/null || true
echo "Installed $dest/kazini-link"
echo "Next: kazini-link pair <your pairing code or kazini:// link>, then kazini-link run."
echo "On a work laptop, get your IT or security team's approval before you run it."
