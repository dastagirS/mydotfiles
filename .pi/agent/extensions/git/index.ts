import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { AUTH_NOTICE, bypassReason, needsAuthNotice } from "./guard.ts";

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text: string } =>
			typeof part === "object" && part !== null && "text" in part && typeof (part as { text: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n");
}

export default function gitGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		const reason = bypassReason(event.input.command);
		if (reason) return { block: true, reason };
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== "bash") return;
		const command = typeof event.input?.command === "string" ? event.input.command : "";
		if (!needsAuthNotice(command, textOf(event.content))) return;
		const content = event.content.filter((part) => typeof part === "object" && part !== null);
		return { content: [...content, { type: "text" as const, text: AUTH_NOTICE }] };
	});
}
