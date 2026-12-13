# Linux, Arch, and Omarchy Integration

`pi-fabric` includes native, zero-startup-cost integration for Arch Linux and [Omarchy](https://omarchy.org) desktops:

1. **Host detection & Wayland/UWSM awareness** (`src/linux/omarchy.ts`, lazy-loaded only by CLI/daemon commands).
2. **`systemd --user` persistent factory service** (`pi-fabric-daemon.service`).
3. **Opt-in desktop notifications** via `omarchy-notification-send` (with `notify-send` fallback) when background factory jobs settle (`Completed` or terminal `DeadLetter`).
4. **Omarchy Quickshell bar widget** (`contrib/omarchy/pi-fabric.daemon/`) displaying daemon status, active/queued/dead-letter jobs, enabled actors, schedules, and open decisions.
5. **Arch Linux CI smoke check** (`smoke-arch` in `.github/workflows/test.yml`).

---

## Host Detection & Doctor

Inspect detected Linux/Arch/Omarchy capabilities without starting the daemon:

```sh
pi-fabric doctor --json
pi-fabric daemon omarchy status
```

Reported signals include `/etc/os-release` (`ID=omarchy`, `ID_LIKE=arch`), Wayland/Hyprland/UWSM session variables, `systemctl`, `bwrap`, `omarchy-notification-send`, `notify-send`, and installed unit/plugin paths.

---

## `systemd --user` Persistent Daemon

Install the user service (`~/.config/systemd/user/pi-fabric-daemon.service`):

```sh
pi-fabric daemon service install --desktop-notifications
```

Notes:
- Runs the daemon with `--idle-exit-ms 0` so scheduled jobs and durable actors stay alive across shell/terminal closures.
- Intentionally uses `After=graphical-session.target` + `WantedBy=default.target` without `PartOf=graphical-session.target` so Hyprland reloads do not terminate active jobs.
- Intentionally omits `NoNewPrivileges=yes` so `bwrap` worker sandboxes continue working inside service-managed jobs.

Management commands:

```sh
pi-fabric daemon service status
pi-fabric daemon service uninstall
```

---

## Opt-In Desktop Notifications

Desktop notifications are **disabled by default** and never fire unless explicitly enabled via one of:

- CLI flag: `pi-fabric daemon start --desktop-notifications` (or `service install --desktop-notifications`)
- Environment variable: `PI_FABRIC_DESKTOP_NOTIFICATIONS=1`
- Fabric config (`~/.pi/agent/fabric.json`):

```json
{
  "agents": {
    "sharedDaemon": {
      "desktopNotifications": true
    }
  }
}
```

Titles and descriptions are stripped of control characters, length-bounded, and prefixed if leading with `-` before invoking `omarchy-notification-send`.

---

## Omarchy Quickshell Bar Widget

Install the bundled plugin (`pi-fabric.daemon`) into `~/.config/omarchy/plugins/pi-fabric.daemon/`:

```sh
pi-fabric daemon omarchy install-plugin --put-bar --section right
```

Useful commands:

```sh
# Compact widget payload read by BarWidget.qml
pi-fabric daemon widget --json

# Manual validation & live screenshot preview
omarchy plugin validate ~/.config/omarchy/plugins/pi-fabric.daemon
omarchy agent look plugin ~/.config/omarchy/plugins/pi-fabric.daemon
omarchy agent look plugin ~/.config/omarchy/plugins/pi-fabric.daemon --set daemonRunning=true --set activeJobs=2 --set openDecisions=1

# Remove widget
pi-fabric daemon omarchy uninstall-plugin
```
