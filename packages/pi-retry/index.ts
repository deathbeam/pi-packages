import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TAG = "[pi-retry]";
const ABORTED = /\bThis operation was aborted\b/i;
const PERMANENT = [
    /invalid\s*api\s*key/i,
    /invalid\s*authentication/i,
    /api\s*key\s*(not\s*found|missing|revoked)/i,
    /model\s*not\s*found/i,
    /unknown\s*model/i,
    /no\s*such\s*model/i,
    /model\s*does\s*not\s*exist/i,
    /unsupported\s*model/i,
    /cannot continue from message role/i,
];

export default function (pi: ExtensionAPI) {
    pi.on("message_end", (event, ctx) => {
        const message = event.message;
        if (message.role !== "assistant" || message.stopReason !== "error") return;
        const assistant = message as AssistantMessage;
        const errorMessage = assistant.errorMessage ?? "";
        if (errorMessage.includes(TAG)) return;
        if (ABORTED.test(errorMessage)) return;
        if (PERMANENT.some((pattern) => pattern.test(errorMessage))) return;
        if (isRetryableAssistantError(assistant)) return;
        let contextWindow: number | undefined;
        try {
            if (ctx.signal?.aborted) return;
            contextWindow = ctx.getContextUsage()?.contextWindow;
        } catch {
            return;
        }
        if (contextWindow !== undefined && isContextOverflow(assistant, contextWindow)) return;
        return { message: { ...assistant, errorMessage: `${TAG} provider returned error: ${errorMessage}` } };
    });
}
