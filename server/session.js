import { createConnection } from "node:net";
import { z } from "zod";
import { windowsPowerShellJson } from "./powershell.js";

// The Revit versions Drive-It supports, one add-in build each (spec #22; installer/Build-DriveItPackage.ps1).
// Text that cannot know the session's version names them all.
export const REVIT_VERSIONS = ["2026", "2027"];
export const REVIT_VERSION_NAMES = `${REVIT_VERSIONS.slice(0, -1).join(", ")} or ${REVIT_VERSIONS.at(-1)}`;
export const SESSION_RECOVERY = "Call get_revit_session again and match the requested model. If the target is still unclear or unreachable, check what the user sees and recheck that existing instance. Never launch another Revit to get past a blocker.";
// Decision #110 (flag #15): a modal Revit dialog blocks Revit's thread, so a broker request stalls. Drive-It cannot tell
// a dialog from another stall and never answers one; it only tells the agent to have the user look.
export const REVIT_DIALOG_HINT = "A Revit error or dialog may be open; ask the user to check Revit, close it, then retry.";

const sessionSchema = z.object({
  processId: z.number().int().positive(),
  version: z.string(),
  build: z.string(),
});

export const openDocument = z.object({
  uniqueId: z.string(), title: z.string(), path: z.string().nullable(), kind: z.string(), isActive: z.boolean(),
}).passthrough();
const openDocumentsSchema = z.array(openDocument);

function pipeName(processId) {
  return String.raw`\\.\pipe\drive-it-${processId}`;
}

// The add-in serves one connection at a time and re-creates its pipe after each one. While it
// serves another client the pipe answers EBUSY; in the moment between instances it is absent
// (ENOENT). ENOENT gets a short budget of `attempts` consecutive retries, since a pipe that stays
// absent means Revit is gone. EBUSY is retried for `waitMs` (at least `attempts` times), for
// callers that may queue behind another client's slow request; with waitMs Infinity, until the
// pipe frees or `signal` aborts.
export async function openPipe(processId, { attempts = 8, waitMs = 0, signal, connector = createConnection } = {}) {
  const deadline = Date.now() + waitMs;
  let busy = 0;
  let absent = 0;
  for (;;) {
    signal?.throwIfAborted();
    const pipe = connector(pipeName(processId));
    let aborted;
    try {
      await new Promise((resolve, reject) => {
        pipe.once("connect", resolve);
        pipe.once("error", reject);
        // A cancelled caller stops waiting on an in-flight attempt too, not just between attempts.
        aborted = () => reject(signal.reason);
        signal?.addEventListener("abort", aborted, { once: true });
      });
      // A pipe that connected as the signal aborted is not handed back to write through.
      signal?.throwIfAborted();
      return pipe;
    } catch (error) {
      pipe.destroy();
      if (signal?.aborted) throw signal.reason;
      if (error.code === "EBUSY") {
        busy += 1;
        absent = 0;
        if (busy >= attempts && Date.now() >= deadline) throw error;
      } else if (error.code === "ENOENT") {
        absent += 1;
        if (absent >= attempts) throw error;
      } else {
        throw error;
      }
    } finally {
      signal?.removeEventListener("abort", aborted);
    }
    await pause(Math.min(25 * (busy + absent), 250), signal);
  }
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

// timeoutMs runs from the connection, after any wait for the pipe.
async function connect(processId, timeoutMs, { connectWaitMs = 0, signal, connector } = {}) {
  if (!connector && process.platform !== "win32") {
    throw new Error("Run the MCP server on the Windows machine hosting Revit.");
  }
  const pipe = await openPipe(processId, { waitMs: connectWaitMs, signal, connector });
  pipe.setEncoding("utf8");
  // A Windows pipe the add-in closes may still report EPIPE after the reply was read; reads and writes report their
  // own failures, so a late error event must not end the server (as lineReader does for a hold).
  pipe.on("error", () => {});
  const iterator = pipe[Symbol.asyncIterator]();
  let buffered = "";
  const timeout = setTimeout(() => pipe.destroy(new Error("Revit connection timed out.")), timeoutMs);

  async function readJson(maxBytes) {
    while (!buffered.includes("\n")) {
      const { value, done } = await iterator.next();
      if (done) throw new Error("Revit disconnected before sending a complete response.");
      buffered += value;
      if (buffered.length > maxBytes) throw new Error("Revit response is too large.");
    }
    const end = buffered.indexOf("\n");
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    return JSON.parse(line);
  }

  return {
    readJson,
    // A Windows pipe the add-in has already closed may never call back on a write; its close settles the write too.
    writeJson(value) {
      return new Promise((resolve, reject) => {
        if (pipe.destroyed) {
          reject(new Error("Revit disconnected before the request was sent."));
          return;
        }
        const closed = () => reject(new Error("Revit disconnected before the request was sent."));
        pipe.once("close", closed);
        pipe.write(`${JSON.stringify(value)}\n`, error => {
          pipe.off("close", closed);
          if (error) reject(error);
          else resolve();
        });
      });
    },
    close() {
      clearTimeout(timeout);
      pipe.destroy();
    },
  };
}

function validateSession(info, processId) {
  const session = sessionSchema.parse(info);
  if (session.processId !== processId) throw new Error("Unexpected Revit process ID.");
  return { ...session, connectionIdentity: `current-user:named-pipe:drive-it-${processId}` };
}

export async function readSession(processId, { timeoutMs = 4000, connectWaitMs = 0 } = {}) {
  const connection = await connect(processId, timeoutMs, { connectWaitMs });
  try {
    return validateSession(await connection.readJson(4096), processId);
  } finally {
    connection.close();
  }
}

// Spec #28 "Open Documents": how long get_revit_session lets the add-in wait for Revit's thread before it answers
// without the list. The server's own timer adds a margin, and a busy pipe is retried about a second, so the whole read
// stays under the spec's 5 seconds.
export const OPEN_DOCUMENTS_WAIT_MS = 2500;

/**
 * Spec #28: the open documents, read on Revit's thread, and the run's targets resolved by the add-in. The add-in waits
 * at most waitMs for its thread (or until deadline, for a run) and then answers { status: "busy" }, so a dialog open in
 * Revit never holds the pipe. targets are uniqueIds; document is execute_script's {path, uniqueId}.
 */
export async function readDocuments(processId, { targets, document, waitMs = OPEN_DOCUMENTS_WAIT_MS, deadline, connectWaitMs = 0, connector, signal } = {}) {
  const connection = await connect(processId, (deadline ? Math.max(1, deadline - Date.now()) : waitMs) + 1000, { connectWaitMs, connector, signal });
  const abort = () => connection.close();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    validateSession(await connection.readJson(4096), processId);
    // A run waits within its own time, counted from now: the pipe may have been busy with another client.
    return await requestDocuments(connection, {
      waitMs: deadline ? Math.max(1, Math.floor(deadline - Date.now())) : waitMs,
      ...(targets ? { targets } : {}),
      ...(document ? { document } : {}),
    });
  } finally {
    signal?.removeEventListener("abort", abort);
    connection.close();
  }
}

async function requestDocuments(connection, documents) {
  await connection.writeJson({ id: `documents-${process.pid}-${Date.now()}`, type: "documents.list", documents });
  return connection.readJson(1024 * 1024);
}

function openDocumentRows(response) {
  return response?.status === "succeeded" ? openDocumentsSchema.safeParse(response.openDocuments).data ?? null : null;
}

/**
 * get_revit_session's openDocuments: the list, or null when Revit is busy or the read fails for any reason. The whole
 * read, a busy pipe included, is bounded by waitMs plus 2 seconds (under the spec's 5): it never hangs the call.
 */
export async function readOpenDocuments(processId, { waitMs = OPEN_DOCUMENTS_WAIT_MS, ...options } = {}) {
  const stop = new AbortController();
  let timer;
  const bound = new Promise(resolve => {
    timer = setTimeout(() => {
      stop.abort(new Error("The open documents were not read in time."));
      resolve(null);
    }, waitMs + 2000);
  });
  const read = readDocuments(processId, { ...options, waitMs, signal: stop.signal })
    .then(openDocumentRows).catch(() => null);
  try {
    return await Promise.race([read, bound]);
  } finally {
    clearTimeout(timer);
  }
}

export async function executeBroker(processId, envelope, { timeoutMs = 30000, connectWaitMs = 0, signal, connector, onSession } = {}) {
  const connection = await connect(processId, timeoutMs, { connectWaitMs, signal, connector });
  try {
    const session = validateSession(await connection.readJson(4096), processId);
    onSession?.(session);
    // Nothing reaches Revit once the caller has cancelled, however late in the connection.
    signal?.throwIfAborted();
    await connection.writeJson(envelope);
    const response = await connection.readJson(10 * 1024 * 1024);
    if (response.id !== envelope.id) throw new Error("Revit broker response did not match the run ID.");
    return response;
  } finally {
    connection.close();
  }
}

export function sessionError(error) {
  return error.code === "ENOENT"
    ? "Check the Revit process ID and that the Drive It add-in is loaded."
    : error.message;
}

// Revit did not answer in time: what a dialog blocking Revit's thread looks like from here. It follows error.cause, so
// a wrapped failure (a capture's EXPORT_FAILED) still counts, and it survives serialization into a script receipt.
// A connect that fails ETIMEDOUT or EBUSY means another Drive-It request still holds the add-in's single pipe instance:
// on Windows, Node waits about 30 s for a busy pipe and then reports ETIMEDOUT; EBUSY is what is left after the retries.
export function isRevitStall(error) {
  if (!error) return false;
  return /^(Revit connection timed out\.|Revit disconnected before )/.test(error.message)
    || isHeldPipe(error)
    || (error.code === "RUN_TIMEOUT" && error.message?.startsWith("Revit did not answer within the run's time limit, so "))
    || isRevitStall(error.cause);
}

// Also inside a wrapped message ("Revit could not be held for this run: connect ETIMEDOUT …"), and once a script's
// error has replaced the code, by the pipe name.
function isHeldPipe(error) {
  const message = error.message ?? "";
  return /\bconnect (ETIMEDOUT|EBUSY)\b/.test(message)
    && (error.code === "ETIMEDOUT" || error.code === "EBUSY" || /\\pipe\\drive-it-\d+\b/.test(message));
}

// Match transport evidence that also survives serialization into a script receipt.
export function isSessionConnectionError(error) {
  if (!error) return false;
  return error.code === "HOLD_LOST"
    || isRevitStall(error)
    || /^(Unexpected Revit process ID\.|Run the MCP server on the Windows machine hosting Revit\.)/.test(error.message)
    || (typeof error.code === "string" && /\\pipe\\drive-it-\d+\b/.test(error.message));
}

/** SESSION_RECOVERY, led by the dialog hint when the error is a stall. */
export function sessionRecovery(error) {
  return isRevitStall(error) ? `${REVIT_DIALOG_HINT} ${SESSION_RECOVERY}` : SESSION_RECOVERY;
}

const SESSION_PIPE = /^drive-it-(\d+)$/;

const REVIT_PROCESSES = `$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$processes = @(foreach ($instance in (Get-CimInstance -ClassName Win32_Process -Filter "Name = 'Revit.exe'")) {
    $ownerSid = $null
    try {
        $owner = Invoke-CimMethod -InputObject $instance -MethodName GetOwnerSid
        if ($owner.ReturnValue -eq 0) { $ownerSid = $owner.Sid }
    } catch {
        # A process can exit or become inaccessible after the snapshot.
    }
    @{ processId = $instance.ProcessId; ownerSid = $ownerSid }
})
@{ sid = $sid; processes = $processes } | ConvertTo-Json -Compress`;

const INVENTORY_TIMEOUT_MS = 2500;
const DISCOVERY_TIMEOUT_MS = 5000;
function windowsInventory() {
  if (process.platform !== "win32") throw new Error("Windows process inventory is unavailable.");
  return windowsPowerShellJson(REVIT_PROCESSES, { timeout: INVENTORY_TIMEOUT_MS });
}

const sid = z.string().regex(/^S-\d+(?:-\d+)+$/);
const inventorySchema = z.object({
  sid,
  processes: z.array(z.object({ processId: z.number().int().positive().max(0xffffffff), ownerSid: sid.nullable() })),
});

async function listPipes() {
  if (process.platform !== "win32") return [];
  const { readdir } = await import("node:fs/promises");
  return readdir("\\\\.\\pipe\\");
}

async function probeSession(processId, { deadline, signal, connector, includeDocuments }) {
  const row = { processId, version: null, build: null, status: "unavailable", openDocuments: null };
  let connection;
  const abort = () => connection.close();
  try {
    connection = await connect(processId, Math.max(1, deadline - performance.now()), { signal, connector });
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    const info = validateSession(await connection.readJson(4096), processId);
    Object.assign(row, { info, version: info.version, build: info.build, status: "connected" });
    if (includeDocuments) {
      const waitMs = Math.max(1, Math.min(OPEN_DOCUMENTS_WAIT_MS, Math.floor(deadline - performance.now())));
      row.openDocuments = openDocumentRows(await requestDocuments(connection, { waitMs }));
    }
  } catch (error) {
    if (!connection && error.code === "EBUSY") row.status = "busy";
  } finally {
    signal.removeEventListener("abort", abort);
    connection?.close();
  }
  return row;
}

async function withinBudget(task, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Revit discovery timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverSessions({
  inventory = windowsInventory, pipeLister = listPipes, connector, includeDocuments = true,
} = {}) {
  const deadline = performance.now() + DISCOVERY_TIMEOUT_MS;
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  let processes = [];
  let currentSid;
  try {
    ({ sid: currentSid, processes } = inventorySchema.parse(await withinBudget(inventory, INVENTORY_TIMEOUT_MS)));
  } catch {
    // Pipe discovery can still recover reachable sessions.
  }
  const inventoryIncomplete = !currentSid || processes.some(row => row.ownerSid === null);
  const owned = new Set(processes.filter(row => row.ownerSid === currentSid).map(row => row.processId));
  const foreign = new Set(processes.filter(row => row.ownerSid && row.ownerSid !== currentSid).map(row => row.processId));
  const options = { deadline, signal, connector, includeDocuments };
  const probes = [...owned].map(id => probeSession(id, options));
  let hasUnverifiedBusyPipe = false;
  if (inventoryIncomplete) {
    const names = await withinBudget(pipeLister, Math.max(1, deadline - performance.now())).catch(() => []);
    const ids = new Set(names.map(name => Number(SESSION_PIPE.exec(name)?.[1])));
    for (const id of ids) {
      if (!id || id > 0xffffffff || owned.has(id) || foreign.has(id)) continue;
      probes.push(probeSession(id, options).then(row => {
        // A busy pipe with unknown ownership can make routing ambiguous without adding a discovery row.
        if (row.status === "busy") hasUnverifiedBusyPipe = true;
        return row.status === "connected" ? row : null;
      }));
    }
  }
  const sessions = (await Promise.all(probes)).filter(Boolean);
  return { sessions, inventoryIncomplete, hasUnverifiedBusyPipe };
}

function sessionLookupError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function emptyInventoryError(inventoryIncomplete) {
  if (inventoryIncomplete) {
    return sessionLookupError("REVIT_DISCOVERY_FAILED", "Windows process inventory could not be completed and no Revit session answered. Check with the user what is visible in Revit, then retry discovery when there is new information. Never launch another Revit to get past a blocker.");
  }
  return sessionLookupError("REVIT_NOT_RUNNING", `Windows found no Revit running for this user. If the user says Revit is already open, clarify what they see and recheck. Otherwise ask the user to start Revit ${REVIT_VERSION_NAMES} and choose Always Load if Revit asks about Drive It.`);
}

// An explicit PID bypasses discovery. Untargeted operations can select a sole usable session when routing is clear.
export async function resolveProcessId(processId, options) {
  if (processId !== undefined) return processId;
  const { sessions, inventoryIncomplete, hasUnverifiedBusyPipe } = await discoverSessions({ ...options, includeDocuments: false });
  if (sessions.length === 0) throw emptyInventoryError(inventoryIncomplete);
  const usable = sessions.filter(row => row.status !== "unavailable");
  if (usable.length === 1 && !hasUnverifiedBusyPipe) return usable[0].processId;
  if (usable.length === 0) {
    throw sessionLookupError("REVIT_UNAVAILABLE", `Revit is running, but no Drive-It pipe answered. ${REVIT_DIALOG_HINT} ${SESSION_RECOVERY}`);
  }
  let ambiguity = "Another Drive-It pipe is busy and its ownership is unverified.";
  if (usable.length > 1) {
    const list = usable.map(row => `processId ${row.processId} (${row.version ? `Revit ${row.version}` : "busy"})`).join(", ");
    ambiguity = `Several Revit sessions are running (${list}).`;
  }
  throw sessionLookupError("MULTIPLE_REVIT_SESSIONS", `${ambiguity} Call get_revit_session, match the requested model and pass its processId. If the choice remains unclear, ask the user what project is visible and recheck the existing instance. Never launch another Revit to get past a blocker.`);
}

function holdError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Newline-framed replies on one long-lived pipe connection. next() resolves null once the add-in closes it.
function lineReader(pipe, maxBytes) {
  let buffered = "";
  let closed = false;
  const waiting = [];
  function drain() {
    while (waiting.length) {
      const end = buffered.indexOf("\n");
      if (end >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        waiting.shift().resolve(line);
      } else if (closed) {
        waiting.shift().resolve(null);
      } else {
        return;
      }
    }
  }
  pipe.on("data", chunk => {
    buffered += chunk;
    if (buffered.length > maxBytes) pipe.destroy(new Error("Revit response is too large."));
    drain();
  });
  pipe.on("close", () => {
    closed = true;
    drain();
  });
  pipe.on("error", () => {});
  return { next: () => new Promise(resolve => { waiting.push({ resolve }); drain(); }) };
}

// The outcome of a hold the add-in has ended, read without Revit's thread.
export async function readHoldResult(processId, runId, { timeoutMs = 4000, connectWaitMs = 2000 } = {}) {
  const connection = await connect(processId, timeoutMs, { connectWaitMs });
  try {
    validateSession(await connection.readJson(4096), processId);
    await connection.writeJson({ id: runId, type: "hold.result" });
    const response = await connection.readJson(1024 * 1024);
    if (response.status !== "ended") throw holdError("HOLD_RESULT_UNKNOWN", `Revit has no ended hold for run ${runId} (${response.status}).`);
    return response.hold;
  } finally {
    connection.close();
  }
}

// openHold's error when Revit does not acknowledge hold.begin within the run's time; isRevitStall matches it.
export const HOLD_NOT_BEGUN_MESSAGE = "Revit did not answer within the run's time limit, so the run could not be held and its Revit call did not run.";

// A run's hold: one pipe connection kept from the run's first bridge call to its end. While it is open the
// add-in serves nothing else, so other clients wait (EBUSY) as they wait behind any Revit work.
export async function openHold(processId, { runId, displayName, timeLimitMs, dryRun = false, requireDryRun = null, targets = [], waitMs = timeLimitMs, resultReader = readHoldResult, connector } = {}) {
  if (!connector && process.platform !== "win32") {
    throw new Error("Run the MCP server on the Windows machine hosting Revit.");
  }
  const pipe = await openPipe(processId, { waitMs, connector });
  pipe.setEncoding("utf8");
  const lines = lineReader(pipe, 10 * 1024 * 1024);
  // Revit may be busy before it can enter the hold; the run's own time bounds the wait. The timer expiring (Revit's
  // thread never acknowledged hold.begin, a dialog open before the run, say) is a stall; the add-in closing is not.
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    pipe.destroy();
  }, Math.max(1, timeLimitMs));
  const closedBeforeHeld = () => expired
    ? holdError("RUN_TIMEOUT", HOLD_NOT_BEGUN_MESSAGE)
    : holdError("HOLD_LOST", "Revit closed the connection before the hold began.");
  try {
    const session = await lines.next();
    if (session === null) throw closedBeforeHeld();
    validateSession(JSON.parse(session), processId);
    // A dry run's hold says so, for the status window and its refusals (spec #13 "How It Works"). Only a dry run
    // sends the flag: an add-in from before dry runs refuses a hold with a member it does not know, so a real run's
    // hold.begin stays as it was and only a dry run fails closed against an old add-in.
    // Likewise Require dry run (spec #13), sent only while it is on: { rehearsed } for the add-in's refusals.
    // Spec #28: the run's targets, always sent (empty when the call named none): the add-in refuses a change to any
    // other open document that is not the run's own.
    const hold = { displayName: displayName ?? null, timeLimitMs, ...(dryRun ? { dryRun: true } : {}), ...(requireDryRun ? { requireDryRun } : {}), targets };
    pipe.write(`${JSON.stringify({ id: runId, type: "hold.begin", hold })}\n`);
    const reply = await lines.next();
    if (reply === null) throw closedBeforeHeld();
    const begun = JSON.parse(reply);
    if (begun.status !== "held") throw holdError(begun.error?.code || "HOLD_REFUSED", begun.error?.message || "Revit did not hold the run.");
    return new HoldConnection({ pipe, lines, processId, runId, begun: begun.hold, resultReader });
  } catch (error) {
    pipe.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

class HoldConnection {
  constructor({ pipe, lines, processId, runId, begun, resultReader }) {
    Object.assign(this, { pipe, lines, processId, runId, begun, resultReader });
    this.sequence = 0;
    this.queue = Promise.resolve();
    this.closing = false;
    this.lost = false;
    this.listeners = [];
    this.ending = null;
    pipe.on("close", () => {
      if (this.closing) return;
      this.lost = true;
      for (const listener of this.listeners.splice(0)) listener();
    });
  }

  // Called once if the add-in ends the hold on its own (deadline, Stop, or Revit closing).
  onLost(listener) {
    if (this.lost) queueMicrotask(listener);
    else this.listeners.push(listener);
  }

  // One request at a time on the held connection; the reply is the add-in's response object.
  send(message) {
    const result = this.queue.then(async () => {
      if (this.lost) throw holdError("HOLD_LOST", "Revit is no longer held for this run.");
      const id = `${this.runId}:${++this.sequence}`;
      this.pipe.write(`${JSON.stringify({ ...message, id: message.type === "model.execute" ? message.id : id })}\n`);
      const line = await this.lines.next();
      if (line === null) throw holdError("HOLD_LOST", "Revit is no longer held for this run.");
      return JSON.parse(line);
    });
    this.queue = result.catch(() => {});
    return result;
  }

  // The server stops waiting for an add-in that does not answer (Revit's thread blocked inside a call, by a dialog
  // say): the connection closes, and the add-in ends the hold, rolling back, when its thread is free again.
  abandon() {
    this.abandoned = true;
    this.closing = true;
    this.pipe.destroy();
  }

  // Ends the hold, committing or rolling back, and returns the add-in's summary. After a loss it reads the
  // outcome the add-in kept. Repeated calls return the same summary. A succeeded dry run adds what the add-in
  // reads before its rollback: { dryRun: { actions, export } }.
  end(outcome, extra = {}) {
    this.ending ||= (async () => {
      if (!this.lost) {
        try {
          const reply = await this.send({ type: "hold.end", end: { ...extra, outcome } });
          this.closing = true;
          this.pipe.destroy();
          if (reply.hold) return reply.hold;
        } catch (error) {
          if (error.code !== "HOLD_LOST") throw error;
        }
      }
      if (this.abandoned) throw holdError("HOLD_ABANDONED", "Drive-It stopped waiting for Revit to end this hold.");
      this.closing = true;
      this.pipe.destroy();
      return this.resultReader(this.processId, this.runId);
    })();
    return this.ending;
  }
}
