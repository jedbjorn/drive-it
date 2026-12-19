import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDriveItServer } from "../server/app.js";
import { discoverSessions } from "../server/session.js";

const SID = "S-1-5-21-1";
const FOREIGN_SID = "S-1-5-21-2";
const document = (processId, title) => ({
  uniqueId: `document-${processId}`, title, path: `C:/models/${title}.rvt`, kind: "rvt", isActive: true,
});
const greeting = (processId, version = "2026") => ({ processId, version, build: "test-build" });
const processRow = (processId, ownerSid = SID) => ({ processId, ownerSid });
const pipeError = code => Object.assign(new Error(`connect ${code}`), { code });
// What Node reports for a named pipe: on Windows a pipe another Drive-It request holds fails ETIMEDOUT after about 30 s
// (EBUSY once openPipe's retries run out); ENOENT is a pipe nobody serves.
const namedPipeError = (code, id) => Object.assign(new Error(`connect ${code} \\\\.\\pipe\\drive-it-${id}`), { code, syscall: "connect" });
// A Revit whose thread is blocked (by a dialog, say): how each broker call ends.
const stallError = stall => new Error(stall === "timeout" ? "Revit connection timed out." : "Revit disconnected before sending a complete response.");
const DIALOG_HINT = /A Revit error or dialog may be open; ask the user to check Revit, close it, then retry\./;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0yQAAAAASUVORK5CYII=";

async function serve(mode, base) {
  const statePath = path.join(base, "state.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8"));
  let pipes;
  const item = async id => (await state()).pipes[id];
  const sessionReader = async id => {
    const row = await item(id);
    if (!row) throw pipeError("ENOENT");
    if (row.busy) throw pipeError("EBUSY");
    if (row.pipe) throw namedPipeError(row.pipe, id);
    // The greeting comes off Revit's thread, so a "busy" Revit still sends it.
    if (row.stall && row.stall !== "busy") throw stallError(row.stall);
    return { ...greeting(id, row.version), connectionIdentity: `test:${id}` };
  };
  const discoveryOptions = {
    inventory: async () => {
      const current = await state();
      if (current.inventoryDelayMs) await delay(current.inventoryDelayMs);
      pipes = current.pipes;
      if (current.fail) throw new Error("Windows query failed");
      return { sid: SID, processes: current.processes };
    },
    pipeLister: async () => ["unrelated", ...Object.keys(pipes).map(id => `drive-it-${id}`)],
    connector: name => {
      const id = Number(name.match(/\d+$/)[0]);
      const row = pipes[id];
      const pipe = new Duplex({
        read() {},
        write(chunk, encoding, done) {
          const request = JSON.parse(chunk);
          assert.equal(request.type, "documents.list");
          assert.ok(request.documents.waitMs > 0 && request.documents.waitMs <= 2500);
          if (!row.hangDocuments) {
            const response = row.unreadable ? { status: "busy" } : { status: "succeeded", openDocuments: row.documents };
            this.push(`${JSON.stringify(response)}\n`);
          }
          done();
        },
      });
      setImmediate(() => {
        if (pipe.destroyed) return;
        if (!row || row.busy) return pipe.emit("error", pipeError(row?.busy ? "EBUSY" : "ENOENT"));
        if (row.pipe) return pipe.emit("error", namedPipeError(row.pipe, id));
        pipe.emit("connect");
        if (!row.slow) pipe.push(`${JSON.stringify(greeting(row.wrongPid ?? id, row.version))}\n`);
      });
      return pipe;
    },
  };
  const { server, runtime, references } = createDriveItServer({
    mode, modeResolver: async () => mode, dataDir: base, launchRoot: base,
    discoveryOptions, sessionReader, documentsReader: async id => (await item(id)).documents,
    documentReader: async (id, request) => {
      const row = await item(id);
      // "busy": the add-in waited out the run's time for Revit's thread.
      if (row.stall === "busy") return { status: "busy" };
      if (row.stall) throw stallError(row.stall);
      return { status: "succeeded", targets: row.documents.filter(doc => request.targets.includes(doc.uniqueId)) };
    },
    workerRunner: async ({ processId, targets, source }) => {
      if (source === "generic timeout") return { status: "timed_out", error: { code: "RUN_TIMEOUT", message: "Worker timed out." } };
      if (source === "hold lost") return { status: "failed", error: { code: "HOLD_LOST", message: "Revit is no longer held for this run." } };
      return { status: "succeeded", result: { processId, targets } };
    },
    brokerExecutor: async (id, envelope, { onSession }) => {
      if ((await item(id))?.stall) throw stallError((await item(id)).stall);
      if ((await item(id))?.pipe) throw namedPipeError((await item(id)).pipe, id);
      onSession(await sessionReader(id));
      const doc = (await item(id)).documents.find(doc => doc.uniqueId === envelope.document.uniqueId);
      assert.ok(doc, "capture must use the PID that owns the requested document");
      await writeFile(envelope.capture.targetPath, Buffer.from(PNG, "base64"));
      return { status: "succeeded", document: doc };
    },
    contentReader: async () => ({ projectTemplates: ["C:/Templates/Default.rte"], familyTemplateFolders: [], libraryFolders: [] }),
  });
  await runtime.workspace.setRoot(base);
  process.on("exit", () => references.closeSync());
  await server.connect(new StdioServerTransport());
}

async function stdio(t, base, args) {
  const client = new Client({ name: "test-session-discovery", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args,
    env: { ...process.env, DRIVE_IT_DATA_DIR: base, LOCALAPPDATA: base, DRIVE_IT_LAUNCH_ROOT: base },
  }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  return { client, tools, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

function value(result) {
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}

function blocked(result, pattern) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, pattern);
  return result.content[0].text;
}

async function testDiscovery(t, mode) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-discovery-")));
  const school = document(111, "School");
  const library = document(222, "Library");
  const campus = document(333, "Campus");
  const { isActive, ...libraryTarget } = library;
  const pipes = { 111: { documents: [school] }, 222: { documents: [library] }, 333: { version: "2027", documents: [campus] } };
  const setState = (processes, pipes, options) => writeFile(path.join(base, "state.json"), JSON.stringify({ processes, pipes, ...options }));
  await setState([111, 222, 333].map(id => processRow(id)), pipes);
  const { client, tools, call } = await stdio(t, base, [fileURLToPath(import.meta.url), "--serve", mode, base]);
  t.after(() => rm(base, { recursive: true, force: true }));
  const discover = () => call("get_revit_session");
  const inspect = processId => call("get_revit_session", { processId });
  const execute = arguments_ => call("execute_script", { displayName: "Read the requested model", source: "read", ...arguments_ });
  const capture = arguments_ => call("capture_revit_view", { purpose: "Inspect the requested model", ...arguments_ });
  const instructions = client.getInstructions();
  assert.match(instructions, /clarify what the user sees, recheck and resume/);
  assert.match(instructions, /Never launch or suggest another Revit.*even when pressed/);
  assert.match(instructions, /pause only the unresolved action.*offer an issue report/);
  const tool = tools.find(tool => tool.name === "get_revit_session");
  assert.match(tool.description, /Compare document titles and paths.*Pass processId/);
  assert.ok(tool.outputSchema.properties.sessions.items.properties.openDocuments);

  const expected = [
    { ...greeting(111), status: "connected", openDocuments: [school] },
    { ...greeting(222), status: "connected", openDocuments: [library] },
    { ...greeting(333, "2027"), status: "connected", openDocuments: [campus] },
  ];
  assert.deepEqual(value(await discover()), { sessions: expected });
  const detail = value(await inspect(222));
  assert.equal(detail.processId, 222);
  assert.equal(detail.mode, mode);
  assert.deepEqual(detail.openDocuments, [library]);
  assert.deepEqual(detail.content.projectTemplates, ["C:/Templates/Default.rte"]);
  assert.equal(detail.guidance, undefined);
  const missingSelection = await execute();
  assert.equal(missingSelection.structuredContent, undefined);
  blocked(missingSelection, /MULTIPLE_REVIT_SESSIONS.*processId 111.*processId 222.*get_revit_session.*processId.*If the choice remains unclear/);
  blocked(await capture(), /MULTIPLE_REVIT_SESSIONS.*get_revit_session.*processId/);
  const input = { processId: 222, targets: [library.uniqueId], idempotencyKey: "library-read" };
  const receipt = value(await execute(input));
  assert.equal(receipt.mode, mode);
  assert.equal(receipt.result.processId, 222);
  assert.deepEqual(receipt.result.targets, [libraryTarget]);
  const captured = await capture({ processId: 222, document: { uniqueId: library.uniqueId } });
  assert.ok(!captured.isError, captured.content[0].text);
  assert.equal(captured.structuredContent.revit.processId, 222);
  assert.deepEqual(captured.structuredContent.document, libraryTarget);

  assert.doesNotMatch(blocked(await inspect(999), /get_revit_session.*recheck that existing instance.*Never launch another Revit/), DIALOG_HINT);
  const failed = await execute({ processId: 999, idempotencyKey: "stale-pid" });
  assert.doesNotMatch(blocked(failed, /get_revit_session.*Never launch another Revit.*Check the prior run's outcome/), DIALOG_HINT);
  assert.deepEqual(failed.structuredContent.error, { code: "ENOENT", message: "connect ENOENT" });
  assert.equal(failed.structuredContent.guidance, undefined);
  const replay = await execute({ processId: 999, idempotencyKey: "stale-pid" });
  assert.deepEqual(replay, failed);
  const failedDryRun = await execute({ processId: 999, dryRun: true });
  assert.doesNotMatch(blocked(failedDryRun, /DRY RUN.*\n.*Check the prior run's outcome/), /Nothing was kept/);
  const holdLost = await execute({ processId: 111, source: "hold lost" });
  assert.doesNotMatch(blocked(holdLost, /get_revit_session.*Check the prior run's outcome/), DIALOG_HINT);
  const unrelated = await execute({ processId: 111, source: "generic timeout" });
  assert.equal(blocked(unrelated, /RUN_TIMEOUT/), JSON.stringify(unrelated.structuredContent));
  assert.doesNotMatch(blocked(await capture({ processId: 999, document: { uniqueId: library.uniqueId } }), /EXPORT_FAILED.*connect ENOENT.*get_revit_session.*Never launch another Revit.*No image was captured/), DIALOG_HINT);

  // Decision #110: a Revit that does not answer may have a dialog open. Every tool result for a stall says so, once.
  const stalled = { 711: "timeout", 712: "disconnect", 713: "busy" };
  await setState([111, 222, 333].map(id => processRow(id)), {
    ...pipes, ...Object.fromEntries(Object.entries(stalled).map(([id, stall]) => [id, { stall, documents: [document(id, `Stalled ${id}`)] }])),
  });
  const hinted = (result, pattern) => {
    const text = blocked(result, pattern);
    assert.equal(text.match(new RegExp(DIALOG_HINT, "g")).length, 1, text);
    return text;
  };
  for (const [id, stall] of Object.entries(stalled)) {
    const run = await execute({ processId: Number(id), targets: [`document-${id}`] });
    hinted(run, new RegExp(`^${DIALOG_HINT.source} Call get_revit_session again.*Never launch another Revit.*Check the prior run's outcome`));
    if (stall === "busy") assert.match(run.structuredContent.error.message, /^Revit did not answer.*could not be checked/);
    assert.equal(run.structuredContent.error.code, stall === "busy" ? "RUN_TIMEOUT" : "EXECUTION_FAILED");
    if (stall === "busy") continue;
    hinted(await inspect(Number(id)), new RegExp(`^Could not inspect Revit process ${id}\\. Revit (connection timed out|disconnected before).*${DIALOG_HINT.source}.*Never launch another Revit`));
    hinted(await capture({ processId: Number(id), document: { uniqueId: `document-${id}` } }), new RegExp(`EXPORT_FAILED.*${DIALOG_HINT.source}.*No image was captured`));
  }
  // An explicit processId whose pipe stays busy after the retries: the same stall discovery lists as busy.
  await setState([111, 222, 333].map(id => processRow(id)), { ...pipes, 714: { busy: true } });
  hinted(await inspect(714), new RegExp(`^Could not inspect Revit process 714\\. connect EBUSY ${DIALOG_HINT.source} Call get_revit_session again.*Never launch another Revit`));

  // A pipe another Drive-It request still holds (a run stuck behind a Revit dialog), as Node reports it: every broker
  // tool says so once, with and without a processId. A pipe nobody serves (ENOENT, no Drive-It) gets no hint.
  for (const code of ["ETIMEDOUT", "EBUSY"]) {
    const id = code === "ETIMEDOUT" ? 715 : 716;
    const pipeText = namedPipeError(code, id).message.replace(/[.\\]/g, "\\$&");
    await setState([processRow(id)], { [id]: { pipe: code, documents: [document(id, `Held ${id}`)] } });
    hinted(await inspect(id), new RegExp(`^Could not inspect Revit process ${id}\\. ${pipeText} ${DIALOG_HINT.source} Call get_revit_session again.*Never launch another Revit`));
    const listed = value(await discover());
    assert.deepEqual(listed.sessions, [{ processId: id, version: null, build: null, status: code === "EBUSY" ? "busy" : "unavailable", openDocuments: null }]);
    assert.equal(listed.guidance.match(new RegExp(DIALOG_HINT, "g")).length, 1, listed.guidance);
    const run = await execute({ processId: id, idempotencyKey: `held-${code}` });
    hinted(run, new RegExp(`^${DIALOG_HINT.source} Call get_revit_session again.*Check the prior run's outcome`));
    assert.deepEqual(run.structuredContent.error, { code, message: namedPipeError(code, id).message });
    // Without a processId: a busy pipe is the sole usable session and the run fails on it; an ungreeted one does not resolve.
    hinted(await execute(), code === "EBUSY"
      ? new RegExp(`^${DIALOG_HINT.source} Call get_revit_session again.*Check the prior run's outcome`)
      : new RegExp(`REVIT_UNAVAILABLE.*${DIALOG_HINT.source}`));
    hinted(await capture({ processId: id, document: { uniqueId: `document-${id}` } }), new RegExp(`EXPORT_FAILED.*${pipeText}.*${DIALOG_HINT.source}.*No image was captured`));
  }
  await setState([processRow(717)], { 717: { pipe: "ENOENT", documents: [document(717, "Gone")] } });
  assert.doesNotMatch(blocked(await inspect(717), /^Could not inspect Revit process 717\. Check the Revit process ID.*Never launch another Revit/), DIALOG_HINT);
  const absent = await execute({ processId: 717, idempotencyKey: "absent-pipe" });
  assert.doesNotMatch(blocked(absent, /Call get_revit_session again.*Check the prior run's outcome/), DIALOG_HINT);
  assert.equal(absent.structuredContent.error.code, "ENOENT");
  assert.doesNotMatch(blocked(await capture({ processId: 717, document: { uniqueId: "document-717" } }), /EXPORT_FAILED.*connect ENOENT.*No image was captured/), DIALOG_HINT);

  await setState([
    ...[111, 444, 555, 666, 777, 888, 901, 902].map(id => processRow(id)), processRow(333, FOREIGN_SID),
  ], {
    ...pipes, 444: { busy: true }, 555: { slow: true }, 666: { documents: [] },
    777: { unreadable: true }, 901: { hangDocuments: true }, 902: { wrongPid: 903 },
  }, { inventoryDelayMs: 1200 });
  const start = performance.now();
  const partial = value(await discover());
  assert.ok(performance.now() - start < 5750, "probes must finish within one discovery budget plus stdio overhead");
  assert.deepEqual(partial.sessions, [
    expected[0],
    { processId: 444, status: "busy", version: null, build: null, openDocuments: null },
    { processId: 555, status: "unavailable", version: null, build: null, openDocuments: null },
    { ...greeting(666), status: "connected", openDocuments: [] },
    { ...greeting(777), status: "connected", openDocuments: null },
    { processId: 888, status: "unavailable", version: null, build: null, openDocuments: null },
    { ...greeting(901), status: "connected", openDocuments: null },
    { processId: 902, status: "unavailable", version: null, build: null, openDocuments: null },
  ]);
  assert.match(partial.guidance, new RegExp(`busy.*did not return a Drive-It greeting.*documents could not be read\\. ${DIALOG_HINT.source} If a gap affects.*recheck.*Never launch another Revit`));
  const healthyDetail = value(await inspect(111));
  assert.deepEqual(healthyDetail.openDocuments, [school]);
  assert.equal(healthyDetail.guidance, undefined);

  await setState([processRow(222)], { 222: { documents: [library] } });
  const sole = value(await discover());
  assert.equal(sole.processId, 222);
  assert.equal(sole.mode, mode);
  assert.deepEqual(sole.openDocuments, [library]);
  assert.equal(sole.guidance, undefined);
  assert.equal(value(await execute()).result.processId, 222);
  assert.deepEqual(value(await execute(input)), receipt, "replay preserves the stored receipt");

  await setState([processRow(222)], {});
  const unavailable = value(await discover());
  assert.deepEqual(unavailable.sessions, [
    { processId: 222, version: null, build: null, status: "unavailable", openDocuments: null },
  ]);
  assert.match(unavailable.guidance, new RegExp(`did not return a Drive-It greeting\\. ${DIALOG_HINT.source}`));
  blocked(await execute(), new RegExp(`REVIT_UNAVAILABLE.*no Drive-It pipe answered\\. ${DIALOG_HINT.source}.*recheck that existing instance.*Never launch another Revit`));
  // A sole Revit whose open documents cannot be read (its thread is blocked) gets the hint as well.
  await setState([processRow(222)], { 222: { unreadable: true } });
  const unread = value(await discover());
  assert.equal(unread.openDocuments, null);
  assert.match(unread.guidance, new RegExp(`documents could not be read\\. ${DIALOG_HINT.source}`));
  await setState([processRow(111), processRow(333, FOREIGN_SID), processRow(999, null)], pipes);
  const incomplete = value(await discover());
  assert.equal(incomplete.inventoryIncomplete, true);
  assert.deepEqual(incomplete.sessions, expected.slice(0, 2));
  assert.match(incomplete.guidance, /inventory is incomplete/);
  assert.doesNotMatch(incomplete.guidance, DIALOG_HINT);
  const fallbackPipes = { 222: pipes[222], 999: { busy: true } };
  const libraryCapture = { document: { uniqueId: library.uniqueId } };
  const assertPrivateAmbiguity = result => {
    blocked(result, /MULTIPLE_REVIT_SESSIONS.*busy.*ownership is unverified.*get_revit_session.*match the requested model.*processId.*If the choice remains unclear/);
    assert.equal(result.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(result), /\b999\b/);
  };
  await setState([], fallbackPipes, { fail: true });
  const fallback = value(await discover());
  assert.equal(fallback.processId, 222);
  assert.equal(fallback.sessions, undefined);
  assert.equal(fallback.inventoryIncomplete, true);
  assert.match(fallback.guidance, /inventory is incomplete/);
  assert.doesNotMatch(JSON.stringify(fallback), /\b999\b/);
  assertPrivateAmbiguity(await execute());
  assertPrivateAmbiguity(await capture(libraryCapture));
  assert.equal(value(await execute({ processId: 222, targets: [library.uniqueId] })).result.processId, 222);
  assert.equal((await capture({ processId: 222, ...libraryCapture })).structuredContent.revit.processId, 222);

  await setState([], { 222: pipes[222] }, { fail: true });
  assert.equal(value(await execute()).result.processId, 222);
  assert.equal((await capture(libraryCapture)).structuredContent.revit.processId, 222);

  await setState([processRow(222), processRow(999, null)], fallbackPipes);
  assertPrivateAmbiguity(await execute());
  assertPrivateAmbiguity(await capture(libraryCapture));

  // The missing owner for 888 still triggers fallback, but the known-foreign busy pipe cannot block routing.
  await setState([processRow(222), processRow(999, FOREIGN_SID), processRow(888, null)], fallbackPipes);
  assert.equal(value(await discover()).inventoryIncomplete, true);
  assert.equal(value(await execute()).result.processId, 222);
  assert.equal((await capture(libraryCapture)).structuredContent.revit.processId, 222);

  await setState([], {}, { fail: true });
  const unknown = blocked(await discover(), /inventory could not be completed.*retry discovery/);
  assert.doesNotMatch(unknown, /start Revit/);
  blocked(await execute(), /REVIT_DISCOVERY_FAILED/);
  await setState([], {});
  blocked(await discover(), /Windows found no Revit.*already open.*ask the user to start Revit.*Always Load/);
  blocked(await execute(), /REVIT_NOT_RUNNING/);
}

if (process.argv[2] === "--serve") {
  await serve(process.argv[3], process.argv[4]);
} else {
  for (const mode of ["standard", "dev"]) {
    test(`session discovery and recovery over MCP stdio in ${mode} mode`, t => testDiscovery(t, mode));
  }

  test("Windows inventory sees real same-name processes and matches their named pipes", { skip: process.platform !== "win32", timeout: 20000 }, async t => {
    const base = await mkdtemp(path.join(tmpdir(), "drive-it-windows-inventory-"));
    const image = path.join(base, "Revit.exe");
    // Run two benign copies of a Windows executable under the target image name.
    await copyFile(path.join(process.env.SystemRoot, "System32", "ping.exe"), image);
    const children = [];
    let bridge;
    try {
      for (let i = 0; i < 2; i++) {
        const child = spawn(image, ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
        children.push(child);
        await once(child, "spawn");
      }
      const [connected, unavailable] = children.map(child => child.pid);
      const docs = [document(connected, "Inventory fixture")];
      bridge = createServer(socket => {
        socket.on("error", () => {});
        socket.write(`${JSON.stringify(greeting(connected))}\n`);
        socket.once("data", () => socket.end(`${JSON.stringify({ status: "succeeded", openDocuments: docs })}\n`));
      });
      bridge.listen(String.raw`\\.\pipe\drive-it-${connected}`);
      await once(bridge, "listening");
      const { call, client } = await stdio(t, base, [fileURLToPath(new URL("../server/index.js", import.meta.url))]);
      try {
        const found = value(await call("get_revit_session"));
        assert.equal(found.inventoryIncomplete, undefined);
        assert.deepEqual(found.sessions.find(row => row.processId === connected), { ...greeting(connected), status: "connected", openDocuments: docs });
        assert.deepEqual(found.sessions.find(row => row.processId === unavailable), {
          processId: unavailable, status: "unavailable", version: null, build: null, openDocuments: null,
        });
        const fallback = await discoverSessions({ inventory: () => { throw new Error("Inventory unavailable"); } });
        assert.equal(fallback.inventoryIncomplete, true);
        assert.deepEqual(fallback.sessions.find(row => row.processId === connected)?.openDocuments, docs);
        const exited = once(children[1], "exit");
        children[1].kill();
        await exited;
        const refreshed = value(await call("get_revit_session"));
        assert.equal(refreshed.inventoryIncomplete, undefined);
        const ids = refreshed.sessions?.map(row => row.processId) ?? [refreshed.processId];
        assert.ok(ids.includes(connected));
        assert.ok(!ids.includes(unavailable));
      } finally {
        await client.close();
      }
    } finally {
      if (bridge?.listening) await new Promise(resolve => bridge.close(resolve));
      await Promise.all(children.map(async child => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
      }));
      await rm(base, { recursive: true, force: true });
    }
  });
}
