// install() and repair() against a fake Spotify, Spicetify and helper, in a temp folder.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const flow = require("../core/flow");
const { withPresetKey, lastLine } = require("../core/spicetify");
const { taskXml } = require("../core/helper");

const SRC = 'console.log("Spicetify"); const VERSION = "0.2.0";';

function world({ store = false, installed = true, prefs = true, running = false, uptime = 30, patched = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lyusic-flow-"));
    const p = { exe: path.join(root, "Spotify.exe"), apps: path.join(root, "Apps"), prefs: path.join(root, "prefs") };
    const resourcesDir = path.join(root, "res");
    fs.mkdirSync(resourcesDir);
    fs.writeFileSync(path.join(resourcesDir, "lyusic.js"), SRC);
    const s = { store, running, uptime, calls: [] };
    const placeSpotify = () => { fs.writeFileSync(p.exe, ""); fs.mkdirSync(p.apps, { recursive: true }); };
    if (installed) placeSpotify();
    if (prefs) fs.writeFileSync(p.prefs, "");
    const writePatch = text => {
        fs.mkdirSync(path.join(p.apps, "xpui", "extensions"), { recursive: true });
        fs.writeFileSync(path.join(p.apps, "xpui", "index.html"), '<script src="extensions/lyusic.js">');
        fs.writeFileSync(path.join(p.apps, "xpui", "extensions", "lyusic.js"), text);
    };
    if (patched) writePatch(withPresetKey(SRC, "gsk_old"));
    const spotify = {
        paths: () => p,
        isPatched: () => fs.existsSync(path.join(p.apps, "xpui", "index.html")),
        storeVersion: async () => (s.store ? "1.2.3.4" : null),
        isRunning: async () => s.running,
        uptimeSeconds: async () => (s.running ? s.uptime : null),
        quit: async () => { s.calls.push("quit"); s.running = false; },
        start: () => { s.calls.push("start"); s.running = true; },
        installDesktop: async () => { s.calls.push("installDesktop"); placeSpotify(); },
        ensureFirstRun: async () => { s.calls.push("firstRun"); fs.writeFileSync(p.prefs, ""); },
        removeStore: async () => { s.calls.push("removeStore"); s.store = false; },
    };
    const spicetify = { patch: async (src, key) => { s.calls.push(`patch:${key}`); writePatch(withPresetKey(src, key)); }, restore: async () => { s.calls.push("restore"); fs.rmSync(path.join(p.apps, "xpui"), { recursive: true, force: true }); return { code: 0, out: "" }; } };
    const helper = { register: async () => { s.calls.push("register"); if (s.refuseRepair) throw new Error("Access is denied."); return "task"; }, unregister: async () => { s.calls.push("unregister"); } };
    const ctx = { resourcesDir, stateDir: path.join(root, "state"), exePath: "C:\\Lyusic\\Lyusic.exe",
        platform: "win32", spotify, spicetify, helper, fetch: async () => ({ ok: false }) };
    return { ctx, s, p };
}

test("Microsoft Store Spotify: Install moves it to the spotify.com app, then patches, repairs, opens", async () => {
    const { ctx, s } = world({ store: true, installed: false, prefs: false });
    assert.deepEqual(await flow.install(ctx, { key: "gsk_a" }), { done: true, repair: "task" });
    assert.deepEqual(s.calls, ["removeStore", "installDesktop", "firstRun", "quit", "patch:gsk_a", "register", "start"]);
});

test("Spotify from spotify.com: patches with the key and keeps the key for next time", async () => {
    const { ctx, s } = world({ running: true });
    assert.deepEqual(await flow.install(ctx, { key: " gsk_b " }), { done: true, repair: "task" });
    assert.deepEqual(s.calls, ["firstRun", "quit", "patch:gsk_b", "register", "start"]);
    s.calls.length = 0;
    await flow.install(ctx, { key: "" }); // "Install again" with the field left empty keeps the key
    assert.ok(s.calls.includes("patch:gsk_b"));
});

test("status reports the Store version and a saved key", async () => {
    const { ctx } = world({ store: true });
    const st = await flow.status(ctx);
    assert.equal(st.store, true);
    assert.equal(st.hasKey, false);
    assert.equal(st.version, "0.2.0");
});

test("repair: nothing to do when Lyusic is in place", async () => {
    const { ctx, s } = world();
    await flow.install(ctx, { key: "gsk_c" });
    s.calls.length = 0;
    assert.equal(await flow.repair(ctx), "ok");
    assert.deepEqual(s.calls, []);
});

test("repair: after a Spotify update, patches quietly while Spotify is closed", async () => {
    const { ctx, s, p } = world();
    await flow.install(ctx, { key: "gsk_d" });
    fs.rmSync(path.join(p.apps, "xpui"), { recursive: true }); // what a Spotify update does
    s.running = false; s.calls.length = 0;
    assert.equal(await flow.repair(ctx), "repaired");
    assert.deepEqual(s.calls, ["patch:gsk_d"], "no restart when Spotify is closed");
});

test("repair: a Spotify that just started is restarted once; one in use is left alone", async () => {
    const { ctx, s, p } = world();
    await flow.install(ctx, { key: "gsk_e" });
    fs.rmSync(path.join(p.apps, "xpui"), { recursive: true });
    s.running = true; s.uptime = 20 * 60; s.calls.length = 0;
    assert.equal(await flow.repair(ctx), "waiting for Spotify to close");
    assert.deepEqual(s.calls, []);
    s.uptime = 40;
    assert.equal(await flow.repair(ctx), "repaired");
    assert.deepEqual(s.calls, ["quit", "patch:gsk_e", "start"]);
});

test("repair: a new release goes into a Spotify in use at once, with no restart; Lyusic there loads it", async () => {
    const { ctx, s } = world();
    await flow.install(ctx, { key: "gsk_g" });
    const next = 'console.log("Spicetify"); const VERSION = "0.9.0";';
    ctx.fetch = async () => ({ ok: true, text: async () => next });
    await flow.refreshSource(ctx, true);
    s.running = true; s.uptime = 3 * 60 * 60; s.calls.length = 0;
    assert.equal(await flow.repair(ctx), "updated");
    assert.deepEqual(s.calls, ["patch:gsk_g"], "Spotify is neither quit nor started");
});

test("repair: does nothing before Lyusic was installed", async () => {
    const { ctx, s } = world();
    assert.equal(await flow.repair(ctx), "not installed");
    assert.deepEqual(s.calls, []);
});

test("a newer lyusic.js from the latest release wins over the one inside the app", async () => {
    const { ctx } = world();
    const newer = 'console.log("Spicetify"); const VERSION = "0.3.0";';
    ctx.fetch = async () => ({ ok: true, text: async () => newer });
    await flow.refreshSource(ctx, true);
    assert.equal(flow.source(ctx), newer);
    ctx.fetch = async () => ({ ok: true, text: async () => "<html>rate limited</html>" });
    await flow.refreshSource(ctx, true);
    assert.equal(flow.source(ctx), newer, "a bad download never replaces a good file");
});

test("a new release is picked up at the next 5-minute check, not hours later; nothing is downloaded when there is none", async () => {
    const { ctx } = world();
    let latest = "0.2.0", downloads = 0;
    const file = v => `console.log("Spicetify"); const VERSION = "${v}";`;
    // GitHub answers /releases/latest with a redirect to the newest tag: a tiny request.
    ctx.fetch = async (url, init) => {
        assert.ok(init?.signal instanceof AbortSignal, "every request has a time limit, so a silent GitHub cannot hang the repair");
        if (url.endsWith("/releases/latest")) {
            assert.equal(init?.redirect, "manual");
            return { status: 302, ok: false, headers: { get: h => (h === "location" ? `https://github.com/surfer05/lyusic/releases/tag/v${latest}` : null) } };
        }
        downloads++;
        return { ok: true, text: async () => file(latest) };
    };
    await flow.refreshSource(ctx);
    assert.equal(downloads, 0, "same version as the app's: nothing downloaded");
    await flow.refreshSource(ctx);
    assert.equal(downloads, 0, "and again 5 minutes later: still nothing");

    latest = "0.3.1"; // a release, a moment after the last check
    await flow.refreshSource(ctx);
    assert.equal(downloads, 1, "downloaded at once");
    assert.equal(flow.versionOf(flow.source(ctx)), "0.3.1");
    await flow.refreshSource(ctx);
    assert.equal(downloads, 1, "once");

    // GitHub answers something else (down, or a changed page): the old 6-hour download still works.
    ctx.fetch = async url => (url.endsWith("/releases/latest") ? { status: 500, ok: false, headers: { get: () => null } } : (downloads++, { ok: true, text: async () => file("0.3.2") }));
    await flow.refreshSource(ctx);
    assert.equal(downloads, 1, "checked recently: wait");
    fs.writeFileSync(path.join(ctx.stateDir, "state.json"), JSON.stringify({ ...flow.loadState(ctx), checkedAt: Date.now() - 7 * 3600e3 }));
    await flow.refreshSource(ctx);
    assert.equal(flow.versionOf(flow.source(ctx)), "0.3.2");
});

test("helpers: preset key, Spicetify's last line, task XML", () => {
    assert.equal(withPresetKey("X", " gsk_z "), 'window.LYUSIC_PRESET_KEY = "gsk_z";\nX');
    assert.equal(withPresetKey("X", ""), "X");
    assert.equal(lastLine("\x1b[32m success \x1b[0m Default config generated\nC:\\Users\\a\\AppData\\Roaming\\spicetify\r\n"), "C:\\Users\\a\\AppData\\Roaming\\spicetify");
    const xml = taskXml("C:\\Users\\a & b\\Lyusic.exe");
    assert.match(xml, /<Command>C:\\Users\\a &amp; b\\Lyusic.exe<\/Command>/);
    assert.match(xml, /<Interval>PT5M<\/Interval>/);
    assert.match(xml, /<Arguments>--repair<\/Arguments>/);
});

test("a refused repair task never fails the install: Lyusic is already in Spotify", async () => {
    const { ctx, s } = world();
    s.refuseRepair = true;
    const r = await flow.install(ctx, { key: "gsk_f" });
    assert.equal(r.done, true);
    assert.match(r.repair, /^failed: Access is denied/);
    assert.deepEqual(s.calls, ["firstRun", "quit", "patch:gsk_f", "register", "start"]);
    assert.equal(flow.loadState(ctx).key, "gsk_f");
});

test("uninstall: removes the repair, puts Spotify back, reopens it only if it was open", async () => {
    const { ctx, s, p } = world();
    await flow.install(ctx, { key: "gsk_u" });
    s.running = true; s.calls.length = 0;
    assert.match(await flow.uninstall(ctx), /repair removed; spotify restored/);
    assert.deepEqual(s.calls, ["unregister", "quit", "restore", "start"]);
    assert.equal(fs.existsSync(path.join(p.apps, "xpui", "index.html")), false);
    assert.equal(await flow.repair(ctx), "not installed", "no repair after uninstall");

    s.running = false; s.calls.length = 0;
    await flow.uninstall(ctx); // nothing patched any more: only the repair is (re)removed
    assert.deepEqual(s.calls, ["unregister"]);
});
