// Runs the real lyusic.js on test/dom.html (a Spotify-like page with mocked Spicetify and Groq)
// in jsdom, and checks what it put on the page.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

test("lyusic.js on a Spotify-like page", async () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lyusic.js"), "utf8");
    const html = fs.readFileSync(path.join(__dirname, "dom.html"), "utf8")
        .replace('<script src="../lyusic.js"></script>', () => `<script>${src}</script>`);
    const errors = [];
    const dom = new JSDOM(html, {
        url: "https://xpui.app.spotify.com/",
        runScripts: "dangerously",
        pretendToBeVisual: true,
        beforeParse(window) {
            window.Response = Response;
            window.addEventListener("error", e => errors.push(e.message));
        },
    });
    const { document } = dom.window;
    await new Promise(r => setTimeout(r, 5500));

    assert.deepEqual(errors, [], "no script errors");
    const log = JSON.parse(document.body.dataset.log);
    const boxes = [...document.querySelectorAll(".lyusic-tr")];
    const texts = boxes.map(b => b.textContent);

    // One lyrics request, to Spotify's lyrics endpoint for this track.
    const lyricsCalls = log.filter(e => e.lyricsUrl);
    assert.equal(lyricsCalls.length, 1);
    assert.match(lyricsCalls[0].lyricsUrl, /color-lyrics\/v2\/track\/abc123/);
    // One Groq call for the whole song, with the key, all 5 lines, the right model.
    assert.deepEqual(log.filter(e => e.model), [{ model: "openai/gpt-oss-120b", lines: 5, auth: "Bearer gsk_test" }]);
    // The menu entry arrived late and still got registered; no error was shown.
    assert.ok(log.some(e => e.menu === "Lyusic"), "menu entry registered: " + JSON.stringify(log));
    assert.ok(!log.some(e => e.isError), "no error notifications: " + JSON.stringify(log));

    // Line 0 (plain text), line 1 (word spans), line 3 (rendered later) are decorated.
    // Line 2's element was reused for other text, so its box is gone. The English line gets none.
    assert.equal(boxes.length, 3, "three decorated lines: " + JSON.stringify(texts));
    assert.ok(texts.includes("roman 0english 0"));
    assert.ok(texts.includes("roman 1english 1"));
    assert.ok(texts.includes("roman 3english 3"));
    assert.equal(document.getElementById("late").querySelector(".lyusic-tr").textContent, "roman 3english 3");
    assert.equal(document.getElementById("reused").querySelector(".lyusic-tr"), null, "stale line removed");
    assert.equal(document.getElementById("title").querySelector(".lyusic-tr"), null, "song title untouched");
    // Urdu is right-to-left, so the Latin lines are right-aligned under it.
    assert.ok(boxes.every(b => b.style.textAlign === "right"));
    // The two lines inside each box: the Latin-letters line, then the English one.
    assert.deepEqual([...boxes[0].children].map(c => c.className), ["lyusic-roman", "lyusic-en"]);

    // Cmd+Shift+L opens settings with both lines ticked by default.
    assert.ok(!log.some(e => e.modal), "settings not opened when a key is saved");
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { code: "KeyL", metaKey: true, shiftKey: true }));
    const modal = dom.window.__modal;
    assert.ok(modal, "settings opened by the shortcut");
    assert.equal(modal.querySelector('[name="roman"]').checked, true);
    assert.equal(modal.querySelector('[name="en"]').checked, true);
    assert.equal(modal.querySelector('[name="key"]').value, "gsk_test");

    // Every time the sung line moves on, Spotify throws away the line that just ended and the one
    // that starts, and draws both again as new elements (a line inside a wrapper). The translation
    // must already be on the new element when the browser paints, i.e. right after the DOM change
    // (before any timer), or the line shows without it and Spotify scrolls with the wrong height.
    const lineEl = boxes[0].parentElement;
    const lineText = lineEl.firstChild.data;
    const redrawn = document.createElement("div");
    redrawn.innerHTML = '<div class="text"></div>';
    redrawn.firstChild.textContent = lineText;
    lineEl.replaceWith(redrawn);
    await Promise.resolve(); // mutation observers have run; no timer has
    assert.equal(redrawn.querySelector(".lyusic-tr")?.textContent, "roman 0english 0",
        "translation on the redrawn line before the next frame");
    await new Promise(r => setTimeout(r, 400)); // and the full scan after it leaves it alone
    assert.equal(redrawn.querySelectorAll(".lyusic-tr").length, 1);
    assert.equal(redrawn.querySelector(".lyusic-tr").textContent, "roman 0english 0");
    dom.window.close();
});

// The Lyusic app writes the key in front of lyusic.js as LYUSIC_PRESET_KEY.
test("a key from the Lyusic app reaches Spotify, once per new key", async () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lyusic.js"), "utf8");
    const stub = `window.Spicetify = { Player: { data: null, addEventListener() {} }, Platform: {}, CosmosAsync: {},
        PopupModal: { display() {}, hide() {} }, showNotification() {} };`;
    // `stored`: what Spotify already had in localStorage before this start.
    async function startWith(preset, stored) {
        const before = Object.entries(stored).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("");
        const dom = new JSDOM(`<!doctype html><body><script>localStorage.clear();${before}${stub}</script>`
            + `<script>window.LYUSIC_PRESET_KEY = ${JSON.stringify(preset)};</script><script>${src}</script></body>`,
            { url: "https://xpui.app.spotify.com/", runScripts: "dangerously" });
        await new Promise(r => setTimeout(r, 500));
        const key = dom.window.localStorage.getItem("lyusic:key");
        dom.window.close();
        return key;
    }
    assert.equal(await startWith("gsk_from_app", {}), "gsk_from_app", "first start takes the key");
    assert.equal(await startWith("gsk_from_app", { "lyusic:key": "gsk_changed_in_spotify", "lyusic:preset-applied": "gsk_from_app" }),
        "gsk_changed_in_spotify", "the same key from the app does not undo a change made in Spotify");
    assert.equal(await startWith("gsk_new_in_app", { "lyusic:key": "gsk_changed_in_spotify", "lyusic:preset-applied": "gsk_from_app" }),
        "gsk_new_in_app", "a new key typed into the app wins");
});
