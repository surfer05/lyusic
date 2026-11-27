// The real window (ui/index.html + ui/app.js) with a fake backend in place of Electron.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ui = path.join(__dirname, "..", "ui");

async function open(status, installResult = { done: true, repair: "task" }) {
    const html = fs.readFileSync(path.join(ui, "index.html"), "utf8")
        .replace('<link rel="stylesheet" href="app.css">', "")
        .replace('<script src="app.js"></script>', "");
    const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://lyusic.local/" });
    const calls = [];
    let finish;
    dom.window.lyusic = {
        status: async () => status,
        install: opts => { calls.push(opts); return new Promise(r => { finish = () => r(installResult); }); },
        onStep: () => {},
        openExternal: () => {},
        openSpotify: () => {},
    };
    dom.window.eval(fs.readFileSync(path.join(ui, "app.js"), "utf8"));
    await new Promise(r => setTimeout(r, 20));
    const $ = id => dom.window.document.getElementById(id);
    const visible = () => [...dom.window.document.querySelectorAll(".screen")].filter(s => !s.hidden).map(s => s.id);
    return { dom, $, calls, visible, finish: async () => { finish(); await new Promise(r => setTimeout(r, 20)); } };
}

test("fresh: the key field is focused, Install is a submit button in the same form (so Enter submits)", async () => {
    const w = await open({ patched: false, hasKey: false, store: false });
    assert.deepEqual(w.visible(), ["setup"]);
    assert.equal(w.dom.window.document.activeElement, w.$("key"));
    assert.equal(w.$("install").type, "submit");
    assert.equal(w.$("install").form, w.$("key").form, "Enter in the field submits the form");
    assert.equal(w.$("install").textContent, "Install");
});

test("submitting with a pasted key installs with that key and shows the steps, then done", async () => {
    const w = await open({ patched: false, hasKey: false, store: false });
    w.$("key").value = "  gsk_pasted  ";
    w.$("form").requestSubmit(); // what Enter (or the button) does
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(JSON.parse(JSON.stringify(w.calls)), [{ key: "gsk_pasted" }]);
    assert.deepEqual(w.visible(), ["working"]);
    await w.finish();
    assert.deepEqual(w.visible(), ["done"]);
});

test("an empty field with no saved key does not install; it marks the field", async () => {
    const w = await open({ patched: false, hasKey: false, store: false });
    w.$("form").requestSubmit();
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(w.calls, []);
    assert.ok(w.$("key").classList.contains("invalid"));
});

test("already in Spotify: the button says Update and says what it does", async () => {
    const w = await open({ patched: true, hasKey: true, store: false });
    assert.equal(w.$("install").textContent, "Update");
    assert.match(w.$("action-note").textContent, /already in your Spotify/);
    assert.equal(w.$("key-saved").hidden, false);
    w.$("form").requestSubmit(); // empty field keeps the saved key
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(JSON.parse(JSON.stringify(w.calls)), [{ key: "" }]);
});

test("Microsoft Store Spotify: the note says what Install will do; no extra screen", async () => {
    const w = await open({ patched: false, hasKey: false, store: true });
    assert.deepEqual(w.visible(), ["setup"]);
    assert.equal(w.$("store-note").hidden, false);
});

test("an error shows its first line and the details", async () => {
    const w = await open({ patched: false, hasKey: true, store: false }, { error: "Spicetify could not run:\nboom" });
    w.$("form").requestSubmit();
    await w.finish();
    assert.deepEqual(w.visible(), ["error"]);
    assert.equal(w.$("error-message").textContent, "Spicetify could not run:");
    assert.equal(w.$("error-details").textContent, "boom");
});
