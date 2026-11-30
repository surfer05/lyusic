// Where lyrics come from: LRC parsing, Spotify's reply, matching a search result to the song, the
// LRCLIB and Netease lookups (with fake replies), and the order the sources are tried in.
// Every lyric line here is invented for the test.
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../lyusic.js");

const meta = { id: "t1", title: "Raat Ki Baat", artist: "Test Singer, Other Voice", album: "Night Songs", durationMs: 200_000 };

test("parseLrc: timed lines, sorted, in ms; stamp formats; several stamps on one line", () => {
    const r = L.parseLrc("[00:12.50]second line here\n[00:01.2]first line here\n[01:02:345]third line\n[00:30]chorus line\n[00:20.00][00:40.00]repeated line");
    assert.equal(r.synced, true);
    assert.deepEqual(r.lines, [
        { start: 1200, text: "first line here" },
        { start: 12500, text: "second line here" },
        { start: 20000, text: "repeated line" },
        { start: 30000, text: "chorus line" },
        { start: 40000, text: "repeated line" },
        { start: 62345, text: "third line" },
    ]);
});

test("parseLrc: tags, credits and word stamps go; pauses merge; offset shifts; no trailing pause", () => {
    const r = L.parseLrc([
        "[ar:Test Singer]", "[ti:Raat Ki Baat]", "[offset:+500]",
        "[00:00.00] 作词 : Someone", "[00:00.50] Composer: Someone Else",
        "[00:05.00]<00:05.00>dil <00:05.40>ki baat",
        "[00:08.00]", "[00:09.00]♪", "[00:10.00]agla line",
        "[00:15.00]", "",
    ].join("\n"));
    assert.equal(r.synced, true);
    assert.deepEqual(r.lines, [
        { start: 4500, text: "dil ki baat" },
        { start: 7500, text: "" },
        { start: 9500, text: "agla line" },
    ]);
});

test("parseLrc: plain text is unsynced, without pauses; one repeated stamp is not timing", () => {
    assert.deepEqual(L.parseLrc("pehli line\n\ndoosri line"), { synced: false, lines: [{ start: null, text: "pehli line" }, { start: null, text: "doosri line" }] });
    const same = L.parseLrc("[00:00.00]ek\n[00:00.00]do");
    assert.equal(same.synced, false);
    assert.deepEqual(same.lines.map(l => l.start), [null, null]);
    assert.deepEqual(L.parseLrc("").lines, []);
    assert.deepEqual(L.parseLrc("[00:01.00]♪\n[00:02.00]").lines, [], "only pauses is no lyrics");
});

test("fromSpotifyBody: synced and unsynced replies, ♪ lines, language; empty is null", () => {
    const synced = L.fromSpotifyBody({ lyrics: { syncType: "LINE_SYNCED", language: "hi", lines: [
        { startTimeMs: "1000", words: "pehli line" }, { startTimeMs: "4000", words: "♪" }, { startTimeMs: "5000", words: "" }, { startTimeMs: "6000", words: "doosri line" }] } });
    assert.deepEqual(synced, { source: "Spotify", synced: true, lang: "hi", lines: [
        { start: 1000, text: "pehli line" }, { start: 4000, text: "" }, { start: 6000, text: "doosri line" }] });
    const plain = L.fromSpotifyBody({ lyrics: { syncType: "UNSYNCED", lines: [{ startTimeMs: "0", words: "ek" }, { startTimeMs: "0", words: "do" }] } });
    assert.equal(plain.synced, false);
    assert.deepEqual(plain.lines.map(l => l.start), [null, null]);
    assert.equal(L.fromSpotifyBody(null), null);
    assert.equal(L.fromSpotifyBody({ lyrics: { lines: [] } }), null);
    assert.equal(L.fromSpotifyBody({ lyrics: { syncType: "LINE_SYNCED", lines: [{ startTimeMs: "0", words: "♪" }] } }), null);
});

test("titleKey / searchTitle: extras on Spotify titles do not stop a match", () => {
    assert.equal(L.titleKey('Raat Ki Baat (From "Some Film")'), L.titleKey("Raat Ki Baat"));
    assert.equal(L.titleKey("Raat Ki Baat - Remastered 2011"), L.titleKey("raat ki baat"));
    assert.equal(L.titleKey("Raat Ki Baat (feat. Someone)"), L.titleKey("Raat Ki Baat"));
    assert.equal(L.titleKey("Raat Ki Baat feat. Someone"), L.titleKey("Raat Ki Baat"));
    assert.equal(L.titleKey("Café"), L.titleKey("Cafe"));
    assert.notEqual(L.titleKey("Raat Ki Baat Nu"), L.titleKey("Raat Ki Baat"));
    assert.equal(L.titleKey("(Intro)"), "intro", "a title that is all brackets still has a key");
    assert.equal(L.searchTitle('Raat Ki Baat (From "Some Film") - Remastered'), "Raat Ki Baat");
    assert.equal(L.searchTitle("Raat Ki Baat (feat. Someone)"), "Raat Ki Baat");
});

test("sameSong: title, an artist in common, and length within 3 s", () => {
    const ok = { title: "Raat Ki Baat", artists: "Test Singer & Someone", durationMs: 201_500 };
    assert.equal(L.sameSong(ok, meta), true);
    assert.equal(L.sameSong({ ...ok, artists: ["Other Voice"] }, meta), true, "any shared artist");
    assert.equal(L.sameSong({ ...ok, artists: "Somebody Else" }, meta), false, "no shared artist");
    assert.equal(L.sameSong({ ...ok, durationMs: 204_000 }, meta), false, "4 s longer: another version");
    assert.equal(L.sameSong({ ...ok, durationMs: 0 }, meta), true, "length unknown");
    assert.equal(L.sameSong({ ...ok, title: "Raat Ki Baat Nu" }, meta), false, "another song");
    assert.equal(L.sameSong(null, meta), false);
});

/** A fake getJson: answers by URL prefix, records every URL asked for. */
function fakeGet(routes) {
    const asked = [];
    const get = async url => {
        asked.push(url);
        for (const [prefix, answer] of Object.entries(routes)) {
            if (url.startsWith(prefix)) return typeof answer === "function" ? answer(url) : answer;
        }
        return null;
    };
    return { get, asked };
}
const lrcRow = (over = {}) => ({ trackName: "Raat Ki Baat", artistName: "Test Singer", albumName: "Night Songs", duration: 200,
    instrumental: false, plainLyrics: "ek line\ndo line", syncedLyrics: "[00:01.00]ek line\n[00:03.00]do line", ...over });

test("fromLrclib: the exact lookup first, with title, first artist, album and length in seconds", async () => {
    const { get, asked } = fakeGet({ "https://lrclib.net/api/get?": lrcRow() });
    const got = await L.fromLrclib(meta, get);
    assert.deepEqual(got, { source: "LRCLIB", synced: true, lines: [{ start: 1000, text: "ek line" }, { start: 3000, text: "do line" }] });
    assert.equal(asked.length, 1);
    const q = new URL(asked[0]).searchParams;
    assert.deepEqual([q.get("track_name"), q.get("artist_name"), q.get("album_name"), q.get("duration")], ["Raat Ki Baat", "Test Singer", "Night Songs", "200"]);
});

test("fromLrclib: not found exactly → search; wrong versions are skipped; synced preferred", async () => {
    const { get, asked } = fakeGet({
        "https://lrclib.net/api/get?": null,
        "https://lrclib.net/api/search?": [
            lrcRow({ duration: 260, syncedLyrics: "[00:01.00]wrong version\n[00:02.00]line" }),
            lrcRow({ syncedLyrics: null }),
            lrcRow({ syncedLyrics: "[00:02.00]sahi line\n[00:04.00]aur ek" }),
        ],
    });
    const got = await L.fromLrclib({ ...meta, title: 'Raat Ki Baat (From "Some Film")' }, get);
    assert.deepEqual(got.lines.map(l => l.text), ["sahi line", "aur ek"]);
    assert.equal(new URL(asked[1]).searchParams.get("track_name"), "Raat Ki Baat", "searches without the extras");
});

test("fromLrclib: an exact lookup that fails (not just 'not found') still searches", async () => {
    const { get, asked } = fakeGet({
        "https://lrclib.net/api/get?": () => { throw new Error("lrclib.net answered 500"); },
        "https://lrclib.net/api/search?": [lrcRow()],
    });
    assert.equal((await L.fromLrclib(meta, get)).lines.length, 2);
    assert.equal(asked.length, 2);
});

test("fromLrclib: only plain lyrics → unsynced; instrumental; nothing matching → null", async () => {
    const plain = await L.fromLrclib(meta, fakeGet({ "https://lrclib.net/api/get?": lrcRow({ syncedLyrics: null }) }).get);
    assert.deepEqual(plain, { source: "LRCLIB", synced: false, lines: [{ start: null, text: "ek line" }, { start: null, text: "do line" }] });
    const instr = await L.fromLrclib(meta, fakeGet({ "https://lrclib.net/api/get?": lrcRow({ instrumental: true, syncedLyrics: null, plainLyrics: null }) }).get);
    assert.deepEqual(instr, { source: "LRCLIB", instrumental: true });
    const none = await L.fromLrclib(meta, fakeGet({ "https://lrclib.net/api/search?": [lrcRow({ artistName: "Someone Else" })] }).get);
    assert.equal(none, null);
    const noAlbum = fakeGet({ "https://lrclib.net/api/search?": [] });
    assert.equal(await L.fromLrclib({ ...meta, album: "" }, noAlbum.get), null);
    assert.ok(noAlbum.asked.every(u => u.includes("/api/search?")), "no exact lookup without an album");
});

const neteaseSearch = { result: { songs: [
    { id: 11, name: "Raat Ki Baat", artists: [{ name: "Test Singer" }], duration: 260_000 },
    { id: 22, name: "Raat Ki Baat", artists: [{ name: "Test Singer" }], duration: 200_400 },
] } };

test("fromNetease: the matching search result's lyric, credits removed", async () => {
    const { get, asked } = fakeGet({
        "https://music.163.com/api/search/get?": neteaseSearch,
        "https://music.163.com/api/song/lyric?id=22": { lrc: { lyric: "[00:00.00] 作词 : Someone\n[00:00.10] 作曲 : Someone\n[00:02.00]pehli line\n[00:05.00]doosri line" } },
    });
    const got = await L.fromNetease(meta, get);
    assert.deepEqual(got, { source: "Netease", synced: true, lines: [{ start: 2000, text: "pehli line" }, { start: 5000, text: "doosri line" }] });
    assert.match(decodeURIComponent(asked[0]), /s=Raat Ki Baat Test Singer&/);
});

test("fromNetease: instrumental, no lyric, no match, odd replies → instrumental or null", async () => {
    const instr = fakeGet({ "https://music.163.com/api/search/get?": neteaseSearch, "https://music.163.com/api/song/lyric?": { lrc: { lyric: "[00:00.00] 纯音乐，请欣赏" } } });
    assert.deepEqual(await L.fromNetease(meta, instr.get), { source: "Netease", instrumental: true });
    const nolyric = fakeGet({ "https://music.163.com/api/search/get?": neteaseSearch, "https://music.163.com/api/song/lyric?": { nolyric: true } });
    assert.equal(await L.fromNetease(meta, nolyric.get), null);
    const nomatch = fakeGet({ "https://music.163.com/api/search/get?": { result: { songs: [{ id: 1, name: "Other Song", artists: [{ name: "Test Singer" }], duration: 200_000 }] } } });
    assert.equal(await L.fromNetease(meta, nomatch.get), null);
    assert.equal(nomatch.asked.length, 1, "no lyric request without a match");
    assert.equal(await L.fromNetease(meta, fakeGet({ "https://music.163.com/api/search/get?": { code: 400 } }).get), null);
    assert.equal(await L.fromNetease(meta, fakeGet({}).get), null);
});

const synced = src => ({ source: src, synced: true, lines: [{ start: 0, text: `${src} line` }] });
const unsynced = src => ({ source: src, synced: false, lines: [{ start: null, text: `${src} line` }] });

test("findLyrics: Spotify's synced lyrics win and nothing else is asked", async () => {
    let others = 0;
    const got = await L.findLyrics(meta, { spotify: async () => synced("Spotify"), lrclib: async () => { others++; }, netease: async () => { others++; } });
    assert.equal(got.source, "Spotify");
    assert.equal(others, 0);
});

test("findLyrics: synced beats unsynced, LRCLIB beats Netease, failures are skipped", async () => {
    const quiet = console.info;
    console.info = () => {};
    try {
        const pick = async get => (await L.findLyrics(meta, get))?.source ?? null;
        assert.equal(await pick({ spotify: async () => null, lrclib: async () => synced("LRCLIB"), netease: async () => synced("Netease") }), "LRCLIB");
        assert.equal(await pick({ spotify: async () => unsynced("Spotify"), lrclib: async () => null, netease: async () => synced("Netease") }), "Netease");
        assert.equal(await pick({ spotify: async () => unsynced("Spotify"), lrclib: async () => unsynced("LRCLIB"), netease: async () => null }), "Spotify");
        assert.equal(await pick({ spotify: async () => { throw new Error("404"); }, lrclib: async () => { throw new Error("offline"); }, netease: () => { throw new Error("sync throw"); } }), null);
        assert.equal(await pick({ spotify: async () => null, lrclib: async () => ({ source: "LRCLIB", instrumental: true }), netease: async () => unsynced("Netease") }), "Netease", "lyrics beat an instrumental flag");
        const instr = await L.findLyrics(meta, { spotify: async () => null, lrclib: async () => ({ source: "LRCLIB", instrumental: true }), netease: async () => null });
        assert.equal(instr.instrumental, true);
    } finally {
        console.info = quiet;
    }
});

test("lineIndexAt: the last line that has started", () => {
    const lines = [{ start: 1000 }, { start: 3000 }, { start: 3000 }, { start: 8000 }];
    assert.equal(L.lineIndexAt(lines, 0), -1);
    assert.equal(L.lineIndexAt(lines, 999), -1);
    assert.equal(L.lineIndexAt(lines, 1000), 0);
    assert.equal(L.lineIndexAt(lines, 2999), 0);
    assert.equal(L.lineIndexAt(lines, 3000), 2);
    assert.equal(L.lineIndexAt(lines, 99_999), 3);
    assert.equal(L.lineIndexAt([], 5), -1);
});

test("looksEnglish: a song in another script is never English, whatever its English chorus", () => {
    const korean = ["너를 생각해 오늘 밤", "I miss you baby I need you tonight", "별이 빛나는 밤에", "you know I want you so", "다시 만날 수 있을까"];
    assert.equal(L.looksEnglish(korean), false);
    const english = ["I don't know what you want from me", "But I need you tonight, baby", "Tell me that you love me too", "And I will be there for you"];
    assert.equal(L.looksEnglish(english), true);
});

test("looksEnglish: a song is English only when nearly every line is; a mostly-English song with a few lines in another language is translated", () => {
    const chorus = ["I can feel it when you hold me tonight", "Every time you call my name I come back", "Baby you know I need you right now",
        "Never let me go, never let me down", "We could run away and leave it all behind", "Tell me that you want me like I want you",
        "Oh, yeah", "All night long we keep it moving on", "You and me until the morning light", "I don't want to say goodbye to you",
        "Take my hand and never let it go", "This is how we feel when we are young", "Come on over, come on over here to me",
        "So tell me what you really want from me", "Hold me close and never let me go"];
    const portuguese = ["Vem dançar comigo até o sol nascer", "Eu quero ficar aqui na praia contigo", "A noite é nossa, meu amor querido"];
    assert.equal(L.looksEnglish(chorus), true, "all English: no translation needed");
    assert.equal(L.looksEnglish([...chorus, ...portuguese]), false, "3 of 18 lines Portuguese: translate");
    const verse = ["I was walking down the street on a summer day", "You were standing there with the sun in your eyes",
        "And I knew right then that I would never be the same", "We talked all night until the stars went out",
        "Now I keep thinking of the way you smile at me", "If you want me I will be right here for you",
        "There is nothing in the world that I would not do", "When the night comes I will hold you close to me",
        "You are all I need, you are all I want", "Let it go, let it be, let it all come back to me"];
    // 25 lines, one odd (4%, like Purple Rain's on LRCLIB).
    assert.equal(L.looksEnglish([...chorus, ...verse, "Purple thunder rolling, purple thunder"]), true, "one odd line in an English song is still English");
    assert.equal(L.looksEnglish(["Oh, yeah", "I love you", "Na na na"]), false, "too little to tell: translate");
});
