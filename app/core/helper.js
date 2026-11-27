// The background repair: Windows Task Scheduler / macOS LaunchAgent runs `Lyusic --repair`
// at logon and every 5 minutes, so a Spotify update that removes Lyusic gets undone by itself.
// The task definition is Subline's, which registers without administrator rights.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ex = require("./exec");

const TASK_NAME = "\\Lyusic\\Repair";
const AGENT_LABEL = "page.lyusic.repair";
const INTERVAL_MINUTES = 5;

const xml = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function taskXml(exePath) {
    return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Lyusic</Author>
    <Description>Keeps Lyusic working when Spotify updates itself.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
    <TimeTrigger>
      <StartBoundary>2020-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT${INTERVAL_MINUTES}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(exePath)}</Command>
      <Arguments>--repair</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function agentPlist(exePath) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(exePath)}</string><string>--repair</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${INTERVAL_MINUTES * 60}</integer>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/**
 * Returns how the repair was registered. Windows tries, in order: the full task (logon + every
 * 5 minutes), Subline's fallback when Task Scheduler refuses that definition (every 5 minutes),
 * and finally a run-at-sign-in entry in the user's own registry, which Windows always allows.
 */
async function register(exePath, workDir) {
    if (process.platform === "win32") {
        fs.mkdirSync(workDir, { recursive: true });
        const file = path.join(workDir, "repair-task.xml");
        // Task Scheduler wants UTF-16 with a byte-order mark.
        fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(exePath), "utf16le")]));
        const full = await ex.run("schtasks", ["/Create", "/TN", TASK_NAME, "/XML", file, "/F"]);
        fs.rmSync(file, { force: true });
        if (full.code === 0 && await isRegistered()) return "task";
        const simple = await ex.run("schtasks", ["/Create", "/TN", TASK_NAME, "/TR", `"${exePath}" --repair`, "/SC", "MINUTE", "/MO", String(INTERVAL_MINUTES), "/F"]);
        if (simple.code === 0 && await isRegistered()) return "simple task";
        const run = await ex.run("reg", ["add", RUN_KEY, "/v", "Lyusic", "/t", "REG_SZ", "/d", `"${exePath}" --repair`, "/f"]);
        if (run.code === 0) return "sign-in";
        throw new Error(`Could not set up the background repair.\n${full.out}\n${simple.out}\n${run.out}`);
    }
    const dir = path.join(os.homedir(), "Library", "LaunchAgents");
    const file = path.join(dir, `${AGENT_LABEL}.plist`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, agentPlist(exePath));
    const domain = `gui/${process.getuid()}`;
    await ex.run("launchctl", ["bootout", domain, file]); // replace an older one; fails harmlessly if none
    const r = await ex.run("launchctl", ["bootstrap", domain, file]);
    if (r.code !== 0 && !(await isRegistered())) throw new Error(`Could not set up the background repair.\n${r.out}`);
    return "launch agent";
}

/** Remove every way register() may have used. Never throws: an uninstall must finish. */
async function unregister() {
    if (process.platform === "win32") {
        await ex.run("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"]);
        await ex.run("reg", ["delete", RUN_KEY, "/v", "Lyusic", "/f"]);
        return;
    }
    const file = path.join(os.homedir(), "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);
    await ex.run("launchctl", ["bootout", `gui/${process.getuid()}`, file]);
    fs.rmSync(file, { force: true });
}

async function isRegistered() {
    if (process.platform === "win32") return (await ex.run("schtasks", ["/Query", "/TN", TASK_NAME])).code === 0;
    return (await ex.run("launchctl", ["print", `gui/${process.getuid()}/${AGENT_LABEL}`])).code === 0;
}

module.exports = { register, unregister, isRegistered, taskXml, agentPlist, TASK_NAME, AGENT_LABEL };
