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

test("parseResult: a reply without JSON is an error", () => {
    assert.throws(() => parseResult("sorry", URDU), /no JSON/);
    assert.throws(() => parseResult('{"x":1}', URDU), /no lines/);
});
