// Finding, installing, quitting and starting Spotify on Windows and macOS.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ex = require("./exec");

const STORE_PACKAGE = "SpotifyAB.SpotifyMusic";
const SETUP_URL = "https://download.scdn.co/SpotifySetup.exe";

/** Where the Spotify app from spotify.com lives. */
function paths(platform = process.platform, env = process.env, home = os.homedir()) {
    if (platform === "win32") {
        const dir = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Spotify");
        return { exe: path.join(dir, "Spotify.exe"), apps: path.join(dir, "Apps"), prefs: path.join(dir, "prefs") };
    }
    if (platform === "darwin") {
        const app = [path.join("/Applications", "Spotify.app"), path.join(home, "Applications", "Spotify.app")]
            .find(p => fs.existsSync(p)) || path.join("/Applications", "Spotify.app");
        return {
            exe: app,
            apps: path.join(app, "Contents", "Resources", "Apps"),
            prefs: path.join(home, "Library", "Application Support", "Spotify", "prefs"),
        };
    }
    throw new Error(`Lyusic does not support ${platform}`);
}

/** Is Lyusic loaded into this Spotify? Spotify updates put back an unpatched xpui.spa. */
function isPatched(p = paths()) {
    try {
        return fs.readFileSync(path.join(p.apps, "xpui", "index.html"), "utf8").includes("extensions/lyusic.js")
            && fs.existsSync(path.join(p.apps, "xpui", "extensions", "lyusic.js"));
    } catch {
        return false;
    }
}

/** Spotify from the Microsoft Store (Windows locks its files, so nothing can be loaded into it). */
async function storeVersion() {
    if (process.platform !== "win32") return null;
    const r = await ex.powershell(`Get-AppxPackage -Name ${STORE_PACKAGE} | ForEach-Object { $_.Version }`);
    const v = r.out.trim().split(/\r?\n/).pop();
    return r.code === 0 && /^\d+(\.\d+)+$/.test(v || "") ? v : null;
}

async function isRunning() {
    if (process.platform === "win32") {
        const r = await ex.run("tasklist", ["/FI", "IMAGENAME eq Spotify.exe", "/FO", "CSV", "/NH"]);
        return /"Spotify\.exe"/i.test(r.out);
    }
    return (await ex.run("pgrep", ["-x", "Spotify"])).code === 0;
}

/** Seconds since Spotify started, or null when it is not running. */
async function uptimeSeconds() {
    if (process.platform === "win32") {
        const r = await ex.powershell("$p = Get-Process Spotify -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1; if ($p) { [int]((Get-Date) - $p.StartTime).TotalSeconds }");
        const n = parseInt(r.out.trim(), 10);
        return Number.isFinite(n) ? n : null;
    }
    const pid = (await ex.run("pgrep", ["-x", "Spotify"])).out.trim().split(/\s+/)[0];
    if (!pid) return null;
    const n = parseInt((await ex.run("ps", ["-o", "etimes=", "-p", pid])).out.trim(), 10);
    return Number.isFinite(n) ? n : null;
}

async function quit() {
    if (!(await isRunning())) return;
    if (process.platform === "win32") {
        // Spotify's close button only hides it to the tray, so a polite close does not quit it.
        // The user agreed to "Spotify restarts" before this runs.
        await ex.run("taskkill", ["/IM", "Spotify.exe", "/T", "/F"]);
    } else {
        await ex.run("osascript", ["-e", 'tell application "Spotify" to quit']);
        if (!(await ex.waitFor(async () => !(await isRunning()), 15_000, 500))) await ex.run("pkill", ["-x", "Spotify"]);
    }
    await ex.waitFor(async () => !(await isRunning()), 15_000, 500);
    await ex.sleep(1500); // let it release its files
}

function start(p = paths()) {
    if (process.platform === "win32") ex.launch(p.exe);
    else ex.launch("open", ["-a", p.exe]);
}

/** Windows: install the spotify.com app for this user, without asking anything. */
async function installDesktop(onStep = () => {}, p = paths()) {
    if (process.platform !== "win32") throw new Error("Install Spotify from spotify.com/download, then open Lyusic again.");
    onStep("Downloading Spotify…");
    const setup = path.join(os.tmpdir(), "SpotifySetup.exe");
    const res = await fetch(SETUP_URL);
    if (!res.ok) throw new Error(`Could not download Spotify (${res.status}).`);
    fs.writeFileSync(setup, Buffer.from(await res.arrayBuffer()));
    onStep("Installing Spotify…");
    ex.launch(setup, ["/silent"]);
    const installed = await ex.waitFor(() => fs.existsSync(path.join(p.apps, "xpui.spa")) && fs.existsSync(p.exe), 10 * 60_000, 2000);
    if (!installed) throw new Error("Spotify did not finish installing. Install it from spotify.com/download, then open Lyusic again.");
}

/**
 * Spotify writes its settings file on its first start, and Spicetify needs that file. `fresh`:
 * Spotify was just installed, and its setup starts it by itself; let that first start finish too.
 */
async function ensureFirstRun(onStep = () => {}, p = paths(), fresh = false) {
    if (fs.existsSync(p.prefs) && !fresh) return;
    onStep("Letting Spotify finish its first start…");
    if (!(await isRunning())) start(p);
    if (!(await ex.waitFor(() => fs.existsSync(p.prefs), 3 * 60_000, 1000))) {
        throw new Error("Spotify did not finish setting itself up. Open Spotify once, then open Lyusic again.");
    }
    // Closing a first start too early leaves Spotify with "Profile error occurred" next time.
    await ex.sleep(20_000);
}

/** Windows: remove the Microsoft Store Spotify (the user pressed "Switch for me"). */
async function removeStore() {
    await quit();
    const r = await ex.powershell(`Get-AppxPackage -Name ${STORE_PACKAGE} | Remove-AppxPackage`);
    if (await storeVersion()) throw new Error(`Could not remove the Microsoft Store Spotify.\n${r.out}`);
}

module.exports = { paths, isPatched, storeVersion, isRunning, uptimeSeconds, quit, start, installDesktop, ensureFirstRun, removeStore };
