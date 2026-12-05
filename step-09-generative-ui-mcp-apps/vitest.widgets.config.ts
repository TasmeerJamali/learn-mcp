import { defineConfig } from "vitest/config";

// The widget tests: the built pages in Chromium, inside a test MCP Apps host
// (test/widgets-browser/). They run in Node, not in the Workers runtime, and
// need neither Postgres nor a login: `npm run test:widgets`.
export default defineConfig({
  test: {
    include: ["test/widgets-browser/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // One browser, many pages: the files share it, so run them in one worker.
    fileParallelism: false,
  },
});
