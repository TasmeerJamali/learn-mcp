import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Workers forbids one request from writing into a stream that another request
// opened. create_note and delete_note send a list-changed notice through
// handler.notify; when another client holds a subscriptions/listen stream, the
// runtime rejects that cross-request write after the tool call has returned,
// outside any code we own. The test "...the notice can't cross requests"
// asserts that this rejection happens. Only this one error is ignored here;
// any other unhandled error still fails the run.
const CROSS_REQUEST_IO = "Cannot perform I/O on behalf of a different request";

// Runs the tests inside the Workers runtime (Miniflare), with the same
// wrangler config the Worker deploys with.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    onUnhandledError(error) {
      if (String(error?.message ?? "").includes(CROSS_REQUEST_IO)) return false;
    },
  },
});
