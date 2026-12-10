import { ImapFlow } from "imapflow";

/**
 * Empties the test account: every message in INBOX and every other mailbox.
 *
 * GreenMail sometimes drops the connection when a mailbox holding \Deleted mail or
 * children is deleted, so this reconnects and keeps going until only INBOX is left.
 */
export async function wipeAccount(connect: () => Promise<ImapFlow>): Promise<void> {
  let client = await connect();
  try {
    for (let pass = 0; pass < 6; pass++) {
      const boxes = (await client.list()).sort((a, b) => b.path.length - a.path.length);
      if (boxes.every((b) => b.path === "INBOX") && pass > 0) return;
      for (const box of boxes) {
        try {
          if (!box.flags.has("\\Noselect")) {
            const lock = await client.getMailboxLock(box.path);
            try {
              await client.messageDelete("1:*").catch(() => undefined);
            } finally {
              lock.release();
            }
          }
          if (box.path !== "INBOX") await client.mailboxDelete(box.path);
        } catch {
          if (!client.usable) client = await connect();
        }
      }
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}
