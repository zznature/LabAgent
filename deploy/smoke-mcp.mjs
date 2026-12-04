import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// This fixture has no hardware, filesystem tools, or provider calls.
const filename = fileURLToPath(import.meta.url);
if (process.argv.includes("--server")) {
	const lines = createInterface({ input: process.stdin });
	for await (const line of lines) {
		const request = JSON.parse(line);
		if (request.id === undefined) continue;
		let result;
		switch (request.method) {
			case "initialize":
				result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "labagents-offline-smoke", version: "1.0.0" } };
				break;
			case "tools/list":
				result = { tools: [{ name: "offline_status", description: "Synthetic status; no hardware", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] };
				break;
			case "ping": result = {}; break;
			default:
				process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } })}\n`);
				continue;
		}
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
	}
} else {
	const root = mkdtempSync(join(tmpdir(), "labagents-mcp-smoke-"));
	try {
		const agentDir = join(root, "agent");
		const workspace = join(root, "workspace");
		mkdirSync(agentDir);
		mkdirSync(workspace);
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { offline: { command: process.execPath, args: [filename, "--server"], exposure: "direct", timeout: 10 } } }));
		const cli = resolve(dirname(filename), "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		const output = execFileSync(process.execPath, [cli, "mcp", "list"], {
			cwd: workspace,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" },
			encoding: "utf8", timeout: 30_000,
		});
		assert.match(output, /offline_status/);
		console.log(output);
		console.log("Native MCP initialize + tools/list passed (isolated configuration, no hardware).");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
