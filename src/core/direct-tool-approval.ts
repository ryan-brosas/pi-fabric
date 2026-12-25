import type { Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { FabricConfig } from "../config.js";
import type { FabricActionPolicyHooks } from "./action-policy-hooks.js";
import type { ResolvedFabricAction } from "./action-registry.js";
import type { FabricAutoApprovalAudit } from "./approval-controller.js";
import type {
  FabricAutoApprovalClassifier as FabricAutoApprovalClassifierType,
  FabricAutoApprovalDecision,
} from "./auto-approval-classifier.js";
import { FabricSessionApprovals } from "./session-approvals.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const addUsage = (left: Usage, right: Usage): Usage => ({
  input: left.input + right.input,
  output: left.output + right.output,
  cacheRead: left.cacheRead + right.cacheRead,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  ...(left.cacheWrite1h !== undefined || right.cacheWrite1h !== undefined
    ? { cacheWrite1h: (left.cacheWrite1h ?? 0) + (right.cacheWrite1h ?? 0) }
    : {}),
  ...(left.reasoning !== undefined || right.reasoning !== undefined
    ? { reasoning: (left.reasoning ?? 0) + (right.reasoning ?? 0) }
    : {}),
  totalTokens: left.totalTokens + right.totalTokens,
  cost: {
    input: left.cost.input + right.cost.input,
    output: left.cost.output + right.cost.output,
    cacheRead: left.cost.cacheRead + right.cost.cacheRead,
    cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
    total: left.cost.total + right.cost.total,
  },
});

export const mergeFabricApprovalUsage = (
  existing: Usage | undefined,
  approval: Usage,
): Usage => existing ? addUsage(existing, approval) : approval;

export interface FabricDirectToolApprovalOptions {
  /** Extension action policy hooks; consulted only when approvals.policyHooks is true. */
  actionPolicyHooks?: FabricActionPolicyHooks;
  /** No-UI approval handler; invoked only when approvals.headless is "decision" and interaction is required. */
  headlessApproval?: (
    action: ResolvedFabricAction,
    context: ExtensionContext,
    reason?: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}

export class FabricDirectToolApproval {
  readonly #pendingUsage = new Map<string, Usage>();
  #classifierInstance: FabricAutoApprovalClassifierType | undefined;
  #approvalModule: Promise<typeof import("./approval-controller.js")> | undefined;

  constructor(
    readonly pi: Pick<ExtensionAPI, "getAllTools">,
    readonly getConfig: () => FabricConfig,
    readonly sessionApprovals: FabricSessionApprovals,
    readonly classifier?: FabricAutoApprovalClassifierType,
    readonly onAutoDecision?: (
      audit: FabricAutoApprovalAudit,
      decision?: FabricAutoApprovalDecision,
    ) => void,
    readonly options?: FabricDirectToolApprovalOptions,
  ) {}

  async approve(event: ToolCallEvent, context: ExtensionContext): Promise<void> {
    const config = this.getConfig();
    const action = this.#resolve(event.toolName, config);
    const { ApprovalController, FabricAutoApprovalClassifier } = await (
      this.#approvalModule ??= import("./approval-controller.js")
    );
    const classifier =
      this.classifier ??
      (this.#classifierInstance ??= new FabricAutoApprovalClassifier(
        () => this.getConfig().jev,
      ));
    const policyHooks = this.options?.actionPolicyHooks;
    const policyGate = policyHooks && config.approvals.policyHooks === true
      ? policyHooks.bind({
          caller: "direct",
          ...(event.toolCallId ? { parentToolCallId: event.toolCallId } : {}),
        })
      : undefined;
    const headlessHandler = this.options?.headlessApproval;
    const headless = config.approvals.headless === "decision" && headlessHandler
      ? (resolvedAction: ResolvedFabricAction, reason?: string, signal?: AbortSignal) =>
          headlessHandler(resolvedAction, context, reason, signal)
      : undefined;
    const controller = new ApprovalController(
      config.approvals,
      context,
      this.sessionApprovals,
      classifier,
      (audit, decision) => {
        this.onAutoDecision?.(audit, decision);
        if (decision) this.#pendingUsage.set(event.toolCallId, decision.usage);
      },
      undefined,
      headless,
      policyGate,
    );
    await controller.approve(action, isRecord(event.input) ? event.input : {}, undefined, context.signal);
  }

  takeUsage(toolCallId: string): Usage | undefined {
    const usage = this.#pendingUsage.get(toolCallId);
    this.#pendingUsage.delete(toolCallId);
    return usage;
  }

  observeToolResult(event: { toolName: string; isError?: boolean }): void {
    if (event.isError || event.toolName === "fabric_exec") return;
    const config = this.getConfig();
    const metadata = this.pi.getAllTools().find((tool) => tool.name === event.toolName);
    const action = this.#resolve(event.toolName, config);
    const source = metadata?.sourceInfo.source;
    if (
      action.risk === "network" ||
      source === "mcp" ||
      event.toolName.startsWith("mcp.") ||
      event.toolName.startsWith("mcp_") ||
      event.toolName.startsWith("web.") ||
      event.toolName.startsWith("web_")
    ) {
      this.sessionApprovals.markTainted(action.ref);
    }
  }

  clear(): void {
    this.#pendingUsage.clear();
  }

  #resolve(toolName: string, config: FabricConfig): ResolvedFabricAction {
    const metadata = this.pi.getAllTools().find((tool) => tool.name === toolName);
    const builtin = metadata?.sourceInfo.source === "builtin";
    const provider = builtin ? "pi" : "extensions";
    return {
      ref: provider + "." + toolName,
      provider,
      name: toolName,
      description: metadata?.description ?? "Direct Pi tool: " + toolName,
      inputSchema: isRecord(metadata?.parameters) ? metadata.parameters : {},
      risk: config.capture.risks[toolName] ?? config.capture.defaultRisk,
    };
  }
}
