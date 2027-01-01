// Packaging. Windows: a one-click per-user installer (no administrator, no questions) that opens
// Lyusic when it finishes. macOS: a dmg per architecture. Neither has a paid developer signature.
//
// macOS: Electron's binary carries only the linker's signature, which no longer matches once the app
// is assembled, and a downloaded Mac app whose signature does not match is reported as "damaged",
// with no way to open it. So the whole app is signed ad hoc (codesign --sign -) right after it is
// assembled: a valid signature with no Apple account, so a download gets the "Apple could not verify"
// warning with Open Anyway in System Settings → Privacy & Security instead.
const { execFileSync } = require("node:child_process");
const path = require("node:path");

module.exports = {
    afterPack: async ctx => {
        if (ctx.electronPlatformName !== "darwin") return;
        const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
        execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
        execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" }); // fail the build, not the download
    },
    appId: "page.lyusic.app",
    productName: "Lyusic",
    directories: { output: "release", buildResources: "packaging" },
    files: ["main.js", "preload.js", "core/**", "ui/**", "package.json"],
    // Spicetify for the platform and architecture being built, and lyusic.js (scripts/prepare.mjs).
    extraResources: [
        { from: "build/spicetify/${os}-${arch}", to: "spicetify" },
        { from: "build/lyusic.js", to: "lyusic.js" },
    ],
    electronLanguages: ["en-US"],
    win: {
        target: [{ target: "nsis", arch: ["x64"] }],
        cscLink: "",
    },
    nsis: {
        oneClick: true,
        perMachine: false,
        allowElevation: false,
        runAfterFinish: true,
        deleteAppDataOnUninstall: false,
        include: "installer.nsh", // in buildResources (packaging/), as in Subline
        artifactName: "Lyusic-Setup.${ext}",
    },
    mac: {
        target: [{ target: "dmg", arch: ["arm64", "x64"] }],
        category: "public.app-category.music",
        identity: null, // no developer certificate; afterPack signs it ad hoc
        artifactName: "Lyusic-mac-${arch}.${ext}",
        // No Dock icon: the LaunchAgent starts `Lyusic --repair` every 5 minutes, and an icon popping
        // up each time looks like something sneaking in. The window asks for the icon itself (main.js).
        extendInfo: { LSUIElement: true },
    },
    dmg: { writeUpdateInfo: false },
};
