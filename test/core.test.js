const test = require("node:test");
const assert = require("node:assert/strict");
const { needsRoman, usefulLines, buildMessages, parseResult } = require("../lyusic.js");

const URDU = ["پتا نہیں چلا، ہم بدل گئے", "کریں اب کیا؟ ہم عشق میں پھسل گئے"];

test("needsRoman: non-Latin scripts only", () => {
    assert.equal(needsRoman(URDU[0]), true);
    assert.equal(needsRoman("तेरे दीदार से पहले"), true);
    assert.equal(needsRoman("君の名は"), true);
    assert.equal(needsRoman("Despacito, quiero respirar"), false);
    assert.equal(needsRoman("I'm fine 123 ♪"), false);
});

test("usefulLines: trims, drops blanks and note-only lines, dedupes in order", () => {
    assert.deepEqual(
        usefulLines(["  a  b ", "", "♪", "a b", "c", " c "]),
        ["a b", "c"],
    );
});

test("buildMessages: sends every line with its index and the song", () => {
    const [, user] = buildMessages(URDU, { title: "Song", artist: "Artist" });
    const body = JSON.parse(user.content);
    assert.equal(body.song, "Song");
    assert.deepEqual(body.lines, [{ i: 0, text: URDU[0] }, { i: 1, text: URDU[1] }]);
});

test("parseResult: maps rows back to line text, tolerates text around the JSON", () => {
    const reply = 'Sure:\n{"lines":[{"i":1,"roman":"karein ab kya?","en":"What do we do now?"},{"i":0,"roman":"pata nahi chala","en":"We didn\'t notice"}]}';
    const map = parseResult(reply, URDU);
    assert.deepEqual(map.get(URDU[0]), { roman: "pata nahi chala", en: "We didn't notice" });
    assert.deepEqual(map.get(URDU[1]), { roman: "karein ab kya?", en: "What do we do now?" });
});

test("parseResult: ignores bad indexes, drops roman for Latin lines and echoed English", () => {
    const lines = ["hello there", "hola amigo"];
    const map = parseResult(JSON.stringify({ lines: [
        { i: 0, roman: "x", en: "Hello there" },
        { i: 1, roman: "hola amigo", en: "hi friend" },
        { i: 7, roman: "nope", en: "nope" },
        { i: "zero", en: "nope" },
    ] }), lines);
    assert.equal(map.has("hello there"), false);
    assert.deepEqual(map.get("hola amigo"), { roman: "", en: "hi friend" });
    assert.equal(map.size, 1);
});

test("parseResult: an English line handed back with other hyphens, quotes or spaces is dropped", () => {
    const lines = ["Oh‑oh, oh, no, oh, no (oh)", "Hey, yeah (diri-diri-diriri-di, Daddy, go!)", "Sí, sabes que ya llevo un rato mirándote"];
    const map = parseResult(JSON.stringify({ lines: [
        { i: 0, roman: "", en: "Oh-oh, oh, no, oh, no (oh)" },
        { i: 1, roman: "", en: "Hey, yeah  (diri-diri-diriri-di, Daddy, go!)" },
        { i: 2, roman: "", en: "Yes, you know I've been watching you for a while" },
    ] }), lines);
    assert.deepEqual([...map.keys()], [lines[2]]);
});

test("parseResult: reads the first JSON object when the model adds anything after it", () => {
    const obj = JSON.stringify({ lines: [{ i: 0, roman: "pata nahi {chala}", en: "We didn't \"notice\" }" }] });
    for (const reply of [
        obj + "\n```",                                   // a stray code fence
        obj + "\n{\"note\": \"done\"}",                    // a second object (the error in Spotify)
        obj + "}",                                             // a stray brace
        "Here you go:\n" + obj + "\nHope this helps {:",    // words around it
    ]) {
        const map = parseResult(reply, URDU);
        assert.deepEqual(map.get(URDU[0]), { roman: "pata nahi {chala}", en: "We didn't \"notice\" }" }, reply);
    }
});

test("parseResult: a reply without JSON is an error", () => {
    assert.throws(() => parseResult("sorry", URDU), /no JSON/);
    assert.throws(() => parseResult('{"x":1}', URDU), /no JSON|no lines/);
});

// ---- the request layer, against a fake Groq ----
const lyusic = require("../lyusic.js");
lyusic.RETRY_WAITS.splice(0, lyusic.RETRY_WAITS.length, 1, 1); // keep the tests fast

/** A fake Groq: `respond(sentLines, callNumber)` returns { status, content, headers } or throws. */
async function withGroq(respond, fn) {
    const sent = [];
    const realFetch = global.fetch;
    global.fetch = async (_url, init) => {
        const lines = JSON.parse(JSON.parse(init.body).messages[1].content).lines.map(l => l.text);
        sent.push(lines);
        const r = await respond(lines, sent.length);
        return {
            ok: (r.status ?? 200) < 400, status: r.status ?? 200,
            headers: { get: k => (r.headers || {})[k] ?? null },
            json: async () => (r.status ?? 200) < 400 ? { choices: [{ message: { content: r.content } }] } : { error: r.error || { message: "x" } },
        };
    };
    try { return await fn(sent); } finally { global.fetch = realFetch; }
}
const rowsFor = lines => lines.map((text, i) => ({ i, roman: `r:${text}`, en: `e:${text}` }));
const reply = lines => JSON.stringify({ lines: rowsFor(lines) });

test("parseResult: a reply cut off mid-way keeps every complete row", () => {
    const lines = ["ایک", "دو", "تین"];
    const full = reply(lines);
    const cutOff = full.slice(0, full.lastIndexOf("{") + 12); // the last row is cut in half
    const map = parseResult(cutOff, lines);
    assert.deepEqual([...map.keys()], ["ایک", "دو"]);
    assert.deepEqual([...map.answered], [0, 1]);
});

test("parseResult: one broken row does not cost the others", () => {
    const lines = ["ایک", "دو", "تین"];
    const broken = '{"lines":[{"i":0,"roman":"ek","en":"one"},{"i":1,"roman":"do" "en":"two"},{"i":2,"roman":"teen","en":"three"}]}';
    const map = parseResult(broken, lines);
    assert.deepEqual([...map.keys()], ["ایک", "تین"]);
});

test("callGroq: lines the model skipped are asked for once more, and only those", async () => {
    const lines = ["ایک", "دو", "تین", "چار"];
    await withGroq((sent, n) => ({ content: n === 1 ? JSON.stringify({ lines: rowsFor(sent).filter(r => r.i !== 2) }) : reply(sent) }), async sent => {
        const map = await lyusic.callGroq(lines, {}, "gsk_x");
        assert.equal(map.size, 4);
        assert.equal(map.get("تین").roman, "r:تین");
        assert.deepEqual(sent, [lines, ["تین"]]);
    });
});

test("callGroq: a long song goes in parts of 60 lines and every line comes back", async () => {
    const lines = Array.from({ length: 130 }, (_, i) => `سطر ${i}`);
    await withGroq(sent => ({ content: reply(sent) }), async sent => {
        const map = await lyusic.callGroq(lines, {}, "gsk_x");
        assert.equal(map.size, 130);
        assert.deepEqual(sent.map(s => s.length), [60, 60, 10]);
    });
});

test("callGroq: rate limits, Groq errors, network errors and unreadable replies are retried quietly", async () => {
    const lines = ["ایک"];
    for (const first of [{ status: 429, headers: { "retry-after": "0.001" } }, { status: 503 }, { content: "sorry, no json" }, "network"]) {
        await withGroq((sent, n) => {
            if (n === 1 && first === "network") throw new TypeError("Failed to fetch");
            return n === 1 ? first : { content: reply(sent) };
        }, async sent => {
            const map = await lyusic.callGroq(lines, {}, "gsk_x");
            assert.equal(map.get("ایک").en, "e:ایک", JSON.stringify(first));
            assert.equal(sent.length, 2);
        });
    }
});

test("callGroq: gives up after three tries on a lasting problem, and marks it temporary", async () => {
    await withGroq(() => ({ status: 503 }), async sent => {
        await assert.rejects(lyusic.callGroq(["ایک"], {}, "gsk_x"), e => e.transient === true);
        assert.equal(sent.length, 3);
    });
});

test("callGroq: a wrong key is not retried and is marked as a key problem", async () => {
    await withGroq(() => ({ status: 401 }), async sent => {
        await assert.rejects(lyusic.callGroq(["ایک"], {}, "gsk_bad"), e => e.auth === true && /key/.test(e.message));
        assert.equal(sent.length, 1);
    });
});

test("looksEnglish: English lyrics yes; Hindi or Punjabi in Latin letters no", () => {
    assert.equal(lyusic.looksEnglish(["I don't know what you want from me", "But I need you tonight, baby", "Tell me that you love me too"]), true);
    assert.equal(lyusic.looksEnglish(["Tyre main kamaye, naale vair main kamaye", "Kude, pind 'ch main laaye, jehde sheher main kamaye", "Tainu sifar dassan ya pehlaan safar dassan ni, kude?"]), false);
    assert.equal(lyusic.looksEnglish(["Pata nahi chala, hum badal gaye", "Karein ab kya? Hum ishq mein phisal gaye", "Tere deedar se pehle hum jaise"]), false);
});

test("callGroq: Groq's 400 json_validate_failed is read from failed_generation, not shown as an error", async () => {
    const lines = ["ایک", "دو"];
    const raw = reply(lines) + "\n}"; // what Groq refused: the JSON plus one stray brace
    await withGroq(() => ({ status: 400, error: { message: "Failed to validate JSON", code: "json_validate_failed", failed_generation: raw } }), async sent => {
        const map = await lyusic.callGroq(lines, {}, "gsk_x");
        assert.equal(map.size, 2);
        assert.equal(sent.length, 1, "no retry needed");
    });
});

test("callGroq: the request does not ask Groq to validate JSON itself", async () => {
    let body;
    const realFetch = global.fetch;
    global.fetch = async (_u, init) => {
        body = JSON.parse(init.body);
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: reply(["ایک"]) } }] }) };
    };
    try { await lyusic.callGroq(["ایک"], {}, "gsk_x"); } finally { global.fetch = realFetch; }
    assert.equal(body.response_format, undefined);
    assert.equal(body.model, "openai/gpt-oss-120b");
});

test("callGroq: a per-minute rate limit waits as long as Groq says and then succeeds", async () => {
    const msg = "Rate limit reached for model `openai/gpt-oss-120b` ... tokens per minute (TPM): Limit 8000, Used 5819, Requested 4312. Please try again in 0.05s.";
    let firstAt, secondAt;
    await withGroq((sent, n) => {
        if (n === 1) { firstAt = Date.now(); return { status: 429, error: { message: msg } }; }
        secondAt = Date.now();
        return { content: reply(sent) };
    }, async sent => {
        const map = await lyusic.callGroq(["ایک"], {}, "gsk_x");
        assert.equal(map.size, 1);
        assert.equal(sent.length, 2);
        assert.ok(secondAt - firstAt >= 50, "waited at least what Groq asked");
    });
});

test("callGroq: rate limits are retried up to 4 times before giving up", async () => {
    await withGroq(() => ({ status: 429, error: { message: "Please try again in 0.01s." } }), async sent => {
        await assert.rejects(lyusic.callGroq(["ایک"], {}, "gsk_x"), e => e.transient === true && e.status === 429);
        assert.equal(sent.length, 5);
    });
});

test("callGroq: a daily limit (a long wait) is not retried; it says how long to pause", async () => {
    await withGroq(() => ({ status: 429, error: { message: "Rate limit reached ... tokens per day (TPD) ... Please try again in 7m12.5s." } }), async sent => {
        await assert.rejects(lyusic.callGroq(["ایک"], {}, "gsk_x"), e => e.pauseMs === (7 * 60 + 12.5) * 1000 && !e.transient);
        assert.equal(sent.length, 1);
    });
    await withGroq(() => ({ status: 429, headers: { "retry-after": "3600" }, error: { message: "x" } }), async () => {
        await assert.rejects(lyusic.callGroq(["ایک"], {}, "gsk_x"), e => e.pauseMs === 3600 * 1000);
    });
});
