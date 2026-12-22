// In its own file so that it runs beside the other tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { correct } from "../examples/correct-server.ts";
import { createShopServer } from "../examples/shop.ts";
import { openSockets } from "../src/http.ts";
import { explain, run, shopConfigFor, withServerOn } from "./helpers.ts";

const PORT = 4107;

test("100 consecutive runs against the correct server pass and leak nothing", async () => {
  const server = createShopServer(correct("conflict"));
  await withServerOn(PORT, server, async () => {
    const before = process.getActiveResourcesInfo().sort();
    for (let i = 1; i <= 100; i++) {
      const results = await run(shopConfigFor(PORT));
      assert.ok(
        results.length === 6 && results.every((r) => r.verdict === "pass"),
        `run ${i}: ${explain(results)}`,
      );
      assert.equal(openSockets.size, 0, `run ${i} left a client socket open`);
    }
    // The server's side of the last connection needs a moment to close. A leak would not go away.
    const resources = () => process.getActiveResourcesInfo().sort();
    for (let i = 0; i < 40 && resources().length > before.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(resources(), before, "a socket, timer or handle is left");
  });
});
