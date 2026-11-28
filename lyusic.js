// Lyusic: a romanized line and an English translation under every Spotify lyric line.
// A Spicetify extension for the Spotify desktop app (Mac and Windows). It uses your own Groq key.
//
// How it works:
//   1. On every song change it asks Spotify's own lyrics endpoint for the lines.
//   2. When those lines show up on screen (the lyrics view, the sidebar card, a track page),
//      it translates the whole song in ONE Groq request, so every line is read in context.
//   3. The result is cached per track, so a song you replay costs nothing.
//   4. Lines are found on screen by their text, not by Spotify's class names, which change
//      with every Spotify update.
(function lyusic() {
    "use strict";

    const VERSION = "0.2.3";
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

    // Common English words. A song is skipped as English only when Spotify says "en" AND at least a
    // fifth of its words are these: Spotify sometimes labels Hindi or Punjabi in Latin letters "en".
    const ENGLISH = new Set(("the you i a to and me my it in is of that on your we be for all love this just don't dont "
        + "can so but know like what with when never now get go got up no yeah baby out are was i'm im it's its "
        + "not do one want feel need way time heart night tell say see make let our they she he her him").split(" "));
    function looksEnglish(lines) {
        const words = lines.join(" ").toLowerCase().match(/[a-z']+/g) || [];
        if (words.length < 10) return false;
        return words.filter(w => ENGLISH.has(w)).length / words.length >= 0.2;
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
                const e = new Error("Groq did not accept the key. Press Ctrl+Shift+L (Cmd+Shift+L on Mac) to check it.");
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

    // Exported for tests under Node; Spotify loads this file as a plain script.
    if (typeof module === "object" && module.exports) {
        module.exports = { norm, needsRoman, usefulLines, buildMessages, parseResult, callGroq, looksEnglish, MODEL, CHUNK, RETRY_WAITS };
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

    /** { id, meta, lines, lineSet, allText, lang, result, pending, failures, retryAt, gaveUp } for the current track. */
    let cur = null;

    async function fetchLyrics(id, imageUrl) {
        const headers = { "app-platform": "WebPlayer", "spotify-app-version": Spicetify.Platform?.version };
        const base = `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}`;
        const query = "?format=json&vocalRemoval=false&market=from_token";
        try {
            return await Spicetify.CosmosAsync.get(base + query, null, headers);
        } catch (first) {
            // Spotify's own client asks with the cover image in the path; try that shape too.
            if (!imageUrl) throw first;
            return await Spicetify.CosmosAsync.get(`${base}/image/${encodeURIComponent(imageUrl)}${query}`, null, headers);
        }
    }

    async function onSong() {
        const item = Spicetify.Player.data?.item ?? Spicetify.Player.data?.track;
        const uri = item?.uri || "";
        const id = uri.startsWith("spotify:track:") ? uri.split(":")[2] : null;
        if (cur?.id === id) return;
        if (!id) { cur = null; schedule(); return; }

        const me = cur = {
            id,
            meta: {
                title: item.name || item.metadata?.title || "",
                artist: item.artists?.map(a => a.name).join(", ") || item.metadata?.artist_name || "",
            },
            lines: [],
            result: cacheGet(id),
        };
        try {
            const body = await fetchLyrics(id, item.images?.[0]?.url || item.metadata?.image_url);
            if (cur !== me) return;
            me.lines = usefulLines((body?.lyrics?.lines || []).map(l => l.words));
            me.lang = body?.lyrics?.language;
        } catch (e) {
            if (cur !== me) return;
            console.info("[lyusic] no lyrics for this track", e?.message ?? e);
        }
        me.lineSet = new Set(me.lines);
        me.allText = me.lines.join("\n");
        schedule();
    }

    // A song that still fails after callGroq's own quick retries is tried again after these waits,
    // then left alone until it is played again. Only a wrong key, or the last failure, says anything.
    const SONG_RETRY_WAITS = [RETRY_MS, 2 * 60_000];
    let keyComplaintShown = false;
    let pausedUntil = 0; // Groq's daily limit: no requests at all until then
    let pauseShown = false;

    function ensureTranslation(me) {
        if (me.result || me.pending || !me.lines.length) return;
        if (Date.now() < pausedUntil) return;
        if (me.gaveUp || (me.retryAt && Date.now() < me.retryAt)) return;
        if (me.lang === "en" && looksEnglish(me.lines)) { me.result = new Map(); return; }
        const key = localStorage.getItem(KEY_STORE);
        if (!key) { askForKeyOnce(); return; }
        me.pending = callGroq(me.lines, me.meta, key)
            .then(map => {
                me.result = map;
                cachePut(me.id, map);
            }, err => {
                console.error("[lyusic]", err);
                me.failures = (me.failures || 0) + 1;
                if (err.auth) {
                    me.gaveUp = true; // until the key changes (Save clears it)
                    if (!keyComplaintShown) Spicetify.showNotification(`Lyusic: ${err.message}`, true);
                    keyComplaintShown = true;
                    return;
                }
                if (err.pauseMs) {
                    pausedUntil = Date.now() + err.pauseMs;
                    me.failures = 0;
                    if (!pauseShown) {
                        const at = new Date(pausedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                        Spicetify.showNotification(`Lyusic: Groq's free limit is used up for now. Translations continue at ${at}.`);
                        pauseShown = true;
                    }
                    setTimeout(() => { pauseShown = false; if (cur) schedule(); }, err.pauseMs + 1000);
                    return;
                }
                const wait = SONG_RETRY_WAITS[me.failures - 1];
                if (wait === undefined) {
                    me.gaveUp = true;
                    Spicetify.showNotification("Lyusic could not translate this song right now. It tries again the next time you play it.");
                    return;
                }
                me.retryAt = Date.now() + wait;
                setTimeout(() => { if (cur === me) schedule(); }, wait + 100);
            })
            .finally(() => {
                me.pending = null;
                if (cur === me) schedule();
            });
    }

    // ---------- the screen ----------

    let timer = 0;
    function schedule() {
        if (!timer) timer = setTimeout(() => { timer = 0; scan(); }, 200);
    }

    /** An element's text without the lines Lyusic added to it. */
    function ownText(el) {
        if (!el.querySelector(".lyusic-tr")) return el.textContent;
        const copy = el.cloneNode(true);
        copy.querySelectorAll(".lyusic-tr").forEach(x => x.remove());
        return copy.textContent;
    }

    /** Elements under `root` whose text is a lyric line → that line. */
    function findLineElements(me, root = document.body) {
        const found = new Map();
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const piece = norm(n.data);
            // Cheap filter first: only text that occurs somewhere in the lyrics.
            if (!piece || !me.allText.includes(piece)) continue;
            let el = n.parentElement;
            if (!el || el.closest(".lyusic-tr, .lyusic-settings")) continue;
            // A line may be split into word spans; climb a little to find the whole line.
            for (let up = 0; el && up < 3; up++, el = el.parentElement) {
                const t = norm(ownText(el));
                if (me.lineSet.has(t)) { found.set(el, t); break; }
                if (t.length > me.allText.length) break;
            }
        }
        return found;
    }

    const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;

    function decorate(el, text, entry, settings) {
        let box = el.querySelector(":scope > .lyusic-tr");
        const parts = [];
        if (entry && settings.roman && entry.roman) parts.push(["lyusic-roman", entry.roman]);
        if (entry && settings.en && entry.en && !sameWords(entry.en, text)) parts.push(["lyusic-en", entry.en]);
        if (!parts.length) { box?.remove(); return; }

        const sig = parts.map(p => p[1]).join("\n");
        if (!box) {
            box = document.createElement("div");
            box.className = "lyusic-tr";
            el.appendChild(box);
        }
        if (box.dataset.sig === sig) return;
        box.dataset.sig = sig;
        box.replaceChildren(...parts.map(([cls, text]) => {
            const d = document.createElement("div");
            d.className = cls;
            d.textContent = text;
            return d;
        }));
        // Right-to-left lyrics (Urdu, Arabic, Hebrew) are right-aligned; keep the Latin lines under them.
        const rtl = RTL.test(text) || getComputedStyle(el).direction === "rtl";
        box.style.textAlign = rtl ? "right" : "";
    }

    function scan() {
        const me = cur;
        const found = me?.lineSet?.size ? findLineElements(me) : new Map();
        // Drop lines left on elements that now show something else (Spotify reuses elements).
        document.querySelectorAll(".lyusic-tr").forEach(box => {
            if (!found.has(box.parentElement)) box.remove();
        });
        if (!found.size) return;
        ensureTranslation(me);
        if (!me.result) return;
        const settings = getSettings();
        for (const [el, text] of found) decorate(el, text, me.result.get(text), settings);
    }

    /**
     * Every time the sung line moves on, Spotify draws the line that ended and the one that starts
     * again as new elements, then scrolls to centre the new one. Mutation observers run before the
     * browser paints and before that scroll, so translating the new elements here means they never
     * show without their translation and Spotify measures them at their full height.
     * Only the added elements are looked at; the full scan() still runs a moment later.
     */
    function onMutations(records) {
        schedule();
        const me = cur;
        if (!me?.result || !me.lineSet?.size) return;
        const roots = new Set();
        for (const r of records) {
            const added = r.type === "characterData" ? [r.target] : r.addedNodes;
            for (const n of added) {
                const el = n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement;
                if (el?.isConnected && !el.closest(".lyusic-tr, .lyusic-settings")) roots.add(el);
            }
        }
        if (!roots.size) return;
        const settings = getSettings();
        for (const root of roots) {
            for (const [el, text] of findLineElements(me, root)) decorate(el, text, me.result.get(text), settings);
        }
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
            <p>Lyusic puts the lyrics in Latin letters and in English under every line.
               It uses your own free Groq key. Make one at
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
            if (cur) Object.assign(cur, { failures: 0, retryAt: 0, gaveUp: false });
            keyComplaintShown = false;
            Spicetify.PopupModal.hide();
            Spicetify.showNotification("Lyusic saved");
            schedule();
        });
        field("clear").addEventListener("click", () => {
            cacheClear();
            if (cur) Object.assign(cur, { result: null, failures: 0, retryAt: 0, gaveUp: false });
            Spicetify.showNotification("Lyusic: saved translations cleared");
            schedule();
        });

        Spicetify.PopupModal.display({ title: "Lyusic", content: root });
    }

    const CSS = `
        .lyusic-tr { display: block; font-size: 0.55em; line-height: 1.35; font-weight: 600;
                     margin-top: 0.3em; letter-spacing: normal; direction: ltr; unicode-bidi: isolate; }
        .lyusic-tr .lyusic-en { opacity: 0.75; font-weight: 500; }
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

    /** The profile-menu entry. Spicetify builds Menu after Spotify's React loads, so it may come late. */
    async function addMenuItem() {
        for (let tries = 0; tries < 100 && !Spicetify.Menu?.Item; tries++) await sleep(300);
        try {
            new Spicetify.Menu.Item("Lyusic", false, openSettings).register();
        } catch (e) {
            console.warn("[lyusic] no profile-menu entry; use Ctrl/Cmd+Shift+L", e);
        }
    }

    async function start() {
        // Only what translation itself needs. The menu entry is optional and must not hold this up.
        const needs = {
            "Spicetify.Player": () => window.Spicetify?.Player?.addEventListener,
            "Spicetify.CosmosAsync": () => window.Spicetify?.CosmosAsync,
            "Spicetify.Platform": () => window.Spicetify?.Platform,
            "Spicetify.PopupModal": () => window.Spicetify?.PopupModal,
            "document.body": () => document.body,
        };
        const missing = () => Object.keys(needs).filter(name => !needs[name]());
        for (let waited = 0; missing().length; waited += 300) {
            // Say what is missing once, so a broken Spicetify on some Spotify version is diagnosable.
            if (waited === 30_000) console.warn(`[lyusic] still waiting for ${missing().join(", ")}; Spicetify may not support this Spotify version`);
            await sleep(300);
        }
        const style = document.createElement("style");
        style.id = "lyusic-style";
        style.textContent = CSS;
        document.head.appendChild(style);

        addMenuItem();
        document.addEventListener("keydown", e => {
            if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyL") {
                e.preventDefault();
                openSettings();
            }
        });
        Spicetify.Player.addEventListener("songchange", onSong);
        new MutationObserver(onMutations).observe(document.body, { childList: true, subtree: true, characterData: true });
        onSong();
        console.log(`[lyusic] ${VERSION} ready`);
        // A key typed into the Lyusic app is written in front of this file as LYUSIC_PRESET_KEY.
        // Take it whenever it is new, so changing the key in the app wins over an old one here.
        const preset = typeof window.LYUSIC_PRESET_KEY === "string" ? window.LYUSIC_PRESET_KEY.trim() : "";
        if (preset && preset !== localStorage.getItem(PRESET_STORE)) {
            localStorage.setItem(KEY_STORE, preset);
            localStorage.setItem(PRESET_STORE, preset);
        }
        if (!localStorage.getItem(KEY_STORE)) {
            Spicetify.showNotification("Lyusic is on. Add your Groq key: profile menu → Lyusic, or Cmd/Ctrl+Shift+L");
        }
    }

    start();
})();
