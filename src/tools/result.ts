import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { UserFacingError } from "../util/errors.js";
import { logger } from "../util/logger.js";

/** Converts any thrown error into an MCP tool error result Claude can relay to the user. */
export function toolErrorResult(err: unknown): CallToolResult {
  if (err instanceof UserFacingError) {
    return { isError: true, content: [{ type: "text", text: err.toText() }] };
  }
  logger.error({ err }, "Unexpected tool error");
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: `Unexpected error: ${message}` }] };
}
