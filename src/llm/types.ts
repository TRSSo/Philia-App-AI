import type { ProviderConfig } from "../config.js";

export type LlmTier = "auxiliary" | "chat" | "agent";
export type LlmLane = "interactive" | "background";
export type FinishReason =
	"stop" | "tool_calls" | "length" | "content_filter" | "error";

export interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface ToolCallItem {
	id: string;
	name: string;
	rawArguments: string;
	arguments: Record<string, unknown>;
	parseError?: string;
	thoughtSignature?: string;
}

export interface ThinkingBlock {
	text?: string;
	signature?: string;
	redactedData?: string;
	encryptedContent?: string;
	reasoningId?: string;
	reasoningContent?: string;
}

export interface MediaAttachment {
	mimeType: string;
	base64Data: string;
	sha256?: string;
}

export interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	media?: MediaAttachment[];
	toolCalls?: ToolCallItem[];
	toolCallId?: string;
	toolName?: string;
	thinking?: ThinkingBlock;
}

export interface LlmRequest {
	sessionId?: string;
	stickyProviderId?: string;
	stickyModel?: string;
	tier: LlmTier;
	lane?: LlmLane;
	systemPrompt: string;
	messages: ChatMessage[];
	tools?: ToolDefinition[];
	temperature?: number;
	maxOutputTokens?: number;
	reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high";
	signal?: AbortSignal;
}

export interface TokenUsage {
	inputTokens: number;
	outputTokens: number;
	cachedTokens?: number;
	reasoningTokens?: number;
}

export interface LlmResponse {
	providerId: string;
	model: string;
	text: string;
	toolCalls: ToolCallItem[];
	finishReason: FinishReason;
	truncatedToolCall: boolean;
	thinkingExhausted?: boolean;
	thinking?: ThinkingBlock;
	usage?: TokenUsage;
}

export interface AdapterCallOptions {
	provider: ProviderConfig;
	model: string;
	request: LlmRequest;
	allowLocalhost: boolean;
	fetchImpl?: typeof fetch;
}
