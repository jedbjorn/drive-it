import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HistoryStore } from "./history.js";
import { DEV, installMode } from "./mode.js";
import { ScriptCatalog, validateArguments } from "./library.js";
import { executeBroker, isRevitStall, openHold, readDocuments, readSession } from "./session.js";
import { SettingsStore } from "./settings.js";
import { defaultDataDir } from "./store.js";
import { runWorker } from "./worker.js";
import { canonicalPath, WorkspacePolicy, WorkspaceStore } from "./workspace.js";
import { PIXEL_SIZE } from "./capture.js";

function hash(source) {
  return createHash("sha256").update(source).digest("hex");
}

// Spec #13 "The Call": a dry run exports at most this many views, named and created together.
export const DRY_RUN_VIEW_LIMIT = 4;
const VIEW_ID = /^[1-9][0-9]{0,18}$/;

function dryRunError(message) {
  const error = new Error(message);
  error.code = "INVALID_DRY_RUN";
  return error;
}

/** execute_script's dryRun as options: null for a real run (absent or false); true is a dry run with no images. */
export function dryRunOptions(value) {
  if (value === undefined || value === null || value === false) return null;
  if (value === true) return { views: [], createdViews: false, pixelSize: PIXEL_SIZE.default };
  if (typeof value !== "object" || Array.isArray(value)) throw dryRunError("dryRun takes true, false, or {views, createdViews, pixelSize}.");
  const views = (value.views ?? []).map(String);
  if (views.length > DRY_RUN_VIEW_LIMIT) throw dryRunError(`dryRun.views names ${views.length} views; a dry run exports at most ${DRY_RUN_VIEW_LIMIT}.`);
  const invalid = views.find(id => !VIEW_ID.test(id));
  if (invalid !== undefined) throw dryRunError(`dryRun.views holds ${JSON.stringify(invalid)}, which is not a Revit view id such as "312045".`);
  const pixelSize = value.pixelSize ?? PIXEL_SIZE.default;
  if (!Number.isInteger(pixelSize) || pixelSize < PIXEL_SIZE.min || pixelSize > PIXEL_SIZE.max) {
    throw dryRunError(`dryRun.pixelSize must be an integer from ${PIXEL_SIZE.min} through ${PIXEL_SIZE.max}.`);
  }
  return { views: [...new Set(views)], createdViews: value.createdViews === true, pixelSize };
}

/**
 * The call a run's fingerprint names, without its dry run options (spec #13 D12): a dry run and a real run of the
 * same code or saved revision, arguments, Revit process and target document are the same call. A real run's
 * fingerprint is its call.
 */
export function callOf(fingerprint) {
  const { dryRun, ...call } = JSON.parse(fingerprint);
  return JSON.stringify(call);
}

// Spec #13 "What Comes Back": fixed sentences for the model on every dry-run receipt.
export const DRY_RUN_NOTES = Object.freeze({
  rolledBack: "This was a dry run. Revit applied the script's changes, then every change was rolled back: nothing was kept and nothing was saved.",
  notRolledBack: "This was a dry run, but Revit could not roll back every change; the receipt's error names the documents that may have changed. Tell the user which ones before doing anything else.",
  failed: "This dry run failed; whatever it changed before failing was rolled back: nothing was kept and nothing was saved.",
  timedOut: "This dry run timed out; whatever it changed before timing out was rolled back: nothing was kept and nothing was saved.",
  stopped: "This dry run was stopped; whatever it changed before being stopped was rolled back: nothing was kept and nothing was saved.",
  // Drive-It stopped waiting for Revit to end the dry run's hold (HOLD_UNANSWERED_MESSAGES.rollback).
  rollbackUnconfirmed: "This dry run's rollback is not confirmed: Revit did not answer in time, so Drive-It stopped waiting. Revit rolls the dry run back once its thread is free, but nothing reported which documents it changed or that they were restored (changedDocuments is empty for that reason). Tell the user, and check the model before doing anything else.",
  idsUnconfirmed: "Until Revit answers again, elements and views this dry run created may still exist and elements it modified or deleted may not be restored yet; read them again once Revit answers.",
  ids: "Ids of elements and views this dry run created no longer exist: read them again after the real run. Elements it modified or deleted are in the model as they were, under the same ids.",
  realRun: "Running it for real is a second execution: call execute_script again with the same source or saved revision and the same arguments, without dryRun.",
  skippedFileWrites: "File writes were skipped and are listed in skippedFileWrites; a file the script wrote earlier in the dry run was not there to read. The real run writes them.",
  devFiles: "Dev Mode: only files.* writes were skipped. Plain Python file I/O (open, os, pathlib) is not intercepted in Dev Mode and ran for real.",
  released: document => `Drive-It released your borrowed elements in ${document} after the dry run (Relinquish, elements only), so the preview leaves nothing locked against colleagues. Revit cannot release single elements, so this includes unmodified elements you had borrowed before the dry run; elements you changed and have not synchronized stay yours.`,
  notReleased: document => `Drive-It could not release the elements this dry run borrowed in ${document}; colleagues cannot edit them until you use Relinquish All Mine or Synchronize with Central in Revit.`,
});

// A dry-run receipt's first note, by outcome. Only a succeeded dry run applied the script's changes in
// full; one that failed may have changed nothing, so it says what happened instead.
export function dryRunOpening(receipt) {
  if (!receipt.rolledBack && receipt.error?.requestedEnd) return DRY_RUN_NOTES.rollbackUnconfirmed;
  if (!receipt.rolledBack) return DRY_RUN_NOTES.notRolledBack;
  if (receipt.status === "succeeded") return DRY_RUN_NOTES.rolledBack;
  if (receipt.error?.code === "stopped_by_user") return DRY_RUN_NOTES.stopped;
  if (receipt.status === "timed_out") return DRY_RUN_NOTES.timedOut;
  return DRY_RUN_NOTES.failed;
}

// Spec #13 "Require Dry Run": what each refusal tells the agent to do next.
export const REQUIRE_DRY_RUN_MESSAGES = Object.freeze({
  // The add-in's wording (RequireDryRunRules.NotAllowedMessage), for the save-as the server refuses before Revit.
  notAllowed: (what, reason) => `${what} is not allowed while Require dry run is on: ${reason}, and Drive-It leaves that to the person. Do not retry it. Tell the user which documents have unsaved changes and ask them to save in Revit, or to turn Require dry run off in the Drive-It window's Settings if they want you to save.`,
  fileWrite: what => `Require dry run is on and this run was not rehearsed, so ${what} is refused: nothing was written. Dry-run the same call first (execute_script with dryRun: true), compare the result with the request, then run the same call again without dryRun.`,
});

// Spec #28 "The Call": targets names 1 to 50 open documents by uniqueId.
export const MAX_TARGETS = 50;

// How long past the run's deadline the server waits for Revit to end a hold. The add-in checks its own deadline only
// between Revit calls, on Revit's thread; a call stuck behind a modal Revit dialog never gets there, so without this
// bound the run, and its tool call, would never return. The margin leaves room for a legitimate commit or rollback.
export const HOLD_END_MARGIN_MS = 30000;
// The receipt's error when the hold did not end in time, by the end the server had asked for; isRevitStall
// (session.js) matches their opening words. A commit Revit was still finalizing may land after the server stops
// waiting, so that case claims nothing; a rollback is what the add-in does once its thread is free, unconfirmed.
export const HOLD_UNANSWERED_MESSAGES = Object.freeze({
  commit: "Revit did not answer within the run's time limit, so whether it kept this run's changes is unknown. Drive-It had asked Revit to keep them and stopped waiting; Revit may have kept them. Check the model before repeating any change.",
  rollback: "Revit did not answer within the run's time limit, so this run's rollback is expected but not confirmed. Drive-It stopped waiting and closed its connection; Revit rolls back the run's changes since its last save once its thread is free. Check the model before repeating a change.",
});

function invalidArguments(message) {
  const error = new Error(message);
  error.code = "invalid_arguments";
  return error;
}

/** execute_script's targets, checked before anything runs: null when the call names none. */
export function targetIds(input) {
  if (input.targets === undefined || input.targets === null) return null;
  if (input.document !== undefined && input.document !== null) throw invalidArguments("Give targets or document, not both: document is the one-target form of targets.");
  const ids = input.targets;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_TARGETS || ids.some(id => typeof id !== "string" || id.length === 0)) {
    throw invalidArguments(`targets takes 1 to ${MAX_TARGETS} uniqueIds from get_revit_session's openDocuments.`);
  }
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate !== undefined) throw invalidArguments(`targets names ${duplicate} twice; name each document once.`);
  return ids;
}

function documentWithKind(document) {
  if (!document) return null;
  const extension = document.path ? path.extname(document.path).toLowerCase() : "";
  return { ...document, kind: document.kind || (extension === ".rfa" ? "rfa" : extension === ".rvt" ? "rvt" : "unknown") };
}

function append(target, values) {
  if (Array.isArray(values)) target.push(...values);
}

// Receipt lists that hold Revit effects; inside a hold they are provisional until a save of their document,
// or the run's commit, keeps them.
const PROVISIONAL = ["changes", "affectedElements", "createdViews", "transactions"];

// Bridge members that only read the file a path names; a path given to any other member is recorded as a write.
const BRIDGE_READS = new Set(["LoadFamily", "LoadFamilySymbol"]);
// Document members that save to a path (Guardrails.CommitPoints): with Require dry run on, never the agent's, in any run.
const BRIDGE_SAVES = new Set(["SaveAs", "SaveAsCloud"]);

// A string argument that is an absolute file path is canonicalized, and a write to it is skipped in a dry run.
function isAbsoluteFilePath(value) {
  return typeof value === "string" && !/[\r\n]/.test(value)
    && path.isAbsolute(value) && /[^\\/]/.test(value);
}

function bridgePaths(value, found = []) {
  if (isAbsoluteFilePath(value)) found.push(value);
  else if (Array.isArray(value)) for (const item of value) bridgePaths(item, found);
  return found;
}

// Replaces each checked path with its canonical form, so Revit gets the path the receipt names.
function withCanonicalPaths(value, canonical) {
  if (isAbsoluteFilePath(value)) return canonical.get(value);
  return Array.isArray(value) ? value.map(item => withCanonicalPaths(item, canonical)) : value;
}

// The bridge response for a hold that could not open. Revit not acknowledging hold.begin in the run's time is a stall
// (decision #110): its RUN_TIMEOUT keeps its own words, which isRevitStall matches, and times the run out.
function holdFailure(error, run) {
  if (error.code === "RUN_TIMEOUT") return { status: "timed_out", error: { code: error.code, message: error.message } };
  return { status: "failed", error: { code: error.code || "HOLD_FAILED", message: `Revit could not be held for ${run}: ${error.message}` } };
}

function transactionLine(transaction) {
  const { added, changed, deleted } = transaction.totals;
  return `${transaction.name} in ${transaction.document}: ${added} added, ${changed} changed, ${deleted} deleted.`;
}

export class Runtime {
  constructor({ dataDir = defaultDataDir(), pythonPath, brokerExecutor = executeBroker, holdOpener = openHold, sessionReader = readSession, documentReader = readDocuments, workerRunner = runWorker, scriptResolver, scripts, modeResolver = installMode, references = null, holdEndMarginMs = HOLD_END_MARGIN_MS } = {}) {
    this.workspace = new WorkspaceStore(dataDir);
    this.history = new HistoryStore(dataDir);
    this.settings = new SettingsStore(dataDir);
    this.modeResolver = modeResolver;
    this.policy = new WorkspacePolicy();
    this.pythonPath = pythonPath;
    this.brokerExecutor = brokerExecutor;
    this.holdOpener = holdOpener;
    this.sessionReader = sessionReader;
    this.documentReader = documentReader;
    this.workerRunner = workerRunner;
    this.holdEndMarginMs = holdEndMarginMs;
    // Spec #13 D12: one file per dry run a real run has taken, created exclusively, so one dry run allows one real run.
    this.rehearsals = path.join(dataDir, "rehearsals");
    this.scripts = scripts || new ScriptCatalog({ workspace: this.workspace, history: this.history });
    this.scriptResolver = scriptResolver || ((reference, root) => this.scripts.resolve(reference, root));
    // Where a dry run's images are published (capture.js ReferenceImages); the MCP server sets it.
    this.references = references;
    this.inFlight = new Map();
  }

  async execute(input) {
    const request = { ...input, idempotencyKey: input.idempotencyKey || randomUUID() };
    if (this.inFlight.has(request.idempotencyKey)) return this.inFlight.get(request.idempotencyKey);
    const promise = this.executeInternal(request).finally(() => this.inFlight.delete(request.idempotencyKey));
    this.inFlight.set(request.idempotencyKey, promise);
    return promise;
  }

  async executeInternal(input) {
    const hasSource = typeof input.source === "string";
    const hasScript = input.script !== undefined;
    if (hasSource === hasScript) {
      const error = new Error("Provide exactly one of inline source or a saved script reference.");
      error.code = "AMBIGUOUS_SCRIPT";
      throw error;
    }

    const idempotencyKey = input.idempotencyKey || randomUUID();
    const dryRun = dryRunOptions(input.dryRun);
    const targets = targetIds(input);
    // Saved references fingerprint the request as made, so a completed run replays even
    // after its revision is retired or "latest" moves on. A dry run adds its options, so its key never
    // answers a real run, or the reverse; a real run's fingerprint is the call alone (callOf).
    const call = {
      codeHash: hasSource ? hash(input.source) : null,
      script: hasScript ? { scriptId: input.script.scriptId, revision: input.script.revision } : null,
      arguments: input.arguments || {},
      processId: input.processId,
      document: input.document || null,
      // Spec #28: only when given, so a call without targets keeps the fingerprint it had before (stored keys replay).
      ...(targets ? { targets } : {}),
    };
    const fingerprint = JSON.stringify(dryRun ? { ...call, dryRun } : call);
    const previous = await this.history.findIdempotent(idempotencyKey);
    if (previous && previous.fingerprint !== fingerprint) {
      const error = new Error("The idempotency key was already used for a different request.");
      error.code = "IDEMPOTENCY_CONFLICT";
      throw error;
    }
    // A pending receipt (stored before decision #107) runs again under its key; any other replays.
    if (previous && previous.status !== "pending") return previous;
    // The Script time limit bounds the run: every use of input.timeoutMs below sees the resolved value.
    input = { ...input, timeoutMs: await this.settings.runTimeoutMs(input.timeoutMs) };

    let source = input.source;
    let savedScript = null;
    let args = input.arguments || {};
    let workspaceRoot = null;
    if (hasScript) {
      // Resolve against the same root snapshot the run will use for every authorization.
      workspaceRoot = await this.workspace.getRoot();
      const resolved = await this.scriptResolver(input.script, workspaceRoot);
      source = resolved.source;
      if (resolved.inputSchema) args = validateArguments(resolved, args);
      savedScript = {
        scriptId: resolved.scriptId,
        revision: resolved.revision,
        codeHash: hash(source),
        state: resolved.state,
        requested: input.script.revision,
      };
    }
    const codeHash = hash(source);

    const runId = previous?.runId || randomUUID();
    const startedAt = new Date().toISOString();
    const receipt = {
      runId,
      displayName: input.displayName ?? null,
      idempotencyKey,
      fingerprint,
      codeHash,
      savedScript,
      // From the install's resolver only; the request has no say (spec #10 "Mode Selection").
      mode: await this.modeResolver(),
      dryRun: Boolean(dryRun),
      status: "failed",
      session: null,
      document: documentWithKind(input.document),
      // Spec #28: the documents this run may change, as revit.targets gives them; [] when the call named none.
      targets: [],
      workspaceRoot: null,
      arguments: args,
      changes: [],
      affectedFiles: [],
      affectedElements: [],
      createdViews: [],
      checks: [],
      held: null,
      result: null,
      logs: "",
      error: null,
      startedAt,
      completedAt: null,
    };
    const context = {
      changes: receipt.changes,
      affectedFiles: receipt.affectedFiles,
      affectedElements: receipt.affectedElements,
      createdViews: receipt.createdViews,
      checks: receipt.checks,
      runId,
      processId: input.processId,
      receipt,
      timeoutMs: input.timeoutMs || 30000,
      deadline: Date.now() + (input.timeoutMs || 30000),
      stop: new AbortController(),
      holdPromise: null,
      hold: null,
      heldAt: null,
      heldCalls: 0,
      uncommitted: null,
      dryRun,
      skippedFileWrites: [],
      targets: [],
      // Spec #33: Revit dialogs the add-in met while serving this run (Auto-dismiss Revit dialogs), in order.
      dialogs: [],
    };
    let temporary;

    try {
      receipt.workspaceRoot = workspaceRoot || await this.workspace.getRoot();
      // While another run holds Revit the pipe is busy; this run waits for it, within its own time.
      receipt.session = await this.sessionReader(input.processId, { connectWaitMs: Math.max(0, context.deadline - Date.now()) });
      // Spec #28 "The Call": every target is resolved with the add-in before a line of the script runs, and before a
      // rehearsal is taken, so a run that cannot start does not use up its dry run.
      context.targets = receipt.targets = await this.resolveTargets(targets, input.document, context);
      if (receipt.targets.length && !input.document) receipt.document = documentWithKind(receipt.targets[0]);
      // Spec #13 "Require Dry Run": read as the run starts. A real run under it is rehearsed when it takes an unused
      // dry run of the same call; the worker and the add-in are told, and refuse what an unrehearsed run may not do.
      // A rehearsed run may change only the documents its dry run changed, and those it creates itself (D8, D12): the
      // add-in checks each document at its first transaction, so a call that names no document is bound to the
      // document it actually reaches, not to whichever one was active when the dry run ran.
      if (!dryRun && await this.settings.requireDryRun()) {
        const rehearsal = await this.takeRehearsal(fingerprint, receipt, previous);
        receipt.rehearsedBy = rehearsal?.runId ?? null;
        context.requireDryRun = rehearsal ? { rehearsed: true, documents: rehearsal.changedDocuments } : { rehearsed: false };
      }
      temporary = await mkdtemp(path.join(tmpdir(), "drive-it-"));
      const workerReceipt = await this.workerRunner({
        source,
        args,
        processId: input.processId,
        // The first target is the script's current document.
        document: input.document || (context.targets[0] ? { path: context.targets[0].path, uniqueId: context.targets[0].uniqueId } : null),
        targets: context.targets,
        runId,
        mode: receipt.mode,
        dryRun: Boolean(dryRun),
        requireDryRun: context.requireDryRun,
        pythonPath: this.pythonPath,
        cwd: temporary,
        timeoutMs: input.timeoutMs || 30000,
        signal: context.stop.signal,
        onRequest: (method, params) => this.handleWorkerRequest(method, params, Object.assign(context, {
          workspaceRoot: receipt.workspaceRoot,
        })),
      });
      Object.assign(receipt, {
        status: workerReceipt.status,
        result: workerReceipt.result ?? null,
        logs: workerReceipt.logs || "",
        error: workerReceipt.error || null,
      });
      // A dry run never reads partially_applied: nothing it did is kept.
      if (receipt.status === "failed" && receipt.changes.length > 0 && !dryRun) {
        receipt.status = "partially_applied";
      }
    } catch (error) {
      receipt.status = error.code === "RUN_TIMEOUT" ? "timed_out" : "failed";
      receipt.error = { code: error.code || "EXECUTION_FAILED", message: error.message };
    } finally {
      // In Dev Mode a process the script left running may still use the run's folder (on Windows its
      // working directory cannot be removed); the folder stays rather than costing the run its receipt.
      if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(error => {
        if (receipt.mode !== DEV) throw error;
      });
    }
    // A succeeded dry run that never reached Revit still exports the views it named, as the model stands.
    if (dryRun && receipt.status === "succeeded" && !context.holdPromise && (dryRun.views.length > 0 || dryRun.createdViews)) {
      await this.ensureHold(context).catch(() => {});
    }
    if (context.holdPromise) await this.endHold(receipt, context);
    if (context.dialogs.length) receipt.dialogs = context.dialogs;
    if (dryRun) this.completeDryRun(receipt, context);
    else receipt.rehearsedBy ??= null;

    receipt.completedAt = new Date().toISOString();
    await this.history.save(receipt);
    return receipt;
  }

  /**
   * Spec #28 "The Call": the call's targets (or its document, the one-target form) as the add-in resolves them, each
   * {uniqueId, title, path, kind}; [] when the call names none, or its document is a path no open document has. A
   * target that is not open, or matches two documents, fails the run before the script starts.
   */
  async resolveTargets(ids, document, context) {
    const named = ids ?? (document?.uniqueId || document?.path ? null : []);
    if (named?.length === 0) return [];
    const request = ids ? { targets: ids } : {
      document: { path: document.path ? await canonicalPath(document.path) : null, uniqueId: document.uniqueId || null },
    };
    let response;
    try {
      response = await this.documentReader(context.processId, {
        ...request,
        deadline: context.deadline,
        connectWaitMs: Math.max(0, context.deadline - Date.now()),
      });
    } catch (error) {
      if (Date.now() < context.deadline) throw error;
      response = { status: "busy" };
    }
    append(context.dialogs, response.dialogs);
    if (response.status === "busy") {
      const error = new Error(`Revit did not answer within the run's time limit, so its targets could not be checked and no line of the script ran.`);
      error.code = "RUN_TIMEOUT";
      throw error;
    }
    if (response.status !== "succeeded") {
      const error = new Error(response.error?.message || "Revit did not resolve this run's targets.");
      error.code = response.error?.code || "stale_document_identity";
      throw error;
    }
    return (response.targets ?? []).map(target => ({ uniqueId: target.uniqueId, title: target.title, path: target.path ?? null, kind: target.kind }));
  }

  /**
   * Spec #13 D12: the dry run that rehearses this real run, or null. It has the same call (fingerprint without its dry
   * run options), ran in the same Revit process, succeeded, was rolled back, and no other real run has taken it. A
   * run that ended pending keeps its dry run when retried under the same idempotency key. No timer. Returns the dry
   * run's id and the documents it changed; a dry run recorded before changedDocuments existed rehearses nothing.
   */
  async takeRehearsal(fingerprint, receipt, previous) {
    if (previous?.rehearsedBy) {
      const kept = await this.history.get(previous.rehearsedBy).catch(() => null);
      return { runId: previous.rehearsedBy, changedDocuments: kept?.changedDocuments ?? [] };
    }
    const candidates = (await this.history.list()).filter(run => run.dryRun === true && run.status === "succeeded"
      && run.rolledBack === true && callOf(run.fingerprint) === fingerprint
      && run.session?.processId === receipt.session?.processId && Array.isArray(run.changedDocuments));
    await mkdir(this.rehearsals, { recursive: true });
    for (const dry of candidates) {
      try {
        await writeFile(path.join(this.rehearsals, `${dry.runId}.json`), `${JSON.stringify({ dryRun: dry.runId, runId: receipt.runId, takenAt: new Date().toISOString() })}\n`, { flag: "wx" });
        return { runId: dry.runId, changedDocuments: dry.changedDocuments };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    return null;
  }

  async handleWorkerRequest(method, params, context) {
    if (method === "effect.record") {
      const effect = { operation: params.operation, paths: params.paths };
      context.affectedFiles.push(effect);
      if (!params.operation.startsWith("read_")) context.changes.push(effect);
      return { recorded: true };
    }
    if (method === "check.record") {
      context.checks.push({ name: params.name, passed: params.passed, observed: params.observed });
      return { recorded: true };
    }
    if (method === "workspace.authorize") {
      return this.policy.authorize([{ operation: params.operation, paths: params.paths }], context.workspaceRoot);
    }
    if (method === "file.skip") return this.skipFileWrite(params, context);
    if (method === "bridge.call") return this.bridgeCall(params, context);
    if (method !== "broker.execute") throw new Error(`Unknown worker request: ${method}`);

    const operations = [];
    for (const operation of params.operations) {
      const args = { ...operation.arguments };
      for (const key of ["path", "destinationPath", "templatePath"]) {
        if (typeof args[key] === "string") args[key] = await canonicalPath(args[key]);
      }
      operations.push({ type: operation.type, arguments: args });
    }
    const documentPath = params.document?.path ? await canonicalPath(params.document.path) : null;
    const envelope = {
      id: context.runId,
      type: "model.execute",
      document: { path: documentPath, uniqueId: params.document?.uniqueId || null },
      workspaceRoot: context.workspaceRoot,
      operations,
      // Only with the setting on: an add-in from before it refuses the member, so the run fails closed.
      ...(context.requireDryRun ? { requireDryRun: context.requireDryRun } : {}),
      // Spec #28: always sent, empty when the call named none; the add-in refuses a change to any other open document.
      targets: context.targets.map(target => target.uniqueId),
    };
    // A dry run holds Revit from its first request, built-in or bridge, so every change it makes is rolled back.
    if (context.dryRun && !context.hold) {
      try {
        await this.ensureHold(context);
      } catch (error) {
        return holdFailure(error, "this dry run");
      }
    }
    // Once a run holds Revit, its built-in operations go through the hold and join its transaction groups.
    const execute = message => context.hold
      ? context.hold.send(message)
      : this.brokerExecutor(context.processId, message, {
        timeoutMs: context.timeoutMs,
        connectWaitMs: Math.max(0, context.deadline - Date.now()),
      });
    let response = await execute(envelope);
    this.observeBroker(response, context);
    if (response.commitPoints !== undefined || response.effectDocuments !== undefined) {
      response = { ...response };
      delete response.commitPoints;
      delete response.effectDocuments;
    }
    return response;
  }

  // Spec #13 D4: a dry run's file write is skipped and listed.
  async skipFileWrite(params, context) {
    if (!context.dryRun) throw new Error("Only a dry run skips file writes.");
    for (const target of params.paths) {
      const canonical = await canonicalPath(target);
      context.skippedFileWrites.push({ operation: params.operation, path: canonical });
    }
    return { skipped: true };
  }

  async bridgeCall(params, context) {
    if (params.op === "describe") return this.describe(params, context);
    const call = { ...params };
    if (call.document && typeof call.document === "object" && !("$h" in call.document)) {
      call.document = {
        path: call.document.path ? await canonicalPath(call.document.path) : null,
        uniqueId: call.document.uniqueId || null,
      };
    }
    // Checked before Revit is held.
    const paths = [...bridgePaths(call.args), ...bridgePaths(call.value)];
    if (paths.length) {
      const operation = BRIDGE_READS.has(call.member) ? "read_file" : "write_file";
      // Spec #13 D4: a dry run never lets a bridge call write a file (an export, say). The paths are listed as
      // skipped writes, and the call is refused before it reaches Revit.
      if (context.dryRun && operation === "write_file") {
        await this.skipFileWrite({ operation, paths }, context);
        return {
          status: "failed",
          error: {
            code: "not_allowed_in_dry_run",
            message: `${call.member} would write ${paths.join(", ")}, and a dry run writes no files, so it is not allowed in a dry run. The paths are listed in skippedFileWrites; the real run writes them.`,
          },
        };
      }
      // Spec #13 D13: with Require dry run on, a save-as is not allowed in any run, rehearsed or not; the add-in
      // refuses a direct Save and Close the same way. Refused here, so the rehearsal rule below does not answer first.
      if (context.requireDryRun && BRIDGE_SAVES.has(call.member)) {
        return {
          status: "failed",
          error: { code: "not_allowed_while_dry_run_required", message: REQUIRE_DRY_RUN_MESSAGES.notAllowed(`Document.${call.member}`, `it would write ${paths.join(", ")}, a lasting effect a rollback cannot undo`) },
        };
      }
      // Spec #13 D11: with Require dry run on, a file write needs a rehearsal like a model change.
      if (context.requireDryRun?.rehearsed === false && operation === "write_file") {
        return {
          status: "failed",
          error: { code: "dry_run_required", message: REQUIRE_DRY_RUN_MESSAGES.fileWrite(`${call.member}, which would write ${paths.join(", ")},`) },
        };
      }
      const canonicalized = await this.policy.authorize([{ operation, paths }], context.workspaceRoot);
      const canonical = new Map(paths.map((original, index) => [original, canonicalized.requests[0].paths[index]]));
      if (call.args) call.args = withCanonicalPaths(call.args, canonical);
      if ("value" in call) call.value = withCanonicalPaths(call.value, canonical);
    }
    let hold;
    try {
      hold = await this.ensureHold(context);
    } catch (error) {
      return holdFailure(error, "this run");
    }
    context.heldCalls += 1;
    const response = await hold.send({ type: "bridge.call", call });
    if (call.op !== "tx.commit" || response.status !== "succeeded" || !response.value) return response;
    // A committed revit.transaction: one changes line, its added and changed ids, and the transaction itself.
    const { documentKey, ...transaction } = response.value;
    const affectedElements = [...transaction.added, ...transaction.changed];
    this.observeBroker({
      changes: [transactionLine(transaction)],
      affectedElements,
      transactions: [transaction],
      effectDocuments: [{ document: documentKey, changes: 1, affectedElements: affectedElements.length, transactions: 1 }],
    }, context);
    return { ...response, value: null };
  }

  // revit.describe reads the running Revit's API without holding it: through the run's hold if it has one,
  // otherwise as its own request, which the add-in answers without Revit's thread.
  async describe(params, context) {
    const call = { op: "describe", type: params.type };
    if (context.hold) return context.hold.send({ type: "bridge.call", call });
    return this.brokerExecutor(context.processId, { id: context.runId, type: "api.describe", describe: { type: params.type } }, {
      timeoutMs: context.timeoutMs,
      connectWaitMs: Math.max(0, context.deadline - Date.now()),
    });
  }

  // The hold starts at the run's first bridge call and is bounded by the time the run has left.
  ensureHold(context) {
    context.holdPromise ||= (async () => {
      const timeLimitMs = Math.max(1, Math.floor(context.deadline - Date.now()));
      const hold = await this.holdOpener(context.processId, {
        runId: context.runId,
        displayName: context.receipt.displayName,
        timeLimitMs,
        dryRun: Boolean(context.dryRun),
        requireDryRun: context.requireDryRun,
        targets: context.targets.map(target => target.uniqueId),
      });
      context.hold = hold;
      context.heldAt = Date.now();
      context.uncommitted = [];
      context.transactions = context.receipt.transactions = [];
      hold.onLost(() => this.holdLost(context));
      return hold;
    })();
    return context.holdPromise;
  }

  // The add-in ended the hold on its own (deadline, Stop, Revit closing): the run is over.
  async holdLost(context) {
    let summary = null;
    try {
      summary = await context.hold.end("rollback");
    } catch {
      // Revit is gone; the run still ends.
    }
    const error = summary?.outcome === "stopped_by_user"
      ? new Error("Stopped from the Drive-It window. Every change this run made after its last save was rolled back.")
      : summary?.outcome === "timed_out"
        ? new Error(`Script exceeded ${context.timeoutMs} ms and was stopped.`)
        : new Error("Revit ended the hold before the run finished; its changes after the last save were rolled back.");
    error.code = summary?.outcome === "stopped_by_user" ? "stopped_by_user" : summary?.outcome === "timed_out" ? "RUN_TIMEOUT" : "HOLD_LOST";
    context.stop.abort(error);
  }

  // Commits a held run that succeeded, otherwise restores it, and reports the hold on the receipt.
  async endHold(receipt, context) {
    let hold;
    try {
      hold = await context.holdPromise;
    } catch (error) {
      // Revit never acknowledged hold.begin in the run's time. The worker's own timeout may have stopped the script
      // first; the stall is still why the run ended, so the receipt says so (with the worker's error as its cause).
      if (isRevitStall(error) && !isRevitStall(receipt.error)) {
        receipt.status = "timed_out";
        receipt.error = { code: error.code, message: error.message, ...(receipt.error ? { cause: receipt.error } : {}) };
      }
      return;
    }
    let summary = null;
    const dry = context.dryRun;
    // A dry run always ends in a rollback. One that succeeded first has the add-in export its views and read its
    // actions with the groups still open (spec #13 "How It Works").
    const evidence = dry && receipt.status === "succeeded";
    const slots = evidence ? await this.stageDryRunImages(context) : [];
    try {
      summary = await this.endWithin(hold, context, dry || receipt.status !== "succeeded" ? "rollback" : "commit", evidence ? {
        dryRun: {
          actions: true,
          export: slots.length ? { ...this.exportRequest(context.dryRun), targets: slots.map(slot => slot.target) } : null,
        },
      } : undefined);
    } catch {
      // Revit is gone, or did not answer in time (context.unanswered); what it kept is unknown.
    }
    receipt.held = { ms: summary?.ms ?? Date.now() - context.heldAt, calls: summary?.calls ?? context.heldCalls };
    receipt.warnings = summary?.warnings ?? [];
    append(context.dialogs, summary?.dialogs);

    const failedDocuments = (summary?.documents || []).filter(document => document.state.endsWith("_failed"));
    if (dry) {
      await this.endDryRun(receipt, context, summary, failedDocuments, evidence ? slots : null);
      return;
    }
    if (context.unanswered?.requestedEnd === "commit") {
      // Revit may have kept the run's changes: they stay on the receipt, under an error that calls the outcome unknown.
      this.holdEndedEarly(receipt, context, summary);
    } else if (summary?.outcome !== "committed") {
      for (const key of PROVISIONAL) {
        for (const entry of context.uncommitted.filter(item => item.key === key).sort((left, right) => right.position - left.position)) {
          context[key].splice(entry.position, 1);
        }
      }
      if (receipt.status === "succeeded" || !summary) this.holdEndedEarly(receipt, context, summary);
      // Effects the rollback removed no longer make the run partial; nothing else changes the status rule.
      if (receipt.status === "partially_applied" && receipt.changes.length === 0) {
        receipt.status = "failed";
      }
    }
    if (failedDocuments.length) this.documentsFailed(receipt, failedDocuments);
  }

  // hold.end, bounded by the run's deadline plus a margin. Past it the server stops waiting: it closes the held
  // connection and the run ends with the RUN_TIMEOUT the dialog hint covers (decision #110). Revit's thread may be
  // blocked inside a call (a modal dialog), where the add-in cannot reach its own deadline check, and hold.end queues
  // behind that call; then the add-in rolls back once its thread is free. Or Revit may still be finalizing a commit,
  // which can land after the server gave up: context.unanswered.requestedEnd says which end was asked for.
  endWithin(hold, context, outcome, extra) {
    const ending = hold.end(outcome, extra);
    let timer;
    const bound = new Promise((_, reject) => {
      timer = setTimeout(() => {
        context.unanswered = Object.assign(new Error(HOLD_UNANSWERED_MESSAGES[outcome]), { code: "RUN_TIMEOUT", requestedEnd: outcome });
        hold.abandon?.();
        reject(context.unanswered);
      }, Math.max(0, context.deadline - Date.now()) + this.holdEndMarginMs);
    });
    // The end may still settle after the bound; it has no one left to tell.
    ending.catch(() => {});
    return Promise.race([ending, bound]).finally(() => clearTimeout(timer));
  }

  // A run that succeeded, but whose hold the add-in ended on its own (Stop, deadline), or Revit is gone.
  // When Revit did not answer the end in time, the run timed out whatever the script did; its earlier error is the cause.
  holdEndedEarly(receipt, context, summary) {
    const { unanswered } = context;
    if (unanswered) {
      receipt.status = "timed_out";
      if (receipt.error?.message !== unanswered.message) {
        receipt.error = {
          code: "RUN_TIMEOUT", message: unanswered.message, requestedEnd: unanswered.requestedEnd,
          ...(receipt.error ? { cause: receipt.error } : {}),
        };
      }
      return;
    }
    const code = summary?.outcome === "stopped_by_user" ? "stopped_by_user" : summary?.outcome === "timed_out" ? "RUN_TIMEOUT" : "HOLD_LOST";
    receipt.status = code === "RUN_TIMEOUT" ? "timed_out" : "failed";
    receipt.error = {
      code,
      message: code === "stopped_by_user" ? "Stopped from the Drive-It window; the run's changes were rolled back."
        : code === "RUN_TIMEOUT" ? `Script exceeded ${context.timeoutMs} ms and was stopped.`
          : "Revit's hold ended before the run did; what Revit kept is unknown.",
    };
  }

  documentsFailed(receipt, failedDocuments) {
    const rollback = failedDocuments.some(document => document.state === "rollback_failed");
    receipt.status = receipt.status === "succeeded" ? "failed" : receipt.status;
    receipt.error = {
      code: rollback ? "rollback_failed" : "commit_failed",
      message: rollback
        ? `Revit could not roll back this run's changes to ${failedDocuments.map(document => document.title).join(", ")}; those models may have changed.`
        : `Revit could not keep this run's changes to ${failedDocuments.map(document => document.title).join(", ")}.`,
      documents: failedDocuments,
      cause: receipt.error,
    };
  }

  // The add-in's export request: the named views, then (with createdViews) views the script created, at most 4.
  exportRequest(dryRun) {
    return { views: dryRun.views, createdViews: dryRun.createdViews, pixelSize: dryRun.pixelSize };
  }

  // One empty staging directory per image the add-in may export: each named view, or the limit with createdViews.
  async stageDryRunImages(context) {
    const { views, createdViews } = context.dryRun;
    const count = createdViews ? DRY_RUN_VIEW_LIMIT : views.length;
    if (count === 0 || !this.references) return [];
    try {
      return await this.references.stageExports(count);
    } catch (error) {
      context.imageError = { code: error.code || "ARTIFACT_WRITE_FAILED", message: error.message };
      return [];
    }
  }

  // Spec #13: the receipt keeps what would have happened; the hold's outcome decides rolledBack and the status.
  // slots is null when the script did not succeed: then no view was exported.
  async endDryRun(receipt, context, summary, failedDocuments, slots) {
    context.rolledBack = Boolean(summary) && failedDocuments.length === 0
      && (summary.documents || []).every(document => document.state === "rolled_back");
    if ((receipt.status === "succeeded" && summary?.outcome !== "rolled_back") || context.unanswered) this.holdEndedEarly(receipt, context, summary);
    if (failedDocuments.length) this.documentsFailed(receipt, failedDocuments);
    // Keep the broker's open-instance identity for the rehearsal guard, even when there is no filesystem path.
    receipt.changedDocuments = (summary?.documents || []).map(document => ({
      title: document.title, path: document.path ?? null, ...(document.uniqueId ? { uniqueId: document.uniqueId } : {}),
    }));
    if (receipt.status === "succeeded") receipt.actions = summary?.actions ?? [];
    if (summary?.worksharing?.length) receipt.worksharing = summary.worksharing;
    receipt.images = slots ? await this.publishDryRunImages(receipt, context, summary?.images ?? [], slots) : [];
  }

  async publishDryRunImages(receipt, context, exported, slots) {
    const images = [];
    try {
      for (const image of exported) {
        const entry = { viewId: image.viewId ?? null, name: image.viewName ?? null, type: image.viewType ?? null, document: image.document?.title ?? null };
        const slot = slots.find(candidate => candidate.target === image.targetPath);
        if (image.error || !slot) {
          images.push({ ...entry, error: String(image.error?.code || "export_failed").toUpperCase(), message: image.error?.message || "Revit did not export the view." });
          continue;
        }
        try {
          const published = await this.references.publishExport(slot, {
            pixelSize: context.dryRun.pixelSize,
            purpose: `Dry run: ${receipt.displayName ?? receipt.runId}`,
            runId: receipt.runId,
            revit: { processId: context.processId, version: receipt.session?.version ?? null, build: receipt.session?.build ?? null },
            document: image.document,
            view: { id: image.viewId, uniqueId: image.viewUniqueId, name: image.viewName, type: image.viewType },
            fitDirection: image.fitDirection,
          });
          images.push({ ...entry, pixelSize: context.dryRun.pixelSize, width: published.metadata.image.width, height: published.metadata.image.height, path: published.absolutePath, sidecarPath: published.sidecarPath });
        } catch (error) {
          images.push({ ...entry, error: error.code || "ARTIFACT_WRITE_FAILED", message: error.message });
        }
      }
    } finally {
      if (slots.length) this.references.discardExports(slots);
    }
    // Named views the add-in did not report (Revit gone, or no staging) still get an entry each.
    for (const viewId of context.dryRun.views) {
      if (images.some(image => image.viewId === viewId)) continue;
      const reason = context.imageError ?? (this.references
        ? { code: "EXPORT_FAILED", message: "Revit did not export this view." }
        : { code: "IMAGES_UNAVAILABLE", message: "This server has no reference-image folder, so no view was exported." });
      images.push({ viewId, name: null, type: null, document: null, error: reason.code, message: reason.message });
    }
    return images;
  }

  // The dry-run fields every dry-run receipt carries, held or not (spec #13 "What Comes Back").
  completeDryRun(receipt, context) {
    // A dry run that never reached Revit changed nothing there.
    receipt.rolledBack = context.rolledBack ?? true;
    receipt.changedDocuments ??= [];
    receipt.warnings ??= [];
    receipt.images ??= [];
    receipt.skippedFileWrites = context.skippedFileWrites;
    if (receipt.status === "succeeded") receipt.actions ??= [];
    const notes = [dryRunOpening(receipt), context.unanswered ? DRY_RUN_NOTES.idsUnconfirmed : DRY_RUN_NOTES.ids, DRY_RUN_NOTES.realRun];
    if (receipt.skippedFileWrites.length) notes.push(DRY_RUN_NOTES.skippedFileWrites);
    if (receipt.mode === DEV) notes.push(DRY_RUN_NOTES.devFiles);
    for (const entry of receipt.worksharing ?? []) {
      notes.push(entry.released ? DRY_RUN_NOTES.released(entry.document) : DRY_RUN_NOTES.notReleased(entry.document));
    }
    receipt.notes = notes;
  }

  observeBroker(response, context) {
    // In a hold, Revit effects stay provisional until a save keeps them; a rollback removes them again.
    // A save (or close) keeps what the run did to that document only: its earlier effects, and this
    // response's effects in that document up to the save. Other documents' effects stay provisional.
    if (context.uncommitted) {
      const points = response.commitPoints || [];
      const marks = response.effectDocuments || [];
      const documentOf = (key, index) => marks.find(mark => (mark[key] ?? 0) > index)?.document ?? null;
      context.uncommitted = context.uncommitted.filter(entry => !points.some(point => point.document === entry.document));
      for (const key of PROVISIONAL) {
        const values = Array.isArray(response[key]) ? response[key] : [];
        for (let index = 0; index < values.length; index += 1) {
          const document = documentOf(key, index);
          if (document !== null && points.some(point => point.document === document && index < (point[key] ?? 0))) continue;
          context.uncommitted.push({ key, position: context[key].length + index, document });
        }
      }
    }
    append(context.changes, response.changes);
    append(context.affectedFiles, response.affectedFiles);
    append(context.affectedElements, response.affectedElements);
    append(context.createdViews, response.createdViews);
    if (context.transactions) append(context.transactions, response.transactions);
    append(context.checks, response.checks);
    append(context.dialogs, response.dialogs);
    if (response.document) context.receipt.document = documentWithKind(response.document);
  }
}
