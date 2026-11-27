// Real-model check: songs in several languages and scripts (lines written for this test), plus a
// very long one, through the same callGroq() Spotify uses, without the stubs. Prints, per song,
// how many lines came back and how long it took, and fails on any error or missing line.
// Run:  GROQ_API_KEY=gsk_... node scripts/stress.js
const { callGroq, usefulLines, needsRoman } = require("../lyusic.js");

const songs = {
    "Urdu": ["پتا نہیں چلا، ہم بدل گئے", "کریں اب کیا؟ ہم عشق میں پھسل گئے", "تیرے دیدار سے پہلے", "ہم جیسے تو دل لگانے سے ڈرتے تھے", "رات بھر جاگے ہیں تیری یاد میں", "یہ شہر بھی اب اپنا نہیں لگتا"],
    "Hindi (Devanagari)": ["तेरी बातों में खो गया मैं", "हर सुबह तेरा नाम लिया", "चल कहीं दूर चलें हम", "बारिश में भीगी ये गलियाँ", "दिल ने कहा, रुक जा ज़रा"],
    "Punjabi (Gurmukhi)": ["ਤੇਰੇ ਨਾਲ ਹੀ ਦਿਨ ਚੜ੍ਹਦਾ", "ਪਿੰਡ ਦੀਆਂ ਗਲੀਆਂ ਯਾਦ ਆਉਂਦੀਆਂ", "ਮਾਂ ਦੀਆਂ ਦੁਆਵਾਂ ਨਾਲ ਤੁਰਿਆ", "ਯਾਰਾਂ ਨਾਲ ਬਹਾਰਾਂ ਨੇ"],
    "Punjabi (Latin, Spotify style)": ["Tyre main kamaye, naale vair main kamaye", "Kude, pind 'ch main laaye, jehde sheher main kamaye", "Tainu sifar dassan ya pehlaan safar dassan ni, kude?", "Dass, kinne diyan bottom te upper dassan ni?"],
    "Korean": ["너의 목소리가 들려", "밤하늘에 별이 빛나", "우리 다시 만날 수 있을까", "오늘도 너를 생각해"],
    "Japanese": ["君の名前を呼んだ夜", "風が吹いて桜が散る", "もう一度だけ会いたい", "明日へ走り出そう"],
    "Arabic": ["يا ليل طوّل شوية", "قلبي معاك في كل مكان", "عيونك دنيا جديدة", "ما بقدر أنساك"],
    "Spanish + English mix": ["Sí, sabes que ya llevo un rato mirándote", "Tengo que bailar contigo hoy", "Oh-oh, oh, no, oh, no (oh)", "Baby, I don't wanna go home tonight", "Muéstrame el camino, que yo voy"],
};
// A 150-line song (more than two request parts): numbered lines so none are duplicates.
songs["Very long (150 lines, Urdu)"] = Array.from({ length: 150 }, (_, i) => `${songs.Urdu[i % 6]} ${["ایک", "دو", "تین", "چار", "پانچ"][i % 5]} بار ${i + 1}`);

(async () => {
    const key = process.env.GROQ_API_KEY;
    if (!key) { console.error("Set GROQ_API_KEY first."); process.exit(1); }
    let problems = 0;
    for (const [name, raw] of Object.entries(songs)) {
        const lines = usefulLines(raw);
        const t0 = Date.now();
        try {
            const map = await callGroq(lines, { title: name, artist: "test" }, key);
            const english = new Set(["Oh-oh, oh, no, oh, no (oh)", "Baby, I don't wanna go home tonight"]);
            const missing = lines.filter(l => !english.has(l) && !map.get(l)?.en);
            const noRoman = lines.filter(l => needsRoman(l) && !map.get(l)?.roman);
            const ok = !missing.length && !noRoman.length;
            if (!ok) problems++;
            console.log(`${ok ? "OK  " : "MISS"} ${name}: ${map.size}/${lines.length} lines, ${((Date.now() - t0) / 1000).toFixed(1)}s`
                + (missing.length ? `, no English for ${missing.length}` : "") + (noRoman.length ? `, no Latin letters for ${noRoman.length}` : ""));
            const sample = lines[0];
            console.log(`       ${sample}\n       → ${map.get(sample)?.roman || "-"}\n       → ${map.get(sample)?.en || "-"}`);
        } catch (e) {
            problems++;
            console.log(`FAIL ${name}: ${e.message}`);
        }
    }
    console.log(problems ? `\n${problems} song(s) with problems` : "\nAll songs fully translated, no errors.");
    process.exit(problems ? 1 : 0);
})();
