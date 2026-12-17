import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDaemonCli } from "../src/cli/daemon.js";
import { runDoctorCli } from "../src/cli/inspect.js";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { DaemonFactoryEngine } from "../src/daemon/factory-engine.js";
import { DaemonFactoryStore } from "../src/daemon/factory-store.js";
import { DecisionStore } from "../src/decisions/store.js";
import {
  buildDesktopNotificationCommand,
  detectLinuxHost,
  getOmarchyShellPluginStatus,
  getSystemdUserServiceStatus,
  installOmarchyShellPlugin,
  installSystemdUserService,
  OMARCHY_PLUGIN_ID,
  parseOsRelease,
  renderSystemdUserServiceUnit,
  resolveBundledOmarchyPluginDir,
  resolveOmarchyPluginInstallDir,
  resolveSystemdUserUnitPath,
  sendDesktopNotification,
  SYSTEMD_USER_SERVICE_NAME,
  uninstallOmarchyShellPlugin,
  uninstallSystemdUserService,
  type LinuxHostInfo,
} from "../src/linux/omarchy.js";
import { MeshStore } from "../src/mesh/store.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Linux & Omarchy host detection", () => {
  it("parses os-release quoted values and ID_LIKE lists", () => {
    const parsed = parseOsRelease(`
# comment
NAME="Omarchy"
ID=omarchy
ID_LIKE="arch"
PRETTY_NAME='Omarchy 4.6.1'
VERSION_ID="4.6.1"
`);
    expect(parsed).toEqual({
      id: "omarchy",
      idLike: ["arch"],
      name: "Omarchy",
      prettyName: "Omarchy 4.6.1",
      versionId: "4.6.1",
    });
  });

  it("detects Omarchy, Arch, Ubuntu, and non-Linux hosts accurately", () => {
    const root = makeTempDir("pf-omarchy-detect-");
    const omarchyRelease = path.join(root, "os-release-omarchy");
    const archRelease = path.join(root, "os-release-arch");
    const ubuntuRelease = path.join(root, "os-release-ubuntu");
    fs.writeFileSync(omarchyRelease, 'ID=omarchy\nID_LIKE=arch\nVERSION_ID="4.6.1"\n');
    fs.writeFileSync(archRelease, 'ID=arch\nPRETTY_NAME="Arch Linux"\n');
    fs.writeFileSync(ubuntuRelease, 'ID=ubuntu\nID_LIKE=debian\n');

    const omarchyHost = detectLinuxHost({
      platform: "linux",
      osReleasePath: omarchyRelease,
      env: {
        WAYLAND_DISPLAY: "wayland-1",
        HYPRLAND_INSTANCE_SIGNATURE: "abc123",
        UWSM_FINALIZE_VARNAMES: "WAYLAND_DISPLAY",
        OMARCHY_PATH: root,
      },
      commandExists: (bin) =>
        ["omarchy", "omarchy-shell", "omarchy-notification-send", "systemctl", "wl-copy", "bwrap"].includes(bin),
      dirExists: (dir) => dir === root,
    });
    expect(omarchyHost.isLinux).toBe(true);
    expect(omarchyHost.isArchLike).toBe(true);
    expect(omarchyHost.isOmarchy).toBe(true);
    expect(omarchyHost.wayland).toBe(true);
    expect(omarchyHost.hyprland).toBe(true);
    expect(omarchyHost.uwsm).toBe(true);
    expect(omarchyHost.hasOmarchyNotify).toBe(true);

    const archHost = detectLinuxHost({
      platform: "linux",
      osReleasePath: archRelease,
      env: {},
      commandExists: (bin) => bin === "bwrap" || bin === "systemctl",
      dirExists: () => false,
    });
    expect(archHost.isLinux).toBe(true);
    expect(archHost.isArchLike).toBe(true);
    expect(archHost.isOmarchy).toBe(false);

    const ubuntuHost = detectLinuxHost({
      platform: "linux",
      osReleasePath: ubuntuRelease,
      env: {},
      commandExists: () => false,
      dirExists: () => false,
    });
    expect(ubuntuHost.isArchLike).toBe(false);
    expect(ubuntuHost.isOmarchy).toBe(false);

    const darwinHost = detectLinuxHost({ platform: "darwin" });
    expect(darwinHost.isLinux).toBe(false);
    expect(darwinHost.isOmarchy).toBe(false);
    expect(darwinHost.hasSystemctl).toBe(false);
  });
});

describe("Desktop notification hardening", () => {
  const omarchyHost: LinuxHostInfo = {
    platform: "linux",
    isLinux: true,
    isArchLike: true,
    isOmarchy: true,
    osRelease: { id: "omarchy", idLike: ["arch"] },
    wayland: true,
    hyprland: true,
    uwsm: true,
    hasOmarchyCli: true,
    hasOmarchyShell: true,
    hasOmarchyNotify: true,
    hasNotifySend: true,
    hasSystemctl: true,
    hasWlCopy: true,
    hasBwrap: true,
  };

  const notifySendHost: LinuxHostInfo = {
    ...omarchyHost,
    isOmarchy: false,
    hasOmarchyCli: false,
    hasOmarchyShell: false,
    hasOmarchyNotify: false,
  };

  it("defends omarchy-notification-send against dash-leading option injection and control chars", () => {
    const cmd = buildDesktopNotificationCommand(
      {
        title: "--sticky\n\t--exec\x07 malicious",
        body: "--action exploit\r\nnext\x00line",
        urgency: "critical",
        glyph: "󰅚",
        sticky: true,
      },
      omarchyHost,
    );
    expect(cmd).toBeDefined();
    expect(cmd!.command).toBe("omarchy-notification-send");
    expect(cmd!.title.startsWith("pi-fabric: --sticky")).toBe(true);
    expect(cmd!.title).not.toMatch(/[\r\n\t\x00-\x1f]/);
    expect(cmd!.body!.startsWith("msg: --action")).toBe(true);
    expect(cmd!.body!).not.toMatch(/[\r\n\t\x00-\x1f]/);
    expect(cmd!.args).toEqual([
      "--app-name",
      "pi-fabric",
      "-u",
      "critical",
      "-g",
      "󰅚",
      "--sticky",
      cmd!.title,
      cmd!.body!,
    ]);
  });

  it("falls back to notify-send with `--` terminator and returns undefined off-Linux", () => {
    const longTitle = "x".repeat(200);
    const cmd = sendDesktopNotification(
      {
        title: longTitle,
        body: "b".repeat(500),
        transient: true,
      },
      { host: notifySendHost, dryRun: true },
    );
    expect(cmd).toBeDefined();
    expect(cmd!.command).toBe("notify-send");
    expect(cmd!.title.length).toBeLessThanOrEqual(140);
    expect(cmd!.body!.length).toBeLessThanOrEqual(400);
    expect(cmd!.args).toContain("--");

    const macCmd = sendDesktopNotification(
      { title: "ignored" },
      { host: detectLinuxHost({ platform: "darwin" }), dryRun: true },
    );
    expect(macCmd).toBeUndefined();
  });

  it("sanitizes category metadata and passes --category to notify-send", () => {
    const clean = buildDesktopNotificationCommand(
      {
        title: "Factory breaker opened",
        body: "repo paused",
        urgency: "critical",
        category: "factory.breaker",
      },
      notifySendHost,
    );
    expect(clean).toBeDefined();
    expect(clean!.category).toBe("factory.breaker");
    expect(clean!.args).toEqual([
      "-a",
      "pi-fabric",
      "-u",
      "critical",
      "--category",
      "factory.breaker",
      "--",
      "Factory breaker opened",
      "repo paused",
    ]);

    const hostile = buildDesktopNotificationCommand(
      {
        title: "Oracle tampered",
        category: "--factory.oracle\x1b[31m\r\n\x07\t",
      },
      notifySendHost,
    );
    expect(hostile).toBeDefined();
    expect(hostile!.category).toBe("factory.oracle");
    expect(hostile!.args).toContain("--category");
    const catIndex = hostile!.args.indexOf("--category");
    expect(hostile!.args[catIndex + 1]).toBe("factory.oracle");

    const allDash = buildDesktopNotificationCommand(
      {
        title: "Ignored category",
        category: "---\x1b[0m",
      },
      notifySendHost,
    );
    expect(allDash).toBeDefined();
    expect(allDash!.category).toBeUndefined();
    expect(allDash!.args).not.toContain("--category");

    const omarchyCmd = buildDesktopNotificationCommand(
      {
        title: "Merge parked",
        category: "factory.merge_parked",
        urgency: "critical",
      },
      omarchyHost,
    );
    expect(omarchyCmd).toBeDefined();
    expect(omarchyCmd!.command).toBe("omarchy-notification-send");
    expect(omarchyCmd!.category).toBe("factory.merge_parked");
    expect(omarchyCmd!.args).not.toContain("--category");
  });
});

describe("systemd --user service & Omarchy plugin helpers", () => {
  it("renders a Hyprland-safe, bwrap-compatible systemd unit with escaped args", () => {
    const root = makeTempDir("pf-systemd-");
    const stateDir = path.join(root, "state 100%");
    const bootstrapPath = path.join(root, "pi fabric", "bootstrap.js");
    const expectedBootstrap = path
      .resolve(bootstrapPath)
      .replace(/%/g, "%%")
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"');
    const unit = renderSystemdUserServiceUnit({
      nodeExecutable: "/usr/bin/node",
      bootstrapPath,
      stateDir,
      maxShards: 4,
      desktopNotifications: true,
    });
    expect(unit).toContain("After=graphical-session.target network-online.target");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("Environment=PI_FABRIC_DAEMON_MANAGED=systemd");
    expect(unit).toContain("Environment=PI_FABRIC_DESKTOP_NOTIFICATIONS=1");
    expect(unit).toContain("--idle-exit-ms 0");
    expect(unit).toContain("--max-shards 4");
    expect(unit).toContain("--desktop-notifications");
    expect(unit).toContain(`"${expectedBootstrap}"`);
    expect(unit).toContain("100%%");
    expect(unit).not.toContain("PartOf=graphical-session.target");
    expect(unit).not.toContain("NoNewPrivileges=yes");
  });

  it("installs, inspects, and removes the systemd unit in an isolated dir", () => {
    const unitDir = makeTempDir("pf-unit-dir-");
    expect(path.basename(resolveSystemdUserUnitPath({ unitDir }))).toBe(SYSTEMD_USER_SERVICE_NAME);

    const installed = installSystemdUserService({ unitDir, enable: false, idleExitMs: 0 });
    expect(installed.written).toBe(true);
    expect(fs.existsSync(installed.unitPath)).toBe(true);

    const status = getSystemdUserServiceStatus({ unitDir });
    expect(status.installed).toBe(true);
    expect(status.unitPath).toBe(installed.unitPath);

    const removed = uninstallSystemdUserService({ unitDir, disable: false });
    expect(removed.removed).toBe(true);
    expect(fs.existsSync(installed.unitPath)).toBe(false);
  });

  it("packages a safe, validated Omarchy Quickshell bar widget plugin and installs into temp dirs", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as {
      files?: string[];
    };
    expect(pkg.files).toContain("contrib/");

    const sourceDir = resolveBundledOmarchyPluginDir();
    expect(fs.existsSync(path.join(sourceDir, "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(sourceDir, "BarWidget.qml"))).toBe(true);
    expect(fs.existsSync(path.join(sourceDir, "i18n", "en.json"))).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, "manifest.json"), "utf8")) as {
      schemaVersion: number;
      id: string;
      kinds: string[];
      entryPoints: Record<string, string>;
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.id).toBe(OMARCHY_PLUGIN_ID);
    expect(manifest.kinds).toContain("bar-widget");
    expect(manifest.entryPoints.barWidget).toBe("BarWidget.qml");

    const strings = JSON.parse(fs.readFileSync(path.join(sourceDir, "i18n", "en.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(strings["metric.jobs"]).toEqual({
      one: "%1 active job (%2 queued, %3 dead-letter)",
      other: "%1 active jobs (%2 queued, %3 dead-letter)",
    });
    expect(strings["tooltip.factory"]).toBe(
      "%1 open breakers, %2 parked worktrees, %3 waiting deps, %4 spend",
    );
    expect(strings["metric.factory.alerts"]).toBe(
      "Open breakers: %1 · Parked worktrees: %2",
    );
    expect(strings["metric.factory.ops"]).toBe(
      "Waiting deps: %1 · Rolling spend: %2",
    );

    const qml = fs.readFileSync(path.join(sourceDir, "BarWidget.qml"), "utf8");
    const textElements = qml.match(/\bText\s*\{[\s\S]*?\n\s*\}/g) ?? [];
    expect(textElements.length).toBeGreaterThanOrEqual(7);
    for (const block of textElements) {
      expect(block).toContain("textFormat: Text.PlainText");
    }
    expect(qml).toContain("function close()");
    expect(qml).toContain("function sanitizePlain(");
    expect(qml).toContain("function clampFloat(");
    expect(qml).toContain("root.openBreakers");
    expect(qml).toContain("root.rollingSpendUsd");
    expect(qml).toContain("root.parkedWorktrees");
    expect(qml).toContain("root.waitingDepsJobs");
    expect(qml).toContain("Commons.Color.urgent");
    expect(qml).toContain("65536");
    expect(qml).not.toMatch(/^\s*property\s+\w+\s+(?:state|visible|enabled|width|opacity)\b/m);
    expect(qml).not.toMatch(/["'](?:bash|sh|zsh)["']\s*,\s*["']-c["']/);

    const pluginParent = makeTempDir("pf-omarchy-plugin-");
    expect(resolveOmarchyPluginInstallDir({ targetDir: pluginParent })).toBe(
      path.join(pluginParent, OMARCHY_PLUGIN_ID),
    );
    const installRes = installOmarchyShellPlugin({ targetDir: pluginParent, reload: false });
    expect(installRes.installed).toBe(true);
    expect(fs.existsSync(path.join(installRes.targetDir, "BarWidget.qml"))).toBe(true);

    const status = getOmarchyShellPluginStatus({ targetDir: pluginParent });
    expect(status.installed).toBe(true);
    expect(status.manifestVersion).toBe("1.0.0");

    const uninstallRes = uninstallOmarchyShellPlugin({ targetDir: pluginParent, reload: false });
    expect(uninstallRes.removed).toBe(true);
    expect(fs.existsSync(installRes.targetDir)).toBe(false);
  });
});

describe("Daemon factory notifications & config", () => {
  it("keeps desktopNotifications unset by default and normalizes explicit values", () => {
    expect(DEFAULT_FABRIC_CONFIG.agents.sharedDaemon?.desktopNotifications).toBeUndefined();
    const cfg = normalizeFabricConfig({
      agents: { sharedDaemon: { desktopNotifications: true } },
    });
    expect(cfg.agents.sharedDaemon?.desktopNotifications).toBe(true);
  });

  it("fires onJobSettled on Completed and terminal DeadLetter, not RetryWait", async () => {
    const dir = makeTempDir("pf-factory-notify-");
    const store = await DaemonFactoryStore.open(path.join(dir, "factory.sqlite"));
    const settledStatuses: string[] = [];
    let attempt = 0;

    const engine = new DaemonFactoryEngine({
      store,
      stateDir: dir,
      tickMs: 25,
      runPromptJob: async (job) => {
        if (job.payload.prompt === "fail-twice") {
          attempt += 1;
          throw new Error(`boom-${attempt}`);
        }
        return { result: "ok" };
      },
      runActorTurn: async () => ({ result: "ok" }),
      onJobSettled: (job) => {
        settledStatuses.push(`${job.id}:${job.status}`);
        if (job.status === "Completed") {
          throw new Error("listener error must be swallowed");
        }
      },
    });
    engine.start();
    const waitSettled = async (jobId: string, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const j = engine.getJob(jobId);
        if (j && (j.status === "Completed" || j.status === "DeadLetter" || j.status === "Cancelled")) {
          return j;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for job ${jobId}`);
    };
    try {
      const okJob = engine.enqueueJob({ prompt: "hello", cwd: dir, maxAttempts: 1 });
      const done = await waitSettled(okJob.id);
      expect(done.status).toBe("Completed");

      const failJob = engine.enqueueJob({ prompt: "fail-twice", cwd: dir, maxAttempts: 2 });
      const dead = await waitSettled(failJob.id);
      expect(dead.status).toBe("DeadLetter");

      expect(settledStatuses).toEqual([`${okJob.id}:Completed`, `${failJob.id}:DeadLetter`]);
      expect(settledStatuses.some((entry) => entry.includes("RetryWait"))).toBe(false);
    } finally {
      await engine.stop();
      store.close();
    }
  });
});

describe("CLI integration: daemon service, omarchy, widget, and doctor", () => {
  it("runs service, omarchy, widget (with open decisions), and doctor without touching real ~/.config", async () => {
    const tmp = makeTempDir("pf-cli-omarchy-");
    const unitDir = path.join(tmp, "systemd-user");
    const pluginDir = path.join(tmp, "omarchy-plugins");
    const stateDir = path.join(tmp, "daemon-state");
    const runtimeDir = path.join(tmp, "daemon-runtime");
    const agentDir = path.join(tmp, "agent");
    const cwd = path.join(tmp, "repo");
    const meshRoot = path.join(cwd, ".pi", "fabric", "mesh");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(meshRoot, { recursive: true });

    const decisionStore = new DecisionStore(new MeshStore(meshRoot, 256 * 1024, 500), {
      id: "agent:test",
      name: "test",
      kind: "main",
    });
    await decisionStore.raise({ title: "Approve deployment?", holder: "user" });

    const captureStdout = async (fn: () => Promise<number>): Promise<{ code: number; out: string }> => {
      let out = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await fn();
        return { code, out };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const svcDry = await captureStdout(() =>
      runDaemonCli(["service", "install", "--dry-run", "--unit-dir", unitDir, "--desktop-notifications", "--json"]),
    );
    expect(svcDry.code).toBe(0);
    const svcParsed = JSON.parse(svcDry.out) as { written: boolean; unitContent: string };
    expect(svcParsed.written).toBe(false);
    expect(svcParsed.unitContent).toContain("--desktop-notifications");

    const pluginInstall = await captureStdout(() =>
      runDaemonCli(["omarchy", "install-plugin", "--target-dir", pluginDir, "--no-reload", "--json"]),
    );
    expect(pluginInstall.code).toBe(0);
    expect(fs.existsSync(path.join(pluginDir, OMARCHY_PLUGIN_ID, "BarWidget.qml"))).toBe(true);

    const widgetRes = await captureStdout(() =>
      runDaemonCli([
        "widget",
        "--agent-dir",
        agentDir,
        "--runtime-dir",
        runtimeDir,
        "--state-dir",
        stateDir,
        "--mesh-root",
        meshRoot,
        "--json",
      ]),
    );
    expect(widgetRes.code).toBe(0);
    const widget = JSON.parse(widgetRes.out) as { running: boolean; openDecisions: number };
    expect(widget.running).toBe(false);
    expect(widget.openDecisions).toBe(1);

    const pluginRemove = await captureStdout(() =>
      runDaemonCli(["omarchy", "uninstall-plugin", "--target-dir", pluginDir, "--no-reload", "--json"]),
    );
    expect(pluginRemove.code).toBe(0);
    expect(fs.existsSync(path.join(pluginDir, OMARCHY_PLUGIN_ID))).toBe(false);

    let doctorOut = "";
    const doctorCode = await runDoctorCli(
      ["--cwd", cwd, "--agent-dir", agentDir, "--runtime-dir", runtimeDir, "--state-dir", stateDir, "--json"],
      {
        stdout: { write: (chunk: string) => { doctorOut += chunk; return true; } },
        stderr: { write: () => true },
        env: { ...process.env, XDG_CONFIG_HOME: tmp },
        cwd,
      },
    );
    expect(doctorCode).toBe(0);
    const report = JSON.parse(doctorOut) as { ok: boolean; checks: Array<{ name: string; ok: boolean }> };
    expect(report.ok).toBe(true);
    if (process.platform === "linux") {
      const linuxCheck = report.checks.find((c) => c.name === "linuxHost");
      expect(linuxCheck).toBeDefined();
      expect(linuxCheck!.ok).toBe(true);
    }
  });
});
