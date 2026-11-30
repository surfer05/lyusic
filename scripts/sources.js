// Live check of the lyrics sources Lyusic uses when Spotify has no lyrics: LRCLIB and Netease,
// through the same fromLrclib()/fromNetease() Spotify runs. Prints, per song, what each found
// (synced or not, how many lines) and whether Lyusic would translate it. It prints no lyrics.
// Run:  node scripts/sources.js
const lyusic = require("../lyusic.js");

const songs = [
    { title: "Pasoori", artist: "Ali Sethi, Shae Gill" },
    { title: "Tum Se Hi", artist: "Mohit Chauhan" },
    { title: "Kesariya (From \"Brahmastra\")", artist: "Pritam, Arijit Singh, Amitabh Bhattacharya" },
    { title: "Brown Munde", artist: "AP Dhillon, Gurinder Gill, Shinda Kahlon" },
    { title: "Softly", artist: "Karan Aujla, Ikky" },
    { title: "Tu Jhoom", artist: "Naseebo Lal, Abida Parveen" },
    { title: "Tamally Maak", artist: "Amr Diab" },
    { title: "Ya Ghayeb", artist: "Fadel Chaker" },
    { title: "Spring Day", artist: "BTS" },
    { title: "Lemon", artist: "Kenshi Yonezu" },
    { title: "Despacito", artist: "Luis Fonsi, Daddy Yankee" },
    { title: "Love Story", artist: "Taylor Swift" },
    { title: "Shape of You", artist: "Ed Sheeran" },
];

async function getJson(url) {
    const res = await fetch(url, { headers: { "user-agent": "lyusic-check" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.json();
}

const describe = l => !l ? "-" : l.instrumental ? "instrumental"
    : `${l.synced ? "synced" : "UNSYNCED"} ${l.lines.length} lines, ${lyusic.looksEnglish(l.lines.map(x => x.text)) ? "English: not translated" : "translated"}`;

(async () => {
    for (const meta of songs) {
        const [a, b] = await Promise.all([
            lyusic.fromLrclib(meta, getJson).catch(e => ({ error: e.message })),
            lyusic.fromNetease(meta, getJson).catch(e => ({ error: e.message })),
        ]);
        console.log(`${meta.title} | ${meta.artist}`);
        console.log(`   LRCLIB : ${a?.error ? "ERROR " + a.error : describe(a)}`);
        console.log(`   Netease: ${b?.error ? "ERROR " + b.error : describe(b)}`);
    }
})();
