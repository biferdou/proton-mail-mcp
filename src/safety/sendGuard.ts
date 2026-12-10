import { UserFacingError } from "../util/errors.js";
import { Allowlist } from "./addresses.js";
import type { SendLog } from "./sendLog.js";

export interface SendPolicy {
  allow: boolean;
  allowlist: string[];
  maxPerHour: number;
}

const HOUR_MS = 60 * 60 * 1000;

/** Every rule a message must pass before it leaves the computer. Drafts never go through here. */
export class SendGuard {
  private readonly allowlist: Allowlist;

  constructor(
    private readonly policy: SendPolicy,
    private readonly log: SendLog,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.allowlist = new Allowlist(policy.allowlist);
  }

  assertEnabled(): void {
    if (this.policy.allow) return;
    throw new UserFacingError(
      "Sending is turned off, so nothing was sent. The draft, if any, is still saved.",
      "To let Claude send mail, set PROTON_MCP_ALLOW_SEND=true (in Claude Desktop: Settings > Extensions > Proton Mail (via Bridge) > Allow Claude to send email). Consider also setting PROTON_MCP_SEND_ALLOWLIST to the addresses or domains it may write to. Until then, open the draft in Proton Mail and send it yourself.",
    );
  }

  assertRecipients(addresses: string[]): void {
    if (addresses.length === 0) {
      throw new UserFacingError("The message has no recipients.");
    }
    this.allowlist.assertAll(addresses);
  }

  /** Counts sends from the log, so restarting the server does not reset the limit. */
  async assertWithinRate(): Promise<void> {
    const recent = await this.log.countSince(new Date(this.now().getTime() - HOUR_MS));
    if (recent >= this.policy.maxPerHour) {
      throw new UserFacingError(
        `Not sent: the limit of ${this.policy.maxPerHour} messages per hour has been reached.`,
        "Wait a while, or raise PROTON_MCP_MAX_SENDS_PER_HOUR if this is expected.",
      );
    }
  }
}
