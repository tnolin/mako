import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["./vitest.global-setup.ts"],
    // DB tests reset the `bot` and `indexer` schemas per file, so each worker has its own database.
    maxWorkers: 4,
    testTimeout: 20_000,
  },
})
