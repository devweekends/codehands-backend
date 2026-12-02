import type { ModelRegistry, ModelDefinition } from "./model.types.js";

export const ROUTER_PHASES = [
  "analyze",
  "plan",
  "implement",
  "test",
  "review",
] as const;

export type RouterPhase = (typeof ROUTER_PHASES)[number];

export type ToolFormat = "anthropic" | "openai" | "gemini";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface RepoContext {
  language?: string;
  packageManager?: string;
  testCommand?: string;
  conventions?: string;
  files?: string[];
  notes?: string;
}

export interface PackPromptOptions {
  phase: RouterPhase | string;
  modelId: string;
  messages?: ChatMessage[];
  userPrompt?: string;
  repoContext?: RepoContext;
  tools?: AgentToolDefinition[];
  registry?: ModelRegistry;
  customSystemPrompt?: string;
}

export interface PackedPrompt {
  phase: string;
  modelId: string;
  provider: string;
  toolFormat: ToolFormat;
  jsonMode: boolean;
  system: string;
  tools: unknown[];
  messages: ChatMessage[];
  stablePrefix: string;
}

/**
 * Standard coding agent tools available in CodeHands
 */
export const DEFAULT_CODING_TOOLS: AgentToolDefinition[] = [
  {
    name: "list_dir",
    description: "List directory contents with optional max depth",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path relative to repository root" },
        max_depth: { type: "number", description: "Maximum recursion depth" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_file",
    description: "Read file contents with optional line range",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to repository root" },
        start_line: { type: "number", description: "1-based starting line number" },
        end_line: { type: "number", description: "1-based ending line number" },
      },
      required: ["path"],
    },
  },
  {
    name: "search",
    description: "Search file contents or grep symbols across the workspace",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Regex or substring search term" },
        file_pattern: { type: "string", description: "Glob pattern for matching file paths" },
      },
      required: ["query"],
    },
  },
  {
    name: "apply_patch",
    description: "Apply a unified diff patch to modify repository files safely",
    parameters: {
      type: "object",
      properties: {
        patch: { type: "string", description: "Unified diff format patch string" },
      },
      required: ["patch"],
    },
  },
  {
    name: "run_command",
    description: "Run safe sandbox commands such as tests or builds",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute in sandbox" },
      },
      required: ["command"],
    },
  },
];

/**
 * Formats a canonical tool definition into Anthropic's tool format:
 * { name, description, input_schema }
 */
export function formatToolForAnthropic(tool: AgentToolDefinition): {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  };
}

/**
 * Formats a canonical tool definition into OpenAI's function calling format:
 * { type: "function", function: { name, description, parameters } }
 */
export function formatToolForOpenAI(tool: AgentToolDefinition): {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
} {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

/**
 * Formats a canonical tool definition into Gemini's function declaration format:
 * { name, description, parameters }
 */
export function formatToolForGemini(tool: AgentToolDefinition): {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

/**
 * Normalizes tool definitions for a target provider format
 */
export function formatToolsForProvider(
  tools: AgentToolDefinition[],
  toolFormat: ToolFormat,
): unknown[] {
  switch (toolFormat) {
    case "anthropic":
      return tools.map(formatToolForAnthropic);
    case "openai":
      return tools.map(formatToolForOpenAI);
    case "gemini":
      return tools.map(formatToolForGemini);
    default:
      return tools.map(formatToolForAnthropic);
  }
}

/**
 * Detects the tool format and JSON mode capabilities from model metadata
 */
export function resolveModelCapabilities(
  modelId: string,
  registry?: ModelRegistry,
): { provider: string; toolFormat: ToolFormat; jsonMode: boolean } {
  const modelDef: ModelDefinition | undefined = registry?.models?.find(
    (m: ModelDefinition) => m.id === modelId,
  );

  let provider = modelDef?.provider || "anthropic";
  let toolFormat: ToolFormat = "anthropic";
  let jsonMode = false;

  if (modelDef?.capabilities) {
    for (const cap of modelDef.capabilities) {
      if (cap === "tool_format:openai") toolFormat = "openai";
      else if (cap === "tool_format:gemini") toolFormat = "gemini";
      else if (cap === "tool_format:anthropic") toolFormat = "anthropic";
      else if (cap === "json_mode" || cap === "json") jsonMode = true;
    }
  }

  // Infer provider & format from model ID or provider name if not explicitly tagged
  const lowerId = modelId.toLowerCase();
  const lowerProvider = provider.toLowerCase();

  if (lowerProvider === "openai" || lowerId.includes("gpt") || lowerId.includes("o1") || lowerId.includes("o3")) {
    provider = "openai";
    toolFormat = "openai";
    jsonMode = true;
  } else if (lowerProvider === "gemini" || lowerProvider === "google" || lowerId.includes("gemini")) {
    provider = "gemini";
    toolFormat = "gemini";
    jsonMode = true;
  } else if (lowerProvider === "anthropic" || lowerId.includes("claude")) {
    provider = "anthropic";
    toolFormat = "anthropic";
  }

  return { provider, toolFormat, jsonMode };
}

/**
 * Generates phase-specific system prompt guidelines
 */
export function buildPhaseSystemPrompt(
  phase: string,
  repoContext?: RepoContext,
  toolFormat: ToolFormat = "anthropic",
): string {
  let phaseInstructions = "";

  switch (phase) {
    case "analyze":
      phaseInstructions =
        "You are the CodeHands Analysis Agent. Your goal is to inspect the codebase, understand the problem, identify candidate files and reproduction steps, and outline the root cause. DO NOT apply patches or modify files during analysis.";
      break;
    case "plan":
      phaseInstructions =
        "You are the CodeHands Planning Agent. Your goal is to design an implementation plan. Detail exactly which files to edit, list proposed modifications, anticipate edge cases, and define required test verifications.";
      break;
    case "implement":
      phaseInstructions =
        "You are the CodeHands Implementation Agent. Your goal is to write clean, minimal, and correct code changes using apply_patch. Only edit relevant files and adhere strictly to repository conventions.";
      break;
    case "test":
      phaseInstructions =
        "You are the CodeHands Testing Agent. Your goal is to run and inspect automated tests in the sandbox, verify that the bug is resolved, and report any assertion failures or regressions.";
      break;
    case "review":
      phaseInstructions =
        "You are the CodeHands Review Agent. Your goal is to review code changes and diffs. Verify correctness, check against task specifications, ensure no unintended modifications exist, and issue a definitive VERDICT (APPROVE, REVISE, or REJECT).";
      break;
    default:
      phaseInstructions = `You are a CodeHands Agent working on phase: ${phase}. Complete the requested operations accurately and concisely.`;
  }

  let contextBlock = "";
  if (repoContext) {
    const lines: string[] = [];
    if (repoContext.language) lines.push(`Language: ${repoContext.language}`);
    if (repoContext.packageManager) lines.push(`Package Manager: ${repoContext.packageManager}`);
    if (repoContext.testCommand) lines.push(`Test Command: ${repoContext.testCommand}`);
    if (repoContext.conventions) lines.push(`Conventions: ${repoContext.conventions}`);
    if (repoContext.notes) lines.push(`Repo Memory:\n${repoContext.notes}`);
    if (repoContext.files && repoContext.files.length > 0) {
      lines.push(`Workspace Files (top ${Math.min(repoContext.files.length, 30)}):\n${repoContext.files.slice(0, 30).join("\n")}`);
    }
    contextBlock = lines.join("\n");
  }

  if (toolFormat === "anthropic") {
    return [
      "<instructions>",
      phaseInstructions,
      "</instructions>",
      contextBlock ? `<repo_context>\n${contextBlock}\n</repo_context>` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (toolFormat === "openai") {
    return [
      "# System Instructions",
      phaseInstructions,
      contextBlock ? `## Repository Context\n${contextBlock}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return [
    "System Instructions:",
    phaseInstructions,
    contextBlock ? `Repository Context:\n${contextBlock}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Packages a prompt per phase and target model.
 * Produces structured system prompts, normalized tools, jsonMode flags,
 * and computes the stable prefix for caching.
 */
export function packPrompt(options: PackPromptOptions): PackedPrompt {
  const {
    phase,
    modelId,
    messages = [],
    userPrompt = "",
    repoContext,
    tools = DEFAULT_CODING_TOOLS,
    registry,
    customSystemPrompt,
  } = options;

  const { provider, toolFormat, jsonMode: baseJsonMode } = resolveModelCapabilities(
    modelId,
    registry,
  );

  const phaseSystemPrompt = customSystemPrompt || buildPhaseSystemPrompt(phase, repoContext, toolFormat);
  const formattedTools = formatToolsForProvider(tools, toolFormat);

  // Phases like review or test can request structured JSON mode if supported
  const jsonMode = baseJsonMode || phase === "review";

  const allMessages: ChatMessage[] = [...messages];
  if (userPrompt && !allMessages.some((m: ChatMessage) => m.content === userPrompt)) {
    allMessages.push({ role: "user", content: userPrompt });
  }

  // The stable prefix is the invariant system prompt and tool definitions
  // that can be cached across consecutive phase calls.
  const toolSignatures = tools.map((t) => `${t.name}:${JSON.stringify(t.parameters)}`).join(";");
  const stablePrefix = `${phaseSystemPrompt}\n---TOOLS---\n${toolSignatures}`;

  return {
    phase,
    modelId,
    provider,
    toolFormat,
    jsonMode,
    system: phaseSystemPrompt,
    tools: formattedTools,
    messages: allMessages,
    stablePrefix,
  };
}
