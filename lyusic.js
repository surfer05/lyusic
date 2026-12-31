// Lyusic: song lyrics with a line in Latin letters and an English translation under every line.
// A Spicetify extension for the Spotify desktop app (Mac and Windows). It uses your own Groq key.
//
// How it works:
//   1. A Lyusic button in Spotify's play bar (or Cmd/Ctrl+Shift+L) opens Lyusic's own lyrics page.
//   2. The lyrics come from Spotify, or from LRCLIB or Netease when Spotify has none (or only
//      unsynced ones); only a clear match for the song is used.
//   3. The whole song is translated in ONE Groq request, so every line is read in context, and
//      cached per track, so a song you replay costs nothing.
//   4. Lyusic draws and scrolls the page itself. From Spotify it only takes the song, the play
//      position and seeking, through Spicetify, so Spotify's own screens can change freely.
(function lyusic() {
    "use strict";

    const VERSION = "0.3.3";
    const MODEL = "openai/gpt-oss-120b";
    const ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
    const KEY_STORE = "lyusic:key";
    const SETTINGS_STORE = "lyusic:settings";
    const PRESET_STORE = "lyusic:preset-applied";
    const CACHE_INDEX = "lyusic:cache-index";
    const CACHE_PREFIX = "lyusic:cache:";
    const CACHE_MAX = 300;
    const RETRY_MS = 30_000;

    // ---------- pure helpers (tested in test/core.test.js) ----------

    const norm = s => String(s ?? "").replace(/\s+/g, " ").trim();
    const hasLetter = s => /\p{L}/u.test(s);
    /** A letter outside the Latin script: worth a line in Latin letters. */
    const needsRoman = s => /(?!\p{Script=Latin})\p{L}/u.test(s);

    /** Same letters and digits, ignoring case, punctuation, hyphen and quote styles, and spacing. */
    const sameWords = (a, b) => {
        const key = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
        return key(a) === key(b);
    };

    // Common English words. A line of 4+ words is English when at least 15% of its words are these.
    const ENGLISH = new Set(("the you i a to and me my it in is of that on your we be for all love this just don't dont "
        + "can so but know like what with when never now get go got up no yeah baby out are was i'm im it's its "
        + "not do one want feel need way time heart night tell say see make let our they she he her him "
        + "over down from have will if there where who how why every oh come back take give been at by as or an "
        + "would could into them us his their then than too only still keep life world right gonna wanna think "
        + "thought said gotta ain't can't won't i'll you're we're i've through again away off more some good bad "
        + "little day tonight").split(" "));
    /**
     * Whether a song needs no translation: nearly every line (all but 5% of the lines of 4+ words) is
     * English. Decided by line, not by the whole song, so a mostly-English song with a verse or a
     * chorus in Portuguese, Spanish or Punjabi is translated; its English lines come back unchanged
     * and are not shown twice. Measured on LRCLIB (scripts/sources.js): English songs have 0-7% other
     * lines, mixed ones 14% and up. Spotify's own "en" label is not trusted alone: it says "en" for
     * some Hindi or Punjabi in Latin letters.
     */
    function looksEnglish(lines) {
        // Lines in another script (Korean, Arabic, Devanagari…) mean the song is not English, however
        // many English words its chorus has.
        if (lines.filter(needsRoman).length > lines.length * 0.1) return false;
        const long = lines.map(l => l.toLowerCase().match(/[\p{L}']+/gu) || []).filter(w => w.length >= 4);
        if (long.length < 3) return false;
        const other = long.filter(w => w.filter(x => ENGLISH.has(x)).length / w.length < 0.15).length;
        return other <= long.length * 0.05;
    }

    /** The distinct lines that have words in them, in song order. */
    function usefulLines(lines) {
        const seen = new Set();
        const out = [];
        for (const raw of lines) {
            const t = norm(raw);
            if (t && hasLetter(t) && !seen.has(t)) {
                seen.add(t);
                out.push(t);
            }
        }
        return out;
    }

    const SYSTEM = [
        "You help a listener read song lyrics written in a language or script they cannot read.",
        "You get the song's title, artist and every lyric line with its index i. Read the whole song first, then answer for each line.",
        "For each line give:",
        '- "roman": the line written in Latin letters, the way native speakers casually type it in chat',
        "  (Hinglish-style for Hindi, Urdu and Punjabi, e.g. \"pata nahi chala, hum badal gaye\"; Hepburn romaji for Japanese;",
        "  Revised Romanization for Korean; pinyin with tone marks for Chinese). Keep the original words, do not translate them here.",
        '  Use "" when the line is already in Latin letters.',
        '- "en": a natural English translation that keeps the meaning and the feeling of the line, using the rest of the song for context.',
        "  Keep it short enough to read while the song plays. Translate idioms by meaning, not word by word.",
        '  Use "" when the line is already English.',
        'Answer with JSON only, in exactly this shape: {"lines":[{"i":0,"roman":"...","en":"..."}]}, one entry for every input line.',
    ].join("\n");

    function buildMessages(lines, meta) {
        const user = JSON.stringify({
            song: meta?.title || "",
            artist: meta?.artist || "",
            lines: lines.map((text, i) => ({ i, text })),
        });
        return [
            { role: "system", content: SYSTEM },
            { role: "user", content: user },
        ];
    }

    /** The model's reply → Map(line text → { roman, en }). Lines it left out are simply absent. */
    /**
     * The first complete JSON object in the text. The model sometimes adds words, a code fence or
     * a second object after it, so "first { to last }" is not enough: walk the braces, skipping
     * those inside strings, until the first object closes.
     */
    function firstJsonObject(s) {
        const start = s.indexOf("{");
        if (start < 0) return null;
        let depth = 0, inString = false, escaped = false;
        for (let i = start; i < s.length; i++) {
            const c = s[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (c === "\\") escaped = true;
                else if (c === '"') inString = false;
            } else if (c === '"') inString = true;
            else if (c === "{") depth++;
            else if (c === "}" && --depth === 0) return s.slice(start, i + 1);
        }
        return null;
    }

    /**
     * The rows of the model's reply. Normally {"lines":[…]}; when that does not parse (a reply cut
     * off at the length limit, one broken row), every complete row object in it is kept instead,
     * so one bad row never costs the whole song.
     */
    function replyRows(content) {
        const s = String(content ?? "");
        const json = firstJsonObject(s);
        if (json) {
            try {
                const data = JSON.parse(json);
                if (Array.isArray(data?.lines)) return data.lines;
            } catch { /* fall through to salvage */ }
        }
        const rows = [];
        for (let at = s.indexOf("{"); at >= 0; at = s.indexOf("{", at + 1)) {
            const obj = firstJsonObject(s.slice(at));
            if (!obj) continue;
            try {
                const row = JSON.parse(obj);
                if (row && typeof row === "object" && !Array.isArray(row) && "i" in row && !("lines" in row)) rows.push(row);
            } catch { /* not a row */ }
        }
        return rows;
    }

    /**
     * Map(line text → { roman, en }), plus `answered`: the indexes the model gave a row for (an
     * English line can be answered with nothing to show). Throws when nothing could be read.
     */
    function parseResult(content, lines) {
        const rows = replyRows(content);
        if (!rows.length) throw unreadable("the model sent no JSON");
        const out = new Map();
        out.answered = new Set();
        for (const row of rows) {
            const i = Number(row?.i);
            if (!Number.isInteger(i) || i < 0 || i >= lines.length) continue;
            out.answered.add(i);
            const line = lines[i];
            const roman = needsRoman(line) ? norm(row.roman) : "";
            let en = norm(row.en);
            // The model often hands an English line back, with its own hyphens and quotes.
            if (sameWords(en, line)) en = "";
            if (roman || en) out.set(line, { roman, en });
        }
        if (!out.answered.size) throw unreadable("the model's reply has no lines");
        return out;
    }

    /** Errors worth retrying on their own: rate limits, Groq hiccups, the network, unreadable replies. */
    function unreadable(message) {
        const e = new Error(message);
        e.transient = true;
        return e;
    }

    const CHUNK = 60;            // lines per request: long songs stay under the reply-length limit
    const RETRY_WAITS = [2000, 8000];
    const sleepMs = ms => new Promise(r => setTimeout(r, ms));

    /**
     * A whole song: one request (a long song in parts of 60 lines), each retried on its own when
     * the error is temporary, and lines the model skipped asked for once more.
     */
    async function callGroq(lines, meta, key) {
        const out = new Map();
        for (let start = 0; start < lines.length; start += CHUNK) {
            const part = lines.slice(start, start + CHUNK);
            const got = await withRetry(() => askGroq(part, meta, key));
            const skipped = part.filter((_, i) => !got.answered.has(i));
            if (skipped.length) {
                try {
                    const more = await withRetry(() => askGroq(skipped, meta, key));
                    for (const [line, v] of more) got.set(line, v);
                } catch (e) {
                    if (!e.transient) throw e; // a skipped line stays untranslated rather than failing the song
                }
            }
            for (const [line, v] of got) out.set(line, v);
        }
        return out;
    }

    // Groq's free tier allows 8,000 tokens a minute for this model and a 60-line part is ~4,300, so a
    // rate limit is normal: wait as long as Groq says (up to a minute), up to RATE_LIMIT_TRIES times.
    const RATE_LIMIT_TRIES = 4;
    const RATE_LIMIT_MAX_WAIT = 65_000;

    async function withRetry(fn) {
        let limited = 0, other = 0;
        for (;;) {
            try {
                return await fn();
            } catch (e) {
                if (!e.transient) throw e;
                if (e.status === 429) {
                    if (++limited > RATE_LIMIT_TRIES) throw e;
                    await sleepMs(Math.min(e.retryAfterMs ?? 5000, RATE_LIMIT_MAX_WAIT) + 500);
                } else {
                    if (other >= RETRY_WAITS.length) throw e;
                    await sleepMs(RETRY_WAITS[other++]);
                }
            }
        }
    }

    /** How long Groq asks us to wait: the retry-after header, or "try again in 1m2.5s" in its message. */
    function groqWaitMs(res, message) {
        const after = Number(res.headers?.get?.("retry-after"));
        if (Number.isFinite(after) && after > 0) return after * 1000;
        const m = /try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(message || "");
        if (!m || !(m[1] || m[2] || m[3])) return null;
        return ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 1000;
    }

    async function askGroq(lines, meta, key) {
        let res;
        try {
            res = await fetch(ENDPOINT, {
                method: "POST",
                headers: { "authorization": `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify({
                    model: MODEL,
                    messages: buildMessages(lines, meta),
                    temperature: 0.3,
                    reasoning_effort: "low",
                    // No response_format: with it, Groq rejects a whole reply (400 json_validate_failed)
                    // over one stray character. The prompt asks for JSON and replyRows() reads it leniently.
                    max_completion_tokens: 8192,
                }),
            });
        } catch (cause) {
            throw unreadable(`Groq could not be reached (${cause?.message || cause})`);
        }
        if (!res.ok) {
            let detail = "", error = null;
            try { error = (await res.json())?.error || null; detail = error?.message || ""; } catch { /* not JSON */ }
            // Groq's own JSON check failed but it sends the reply along: read the rows from it.
            if (res.status === 400 && typeof error?.failed_generation === "string") {
                return parseResult(error.failed_generation, lines); // unreadable → transient → retried
            }
            if (res.status === 401) {
                const e = new Error("Groq did not accept the key. Check it in Lyusic settings (⚙ in the Lyusic page).");
                e.auth = true;
                throw e;
            }
            const e = new Error(`Groq error ${res.status}${detail ? `: ${detail}` : ""}`);
            e.status = res.status;
            if (res.status === 429) {
                const wait = groqWaitMs(res, detail);
                if (wait !== null && wait > RATE_LIMIT_MAX_WAIT) {
                    // A daily limit (or a long block): pause everything until then, no retries.
                    e.pauseMs = wait;
                } else {
                    e.transient = true;
                    if (wait !== null) e.retryAfterMs = wait;
                }
            } else if (res.status >= 500) {
                e.transient = true;
            }
            throw e;
        }
        let body;
        try { body = await res.json(); } catch { throw unreadable("Groq sent a reply that is not JSON"); }
        return parseResult(body?.choices?.[0]?.message?.content, lines);
    }

    // ---------- lyrics: where they come from (tested in test/sources.test.js) ----------
    //
    // Lyrics are { source, synced, lines: [{ start, text }], lang? } or { source, instrumental: true }.
    // `start` is in ms (null when not synced); a line with text "" is a pause in the singing (♪).
    // Sources, in order: Spotify's own lyrics, LRCLIB, Netease. A time-synced result from any of them
    // beats an unsynced one; nothing that does not clearly match the song is ever used.

    const GAP = "";
    const isGap = text => !hasLetter(text);

    /** Lines in song order with runs of pauses merged into one. Untimed lyrics have no pauses to show. */
    function tidyLines(lines) {
        const out = [];
        for (const l of lines) {
            const text = isGap(l.text) ? GAP : norm(l.text);
            if (text === GAP && (l.start === null || (out.length && out[out.length - 1].text === GAP))) continue;
            out.push({ start: l.start, text });
        }
        while (out.length && out[out.length - 1].text === GAP) out.pop();
        return out.some(l => l.text !== GAP) ? out : [];
    }

    // Credit lines some sources put in front of the lyrics ("作词 : …", "Composer: …").
    const CREDIT = /^(作词|作詞|作曲|编曲|編曲|制作人|製作人|制作|混音|母带|母帶|监制|監製|出品|发行|發行|和声|和聲|录音|錄音|吉他|贝斯|鼓|键盘|弦乐|词|詞|曲|lyrics?|lyricist|composers?|composed by|written by|writers?|arrangers?|arranged by|producers?|produced by|mix(?:ed|ing)?(?: by)?|master(?:ed|ing)?(?: by)?)\s*[:：]/i;

    /** LRC text → { synced, lines }. Handles several stamps per line, [offset:], word stamps and credits. */
    function parseLrc(text) {
        const rows = [];
        let offset = 0;
        let stamped = 0;
        for (const raw of String(text ?? "").split(/\r?\n/)) {
            const off = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw);
            if (off) { offset = Number(off[1]); continue; }
            const stamps = [];
            let rest = raw.trim();
            for (let m; (m = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest));) {
                const frac = m[3] ? Number(m[3].padEnd(3, "0")) : 0;
                stamps.push((Number(m[1]) * 60 + Number(m[2])) * 1000 + frac);
                rest = rest.slice(m[0].length);
            }
            if (!stamps.length && /^\[[a-z#]+:.*\]$/i.test(rest)) continue; // [ar:…] [ti:…] tags
            const words = norm(rest.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, ""));
            if (CREDIT.test(words)) continue;
            if (stamps.length) {
                stamped++;
                for (const s of stamps) rows.push({ start: s, text: words });
            } else if (words) {
                rows.push({ start: null, text: words });
            }
        }
        const synced = stamped > 0 && new Set(rows.filter(r => r.start !== null).map(r => r.start)).size > 1;
        const lines = synced
            ? rows.filter(r => r.start !== null).map(r => ({ start: Math.max(0, r.start - offset), text: r.text })).sort((a, b) => a.start - b.start)
            : rows.map(r => ({ start: null, text: r.text }));
        return { synced, lines: tidyLines(lines) };
    }

    /** Spotify's color-lyrics reply → lyrics, or null. */
    function fromSpotifyBody(body) {
        const lyr = body?.lyrics;
        if (!lyr || !Array.isArray(lyr.lines)) return null;
        const synced = lyr.syncType === "LINE_SYNCED";
        const lines = tidyLines(lyr.lines.map(l => ({ start: synced ? Number(l.startTimeMs) || 0 : null, text: l.words ?? "" })));
        return lines.length ? { source: "Spotify", synced, lines, lang: lyr.language || "" } : null;
    }

    /** A title reduced to what identifies the song: no "(feat. …)", "(From …)", " - Remastered" and the like. */
    function titleKey(title) {
        const base = String(title ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
        const bare = base.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\s[-–—]\s.*$/, " ").replace(/\b(feat|ft)\.?\s.*$/, " ");
        const key = s => s.replace(/[^\p{L}\p{N}]+/gu, "");
        return key(bare) || key(base);
    }

    /** The title to search with: as on Spotify, without the extras titleKey() drops. */
    function searchTitle(title) {
        const t = String(title ?? "").replace(/\s*[([](feat|ft|with|from|prod)\b[^)\]]*[)\]]/gi, "").replace(/\s[-–—]\s.*$/, "");
        return norm(t) || norm(title);
    }

    const splitArtists = s => String(s ?? "").split(/\s*(?:,|&|\band\b|\bx\b|\bfeat\.?|\bft\.?|\bwith\b|、|和)\s*/i).map(titleKey).filter(Boolean);

    /**
     * Is a search result the song that is playing? The same title, an artist in common and, when both
     * are known, a length within 3 seconds. Lyrics from the wrong song are worse than none.
     */
    function sameSong(cand, meta) {
        if (!cand || titleKey(cand.title) !== titleKey(meta.title)) return false;
        const theirs = new Set(splitArtists(Array.isArray(cand.artists) ? cand.artists.join(", ") : cand.artists));
        if (!splitArtists(meta.artist).some(a => theirs.has(a))) return false;
        if (cand.durationMs > 0 && meta.durationMs > 0 && Math.abs(cand.durationMs - meta.durationMs) > 3000) return false;
        return true;
    }

    const firstArtist = meta => String(meta.artist ?? "").split(",")[0].trim();

    /** LRCLIB (lrclib.net): an exact lookup first, then a search. `getJson(url)` → JSON, or null on 404. */
    async function fromLrclib(meta, getJson) {
        const q = new URLSearchParams({ track_name: meta.title, artist_name: firstArtist(meta) });
        const toCand = r => ({ title: r.trackName, artists: r.artistName, durationMs: Math.round((r.duration || 0) * 1000), r });
        let found = [];
        if (meta.album && meta.durationMs > 0) {
            const exact = new URLSearchParams({ ...Object.fromEntries(q), album_name: meta.album, duration: String(Math.round(meta.durationMs / 1000)) });
            // A failed exact lookup still leaves the search.
            const r = await getJson(`https://lrclib.net/api/get?${exact}`).catch(() => null);
            if (r && sameSong(toCand(r), meta)) found = [r];
        }
        if (!found.length) {
            const list = await getJson(`https://lrclib.net/api/search?${new URLSearchParams({ track_name: searchTitle(meta.title), artist_name: firstArtist(meta) })}`);
            found = (Array.isArray(list) ? list : []).filter(r => sameSong(toCand(r), meta));
        }
        const synced = found.find(r => r.syncedLyrics && parseLrc(r.syncedLyrics).synced);
        if (synced) return { source: "LRCLIB", ...parseLrc(synced.syncedLyrics) };
        const plain = found.find(r => r.plainLyrics?.trim());
        if (plain) {
            const lines = tidyLines(plain.plainLyrics.split(/\r?\n/).map(text => ({ start: null, text })));
            if (lines.length) return { source: "LRCLIB", synced: false, lines };
        }
        if (found.some(r => r.instrumental)) return { source: "LRCLIB", instrumental: true };
        return null;
    }

    /** Netease Cloud Music: search, then the lyric of the matching song. */
    async function fromNetease(meta, getJson) {
        const s = encodeURIComponent(`${searchTitle(meta.title)} ${firstArtist(meta)}`);
        const res = await getJson(`https://music.163.com/api/search/get?s=${s}&type=1&limit=10`);
        const songs = Array.isArray(res?.result?.songs) ? res.result.songs : [];
        const song = songs.find(x => sameSong({ title: x.name, artists: (x.artists || []).map(a => a.name), durationMs: x.duration }, meta));
        if (!song) return null;
        const lyr = await getJson(`https://music.163.com/api/song/lyric?id=${song.id}&lv=1`);
        const parsed = parseLrc(lyr?.lrc?.lyric || "");
        const words = parsed.lines.filter(l => l.text !== GAP);
        if (!words.length) return null;
        // Netease marks instrumentals with one line: "纯音乐，请欣赏" ("pure music, enjoy").
        if (words.every(l => /纯音乐|純音樂/.test(l.text))) return { source: "Netease", instrumental: true };
        return { source: "Netease", ...parsed };
    }

    /**
     * The best lyrics for a song: Spotify's when they are time-synced, else LRCLIB's or Netease's
     * synced ones, else whichever unsynced ones were found. A source that fails is skipped.
     * `get`: { spotify(), lrclib(meta), netease(meta) }, each → lyrics or null.
     */
    async function findLyrics(meta, get) {
        const quietly = p => Promise.resolve().then(p).catch(e => { console.info?.("[lyusic] lyrics source failed:", e?.message ?? e); return null; });
        const spotify = await quietly(() => get.spotify(meta));
        if (spotify?.synced) return spotify;
        const [lrclib, netease] = await Promise.all([quietly(() => get.lrclib(meta)), quietly(() => get.netease(meta))]);
        const all = [spotify, lrclib, netease].filter(Boolean);
        return all.find(l => l.synced && l.lines?.length) || all.find(l => l.lines?.length) || all.find(l => l.instrumental) || null;
    }

    /** The line being sung at `ms`: the last one that has started, or -1 before the first. */
    function lineIndexAt(lines, ms) {
        let lo = 0, hi = lines.length - 1, at = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lines[mid].start <= ms) { at = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return at;
    }

    // Exported for tests under Node; Spotify loads this file as a plain script.
    if (typeof module === "object" && module.exports) {
        module.exports = {
            norm, needsRoman, usefulLines, buildMessages, parseResult, callGroq, looksEnglish, MODEL, CHUNK, RETRY_WAITS,
            parseLrc, fromSpotifyBody, titleKey, searchTitle, sameSong, fromLrclib, fromNetease, findLyrics, lineIndexAt,
        };
        return;
    }

    // ---------- storage ----------

    function readJson(key, fallback) {
        try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
    }

    const getSettings = () => ({ roman: true, en: true, ...readJson(SETTINGS_STORE, {}) });

    function cacheGet(id) {
        const rows = readJson(CACHE_PREFIX + id, null);
        return Array.isArray(rows) ? new Map(rows.map(([t, roman, en]) => [t, { roman, en }])) : null;
    }

    function cachePut(id, map) {
        try {
            localStorage.setItem(CACHE_PREFIX + id, JSON.stringify([...map].map(([t, v]) => [t, v.roman, v.en])));
            const index = readJson(CACHE_INDEX, []).filter(x => x !== id);
            index.push(id);
            while (index.length > CACHE_MAX) localStorage.removeItem(CACHE_PREFIX + index.shift());
            localStorage.setItem(CACHE_INDEX, JSON.stringify(index));
        } catch (e) {
            console.warn("[lyusic] could not save to cache", e);
        }
    }

    function cacheClear() {
        for (const id of readJson(CACHE_INDEX, [])) localStorage.removeItem(CACHE_PREFIX + id);
        localStorage.removeItem(CACHE_INDEX);
    }

    // ---------- the song that is playing ----------

    /**
     * The current track: { uri, id, meta, lyrics, lines, cacheId, result, pending, failures, retryAt,
     * gaveUp, error }. `lyrics` is undefined until looked up, then the lyrics or null (none found).
     * `lines` are the distinct lines to translate; `result` maps each to { roman, en }.
     */
    let cur = null;

    const SOURCE_TIMEOUT = 10_000;
    const withTimeout = (promise, what) => Promise.race([
        promise,
        new Promise((_, fail) => setTimeout(() => fail(new Error(`${what} did not answer in time`)), SOURCE_TIMEOUT)),
    ]);

    async function spotifyLyrics(meta) {
        const headers = { "app-platform": "WebPlayer", "spotify-app-version": Spicetify.Platform?.version };
        const base = `https://spclient.wg.spotify.com/color-lyrics/v2/track/${meta.id}`;
        const query = "?format=json&vocalRemoval=false&market=from_token";
        let body;
        try {
            body = await withTimeout(Spicetify.CosmosAsync.get(base + query, null, headers), "Spotify's lyrics");
        } catch (first) {
            // Spotify's own client asks with the cover image in the path; try that shape too.
            if (!meta.image) throw first;
            body = await withTimeout(Spicetify.CosmosAsync.get(`${base}/image/${encodeURIComponent(meta.image)}${query}`, null, headers), "Spotify's lyrics");
        }
        return fromSpotifyBody(body);
    }

    /** JSON from a site that lets pages call it (LRCLIB); null when it has nothing (404). */
    async function fetchJson(url) {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), SOURCE_TIMEOUT);
        try {
            const res = await fetch(url, { signal: stop.signal });
            if (res.status === 404) return null;
            if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
            return await res.json();
        } finally {
            clearTimeout(timer);
        }
    }

    /** JSON from a site that does not let pages call it (Netease), through Spotify's own network layer. */
    async function cosmosJson(url) {
        const body = await withTimeout(Spicetify.CosmosAsync.get(url), new URL(url).host);
        return typeof body === "string" ? JSON.parse(body) : body;
    }

    const SOURCES = {
        spotify: spotifyLyrics,
        lrclib: meta => fromLrclib(meta, fetchJson),
        netease: meta => fromNetease(meta, cosmosJson),
    };

    // Lyrics found this session, so going back to a song does not search again.
    const lyricsSeen = new Map();
    const LYRICS_SEEN_MAX = 100;

    function onSong() {
        if (stopped) return;
        const item = Spicetify.Player.data?.item ?? Spicetify.Player.data?.track;
        const uri = item?.uri || "";
        if (cur?.uri === uri) return;
        const id = uri.startsWith("spotify:track:") ? uri.split(":")[2] : null;
        cur = uri ? {
            uri,
            id,
            meta: {
                id,
                title: item.name || item.metadata?.title || "",
                artist: item.artists?.map(a => a.name).join(", ") || item.metadata?.artist_name || "",
                album: item.album?.name || item.metadata?.album_title || "",
                durationMs: Number(item.duration?.milliseconds) || Number(item.metadata?.duration) || Number(Spicetify.Player.getDuration?.()) || 0,
                image: item.images?.[0]?.url || item.metadata?.image_url || "",
            },
        } : null;
        refreshView();
    }

    function setLyrics(me, lyrics) {
        me.lyrics = lyrics;
        me.lines = lyrics?.lines ? usefulLines(lyrics.lines.map(l => l.text)) : [];
        // Translations are kept per track (and per source, as other sources split lines differently).
        me.cacheId = !lyrics || lyrics.source === "Spotify" ? me.id : `${me.id}:${lyrics.source.toLowerCase()}`;
        me.result = me.lines.length ? cacheGet(me.cacheId) : null;
    }

    function loadLyrics(me) {
        if (!me?.id || me.lyrics !== undefined || me.looking) return;
        if (lyricsSeen.has(me.id)) { setLyrics(me, lyricsSeen.get(me.id)); return; }
        me.looking = findLyrics(me.meta, SOURCES)
            .catch(e => { console.warn("[lyusic] looking for lyrics failed", e); return null; })
            .then(lyrics => {
                if (lyrics) {
                    lyricsSeen.set(me.id, lyrics);
                    if (lyricsSeen.size > LYRICS_SEEN_MAX) lyricsSeen.delete(lyricsSeen.keys().next().value);
                }
                setLyrics(me, lyrics);
                me.looking = null;
                if (cur === me) refreshView();
            });
    }

    // A song that still fails after callGroq's own quick retries is tried again after these waits,
    // then left alone until it is played again. What happened is said quietly in the view.
    const SONG_RETRY_WAITS = [RETRY_MS, 2 * 60_000];
    let pausedUntil = 0; // Groq's daily limit: no requests at all until then

    /** Translates the current song when the view shows it. Never throws; the view says how it went. */
    function ensureTranslation(me) {
        if (me.result || me.pending || !me.lines?.length) return;
        if (Date.now() < pausedUntil) return;
        if (me.gaveUp || (me.retryAt && Date.now() < me.retryAt)) return;
        // English needs no translation. A language other than English is always translated; "en" or
        // none (LRCLIB, Netease) is checked line by line.
        const lang = me.lyrics?.lang;
        if ((!lang || lang === "en") && looksEnglish(me.lines)) { me.result = new Map(); return; }
        const key = localStorage.getItem(KEY_STORE);
        if (!key) { askForKeyOnce(); return; }
        me.error = "";
        me.pending = callGroq(me.lines, me.meta, key)
            .then(map => {
                me.result = map;
                cachePut(me.cacheId, map);
            }, err => {
                console.warn("[lyusic]", err);
                me.failures = (me.failures || 0) + 1;
                if (err.auth) {
                    me.gaveUp = true; // until the key changes (Save clears it)
                    me.error = "Groq did not accept the key. Check it in Lyusic settings (⚙).";
                    return;
                }
                if (err.pauseMs) {
                    pausedUntil = Date.now() + err.pauseMs;
                    me.failures = 0;
                    setTimeout(() => refreshView(), err.pauseMs + 1000);
                    return;
                }
                const wait = SONG_RETRY_WAITS[me.failures - 1];
                if (wait === undefined) {
                    me.gaveUp = true;
                    me.error = "Could not translate this song right now. Lyusic tries again the next time you play it.";
                    return;
                }
                me.retryAt = Date.now() + wait;
                setTimeout(() => { if (cur === me) refreshView(); }, wait + 100);
            })
            .finally(() => {
                me.pending = null;
                if (cur === me) refreshView();
            });
    }

    /** One quiet line under the song title about the translation, or "". */
    function translationStatus(me) {
        if (!me?.lines?.length || me.result) return "";
        if (Date.now() < pausedUntil) {
            const at = new Date(pausedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
            return `Groq's free limit is used up for now. Translations continue at ${at}.`;
        }
        if (me.error) return me.error;
        if (!localStorage.getItem(KEY_STORE)) return "Add your Groq key in Lyusic settings (⚙) to see translations.";
        return me.pending || me.retryAt ? "Translating…" : "";
    }

    // ---------- the Lyusic view ----------
    //
    // Lyusic's own lyrics page, over Spotify's main area. Lyusic draws and scrolls it itself; from
    // Spotify it only takes the song, the play position and seeking, through Spicetify.

    const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
    const svg = (d, size = 16) => `<svg role="img" height="${size}" width="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
    const ICON = svg("M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z");
    const GEAR = svg("M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z", 20);
    const CLOSE = svg("M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z", 20);

    const USER_SCROLL_HOLD = 4000; // after the listener scrolls, leave the scroll to them this long

    let view = null;        // the page's elements, built on first open
    let viewOpen = false;
    let shown = null;       // the lyrics the lines on the page were built from
    let lineEls = [];
    let current = -1;       // index of the highlighted line
    let snapNext = true;    // the next scroll jumps instead of gliding (new song, new heights, a seek)
    let following = true;   // the page keeps the sung line in view
    let userScrolledAt = 0;
    let frame = 0;
    let button = null;      // the Lyusic button (see placeButton)
    let closingSpotifys = false; // Lyusic is clicking Spotify's lyrics button itself
    let ignoreNavUntil = 0;      // ...and Spotify going back from its lyrics is not the person leaving

    function buildView() {
        if (view) return;
        const root = document.createElement("div");
        root.className = "lyusic-view";
        root.hidden = true;
        root.innerHTML = `
            <header class="lyusic-head">
                <div class="lyusic-meta"><div class="lyusic-title"></div><div class="lyusic-sub"></div><div class="lyusic-status" role="status"></div></div>
                <button type="button" class="lyusic-icon" name="settings" title="Lyusic settings" aria-label="Lyusic settings">${GEAR}</button>
                <button type="button" class="lyusic-icon" name="close" title="Close (Esc)" aria-label="Close lyrics">${CLOSE}</button>
            </header>
            <div class="lyusic-scroller"><div class="lyusic-message"></div><div class="lyusic-list"></div></div>`;
        const $ = sel => root.querySelector(sel);
        view = { root, title: $(".lyusic-title"), sub: $(".lyusic-sub"), status: $(".lyusic-status"), scroller: $(".lyusic-scroller"), message: $(".lyusic-message"), list: $(".lyusic-list") };
        $('[name="settings"]').addEventListener("click", openSettings);
        $('[name="close"]').addEventListener("click", closeView);
        for (const type of ["wheel", "touchmove", "pointerdown"]) {
            view.scroller.addEventListener(type, () => { userScrolledAt = Date.now(); }, { passive: true });
        }
        // Clicking a line plays from there.
        view.list.addEventListener("click", e => {
            const el = e.target.closest?.(".lyusic-line");
            const line = el && shown?.synced ? shown.lines[Number(el.dataset.i)] : null;
            if (!line) return;
            Spicetify.Player.seek(Math.round(line.start));
            userScrolledAt = 0;
        });
        document.body.appendChild(root);
    }

    /**
     * Over Spotify's middle area (.main-view-container, a name Spotify's own code looks up), so both
     * sidebars stay in view. Called every frame while open, so the page follows a sidebar that opens,
     * closes or is dragged. Without that area: full width between the top bar and the play bar, which
     * are found by where they are (the full-width strips at the top and around the Lyusic button).
     * Returns whether the page moved.
     */
    function placeView() {
        const W = window.innerWidth, H = window.innerHeight;
        const main = document.querySelector(".main-view-container")?.getBoundingClientRect();
        const box = main && main.width > 200 && main.height > 200
            ? [main.left, main.top, W - main.right, H - main.bottom]
            : betweenBars(W, H);
        const [left, top, right, bottom] = box.map(n => `${Math.round(n)}px`);
        const s = view.root.style;
        if (s.left === left && s.top === top && s.right === right && s.bottom === bottom) return false;
        Object.assign(s, { left, top, right, bottom });
        return true;
    }

    function betweenBars(W, H) {
        const strip = el => {
            for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
                const r = el.getBoundingClientRect();
                if (r.width >= W * 0.9 && r.height > 0 && r.height < 200) return r;
            }
            return null;
        };
        const playbar = strip(button) || strip(document.elementFromPoint?.(W / 2, H - 2));
        const topbar = strip(document.elementFromPoint?.(W / 2, 2));
        const top = topbar && topbar.bottom < H / 3 ? topbar.bottom : 64;
        const bottom = playbar && playbar.top > (H * 2) / 3 ? H - playbar.top : 90;
        return [0, top, 0, bottom];
    }

    function setButton(on) {
        button?.classList.toggle("lyusic-on", on);
        button?.setAttribute("aria-pressed", String(on));
    }

    /**
     * One lyrics view at a time. Spotify's lyrics button says in data-active whether Spotify's own lyrics
     * are showing; clicking it then closes them (and Spotify goes back), as the person's click would.
     */
    function closeSpotifyLyrics() {
        const mic = document.querySelector('[data-testid="lyrics-button"][data-active="true"]');
        if (!mic) return;
        ignoreNavUntil = Date.now() + 1000;
        closingSpotifys = true;
        try { mic.click(); } finally { closingSpotifys = false; }
    }

    function openView() {
        buildView();
        if (viewOpen) return;
        closeSpotifyLyrics();
        placeView();
        viewOpen = true;
        view.root.hidden = false;
        snapNext = true;
        following = true;
        setButton(true);
        refreshView();
        const step = () => {
            if (!viewOpen) return;
            frame = requestAnimationFrame(step);
            if (placeView()) snapNext = true; // new size, new line heights
            follow();
        };
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(step);
    }

    function closeView() {
        if (!viewOpen) return;
        viewOpen = false;
        view.root.hidden = true;
        cancelAnimationFrame(frame);
        frame = 0;
        setButton(false);
    }

    const toggleView = () => (viewOpen ? closeView() : openView());

    /** Builds the lines of a song: the words, then a line in Latin letters and one in English. */
    function renderLines(lyrics) {
        shown = lyrics;
        current = -1;
        snapNext = true;
        following = true;
        view.root.classList.toggle("lyusic-synced", !!lyrics?.synced);
        lineEls = (lyrics?.lines || []).map((line, i) => {
            const el = document.createElement("div");
            el.className = "lyusic-line";
            el.dataset.i = String(i);
            const words = document.createElement("div");
            words.className = "lyusic-words";
            words.dir = "auto";
            if (line.text === GAP) {
                el.classList.add("lyusic-gap");
                words.textContent = "♪";
                el.append(words);
                return el;
            }
            if (RTL.test(line.text)) el.classList.add("lyusic-rtl");
            words.textContent = line.text;
            const roman = document.createElement("div");
            roman.className = "lyusic-roman";
            roman.dir = "ltr";
            const en = document.createElement("div");
            en.className = "lyusic-en";
            en.dir = "ltr";
            el.append(words, roman, en);
            return el;
        });
        view.list.replaceChildren(...lineEls);
        view.scroller.scrollTop = 0;
    }

    /** Puts the translation (as far as it is known) under each line. */
    function fillTranslations(me) {
        const settings = getSettings();
        let changed = false;
        lineEls.forEach((el, i) => {
            const text = shown.lines[i].text;
            if (text === GAP) return;
            const entry = me.result?.get(text);
            const roman = (settings.roman && entry?.roman) || "";
            const en = settings.en && entry?.en && !sameWords(entry.en, text) ? entry.en : "";
            const romanEl = el.querySelector(".lyusic-roman"), enEl = el.querySelector(".lyusic-en");
            if (romanEl.textContent !== roman) { romanEl.textContent = roman; changed = true; }
            if (enEl.textContent !== en) { enEl.textContent = en; changed = true; }
        });
        // Lines grew: put the sung line back in place at once rather than gliding there.
        if (changed) snapNext = true;
    }

    /** Brings the page up to date with the current song. Cheap; called whenever anything changes. */
    function refreshView() {
        if (stopped || !viewOpen || !view) return;
        const me = cur;
        let message = "";
        if (!me) message = "Play a song to see its lyrics here.";
        else if (!me.id) message = "Lyusic shows lyrics for songs.";
        else {
            loadLyrics(me);
            if (me.lyrics === undefined) message = "Looking for lyrics…";
            else if (!me.lyrics) message = "No lyrics found for this song.";
            else if (me.lyrics.instrumental) message = "This song is instrumental.";
        }
        const lyrics = message ? null : me.lyrics;
        if (shown !== lyrics) renderLines(lyrics);
        view.title.textContent = me?.meta.title || "Lyusic";
        view.sub.textContent = me ? [me.meta.artist, lyrics && `Lyrics from ${lyrics.source}${lyrics.synced ? "" : " (not time-synced)"}`].filter(Boolean).join(" · ") : "";
        view.message.textContent = message;
        view.message.hidden = !message;
        if (lyrics) {
            ensureTranslation(me);
            fillTranslations(me);
        }
        const status = lyrics ? translationStatus(me) : "";
        view.status.textContent = status;
        view.status.classList.toggle("lyusic-problem", !!me?.error && status === me.error);
    }

    /** Every frame while the page is open: highlight the sung line and keep it in view. */
    function follow() {
        if (!shown?.synced || !lineEls.length) return;
        const i = lineIndexAt(shown.lines, Spicetify.Player.getProgress());
        const moved = i !== current;
        if (moved) {
            lineEls[current]?.classList.remove("lyusic-current");
            lineEls[i]?.classList.add("lyusic-current");
            // A seek or a long jump: jump with it, like Spotify does.
            if (Math.abs(i - current) > 3) snapNext = true;
            current = i;
        }
        if (Date.now() - userScrolledAt < USER_SCROLL_HOLD) { following = false; return; }
        if (moved || snapNext || !following) scrollToCurrent(snapNext ? "auto" : "smooth");
    }

    function scrollToCurrent(behavior) {
        snapNext = false;
        following = true;
        const el = lineEls[Math.max(current, 0)];
        if (!el) return;
        const s = view.scroller;
        const top = el.offsetTop + el.offsetHeight / 2 - s.clientHeight * 0.4;
        s.scrollTo({ top: Math.max(0, top), behavior });
    }

    // ---------- settings ----------

    let askedForKey = false;
    function askForKeyOnce() {
        if (askedForKey) return;
        askedForKey = true;
        openSettings();
    }

    function openSettings() {
        const settings = getSettings();
        const root = document.createElement("div");
        root.className = "lyusic-settings";
        root.innerHTML = `
            <p>Lyusic shows a song's lyrics with a line in Latin letters and an English translation under each line.
               Open it with the Lyusic button next to Spotify's lyrics button, or Cmd/Ctrl+Shift+L.</p>
            <p>It translates with your own free Groq key. Make one at
               <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer">console.groq.com/keys</a>.</p>
            <label>Groq API key<input type="password" name="key" placeholder="gsk_…" autocomplete="off" spellcheck="false"></label>
            <label class="check"><input type="checkbox" name="roman"> Show the lyrics in Latin letters</label>
            <label class="check"><input type="checkbox" name="en"> Show the English translation</label>
            <div class="row">
                <button type="button" name="save">Save</button>
                <button type="button" name="clear">Clear saved translations</button>
            </div>
            <p class="muted">Lyusic ${VERSION} · ${MODEL}</p>`;
        const field = name => root.querySelector(`[name="${name}"]`);
        field("key").value = localStorage.getItem(KEY_STORE) || "";
        field("roman").checked = settings.roman;
        field("en").checked = settings.en;

        field("save").addEventListener("click", () => {
            const key = field("key").value.trim();
            if (key) localStorage.setItem(KEY_STORE, key); else localStorage.removeItem(KEY_STORE);
            localStorage.setItem(SETTINGS_STORE, JSON.stringify({ roman: field("roman").checked, en: field("en").checked }));
            if (cur) Object.assign(cur, { failures: 0, retryAt: 0, gaveUp: false, error: "" });
            Spicetify.PopupModal.hide();
            Spicetify.showNotification("Lyusic saved");
            refreshView();
        });
        field("clear").addEventListener("click", () => {
            cacheClear();
            if (cur) Object.assign(cur, { result: null, failures: 0, retryAt: 0, gaveUp: false, error: "" });
            Spicetify.showNotification("Lyusic: saved translations cleared");
            refreshView();
        });

        Spicetify.PopupModal.display({ title: "Lyusic", content: root });
    }

    const CSS = `
        .lyusic-view { position: fixed; left: 0; right: 0; top: 64px; bottom: 90px; z-index: 90;
                       display: flex; flex-direction: column; background: var(--spice-main, #121212);
                       color: var(--spice-text, #fff); border-radius: 8px; overflow: hidden; }
        .lyusic-view[hidden] { display: none; }
        .lyusic-head { display: flex; align-items: flex-start; gap: 8px; padding: 20px 24px 12px;
                       -webkit-app-region: no-drag; }
        .lyusic-meta { flex: 1; min-width: 0; }
        .lyusic-title { font-size: 20px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .lyusic-sub, .lyusic-status { font-size: 13px; color: var(--spice-subtext, #b3b3b3); margin-top: 2px; }
        .lyusic-status:empty { display: none; }
        .lyusic-status.lyusic-problem { color: #f3727f; }
        .lyusic-icon { flex: none; display: grid; place-items: center; width: 36px; height: 36px; border: 0; border-radius: 50%;
                       background: transparent; color: var(--spice-subtext, #b3b3b3); cursor: pointer; }
        .lyusic-icon:hover { color: var(--spice-text, #fff); background: rgba(255,255,255,0.08); }
        .lyusic-scroller { position: relative; flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 0 48px; }
        .lyusic-message { padding: 48px 0; font-size: 22px; font-weight: 700; color: var(--spice-subtext, #b3b3b3); }
        .lyusic-message[hidden] { display: none; }
        .lyusic-list { padding: 16px 0 40vh; max-width: 900px; }
        .lyusic-synced .lyusic-list { padding-top: 30vh; }
        .lyusic-line { padding: 10px 0 14px; transition: opacity 0.25s ease; }
        .lyusic-synced .lyusic-line { opacity: 0.45; cursor: pointer; }
        .lyusic-synced .lyusic-line:hover { opacity: 0.8; }
        .lyusic-synced .lyusic-line.lyusic-current { opacity: 1; }
        .lyusic-rtl { text-align: right; }
        .lyusic-words { font-size: 28px; line-height: 1.3; font-weight: 700; }
        .lyusic-gap .lyusic-words { font-size: 22px; }
        .lyusic-roman, .lyusic-en { font-size: 17px; line-height: 1.4; margin-top: 4px; unicode-bidi: isolate; }
        .lyusic-roman { font-weight: 600; }
        .lyusic-en { font-weight: 500; color: var(--spice-subtext, #b3b3b3); }
        .lyusic-current .lyusic-en { color: var(--spice-text, #fff); opacity: 0.85; }
        .lyusic-roman:empty, .lyusic-en:empty { display: none; }
        .lyusic-button { display: inline-grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0;
                         border-radius: 50%; background: transparent; color: var(--spice-subtext, #b3b3b3); cursor: pointer; flex: none; }
        .lyusic-button:hover { color: var(--spice-text, #fff); }
        .lyusic-button.lyusic-on { color: #1ed760; }
        .lyusic-button.lyusic-floating { position: fixed; right: 16px; bottom: 104px; z-index: 91; width: 40px; height: 40px;
                         background: #282828; box-shadow: 0 4px 12px rgba(0,0,0,0.5); }
        .lyusic-settings { display: flex; flex-direction: column; gap: 14px; font-size: 14px; line-height: 1.5; }
        .lyusic-settings label { display: flex; flex-direction: column; gap: 6px; font-weight: 700; }
        .lyusic-settings label.check { flex-direction: row; align-items: center; gap: 8px; font-weight: 400; }
        .lyusic-settings input[type=password] { padding: 8px 10px; border-radius: 6px; border: 1px solid #535353;
                     background: #121212; color: #fff; font: inherit; font-weight: 400; }
        .lyusic-settings .row { display: flex; gap: 8px; }
        .lyusic-settings button { padding: 8px 18px; border-radius: 999px; border: 0; font: inherit; font-weight: 700;
                     cursor: pointer; background: #1ed760; color: #000; }
        .lyusic-settings button[name=clear] { background: transparent; color: inherit; border: 1px solid #727272; }
        .lyusic-settings a { color: #1ed760; text-decoration: underline; }
        .lyusic-settings .muted { opacity: 0.6; font-size: 12px; }`;

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    /** Waits for a Spicetify part that is built after Spotify's own code loads; null if it never comes. */
    async function whenReady(get) {
        for (let tries = 0; tries < 100; tries++) {
            const got = get();
            if (got) return got;
            await sleep(300);
        }
        return null;
    }

    /**
     * The Lyusic button, just before Spotify's own lyrics button in the play bar. That button is found
     * by its data-testid, which has stayed the same for years (Spicetify's own play-bar helper looks
     * for a container this Spotify no longer has). Spotify redraws the play bar now and then; this runs
     * on every change to the page, before it is painted, so the button is never seen missing or moving.
     * Without Spotify's button it floats above the play bar instead, and Cmd/Ctrl+Shift+L always works.
     */
    function placeButton() {
        if (!button) {
            button = document.createElement("button");
            button.type = "button";
            button.className = "lyusic-button";
            button.title = "Lyusic lyrics (Cmd/Ctrl+Shift+L)";
            button.setAttribute("aria-label", "Lyusic lyrics");
            button.innerHTML = ICON;
            button.addEventListener("click", toggleView);
            setButton(viewOpen);
        }
        let anchor = document.querySelector('[data-testid="lyrics-button"]');
        // Spotify may wrap its button (a tooltip wrapper): go up to the item in the row of buttons.
        while (anchor?.parentElement && anchor.parentElement.childElementCount === 1 && anchor.parentElement !== document.body) anchor = anchor.parentElement;
        if (anchor) {
            button.classList.remove("lyusic-floating");
            if (button.nextElementSibling !== anchor) anchor.before(button);
        } else if (!button.isConnected || !button.classList.contains("lyusic-floating")) {
            button.classList.add("lyusic-floating");
            document.body.appendChild(button);
        }
    }

    /** "Lyusic settings" in the profile menu. Optional. */
    async function addMenuItem() {
        const Item = await whenReady(() => Spicetify.Menu?.Item);
        if (stopped) return;
        try {
            const item = new Item("Lyusic settings", false, openSettings);
            item.register();
            undo.push(() => item.deregister?.());
        } catch (e) {
            console.warn("[lyusic] no profile-menu entry; settings are in the Lyusic page (⚙)", e);
        }
    }

    // ---------- updating in place ----------

    // A new release reaches a running Spotify without a restart: the Lyusic app writes the new file
    // into Spotify (app/core/flow.js, repair), and at the next song this one sees it, loads it, and
    // the new one stops this one (stop) and takes over, with the page open if it was.
    let stopped = false;
    let loadingUpdate = false;
    const undo = []; // what stop() takes back: listeners, the observer, the menu entry

    function listen(target, type, fn, options) {
        target.addEventListener(type, fn, options);
        undo.push(() => target.removeEventListener(type, fn, options));
    }

    function newer(a, b) {
        const x = a.split(".").map(Number), y = b.split(".").map(Number);
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
            if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
        }
        return false;
    }

    /** Loads Lyusic's file in Spotify when it is newer than this one. Never throws. */
    async function checkForUpdate() {
        if (stopped || loadingUpdate) return;
        try {
            const res = await fetch("extensions/lyusic.js", { cache: "no-store" });
            if (!res.ok) return;
            const v = /\bVERSION = "([0-9.]+)";/.exec(await res.text())?.[1];
            if (!v || !newer(v, VERSION) || stopped || loadingUpdate) return;
            loadingUpdate = true;
            const script = document.createElement("script");
            script.src = `extensions/lyusic.js?v=${v}`; // a new address: not the old file from cache
            script.onerror = () => { script.remove(); loadingUpdate = false; };
            document.head.appendChild(script);
        } catch { /* the running version carries on */ }
    }

    /** Takes this version out of Spotify for a newer one. Returns whether the page was open. */
    function stop() {
        const wasOpen = viewOpen;
        closeView();
        stopped = true;
        for (const f of undo.splice(0)) { try { f(); } catch { } }
        view?.root.remove();
        button?.remove();
        document.getElementById("lyusic-style")?.remove();
        return wasOpen;
    }

    async function start() {
        // Only what Lyusic itself needs. The button and the menu entry may come later and must not hold this up.
        const needs = {
            "Spicetify.Player": () => window.Spicetify?.Player?.addEventListener && window.Spicetify.Player.getProgress,
            "Spicetify.CosmosAsync": () => window.Spicetify?.CosmosAsync,
            "Spicetify.PopupModal": () => window.Spicetify?.PopupModal,
            "document.body": () => document.body,
        };
        const missing = () => Object.keys(needs).filter(name => !needs[name]());
        for (let waited = 0; missing().length; waited += 300) {
            // Say what is missing once, so a broken Spicetify on some Spotify version is diagnosable.
            if (waited === 30_000) console.warn(`[lyusic] still waiting for ${missing().join(", ")}; Spicetify may not support this Spotify version`);
            await sleep(300);
        }
        // An older version running here (this file was loaded by its checkForUpdate) steps aside.
        const previous = window.__lyusic;
        window.__lyusic = { version: VERSION, stop };
        let reopen = false;
        try { reopen = previous?.stop?.() === true; } catch (e) { console.warn("[lyusic] the old version did not stop cleanly", e); }

        const style = document.createElement("style");
        style.id = "lyusic-style";
        style.textContent = CSS;
        document.head.appendChild(style);

        placeButton();
        const observer = new MutationObserver(placeButton);
        observer.observe(document.body, { childList: true, subtree: true });
        undo.push(() => observer.disconnect());
        // Spotify's lyrics button opens Spotify's own lyrics: one lyrics view at a time.
        listen(document, "click", e => {
            if (!closingSpotifys && e.target.closest?.('[data-testid="lyrics-button"]')) closeView();
        }, true);
        addMenuItem();
        listen(document, "keydown", e => {
            if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyL") {
                e.preventDefault();
                toggleView();
            } else if (e.key === "Escape" && viewOpen && !document.querySelector(".lyusic-settings")
                && !e.target?.closest?.("input, textarea, [contenteditable]")) {
                closeView();
            }
        });
        const onSongChange = () => { onSong(); checkForUpdate(); };
        Spicetify.Player.addEventListener("songchange", onSongChange);
        undo.push(() => Spicetify.Player.removeEventListener?.("songchange", onSongChange));
        // Going anywhere else in Spotify closes the page, as Spotify's own lyrics page does.
        whenReady(() => Spicetify.Platform?.History?.listen).then(ok => {
            if (!ok || stopped) return;
            const unlisten = Spicetify.Platform.History.listen(() => { if (Date.now() >= ignoreNavUntil) closeView(); });
            if (typeof unlisten === "function") undo.push(unlisten);
        });
        // So does starting a search: Spotify drops its results down over the middle area, which
        // the page would cover until a result is picked.
        listen(document, "focusin", e => { if (e.target.closest?.("[data-top-bar-search]")) closeView(); }, true);
        onSong();
        if (reopen) openView();
        console.log(`[lyusic] ${VERSION} ready`);
        // A key typed into the Lyusic app is written in front of this file as LYUSIC_PRESET_KEY.
        // Take it whenever it is new, so changing the key in the app wins over an old one here.
        const preset = typeof window.LYUSIC_PRESET_KEY === "string" ? window.LYUSIC_PRESET_KEY.trim() : "";
        if (preset && preset !== localStorage.getItem(PRESET_STORE)) {
            localStorage.setItem(KEY_STORE, preset);
            localStorage.setItem(PRESET_STORE, preset);
        }
    }

    start();
})();
