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

    const VERSION = "0.2.1";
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

    function parseResult(content, lines) {
        const json = firstJsonObject(String(content ?? ""));
        if (!json) throw new Error("the model sent no JSON");
        const data = JSON.parse(json);
        const rows = Array.isArray(data?.lines) ? data.lines : null;
        if (!rows) throw new Error("the model's reply has no lines");
        const out = new Map();
        for (const row of rows) {
            const i = Number(row?.i);
            if (!Number.isInteger(i) || i < 0 || i >= lines.length) continue;
            const line = lines[i];
            const roman = needsRoman(line) ? norm(row.roman) : "";
            let en = norm(row.en);
            // The model often hands an English line back, with its own hyphens and quotes.
            if (sameWords(en, line)) en = "";
            if (roman || en) out.set(line, { roman, en });
        }
        return out;
    }

    /** One song, one request; a reply that cannot be read is asked for once more straight away. */
    async function callGroq(lines, meta, key) {
        try {
            return await askGroq(lines, meta, key);
        } catch (e) {
            if (!(e instanceof SyntaxError) && !/the model/.test(e.message)) throw e;
            console.warn("[lyusic] unreadable reply, asking again:", e.message);
            return askGroq(lines, meta, key);
        }
    }

    async function askGroq(lines, meta, key) {
        const res = await fetch(ENDPOINT, {
            method: "POST",
            headers: { "authorization": `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify({
                model: MODEL,
                messages: buildMessages(lines, meta),
                temperature: 0.3,
                reasoning_effort: "low",
                response_format: { type: "json_object" },
                max_completion_tokens: 8192,
            }),
        });
        if (!res.ok) {
            let detail = "";
            try { detail = (await res.json())?.error?.message || ""; } catch { /* not JSON */ }
            if (res.status === 401) throw new Error("Groq rejected the key. Check it in the profile menu → Lyusic.");
            if (res.status === 429) throw new Error("Groq rate limit hit. It will try again in a bit.");
            throw new Error(`Groq error ${res.status}${detail ? `: ${detail}` : ""}`);
        }
        const body = await res.json();
        return parseResult(body?.choices?.[0]?.message?.content, lines);
    }

    // Exported for tests under Node; Spotify loads this file as a plain script.
    if (typeof module === "object" && module.exports) {
        module.exports = { norm, needsRoman, usefulLines, buildMessages, parseResult, callGroq, MODEL };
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

    /** { id, meta, lines, lineSet, allText, lang, result, pending, failedAt } for the current track. */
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

    function ensureTranslation(me) {
        if (me.result || me.pending || !me.lines.length) return;
        if (me.failedAt && Date.now() - me.failedAt < RETRY_MS) return;
        if (me.lang === "en") { me.result = new Map(); return; }
        const key = localStorage.getItem(KEY_STORE);
        if (!key) { askForKeyOnce(); return; }
        me.pending = callGroq(me.lines, me.meta, key)
            .then(map => {
                me.result = map;
                cachePut(me.id, map);
            }, err => {
                me.failedAt = Date.now();
                console.error("[lyusic]", err);
                Spicetify.showNotification(`Lyusic: ${err.message}`, true);
                setTimeout(schedule, RETRY_MS + 100);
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

    /** Elements on screen whose text is a lyric line → that line. */
    function findLineElements(me) {
        const found = new Map();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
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
            if (cur) cur.failedAt = 0;
            Spicetify.PopupModal.hide();
            Spicetify.showNotification("Lyusic saved");
            schedule();
        });
        field("clear").addEventListener("click", () => {
            cacheClear();
            if (cur) { cur.result = null; cur.failedAt = 0; }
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
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true });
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
