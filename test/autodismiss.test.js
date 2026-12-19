// Spec #33 work unit C "Auto-dismiss Revit dialogs" (decision #111), server side: the setting (C1: persists, off by
// default, anything but true reads off, not writable through MCP), operator.js's commands, get_revit_session's
// autoDismissDialogs, and the receipt's dialogs list in the execute_script output schema. The add-in's answers
// themselves (OK, then Cancel, else left for the user) are proven live on W10C (C2, C3).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDriveItServer } from "../server/app.js";
import { Runtime } from "../server/runtime.js";
import { SettingsStore } from "../server/settings.js";

const execute = promisify(execFile);
const serverDir = fileURLToPath(new URL("../server/", import.meta.url));
const operator = path.join(serverDir, "operator.js");

const OK = { dialogId: "Dialog_Revit_UnresolvedLinks", message: "Revit could not find or read 1 references.", answer: "ok" };
const CANCEL = { dialogId: "TaskDialog_Upgrade_Model", message: null, answer: "cancel" };
const LEFT = { dialogId: "", message: "A Windows message box.", answer: "left_for_user" };

// Revit's side: a broker that answers built-in batches outside a hold, a hold whose summary reports dialogs, and a
// documents.list reader. Each may report dialogs, as the add-in does for the request that met them.
class StubRevit {
  // endNever: hold.end is never answered (Revit stuck in a dialog left for the user), so the server ends the run
  // on its own deadline plus the margin (#82).
  constructor({ batchDialogs = [], holdDialogs = [], targetDialogs = [], endNever = false } = {}) {
    Object.assign(this, { batchDialogs, holdDialogs, targetDialogs, endNever });
  }

  brokerExecutor() {
    return async (processId, envelope) => ({
      id: envelope.id, status: "succeeded", changes: [], affectedFiles: [], affectedElements: [], checks: [],
      results: envelope.operations.map(() => null),
      ...(this.batchDialogs.length ? { dialogs: this.batchDialogs } : {}),
    });
  }

  opener() {
    return async () => ({
      onLost() {},
      abandon() {},
      send: async message => message.type === "model.execute"
        ? { id: message.id, status: "succeeded", changes: [], affectedFiles: [], affectedElements: [], checks: [], results: [null] }
        : { status: "succeeded", value: message.call.op === "document" ? { $h: 1, type: "Autodesk.Revit.DB.Document" } : null },
      end: async outcome => this.endNever ? new Promise(() => {}) : ({
        outcome: outcome === "commit" ? "committed" : "rolled_back", ms: 3, calls: 1, warnings: [], documents: [],
        ...(this.holdDialogs.length ? { dialogs: this.holdDialogs } : {}),
      }),
    });
  }

  documentReader() {
    return async (processId, request) => ({
      status: "succeeded",
      targets: (request.targets ?? []).map(uniqueId => ({ uniqueId, title: "Tower", path: "C:\\Models\\Tower.rvt", kind: "rvt" })),
      ...(this.targetDialogs.length ? { dialogs: this.targetDialogs } : {}),
    });
  }
}

async function fixture(t, revit = new StubRevit(), options = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-autodismiss-")));
  const root = path.join(base, "workspace");
  await mkdir(root);
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDir = path.join(base, "data");
  const runtime = new Runtime({
    dataDir,
    sessionReader: async processId => ({ processId, version: "2026", build: "test", connectionIdentity: "test-session" }),
    brokerExecutor: revit.brokerExecutor(),
    holdOpener: revit.opener(),
    documentReader: revit.documentReader(),
    ...options,
  });
  await runtime.workspace.setRoot(root);
  const { server } = createDriveItServer({
    runtime,
    dataDir,
    processResolver: async processId => processId ?? 4321,
    sessionReader: async processId => ({ processId, version: "2026", build: "b", connectionIdentity: `pipe-${processId}` }),
    documentsReader: async () => [],
    contentReader: async () => ({ projectTemplates: [], familyTemplateFolders: [], libraryFolders: [] }),
    modeResolver: async () => "standard",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "drive-it-autodismiss-test", version: "1" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  // listTools caches the output schemas the SDK client then enforces on every call (flag #52).
  const { tools } = await client.listTools();
  return { dataDir, runtime, client, tools };
}

let keys = 0;
function run(client, args) {
  return client.callTool({ name: "execute_script", arguments: { processId: 123, displayName: "Auto-dismiss test", idempotencyKey: `dismiss-${++keys}`, ...args } });
}

test("C1: the setting reads off when missing or malformed, saves on and off, and keeps the other settings", async (t) => {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-autodismiss-settings-")));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, "settings.json");
  const settings = new SettingsStore(dataDir);
  assert.equal(await settings.autoDismissDialogs(), false, "missing file");
  for (const text of ["not json", "[true]", "null", "true", '{"autoDismissDialogs":"true"}', '{"autoDismissDialogs":1}', '{"autoDismissDialogs":"on"}']) {
    await writeFile(file, text);
    assert.equal(await settings.autoDismissDialogs(), false, text);
  }
  await writeFile(file, JSON.stringify({ scriptTimeLimitSeconds: 45, requireDryRun: true }));
  assert.deepEqual(await settings.setAutoDismissDialogs("on"), { autoDismissDialogs: true });
  assert.equal(await settings.autoDismissDialogs(), true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { scriptTimeLimitSeconds: 45, requireDryRun: true, autoDismissDialogs: true });
  await settings.setScriptTimeLimitSeconds(60);
  await settings.setRequireDryRun("off");
  assert.equal(await settings.autoDismissDialogs(), true, "saving the other settings keeps it");
  assert.equal(await settings.requireDryRun(), false, "and it is independent of Require dry run");
  assert.deepEqual(await settings.setAutoDismissDialogs(" OFF "), { autoDismissDialogs: false });
  for (const bad of ["yes", "", "1", "true", null, undefined, 1]) {
    await assert.rejects(settings.setAutoDismissDialogs(bad), { code: "INVALID_SETTING", message: "Auto-dismiss Revit dialogs takes on or off." }, String(bad));
  }
  assert.equal(await settings.autoDismissDialogs(), false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { scriptTimeLimitSeconds: 60, requireDryRun: false, autoDismissDialogs: false });
});

test("C1: operator.js settings set-auto-dismiss-dialogs on|off, and settings get returns it", async (t) => {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-autodismiss-cli-")));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const cli = args => execute(process.execPath, [operator, ...args], { env: { ...process.env, DRIVE_IT_DATA_DIR: dataDir } });
  assert.deepEqual(JSON.parse((await cli(["settings", "get"])).stdout), { scriptTimeLimitSeconds: 120, requireDryRun: false, autoDismissDialogs: false });
  assert.deepEqual(JSON.parse((await cli(["settings", "set-auto-dismiss-dialogs", "on"])).stdout), { autoDismissDialogs: true });
  assert.deepEqual(JSON.parse((await cli(["settings", "get"])).stdout), { scriptTimeLimitSeconds: 120, requireDryRun: false, autoDismissDialogs: true });
  await assert.rejects(cli(["settings", "set-auto-dismiss-dialogs", "maybe"]), error => {
    assert.match(error.stderr, /^INVALID_SETTING: Auto-dismiss Revit dialogs takes on or off/);
    return true;
  });
  await assert.rejects(cli(["settings", "set-auto-dismiss-dialogs"]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /set-auto-dismiss-dialogs on\|off/, "the usage names the command");
    return true;
  });
  assert.deepEqual(JSON.parse((await cli(["settings", "set-auto-dismiss-dialogs", "off"])).stdout), { autoDismissDialogs: false });
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, "settings.json"), "utf8")), { autoDismissDialogs: false });
});

test("C1: get_revit_session reports autoDismissDialogs, read when asked", async (t) => {
  const { runtime, client, tools } = await fixture(t);
  const session = async () => (await client.callTool({ name: "get_revit_session", arguments: { processId: 4321 } })).structuredContent;
  assert.equal((await session()).autoDismissDialogs, false);
  await runtime.settings.setAutoDismissDialogs("on");
  assert.equal((await session()).autoDismissDialogs, true, "read when asked, not when the server started");
  assert.match(tools.find(tool => tool.name === "get_revit_session").description, /autoDismissDialogs/);
});

test("C1: no MCP tool can change the setting", async (t) => {
  const { tools } = await fixture(t);
  for (const tool of tools) {
    const names = Object.keys(tool.inputSchema?.properties ?? {});
    assert.ok(!names.some(name => /dismiss|dialog|setting/i.test(name)), `${tool.name} takes ${names.join(", ")}`);
  }
  // Only the settings store and operator.js (the Drive-It window's and the command line's route) write it.
  const writers = [];
  for (const file of await readdir(serverDir)) {
    if (!file.endsWith(".js")) continue;
    const text = await readFile(path.join(serverDir, file), "utf8");
    if (/setAutoDismissDialogs|autoDismissDialogs\s*:\s*(true|on)|set-auto-dismiss-dialogs/.test(text)) writers.push(file);
  }
  assert.deepEqual(writers.sort(), ["operator.js", "settings.js"]);
});

test("a run that met no dialog has no dialogs field", async (t) => {
  const { client } = await fixture(t);
  const result = await run(client, { source: "revit.create_level(name='L3', elevation=24)" });
  assert.ok(!result.isError, result.content.at(-1).text);
  assert.equal("dialogs" in result.structuredContent, false);
});

test("dialogs from the target check, a built-in batch and the hold are listed in order and pass the output-schema check", async (t) => {
  const revit = new StubRevit({ targetDialogs: [LEFT], batchDialogs: [OK], holdDialogs: [CANCEL] });
  const { client, dataDir } = await fixture(t, revit);
  const result = await run(client, {
    source: "revit.create_level(name='L3', elevation=24)\ndoc = revit.document()",
    targets: ["doc-1"],
  });
  assert.ok(!result.isError, result.content.at(-1).text);
  assert.deepEqual(result.structuredContent.dialogs, [LEFT, OK, CANCEL]);
  const stored = JSON.parse(await readFile(path.join(dataDir, "runs", `${result.structuredContent.runId}.json`), "utf8"));
  assert.deepEqual(stored.dialogs, [LEFT, OK, CANCEL], "kept on the stored receipt");
});

test("a failed run still lists the dialogs its hold met", async (t) => {
  const revit = new StubRevit({ holdDialogs: [OK] });
  const { client } = await fixture(t, revit);
  const result = await run(client, { source: "doc = revit.document()\nraise RuntimeError('after the dialog')" });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.status, "failed");
  assert.deepEqual(result.structuredContent.dialogs, [OK]);
});

test("a run that times out because its hold end got no answer keeps the dialogs the add-in reported", async (t) => {
  const revit = new StubRevit({ targetDialogs: [LEFT], batchDialogs: [OK], endNever: true });
  const { client } = await fixture(t, revit, { holdEndMarginMs: 100 });
  const result = await run(client, {
    source: "revit.create_level(name='L3', elevation=24)\ndoc = revit.document()",
    targets: ["doc-1"],
    timeoutMs: 1000,
  });
  const receipt = result.structuredContent;
  assert.equal(result.isError, true);
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  assert.equal(receipt.error.requestedEnd, "commit");
  assert.deepEqual(receipt.dialogs, [LEFT, OK], "the timed-out receipt still lists them, and passes the output-schema check");
});
