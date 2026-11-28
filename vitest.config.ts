import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Tests must not depend on the machine's local zone: all Kyiv math goes through luxon.
    env: { TZ: "UTC" },
  },
});
