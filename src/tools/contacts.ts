import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapUntrusted } from "../format/untrusted.js";
import type { Contact, ContactService } from "../services/ContactService.js";
import { toolErrorResult } from "./result.js";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One contact per line. Names and addresses come from email headers, so the caller wraps this. */
export function formatContactLine(c: Contact): string {
  const who = c.name ? `${c.name} <${c.address}>` : c.address;
  const history = [
    c.sentCount > 0 ? `you wrote ${plural(c.sentCount, "time")}` : "",
    c.receivedCount > 0 ? `in ${plural(c.receivedCount, "message")} from or with them` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const last = c.lastContact ? `last ${c.lastContact.toISOString().slice(0, 10)}` : "";
  const flag = c.automated ? "automated sender" : "";
  return `- ${who}${[history, last, flag].filter(Boolean).length ? " | " : ""}${[
    history,
    last,
    flag,
  ]
    .filter(Boolean)
    .join(" | ")}`;
}

export function formatContacts(
  query: string,
  result: { contacts: Contact[]; total: number },
): string {
  const q = query.trim();
  if (result.contacts.length === 0) {
    return q
      ? `No one in your recent mail matches "${q}". This only covers people you have written to or heard from in about the last year.`
      : "No contacts found in your recent mail.";
  }
  const shown =
    result.total > result.contacts.length
      ? `Top ${result.contacts.length} of ${result.total}`
      : `${result.total}`;
  const header =
    `${shown} ${result.total === 1 ? "contact" : "contacts"}${q ? ` matching "${q}"` : ""}, most relevant first. ` +
    "Experimental: built from your mail headers (last year), not from Proton Contacts.";
  return `${header}\n${wrapUntrusted(result.contacts.map(formatContactLine).join("\n"))}`;
}

export function registerContactTools(server: McpServer, contacts: ContactService): void {
  server.registerTool(
    "search_contacts",
    {
      title: "Search contacts (experimental)",
      description:
        "EXPERIMENTAL. Find a person's email address by name or address fragment. Proton Bridge does not expose Proton Contacts, " +
        "so this is built from the headers of your recent mail (about the last year, newest 500 messages of Sent and All Mail): " +
        "people you wrote to rank first, then people who wrote to you; frequent and recent contact ranks higher. " +
        "Someone you have never exchanged mail with will not be found, and display names are whatever senders used. " +
        "Use it to look up an address before create_draft. Read-only.",
      inputSchema: {
        query: z
          .string()
          .max(200)
          .default("")
          .describe(
            "Part of a name or address, for example 'sara' or 'sara lopez' or 'example.com'. Every word must match. Empty lists the closest contacts.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Most contacts to return. Default 10."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        const result = await contacts.search(query, limit);
        return { content: [{ type: "text", text: formatContacts(query, result) }] };
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}
