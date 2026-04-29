import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.join(__dirname, "..");
const FAILURE_LOG_PATH = path.join(PROJECT_ROOT, "output", "failures.json");

export async function logFailure(productId: number | string, error: any, context: string) {
    const errorMessage = error.message || String(error);
    const errorType = isCreditIssue(error) ? "credit_issue" : "other_failure";

    const entry = {
        productId,
        timestamp: new Date().toISOString(),
        context,
        errorType,
        errorMessage,
        details: error.response?.data || error,
    };

    try {
        await mkdir(path.dirname(FAILURE_LOG_PATH), { recursive: true });

        let existingData: any[] = [];
        try {
            const content = await readFile(FAILURE_LOG_PATH, "utf-8");
            if (content.trim().startsWith("[")) {
                existingData = JSON.parse(content);
            } else if (content.trim()) {
                // Recover invalid JSON Lines format previously saved
                existingData = content.trim().split("\n").map(line => {
                    try { return JSON.parse(line); } catch (e) { return null; }
                }).filter(Boolean);
            }
        } catch (readError) {
            // File might not exist or be completely empty, which is fine
        }

        existingData.push(entry);

        await writeFile(FAILURE_LOG_PATH, JSON.stringify(existingData, null, 4));
        console.log(`[Failure Logged] Product ${productId}: ${errorMessage}`);
    } catch (logError) {
        console.error("Failed to write to failure log file:", logError);
    }
}

export function isCreditIssue(error: any): boolean {
    const msg = (error.message || "").toLowerCase();
    const code = (error.code || "").toLowerCase();
    const status = error.status || error.response?.status;

    // OpenAI: insufficient_quota (429)
    // Gemini: RESOURCE_EXHAUSTED (429)
    if (status === 429) return true;
    if (msg.includes("quota") || msg.includes("credit") || msg.includes("limit exceeded")) return true;
    if (code.includes("insufficient_quota") || code.includes("quota_exceeded")) return true;

    return false;
}
