#!/bin/sh
# Lyusic installer for macOS.
#   curl -fsSL https://raw.githubusercontent.com/surfer05/lyusic/main/install.sh | sh
# Or from a checkout, to install your local copy:  sh install.sh ./lyusic.js
# Run it again to update Lyusic, or after a Spotify update undoes it.
set -e
REPO="surfer05/lyusic"

if ! command -v spicetify >/dev/null 2>&1; then
    export PATH="$HOME/.spicetify:$PATH"
fi
if ! command -v spicetify >/dev/null 2>&1; then
    echo "Installing Spicetify (the tool that lets Spotify load Lyusic)..."
    curl -fsSL https://raw.githubusercontent.com/spicetify/cli/main/install.sh | sh
    export PATH="$HOME/.spicetify:$PATH"
fi

# Spicetify's own config folder; its first run may print a setup line before the path.
EXT_DIR="$(spicetify path userdata | tail -n 1)/Extensions"
mkdir -p "$EXT_DIR"
if [ -n "$1" ] && [ -f "$1" ]; then
    echo "Installing local $1..."
    cp "$1" "$EXT_DIR/lyusic.js"
else
    echo "Downloading the latest Lyusic..."
    curl -fsSL -o "$EXT_DIR/lyusic.js" "https://github.com/$REPO/releases/latest/download/lyusic.js"
fi

# Remove-then-add keeps the extension listed exactly once.
spicetify config extensions lyusic.js- >/dev/null 2>&1 || true
spicetify config extensions lyusic.js

echo "Applying to Spotify..."
spicetify apply || spicetify backup apply
echo "Done. In Spotify open the profile menu (top right) -> Lyusic and paste your Groq key."
