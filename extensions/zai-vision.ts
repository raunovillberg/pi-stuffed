/**
 * Z.AI Vision MCP Bridge
 *
 * Bridges the Z.AI Visual Understanding MCP server (@z_ai/mcp-server, stdio
 * transport) into pi as native tools. Pi has no built-in MCP support, so this
 * extension is a minimal MCP client: it spawns the server, performs the
 * initialize handshake, lists its tools, and re-registers each one via
 * pi.registerTool() with the server's own JSON Schema passed straight through
 * (pi validates plain JSON Schema tool arguments natively). Tool calls are
 * proxied via MCP tools/call.
 *
 * Exposed tools (from the server, v0.1.5): ui_to_artifact,
 * extract_text_from_screenshot, diagnose_error_screenshot,
 * understand_technical_diagram, analyze_data_visualization, ui_diff_check,
 * analyze_image, analyze_video.
 *
 * Note: images are not pasted into pi; point the tools at a local file path
 * or URL, e.g. "What does ./screenshot.png say?".
 *
 * Configuration (environment variables):
 *   Z_AI_API_KEY / ZAI_API_KEY  - Z.AI API key (required; the first that is
 *                                 set wins). ANTHROPIC_AUTH_TOKEN is NOT used
 *                                 as a fallback here, unlike the server.
 *   Z_AI_MODE                   - platform mode (default: ZAI)
 *   PI_ZAI_MCP_COMMAND          - command to launch the server, shell-style
 *                                 (default: "npx -y @z_ai/mcp-server@latest";
 *                                 needs Node >= 22)
 *   PI_ZAI_MCP_CONNECT_TIMEOUT  - ms allowed for server startup handshake
 *                                 (default: 8000; tool calls are not timed
 *                                 out, cancel with Esc)
 *
 * The server additionally honors Z_AI_VISION_MODEL, Z_AI_TIMEOUT,
 * Z_AI_RETRY_COUNT, etc. — they are inherited from the environment.
 *
 * Commands:
 *   /zai-vision [refresh]  - show bridge status, or re-sync tools
 *
 * Lifecycle: the server process is started at session_start (bounded wait so
 * the tools exist for the first turn) and killed at session_shutdown. If the
 * connection dies mid-session, the next tool call attempts one reconnect.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_COMMAND = "npx -y @z_ai/mcp-server@latest";
const DEFAULT_MODE = "ZAI";
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const HANDSHAKE_TIMEOUT_MS = 60_000; // npx cold install can be slow
const STDERR_TAIL_LINES = 12;

/** Human-readable labels for known server tools; unknown names are title-cased. */
const TOOL_LABELS: Record<string, string> = {
	ui_to_artifact: "UI to Artifact",
	extract_text_from_screenshot: "Extract Text from Screenshot",
	diagnose_error_screenshot: "Diagnose Error Screenshot",
	understand_technical_diagram: "Understand Technical Diagram",
	analyze_data_visualization: "Analyze Data Visualization",
	ui_diff_check: "UI Diff Check",
	analyze_image: "Analyze Image",
	analyze_video: "Analyze Video",
};

interface JsonRpcError {
	code: number;
	message: string;
	data?: unknown;
}

interface McpTool {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

interface McpToolCallResult {
	content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	isError?: boolean;
}

interface RequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

class McpError extends Error {
	constructor(message: string, readonly stderrTail?: string) {
		super(message);
		this.name = "McpError";
	}
}

/** Minimal newline-delimited JSON-RPC client over a child process's stdio. */
class StdioMcpClient {
	private child: ChildProcess | null = null;
	private buffer = "";
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; onCancel?: () => void }
	>();
	private readonly stderrTail: string[] = [];
	private closed = false;
	private closeReason = "";
	onNotification: ((method: string, params: unknown) => void) | undefined;

	constructor(
		private readonly command: string,
		private readonly args: string[],
		private readonly env: Record<string, string | undefined>,
	) {}

	get isClosed(): boolean {
		return this.closed;
	}

	getStderrTail(): string {
		return this.stderrTail.join("\n");
	}

	start(): void {
		if (this.child) return;
		this.child = spawn(this.command, this.args, {
			env: this.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (chunk: string) => this.onStdout(chunk));
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (!line.trim()) continue;
				this.stderrTail.push(line.trimEnd());
				if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
			}
		});
		this.child.on("error", (error) => this.failAll(new McpError(`Failed to start "${this.command}": ${error.message}`)));
		this.child.on("exit", (code, signal) => {
			this.failAll(new McpError(`MCP server exited (code=${code} signal=${signal})`, this.getStderrTail()));
		});
	}

	private onStdout(chunk: string): void {
		this.buffer += chunk;
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line) this.onMessage(line);
			newline = this.buffer.indexOf("\n");
		}
	}

	private onMessage(line: string): void {
		let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: JsonRpcError };
		try {
			message = JSON.parse(line);
		} catch {
			return; // non-JSON chatter on stdout; ignore
		}
		if (message.method && message.id === undefined) {
			this.onNotification?.(message.method, message.params);
			return;
		}
		if (typeof message.id === "number" && this.pending.has(message.id)) {
			const entry = this.pending.get(message.id)!;
			this.pending.delete(message.id);
			clearTimeout(entry.timer);
			if (message.error) {
				entry.reject(new McpError(`MCP error ${message.error.code}: ${message.error.message}`));
			} else {
				entry.resolve(message.result);
			}
		}
	}

	private failAll(error: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.closeReason = error.message;
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.onCancel?.();
			entry.reject(error);
		}
		this.pending.clear();
	}

	notify(method: string, params?: unknown): void {
		if (!this.child?.stdin || this.closed) return;
		this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
	}

	request<T>(method: string, params?: unknown, options: RequestOptions = {}): Promise<T> {
		if (this.closed || !this.child?.stdin) {
			return Promise.reject(new McpError(`MCP server is not running: ${this.closeReason}`, this.getStderrTail()));
		}
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new McpError(`MCP request "${method}" timed out after ${options.timeoutMs}ms`, this.getStderrTail()));
			}, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);

			const entry = {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
				onCancel: undefined as (() => void) | undefined,
			};
			if (options.signal) {
				const signal = options.signal;
				const abort = () => {
					this.pending.delete(id);
					clearTimeout(timer);
					this.notify("notifications/cancelled", { requestId: id, reason: "Client cancelled request" });
					reject(new Error("Operation aborted"));
				};
				if (signal.aborted) {
					clearTimeout(timer);
					reject(new Error("Operation aborted"));
					return;
				}
				signal.addEventListener("abort", abort, { once: true });
				entry.onCancel = () => signal.removeEventListener("abort", abort);
			}
			this.pending.set(id, entry);
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
	}

	close(): void {
		this.failAll(new McpError("Client closed"));
		this.child?.kill();
		this.child = null;
	}
}

/** Shell-style split that honors double/single quotes. */
function splitCommand(command: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	for (const char of command.trim()) {
		if (quote) {
			if (char === quote) quote = undefined;
			else current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
		} else if (/\s/.test(char)) {
			if (current) parts.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	if (current) parts.push(current);
	return parts;
}

function titleCase(name: string): string {
	return name.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Map MCP content blocks to pi tool result content (text/image pass through 1:1). */
function mapContent(blocks: NonNullable<McpToolCallResult["content"]>): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
	return blocks.map((block) => {
		if (block.type === "text" && typeof block.text === "string") {
			return { type: "text" as const, text: block.text };
		}
		if (block.type === "image" && typeof block.data === "string") {
			return { type: "image" as const, data: block.data, mimeType: block.mimeType ?? "image/png" };
		}
		if (block.type === "resource" && block.resource && typeof block.resource === "object") {
			const resource = block.resource as { uri?: string; text?: string };
			return { type: "text" as const, text: resource.text ?? `[resource: ${resource.uri ?? "unknown"}]` };
		}
		return { type: "text" as const, text: `[unsupported ${block.type} content omitted]` };
	});
}

export default function (pi: ExtensionAPI) {
	let generation = 0;
	let client: StdioMcpClient | null = null;
	let connecting: Promise<void> | null = null;
	let lastError: string | null = null;
	let serverLabel = "";
	let registeredToolNames: string[] = [];

	function resolveApiKey(): string | undefined {
		return process.env.Z_AI_API_KEY?.trim() || process.env.ZAI_API_KEY?.trim() || undefined;
	}

	/** Start the server and perform the MCP handshake. Idempotent per session. */
	async function ensureClient(): Promise<StdioMcpClient> {
		if (client && !client.isClosed) return client;

		const apiKey = resolveApiKey();
		if (!apiKey) {
			throw new McpError("No API key found. Set Z_AI_API_KEY (or ZAI_API_KEY) in your environment.");
		}

		const [command, ...args] = splitCommand(process.env.PI_ZAI_MCP_COMMAND?.trim() || DEFAULT_COMMAND);
		const mcp = new StdioMcpClient(command, args, {
			...process.env,
			Z_AI_API_KEY: apiKey,
			Z_AI_MODE: process.env.Z_AI_MODE?.trim() || DEFAULT_MODE,
		});
		mcp.onNotification = (method) => {
			if (method === "notifications/tools/list_changed") void refreshRegisteredTools();
		};
		mcp.start();

		const init = await mcp.request<{ serverInfo?: { name?: string; version?: string } }>("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "pi-zai-vision-bridge", version: "0.1.0" },
		});
		mcp.notify("notifications/initialized");

		client = mcp;
		serverLabel = init.serverInfo ? `${init.serverInfo.name ?? "unknown"} ${init.serverInfo.version ?? ""}`.trim() : "MCP server";
		return mcp;
	}

	async function listTools(mcp: StdioMcpClient): Promise<McpTool[]> {
		const tools: McpTool[] = [];
		let cursor: string | undefined;
		do {
			const page = await mcp.request<{ tools?: McpTool[]; nextCursor?: string }>("tools/list", cursor ? { cursor } : {});
			tools.push(...(page.tools ?? []));
			cursor = page.nextCursor;
		} while (cursor);
		return tools;
	}

	/** (Re-)register server tools as pi tools. Same-name registration overwrites, so this is idempotent. */
	function registerTools(mcp: StdioMcpClient, tools: McpTool[]): number {
		let count = 0;
		for (const tool of tools) {
			if (!tool.inputSchema || tool.inputSchema.type !== "object") continue;
			const schema = { ...tool.inputSchema };
			delete schema.$schema;
			pi.registerTool({
				name: tool.name,
				label: TOOL_LABELS[tool.name] ?? titleCase(tool.name),
				description: tool.description ?? `Z.AI vision tool ${tool.name}`,
				promptSnippet: `${tool.name}: Z.AI vision analysis (args and details in tool description)`,
				parameters: schema as any,
				async execute(_toolCallId, params, signal) {
					// Reconnect once if the connection died mid-session.
					const active = client && !client.isClosed ? client : await ensureClient();
					const result = await active.request<McpToolCallResult>("tools/call", { name: tool.name, arguments: params }, { signal });
					const content = mapContent(result.content ?? []);
					const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
					if (result.isError) throw new Error(text || `MCP tool ${tool.name} failed`);
					return { content: content.length > 0 ? content : [{ type: "text", text: "(empty result)" }], details: { server: serverLabel } };
				},
			});
			count++;
		}
		registeredToolNames = tools.map((t) => t.name);
		return count;
	}

	/** Connect (if needed) and (re-)register tools. Safe to call repeatedly. */
	async function syncTools(): Promise<number> {
		lastError = null;
		const mcp = await ensureClient();
		return registerTools(mcp, await listTools(mcp));
	}

	async function refreshRegisteredTools(): Promise<void> {
		try {
			await syncTools();
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}

	pi.on("session_start", async (event, ctx) => {
		generation++;
		const gen = generation;

		// Fresh state per session (old instance was shut down, but be safe on "resume").
		client?.close();
		client = null;
		connecting = null;
		lastError = null;

		if (!resolveApiKey()) {
			lastError = "No API key found. Set Z_AI_API_KEY (or ZAI_API_KEY) to enable Z.AI vision tools.";
			if (ctx.hasUI) ctx.ui.notify("Z.AI Vision: disabled (no API key)", "error");
			return;
		}

		// Connect in the background; bound the wait so a cold npx install cannot
		// stall session startup. If the sync completes after the wait, tools are
		// still registered (and reported) for subsequent turns.
		connecting = syncTools()
			.then((count) => {
				if (gen !== generation) return;
				if (ctx.hasUI) ctx.ui.notify(`Z.AI Vision ready: ${count} tools (${serverLabel})`, "info");
			})
			.catch((error) => {
				if (gen !== generation) return;
				client?.close();
				client = null;
				lastError = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(`Z.AI Vision failed: ${lastError}. Use /zai-vision refresh to retry.`, "error");
			});

		const waitMs = Number.parseInt(process.env.PI_ZAI_MCP_CONNECT_TIMEOUT ?? "", 10);
		await Promise.race([
			connecting.then(
				() => undefined,
				() => undefined,
			),
			new Promise((resolve) => setTimeout(resolve, Number.isFinite(waitMs) && waitMs > 0 ? waitMs : DEFAULT_CONNECT_TIMEOUT_MS)),
		]);
	});

	pi.on("session_shutdown", () => {
		generation++;
		client?.close();
		client = null;
		connecting = null;
	});

	pi.registerCommand("zai-vision", {
		description: "Z.AI Vision MCP bridge status (arg: refresh to re-sync)",
		handler: async (args, ctx) => {
			if (args.trim() === "refresh") {
				try {
					const count = await syncTools();
					ctx.ui.notify(`Z.AI Vision: re-synced ${count} tools (${serverLabel})`, "info");
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`Z.AI Vision refresh failed: ${lastError}`, "error");
				}
				return;
			}
			const status = client && !client.isClosed ? `connected (${serverLabel})` : "disconnected";
			const tools = registeredToolNames.length > 0 ? registeredToolNames.join(", ") : "none";
			const error = lastError ? `\nLast error: ${lastError}` : "";
			ctx.ui.notify(`Z.AI Vision: ${status}\nTools: ${tools}${error}`, "info");
		},
	});
}
