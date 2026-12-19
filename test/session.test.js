import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { revitContent } from "../server/content.js";
import { EventEmitter } from "node:events";
import { HOLD_NOT_BEGUN_MESSAGE, isRevitStall, isSessionConnectionError, openPipe, REVIT_DIALOG_HINT, SESSION_RECOVERY, sessionRecovery } from "../server/session.js";
import { HOLD_UNANSWERED_MESSAGES } from "../server/runtime.js";

test("Revit's installed templates, family template folders, and libraries are listed for the session's version", async (t) => {
  const programData = await mkdtemp(path.join(tmpdir(), "drive-it-content-"));
  t.after(() => rm(programData, { recursive: true, force: true }));
  const root = path.join(programData, "Autodesk", "RVT 2026");
  await mkdir(path.join(root, "Templates", "English-Imperial"), { recursive: true });
  await mkdir(path.join(root, "Family Templates", "English-Imperial"), { recursive: true });
  await mkdir(path.join(root, "Libraries", "English-Imperial"), { recursive: true });
  await writeFile(path.join(root, "Templates", "English-Imperial", "default.rte"), "");
  await writeFile(path.join(root, "Templates", "English-Imperial", "notes.txt"), "");

  assert.deepEqual(await revitContent("2026", programData), {
    projectTemplates: [path.join(root, "Templates", "English-Imperial", "default.rte")],
    familyTemplateFolders: [path.join(root, "Family Templates", "English-Imperial")],
    libraryFolders: [path.join(root, "Libraries", "English-Imperial")],
  });
  const empty = { projectTemplates: [], familyTemplateFolders: [], libraryFolders: [] };
  assert.deepEqual(await revitContent("2027", programData), empty);

  const root2027 = path.join(programData, "Autodesk", "RVT 2027");
  await mkdir(path.join(root2027, "Templates", "English"), { recursive: true });
  await writeFile(path.join(root2027, "Templates", "English", "default.rte"), "");
  assert.deepEqual((await revitContent("2027", programData)).projectTemplates, [path.join(root2027, "Templates", "English", "default.rte")]);
  // No session version, no content: never a fixed year's folders.
  assert.deepEqual(await revitContent(undefined, programData), empty);
});

test("back-to-back reads ride out the add-in re-creating its pipe", { skip: process.platform !== "win32" }, async (t) => {
  const { createServer } = await import("node:net");
  const { readSession } = await import("../server/session.js");
  const processId = 40000 + (process.pid % 20000);
  const info = { processId, version: "2026", build: "test" };
  let server;
  let closed = false;
  // Like the add-in: one connection per pipe instance, and a gap before the next instance exists.
  const listen = () => {
    if (closed) return;
    server = createServer(socket => {
      socket.end(`${JSON.stringify(info)}\n`);
      server.close(() => setTimeout(listen, 40));
    });
    server.listen(String.raw`\\.\pipe\drive-it-${processId}`);
  };
  listen();
  t.after(() => { closed = true; server.close(); });
  await new Promise(resolve => setTimeout(resolve, 50));

  const first = await readSession(processId);
  const second = await readSession(processId);
  assert.equal(first.processId, processId);
  assert.equal(second.processId, processId);
});

// A connector that fails with the given codes in order, then connects.
function scriptedConnector(codes) {
  const calls = [];
  const connector = name => {
    calls.push(name);
    const pipe = new EventEmitter();
    pipe.destroy = () => {};
    const code = codes.shift();
    setImmediate(() => (code ? pipe.emit("error", Object.assign(new Error(code), { code })) : pipe.emit("connect")));
    return pipe;
  };
  return { connector, calls };
}

test("a busy pipe is waited on for connectWaitMs; an absent one only briefly", async () => {
  const busy = Array(20).fill("EBUSY");
  const waited = scriptedConnector([...busy]);
  await openPipe(1, { waitMs: 30_000, connector: waited.connector });
  assert.equal(waited.calls.length, 21);

  const impatient = scriptedConnector([...busy]);
  await assert.rejects(openPipe(1, { connector: impatient.connector }), { code: "EBUSY" });
  assert.equal(impatient.calls.length, 8);

  // The gap between pipe instances (ENOENT) while queued does not end the wait.
  const queued = scriptedConnector(["EBUSY", "EBUSY", "ENOENT", ...Array(12).fill("EBUSY"), "ENOENT", "ENOENT"]);
  await openPipe(1, { waitMs: 30_000, connector: queued.connector });
  assert.equal(queued.calls.length, 18);

  // A pipe that stays absent means Revit is gone, however long the caller would wait.
  const gone = scriptedConnector(Array(20).fill("ENOENT"));
  const started = Date.now();
  await assert.rejects(openPipe(1, { waitMs: 30_000, connector: gone.connector }), { code: "ENOENT" });
  assert.equal(gone.calls.length, 8);
  assert.ok(Date.now() - started < 5_000);

  const refused = scriptedConnector(["EACCES"]);
  await assert.rejects(openPipe(1, { waitMs: 30_000, connector: refused.connector }), { code: "EACCES" });
  assert.equal(refused.calls.length, 1);
});

// Decision #110: a stall that a Revit dialog may cause carries the hint; other connection errors do not.
test("only a Revit that did not answer gets the dialog hint", () => {
  const error = (message, code) => Object.assign(new Error(message), code ? { code } : {});
  const stalls = [
    error("Revit connection timed out."),
    error("Revit disconnected before sending a complete response."),
    error("Revit disconnected before the request was sent."),
    error("Revit did not answer within the run's time limit, so its targets could not be checked and no line of the script ran.", "RUN_TIMEOUT"),
    // As a receipt stores it, and wrapped as a capture failure with the stall as its cause.
    { code: "EXECUTION_FAILED", message: "Revit connection timed out." },
    Object.assign(error("The capture did not complete in Revit: Revit connection timed out.", "EXPORT_FAILED"), { cause: error("Revit connection timed out.") }),
    // Another Drive-It request holds the single pipe instance: Node's connect ETIMEDOUT (Windows waits ~30 s for a busy
    // pipe) or EBUSY, bare, as a receipt stores it, wrapped by a hold that could not open, and as a script's error.
    error(String.raw`connect ETIMEDOUT \\.\pipe\drive-it-4584`, "ETIMEDOUT"),
    error(String.raw`connect EBUSY \\.\pipe\drive-it-4584`, "EBUSY"),
    error("connect EBUSY", "EBUSY"),
    { code: "ETIMEDOUT", message: String.raw`connect ETIMEDOUT \\.\pipe\drive-it-4584` },
    error(String.raw`Revit could not be held for this run: connect ETIMEDOUT \\.\pipe\drive-it-4584`, "ETIMEDOUT"),
    { code: "SCRIPT_FAILED", message: String.raw`connect ETIMEDOUT \\.\pipe\drive-it-4584` },
    // The server stopped waiting for a hold to end (runtime.js HOLD_UNANSWERED_MESSAGES), or for it to begin.
    error(HOLD_UNANSWERED_MESSAGES.commit, "RUN_TIMEOUT"),
    error(HOLD_UNANSWERED_MESSAGES.rollback, "RUN_TIMEOUT"),
    error(HOLD_NOT_BEGUN_MESSAGE, "RUN_TIMEOUT"),
    { code: "RUN_TIMEOUT", message: HOLD_NOT_BEGUN_MESSAGE, cause: { code: "RUN_TIMEOUT", message: "Script exceeded 1000 ms and was stopped." } },
  ];
  for (const stall of stalls) {
    assert.ok(isRevitStall(stall), stall.message);
    assert.ok(isSessionConnectionError(stall), stall.message);
    assert.equal(sessionRecovery(stall), `${REVIT_DIALOG_HINT} ${SESSION_RECOVERY}`);
  }
  const others = [
    null,
    error("connect ENOENT", "ENOENT"),
    error("Revit could not be held for this run: Revit closed the connection before the hold began.", "HOLD_LOST"),
    error(String.raw`connect ENOENT \\.\pipe\drive-it-4584`, "ENOENT"),
    error(String.raw`connect ECONNREFUSED \\.\pipe\drive-it-4584`, "ECONNREFUSED"),
    { code: "SCRIPT_FAILED", message: "connect ETIMEDOUT to the license server" },
    error("Revit is no longer held for this run.", "HOLD_LOST"),
    error("Unexpected Revit process ID."),
    error("Run the MCP server on the Windows machine hosting Revit."),
    error("Worker timed out.", "RUN_TIMEOUT"),
    error("Script exceeded 30000 ms and was stopped.", "RUN_TIMEOUT"),
    error("Revit did not answer within the run's time limit, so its targets could not be checked.", "EXECUTION_FAILED"),
    error("The capture did not complete in Revit: Revit connection timed out.", "EXPORT_FAILED"),
  ];
  for (const other of others) {
    assert.equal(isRevitStall(other), false, other?.message);
    assert.equal(sessionRecovery(other), SESSION_RECOVERY);
  }
  assert.match(REVIT_DIALOG_HINT, /^A Revit error or dialog may be open; ask the user to check Revit, close it, then retry\.$/);
  assert.doesNotMatch(REVIT_DIALOG_HINT, /launch|start|another Revit/i);
});
