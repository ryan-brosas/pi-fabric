import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedFabricAction } from "../src/core/action-registry.js";
import { FabricPermissionQueue } from "../src/core/permission-queue.js";
import { FabricDashboard } from "../src/ui/dashboard.js";
import { FabricPermissionsComponent } from "../src/ui/permissions.js";
import type { FabricDashboardSnapshot, FabricUiAgent } from "../src/ui/types.js";
import { FabricWidget, shouldShowFabricWidget, type FabricWidgetRow } from "../src/ui/widget.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const agent = (id: string, name: string, status = "running"): FabricUiAgent => ({
  id,
  name,
  status,
  transport: "process",
  cwd: "/tmp/project",
  startedAt: 100,
  toolCalls: 1,
});

const baseSnapshot = (): FabricDashboardSnapshot => ({
  now: 1000,
  main: {
    id: "session:main",
    name: "Main",
    kind: "main",
    status: "idle",
    runner: "pi",
    transport: "host",
    cwd: "/tmp/project",
    sessionId: "main",
    startedAt: 0,
    updatedAt: 1000,
    pendingMessages: false,
    local: true,
  },
  peers: [],
  runs: [
    {
      id: "run-1",
      name: "wave-4",
      status: "running",
      startedAt: 100,
      updatedAt: 900,
      phases: [],
      calls: [],
      items: [],
      events: [],
    },
  ],
  agents: [
    { ...agent("agent-alpha", "alpha-reviewer", "running"), runId: "run-1" },
    { ...agent("agent-beta", "beta-builder", "running"), runId: "run-1" },
  ],
  actors: [],
  globalActors: [],
  componentGraph: { components: [], edges: [], cycles: [] },
  state: [],
  events: [],
});

describe("wave 4 activity dock quick stop and approval badges", () => {
  it("shows pending permissions with inline badges and supports a/d approval and 2-press x quick stop", () => {
    const snap: FabricDashboardSnapshot = {
      ...baseSnapshot(),
      pendingPermissions: [
        {
          id: "perm-1",
          ref: "pi.bash",
          risk: "execute",
          preview: "rm -rf build",
          reason: "destructive shell command",
          cwd: "/tmp/project",
        },
      ],
    };

    expect(
      shouldShowFabricWidget(
        {
          ...baseSnapshot(),
          agents: [],
          ...(snap.pendingPermissions ? { pendingPermissions: snap.pendingPermissions } : {}),
        },
        "auto",
      ),
    ).toBe(true);

    const decidePermission = vi.fn();
    const stop = vi.fn();
    const release = vi.fn();
    const stopped: FabricWidgetRow[] = [];
    const widget = new FabricWidget(theme, () => snap, 8, () => 24, undefined, {
      release,
      requestRender: vi.fn(),
      decidePermission,
      stop: (row) => {
        stop(row);
        stopped.push(row);
      },
    });
    const proxy = new Proxy(widget, {});
    proxy.focused = true;
    proxy.selectFirst();

    const lines = proxy.render(110);
    expect(lines.some((line) => line.includes("1 blocked"))).toBe(true);
    expect(lines.some((line) => line.includes("pi.bash") && line.includes("[a] allow · [d] deny"))).toBe(true);
    expect(lines.every((line) => visibleWidth(line) <= 110)).toBe(true);

    // Approve the selected permission directly from the dock.
    proxy.handleInput("a");
    expect(decidePermission).toHaveBeenCalledWith("perm-1", "allowed");
    expect(release).not.toHaveBeenCalled();

    // Pressing x on a permission row does NOT call stop; forwards to editor cleanly.
    proxy.handleInput("x");
    expect(stop).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith("x");

    // Move down onto alpha-reviewer and verify 2-press x quick stop.
    proxy.handleInput("j");
    proxy.handleInput("x");
    expect(stop).not.toHaveBeenCalled();
    expect(proxy.render(100).some((line) => line.includes("press x again to stop"))).toBe(true);

    // Navigating cancels the armed stop.
    proxy.handleInput("j");
    proxy.handleInput("k");
    proxy.handleInput("x");
    expect(stop).not.toHaveBeenCalled();

    // Second consecutive x confirms stop.
    proxy.handleInput("x");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stopped[0]?.id).toBe("agent-alpha");
  });
});

describe("wave 4 dashboard search and batch permission triage", () => {
  it("filters entities incrementally with /, shields hotkeys during search, and confirms A/D batch triage", () => {
    const snap: FabricDashboardSnapshot = {
      ...baseSnapshot(),
      pendingPermissions: [
        { id: "perm-1", ref: "pi.bash", risk: "execute", preview: "npm test", reason: "needs review", cwd: "/tmp" },
        { id: "perm-2", ref: "pi.write", risk: "write", preview: "out.txt", reason: "needs review", cwd: "/tmp" },
      ],
    };
    const tui = { requestRender: vi.fn(), terminal: { rows: 34 } } as unknown as TUI;
    const done = vi.fn();
    const onPermissionBatchDecide = vi.fn();
    const dashboard = new FabricDashboard(tui, theme, () => snap, done, { onPermissionBatchDecide });

    // Enter search with '/' and type 'beta' (contains 't' and 'a', neither triggers detail/exit).
    dashboard.handleInput("/");
    for (const ch of "beta") dashboard.handleInput(ch);
    let rendered = dashboard.render(120);
    expect(rendered.every((line) => visibleWidth(line) <= 120)).toBe(true);
    const joined = rendered.join("\n");
    expect(joined).toContain("/beta_");
    expect(joined).toContain("beta-builder");
    expect(joined).not.toContain("alpha-reviewer");

    // Enter locks search without exiting; '?' inside search typed as text earlier didn't open help.
    dashboard.handleInput("\r");
    rendered = dashboard.render(120);
    expect(rendered.join("\n")).toContain("/beta");
    expect(rendered.join("\n")).not.toContain("/beta_");

    // Esc clears active filter before closing dashboard.
    dashboard.handleInput("\x1b");
    expect(done).not.toHaveBeenCalled();
    rendered = dashboard.render(120);
    expect(rendered.join("\n")).toContain("alpha-reviewer");
    expect(rendered.join("\n")).toContain("2 blocked (A/D triage)");

    // Two-press 'A' invokes batch allow; second 'D' mismatch resets and requires another 'D'.
    dashboard.handleInput("A");
    expect(onPermissionBatchDecide).not.toHaveBeenCalled();
    expect(dashboard.render(120).join("\n")).toContain("Press A again to allow all 2 pending calls");

    dashboard.handleInput("D");
    expect(onPermissionBatchDecide).not.toHaveBeenCalled();
    dashboard.handleInput("D");
    expect(onPermissionBatchDecide).toHaveBeenCalledWith("denied");
  });

  it("supports / filtering and 2-press A/D batch triage in FabricPermissionsComponent", () => {
    const queue = new FabricPermissionQueue();
    const bashAction: ResolvedFabricAction = {
      ref: "pi.bash",
      provider: "pi",
      name: "bash",
      description: "shell",
      risk: "execute",
      inputSchema: {},
    };
    const writeAction: ResolvedFabricAction = {
      ref: "pi.write",
      provider: "pi",
      name: "write",
      description: "write",
      risk: "write",
      inputSchema: {},
    };
    queue.block(bashAction, { cmd: "ls" }, "/project", "review shell");
    queue.block(writeAction, { path: "a.txt" }, "/project", "review write");

    const component = new FabricPermissionsComponent(theme, queue, vi.fn(), () => 20);
    // Filter down to pi.write only.
    component.handleInput("/");
    for (const ch of "write") component.handleInput(ch);
    component.handleInput("\r");

    const filtered = component.render(80);
    expect(filtered.every((line) => visibleWidth(line) <= 80)).toBe(true);
    expect(filtered.join("\n")).toContain("pi.write");
    expect(filtered.join("\n")).not.toContain("pi.bash");

    // Single 'a' in list stays blocked; two-press 'A' allows only the filtered pending call!
    component.handleInput("a");
    expect(queue.pendingCount).toBe(2);

    component.handleInput("A");
    expect(queue.pendingCount).toBe(2);
    expect(component.render(80).join("\n")).toContain("Press A again to allow all 1 pending");

    component.handleInput("A");
    expect(queue.pendingCount).toBe(1);
    expect(component.decisions).toHaveLength(1);
    expect(component.decisions[0]?.ref).toBe("pi.write");
  });
});

describe("wave 3 factory ops header alerts and agent warning indicators", () => {
  it("surfaces non-zero daemonFactory alerts in dashboard header and hides them when zero", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 34 } } as unknown as TUI;

    const quietSnap: FabricDashboardSnapshot = {
      ...baseSnapshot(),
      daemonFactory: {
        openBreakers: 0,
        rollingSpendUsd: 0,
        parkedWorktrees: 0,
        waitingDepsJobs: 0,
      },
    };
    const quietDashboard = new FabricDashboard(tui, theme, () => quietSnap, vi.fn());
    const quietText = quietDashboard.render(140).join("\n");
    expect(quietText).not.toContain("open breaker");
    expect(quietText).not.toContain("parked worktree");
    expect(quietText).not.toContain("waiting deps");
    expect(quietText).not.toContain("spend");

    const alertSnap: FabricDashboardSnapshot = {
      ...baseSnapshot(),
      daemonFactory: {
        openBreakers: 2,
        rollingSpendUsd: 14.5,
        parkedWorktrees: 1,
        waitingDepsJobs: 3,
      },
    };
    const alertDashboard = new FabricDashboard(tui, theme, () => alertSnap, vi.fn());
    const rendered = alertDashboard.render(160);
    expect(rendered.every((line) => visibleWidth(line) <= 160)).toBe(true);
    const alertText = rendered.join("\n");
    expect(alertText).toContain("⚠ 2 open breakers");
    expect(alertText).toContain("1 parked worktree");
    expect(alertText).toContain("3 waiting deps");
    expect(alertText).toContain("$14.50 spend");
  });

  it("renders sanitized warning badges on agent rows and detail view for oracle, park, and sandbox alerts", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 34 } } as unknown as TUI;
    const snap: FabricDashboardSnapshot = {
      ...baseSnapshot(),
      agents: [
        {
          ...agent("agent-warn", "warn-builder", "failed"),
          runId: "run-1",
          oracleTampered: true,
          parkReason: "dirty_parent\x1b[31m\n\x07",
          sandboxDowngradeReason: "userns disabled\x1b[0m\r\n",
        },
      ],
    };

    const dashboard = new FabricDashboard(tui, theme, () => snap, vi.fn());
    const overview = dashboard.render(180);
    expect(overview.every((line) => visibleWidth(line) <= 180)).toBe(true);
    const overviewText = overview.join("\n");
    expect(overviewText).toContain("⚠ oracle tampered");
    expect(overviewText).toContain("⚠ parked: dirty_parent");
    expect(overviewText).toContain("⚠ sandbox: userns disabled");
    expect(overviewText).not.toContain("\x1b[31m");
    expect(overviewText).not.toContain("31m");
    expect(overviewText).not.toContain("\x07");
    expect(stripVTControlCharacters(overviewText)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);

    // Move focus to entity pane and press Enter to open detail view.
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    const detail = dashboard.render(120);
    expect(detail.every((line) => visibleWidth(line) <= 120)).toBe(true);
    const detailText = detail.join("\n");
    expect(detailText).toContain("Oracle: ⚠ tampered (protected tests modified)");
    expect(detailText).toContain("Merge parked: ⚠ dirty_parent");
    expect(detailText).toContain("Sandbox downgrade: ⚠ userns disabled");
    expect(detailText).not.toContain("\x1b[31m");
    expect(detailText).not.toContain("31m");
    expect(detailText).not.toContain("\x07");
    expect(stripVTControlCharacters(detailText)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
  });
});
