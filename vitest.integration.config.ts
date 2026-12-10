import { defineConfig } from "vitest/config";

// Runs against a real IMAP server (GreenMail in Docker). How to start it: test/integration/mail.test.ts.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
