// What the Install button does, and what the background repair does.
const fs = require("node:fs");
const path = require("node:path");
const spotifyDefault = require("./spotify");
const spicetifyLib = require("./spicetify");
const helperDefault = require("./helper");

const LATEST_PAGE = "https://github.com/surfer05/lyusic/releases/latest";
const LATEST_URL = `${LATEST_PAGE}/download/lyusic.js`;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000; // only when GitHub does not say which release is the latest
const GIVE_UP_MS = 20_000; // a request GitHub never answers must not hold up the repair
const JUST_STARTED_S = 6 * 60;

const versionOf = src => (/const VERSION = "([0-9.]+)"/.exec(src || "") || [])[1] || "0";
function newer(a, b) {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    }
    return false;
}

/**
 * ctx: { resourcesDir, stateDir, exePath, spotify?, helper?, spicetify? } — the last three are
 * replaceable in tests.
 */
function context(ctx) {
    return {
        spotify: spotifyDefault,
        helper: helperDefault,
        spicetify: spicetifyLib.make(ctx.resourcesDir),
        platform: process.platform,
        ...ctx,
    };
}

const statePath = ctx => path.join(ctx.stateDir, "state.json");
function loadState(ctx) {
    try { return JSON.parse(fs.readFileSync(statePath(ctx), "utf8")); } catch { return {}; }
}
function saveState(ctx, patch) {
    fs.mkdirSync(ctx.stateDir, { recursive: true });
    fs.writeFileSync(statePath(ctx), JSON.stringify({ ...loadState(ctx), ...patch }, null, 2));
}

/** The newest lyusic.js we have: the one inside the app, or one downloaded from the latest release. */
function source(ctx) {
    const bundled = fs.readFileSync(path.join(ctx.resourcesDir, "lyusic.js"), "utf8");
    let downloaded = "";
    try { downloaded = fs.readFileSync(path.join(ctx.stateDir, "lyusic.js"), "utf8"); } catch { }
    return downloaded && newer(versionOf(downloaded), versionOf(bundled)) ? downloaded : bundled;
}

/** The latest release's version, from GitHub's redirect of /releases/latest to its tag; null if unknown. */
async function latestVersion(fetchFn) {
    try {
        const res = await fetchFn(LATEST_PAGE, { redirect: "manual", signal: AbortSignal.timeout(GIVE_UP_MS) });
        return (/\/releases\/tag\/v([0-9.]+)$/.exec(res.headers?.get?.("location") || "") || [])[1] || null;
    } catch {
        return null;
    }
}

/**
 * Gets the latest release's lyusic.js when it is newer than ours (always when `force`). The repair
 * calls this every 5 minutes: it asks GitHub only for the latest release's name, a tiny request, and
 * downloads the file only when that is newer. If GitHub does not say, the file is fetched at most
 * every 6 hours instead. Never throws.
 */
async function refreshSource(ctx, force = false) {
    const fetchFn = ctx.fetch || fetch;
    const state = loadState(ctx);
    if (!force) {
        const latest = await latestVersion(fetchFn);
        if (latest ? !newer(latest, versionOf(source(ctx)))
            : state.checkedAt && Date.now() - state.checkedAt < CHECK_EVERY_MS) return;
    }
    try {
        const res = await fetchFn(LATEST_URL, { signal: AbortSignal.timeout(GIVE_UP_MS) });
        if (res.ok) {
            const text = await res.text();
            if (versionOf(text) !== "0" && text.includes("Spicetify")) {
                fs.mkdirSync(ctx.stateDir, { recursive: true });
                fs.writeFileSync(path.join(ctx.stateDir, "lyusic.js"), text);
            }
        }
    } catch { /* offline: use what we have */ }
    saveState(ctx, { checkedAt: Date.now() });
}

/** What the app should show when it opens. */
async function status(raw) {
    const ctx = context(raw);
    const p = ctx.spotify.paths();
    const state = loadState(ctx);
    return {
        platform: ctx.platform,
        store: ctx.platform === "win32" ? Boolean(await ctx.spotify.storeVersion()) : false,
        spotifyInstalled: fs.existsSync(p.exe),
        patched: ctx.spotify.isPatched(p),
        hasKey: Boolean(state.key),
        version: versionOf(source(ctx)),
    };
}

/**
 * Install or update Lyusic, whatever Spotify there is. Finishes or throws a readable Error.
 * The Microsoft Store Spotify cannot be changed (Windows locks its folder), so it is replaced by
 * the spotify.com app as one of the steps; the main screen says so before Install is pressed.
 */
async function install(raw, { key } = {}, onStep = () => {}) {
    const ctx = context(raw);
    const { spotify, spicetify, helper } = ctx;
    const state = loadState(ctx);
    // An empty field means "keep the saved key".
    const useKey = String(key || "").trim() || String(state.key || "");

    if (ctx.platform === "win32" && await spotify.storeVersion()) {
        onStep("Moving you from the Microsoft Store Spotify to the spotify.com app…");
        await spotify.removeStore();
    }
    const p = spotify.paths();
    const fresh = !fs.existsSync(p.exe);
    if (fresh) await spotify.installDesktop(onStep, p);
    await spotify.ensureFirstRun(onStep, p, fresh);

    onStep("Getting the latest Lyusic…");
    await refreshSource(ctx, true);

    onStep("Closing Spotify…");
    await spotify.quit();
    onStep("Loading Lyusic into Spotify…");
    await spicetify.patch(source(ctx), useKey);
    if (!spotify.isPatched(p)) throw new Error("Spotify does not show Lyusic after loading it. Open Lyusic again to retry.");
    saveState(ctx, { key: useKey, installedAt: Date.now() });

    // Lyusic works from here on. The automatic repair is a bonus: a refusal must not fail the install.
    let repair = null;
    if (ctx.exePath) {
        onStep("Turning on automatic repair…");
        try { repair = await helper.register(ctx.exePath, ctx.stateDir); } catch (e) { repair = `failed: ${e.message}`; }
        saveState(ctx, { repair });
    }
    onStep("Opening Spotify…");
    spotify.start(p);
    return { done: true, repair };
}

/** The background repair. Returns a short word for the log; never restarts Spotify mid-listening. */
async function repair(raw) {
    const ctx = context(raw);
    const { spotify, spicetify } = ctx;
    const state = loadState(ctx);
    if (!state.installedAt) return "not installed";
    const p = spotify.paths();
    if (!fs.existsSync(p.exe) || !fs.existsSync(p.prefs)) return "no spotify";

    await refreshSource(ctx);
    const wanted = spicetifyLib.withPresetKey(source(ctx), state.key);
    let current = "";
    try { current = fs.readFileSync(path.join(p.apps, "xpui", "extensions", "lyusic.js"), "utf8"); } catch { }
    if (spotify.isPatched(p) && current === wanted) return "ok";

    const running = await spotify.isRunning();
    if (running && spotify.isPatched(p)) {
        // Lyusic is in Spotify, only older (or with an old key): the new file goes in now, and
        // Lyusic in the running Spotify picks it up at the next song. The music is not touched.
        await spicetify.patch(source(ctx), state.key);
        return "updated";
    }
    if (running) {
        // Spotify updates on a restart, so an unpatched Spotify that only just started is the
        // moment to fix it: a short restart before any music. Later, wait until it is closed.
        const up = await spotify.uptimeSeconds();
        if (up === null || up > JUST_STARTED_S) return "waiting for Spotify to close";
        await spotify.quit();
    }
    await spicetify.patch(source(ctx), state.key);
    if (running) spotify.start(p);
    return "repaired";
}

/**
 * Uninstalling the app: stop the background repair and put Spotify back the way it was (Spotify
 * is reopened if it was open). Never throws, so the uninstaller always finishes.
 */
async function uninstall(raw) {
    const ctx = context(raw);
    const { spotify, spicetify, helper } = ctx;
    const done = [];
    try { await helper.unregister(); done.push("repair removed"); } catch (e) { done.push(`repair: ${e.message}`); }
    try {
        const p = spotify.paths();
        if (fs.existsSync(p.exe) && spotify.isPatched(p)) {
            const running = await spotify.isRunning();
            await spotify.quit();
            const r = await spicetify.restore();
            done.push(r.code === 0 ? "spotify restored" : `restore: ${r.out}`);
            if (running) spotify.start(p);
        }
    } catch (e) { done.push(`restore: ${e.message}`); }
    try { fs.rmSync(statePath(ctx), { force: true }); } catch { }
    return done.join("; ");
}

module.exports = { install, repair, uninstall, status, source, refreshSource, versionOf, newer, loadState };
