// Spec #33 B1 (decision #110): a run whose Revit call is stuck behind a modal Revit dialog still returns. The add-in
// checks its hold deadline only between calls on Revit's thread, so here the add-in is a pipe that holds the run and
// then never answers again: the server ends the run on its own deadline plus a margin, with the dialog hint.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDriveItServer } from "../server/app.js";
import { HOLD_UNANSWERED_MESSAGE, Runtime } from "../server/runtime.js";
import { openHold, REVIT_DIALOG_HINT } from "../server/session.js";

const PROCESS_ID = 4584;

// The add-in's pipe for one hold: it greets, holds the run, and then (Revit's thread inside a dialog) reads every
// request without answering. answerEnd lets hold.end through, for the run whose Revit is free.
function stuckAddIn({ answerEnd = false } = {}) {
  const addIn = { requests: [], pipes: [] };
  addIn.connector = name => {
    assert.equal(name, String.raw`\\.\pipe\drive-it-${PROCESS_ID}`);
    const pipe = new Duplex({
      read() {},
      write(chunk, encoding, done) {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const request = JSON.parse(line);
          addIn.requests.push(request);
          if (request.type === "hold.begin") {
            this.push(`${JSON.stringify({ id: request.id, type: "hold.begin", status: "held", hold: { startedAt: new Date().toISOString() } })}\n`);
          } else if (request.type === "hold.end" && answerEnd) {
            this.push(`${JSON.stringify({ id: request.id, type: "hold.end", status: "ended", hold: { outcome: "rolled_back", ms: 1, calls: 1, warnings: [], documents: [] } })}\n`);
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
    holdEndMarginMs: 300,
    ...options,
  });
  await runtime.workspace.setRoot(root);
  return runtime;
}

test("a run whose bridge call never answers returns on the server's own deadline, timed out, with the dialog hint once", async (t) => {
  const addIn = stuckAddIn();
  const runtime = await fixture(t, addIn);
  const { server } = createDriveItServer({ runtime, processResolver: async id => id });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "drive-it-stalled-test", version: "1" });
  await client.connect(clientTransport);
  t.after(() => client.close());

  const started = performance.now();
  const result = await client.callTool({ name: "execute_script", arguments: {
    processId: PROCESS_ID, displayName: "Copy the walls into the other model", timeoutMs: 1500,
    source: "doc = revit.document()\nresult = doc.Title",
  } });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 1500 && elapsed < 1500 + 300 + 2000, `returned after ${Math.round(elapsed)} ms: the deadline plus the margin`);

  const receipt = result.structuredContent;
  assert.equal(result.isError, true);
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  assert.equal(receipt.error.message, HOLD_UNANSWERED_MESSAGE);
  assert.match(receipt.error.message, /^Revit did not answer within the run's time limit, so .*could not be checked/);
  assert.deepEqual(receipt.error.cause, { code: "RUN_TIMEOUT", message: "Script exceeded 1500 ms and was stopped." }, "the worker's own timeout is kept as the cause");
  assert.ok(receipt.held, "the run was held");
  assert.ok(receipt.completedAt);

  const text = result.content.at(-1).text;
  assert.equal(text.split(REVIT_DIALOG_HINT).length - 1, 1, text);
  assert.ok(text.startsWith(`${REVIT_DIALOG_HINT} Call get_revit_session again`), text);
  assert.match(text, /Check the prior run's outcome before repeating a change/);

  // The server let go of the pipe, so the add-in rolls back once its thread is free; hold.end was queued, never sent.
  assert.equal(addIn.pipes.length, 1);
  assert.ok(addIn.pipes[0].destroyed);
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin", "bridge.call"]);
  // Run history has the receipt.
  assert.equal((await runtime.history.get(receipt.runId)).status, "timed_out");
});

test("a held dry run Revit never answers returns timed out and not rolled back", async (t) => {
  const addIn = stuckAddIn();
  const runtime = await fixture(t, addIn);
  const receipt = await runtime.execute({
    processId: PROCESS_ID, displayName: "Rehearse the copy", timeoutMs: 1000, dryRun: true,
    source: "doc = revit.document()",
  });
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.message, HOLD_UNANSWERED_MESSAGE);
  assert.equal(receipt.rolledBack, false, "what Revit kept is unknown until its thread is free");
  assert.ok(addIn.pipes[0].destroyed);
});

test("a hold that ends within the margin keeps the add-in's answer", async (t) => {
  // Revit answers the end, but not the script's call: the worker's timeout ends the run, and the hold ends normally.
  const addIn = stuckAddIn({ answerEnd: true });
  const runtime = await fixture(t, addIn, { holdEndMarginMs: 5000 });
  // hold.end queues behind the unanswered call on the real connection, so answer the call's line with a failure first.
  const realConnector = addIn.connector;
  addIn.connector = name => {
    const pipe = realConnector(name);
    const write = pipe._write.bind(pipe);
    pipe._write = (chunk, encoding, done) => {
      write(chunk, encoding, done);
      const request = JSON.parse(String(chunk).trim());
      if (request.type === "bridge.call") {
        setTimeout(() => pipe.push(`${JSON.stringify({ id: request.id, type: "bridge.call", status: "failed", error: { code: "busy", message: "late" } })}\n`), 1500);
      }
    };
    return pipe;
  };
  const started = performance.now();
  const receipt = await runtime.execute({
    processId: PROCESS_ID, displayName: "Read the title", timeoutMs: 1000,
    source: "doc = revit.document()",
  });
  assert.ok(performance.now() - started < 4000, "it does not wait out the margin when Revit answers");
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.message, "Script exceeded 1000 ms and was stopped.");
  assert.deepEqual(addIn.requests.map(request => request.type), ["hold.begin", "bridge.call", "hold.end"]);
});
