// Packaging. Windows: a one-click per-user installer (no administrator, no questions) that opens
// Lyusic when it finishes. macOS: a dmg per architecture. Both unsigned, like Subline's Windows build.
module.exports = {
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
        identity: null,
        artifactName: "Lyusic-mac-${arch}.${ext}",
    },
    dmg: { writeUpdateInfo: false },
};
