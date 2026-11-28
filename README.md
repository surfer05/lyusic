# Lyusic

Read song lyrics you can't read. Lyusic adds its own lyrics page to Spotify: under every line it shows the
line in Latin letters (so Urdu reads like `pata nahi chala, hum badal gaye`) and an English translation.
The lyrics come from Spotify, or from LRCLIB or Netease when Spotify has none, and the page follows the song.

It runs inside the Spotify desktop app on Windows and Mac. Translations come from Groq with your own
free key. Each song is translated once, in one request, with the whole song as context, and then
saved on your computer.

## Install

1. Download from the [latest release](https://github.com/surfer05/lyusic/releases/latest):
   **Windows** `Lyusic-Setup.exe`; **Mac** `Lyusic-mac-arm64.dmg` (Apple silicon) or `Lyusic-mac-x64.dmg` (Intel).
2. Open it. Windows says "Windows protected your PC" because the app is not signed: click
   **More info**, then **Run anyway**. On a Mac, if it says it can't be opened, go to
   System Settings → Privacy & Security and click **Open Anyway**.
3. Paste a free key from [console.groq.com/keys](https://console.groq.com/keys) and click **Install**.
4. Play a song in Spotify and click the Lyusic button in the play bar, next to Spotify's lyrics button
   (or press Cmd+Shift+L on a Mac, Ctrl+Shift+L on Windows). The ⚙ on that page has the settings.

The app does the rest by itself: it installs Spotify if you don't have it, closes and reopens Spotify,
and adds Lyusic. Spotify from the Microsoft Store can't load add-ons (Windows locks its folder), so
the app moves you to the regular Spotify app from spotify.com first: same account and playlists, you
sign in once more.

When a Spotify update removes Lyusic, Lyusic puts itself back (it checks every few minutes), and it
picks up new Lyusic versions by itself.

To change the key, open the Lyusic app again, paste the new key and click **Install again**.

## Uninstall

Uninstall Lyusic like any app, then run `spicetify restore` (it ships inside the app) to put Spotify back
the way it was.

## Development

```sh
npm test                                   # lyusic.js: unit and page tests
cd app && npm test                         # the app: install and repair flows
GROQ_API_KEY=gsk_... node scripts/try.js   # live check against Groq with a few Urdu lines
node scripts/sources.js                    # live check of LRCLIB and Netease on a list of songs
sh install.sh ./lyusic.js                  # Mac: put your local lyusic.js into Spotify directly
```

Logs show in Spotify's DevTools console with the prefix `[lyusic]` (`spicetify enable-devtools`, then
Cmd/Ctrl+Shift+I). The app logs to `install.log` and `repair.log` in its data folder
(`%APPDATA%\Lyusic` on Windows, `~/Library/Application Support/Lyusic` on Mac).

The `windows` workflow builds `Lyusic-Setup.exe` and runs it end to end on a fresh Windows machine on
every push. Releases: bump `VERSION` in `lyusic.js` and `app/package.json`, tag `vX.Y.Z`, push the tag.
