import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "../ui/dynamic-border.js";
import {
  Container,
  SelectList,
  Spacer,
  Text,
  type SelectItem,
} from "@earendil-works/pi-tui";
import { FabricTraceSafeError } from "../audit/trace-schema.js";
import { runAbortable, throwIfAborted } from "../async-settlement.js";

type ThemeColorApplicator = (name: string, text: string) => string;

const selectListThemeFor = (theme: unknown) => {
  const apply = (name: string, text: string): string =>
    (theme as { fg: ThemeColorApplicator }).fg(name, text);
  return {
    selectedPrefix: (text: string) => apply("accent", text),
    selectedText: (text: string) => apply("accent", text),
    description: (text: string) => apply("muted", text),
    scrollInfo: (text: string) => apply("muted", text),
    noMatch: (text: string) => apply("muted", text),
  };
};
import type { FabricApprovalConfig } from "../config.js";
import { actionApprovalOverride } from "./approval-overrides.js";
import type { FabricRisk } from "../protocol.js";
import type { ResolvedFabricAction } from "./action-registry.js";
import type { FabricHumanWait } from "../runtime/kernel.js";
import {
  FabricAutoApprovalClassifier,
  classifyShellCommandDeterministically,
  type FabricAutoApprovalDecision,
  type FabricAutoApprovalVerdicts,
} from "./auto-approval-classifier.js";
import type { FabricActionPolicyVerdict } from "./action-policy-hooks.js";

/** Opt-in extension policy at the approve stage, bound to one call site. */
export interface FabricActionPolicyGate {
  /** True when at least one hook may answer, so approve() may wait on it. */
  readonly active: boolean;
  evaluate(action: ResolvedFabricAction, args: Record<string, unknown>, signal?: AbortSignal): Promise<FabricActionPolicyVerdict | undefined>;
}

const inheritedRisks = (): FabricRisk[] => {
  const allowed = new Set<FabricRisk>(["read", "write", "execute", "network", "agent"]);
  return (process.env.PI_FABRIC_GRANTED_RISKS ?? "")
    .split(",")
    .filter((risk): risk is FabricRisk => allowed.has(risk as FabricRisk));
};

type ApprovalChoice = "allow-once" | "allow-scope" | "allow-session" | "deny";

const onceLabel = "Allow once";
const scopeLabel = (risk: FabricRisk, root: string): string =>
  `Allow ${risk} under ${root} for this session`;
const sessionLabel = (risk: FabricRisk): string =>
  `Allow ${risk} access for this session`;

const extractTargetPath = (
  args: Record<string, unknown>,
  cwd: string | undefined,
): string | undefined => {
  const raw = [args.path, args.file_path, args.filePath, args.cwd, args.dir, args.directory].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (!raw) return undefined;
  return path.resolve(cwd ?? process.cwd(), raw.trim());
};

const scopeRootForTarget = (targetPath: string): string => {
  try {
    if (fs.statSync(targetPath).isDirectory()) return targetPath;
  } catch {
    // Target does not exist yet; scope to its parent directory.
  }
  return path.dirname(targetPath);
};

const pathWithinRoot = (root: string, target: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

export class FabricSessionApprovals {
  readonly approvedRisks = new Set<FabricRisk>();
  readonly scopedGrants: Array<{ risk: FabricRisk; root: string }> = [];
  readonly #taintSources = new Set<string>();
  #generation = 0;
  #permissions: Promise<import("./permission-queue.js").FabricPermissionQueue> | undefined;
  #loadedPermissions: import("./permission-queue.js").FabricPermissionQueue | undefined;

  get generation(): number { return this.#generation; }
  get isTainted(): boolean { return this.#taintSources.size > 0; }
  get taintSources(): string[] { return [...this.#taintSources]; }

  grantScope(risk: FabricRisk, root: string): void {
    const resolved = path.resolve(root);
    if (!this.scopedGrants.some((entry) => entry.risk === risk && entry.root === resolved)) {
      this.scopedGrants.push({ risk, root: resolved });
    }
  }

  hasScopedGrant(risk: FabricRisk, targetPath: string): boolean {
    return this.scopedGrants.some(
      (entry) => entry.risk === risk && pathWithinRoot(entry.root, targetPath),
    );
  }

  markTainted(source: string): void {
    const trimmed = source.trim();
    if (trimmed) this.#taintSources.add(trimmed);
  }

  clearTaint(): void {
    this.#taintSources.clear();
  }

  permissions(): Promise<import("./permission-queue.js").FabricPermissionQueue> {
    if (this.#permissions) return this.#permissions;
    const generation = this.#generation;
    return this.#permissions = import("./permission-queue.js").then(({ FabricPermissionQueue }) => {
      const queue = new FabricPermissionQueue();
      if (this.#generation === generation) this.#loadedPermissions = queue;
      return queue;
    });
  }

  /** Synchronously return the already-loaded permission queue, preserving lazy startup. */
  peekPermissions(): import("./permission-queue.js").FabricPermissionQueue | undefined {
    return this.#loadedPermissions;
  }

  clear(): void {
    this.#generation++;
    this.approvedRisks.clear();
    this.scopedGrants.length = 0;
    this.#taintSources.clear();
    const previous = this.#permissions;
    this.#permissions = undefined;
    this.#loadedPermissions = undefined;
    void previous?.then(queue => queue.clear(), () => {});
  }
  #tail: Promise<void> = Promise.resolve();

  async serialize<T>(request: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release: (() => void) | undefined;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await request();
    } finally {
      release?.();
    }
  }
}

export interface FabricAutoApprovalAudit {
  action: string;
  risk: FabricRisk;
  decision: "allow" | "escalate";
  reason: string;
  model?: string;
  error?: string;
  at: number;
  /** Jev path only: per-question probabilities behind the decision. */
  verdicts?: FabricAutoApprovalVerdicts;
  /** Jev path only: effective auto-approval threshold. */
  threshold?: number;
  /** Set when an extension action policy hook settled the prompt instead of a classifier. */
  policyHook?: string;
}

export class ApprovalController {
  readonly #inheritedRisks = new Set<FabricRisk>(inheritedRisks());

  constructor(
    readonly config: FabricApprovalConfig,
    readonly context: ExtensionContext,
    readonly sessionApprovals = new FabricSessionApprovals(),
    readonly classifier = new FabricAutoApprovalClassifier(),
    readonly onAutoDecision?: (
      audit: FabricAutoApprovalAudit,
      decision?: FabricAutoApprovalDecision,
    ) => void,
    readonly brokeredNetwork?: (provider: string) => boolean,
    /** approvals.headless "decision": resolve to true only on an explicit approve. */
    readonly headless?: (action: ResolvedFabricAction, reason?: string, signal?: AbortSignal) => Promise<boolean>,
    /** Extension policy hooks; absent unless approvals.policyHooks is true. */
    readonly policyGate?: FabricActionPolicyGate,
  ) {}

  /** Policy only: true when approve() settles without a prompt or classifier call. */
  decidesWithoutInteraction(action: ResolvedFabricAction): boolean {
    // A hook may hold any action for a person, so its answer is never known in advance.
    if (this.policyGate?.active) return false;
    if (this.#isTaintEscalated(action)) return false;
    return this.#policyDecision(action) !== "interactive";
  }

  #isTaintEscalated(action: ResolvedFabricAction): boolean {
    if (this.config.taintEscalation !== true || !this.sessionApprovals.isTainted) return false;
    const override = actionApprovalOverride(this.config.actions, action.ref);
    if (override === "allow" || override === "deny") return false;
    if (action.risk === "network" && this.brokeredNetwork?.(action.provider) === true) return false;
    return action.risk === "write" || action.risk === "execute" || action.risk === "network";
  }

  #policyDecision(
    action: ResolvedFabricAction,
    args: Record<string, unknown> = {},
  ): "allow" | "deny-action" | "deny-risk" | "interactive" {
    const override = actionApprovalOverride(this.config.actions, action.ref);
    // An action-level deny is absolute: no inherited or session risk grant lifts it.
    if (override === "deny") return "deny-action";
    // This is an immutable host capability, not a model/configurable network grant.
    if (action.risk === "network" && this.brokeredNetwork?.(action.provider) === true) return "allow";
    // Exact ref beats provider wildcard beats the risk-class mode.
    const mode = override ?? this.config[action.risk] ?? this.config.default ?? "allow";
    if (this.#isTaintEscalated(action)) {
      return mode === "deny" ? "deny-risk" : "interactive";
    }
    const targetPath = !this.brokeredNetwork ? extractTargetPath(args, this.context.cwd) : undefined;
    if (
      mode === "allow" ||
      (!this.brokeredNetwork && (
        this.#inheritedRisks.has(action.risk) ||
        this.sessionApprovals.approvedRisks.has(action.risk) ||
        (targetPath !== undefined && this.sessionApprovals.hasScopedGrant(action.risk, targetPath))
      ))
    ) return "allow";
    return mode === "deny" ? "deny-risk" : "interactive";
  }

  /** `humanWait` pauses the program deadline only while a person is asked:
   * the screen prompt or a headless decision. Policy checks and the auto
   * classifier still spend the normal budget. `signal` owns this call,
   * including queued prompts and all post-await approval side effects. */
  async approve(
    action: ResolvedFabricAction,
    args: Record<string, unknown> = {},
    humanWait?: FabricHumanWait,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const generation = this.sessionApprovals.generation;
    // Extension hooks run first. Their deny is absolute; their allow and hold
    // never lift a configured deny below.
    const hook = this.policyGate?.active
      ? await runAbortable(signal, () => this.policyGate!.evaluate(action, args, signal))
      : undefined;
    throwIfAborted(signal);
    if (hook?.decision === "deny") {
      throw new FabricTraceSafeError(
        `${action.ref} is denied by the Fabric action policy hook ${hook.hook}: ${hook.reason ?? "no reason given"}`,
      );
    }
    const policy = this.#policyDecision(action, args);
    if (policy === "deny-action") {
      throw new FabricTraceSafeError(`${action.ref} is denied by the Fabric approvals.actions policy`);
    }
    if (policy === "deny-risk") {
      throw new FabricTraceSafeError(`${action.ref} is denied by the Fabric ${action.risk} policy`);
    }
    const tainted = this.#isTaintEscalated(action);
    const taintReason = tainted
      ? `Session tainted by external data (${this.sessionApprovals.taintSources.join(", ")}); explicit approval required for ${action.ref}`
      : undefined;
    const mode = actionApprovalOverride(this.config.actions, action.ref) ?? this.config[action.risk] ?? this.config.default ?? "allow";
    const queue = this.context.hasUI && mode === "auto" && this.config.autoEscalateMode !== "inline"
      ? await this.sessionApprovals.permissions()
      : undefined;
    const assertCurrent = (): void => {
      throwIfAborted(signal);
      if (generation !== this.sessionApprovals.generation) throw new FabricTraceSafeError("Permission request cancelled: session changed");
    };
    assertCurrent();
    const existing = queue?.take(action, args, this.context.cwd);
    if (existing === "allowed") {
      this.onAutoDecision?.({ action: action.ref, risk: action.risk, decision: "allow",
        reason: "User approved this exact call once through /fabric permissions", at: Date.now() });
      return;
    }
    if (existing) throw new FabricTraceSafeError(queue!.message(existing));
    const escalate = async (reason: string): Promise<void> => {
      assertCurrent();
      if (!queue) {
        return this.sessionApprovals.serialize(() =>
          this.#requestApproval(action, args, reason, humanWait, signal),
        );
      }
      const record = queue.block(action, args, this.context.cwd, reason);
      this.context.ui.setStatus?.("fabric-permissions", `${queue.pendingCount} blocked · /fabric permissions`);
      throw new FabricTraceSafeError(queue.message(record));
    };
    if (hook?.decision === "hold") {
      // Auto holds are also asynchronous; an explicit once grant settles the hold.
      if (mode === "auto") return escalate(`Held by policy hook ${hook.hook}: ${hook.reason ?? "no reason given"}`);
      // Ask even when configuration or a session grant would allow the action.
      await runAbortable(signal, () => this.sessionApprovals.serialize(() => this.#requestApproval(
        action,
        args,
        `Held by policy hook ${hook.hook}: ${hook.reason ?? "no reason given"}`,
        humanWait,
        signal,
      )));
      return;
    }
    if (policy === "allow") return;
    // A hook allow settles an ask or auto prompt only. Record it like an auto
    // decision, so the settled prompt leaves a trace naming the hook.
    if (hook?.decision === "allow") {
      this.onAutoDecision?.({
        action: action.ref,
        risk: action.risk,
        decision: "allow",
        reason: `Allowed by Fabric action policy hook ${hook.hook}`,
        policyHook: hook.hook,
        at: Date.now(),
      });
      return;
    }
    if (mode !== "auto") {
      await runAbortable(signal, () => this.sessionApprovals.serialize(async () => {
        throwIfAborted(signal);
        const targetPath = !this.brokeredNetwork ? extractTargetPath(args, this.context.cwd) : undefined;
        const alreadyGranted = !tainted && (
          this.sessionApprovals.approvedRisks.has(action.risk) ||
          (targetPath !== undefined && this.sessionApprovals.hasScopedGrant(action.risk, targetPath))
        );
        if (!alreadyGranted) {
          await this.#requestApproval(action, args, taintReason, humanWait, signal);
        }
      }));
      return;
    }

    // Auto mode: run the zero-LLM deterministic shell kernel first, then taint lock, then the classifier.
    if (
      (action.ref === "pi.bash" || action.ref === "pi.powershell" || action.risk === "execute") &&
      typeof args.command === "string"
    ) {
      const verdict = classifyShellCommandDeterministically(args.command);
      if (verdict.decision === "escalate") {
        this.onAutoDecision?.({
          action: action.ref,
          risk: action.risk,
          decision: "escalate",
          reason: verdict.reason,
          model: "deterministic-shell",
          at: Date.now(),
        });
        await escalate(verdict.reason);
        return;
      }
      if (verdict.decision === "allow" && !tainted) {
        this.onAutoDecision?.({
          action: action.ref,
          risk: action.risk,
          decision: "allow",
          reason: verdict.reason,
          model: "deterministic-shell",
          at: Date.now(),
        });
        return;
      }
    }

    if (tainted) {
      this.onAutoDecision?.({
        action: action.ref,
        risk: action.risk,
        decision: "escalate",
        reason: taintReason!,
        model: "taint-lock",
        at: Date.now(),
      });
      await escalate(taintReason!);
      return;
    }

    // Auto classifiers run concurrently; only explicit ask policies serialize
    // a human wait. Escalations are queued instead of opening a dialog.

    let decision: FabricAutoApprovalDecision;
    try {
      decision = await runAbortable(signal, () => this.classifier.classify(
        action, args, this.context, this.config.model,
      ));
    } catch (error) {
      assertCurrent();
      const message = error instanceof Error ? error.message : String(error);
      this.onAutoDecision?.({
        action: action.ref, risk: action.risk, decision: "escalate",
        reason: "Classifier unavailable; explicit approval required", error: message, at: Date.now(),
      });
      await escalate(`Auto mode could not determine safety: ${message}`);
      return;
    }
    assertCurrent();
    this.onAutoDecision?.({
      action: action.ref, risk: action.risk, decision: decision.decision,
      reason: decision.reason, model: decision.model, at: Date.now(),
      ...(decision.verdicts ? { verdicts: decision.verdicts } : {}),
      ...(decision.threshold !== undefined ? { threshold: decision.threshold } : {}),
    }, decision);
    if (decision.decision === "allow") return;
    await escalate(`Auto mode escalated (${decision.model}): ${decision.reason}`);
  }

  async #requestApproval(
    action: ResolvedFabricAction,
    args: Record<string, unknown>,
    escalationReason?: string,
    humanWait?: FabricHumanWait,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const ask = <T>(wait: () => Promise<T>): Promise<T> => runAbortable(signal, () => humanWait
      ? humanWait(() => runAbortable(signal, wait))
      : wait());
    if (!this.context.hasUI) {
      if (this.config.headless === "decision" && this.headless) {
        const headless = this.headless;
        const allowed = await ask(() => signal
          ? headless(action, escalationReason, signal)
          : headless(action, escalationReason));
        throwIfAborted(signal);
        if (allowed) return;
        throw new FabricTraceSafeError(`${action.ref} approval was denied, cancelled, or expired`);
      }
      throw new FabricTraceSafeError(`${action.ref} requires approval, but no interactive UI is available`);
    }

    const scopeable = action.risk === "read" || action.risk === "write" || action.risk === "execute";
    const targetPath = scopeable ? extractTargetPath(args, this.context.cwd) : undefined;
    const scopeRoot = targetPath ? scopeRootForTarget(targetPath) : undefined;

    const notification = escalationReason
      ? `Fabric auto mode needs approval: ${action.ref} · ${escalationReason}`
      : `Fabric permission requested: ${action.ref} needs ${action.risk} access`;
    this.context.ui.notify(notification, "warning");
    const choice = await ask(() => this.context.mode === "tui"
      ? this.#requestTuiApproval(action, scopeRoot, escalationReason, signal)
      : this.#requestDialogApproval(action, scopeRoot, escalationReason, signal));
    throwIfAborted(signal);

    if (choice === "deny") {
      this.context.ui.notify(`Denied ${action.risk} access for ${action.ref}`, "warning");
      throw new FabricTraceSafeError(`User denied ${action.risk} access for ${action.ref}`);
    }
    if (choice === "allow-scope" && scopeRoot) {
      this.sessionApprovals.grantScope(action.risk, scopeRoot);
      this.context.ui.notify(
        `Allowed ${action.risk} under ${scopeRoot} for this Pi session`,
        "info",
      );
      return;
    }
    if (choice === "allow-session") {
      this.sessionApprovals.approvedRisks.add(action.risk);
      this.context.ui.notify(
        `Allowed ${action.risk} access for this Pi session`,
        "info",
      );
      return;
    }
    this.context.ui.notify(`Allowed once: ${action.ref}`, "info");
  }

  async #requestDialogApproval(
    action: ResolvedFabricAction,
    scopeRoot?: string,
    escalationReason?: string,
    signal?: AbortSignal,
  ): Promise<ApprovalChoice> {
    const scope = scopeRoot ? scopeLabel(action.risk, scopeRoot) : undefined;
    const session = sessionLabel(action.risk);
    const title = [
      `Pi Fabric permission · ${action.ref} requests ${action.risk} access. ${action.description}`,
      escalationReason,
    ].filter(Boolean).join(" · ");
    const options = scope
      ? [onceLabel, scope, session, "Deny"]
      : [onceLabel, session, "Deny"];
    const picked = signal
      ? await this.context.ui.select(title, options, { signal })
      : await this.context.ui.select(title, options);
    if (picked === onceLabel) return "allow-once";
    if (scope && picked === scope) return "allow-scope";
    if (picked === session) return "allow-session";
    return "deny";
  }

  async #requestTuiApproval(
    action: ResolvedFabricAction,
    scopeRoot?: string,
    escalationReason?: string,
    signal?: AbortSignal,
  ): Promise<ApprovalChoice> {
    // custom() has no signal option: finish through the host-owned callback.
    let dismiss: (() => void) | undefined;
    const onAbort = () => dismiss?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const choice = await this.context.ui.custom<ApprovalChoice>((tui, theme, _keybindings, done) => {
        dismiss = () => done("deny");
        if (signal?.aborted) queueMicrotask(dismiss);
        const container = new Container();
        container.addChild(new DynamicBorder((text: string) => theme.fg("warning", text)));
        container.addChild(new Spacer(1));
        container.addChild(
          new Text(theme.fg("warning", theme.bold("🛡  Pi Fabric permission request")), 1, 0),
        );
        container.addChild(new Spacer(1));
        container.addChild(
          new Text(
            theme.fg("text", `${action.ref} requests ${action.risk} access.`),
            1,
            0,
          ),
        );
        container.addChild(new Text(theme.fg("muted", action.description), 1, 0));
        if (escalationReason) {
          container.addChild(new Spacer(1));
          container.addChild(
            new Text(theme.fg("warning", escalationReason), 1, 0),
          );
        }
        container.addChild(new Spacer(1));
        container.addChild(
          new Text(
            theme.fg("dim", "Choose whether to allow only this call or this risk class for the session."),
            1,
            0,
          ),
        );
        container.addChild(new Spacer(1));
        const items: SelectItem[] = [
          {
            value: "allow-once",
            label: onceLabel,
            description: "Run only this requested action",
          },
          ...(scopeRoot
            ? [{
                value: "allow-scope",
                label: scopeLabel(action.risk, scopeRoot),
                description: "Do not ask again for this directory subtree until the Pi session ends",
              }]
            : []),
          {
            value: "allow-session",
            label: sessionLabel(action.risk),
            description: "Do not ask again for this risk class until the Pi session ends",
          },
          {
            value: "deny",
            label: "Deny",
            description: "Block the requested action",
          },
        ];
        const list = new SelectList(items, items.length, selectListThemeFor(theme));
        list.onSelect = (item) => done(item.value as ApprovalChoice);
        list.onCancel = () => done("deny");
        container.addChild(list);
        container.addChild(new Spacer(1));
        container.addChild(
          new Text(theme.fg("dim", "↑↓ navigate · enter select · esc deny"), 1, 0),
        );
        container.addChild(new Spacer(1));
        container.addChild(new DynamicBorder((text: string) => theme.fg("warning", text)));
        return {
          render: (width: number) => container.render(width),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) => {
            list.handleInput(data);
            tui.requestRender();
          },
        };
      });
      return choice ?? "deny";
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
