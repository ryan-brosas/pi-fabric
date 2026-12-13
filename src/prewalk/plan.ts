// One bounded artifact shared by the readiness action, controller and transcript.
export interface PrewalkPlan {
  outcome: string;
  steps: string[];
  verification: string[];
  risks: string;
  files?: string[];
  verifyCommands?: string[];
  handoffNow?: boolean;
}

const textSchema = { type: "string", minLength: 1, maxLength: 4000 };
const listSchema = { type: "array", minItems: 1, maxItems: 32, items: textSchema };
const optionalFilesSchema = { type: "array", maxItems: 64, items: textSchema };
const optionalCommandsSchema = { type: "array", maxItems: 16, items: textSchema };
export const prewalkPlanSchema = {
  type: "object",
  properties: {
    outcome: textSchema,
    steps: listSchema,
    verification: listSchema,
    risks: textSchema,
    files: optionalFilesSchema,
    verifyCommands: optionalCommandsSchema,
    handoffNow: { type: "boolean" },
  },
  required: ["outcome", "steps", "verification", "risks"],
  additionalProperties: false,
};

export const checkedPrewalkPlan = (input: Record<string, unknown>): PrewalkPlan => {
  const text = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim() || value.length > 4000) {
      throw new Error("Prewalk plan fields must contain 1–4000 characters of nonblank text");
    }
    return value.trim();
  };
  const list = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
      throw new Error("Prewalk plan steps and verification need 1–32 entries");
    }
    return value.map(text);
  };
  const optionalList = (value: unknown, maxItems: number, name: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > maxItems) {
      throw new Error(`Prewalk plan ${name} may contain at most ${maxItems} entries`);
    }
    return value.map(text);
  };
  if (Object.keys(input).some((key) => !Object.hasOwn(prewalkPlanSchema.properties, key))) {
    throw new Error("Unknown prewalk plan field");
  }
  if (input.handoffNow !== undefined && typeof input.handoffNow !== "boolean") {
    throw new Error("Prewalk plan handoffNow must be a boolean");
  }
  const files = optionalList(input.files, 64, "files");
  const verifyCommands = optionalList(input.verifyCommands, 16, "verifyCommands");
  const plan: PrewalkPlan = {
    outcome: text(input.outcome),
    steps: list(input.steps),
    verification: list(input.verification),
    risks: text(input.risks),
    ...(files ? { files } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(input.handoffNow !== undefined ? { handoffNow: input.handoffNow } : {}),
  };
  if (JSON.stringify(plan).length > 20000) throw new Error("Prewalk plan exceeds 20000 characters");
  return plan;
};

export const prewalkPlanText = (plan: PrewalkPlan): string => [
  "Prewalk plan captured",
  plan.outcome,
  ...(plan.files?.length ? ["Files:", ...plan.files.map((file) => `- ${file}`)] : []),
  "Steps:", ...plan.steps.map((step, index) => `${index + 1}. ${step}`),
  "Verification:", ...plan.verification.map((check) => `- ${check}`),
  ...(plan.verifyCommands?.length ? ["Verify commands:", ...plan.verifyCommands.map((cmd) => `- ${cmd}`)] : []),
  `Risks: ${plan.risks}`,
].join("\n");
