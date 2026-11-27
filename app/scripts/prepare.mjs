// Puts what the app ships next to it into build/:
//   build/spicetify/<os>-<arch>/   Spicetify for that platform (pinned version)
//   build/lyusic.js                the extension
// `--dev` instead fills build/dev/ (spicetify + lyusic.js) for `npm start` on this machine.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SPICETIFY_VERSION = "2.46.7";
const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const build = join(app, "build");

const assetName = (os, arch) => {
    const a = { x64: "amd64", arm64: "arm64" }[arch];
    if (os === "win") return `spicetify-${SPICETIFY_VERSION}-windows-${arch === "x64" ? "x64" : "arm64"}.zip`;
    if (os === "mac") return `spicetify-${SPICETIFY_VERSION}-darwin-${a}.tar.gz`;
    throw new Error(`unsupported ${os}`);
};

async function fetchSpicetify(os, arch, dest) {
    const name = assetName(os, arch);
    const url = `https://github.com/spicetify/cli/releases/download/v${SPICETIFY_VERSION}/${name}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const file = join(tmpdir(), name);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    // bsdtar (macOS, Windows 10+) reads both zip and tar.gz. On Windows name it by path: in Git
    // Bash "tar" is GNU tar, which reads "C:\..." as a remote host.
    const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xf", file, "-C", dest], { stdio: "inherit" });
    const bin = join(dest, os === "win" ? "spicetify.exe" : "spicetify");
    if (!existsSync(bin)) throw new Error(`no ${bin} after extracting ${name}`);
    console.log(`spicetify ${SPICETIFY_VERSION} → ${dest}`);
}

mkdirSync(build, { recursive: true });
const lyusic = join(app, "..", "lyusic.js");
if (process.argv.includes("--dev")) {
    const os = process.platform === "win32" ? "win" : "mac";
    const dev = join(build, "dev");
    if (!existsSync(join(dev, "spicetify"))) await fetchSpicetify(os, process.arch === "arm64" ? "arm64" : "x64", join(dev, "spicetify"));
    copyFileSync(lyusic, join(dev, "lyusic.js"));
} else {
    const [os, arch] = process.argv.slice(2);
    await fetchSpicetify(os, arch, join(build, "spicetify", `${os}-${arch}`));
    copyFileSync(lyusic, join(build, "lyusic.js"));
}
