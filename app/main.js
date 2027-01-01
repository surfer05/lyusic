// Lyusic: the app people download. One window to install; `--repair` for the background task;
// `--headless-install` for the Windows CI test.
const { app, BrowserWindow, Menu, ipcMain, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const flow = require("./core/flow");
const spotify = require("./core/spotify");

const ctx = {
    resourcesDir: app.isPackaged ? process.resourcesPath : path.join(__dirname, "build", "dev"),
    stateDir: app.getPath("userData"),
    exePath: app.isPackaged ? process.execPath : null,
};
const arg = name => process.argv.find(a => a === name || a.startsWith(`${name}=`));
const argValue = name => (arg(name) || "").split("=").slice(1).join("=");

// One thing at a time touches Spotify: the window's install or the background repair.
const lockFile = () => path.join(ctx.stateDir, "busy.lock");
function takeLock() {
    fs.mkdirSync(ctx.stateDir, { recursive: true });
    try {
        const age = Date.now() - fs.statSync(lockFile()).mtimeMs;
        if (age < 15 * 60_000) return false; // a stale lock (a crash) expires
    } catch { }
    fs.writeFileSync(lockFile(), String(process.pid));
    return true;
}
const dropLock = () => fs.rmSync(lockFile(), { force: true });

function log(file, line) {
    const p = path.join(ctx.stateDir, file);
    let lines = [];
    try { lines = fs.readFileSync(p, "utf8").split("\n").filter(Boolean); } catch { }
    lines.push(`${new Date().toISOString()} ${line}`);
    fs.mkdirSync(ctx.stateDir, { recursive: true });
    fs.writeFileSync(p, lines.slice(-300).join("\n") + "\n");
}

if (process.platform === "win32") app.setAppUserModelId("page.lyusic.app");

if (arg("--repair")) {
    app.whenReady().then(async () => {
        if (!takeLock()) return app.exit(0);
        try { log("repair.log", await flow.repair(ctx)); } catch (e) { log("repair.log", `error: ${e.message}`); }
        dropLock();
        app.exit(0);
    });
} else if (arg("--uninstall")) {
    // Run by the uninstaller (packaging/installer.nsh), not on an app update.
    app.whenReady().then(async () => {
        try { log("install.log", `uninstall: ${await flow.uninstall(ctx)}`); } catch (e) { log("install.log", `uninstall error: ${e.message}`); }
        dropLock();
        app.exit(0);
    });
} else if (arg("--headless-install")) {
    app.whenReady().then(async () => {
        const result = argValue("--result") || path.join(ctx.stateDir, "headless-result.json");
        let out;
        try {
            takeLock();
            out = await flow.install(ctx, { key: argValue("--key") || process.env.LYUSIC_KEY || "" }, step => log("install.log", step));
        } catch (e) {
            out = { error: e.message };
        }
        dropLock();
        fs.writeFileSync(result, JSON.stringify(out, null, 2));
        app.exit(out && out.done ? 0 : 1);
    });
} else {
    if (!app.requestSingleInstanceLock()) app.quit();
    let win = null;
    app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
    app.whenReady().then(async () => {
        // The Mac app has no Dock icon (LSUIElement, electron-builder.js) so the background repair
        // stays out of sight; the window someone opened gets one, with the app's menu.
        await app.dock?.show();
        win = new BrowserWindow({
            width: 520, height: 620, resizable: false, maximizable: false, title: "Lyusic",
            backgroundColor: "#121212", autoHideMenuBar: true, show: false,
            webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
        });
        win.once("ready-to-show", () => win.show());
        win.loadFile(path.join(__dirname, "ui", "index.html"));
        win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        win.webContents.on("will-navigate", e => e.preventDefault());
        // Electron shows no right-click menu by itself, so pasting the key with the mouse did nothing.
        win.webContents.on("context-menu", (_e, { isEditable, editFlags: f }) => {
            if (!isEditable) return;
            Menu.buildFromTemplate([
                { role: "cut", enabled: f.canCut },
                { role: "copy", enabled: f.canCopy },
                { role: "paste", enabled: f.canPaste },
                { type: "separator" },
                { role: "selectAll", enabled: f.canSelectAll },
            ]).popup({ window: win });
        });
    });
    app.on("window-all-closed", () => app.quit());

    ipcMain.handle("status", () => flow.status(ctx));
    ipcMain.handle("install", async (event, opts) => {
        if (!takeLock()) return { error: "Lyusic is already busy fixing Spotify in the background. Try again in a minute." };
        try {
            const r = await flow.install(ctx, opts, step => { log("install.log", step); event.sender.send("step", step); });
            return r;
        } catch (e) {
            log("install.log", `error: ${e.message}`);
            return { error: e.message };
        } finally {
            dropLock();
        }
    });
    ipcMain.handle("openExternal", (_e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });
    ipcMain.handle("openSpotify", () => spotify.start());
}
