// Running other programs. Every result is { code, out }: the exit code and stdout+stderr together,
// so a failure always carries what the program said.
const { execFile, spawn } = require("node:child_process");

function run(cmd, args, options = {}) {
    return new Promise(resolve => {
        execFile(cmd, args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000, ...options },
            (error, stdout, stderr) => {
                const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
                const out = `${stdout ?? ""}${stderr ?? ""}${error && typeof error.code !== "number" ? `\n${error.message}` : ""}`;
                resolve({ code, out });
            });
    });
}

function powershell(script) {
    return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
}

/** Start a program and let it live on after us (Spotify, the Spotify setup). */
function launch(cmd, args = []) {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Wait until check() is true, polling every `every` ms, for at most `ms`. Returns the last check. */
async function waitFor(check, ms, every = 1000) {
    const end = Date.now() + ms;
    for (;;) {
        if (await check()) return true;
        if (Date.now() >= end) return false;
        await sleep(every);
    }
}

module.exports = { run, powershell, launch, sleep, waitFor };
