import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HistoryStore } from "../server/history.js";

const execute = promisify(execFile);
const operator = fileURLToPath(new URL("../server/operator.js", import.meta.url));

test("operator persists roots and retains run history", {
  skip: process.platform !== "win32" ? "Requires Windows PowerShell" : false,
}, async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "drive-it-operator-test-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const state = path.join(fixture, "state");
  const script = fileURLToPath(new URL("operator.Tests.ps1", import.meta.url));
  const { stdout, stderr } = await execute("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-StateDirectory", state, "-FixtureDirectory", fixture,
  ], { timeout: 30000, windowsHide: true });
  assert.match(stdout, /operator tests passed/, stderr);
});

test("direct operator commands persist the root and read history, old pending and denied receipts included", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-operator-")));
  const root = path.join(base, "workspace");
  const dataDir = path.join(base, "data");
  await mkdir(root);
  t.after(() => rm(base, { recursive: true, force: true }));
  const run = async (...args) => JSON.parse((await execute(process.execPath, [operator, ...args], {
    env: { ...process.env, DRIVE_IT_DATA_DIR: dataDir },
  })).stdout);

  const selected = await run("workspace", "set", root);
  assert.equal(selected.root, root);
  assert.deepEqual(await run("workspace", "get"), selected);

  // Spec #33 A3: a decisions folder from before decision #107 is left alone and ignored.
  await mkdir(path.join(dataDir, "decisions"));
  await writeFile(path.join(dataDir, "decisions", "old.json"), JSON.stringify({ id: "old", status: "pending" }));
  const history = new HistoryStore(dataDir);
  await history.save({ runId: "run-1", startedAt: "2026-12-01T00:00:00.000Z", status: "pending", policyDecisionIds: ["old"] });
  await history.save({ runId: "run-2", startedAt: "2026-12-02T00:00:00.000Z", status: "denied", policyDecisionIds: ["old"] });
  assert.equal((await run("history", "get", "run-1")).status, "pending");
  assert.deepEqual((await run("history", "list")).map(row => [row.runId, row.status]), [["run-2", "denied"], ["run-1", "pending"]]);

  await assert.rejects(execute(process.execPath, [operator, "decisions", "list"], { env: { ...process.env, DRIVE_IT_DATA_DIR: dataDir } }),
    error => error.code === 2 && /Usage:/.test(error.stderr) && !/decisions/.test(error.stderr));
});
