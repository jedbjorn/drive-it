import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspacePolicy } from "../server/workspace.js";

// Decision #107: standard mode takes Dev Mode's path. Every path is allowed, canonicalized for the receipt.
test("every path is allowed and canonicalized, outside the root included, and nothing is written to the data directory", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-policy-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "workspace");
  await mkdir(root);
  const requests = [
    { operation: "write_file", paths: [path.join(base, "outside.txt")] },
    { operation: "delete_directory", paths: [root] },
    { operation: "read_file", paths: [path.join(root, "nested", "..", "inside.txt")] },
  ];

  const result = await new WorkspacePolicy().authorize(requests, root);
  assert.deepEqual(result, {
    status: "allowed",
    root,
    requests: [
      { operation: "write_file", paths: [path.join(base, "outside.txt")] },
      { operation: "delete_directory", paths: [root] },
      { operation: "read_file", paths: [path.join(root, "inside.txt")] },
    ],
  });
  assert.deepEqual((await readdir(base)).sort(), ["workspace"]);
});
