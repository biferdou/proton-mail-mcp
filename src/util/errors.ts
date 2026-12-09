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
export function explainConnectionError(err: unknown, host: string, port: number): UserFacingError {
  const e = err as { code?: string; message?: string; authenticationFailed?: boolean };
  const code = e?.code ?? "";
  const msg = e?.message ?? String(err);

  if (code === "ECONNREFUSED") {
    return new UserFacingError(
      `Could not reach Proton Mail Bridge at ${host}:${port}.`,
      "Make sure Proton Mail Bridge is installed, running and signed in, and that the IMAP port in Bridge settings matches PROTON_BRIDGE_IMAP_PORT.",
    );
  }
  if (e?.authenticationFailed || /auth/i.test(msg)) {
    return new UserFacingError(
      "Proton Mail Bridge rejected the username or password.",
      "Use the mailbox password that Bridge shows for this account (not your Proton account password), and the username Bridge shows.",
    );
  }
  if (/certificate|self[- ]signed|CERT_|UNABLE_TO_VERIFY/i.test(code + " " + msg)) {
    return new UserFacingError(
      "Could not verify Proton Mail Bridge's TLS certificate.",
      "Export the certificate from Bridge (Settings > Advanced settings > Export TLS certificates) and set PROTON_BRIDGE_CERT_PATH to the exported cert.pem file.",
    );
  }
  return new UserFacingError(`Connection to Proton Mail Bridge failed: ${msg}`);
}
