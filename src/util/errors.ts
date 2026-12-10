/** An error whose message is safe and useful to show to the user through Claude. */
export class UserFacingError extends Error {
  constructor(
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
    this.name = "UserFacingError";
  }

  toText(): string {
    return this.hint ? `${this.message}\n\nHow to fix: ${this.hint}` : this.message;
  }
}

/** Turns low-level connection errors into messages a person can act on. */
export function explainConnectionError(
  err: unknown,
  host: string,
  port: number,
  /** Set when Bridge's certificate was trusted on first use and saved here. */
  pinnedCertPath?: string,
  protocol: "IMAP" | "SMTP" = "IMAP",
): UserFacingError {
  const e = err as { code?: string; message?: string; authenticationFailed?: boolean };
  const code = e?.code ?? "";
  const msg = e?.message ?? String(err);

  if (code === "ECONNREFUSED") {
    return new UserFacingError(
      `Could not reach Proton Mail Bridge at ${host}:${port}.`,
      `Make sure Proton Mail Bridge is installed, running and signed in, and that the ${protocol} port in Bridge settings matches the one set for this extension.`,
    );
  }
  if (e?.authenticationFailed || /auth/i.test(msg)) {
    return new UserFacingError(
      "Proton Mail Bridge rejected the username or password.",
      "Use the mailbox password that Bridge shows for this account (not your Proton account password), and the username Bridge shows.",
    );
  }
  if (/certificate|self[- ]signed|CERT_|UNABLE_TO_VERIFY/i.test(code + " " + msg)) {
    if (pinnedCertPath) {
      return new UserFacingError(
        "Proton Mail Bridge's TLS certificate has changed since this computer first trusted it.",
        `If you reinstalled or reset Bridge, delete ${pinnedCertPath} and try again. If you did not, something else may be answering on Bridge's port: check Bridge's settings before you continue.`,
      );
    }
    return new UserFacingError(
      "Could not verify Proton Mail Bridge's TLS certificate.",
      "Export the certificate again from Bridge (Settings > Advanced settings > Export TLS certificates) and point the certificate setting at the new cert.pem file.",
    );
  }
  return new UserFacingError(`Connection to Proton Mail Bridge failed: ${msg}`);
}
