import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { apiReference, apiVersion, BRIDGE_GUIDANCE, BUILT_IN_DOCUMENTS_GUIDANCE, DOCUMENT_DESCRIPTION, DOCUMENTS_GUIDANCE, DRY_RUN_GUIDANCE, GUARDRAIL_STATEMENT, OPEN_DOCUMENTS_DESCRIPTION, SAFETY_AND_ABILITY, TARGETS_DESCRIPTION } from "./reference.js";
import { DRY_RUN_VIEW_LIMIT, MAX_TARGETS, Runtime } from "./runtime.js";
import { revitContent } from "./content.js";
import { discoverSessions, emptyInventoryError, executeBroker, isSessionConnectionError, openDocument, readOpenDocuments, readSession, resolveProcessId, REVIT_DIALOG_HINT, REVIT_VERSION_NAMES, sessionError, sessionRecovery } from "./session.js";
import { launchRootFrom, MAX_MARK_CATEGORIES, NOT_MARKED_REASONS, PIXEL_SIZE, ReferenceImages, retentionFrom } from "./capture.js";
import { defaultDataDir } from "./store.js";
import { DEV, installMode, STANDARD } from "./mode.js";
import { SCRIPT_ID, summarize as summarizeRow } from "./library.js";

function toolResult(value, isError) {
  return { isError: isError || undefined, content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function toolError(error) {
  const detail = error.detail === undefined ? "" : ` ${JSON.stringify(error.detail)}`;
  return { isError: true, content: [{ type: "text", text: `${error.code || "SCRIPT_LIBRARY_FAILED"}: ${error.message}${detail}` }] };
}

async function attempt(task) {
  try {
    return await task();
  } catch (error) {
    return toolError(error);
  }
}

const processId = z.number().int().positive().max(0xffffffff);
const document = z.object({
  path: z.string().min(1).nullable().optional(),
  uniqueId: z.string().min(1).nullable().optional(),
  kind: z.enum(["rvt", "rfa", "unknown"]).optional(),
});
// Spec #28: a document a run may change as revit.targets and the receipt give it.
const target = z.object({ uniqueId: z.string(), title: z.string(), path: z.string().nullable(), kind: z.string() }).passthrough();
const sessionRow = z.object({
  processId,
  version: z.string().nullable(),
  build: z.string().nullable(),
  status: z.enum(["connected", "busy", "unavailable"]),
  openDocuments: z.array(openDocument).nullable(),
});
const scriptId = z.string().regex(SCRIPT_ID).describe("Stable script identifier");
const scriptReference = z.object({
  scriptId,
  revision: z.union([z.number().int().positive(), z.literal("latest")]),
}).strict();
const documentKind = z.enum(["rvt", "rfa"]);
const stringList = z.array(z.string());
const scriptSummary = z.object({
  scriptId: z.string(),
  revision: z.number().int(),
  name: z.string(),
  purpose: z.string(),
  domain: z.string(),
  documentKind,
  state: z.enum(["draft", "active", "retired"]),
  codeHash: z.string(),
  createdAt: z.string(),
  promotedAt: z.string().nullable(),
  retiredAt: z.string().nullable(),
});
const receiptStatus = z.enum(["pending", "denied", "failed", "timed_out", "partially_applied", "succeeded"]);

function discoveryGuidance(sessions, inventoryIncomplete) {
  const gaps = [];
  if (inventoryIncomplete) gaps.push("Windows process inventory is incomplete.");
  if (sessions.some(row => row.status === "busy")) gaps.push("Some Revit pipes are busy.");
  if (sessions.some(row => row.status === "unavailable")) gaps.push("Some instances did not return a Drive-It greeting.");
  if (sessions.some(row => row.status === "connected" && row.openDocuments === null)) gaps.push("Some open documents could not be read.");
  if (gaps.length === 0) return {};
  // A Revit that did not answer (busy, no greeting, documents unread) may be blocked by a dialog (decision #110).
  if (sessions.some(row => row.status !== "connected" || row.openDocuments === null)) gaps.push(REVIT_DIALOG_HINT);
  return { guidance: `${gaps.join(" ")} If a gap affects the requested model, check what the user sees and recheck the existing instance. Never launch another Revit to get past a blocker.` };
}

// Plain instructions ahead of the JSON receipt: how to recover from a lost connection, and what a dry run means.
function statusGuidance(receipt) {
  const connectionFailed = receipt.error && (
    (receipt.workspaceRoot && receipt.session === null) || isSessionConnectionError(receipt.error)
  );
  const recovery = connectionFailed
    ? `${sessionRecovery(receipt.error)} Check the prior run's outcome before repeating a change.\n`
    : "";
  if (receipt.dryRun) {
    // Drive-It stopped waiting for Revit to end the hold (receipt.error.requestedEnd): the rollback is not confirmed.
    const rollback = receipt.rolledBack ? "rolled back" : receipt.error?.requestedEnd ? "rollback NOT confirmed" : "NOT fully rolled back";
    const dryRun = `DRY RUN, ${rollback}: compare actions, checks and images with the request.`;
    return connectionFailed ? `${dryRun}\n${recovery}` : `${dryRun} Nothing was kept; to apply it, run the same call again without dryRun.\n`;
  }
  return recovery;
}

// The every-turn visual QA rule, carried by both the server instructions and the tool description.
const VISUAL_QA_RULE = "After each modeling round and before reporting it complete: (1) review the run receipts and run explicit checks for the requested outcome; (2) if the round created or changed visible geometry, view graphics, or presentation, call capture_revit_view on at least one relevant existing view, and on more views when one projection cannot show the shape, placement, or clearance; when no suitable 3D view exists, create one with the create_3d_view operation through execute_script first (reuse a 3D view you created earlier in the session rather than creating another), capture the id from the receipt's createdViews, and tell the user you added that view to their model; (3) look at the returned image against the request and the checks, fix a visible discrepancy that is within the request, then repeat the checks and the capture; (4) report what was checked and what remains unverified. If a capture fails or no useful view exists, say that visual evidence is missing; never claim a visual pass you did not see. A round with only non-visual changes may rely on structured checks and say why a capture adds nothing. An image supports the receipts and checks; it does not prove hidden geometry, parameter values, or model quality.";

// Element marks guidance, carried by the server instructions and the tool description.
const MARKS_GUIDANCE = "Element marks are optional and need a scope: pass markCategories with the categories you are working on (up to five), or markElementIds with the ids a run affected, or both; leave both off for a clean visual check. Category names are API names as the legend returns them, such as OST_Walls or OST_Doors. Each numbered red circle maps through marks.legend to an elementId, API category, family, type, and the pixel bounds of the element's visible part. Marks are help, not a list of what exists: no mark, an empty legend, or not_visible does not mean the element is absent or hidden. In a plan, families drawn only as symbols, often doors and windows, usually get no mark; a section, elevation or 3D view may mark them. Marks cover part of the drawing, so judge the model from an unmarked capture and identify elements from a marked one. After a run, pass the affected element ids in markElementIds to see where they are; marks.notMarked gives a reason for each one without a mark. Mark numbers change between captures; carry the elementId forward. Perspective 3D views do not support marks; use an orthographic view. Receipts and structured checks remain the authority.";

// Decision #107: standard mode has no approval step; these are the guardrails that remain.
const STANDARD_MODE_RULE = "Guardrails: no run waits for a person. Scripts read and write any path the signed-in Windows user can, and the receipt records every file a run touched. Scripts may import only allowlisted Python modules, and starting processes or threads, installing packages and loading native code are refused. The bridge refuses the members listed under its guardrails. A run changes only its targets and the documents it opens or creates. With Require dry run on, a model change or file write needs a dry run of the same call first, and saves are left to the person.";

// Spec #10 "Visibility": what Dev Mode's instructions say in place of the guardrail guidance.
const DEV_MODE_RULE = "Dev Mode: an administrator installed Drive-It on a disposable test machine with every guardrail off. There are no refusals, and nothing waits for a person in the Drive-It window. Scripts run with the signed-in Windows user's full rights; they may import any installed module, install packages, start processes and threads, and read and write any path, and the bridge calls any Revit API member it reaches, including saving, synchronizing with central, printing and script-made transactions. Recovery is the machine's snapshot, not Drive-It, so take care with central models and files other people use. What remains are technical limits: the run's time limit, the rollback of a failed run, the handle cap, and no event or callback implementations.";

// Spec #15: the bridge's safety and ability trade-offs in one paragraph, then how to work with it.
// Dev Mode leaves out the lines that describe a guardrail.
function bridgeInstructions(mode) {
  const keep = line => mode !== DEV || ![GUARDRAIL_STATEMENT, BUILT_IN_DOCUMENTS_GUIDANCE].includes(line);
  return `Revit API bridge: scripts also get DB, revit.document, revit.element and revit.transaction, which reach Revit's modeling API in general; get_api_reference describes them. Safety and ability: ${SAFETY_AND_ABILITY.filter(keep).join(" ")}
${BRIDGE_GUIDANCE.filter(keep).map(line => `- ${line}`).join("\n")}`;
}

/** The server instructions for an install mode, standard or dev. */
export function serverInstructions(mode) {
  const devRule = `\n\n${mode === DEV ? DEV_MODE_RULE : STANDARD_MODE_RULE}`;
  return `Drive It drives live Autodesk Revit ${REVIT_VERSION_NAMES} sessions. Call get_revit_session first to see running instances and use processId to address one. Model with execute_script and keep its receipts and checks as the authoritative record. ${DOCUMENTS_GUIDANCE} Call get_api_reference for the built-in primitives before writing raw batches. Visual self-QA every modeling turn: ${VISUAL_QA_RULE} ${MARKS_GUIDANCE}${devRule}

Use existing sessions. If the target is unclear or unreachable, check what is open, clarify what the user sees, recheck and resume when resolved. Use details the user already gave. Never launch or suggest another Revit to get past a blocker, even when pressed. After useful checks with the user, pause only the unresolved action and continue independent work. Explain what would unblock it and offer an issue report for persistent technical problems.

${bridgeInstructions(mode)}

Dry run: a script can be rehearsed before it is kept.
${DRY_RUN_GUIDANCE.map(line => `- ${line}`).join("\n")}`;
}

export const SERVER_INSTRUCTIONS = serverInstructions(STANDARD);

const CAPTURE_DESCRIPTION = `Export an existing Revit view to a PNG with Revit's own renderer (Document.ExportImage, not a screenshot) and return the image for you to inspect. Supported: 3D, floor plan, ceiling plan, structural plan, elevation, section, and detail views in RVT and RFA documents; sheets, schedules, legends, drafting views, and view templates are rejected. It does not modify the Revit model; it writes a local reference image (PNG plus JSON metadata) under the server's launch root in _reference-images/<session>, deleted at session end unless retain is true or the operator keeps all captures. The view is exported as it is set up (orientation, crop, visibility); change a view through execute_script first if needed. Omit viewId to capture the document's active view; with a viewId, pass the document it belongs to whenever more than one document is open. Errors list capturable views with their ids. ${VISUAL_QA_RULE} ${MARKS_GUIDANCE}`;

export function createDriveItServer(options = {}) {
  const dataDir = options.dataDir || defaultDataDir();
  const runtime = options.runtime || new Runtime({ ...options, dataDir });
  const sessionReader = options.sessionReader || readSession;
  const processResolver = options.processResolver || (id => resolveProcessId(id, options.discoveryOptions));
  const contentReader = options.contentReader || revitContent;
  const documentsReader = options.documentsReader || readOpenDocuments;
  const modeResolver = options.modeResolver || installMode;
  // options.mode is the resolved install mode (server/index.js); the instructions are fixed when the server starts.
  const server = new McpServer({ name: "drive-it", version: "0.1.0" }, { instructions: serverInstructions(options.mode ?? STANDARD) });
  // Captured once at startup: later changes to the working directory or the modeling workspace
  // never move reference images.
  const references = options.references || new ReferenceImages({
    launchRoot: options.launchRoot ?? launchRootFrom(),
    retention: options.referenceRetention ?? retentionFrom(process.env.DRIVE_IT_REFERENCE_RETENTION),
    brokerExecutor: options.brokerExecutor || executeBroker,
  });
  // A dry run publishes its images where captures go (spec #13 "What Comes Back").
  runtime.references ??= references;

  server.registerTool("get_revit_session", {
    description: `Call this first to see running Revit instances. Compare document titles and paths with the request before asking about an ambiguity. Pass processId to address one instance. A single connected instance or explicit PID returns full details, including workspaceRoot (null until selected in the Drive-It window), installed templates and folders, mode, requireDryRun, autoDismissDialogs, ${OPEN_DOCUMENTS_DESCRIPTION}. Use the document IDs with the PID that reported them.`,
    inputSchema: { processId: processId.optional().describe("Windows process ID of Revit.exe. Omit it to discover running instances.") },
    outputSchema: {
      sessions: z.array(sessionRow).min(1).optional().describe("Present when several instances were found or the only instance did not return a greeting"),
      inventoryIncomplete: z.literal(true).optional().describe("Windows process inventory could not be completed"),
      guidance: z.string().optional().describe("Contextual help for a partial result"),
      processId: processId.optional(),
      version: z.string().optional(),
      build: z.string().optional(),
      connectionIdentity: z.string().optional(),
      workspaceRoot: z.string().nullable().optional(),
      mode: z.enum([STANDARD, DEV]).optional(),
      requireDryRun: z.boolean().optional().describe("The user's Require dry run setting, read now: when true, dry-run every change first and never save"),
      autoDismissDialogs: z.boolean().optional().describe("The user's Auto-dismiss Revit dialogs setting, read now: when true, Revit dialogs met while Drive-It serves a request are answered OK, else Cancel, and listed on the receipt's dialogs. Only the user changes it, in the Drive-It window"),
      content: z.object({
        projectTemplates: stringList,
        familyTemplateFolders: stringList,
        libraryFolders: stringList,
      }).optional(),
      openDocuments: z.array(openDocument).nullable().optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ processId }) => {
    try {
      let info;
      let openDocuments;
      let inventoryIncomplete = false;
      if (processId === undefined) {
        const discovery = await discoverSessions(options.discoveryOptions);
        inventoryIncomplete = discovery.inventoryIncomplete;
        const { sessions } = discovery;
        if (sessions.length === 0) throw emptyInventoryError(inventoryIncomplete);
        if (sessions.length !== 1 || sessions[0].status !== "connected") {
          const rows = sessions.map(({ info, ...row }) => row);
          return toolResult({ sessions: rows, ...(inventoryIncomplete && { inventoryIncomplete }), ...discoveryGuidance(rows, inventoryIncomplete) });
        }
        ({ info, openDocuments } = sessions[0]);
      } else {
        try {
          info = await sessionReader(processId);
        } catch (error) {
          // A pipe still held by another request is the same stall discovery reports as busy (decision #110).
          return { isError: true, content: [{ type: "text", text: `Could not inspect Revit process ${processId}. ${sessionError(error)} ${sessionRecovery(error)}` }] };
        }
        openDocuments = await documentsReader(processId);
      }
      const workspaceRoot = await runtime.workspace.getRoot().catch(error => {
        if (error.code === "WORKSPACE_NOT_SELECTED") return null;
        throw error;
      });
      return toolResult({
        ...info, workspaceRoot, mode: await modeResolver(), requireDryRun: await runtime.settings.requireDryRun(),
        autoDismissDialogs: await runtime.settings.autoDismissDialogs(),
        content: await contentReader(info.version), openDocuments, ...(inventoryIncomplete && { inventoryIncomplete }),
        ...discoveryGuidance([{ status: "connected", openDocuments }], inventoryIncomplete),
      });
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: sessionError(error) }] };
    }
  });

  server.registerTool("execute_script", {
    description: "Run inline Python or an exact saved script revision in the Python worker. Its file and typed Revit effects are recorded in a durable receipt; the server instructions say which guardrails apply in this install. With dryRun the run is a rehearsal: Revit applies the changes, the receipt reports them with the dry run actions, warnings and images of the views named, then every change is rolled back and file writes are skipped. When get_revit_session reports requireDryRun, a run that changes a model or writes a file must first be dry-run with the same source and arguments (otherwise it fails with dry_run_required), and saves, save-as, delete-file and closing a changed document fail with not_allowed_while_dry_run_required: ask the user to save in Revit.",
    inputSchema: {
      processId: processId.optional().describe("Windows process ID of the selected Revit.exe; omit it to use the only running Revit"),
      displayName: z.string().trim().min(1).max(200).describe("Required. One plain-language line, written for the user, saying what this run does to their files or model, e.g. \"Add Level 3 at 24 ft to the tower model\". Shown in the Drive-It window's run history"),
      source: z.string().min(1).optional().describe("Inline Python source; mutually exclusive with script"),
      script: scriptReference.optional().describe("Saved script reference; mutually exclusive with source. An exact draft or active revision, or \"latest\" for the newest active revision. Retired revisions are rejected"),
      arguments: z.record(z.string(), z.unknown()).optional().describe("JSON arguments exposed to Python as args; saved scripts validate them against the revision's inputSchema and apply its defaults"),
      targets: z.array(z.string().min(1)).min(1).max(MAX_TARGETS).optional().describe(TARGETS_DESCRIPTION),
      document: document.optional().describe(DOCUMENT_DESCRIPTION),
      idempotencyKey: z.string().min(1).max(200).optional().describe("Replay key: a call with a key already used for the same request returns that run's receipt instead of running again"),
      timeoutMs: z.number().int().positive().max(600000).optional().describe("This run's time limit in ms, default 30000 (or the user's script time limit when that is lower). It may not exceed the script time limit the user sets in the Drive-It window (120 s unless changed, 10 to 600 s); a larger value is rejected with the limit. Run a long task as a chain of scripts, each within the limit"),
      dryRun: z.union([z.boolean(), z.object({
        views: z.array(z.union([z.string().regex(/^[1-9][0-9]{0,18}$/), z.number().int().positive().max(Number.MAX_SAFE_INTEGER)]))
          .max(DRY_RUN_VIEW_LIMIT).optional()
          .describe(`Up to ${DRY_RUN_VIEW_LIMIT} view ids to export in the would-be state, as capture_revit_view takes them; the view ids of the run's documents, then the active document's`),
        createdViews: z.boolean().optional().describe(`Also export views the script itself creates, in the same limit of ${DRY_RUN_VIEW_LIMIT}`),
        pixelSize: z.number().int().min(PIXEL_SIZE.min).max(PIXEL_SIZE.max).optional()
          .describe(`Longer image side in pixels for every image, ${PIXEL_SIZE.min}-${PIXEL_SIZE.max}, default ${PIXEL_SIZE.default}`),
      }).strict()]).optional().describe("Rehearse this call: true, or {views, createdViews, pixelSize} for images. Revit applies the script's changes, then every change is rolled back; save, save-as, close, delete-file and bridge calls that write files (exports) are refused with not_allowed_in_dry_run, file writes are skipped and listed. The time limit covers the script and the images. Part of the idempotency key's request: a dry run's key never answers a real run. Run the same call again without dryRun to apply it"),
    },
    // Must list every receipt field: MCP clients reject structured content with undeclared properties.
    outputSchema: {
      runId: z.string(),
      displayName: z.string().nullable(),
      idempotencyKey: z.string(),
      fingerprint: z.string(),
      codeHash: z.string(),
      savedScript: z.object({
        scriptId: z.string(),
        revision: z.number().int(),
        codeHash: z.string(),
        state: z.string(),
        requested: z.union([z.number().int(), z.literal("latest")]),
      }).nullable(),
      // Optional only so receipts stored before Dev Mode still replay; new receipts always carry it.
      mode: z.enum([STANDARD, DEV]).optional().describe("The install mode the run ran in: standard, or dev (no guardrails)"),
      status: receiptStatus,
      session: z.record(z.string(), z.unknown()).nullable(),
      document: z.record(z.string(), z.unknown()).nullable(),
      // Spec #28. Optional only so receipts stored before targets still replay (flag #52); new receipts always carry it.
      targets: z.array(target).optional(),
      workspaceRoot: z.string().nullable(),
      arguments: z.record(z.string(), z.unknown()),
      changes: z.array(z.unknown()),
      affectedFiles: z.array(z.unknown()),
      affectedElements: z.array(z.unknown()),
      // Optional only so receipts stored before create_3d_view still replay; new receipts always carry it.
      createdViews: z.array(z.object({ id: z.string(), name: z.string(), type: z.string() }).passthrough()).optional()
        .describe("Views created by this run, e.g. by create_3d_view; pass id to capture_revit_view as viewId"),
      checks: z.array(z.unknown()),
      // Optional only so receipts stored before the API bridge still replay; new receipts always carry it.
      held: z.object({ ms: z.number(), calls: z.number().int() }).nullable().optional()
        .describe("null for a run that never used the API bridge; otherwise how long it held Revit and how many calls it made"),
      // Present on runs that held Revit.
      transactions: z.array(z.object({
        name: z.string(),
        document: z.string(),
        added: z.array(z.number().int()),
        changed: z.array(z.number().int()),
        deleted: z.array(z.number().int()),
        totals: z.object({ added: z.number().int(), changed: z.number().int(), deleted: z.number().int() }),
        truncated: z.boolean(),
      }).passthrough()).optional()
        .describe("One entry per committed revit.transaction: the element ids Revit reported as added, changed and deleted, with totals; id lists are capped and truncated says when they were cut"),
      warnings: z.array(z.object({
        description: z.string(),
        severity: z.string(),
        elementIds: z.array(z.number().int()),
      }).passthrough()).optional().describe("Revit warnings raised while the run held Revit: description, severity, element ids"),
      // Only on receipts stored before decision #107 removed outside-root approvals; new receipts omit them.
      policyDecisionIds: z.array(z.string()).optional(),
      policyRequests: z.array(z.unknown()).optional(),
      result: z.unknown().nullable(),
      logs: z.string(),
      error: z.unknown().nullable(),
      startedAt: z.string(),
      completedAt: z.string().nullable(),
      // Spec #13. Optional only so receipts stored before dry runs still replay; new receipts always carry dryRun.
      dryRun: z.boolean().optional().describe("true on a dry run's receipt: everything it reports was rolled back"),
      rehearsedBy: z.string().nullable().optional().describe("On a real run: the dry run that allowed it, or null"),
      rolledBack: z.boolean().optional().describe("On a dry run: true when every document it touched was restored"),
      changedDocuments: z.array(z.object({ title: z.string(), path: z.string().nullable(), uniqueId: z.string().optional() }).passthrough()).optional()
        .describe("On a dry run: the documents it changed, with title, broker uniqueId and filesystem path (null for cloud, unsaved or unavailable paths). Older receipts may omit uniqueId. Empty when it changed none. With requireDryRun, the real run may change only these open instances and the documents it creates"),
      images: z.array(z.object({
        viewId: z.string().nullable(),
        name: z.string().nullable(),
        type: z.string().nullable(),
        document: z.string().nullable(),
        pixelSize: z.number().int().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        path: z.string().optional(),
        sidecarPath: z.string().optional(),
        error: z.string().optional(),
        message: z.string().optional(),
      }).passthrough()).optional().describe("On a dry run: one entry per view exported in the would-be state, its PNG path, or the capture error code"),
      // outsideRoot only on receipts stored before decision #107.
      skippedFileWrites: z.array(z.object({ operation: z.string(), path: z.string(), outsideRoot: z.boolean().optional() })).optional()
        .describe("On a dry run: each file write skipped; the real run writes them"),
      notes: z.array(z.string()).optional().describe("On a dry run: what the receipt's ids and status mean after the rollback"),
      actions: z.array(z.record(z.string(), z.unknown())).optional()
        .describe("On a dry run that succeeded: per document, the elements it would create, modify (values before and after, moved) and delete, and those Revit touched"),
      worksharing: z.array(z.record(z.string(), z.unknown())).optional()
        .describe("On a dry run that changed a workshared document: whether borrowed elements were released, the error when not, and the ids the dry run borrowed"),
      // Spec #33: present only when the add-in met a Revit dialog while serving this run.
      dialogs: z.array(z.object({
        dialogId: z.string(),
        message: z.string().nullable(),
        answer: z.enum(["ok", "cancel", "left_for_user"]),
      }).passthrough()).optional()
        .describe("Revit dialogs shown while Drive-It served this run, with Auto-dismiss Revit dialogs on: each one's id, its text when Revit gave it, and the answer (ok, cancel, or left_for_user when neither cleared it)"),
    },
  }, async input => {
    try {
      const receipt = await runtime.execute({ ...input, processId: await processResolver(input.processId) });
      // A dry run's images return inline, as captures do; one deleted since (a replay after the session) is left out.
      const images = [];
      for (const image of receipt.dryRun ? receipt.images ?? [] : []) {
        if (!image.path) continue;
        const bytes = await readFile(image.path).catch(() => null);
        if (bytes) images.push({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
      }
      return {
        isError: ["failed", "timed_out", "partially_applied"].includes(receipt.status) || undefined,
        content: [...images, { type: "text", text: `${statusGuidance(receipt)}${JSON.stringify(receipt)}` }],
        structuredContent: receipt,
      };
    } catch (error) {
      const guidance = isSessionConnectionError(error) ? ` ${sessionRecovery(error)}` : "";
      return { isError: true, content: [{ type: "text", text: `${error.code || "EXECUTION_FAILED"}: ${error.message}${guidance}` }] };
    }
  });

  const scripts = runtime.scripts;
  const metadata = {
    name: z.string().min(1).max(200).optional().describe("Display name; required for a new script"),
    purpose: z.string().max(500).optional().describe("One-line purpose"),
    domain: z.string().max(100).optional().describe("Modeling domain, such as levels, walls, or families"),
    documentKind: documentKind.optional().describe("Document kind the script targets; required for a new script"),
    inputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema (type object) for arguments, with defaults; required for a new script"),
    outputs: z.string().max(2000).optional().describe("What result and checks the script reports"),
    expectedEffects: stringList.optional().describe("Expected model or file effects"),
    capabilities: stringList.optional().describe("Required fixed-runtime capabilities, such as revit.create_level or files.write"),
    assumptions: z.string().max(2000).optional().describe("Context needed to judge applicability"),
  };
  const revisionDetail = {
    ...scriptSummary.shape,
    outputs: z.string(),
    expectedEffects: stringList,
    capabilities: stringList,
    assumptions: z.string(),
    inputSchema: z.record(z.string(), z.unknown()),
    source: z.string(),
    sourceRunIds: stringList,
    workspaceRoot: z.string(),
    promotionRunId: z.string().nullable(),
    promotionEvidence: z.record(z.string(), z.unknown()).nullable(),
    retirementReason: z.string().nullable(),
  };

  server.registerTool("save_script", {
    description: "Save a new draft script, or a new immutable draft revision of an existing script, in the current workspace library. Omitted metadata on a new revision is carried from the previous revision. Never promotes.",
    inputSchema: {
      scriptId: scriptId.optional().describe("Existing script to revise; omit to create a new script"),
      source: z.string().min(1).describe("Python source run by execute_script with args, files, revit, and checks"),
      ...metadata,
      sourceRunIds: stringList.optional().describe("Completed runs that executed exactly this source, kept as provenance"),
      idempotencyKey: z.string().min(1).max(200).optional().describe("Retrying the same key returns the existing revision"),
    },
    outputSchema: { created: z.boolean(), script: scriptSummary },
  }, input => attempt(async () => {
    const { created, revision } = await scripts.save(input);
    return toolResult({ created, script: summarizeRow(revision) });
  }));

  server.registerTool("search_scripts", {
    description: "Search the current workspace script library by name, purpose, domain, and document kind. Returns active revisions unless drafts or retired history are explicitly included.",
    inputSchema: {
      query: z.string().optional().describe("Space-separated terms matched against id, name, purpose, domain, and kind"),
      domain: z.string().optional(),
      documentKind: documentKind.optional(),
      includeDrafts: z.boolean().optional(),
      includeRetired: z.boolean().optional(),
    },
    outputSchema: { workspaceRoot: z.string(), scripts: z.array(scriptSummary) },
    annotations: { readOnlyHint: true },
  }, input => attempt(async () => toolResult(await scripts.search(input))));

  server.registerTool("get_script", {
    description: "Return one script revision's source, metadata, code hash, lifecycle state, provenance, promotion evidence, and linked run receipts.",
    inputSchema: scriptReference.shape,
    outputSchema: {
      ...revisionDetail,
      runs: z.array(z.object({
        runId: z.string(),
        status: receiptStatus,
        checked: z.boolean(),
        checks: z.array(z.unknown()),
        arguments: z.record(z.string(), z.unknown()),
        document: z.record(z.string(), z.unknown()).nullable(),
        revitVersion: z.string().nullable(),
        affectedFiles: z.array(z.unknown()),
        affectedElements: z.array(z.unknown()),
        createdViews: z.array(z.unknown()),
        dryRun: z.boolean().describe("A dry run: listed, never checked, never promotion evidence"),
        error: z.unknown().nullable(),
        startedAt: z.string(),
        completedAt: z.string().nullable(),
      })),
    },
    annotations: { readOnlyHint: true },
  }, input => attempt(async () => toolResult(await scripts.get(input))));

  server.registerTool("promote_script", {
    description: "Promote an exact draft revision to active using a checked successful real run of that exact revision in this workspace: status succeeded, not a dry run, at least one check, every check passed, matching code hash and document kind. Rejections leave the draft unchanged and list unmet conditions.",
    inputSchema: {
      scriptId,
      revision: z.number().int().positive(),
      runId: z.string().min(1).describe("Run receipt offered as promotion evidence"),
    },
    outputSchema: {
      status: z.enum(["promoted", "rejected"]),
      script: scriptSummary,
      unmet: z.array(z.object({ condition: z.string(), expected: z.unknown(), observed: z.unknown() })),
    },
  }, input => attempt(async () => {
    const result = await scripts.promote(input);
    return toolResult(result, result.status === "rejected");
  }));

  server.registerTool("retire_script", {
    description: "Soft-retire an exact draft or active revision. Source, metadata, and receipts are kept; the revision leaves default search and latest, and rejects new execution.",
    inputSchema: {
      scriptId,
      revision: z.number().int().positive(),
      reason: z.string().max(500).optional(),
    },
    outputSchema: { status: z.literal("retired"), script: scriptSummary },
  }, input => attempt(async () => toolResult(await scripts.retire(input))));

  const captureMetadata = {
    schema: z.string(),
    captureId: z.string(),
    sessionId: z.string(),
    createdAt: z.string(),
    purpose: z.string(),
    relatedRunIds: stringList,
    retention: z.object({
      mode: z.enum(["session", "keep"]),
      requested: z.boolean(),
      retained: z.boolean(),
      survivesSessionEnd: z.boolean(),
    }),
    image: z.object({
      path: z.string().describe("Launch-root-relative path of the saved PNG"),
      mimeType: z.literal("image/png"),
      sha256: z.string(),
      byteSize: z.number().int(),
      width: z.number().int(),
      height: z.number().int(),
    }),
    revit: z.object({ processId, version: z.string().nullable(), build: z.string().nullable() }),
    document: z.object({
      uniqueId: z.string().nullable(),
      title: z.string().nullable(),
      path: z.string().nullable(),
      kind: z.string().nullable(),
    }),
    view: z.object({
      id: z.string().nullable(),
      uniqueId: z.string().nullable(),
      name: z.string().nullable(),
      type: z.string().nullable(),
    }),
    export: z.object({
      mechanism: z.literal("Document.ExportImage"),
      requestedPixelSize: z.number().int(),
      fitDirection: z.string().nullable(),
      temporaryViewCreated: z.boolean(),
      transactionStarted: z.boolean(),
      documentModifiedBefore: z.boolean().nullable(),
      documentModifiedAfter: z.boolean().nullable(),
    }),
  };

  const pixelBounds = z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int(), height: z.number().int() });

  server.registerTool("capture_revit_view", {
    title: "Capture Revit view",
    description: CAPTURE_DESCRIPTION,
    inputSchema: {
      processId: processId.optional().describe("Windows process ID of the selected Revit.exe; omit it to use the only running Revit"),
      document: document.optional().describe("Optional {path, uniqueId} of an open document, as in execute_script receipts; omit to use the document shown in Revit's window"),
      viewId: z.union([
        z.string().regex(/^[1-9][0-9]{0,18}$/),
        z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      ]).optional().describe("Exact Revit view element id, preferably as a decimal string such as \"312\"; omit to capture the document's active view"),
      pixelSize: z.number().int().min(PIXEL_SIZE.min).max(PIXEL_SIZE.max).optional()
        .describe(`Longer image side in pixels, ${PIXEL_SIZE.min}-${PIXEL_SIZE.max}, default ${PIXEL_SIZE.default}`),
      purpose: z.string().trim().min(1).max(500).describe("Required. The modeling question this capture is meant to verify, e.g. \"Are the four walls closed at the corners?\""),
      relatedRunIds: z.array(z.string().min(1).max(200)).max(50).optional().describe("execute_script runIds this capture verifies"),
      retain: z.boolean().optional().describe("Keep this image after the session ends so the user can review it"),
      markCategories: z.array(z.string()).optional()
        .describe(`1 to ${MAX_MARK_CATEGORIES} categories to mark, as API names the legend returns, e.g. ["OST_Doors", "OST_Walls"]; levels and grids are OST_Levels and OST_Grids. Turns marks on for the elements of these categories, together with any markElementIds. Name the categories you are working on`),
      markElementIds: z.array(z.string().max(64)).max(1000).optional()
        .describe("Element ids as decimal strings, e.g. the ids a run affected. Turns marks on for these elements, together with any markCategories; marks.notMarked gives each id that got no mark a reason: not_found, not_markable, not_in_view, not_visible, or not_placed. No mark never means the element is absent: not_visible means no mark could be confirmed, including an element whose visibility could not be established, such as a family drawn only as a symbol in a plan, and those count in omitted"),
    },
    outputSchema: {
      ...captureMetadata,
      marks: z.object({
        scope: z.object({
          categories: z.array(z.string()),
          elementIds: z.array(z.string()),
        }).describe("The scope asked for; the legend holds elements of these categories and these ids only"),
        legend: z.array(z.object({
          mark: z.number().int(),
          elementId: z.string(),
          category: z.string().nullable().describe("BuiltInCategory member name, e.g. OST_Walls"),
          familyName: z.string().nullable(),
          typeName: z.string().nullable(),
          x: z.number().int().describe("Pixel centre of the mark"),
          y: z.number().int(),
          bounds: pixelBounds.nullable().describe("Pixel rectangle of the element's visible part; null for levels and grids"),
        })),
        notMarked: z.array(z.object({
          elementId: z.string(),
          reason: z.enum(NOT_MARKED_REASONS),
          bounds: pixelBounds.optional(),
        })).optional().describe("Only with markElementIds: each requested id that got no mark"),
        omitted: z.number().int().describe("Elements in the scope that may be visible but got no mark"),
        notes: z.array(z.string()).describe("What a missing mark means and the limits that apply to this marked capture"),
      }).optional().describe("Present only when markCategories or markElementIds was given"),
      absolutePath: z.string().describe("Where the user can open the PNG"),
      sidecarPath: z.string().describe("Launch-root-relative path of the JSON metadata"),
    },
    annotations: {
      title: "Capture Revit view",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async (input, extra) => {
    try {
      const resolved = await processResolver(input.processId);
      const { metadata, bytes, absolutePath } = await references.capture({
        ...input,
        signal: extra?.signal,
        processId: resolved,
        viewId: input.viewId === undefined ? undefined : String(input.viewId),
      });
      const value = {
        ...metadata,
        absolutePath,
        sidecarPath: metadata.image.path.replace(/\.png$/, ".json"),
      };
      const survives = metadata.retention.survivesSessionEnd
        ? "It is kept after this session ends."
        : "It is deleted when this session ends; pass retain: true to keep a capture for the user.";
      let summary = `Captured ${metadata.view.type} view "${metadata.view.name}" (id ${metadata.view.id}) of "${metadata.document.title}" at ${metadata.image.width}x${metadata.image.height}. Inspect the image against the request and the checks before reporting. Saved for the user at ${absolutePath}. ${survives}`;
      if (metadata.marks) {
        const { legend, notMarked, omitted } = metadata.marks;
        summary += ` Drew ${legend.length} element mark${legend.length === 1 ? "" : "s"} for the requested scope; marks.legend maps each number to its element id${notMarked ? `, and marks.notMarked lists ${notMarked.length} requested id${notMarked.length === 1 ? "" : "s"} without a mark` : ""}. ${omitted} more element${omitted === 1 ? "" : "s"} in the scope may be visible without a mark. No mark does not mean no element: check by element id before concluding an element is not there. Read marks.notes.`;
      }
      return {
        content: [
          { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
          { type: "text", text: `${summary}\n${JSON.stringify(value)}` },
        ],
        structuredContent: value,
      };
    } catch (error) {
      // Drive It codes pass through; socket errors (ENOENT, EPIPE, ...) become a Revit hint.
      const ours = typeof error.code === "string" && error.code.includes("_") && !error.code.startsWith("ERR_");
      const failure = ours ? error : Object.assign(new Error(sessionError(error)), { code: "REVIT_UNAVAILABLE" });
      const guidance = error.sessionConnectionFailed || isSessionConnectionError(error) ? ` ${sessionRecovery(error)}` : "";
      const message = `${failure.message}${guidance} No image was captured; report the missing visual evidence rather than a visual pass.`;
      return toolError({ code: failure.code, message, detail: failure.detail });
    }
  });

  server.registerTool("get_api_reference", {
    description: "Return local versioned Drive It Python operation references, including the Revit API bridge, with its safety and ability trade-offs and guidance, and the dry run guidance; no external reference service is used. The version names the selected Revit session's version (processId, or the only running Revit); with no session selected it names every supported version, whose built-ins are the same.",
    inputSchema: {
      name: z.string().optional().describe("Optional exact callable name, such as revit.create_level"),
      processId: processId.optional().describe("Windows process ID of the selected Revit.exe; omit it to use the only running Revit"),
    },
    outputSchema: {
      version: z.string(),
      safety: z.array(z.string()).describe("Safety and ability: what the API bridge can do and what it costs"),
      guidance: z.array(z.string()).describe("How to work with the API bridge"),
      dryRun: z.array(z.string()).describe("When and how to rehearse a script with execute_script's dryRun"),
      entries: z.array(z.object({
        name: z.string(),
        apiVersion: z.string(),
        arguments: z.record(z.string(), z.string()),
        results: z.string(),
        effects: z.string(),
        example: z.string(),
      })),
    },
    annotations: { readOnlyHint: true },
  }, async ({ name, processId }) => {
    // The reference is local: without a session (none running, several and no processId, busy) it still answers.
    const session = await processResolver(processId).then(sessionReader).catch(() => null);
    const result = { version: apiVersion(session?.version), safety: SAFETY_AND_ABILITY, guidance: BRIDGE_GUIDANCE, dryRun: DRY_RUN_GUIDANCE, entries: apiReference(name, session?.version) };
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });

  return { server, runtime, references };
}
