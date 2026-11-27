# Lyusic

Read Spotify lyrics you can't read. Under every lyric line, Lyusic shows the line in Latin letters
(so Urdu reads like `pata nahi chala, hum badal gaye`) and an English translation.

It runs inside the Spotify desktop app on Windows and Mac, through [Spicetify](https://spicetify.app).
Translations come from Groq with your own free key. Each song is translated once, in one request,
with the whole song as context, and then saved on your computer.

## Install

You need the normal Spotify desktop app from spotify.com. Spicetify does not work with the Microsoft Store version.

**Windows**, in PowerShell. Open it normally, **not** "Run as administrator": Spicetify's installer stops when run as administrator.

```powershell
iwr -useb https://raw.githubusercontent.com/surfer05/lyusic/main/install.ps1 | iex
```

**Mac**, in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/surfer05/lyusic/main/install.sh | sh
```

Then:

1. Get a free key at [console.groq.com/keys](https://console.groq.com/keys).
2. In Spotify, open the profile menu (top right), choose **Lyusic**, paste the key, and press **Save**.
3. Play a song and open the lyrics.

## Updating, and after Spotify updates

Run the same install command again. It gets the newest Lyusic and puts it back into Spotify.
Spotify's own updates sometimes undo Spicetify. When Lyusic disappears, run the command again.

## Uninstall

`spicetify restore` puts Spotify back the way it was.

## Development

```sh
npm test                               # unit tests
GROQ_API_KEY=gsk_... node scripts/try.js  # live check against Groq with a few Urdu lines
sh install.sh ./lyusic.js              # install your local copy into Spotify
```

Logs show in Spotify's DevTools console with the prefix `[lyusic]`. Run `spicetify enable-devtools`, then press Cmd/Ctrl+Shift+I.

Releases: tag `vX.Y.Z` and push it. The release workflow attaches `lyusic.js` and the two install scripts.
