import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Folder, FolderService } from "../services/FolderService.js";
import { toolErrorResult } from "./result.js";

export function formatFolders(folders: Folder[]): string {
  if (folders.length === 0) return "No folders found.";
  const section = (title: string, items: Folder[]) => {
    if (items.length === 0) return "";
    const lines = items.map((f) => {
      const counts = f.total === undefined ? "" : ` (${f.unread ?? 0} unread / ${f.total} total)`;
      return `- ${f.name}${counts}  [path: ${f.path}]`;
    });
    return `${title}\n${lines.join("\n")}`;
  };
  return [
    section(
      "System folders",
      folders.filter((f) => f.kind === "system"),
    ),
    section(
      "Folders",
      folders.filter((f) => f.kind === "folder"),
    ),
    section(
      "Labels",
      folders.filter((f) => f.kind === "label"),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function registerFolderTools(server: McpServer, folders: FolderService): void {
  server.registerTool(
    "list_folders",
    {
      title: "List folders and labels",
      description:
        "List the Proton Mail system folders, custom folders and labels, with unread and total message counts. Use the returned path with other tools.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const list = await folders.listFolders();
        return { content: [{ type: "text", text: formatFolders(list) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}
