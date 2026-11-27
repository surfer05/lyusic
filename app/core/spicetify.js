// Loading Lyusic into Spotify with the Spicetify that ships inside the app.
const fs = require("node:fs");
const path = require("node:path");
const ex = require("./exec");

const EXT = "lyusic.js";

function binary(resourcesDir, platform = process.platform) {
    return path.join(resourcesDir, "spicetify", platform === "win32" ? "spicetify.exe" : "spicetify");
}

/** The extension file as Spotify should load it: the key the user typed, then lyusic.js. */
function withPresetKey(source, key) {
    const k = String(key ?? "").trim();
    return k ? `window.LYUSIC_PRESET_KEY = ${JSON.stringify(k)};\n${source}` : source;
}

/** The last line of output, without colour codes: Spicetify's first run prints a setup line first. */
function lastLine(out) {
    const lines = String(out).replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return lines[lines.length - 1] || "";
}

function make(resourcesDir) {
    const bin = binary(resourcesDir);
    const spicetify = (...args) => ex.run(bin, args, { cwd: path.dirname(bin) });

    async function configDir() {
        // First: no update check against GitHub on every command (it hits GitHub's rate limit on
        // shared networks and prints red errors). This also creates Spicetify's config on a first run.
        await spicetify("config", "check_spicetify_update", "0");
        const r = await spicetify("path", "userdata");
        const dir = lastLine(r.out);
        if (r.code !== 0 || !fs.existsSync(dir)) throw new Error(`Spicetify could not run:\n${r.out.trim()}`);
        return dir;
    }

    /** Put lyusic.js (with the key) into Spotify. Never restarts Spotify; the caller does that. */
    async function patch(source, key) {
        const dir = await configDir();
        const extDir = path.join(dir, "Extensions");
        fs.mkdirSync(extDir, { recursive: true });
        fs.writeFileSync(path.join(extDir, EXT), withPresetKey(source, key));

        const log = [];
        const step = async (...args) => { const r = await spicetify(...args); log.push(`$ spicetify ${args.join(" ")}\n${r.out.trim()}`); return r; };
        await step("config", "extensions", `${EXT}-`);
        const added = await step("config", "extensions", EXT);
        if (added.code !== 0) throw new Error(`Spicetify could not be set up.\n${log.join("\n")}`);
        // "apply" works once a backup exists; the first time, and after a Spotify update, it takes "backup apply".
        let applied = await step("-n", "apply");
        if (applied.code !== 0) applied = await step("-n", "backup", "apply");
        if (applied.code !== 0) throw new Error(`Spicetify could not load Lyusic into Spotify.\n${log.join("\n")}`);
        return log.join("\n");
    }

    async function restore() {
        return spicetify("-n", "restore");
    }

    return { bin, configDir, patch, restore };
}

module.exports = { make, withPresetKey, lastLine, binary };
