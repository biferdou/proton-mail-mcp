import type { OutgoingMessage, SendReceipt, SmtpAdapter } from "../../src/adapters/smtp.js";

/** Records what would have been sent. Nothing leaves the process. */
export class FakeSmtp implements SmtpAdapter {
  sent: OutgoingMessage[] = [];
  /** Recipients to report as refused. */
  refuse: string[] = [];
  failWith: Error | undefined;
  /** Resolves when set, to hold a send open (for concurrency tests). */
  gate: Promise<void> | undefined;

  async send(message: OutgoingMessage): Promise<SendReceipt> {
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    this.sent.push(message);
    const rejected = message.envelope.to.filter((a) => this.refuse.includes(a));
    return { accepted: message.envelope.to.filter((a) => !rejected.includes(a)), rejected };
  }

  async close() {}
}
