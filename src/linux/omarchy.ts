import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SYSTEMD_USER_SERVICE_NAME = "pi-fabric-daemon.service";
export const OMARCHY_PLUGIN_ID = "pi-fabric.daemon";

export interface OsReleaseInfo {
  id: string;
  idLike: string[];
  name?: string;
  prettyName?: string;
  versionId?: string;
}

export interface LinuxHostInfo {
  platform: NodeJS.Platform;
  isLinux: boolean;
  isArchLike: boolean;
  isOmarchy: boolean;
  osRelease: OsReleaseInfo;
  omarchyPath?: string;
  wayland: boolean;
  hyprland: boolean;
  uwsm: boolean;
  hasOmarchyCli: boolean;
  hasOmarchyShell: boolean;
  hasOmarchyNotify: boolean;
  hasNotifySend: boolean;
  hasSystemctl: boolean;
  hasWlCopy: boolean;
  hasBwrap: boolean;
}

type DesktopNotificationUrgency = "low" | "normal" | "critical";

export interface DesktopNotificationPayload {
  title: string;
  body?: string;
  appName?: string;
  urgency?: DesktopNotificationUrgency;
  category?: string;
  glyph?: string;
  transient?: boolean;
  sticky?: boolean;
}

export interface DesktopNotificationCommand {
  command: "omarchy-notification-send" | "notify-send";
  args: string[];
  title: string;
  body?: string;
  category?: string;
}

export interface SystemdUserServiceOptions {
  unitDir?: string;
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  maxShards?: number;
  idleExitMs?: number;
  desktopNotifications?: boolean;
  nodeExecutable?: string;
  bootstrapPath?: string;
  enable?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

const stripQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
};

const defaultCommandExists = (bin: string, env: NodeJS.ProcessEnv): boolean => {
  if (!bin) return false;
  if (path.isAbsolute(bin)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // Continue scanning PATH entries.
    }
  }
  return false;
};

const defaultDirExists = (dir: string): boolean => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

const sanitizePlainText = (raw: string | undefined, maxLen: number): string => {
  if (!raw) return "";
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
};

const sanitizeCategory = (raw: string | undefined): string =>
  sanitizePlainText(raw, 64)
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._:-]/g, "")
    .replace(/^-+/, "");

const escapeSystemdArg = (value: string): string => {
  const percentSafe = value.replace(/%/g, "%%");
  if (!/[\s"'\\]/.test(percentSafe)) return percentSafe;
  return `"${percentSafe.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};

const resolveConfigHome = (env: NodeJS.ProcessEnv = process.env): string => {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? path.resolve(xdg) : path.join(os.homedir(), ".config");
};

const resolveDaemonBootstrap = (explicitBootstrapPath?: string): { entry: string; needsStripTypes: boolean } => {
  if (explicitBootstrapPath) {
    const resolved = path.resolve(explicitBootstrapPath);
    return { entry: resolved, needsStripTypes: resolved.endsWith(".ts") };
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../daemon/bootstrap.js"),
    path.resolve(here, "../../dist/daemon/bootstrap.js"),
    path.resolve(here, "../daemon/bootstrap.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { entry: candidate, needsStripTypes: candidate.endsWith(".ts") };
    }
  }
  return { entry: candidates[0]!, needsStripTypes: false };
};

/** Parse /etc/os-release key/value pairs into normalized OS metadata. */
export function parseOsRelease(content: string): OsReleaseInfo {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = stripQuotes(trimmed.slice(eq + 1));
    map.set(key, val);
  }
  const id = (map.get("ID") ?? "").toLowerCase();
  const idLike = (map.get("ID_LIKE") ?? "")
    .toLowerCase()
    .split(/\s+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const name = map.get("NAME");
  const prettyName = map.get("PRETTY_NAME");
  const versionId = map.get("VERSION_ID");
  return {
    id,
    idLike,
    ...(name ? { name } : {}),
    ...(prettyName ? { prettyName } : {}),
    ...(versionId ? { versionId } : {}),
  };
}

/** Detect Linux, Arch, Omarchy, Wayland/Hyprland/UWSM, and desktop tool availability. */
export function detectLinuxHost(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  osReleasePath?: string;
  commandExists?: (bin: string) => boolean;
  dirExists?: (dir: string) => boolean;
} = {}): LinuxHostInfo {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      platform,
      isLinux: false,
      isArchLike: false,
      isOmarchy: false,
      osRelease: { id: "", idLike: [] },
      wayland: false,
      hyprland: false,
      uwsm: false,
      hasOmarchyCli: false,
      hasOmarchyShell: false,
      hasOmarchyNotify: false,
      hasNotifySend: false,
      hasSystemctl: false,
      hasWlCopy: false,
      hasBwrap: false,
    };
  }

  const env = options.env ?? process.env;
  const checkCmd = options.commandExists ?? ((bin: string) => defaultCommandExists(bin, env));
  const checkDir = options.dirExists ?? defaultDirExists;

  let osRelease: OsReleaseInfo = { id: "", idLike: [] };
  const releasePath = options.osReleasePath ?? "/etc/os-release";
  try {
    osRelease = parseOsRelease(fs.readFileSync(releasePath, "utf8"));
  } catch {
    // Minimal containers may omit /etc/os-release.
  }

  const omarchyCandidates = [
    env.OMARCHY_PATH?.trim(),
    "/usr/share/omarchy",
    path.join(os.homedir(), ".local", "share", "omarchy"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const omarchyPath = omarchyCandidates.find((candidate) => checkDir(candidate));

  const hasOmarchyCli = checkCmd("omarchy");
  const hasOmarchyShell = checkCmd("omarchy-shell");
  const hasOmarchyNotify = checkCmd("omarchy-notification-send");
  const hasNotifySend = checkCmd("notify-send");
  const hasSystemctl = checkCmd("systemctl");
  const hasWlCopy = checkCmd("wl-copy");
  const hasBwrap = checkCmd("bwrap");

  const isArchLike = osRelease.id === "arch" || osRelease.id === "omarchy" || osRelease.idLike.includes("arch");
  const isOmarchy = osRelease.id === "omarchy" || Boolean(omarchyPath) || hasOmarchyCli || hasOmarchyNotify;

  const wayland = Boolean(env.WAYLAND_DISPLAY?.trim()) || env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland";
  const hyprland =
    Boolean(env.HYPRLAND_INSTANCE_SIGNATURE?.trim()) ||
    env.XDG_CURRENT_DESKTOP?.toLowerCase().includes("hyprland") === true;
  const uwsm = Boolean(env.UWSM_FINALIZE_VARNAMES?.trim()) || Boolean(env.UWSM_WAIT_PID?.trim());

  return {
    platform,
    isLinux: true,
    isArchLike,
    isOmarchy,
    osRelease,
    ...(omarchyPath ? { omarchyPath } : {}),
    wayland,
    hyprland,
    uwsm,
    hasOmarchyCli,
    hasOmarchyShell,
    hasOmarchyNotify,
    hasNotifySend,
    hasSystemctl,
    hasWlCopy,
    hasBwrap,
  };
}

/** Build a sanitized notification command for Omarchy or generic Linux notify-send. */
export function buildDesktopNotificationCommand(
  payload: DesktopNotificationPayload,
  host: LinuxHostInfo = detectLinuxHost(),
): DesktopNotificationCommand | undefined {
  if (!host.isLinux) return undefined;

  const safeAppName = sanitizePlainText(payload.appName, 64) || "pi-fabric";
  let safeTitle = sanitizePlainText(payload.title, 140);
  if (!safeTitle) return undefined;

  let safeBody = sanitizePlainText(payload.body, 400);
  const urgency: DesktopNotificationUrgency =
    payload.urgency === "low" || payload.urgency === "normal" || payload.urgency === "critical"
      ? payload.urgency
      : "normal";
  const safeGlyph = sanitizePlainText(payload.glyph, 8);
  const safeCategory = sanitizeCategory(payload.category);

  if (host.hasOmarchyNotify) {
    // /usr/bin/omarchy-notification-send parses option flags even after positionals,
    // so ensure neither headline nor description begins with `-`.
    if (safeTitle.startsWith("-")) safeTitle = `${safeAppName}: ${safeTitle}`.slice(0, 140);
    if (safeBody.startsWith("-")) safeBody = `msg: ${safeBody}`.slice(0, 400);
    const args: string[] = ["--app-name", safeAppName, "-u", urgency];
    if (safeGlyph) args.push("-g", safeGlyph);
    if (payload.transient) args.push("--transient");
    if (payload.sticky) args.push("--sticky");
    args.push(safeTitle);
    if (safeBody) args.push(safeBody);
    return {
      command: "omarchy-notification-send",
      args,
      title: safeTitle,
      ...(safeBody ? { body: safeBody } : {}),
      ...(safeCategory ? { category: safeCategory } : {}),
    };
  }

  if (host.hasNotifySend) {
    const args: string[] = ["-a", safeAppName, "-u", urgency];
    if (safeCategory) args.push("--category", safeCategory);
    if (payload.transient) args.push("-h", "int:transient:1");
    args.push("--", safeTitle);
    if (safeBody) args.push(safeBody);
    return {
      command: "notify-send",
      args,
      title: safeTitle,
      ...(safeBody ? { body: safeBody } : {}),
      ...(safeCategory ? { category: safeCategory } : {}),
    };
  }

  return undefined;
}

/** Dispatch a best-effort desktop notification on Linux without throwing. */
export function sendDesktopNotification(
  payload: DesktopNotificationPayload,
  options: { host?: LinuxHostInfo; dryRun?: boolean } = {},
): DesktopNotificationCommand | undefined {
  const cmd = buildDesktopNotificationCommand(payload, options.host ?? detectLinuxHost());
  if (!cmd) return undefined;
  if (options.dryRun) return cmd;
  try {
    const child = spawn(cmd.command, cmd.args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => {
      // Best-effort notification: ignore missing desktop bus or spawn errors.
    });
    child.unref();
  } catch {
    // Ignore synchronous spawn failures.
  }
  return cmd;
}

/** Resolve the path to the user systemd service unit for pi-fabric daemon. */
export function resolveSystemdUserUnitPath(options: { unitDir?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const dir = options.unitDir
    ? path.resolve(options.unitDir)
    : path.join(resolveConfigHome(options.env), "systemd", "user");
  return path.join(dir, SYSTEMD_USER_SERVICE_NAME);
}

/** Render a systemd --user service unit suitable for Arch and Omarchy sessions. */
export function renderSystemdUserServiceUnit(options: SystemdUserServiceOptions = {}): string {
  const nodeBin = options.nodeExecutable ?? process.execPath;
  const bootstrap = resolveDaemonBootstrap(options.bootstrapPath);
  const args: string[] = [
    ...(bootstrap.needsStripTypes ? ["--experimental-strip-types"] : []),
    bootstrap.entry,
    "--idle-exit-ms",
    String(Math.max(0, Math.trunc(options.idleExitMs ?? 0))),
  ];
  if (options.agentDir) args.push("--agent-dir", path.resolve(options.agentDir));
  if (options.runtimeDir) args.push("--runtime-dir", path.resolve(options.runtimeDir));
  if (options.stateDir) args.push("--state-dir", path.resolve(options.stateDir));
  if (options.maxShards !== undefined) {
    args.push("--max-shards", String(Math.max(1, Math.min(32, Math.trunc(options.maxShards)))));
  }
  if (options.desktopNotifications) args.push("--desktop-notifications");

  const execStart = [escapeSystemdArg(nodeBin), ...args.map(escapeSystemdArg)].join(" ");
  const lines = [
    "[Unit]",
    "Description=pi-fabric shared durable daemon",
    "After=graphical-session.target network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartForceExitStatus=75",
    "SuccessExitStatus=75",
    "RestartSec=3",
    "TimeoutStopSec=15",
    "KillMode=mixed",
    "Environment=PI_FABRIC_DAEMON_MANAGED=systemd",
    ...(options.desktopNotifications ? ["Environment=PI_FABRIC_DESKTOP_NOTIFICATIONS=1"] : []),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

/** Install (and optionally enable/start) the systemd --user daemon unit. */
export function installSystemdUserService(options: SystemdUserServiceOptions = {}): {
  unitPath: string;
  unitContent: string;
  written: boolean;
  enabled: boolean;
  warnings: string[];
} {
  const unitPath = resolveSystemdUserUnitPath(options);
  const unitContent = renderSystemdUserServiceUnit(options);
  const warnings: string[] = [];

  if (options.dryRun) {
    return { unitPath, unitContent, written: false, enabled: false, warnings };
  }

  fs.mkdirSync(path.dirname(unitPath), { recursive: true, mode: 0o755 });
  fs.writeFileSync(unitPath, unitContent, { encoding: "utf8", mode: 0o644 });

  let enabled = false;
  if (options.enable !== false) {
    const host = detectLinuxHost(options.env ? { env: options.env } : {});
    if (!host.isLinux || !host.hasSystemctl) {
      warnings.push("systemctl is unavailable; unit written without running systemctl --user enable --now.");
    } else {
      const reload = spawnSync("systemctl", ["--user", "daemon-reload"], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
      if (reload.status !== 0) {
        warnings.push(`systemctl --user daemon-reload failed: ${(reload.stderr || reload.stdout || "unknown error").trim()}`);
      } else {
        const enableRes = spawnSync("systemctl", ["--user", "enable", "--now", SYSTEMD_USER_SERVICE_NAME], {
          encoding: "utf8",
          env: options.env ?? process.env,
        });
        if (enableRes.status !== 0) {
          warnings.push(
            `systemctl --user enable --now failed: ${(enableRes.stderr || enableRes.stdout || "unknown error").trim()}`,
          );
        } else {
          enabled = true;
        }
      }
    }
  }

  return { unitPath, unitContent, written: true, enabled, warnings };
}

/** Disable and remove the systemd --user daemon unit. */
export function uninstallSystemdUserService(options: {
  unitDir?: string;
  disable?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): {
  unitPath: string;
  existed: boolean;
  removed: boolean;
  warnings: string[];
} {
  const unitPath = resolveSystemdUserUnitPath(options);
  const existed = fs.existsSync(unitPath);
  const warnings: string[] = [];

  if (options.dryRun) {
    return { unitPath, existed, removed: false, warnings };
  }

  if (options.disable !== false) {
    const host = detectLinuxHost(options.env ? { env: options.env } : {});
    if (host.isLinux && host.hasSystemctl) {
      const disableRes = spawnSync("systemctl", ["--user", "disable", "--now", SYSTEMD_USER_SERVICE_NAME], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
      if (disableRes.status !== 0 && existed) {
        warnings.push(
          `systemctl --user disable --now skipped/failed: ${(disableRes.stderr || disableRes.stdout || "").trim() || "unavailable"}`,
        );
      }
    }
  }

  let removed = false;
  if (existed) {
    fs.rmSync(unitPath, { force: true });
    removed = true;
    const host = detectLinuxHost(options.env ? { env: options.env } : {});
    if (host.isLinux && host.hasSystemctl) {
      spawnSync("systemctl", ["--user", "daemon-reload"], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
    }
  }

  return { unitPath, existed, removed, warnings };
}

/** Inspect whether the systemd --user unit exists and query systemctl state when available. */
export function getSystemdUserServiceStatus(options: {
  unitDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): {
  unitPath: string;
  installed: boolean;
  enabledState?: string;
  activeState?: string;
} {
  const unitPath = resolveSystemdUserUnitPath(options);
  const installed = fs.existsSync(unitPath);
  const host = detectLinuxHost(options.env ? { env: options.env } : {});
  if (!host.isLinux || !host.hasSystemctl || !installed) {
    return { unitPath, installed };
  }
  const enabled = spawnSync("systemctl", ["--user", "is-enabled", SYSTEMD_USER_SERVICE_NAME], {
    encoding: "utf8",
    env: options.env ?? process.env,
  });
  const active = spawnSync("systemctl", ["--user", "is-active", SYSTEMD_USER_SERVICE_NAME], {
    encoding: "utf8",
    env: options.env ?? process.env,
  });
  const enabledState = (enabled.stdout || enabled.stderr || "").trim();
  const activeState = (active.stdout || active.stderr || "").trim();
  return {
    unitPath,
    installed,
    ...(enabledState ? { enabledState } : {}),
    ...(activeState ? { activeState } : {}),
  };
}

/** Locate the bundled contrib/omarchy/pi-fabric.daemon directory in the package. */
export function resolveBundledOmarchyPluginDir(): string {
  const start = path.dirname(fileURLToPath(import.meta.url));
  let cur = start;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(cur, "contrib", "omarchy", OMARCHY_PLUGIN_ID);
    if (fs.existsSync(path.join(candidate, "manifest.json"))) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(start, "../../contrib/omarchy", OMARCHY_PLUGIN_ID);
}

/** Resolve the destination directory for the Omarchy shell plugin. */
export function resolveOmarchyPluginInstallDir(options: {
  targetDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  if (options.targetDir) {
    const resolved = path.resolve(options.targetDir);
    return path.basename(resolved) === OMARCHY_PLUGIN_ID ? resolved : path.join(resolved, OMARCHY_PLUGIN_ID);
  }
  return path.join(resolveConfigHome(options.env), "omarchy", "plugins", OMARCHY_PLUGIN_ID);
}

/** Copy the bundled Omarchy bar plugin into the user's Omarchy plugin directory. */
export function installOmarchyShellPlugin(options: {
  targetDir?: string;
  sourceDir?: string;
  reload?: boolean;
  putOnBar?: boolean;
  section?: "left" | "center" | "right";
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): {
  pluginId: string;
  sourceDir: string;
  targetDir: string;
  installed: boolean;
  reloaded: boolean;
  addedToBar: boolean;
  warnings: string[];
} {
  const sourceDir = options.sourceDir ? path.resolve(options.sourceDir) : resolveBundledOmarchyPluginDir();
  const targetDir = resolveOmarchyPluginInstallDir({
    ...(options.targetDir ? { targetDir: options.targetDir } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const warnings: string[] = [];

  if (!fs.existsSync(path.join(sourceDir, "manifest.json")) || !fs.existsSync(path.join(sourceDir, "BarWidget.qml"))) {
    throw new Error(`Bundled Omarchy plugin assets missing under ${sourceDir}`);
  }

  if (options.dryRun) {
    return {
      pluginId: OMARCHY_PLUGIN_ID,
      sourceDir,
      targetDir,
      installed: false,
      reloaded: false,
      addedToBar: false,
      warnings,
    };
  }

  fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o755 });
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.cpSync(sourceDir, targetDir, { recursive: true });

  const host = detectLinuxHost(options.env ? { env: options.env } : {});
  let reloaded = false;
  if (options.reload !== false) {
    if (!host.isLinux || !host.hasOmarchyShell) {
      warnings.push("omarchy-shell not found on PATH; plugin files installed without triggering live reload.");
    } else {
      const reloadRes = spawnSync("omarchy-shell", ["shell", "reloadPlugins"], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
      if (reloadRes.status === 0) {
        reloaded = true;
      } else {
        warnings.push(
          `omarchy-shell shell reloadPlugins failed: ${(reloadRes.stderr || reloadRes.stdout || "unknown error").trim()}`,
        );
      }
    }
  }

  let addedToBar = false;
  if (options.putOnBar) {
    const section = options.section ?? "right";
    if (!host.isLinux || !host.hasOmarchyCli) {
      warnings.push("omarchy CLI not found on PATH; skipped placing widget on the bar.");
    } else {
      const putRes = spawnSync("omarchy", ["bar", "put", OMARCHY_PLUGIN_ID, "--section", section], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
      if (putRes.status === 0) {
        addedToBar = true;
      } else {
        warnings.push(`omarchy bar put failed: ${(putRes.stderr || putRes.stdout || "unknown error").trim()}`);
      }
    }
  }

  return {
    pluginId: OMARCHY_PLUGIN_ID,
    sourceDir,
    targetDir,
    installed: true,
    reloaded,
    addedToBar,
    warnings,
  };
}

/** Remove the installed Omarchy bar plugin directory and reload plugins if available. */
export function uninstallOmarchyShellPlugin(options: {
  targetDir?: string;
  reload?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): {
  pluginId: string;
  targetDir: string;
  existed: boolean;
  removed: boolean;
  reloaded: boolean;
  warnings: string[];
} {
  const targetDir = resolveOmarchyPluginInstallDir({
    ...(options.targetDir ? { targetDir: options.targetDir } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (path.basename(targetDir) !== OMARCHY_PLUGIN_ID) {
    throw new Error(`Refusing to remove non-plugin directory: ${targetDir}`);
  }
  const existed = fs.existsSync(targetDir);
  const warnings: string[] = [];
  if (options.dryRun) {
    return {
      pluginId: OMARCHY_PLUGIN_ID,
      targetDir,
      existed,
      removed: false,
      reloaded: false,
      warnings,
    };
  }

  let removed = false;
  if (existed) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    removed = true;
  }

  let reloaded = false;
  if (removed && options.reload !== false) {
    const host = detectLinuxHost(options.env ? { env: options.env } : {});
    if (host.isLinux && host.hasOmarchyShell) {
      const reloadRes = spawnSync("omarchy-shell", ["shell", "reloadPlugins"], {
        encoding: "utf8",
        env: options.env ?? process.env,
      });
      if (reloadRes.status === 0) {
        reloaded = true;
      } else {
        warnings.push(
          `omarchy-shell shell reloadPlugins failed: ${(reloadRes.stderr || reloadRes.stdout || "unknown error").trim()}`,
        );
      }
    }
  }

  return {
    pluginId: OMARCHY_PLUGIN_ID,
    targetDir,
    existed,
    removed,
    reloaded,
    warnings,
  };
}

/** Check installed Omarchy plugin manifest and bundled source availability. */
export function getOmarchyShellPluginStatus(options: {
  targetDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): {
  pluginId: string;
  bundledSourceDir: string;
  targetDir: string;
  installed: boolean;
  manifestVersion?: string;
} {
  const bundledSourceDir = resolveBundledOmarchyPluginDir();
  const targetDir = resolveOmarchyPluginInstallDir({
    ...(options.targetDir ? { targetDir: options.targetDir } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const manifestPath = path.join(targetDir, "manifest.json");
  const installed = fs.existsSync(manifestPath) && fs.existsSync(path.join(targetDir, "BarWidget.qml"));
  let manifestVersion: string | undefined;
  if (installed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string") manifestVersion = parsed.version;
    } catch {
      // Ignore invalid manifest on disk.
    }
  }
  return {
    pluginId: OMARCHY_PLUGIN_ID,
    bundledSourceDir,
    targetDir,
    installed,
    ...(manifestVersion ? { manifestVersion } : {}),
  };
}
