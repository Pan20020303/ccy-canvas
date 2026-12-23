import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// A JS-only fixture would pass the runner's legacy fallback even if the
// TypeScript runtime were missing from the release or Docker image.
const result = JSON.parse(execFileSync(process.execPath, ["backend/scripts/provider_ts_runner.mjs"], {
  encoding: "utf8",
  timeout: 15000,
  input: JSON.stringify({
    operation: "inspect",
    code: `const id: string = "ci";
           export const vendor = { id, name: "Smoke", serviceType: "image", models: ["fixture"] };`,
  }),
}));
assert.equal(result.ok, true, result.error);
assert.equal(result.vendor.id, "ci");
assert.deepEqual(result.vendor.model_list, ["fixture"]);
