import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapUntrusted } from "../format/untrusted.js";
import { MAX_BATCH, type ItemResult, type OrganizeService } from "../services/OrganizeService.js";
import { toolErrorResult } from "./result.js";

// ---------------------------------------------------------------- formatting

/**
 * One line per message. Subjects come from email, so the list sits inside an untrusted
 * block; the summary line above it is ours.
 */
export function formatBatch(verb: string, results: ItemResult[], extra: string[] = []): string {
  const ok = results.filter((r) => r.ok).length;
  const head =
    ok === results.length
      ? `${verb}: all ${ok} message${ok === 1 ? "" : "s"} succeeded.`
      : `${verb}: ${ok} of ${results.length} succeeded, ${results.length - ok} failed.`;
  const lines = results.map((r, i) => {
    const subject = r.subject ? `"${r.subject}"` : "(no subject)";
    const state = r.ok ? "OK" : "FAILED";
    const newId = r.newId ? ` new id: ${r.newId}` : "";
    return `${i + 1}. ${state} ${subject}: ${r.detail}${newId}\n   id: ${r.id}`;
  });
  const notes = [...extra];
  if (results.some((r) => r.newId)) {
    notes.push("Moved messages have new ids; use the new id shown, not the old one.");
  }
  return [head, wrapUntrusted(lines.join("\n")), ...notes].join("\n\n");
}

// ---------------------------------------------------------------- input schemas

const ids = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_BATCH)
  .describe(
    `Message ids exactly as search_messages, get_message or get_thread returned them. At most ${MAX_BATCH} per call.`,
  );

const labels = z
  .array(z.string().min(1).max(200))
  .min(1)
  .max(10)
  .describe("Label names as list_folders shows them, for example Invoices.");

const name = z.string().min(1).max(100);

// ---------------------------------------------------------------- registration

export function registerOrganizeTools(server: McpServer, organize: OrganizeService): void {
  server.registerTool(
    "mark_messages",
    {
      title: "Mark messages read, unread or starred",
      description:
        "Set read/unread and/or starred/unstarred on one or more messages. Only those flags change; the messages stay where they are. " +
        "Set at least one of read or starred. Each message gets its own result, so one bad id does not stop the rest.",
      inputSchema: {
        ids,
        read: z.boolean().optional().describe("true marks as read, false as unread."),
        starred: z.boolean().optional().describe("true adds the star, false removes it."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const results = await organize.mark(args.ids, { read: args.read, starred: args.starred });
        return { content: [{ type: "text", text: formatBatch("mark_messages", results) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "move_messages",
    {
      title: "Move messages to a folder, Archive or Trash",
      description:
        "Move messages to a folder: Archive, Trash, Inbox, Spam, or a custom folder from list_folders (Folders/...). " +
        "Moving to Trash is not a permanent delete: Proton keeps trashed mail for 30 days and it can be moved back. This tool never deletes permanently. " +
        "It cannot move mail into a label (use apply_labels) or into All Mail, Sent or Drafts. " +
        "A moved message gets a new id, shown in the result; the old id is out of date.",
      inputSchema: {
        ids,
        destination: z
          .string()
          .min(1)
          .describe(
            "'archive', 'trash', 'inbox', 'spam', or a folder path or name such as Folders/Work.",
          ),
      },
      // Trash is reachable, so clients should show the stronger approval prompt.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const { to, results } = await organize.move(args.ids, args.destination);
        const stale = results.some((r) => r.ok && r.detail.startsWith("moved") && !r.newId);
        const extra = stale
          ? ["The server did not report new ids for some moved messages. Search again to get them."]
          : [];
        return {
          content: [
            { type: "text", text: formatBatch(`move_messages to ${to.path}`, results, extra) },
          ],
        };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "apply_labels",
    {
      title: "Add labels to messages",
      description:
        "Add one or more existing Proton labels to messages. The messages stay in their folders and keep their ids. " +
        "A label that does not exist yet must be made with create_label first.",
      inputSchema: { ids, labels },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const results = await organize.applyLabels(args.ids, args.labels);
        return { content: [{ type: "text", text: formatBatch("apply_labels", results) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "remove_labels",
    {
      title: "Remove labels from messages",
      description:
        "Remove one or more labels from messages. Only the label is removed: the messages stay in their folders and are not deleted, and the label itself is kept.",
      inputSchema: { ids, labels },
      // Removal deletes the message's entry inside the label, so show the stronger prompt.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const results = await organize.removeLabels(args.ids, args.labels);
        return { content: [{ type: "text", text: formatBatch("remove_labels", results) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "create_label",
    {
      title: "Create a label",
      description:
        "Create a new Proton label. Does nothing if it already exists. Then use apply_labels to put it on messages.",
      inputSchema: {
        name: name.describe(
          "Label name, up to 100 characters, no slashes. Names such as Inbox or Trash are reserved.",
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const r = await organize.createLabel(args.name);
        return {
          content: [
            {
              type: "text",
              text: r.created ? `Created label ${r.path}.` : `Label ${r.path} already exists.`,
            },
          ],
        };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "create_folder",
    {
      title: "Create a folder",
      description:
        "Create a new Proton folder (under Folders/), optionally inside an existing folder. Does nothing if it already exists. Move mail into it with move_messages.",
      inputSchema: {
        name: name.describe(
          "Folder name, up to 100 characters, no slashes. Names such as Inbox or Trash are reserved.",
        ),
        parent: z
          .string()
          .optional()
          .describe("An existing custom folder to create it inside. Omit for a top-level folder."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const r = await organize.createFolder(args.name, args.parent);
        return {
          content: [
            {
              type: "text",
              text: r.created ? `Created folder ${r.path}.` : `Folder ${r.path} already exists.`,
            },
          ],
        };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}
