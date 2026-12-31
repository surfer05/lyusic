// Runs the real lyusic.js in jsdom on a stand-in for Spotify (a mocked Spicetify, Groq, LRCLIB and
// Netease) and checks the Lyusic page: the play-bar button, the lines and their translations,
// following the song, seeking, song changes, songs with no lyrics, settings and problems.
// Every lyric line here is invented for the test.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const SRC = fs.readFileSync(path.join(__dirname, "..", "lyusic.js"), "utf8");
const wait = ms => new Promise(r => setTimeout(r, ms));
// Values made inside the page are compared as JSON (they come from another realm).
const same = (actual, expected, msg) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), msg);
// Every page is closed at the end even when a test fails, so its timers cannot keep Node running.
const pages = [];
test.after(() => pages.forEach(w => w.close()));

// The page's mocks. `__t` is how the tests drive it and read what happened.
const MOCKS = `
const t = window.__t = { pos: 0, seeks: [], songListeners: [], history: [], buttons: [], scrolls: [], groq: [], notes: [], modal: null, groqStatus: 200 };
Element.prototype.scrollTo = function (o) { t.scrolls.push({ top: o.top, behavior: o.behavior }); };
const TRACKS = {
    A: { uri: "spotify:track:aaa", name: "Raat Ki Baat", artists: [{ name: "Test Singer" }], album: { name: "Night Songs" }, duration: { milliseconds: 200000 } },
    B: { uri: "spotify:track:bbb", name: "Bee Song", artists: [{ name: "Bee Singer" }], album: { name: "Bee Album" }, duration: { milliseconds: 180000 } },
    C: { uri: "spotify:track:ccc", name: "Silent Song", artists: [{ name: "Nobody" }], album: { name: "None" }, duration: { milliseconds: 150000 } },
    D: { uri: "spotify:episode:ddd", name: "A Podcast", artists: [{ name: "Host" }] },
};
const SPOTIFY_A = { lyrics: { syncType: "LINE_SYNCED", language: "ur", lines: [
    { startTimeMs: "1000", words: "پہلی لائن یہاں" }, { startTimeMs: "4000", words: "doosri line yahan" },
    { startTimeMs: "7000", words: "♪" }, { startTimeMs: "9000", words: "teesri line yahan" }, { startTimeMs: "12000", words: "I love you" } ] } };
t.play = key => { Spicetify.Player.data = { item: TRACKS[key] }; t.songListeners.forEach(f => f()); };

const realFetch = window.fetch;
window.fetch = async (url, init) => {
    url = String(url);
    if (url.includes("api.groq.com")) {
        const sent = JSON.parse(JSON.parse(init.body).messages[1].content).lines;
        t.groq.push(sent.map(l => l.text));
        if (t.groqStatus !== 200) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: t.groqStatus });
        const lines = sent.map(({ i, text }) => text === "I love you" ? { i, roman: "", en: "I love you" } : { i, roman: "roman " + text, en: "english " + text });
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines }) } }] }), { status: 200 });
    }
    if (url.startsWith("https://lrclib.net/api/get?") && url.includes("Bee+Song")) {
        return new Response(JSON.stringify({ trackName: "Bee Song", artistName: "Bee Singer", duration: 180,
            syncedLyrics: "[00:02.00]bee ki pehli line\\n[00:05.00]bee ki doosri line" }), { status: 200 });
    }
    if (url.startsWith("https://lrclib.net/api/search?")) return new Response("[]", { status: 200 });
    if (url.startsWith("https://lrclib.net/")) return new Response("{}", { status: 404 });
    // Lyusic's own file in Spotify, as the Lyusic app last wrote it (t.onDisk: what a new release put there).
    if (url.startsWith("extensions/lyusic.js")) return t.onDisk ? new Response(t.onDisk, { status: 200 }) : new Response("", { status: 404 });
    return realFetch(url, init);
};

window.Spicetify = {
    Player: {
        data: { item: TRACKS.A },
        addEventListener: (type, f) => { if (type === "songchange") t.songListeners.push(f); },
        removeEventListener: (type, f) => { if (type === "songchange") t.songListeners = t.songListeners.filter(g => g !== f); },
        getProgress: () => t.pos,
        getDuration: () => 200000,
        seek: ms => t.seeks.push(ms),
    },
    Platform: { version: "1.2.3", History: { listen: f => { t.history.push(f); return () => { t.history = t.history.filter(g => g !== f); }; } } },
    CosmosAsync: {
        get: async url => {
            if (url.includes("color-lyrics/v2/track/aaa")) return SPOTIFY_A;
            if (url.includes("color-lyrics")) throw new Error("404 no lyrics");
            if (url.startsWith("https://music.163.com/api/search/get")) return { result: { songs: [] } };
            throw new Error("unexpected " + url);
        },
    },
    PopupModal: { display: o => { t.modal = o.content; document.body.appendChild(o.content); }, hide: () => { t.modal?.remove(); t.modal = null; } },
    showNotification: (msg, isError) => t.notes.push({ msg, isError: !!isError }),
};
// Spotify's play bar (its lyrics button inside a tooltip wrapper) arrives late, as React draws it;
// so does Spicetify's profile menu.
t.drawPlaybar = () => {
    document.getElementById("playbar").innerHTML = '<div class="row"><button id="queue">Q</button>'
        + '<span class="tip"><button id="spotify-lyrics-button" data-testid="lyrics-button" data-active="' + !!t.spotifyLyrics + '">M</button></span><button id="volume">V</button></div>';
};
// Spotify's lyrics button, as Spotify's code has it: shows its lyrics (going to /lyrics) or closes them
// (going back), and says which in data-active. t.navLater: the going happens a moment later.
document.addEventListener("click", e => {
    const mic = e.target.closest?.('[data-testid="lyrics-button"]');
    if (!mic) return;
    t.spotifyLyrics = mic.dataset.active !== "true";
    mic.dataset.active = String(t.spotifyLyrics);
    const go = () => t.history.forEach(f => f({ pathname: t.spotifyLyrics ? "/lyrics" : "/" }));
    if (t.navLater) setTimeout(go, 50); else go();
});
setTimeout(() => {
    t.drawPlaybar();
    Spicetify.Menu = { Item: class { constructor(name, on, click) { this.name = name; this.click = click; } register() { t.menu = this; } deregister() { if (t.menu === this) t.menu = null; } } };
}, 300);`;

async function boot({ key = "gsk_test" } = {}) {
    const errors = [];
    const dom = new JSDOM(`<!doctype html><meta charset="utf-8"><body>
        <div id="spotify-lyrics"><div class="line">پہلی لائن یہاں</div><div class="line">doosri line yahan</div></div>
        <main class="main-view-container"></main>
        <footer id="playbar"></footer>
        <script>localStorage.clear(); ${key ? `localStorage.setItem("lyusic:key", ${JSON.stringify(key)});` : ""}</script>
        <script>${MOCKS}</script><script>${SRC}</script></body>`, {
        url: "https://xpui.app.spotify.com/",
        runScripts: "dangerously",
        pretendToBeVisual: true,
        beforeParse(window) {
            window.Response = Response;
            window.addEventListener("error", e => errors.push(e.message));
            window.addEventListener("unhandledrejection", e => errors.push(String(e.reason)));
        },
    });
    pages.push(dom.window);
    await wait(1500);
    const { document } = dom.window;
    const t = dom.window.__t;
    const q = sel => document.querySelector(sel);
    const lines = () => [...document.querySelectorAll(".lyusic-line")];
    const keydown = init => document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, ...init }));
    const button = () => q(".lyusic-button");
    return { dom, document, t, q, lines, keydown, errors, button, view: () => q(".lyusic-view") };
}

test("the Lyusic page: button, lines, translations, following the song, seeking", async () => {
    const { dom, document, t, q, lines, errors, view, button } = await boot();

    // Before it is opened: one button, just before Spotify's lyrics button (outside its wrapper),
    // no page, no translating.
    assert.equal(document.querySelectorAll(".lyusic-button").length, 1);
    assert.equal(button().nextElementSibling, q(".tip"), "right before Spotify's lyrics button");
    assert.equal(button().parentElement, q("#playbar .row"));
    assert.equal(button().getAttribute("aria-label"), "Lyusic lyrics");
    assert.ok(button().innerHTML.includes("<svg"));
    assert.ok(!button().classList.contains("lyusic-on"));
    assert.ok(!view() || view().hidden, "page not shown");
    assert.equal(t.groq.length, 0, "nothing translated before the page is opened");
    assert.equal(t.menu?.name, "Lyusic settings");

    // Open it with the button.
    button().click();
    await wait(300);
    assert.equal(view().hidden, false);
    assert.ok(button().classList.contains("lyusic-on"));
    assert.equal(button().getAttribute("aria-pressed"), "true");
    assert.equal(q(".lyusic-title").textContent, "Raat Ki Baat");
    assert.equal(q(".lyusic-sub").textContent, "Test Singer · Lyrics from Spotify");
    assert.equal(lines().length, 5, "four lines and one pause");
    assert.equal(lines()[2].textContent, "♪");
    assert.ok(lines()[0].classList.contains("lyusic-rtl"), "Urdu line is right-aligned");
    assert.ok(!lines()[1].classList.contains("lyusic-rtl"));

    // One Groq request with the four lines with words; each line gets its translation.
    same(t.groq, [["پہلی لائن یہاں", "doosri line yahan", "teesri line yahan", "I love you"]]);
    const under = el => [el.querySelector(".lyusic-roman")?.textContent, el.querySelector(".lyusic-en")?.textContent];
    same(under(lines()[0]), ["roman پہلی لائن یہاں", "english پہلی لائن یہاں"]);
    same(under(lines()[1]), ["", "english doosri line yahan"], "no Latin-letters line for a line already in Latin letters");
    same(under(lines()[4]), ["", ""], "an English line gets nothing under it");
    assert.equal(q(".lyusic-status").textContent, "");

    // Following the song: one highlighted line, glided to; a long jump jumps.
    const currentIndex = () => lines().findIndex(l => l.classList.contains("lyusic-current"));
    assert.equal(currentIndex(), -1, "nothing sung yet at 0:00");
    t.pos = 4500;
    await wait(100);
    assert.equal(currentIndex(), 1);
    assert.equal(lines().filter(l => l.classList.contains("lyusic-current")).length, 1);
    assert.equal(t.scrolls.at(-1).behavior, "smooth");
    t.pos = 7200;
    await wait(100);
    assert.equal(currentIndex(), 2, "the pause is highlighted during the break");
    t.pos = 1000;
    await wait(100);
    t.pos = 12500;
    await wait(100);
    assert.equal(currentIndex(), 4);
    assert.equal(t.scrolls.at(-1).behavior, "auto", "a jump of four lines jumps");

    // Clicking a line plays from it.
    lines()[3].click();
    same(t.seeks, [9000]);

    // Scrolling by hand: the page stops following for 4 seconds, then glides back.
    const before = t.scrolls.length;
    q(".lyusic-scroller").dispatchEvent(new dom.window.Event("wheel"));
    t.pos = 4500;
    await wait(200);
    assert.equal(currentIndex(), 1, "still highlights");
    assert.equal(t.scrolls.length, before, "but does not scroll while the listener scrolls");
    await wait(4100);
    assert.equal(t.scrolls.length, before + 1, "then glides back once");
    assert.equal(t.scrolls.at(-1).behavior, "smooth");

    assert.deepEqual(errors, []);
    assert.ok(!t.notes.some(n => n.isError), "no error pop-ups: " + JSON.stringify(t.notes));
    dom.window.close();
});

test("song changes: other sources, no lyrics, podcasts, cached translations; Spotify's own screen untouched", async () => {
    const { dom, document, t, q, lines, errors } = await boot();
    q(".lyusic-button").click();
    await wait(300);
    assert.equal(t.groq.length, 1);

    // Spotify has none: LRCLIB's.
    t.play("B");
    await wait(300);
    assert.equal(q(".lyusic-title").textContent, "Bee Song");
    assert.equal(q(".lyusic-sub").textContent, "Bee Singer · Lyrics from LRCLIB");
    same(lines().map(l => l.querySelector(".lyusic-words").textContent), ["bee ki pehli line", "bee ki doosri line"]);
    assert.equal(t.groq.length, 2);
    assert.equal(lines()[0].querySelector(".lyusic-en").textContent, "english bee ki pehli line");

    // Nobody has any.
    t.play("C");
    await wait(300);
    assert.equal(q(".lyusic-message").textContent, "No lyrics found for this song.");
    assert.equal(q(".lyusic-message").hidden, false);
    assert.equal(lines().length, 0);
    assert.equal(q(".lyusic-status").textContent, "");
    assert.equal(t.groq.length, 2, "nothing to translate");

    // Not a song.
    t.play("D");
    await wait(100);
    assert.equal(q(".lyusic-message").textContent, "Lyusic shows lyrics for songs.");

    // Back to the first song: its translation comes from the cache, not Groq.
    t.play("A");
    await wait(300);
    assert.equal(q(".lyusic-message").hidden, true);
    assert.equal(lines().length, 5);
    assert.equal(lines()[0].querySelector(".lyusic-en").textContent, "english پہلی لائن یہاں");
    assert.equal(t.groq.length, 2, "replayed song costs nothing");

    // Lyusic no longer touches Spotify's own lyrics screen.
    assert.equal(document.querySelector("#spotify-lyrics .lyusic-tr, #spotify-lyrics [class^=lyusic]"), null);
    assert.equal(document.getElementById("spotify-lyrics").children.length, 2);

    assert.deepEqual(errors, []);
    assert.ok(!t.notes.some(n => n.isError));
    dom.window.close();
});

test("closing and opening: Esc, the shortcut, going elsewhere in Spotify; settings from the page", async () => {
    const { dom, t, q, lines, keydown, errors, view } = await boot();
    keydown({ code: "KeyL", key: "L", metaKey: true, shiftKey: true });
    await wait(300);
    assert.equal(view().hidden, false, "Cmd+Shift+L opens");
    keydown({ key: "Escape" });
    assert.equal(view().hidden, true, "Esc closes");
    assert.ok(!q(".lyusic-button").classList.contains("lyusic-on"));
    keydown({ code: "KeyL", key: "L", ctrlKey: true, shiftKey: true });
    assert.equal(view().hidden, false, "Ctrl+Shift+L opens");
    t.history.forEach(f => f({ pathname: "/search" }));
    assert.equal(view().hidden, true, "going elsewhere in Spotify closes it");
    // Spotify's search drops its results down over the middle area, under the page: starting a
    // search closes it, before any navigation.
    keydown({ code: "KeyL", key: "L", ctrlKey: true, shiftKey: true });
    const search = dom.window.document.createElement("input");
    search.setAttribute("data-top-bar-search", "true");
    dom.window.document.body.appendChild(search);
    search.focus();
    assert.equal(view().hidden, true, "clicking into Spotify's search closes it");
    search.blur();

    // Settings from the gear: turning English off hides the English lines.
    q(".lyusic-button").click();
    await wait(300);
    q('.lyusic-view [name="settings"]').click();
    assert.ok(t.modal, "settings opened");
    assert.equal(t.modal.querySelector('[name="key"]').value, "gsk_test");
    keydown({ key: "Escape" });
    assert.equal(view().hidden, false, "Esc with settings open leaves the page alone");
    t.modal.querySelector('[name="en"]').checked = false;
    t.modal.querySelector('[name="save"]').click();
    assert.equal(lines()[1].querySelector(".lyusic-en").textContent, "");
    assert.equal(lines()[0].querySelector(".lyusic-roman").textContent, "roman پہلی لائن یہاں");
    q('.lyusic-view [name="close"]').click();
    assert.equal(view().hidden, true, "the ✕ closes");

    assert.deepEqual(errors, []);
    dom.window.close();
});

test("the button comes back when Spotify redraws its play bar, and floats when there is none", async () => {
    const { dom, document, t, q, button, errors } = await boot();
    const original = button();
    t.drawPlaybar(); // React replaces the whole row
    await wait(0); // before the next paint: nobody sees the row without it
    assert.equal(original.isConnected, true, "put back at once");
    assert.equal(document.querySelectorAll(".lyusic-button").length, 1);
    assert.equal(button(), original, "the same button, put back");
    assert.equal(button().nextElementSibling, q(".tip"), "back before Spotify's lyrics button");
    assert.ok(!button().classList.contains("lyusic-floating"));

    // A Spotify without that button: Lyusic's floats above the play bar, and still opens the page.
    document.getElementById("playbar").innerHTML = "";
    await wait(0);
    assert.equal(document.querySelectorAll(".lyusic-button").length, 1);
    assert.ok(button().classList.contains("lyusic-floating"));
    assert.equal(button().parentElement, document.body);
    button().click();
    await wait(300);
    assert.equal(q(".lyusic-view").hidden, false);

    // Spotify's button returns: so does the button's place.
    t.drawPlaybar();
    await wait(0);
    assert.equal(button().nextElementSibling, q(".tip"));
    assert.ok(!button().classList.contains("lyusic-floating"));
    assert.ok(button().classList.contains("lyusic-on"), "still shows the page is open");
    assert.deepEqual(errors, []);
    dom.window.close();
});

test("the page covers only Spotify's middle area and follows its size; Spotify's own lyrics button closes it", async () => {
    const { dom, document, q, view, button, errors } = await boot();
    const W = dom.window.innerWidth, H = dom.window.innerHeight;
    const main = q(".main-view-container");
    let rect = { left: 280, top: 64, right: W - 300, bottom: H - 90 };
    main.getBoundingClientRect = () => ({ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top });
    const place = () => ["left", "top", "right", "bottom"].map(k => view().style[k]).join(" ");

    button().click();
    await wait(100);
    assert.equal(place(), "280px 64px 300px 90px", "over the middle area, sidebars left visible");

    // Spotify's right panel closes, or a sidebar is dragged: the page follows.
    rect = { ...rect, right: W - 8 };
    await wait(100);
    assert.equal(place(), "280px 64px 8px 90px");

    // Spotify's lyrics button (it opens Spotify's own lyrics panel) closes Lyusic's page.
    q("#spotify-lyrics-button").click();
    assert.equal(view().hidden, true);
    assert.ok(!button().classList.contains("lyusic-on"));

    // No such area (some other Spotify): between the bars, full width, as before.
    main.remove();
    button().click();
    await wait(100);
    assert.equal(view().style.left, "0px");
    assert.equal(view().style.right, "0px");
    assert.equal(view().hidden, false);
    assert.deepEqual(errors, []);
    dom.window.close();
});

test("one lyrics view at a time: opening Lyusic closes Spotify's own lyrics, and stays open", async () => {
    for (const navLater of [false, true]) {
        const { dom, t, q, view, button, errors } = await boot();
        t.navLater = navLater;
        q("#spotify-lyrics-button").click(); // the person opens Spotify's lyrics
        await wait(100);
        assert.equal(t.spotifyLyrics, true);

        button().click(); // then Lyusic's
        await wait(300);
        assert.equal(t.spotifyLyrics, false, "Spotify's lyrics closed");
        assert.equal(q("#spotify-lyrics-button").dataset.active, "false");
        assert.equal(view().hidden, false, "Lyusic's page stays open though Spotify went back");
        assert.ok(button().classList.contains("lyusic-on"));

        // And the other way still: the person clicks Spotify's lyrics button.
        q("#spotify-lyrics-button").click();
        await wait(100);
        assert.equal(view().hidden, true);
        assert.equal(t.spotifyLyrics, true);
        // Spotify's lyrics not showing: opening Lyusic leaves Spotify's button alone.
        q("#spotify-lyrics-button").click();
        await wait(100);
        t.clicks = 0;
        q("#spotify-lyrics-button").addEventListener("click", () => t.clicks++);
        button().click();
        await wait(100);
        assert.equal(t.clicks, 0);
        assert.equal(view().hidden, false);
        assert.deepEqual(errors, []);
        dom.window.close();
    }
});

test("problems are said quietly in the page: no key, a wrong key", async () => {
    {
        const { dom, t, q, errors } = await boot({ key: "" });
        q(".lyusic-button").click();
        await wait(300);
        assert.ok(t.modal, "settings open to ask for a key");
        assert.equal(q(".lyusic-status").textContent, "Add your Groq key in Lyusic settings (⚙) to see translations.");
        assert.equal(t.groq.length, 0);
        assert.deepEqual(errors, []);
        dom.window.close();
    }
    {
        const { dom, t, q, errors } = await boot();
        t.groqStatus = 401;
        q(".lyusic-button").click();
        await wait(300);
        assert.equal(q(".lyusic-status").textContent, "Groq did not accept the key. Check it in Lyusic settings (⚙).");
        assert.ok(q(".lyusic-status").classList.contains("lyusic-problem"));
        assert.equal(t.groq.length, 1, "a wrong key is not retried");
        assert.ok(!t.notes.some(n => n.isError), "no pop-up");
        assert.deepEqual(errors, []);
        dom.window.close();
    }
});

// The Lyusic app writes the key in front of lyusic.js as LYUSIC_PRESET_KEY.
test("a key from the Lyusic app reaches Spotify, once per new key", async () => {
    const stub = `window.Spicetify = { Player: { data: null, addEventListener() {}, getProgress: () => 0 }, Platform: {}, CosmosAsync: {},
        PopupModal: { display() {}, hide() {} }, showNotification() {} };`;
    // `stored`: what Spotify already had in localStorage before this start.
    async function startWith(preset, stored) {
        const before = Object.entries(stored).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("");
        const dom = new JSDOM(`<!doctype html><body><script>localStorage.clear();${before}${stub}</script>`
            + `<script>window.LYUSIC_PRESET_KEY = ${JSON.stringify(preset)};</script><script>${SRC}</script></body>`,
            { url: "https://xpui.app.spotify.com/", runScripts: "dangerously" });
        await wait(500);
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

test("a new release reaches a running Spotify: at the next song Lyusic loads it and hands over, page and all", async () => {
    const { dom, document, t, q, errors, view } = await boot();
    q(".lyusic-button").click();
    await wait(300);
    assert.equal(view().hidden, false);

    // Nothing new on disk: a song change loads nothing.
    t.play("B");
    await wait(100);
    assert.equal(document.querySelectorAll('script[src^="extensions/lyusic.js"]').length, 0);

    // The Lyusic app wrote a newer file: the next song change loads it, once.
    const NEXT = SRC.replace(/const VERSION = "[0-9.]+";/, 'const VERSION = "99.0.0";');
    t.onDisk = NEXT;
    t.play("A");
    await wait(100);
    t.play("B");
    await wait(100);
    const loads = [...document.querySelectorAll('script[src^="extensions/lyusic.js"]')];
    assert.equal(loads.length, 1, "loaded once");
    assert.equal(loads[0].getAttribute("src"), "extensions/lyusic.js?v=99.0.0", "a new address, so not the old file from cache");

    // What that script tag does in Spotify: the new version starts and the old one steps aside.
    dom.window.eval(NEXT);
    await wait(500);
    assert.equal(document.querySelectorAll(".lyusic-button").length, 1, "one button");
    assert.equal(document.querySelectorAll(".lyusic-view").length, 1, "one page");
    assert.equal(document.querySelectorAll("#lyusic-style").length, 1, "one style sheet");
    assert.equal(t.songListeners.length, 1, "only the new version follows songs");
    assert.equal(t.history.length, 1, "only the new version listens to navigation");
    assert.ok(t.menu, "the profile-menu entry is there, once");
    assert.equal(view().hidden, false, "the page was open, so it stays open");
    assert.ok(q(".lyusic-button").classList.contains("lyusic-on"));

    // The new version works: it follows the next song, and the shortcut still toggles one page.
    t.play("A");
    await wait(300);
    assert.equal(q(".lyusic-title").textContent, "Raat Ki Baat");
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    assert.equal(view().hidden, true);
    assert.deepEqual(errors, []);
});
