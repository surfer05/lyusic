// Live check against Groq with the lines from the Urdu song screenshot.
// Run:  GROQ_API_KEY=gsk_... node scripts/try.js
const { callGroq, MODEL } = require("../lyusic.js");

const lines = [
    "پتا نہیں چلا، ہم بدل گئے",
    "کریں اب کیا؟ ہم عشق میں پھسل گئے",
    "تیرے دیدار سے پہلے",
    "ہم جیسے تو دل لگانے سے ڈرتے تھے",
];

const key = process.env.GROQ_API_KEY;
if (!key) {
    console.error("Set GROQ_API_KEY first.");
    process.exit(1);
}

const t0 = Date.now();
callGroq(lines, { title: "", artist: "" }, key).then(map => {
    console.log(`${MODEL}, ${Date.now() - t0} ms\n`);
    for (const line of lines) {
        const r = map.get(line);
        console.log(line);
        console.log("  " + (r?.roman || "(no roman)"));
        console.log("  " + (r?.en || "(no English)") + "\n");
    }
}, err => {
    console.error(err.message);
    process.exit(1);
});
