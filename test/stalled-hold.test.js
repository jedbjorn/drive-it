// Spec #33 B1 (decision #110): a run whose Revit is stuck (a modal Revit dialog) still returns, with the dialog hint,
// and its receipt claims no more than the server knows. The add-in checks its hold deadline only between calls on
// Revit's thread, so here the add-in is a pipe that stops answering at a chosen point: before hold.begin, inside a
// call, or while it finalizes the end. The server ends the run on its own deadline plus a margin.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDriveItServer } from "../server/app.js";
import { DRY_RUN_NOTES, HOLD_UNANSWERED_MESSAGES, Runtime } from "../server/runtime.js";
import { HOLD_NOT_BEGUN_MESSAGE, openHold, REVIT_DIALOG_HINT } from "../server/session.js";

const PROCESS_ID = 4584;
const MARGIN_MS = 300;
const LEVEL = "Created level 'L2' (100).";

/**
 * The add-in's pipe. It always greets (the greeting comes off the pipe thread). Then:
 * begin "held" acknowledges hold.begin, "never" leaves it unanswered (Revit's thread already in a dialog), "close"
 * closes the connection (the add-in refusing or Revit closing);
 * calls "answer" answers bridge and model calls (a level created), "never" leaves them unanswered (a call stuck in a
 * dialog), or a number answers them after that many ms with a failure;
 * endAfterMs answers hold.end after that many ms (null: never), committed or rolled back as asked.
 */
function fakeAddIn({ begin = "held", calls = "never", endAfterMs = null } = {}) {
  const addIn = { requests: [], pipes: [], ended: [] };
  addIn.connector = name => {
    assert.equal(name, String.raw`\\.\pipe\drive-it-${PROCESS_ID}`);
    const reply = (pipe, value, after = 0) => setTimeout(() => {
      if (!pipe.destroyed) pipe.push(`${JSON.stringify(value)}\n`);
    }, after);
    const pipe = new Duplex({
      read() {},
      write(chunk, encoding, done) {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const request = JSON.parse(line);
          addIn.requests.push(request);
          if (request.type === "hold.begin") {
            if (begin === "held") reply(this, { id: request.id, type: "hold.begin", status: "held", hold: { startedAt: new Date().toISOString() } });
            else if (begin === "close") setImmediate(() => this.destroy());
          } else if (request.type === "hold.end") {
            if (endAfterMs === null) continue;
            const outcome = request.end.outcome === "commit" ? "committed" : "rolled_back";
            // The add-in finishes whatever the server decided meanwhile: a late commit still commits.
            setTimeout(() => addIn.ended.push(outcome), endAfterMs);
            reply(this, { id: request.id, type: "hold.end", status: "ended", hold: { outcome, ms: 1, calls: 2, warnings: [], documents: [] } }, endAfterMs);
          } else if (typeof calls === "number") {
            reply(this, { id: request.id, type: request.type, status: "failed", error: { code: "busy", message: "late" } }, calls);
          } else if (calls === "answer" && request.type === "bridge.call") {
            reply(this, { id: request.id, type: "bridge.call", status: "succeeded", value: null });
          } else if (calls === "answer" && request.type === "model.execute") {
            reply(this, {
              id: request.id, type: "model.execute", status: "succeeded", changes: [LEVEL], affectedFiles: [], affectedElements: [100],
              checks: [], results: [null], effectDocuments: [{ document: "d1", changes: 1, affectedElements: 1, createdViews: 0 }],
            });
          }
        }
        done();
      },
    });
    addIn.pipes.push(pipe);
    setImmediate(() => {
      pipe.emit("connect");
      pipe.push(`${JSON.stringify({ processId: PROCESS_ID, version: "2026", build: "test" })}\n`);
    });
    return pipe;
  };
  return addIn;
}

async function fixture(t, addIn, options = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-stalled-")));
  const root = path.join(base, "workspace");
  await mkdir(root);
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = new Runtime({
    dataDir: path.join(base, "data"),
    sessionReader: async processId => ({ processId, version: "2026", build: "test", connectionIdentity: "test-session" }),
    documentReader: async () => ({ status: "succeeded", targets: [] }),
    holdOpener: (processId, hold) => openHold(processId, {
      ...hold,
      connector: addIn.connector,
      resultReader: async () => { throw new Error("The ended hold's result is not read after the server stops waiting."); },
    }),
    holdEndMarginMs: MARGIN_MS,
    ...options,
  });
  await runtime.workspace.setRoot(root);
  return runtime;
}

async function mcp(t, runtime) {
  const { server } = createDriveItServer({ runtime, processResolver: async id => id });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "drive-it-stalled-test", version: "1" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  return args => client.callTool({ name: "execute_script", arguments: { processId: PROCESS_ID, ...args } });
}

function hintedOnce(result) {
  assert.equal(result.isError, true);
  const text = result.content.at(-1).text;
  assert.equal(text.split(REVIT_DIALOG_HINT).length - 1, 1, text);
  assert.ok(text.startsWith(`${REVIT_DIALOG_HINT} Call get_revit_session again`), text);
  assert.match(text, /Check the prior run's outcome before repeating a change/);
  return text;
}

test("a run whose bridge call never answers returns on the server's own deadline: rollback expected, not confirmed", async (t) => {
  const addIn = fakeAddIn();
  const runtime = await fixture(t, addIn);
  const execute = await mcp(t, runtime);

  const started = performance.now();
  const result = await execute({ displayName: "Copy the walls into the other model", timeoutMs: 1500, source: "doc = revit.document()\nresult = doc.Title" });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 1500 && elapsed < 1500 + MARGIN_MS + 2000, `returned after ${Math.round(elapsed)} ms: the deadline plus the margin`);

  const receipt = result.structuredContent;
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  assert.equal(receipt.error.requestedEnd, "rollback");
  assert.equal(receipt.error.message, HOLD_UNANSWERED_MESSAGES.rollback);
  assert.match(receipt.error.message, /rollback is expected but not confirmed/);
  assert.deepEqual(receipt.error.cause, { code: "RUN_TIMEOUT", message: "Script exceeded 1500 ms and was stopped." }, "the worker's own timeout is kept as the cause");
  assert.ok(receipt.held, "the run was held");
  hintedOnce(result);

  // The server let go of the pipe, so the add-in rolls back once its thread is free; hold.end was queued, never sent.
  assert.equal(addIn.pipes.length, 1);
  assert.ok(addIn.pipes[0].destroyed);
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin", "bridge.call"]);
  assert.equal((await runtime.history.get(receipt.runId)).status, "timed_out", "run history has the receipt");
});

test("a commit Revit acknowledges only after the margin: the outcome is unknown and the changes stay on the receipt", async (t) => {
  const addIn = fakeAddIn({ calls: "answer", endAfterMs: 1800 });
  const runtime = await fixture(t, addIn);
  const execute = await mcp(t, runtime);

  const result = await execute({
    displayName: "Add Level 2", timeoutMs: 1000,
    source: "revit.document()\nrevit.create_level(name='L2', elevation=10)\nresult = 'done'",
  });
  const receipt = result.structuredContent;
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin", "bridge.call", "model.execute", "hold.end"]);
  assert.equal(addIn.requests.at(-1).end.outcome, "commit", "the script succeeded, so the server asked Revit to keep it");
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  assert.equal(receipt.error.requestedEnd, "commit");
  assert.equal(receipt.error.message, HOLD_UNANSWERED_MESSAGES.commit);
  assert.match(receipt.error.message, /whether it kept this run's changes is unknown.*Revit may have kept them\. Check the model before repeating any change\./);
  assert.doesNotMatch(receipt.error.message, /roll/, "no rollback is promised");
  assert.equal(receipt.error.cause, undefined, "the script itself succeeded");
  assert.equal(receipt.result, "done");
  assert.deepEqual(receipt.changes, [LEVEL], "the changes Revit may have kept stay on the receipt");
  assert.deepEqual(receipt.affectedElements, [100]);
  hintedOnce(result);

  // Revit commits after the server gave up: the receipt above did not claim otherwise, and nothing breaks.
  await delay(1800);
  assert.deepEqual(addIn.ended, ["committed"]);
  assert.equal((await runtime.history.get(receipt.runId)).error.requestedEnd, "commit");
});

test("a held dry run Revit never answers: rollback not confirmed, and the notes claim no restored model", async (t) => {
  const addIn = fakeAddIn();
  const runtime = await fixture(t, addIn);
  const execute = await mcp(t, runtime);
  const result = await execute({ displayName: "Rehearse the copy", timeoutMs: 1000, dryRun: true, source: "doc = revit.document()" });
  const receipt = result.structuredContent;
  const text = result.content.at(-1).text;
  assert.match(text, /^DRY RUN, rollback NOT confirmed: .*\n/);
  assert.equal(text.split(REVIT_DIALOG_HINT).length - 1, 1, text);
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.message, HOLD_UNANSWERED_MESSAGES.rollback);
  assert.equal(receipt.error.requestedEnd, "rollback");
  assert.equal(receipt.rolledBack, false, "what Revit kept is unknown until its thread is free");
  assert.equal(receipt.notes[0], DRY_RUN_NOTES.rollbackUnconfirmed);
  assert.equal(receipt.notes[1], DRY_RUN_NOTES.idsUnconfirmed);
  assert.ok(!receipt.notes.includes(DRY_RUN_NOTES.notRolledBack), "the error names no documents");
  assert.ok(!receipt.notes.includes(DRY_RUN_NOTES.ids), "elements are not known to be restored");
  assert.ok(addIn.pipes[0].destroyed);
});

test("a hold that ends within the margin keeps the add-in's answer", async (t) => {
  // Revit answers the script's call late, after the worker's timeout, and then the end: the hold ends normally.
  const addIn = fakeAddIn({ calls: 1500, endAfterMs: 0 });
  const runtime = await fixture(t, addIn, { holdEndMarginMs: 5000 });
  const started = performance.now();
  const receipt = await runtime.execute({ processId: PROCESS_ID, displayName: "Read the title", timeoutMs: 1000, source: "doc = revit.document()" });
  assert.ok(performance.now() - started < 4000, "it does not wait out the margin when Revit answers");
  assert.equal(receipt.status, "timed_out");
  assert.deepEqual(receipt.error, { code: "RUN_TIMEOUT", message: "Script exceeded 1000 ms and was stopped." });
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin", "bridge.call", "hold.end"]);
});

test("a Revit that never acknowledges hold.begin (a dialog already open) ends the run timed out with the hint once", async (t) => {
  const addIn = fakeAddIn({ begin: "never" });
  const runtime = await fixture(t, addIn);
  const execute = await mcp(t, runtime);
  const started = performance.now();
  const result = await execute({ displayName: "Read the title", timeoutMs: 1000, source: "doc = revit.document()\nresult = 1" });
  assert.ok(performance.now() - started < 1000 + 1500, "the run's own time bounds the wait for hold.begin");
  const receipt = result.structuredContent;
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  // Whichever timer fires first, the hold's or the worker's, the stall is the error and the hint is said once.
  assert.equal(receipt.error.message, HOLD_NOT_BEGUN_MESSAGE);
  assert.doesNotMatch(receipt.error.message, /could not be held for this run:/);
  assert.equal(receipt.held, null);
  assert.equal(receipt.result, null);
  hintedOnce(result);
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin"]);
  assert.ok(addIn.pipes[0].destroyed);
});

test("a connection the add-in closes before the hold begins stays HOLD_LOST, without the hint", async (t) => {
  const addIn = fakeAddIn({ begin: "close" });
  const runtime = await fixture(t, addIn);
  const execute = await mcp(t, runtime);
  const result = await execute({ displayName: "Read the title", timeoutMs: 5000, source: "doc = revit.document()" });
  const receipt = result.structuredContent;
  assert.equal(receipt.status, "failed");
  assert.deepEqual(receipt.error, { code: "HOLD_LOST", message: "Revit could not be held for this run: Revit closed the connection before the hold began." });
  const text = result.content.at(-1).text;
  assert.match(text, /^Call get_revit_session again.*Check the prior run's outcome/);
  assert.doesNotMatch(text, new RegExp(REVIT_DIALOG_HINT.replace(/[.?]/g, "\\$&")));
});

test("the stall stays the error when the worker's timeout fires before the hold's, with the worker's error as its cause", async (t) => {
  const addIn = fakeAddIn({ begin: "never" });
  // The hold waits a little longer than the run, so the worker stops the script first.
  const runtime = await fixture(t, addIn, {
    holdOpener: (processId, hold) => openHold(processId, { ...hold, timeLimitMs: hold.timeLimitMs + 400, connector: addIn.connector }),
  });
  const execute = await mcp(t, runtime);
  const result = await execute({ displayName: "Read the title", timeoutMs: 1000, source: "doc = revit.document()" });
  const receipt = result.structuredContent;
  assert.equal(receipt.status, "timed_out");
  assert.deepEqual(receipt.error, {
    code: "RUN_TIMEOUT", message: HOLD_NOT_BEGUN_MESSAGE,
    cause: { code: "RUN_TIMEOUT", message: "Script exceeded 1000 ms and was stopped." },
  });
  hintedOnce(result);
});
