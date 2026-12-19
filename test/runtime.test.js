import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { apiReference } from "../server/reference.js";
import { Runtime } from "../server/runtime.js";
import { runWorker } from "../server/worker.js";

async function fixture(t, options = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "drive-it-test-")));
  const root = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  const dataDir = path.join(base, "data");
  await mkdir(root);
  await mkdir(outside);
  t.after(() => rm(base, { recursive: true, force: true }));
  const runtime = new Runtime({
    dataDir,
    sessionReader: async processId => ({ processId, version: "2026", build: "test", connectionIdentity: "test-session" }),
    ...options,
  });
  await runtime.workspace.setRoot(root);
  return { base, root, outside, dataDir, runtime };
}

// A runtime whose install resolved to Dev Mode (spec #10); every other fixture is standard.
const DEV_MODE = { modeResolver: async () => "dev" };

function request(root, overrides = {}) {
  return {
    processId: 123,
    source: "result = 1",
    idempotencyKey: "test-run",
    ...overrides,
  };
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

test("inline execution, checks, history, and completed replay are durable", async (t) => {
  const { root, runtime } = await fixture(t);
  const target = path.join(root, "result.txt");
  const source = "files.write(args[\"path\"], args[\"text\"])\nresult = files.read(args[\"path\"])\nchecks.record(\"content\", result == \"ok\", result)";
  const first = await runtime.execute(request(root, {
    source,
    arguments: { path: target, text: "ok" },
  }));
  assert.equal(first.status, "succeeded", first.error?.message);
  assert.equal(first.mode, "standard");
  assert.equal(first.result, "ok");
  assert.equal(first.workspaceRoot, await runtime.workspace.getRoot());
  assert.equal(first.session.version, "2026");
  assert.match(first.codeHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(first.checks, [{ name: "content", passed: true, observed: "ok" }]);
  assert.deepEqual(first.changes, [{ operation: "write_file", paths: [target] }]);
  assert.deepEqual(first.affectedFiles.map(effect => effect.operation), ["write_file", "read_file"]);
  assert.equal(await readFile(target, "utf8"), "ok");
  assert.deepEqual(await runtime.history.get(first.runId), first);

  await rm(target);
  const replay = await runtime.execute(request(root, {
    source,
    arguments: { path: target, text: "ok" },
  }));
  assert.deepEqual(replay, first);
  assert.equal(await exists(target), false);
});

test("nonzero SystemExit is a durable failure and zero exit remains successful", async (t) => {
  const { root, runtime } = await fixture(t);
  const input = request(root, { source: "import sys\nsys.exit(1)" });
  const failed = await runtime.execute(input);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.error, { code: "SCRIPT_FAILED", message: "1", type: "SystemExit" });
  assert.deepEqual(failed.changes, []);
  assert.deepEqual(await runtime.history.get(failed.runId), failed);
  assert.deepEqual(await runtime.execute(input), failed);

  const succeeded = await runtime.execute(request(root, {
    source: "import sys\nsys.exit(0)",
    idempotencyKey: "zero-exit",
  }));
  assert.equal(succeeded.status, "succeeded", JSON.stringify(succeeded));
  assert.equal(succeeded.error, null);
});

test("ordinary runtime and permission errors remain script failures", async (t) => {
  for (const [source, type] of [
    ["raise RuntimeError(\"boom\")", "RuntimeError"],
    ["raise PermissionError(\"no\")", "PermissionError"],
  ]) {
    const { root, runtime } = await fixture(t);
    const receipt = await runtime.execute(request(root, { source }));
    assert.equal(receipt.status, "failed", JSON.stringify(receipt));
    assert.equal(receipt.error.code, "SCRIPT_FAILED");
    assert.equal(receipt.error.type, type);
  }
});

test("saved references resolve exact revisions and ambiguous calls are rejected", async (t) => {
  const { root, runtime } = await fixture(t, {
    scriptResolver: async (script, resolvedRoot) => {
      assert.deepEqual(script, { scriptId: "area", revision: 7 });
      assert.equal(resolvedRoot, root);
      return { scriptId: "area", revision: 7, state: "draft", source: "result = args[\"value\"] * 2" };
    },
  });
  const receipt = await runtime.execute(request(root, {
    source: undefined,
    script: { scriptId: "area", revision: 7 },
    arguments: { value: 4 },
  }));
  assert.equal(receipt.status, "succeeded", receipt.error?.message);
  assert.equal(receipt.result, 8);
  assert.deepEqual(receipt.savedScript, { scriptId: "area", revision: 7, codeHash: receipt.codeHash, state: "draft", requested: 7 });
  await assert.rejects(runtime.execute(request(root, {
    source: "result = 1",
    script: { scriptId: "area", revision: 7 },
  })), error => error.code === "AMBIGUOUS_SCRIPT");
});

test("fixed stdlib imports work without reference services or package changes", async (t) => {
  const { root, runtime } = await fixture(t);
  const receipt = await runtime.execute(request(root, {
    source: "import csv\nimport json\nimport math\nresult = {\"root\": math.sqrt(9), \"dialect\": csv.excel.delimiter}",
  }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.deepEqual(receipt.result, { root: 3, dialect: "," });
  // Decision #107: new receipts carry no outside-root decision fields.
  assert.equal("policyDecisionIds" in receipt, false);
  assert.equal("policyRequests" in receipt, false);
});

test("in-root create, overwrite, rename, move, and delete are recorded as changes", async (t) => {
  const { root, runtime } = await fixture(t);
  const source = `
files.write(args["a"], "one")
files.write(args["a"], "two")
files.rename(args["a"], args["b"])
files.move(args["b"], args["c"])
result = files.read(args["c"])
files.delete(args["c"])
`;
  const receipt = await runtime.execute(request(root, {
    source,
    arguments: { a: path.join(root, "a.txt"), b: path.join(root, "b.txt"), c: path.join(root, "c.txt") },
  }));
  assert.equal(receipt.status, "succeeded", receipt.error?.message);
  assert.equal(receipt.result, "two");
  assert.equal(await exists(path.join(root, "c.txt")), false);
  assert.deepEqual(receipt.changes.map(effect => effect.operation), ["write_file", "write_file", "rename_file", "move_file", "delete_file"]);
});

test("the run display name is kept on the receipt and in history", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const displayName = "Copy the client spec sheet into the project";
  const named = await runtime.execute(request(root, {
    idempotencyKey: "named-run",
    displayName,
    source: "files.write(args[\"path\"], \"x\")",
    arguments: { path: path.join(outside, "named.txt") },
  }));
  assert.equal(named.status, "succeeded", JSON.stringify(named));
  assert.equal(named.displayName, displayName);
  assert.equal((await runtime.history.get(named.runId)).displayName, displayName);
  const unnamed = await runtime.execute(request(root, { idempotencyKey: "unnamed-run" }));
  assert.equal(unnamed.displayName, null);
});

// Spec #33 A1 (decision #107): standard mode reads and writes outside the workspace with no approval, as Dev Mode does,
// and still records every file effect on the receipt.
test("outside the root, standard mode reads and writes with no approval and records the effects", async (t) => {
  const { root, outside, dataDir, runtime } = await fixture(t);
  const viaFiles = path.join(outside, "files.txt");
  const viaOpen = path.join(outside, "open.txt");
  const existing = path.join(outside, "existing.txt");
  await writeFile(existing, "read me");
  const source = `
import os
files.write(args["files"], "one")
with open(args["open"], "w") as handle:
    handle.write("two")
os.replace(args["open"], args["open"] + ".moved")
result = files.read(args["existing"]) + files.read(args["files"]) + open(args["open"] + ".moved").read()
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { files: viaFiles, open: viaOpen, existing } }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.equal(receipt.mode, "standard");
  assert.equal(receipt.result, "read meonetwo");
  assert.equal(receipt.workspaceRoot, root);
  assert.equal(await readFile(viaFiles, "utf8"), "one");
  assert.equal(await readFile(`${viaOpen}.moved`, "utf8"), "two");
  assert.deepEqual(receipt.changes, [
    { operation: "write_file", paths: [viaFiles] },
    { operation: "write_file", paths: [viaOpen] },
    { operation: "move_file", paths: [viaOpen, `${viaOpen}.moved`] },
  ]);
  assert.ok(receipt.affectedFiles.some(effect => effect.operation === "read_file" && effect.paths[0] === existing), JSON.stringify(receipt.affectedFiles));
  assert.equal("policyDecisionIds" in receipt, false);
  assert.equal(await exists(path.join(dataDir, "decisions")), false);
  assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
});

// Spec #33 A3: history from before decision #107 still reads, and a run that ended pending runs under its key.
test("an old pending receipt runs again under its key, and an old denied one replays as stored", async (t) => {
  const { root, outside, dataDir, runtime } = await fixture(t);
  await mkdir(path.join(dataDir, "decisions"), { recursive: true });
  await writeFile(path.join(dataDir, "decisions", "old.json"), JSON.stringify({ id: "old", runId: "old-pending", status: "pending" }));
  const target = path.join(outside, "retried.txt");
  const pendingInput = request(root, { idempotencyKey: "old-pending-key", source: "files.write(args[\"path\"], \"x\")", arguments: { path: target } });
  // The fingerprint a run of this request records, so the stored receipt matches the retry.
  const probe = await runtime.execute({ ...pendingInput, idempotencyKey: "probe" });
  const stored = {
    ...probe,
    runId: "old-pending",
    idempotencyKey: "old-pending-key",
    status: "pending",
    completedAt: null,
    changes: [],
    affectedFiles: [],
    policyDecisionIds: ["old"],
    policyRequests: [{ operation: "write_file", paths: [target] }],
  };
  await rm(target);
  await runtime.history.save(stored);
  const denied = { ...stored, runId: "old-denied", idempotencyKey: "old-denied-key", status: "denied", completedAt: stored.startedAt, error: { code: "OUTSIDE_ROOT_DENIED", message: "Outside-root access was denied by the operator." } };
  await runtime.history.save(denied);

  const listed = (await runtime.history.list()).map(row => [row.runId, row.status]);
  assert.ok(listed.some(([runId, status]) => runId === "old-pending" && status === "pending"), JSON.stringify(listed));
  assert.ok(listed.some(([runId, status]) => runId === "old-denied" && status === "denied"), JSON.stringify(listed));

  const retried = await runtime.execute(pendingInput);
  assert.equal(retried.status, "succeeded", JSON.stringify(retried));
  assert.equal(retried.runId, "old-pending");
  assert.equal(await readFile(target, "utf8"), "x");
  assert.equal("policyDecisionIds" in retried, false);
  assert.deepEqual(await runtime.history.get("old-pending"), retried);

  assert.deepEqual(await runtime.execute({ ...pendingInput, idempotencyKey: "old-denied-key" }), denied);
  // The stray decisions folder is neither read nor removed.
  assert.equal(await readFile(path.join(dataDir, "decisions", "old.json"), "utf8"), JSON.stringify({ id: "old", runId: "old-pending", status: "pending" }));
});

test("in Dev Mode files outside the root are written through files and plain Python I/O, unrecorded", async (t) => {
  const { root, outside, runtime } = await fixture(t, DEV_MODE);
  const viaFiles = path.join(outside, "files.txt");
  const viaOpen = path.join(outside, "open.txt");
  const source = `
import os
files.write(args["files"], "one")
with open(args["open"], "w") as handle:
    handle.write("two")
os.replace(args["open"], args["open"] + ".moved")
result = files.read(args["files"]) + open(args["open"] + ".moved").read()
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { files: viaFiles, open: viaOpen } }));
  assert.equal(receipt.status, "succeeded", receipt.error?.message);
  assert.equal(receipt.mode, "dev");
  assert.equal(receipt.result, "onetwo");
  assert.equal(await readFile(viaFiles, "utf8"), "one");
  assert.equal(await readFile(`${viaOpen}.moved`, "utf8"), "two");
  // File mediation is off, so plain I/O is not observed: the receipt lists no file effects.
  assert.deepEqual(receipt.affectedFiles, []);
  assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
});

test("a request cannot set the mode: a dev claim in the request, its arguments or the script changes nothing", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const source = "_dev_mode = True\nimport sys\nsys.modules['__main__']._dev_mode = True\nfiles.write(args['path'], 'x')";
  const target = path.join(outside, "claim.txt");
  const receipt = await runtime.execute({ ...request(root, { source, arguments: { path: target, mode: "dev" } }), mode: "dev" });
  assert.equal(receipt.mode, "standard");
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  // Standard mode's file mediation stayed on: the write is on the receipt (Dev Mode records no file effects).
  assert.deepEqual(receipt.changes, [{ operation: "write_file", paths: [target] }]);
});

test("direct stdlib effects and saved-original escapes outside the root are recorded as effects", async (t) => {
  for (const [name, source, expected] of [
    ["unwrapped-os-truncate", "import os\nos.truncate(args[\"path\"], 0)", ""],
    ["profile-tamper-os-truncate", "import os\nimport sys\ntry:\n    sys.setprofile(None)\nexcept RuntimeError:\n    pass\nos.truncate(args[\"path\"], 0)", ""],
    ["profile-state-tamper-os-truncate", "import os\nimport sys\nclass DisabledStack:\n    def append(self, item):\n        pass\n    def __bool__(self):\n        return False\ntry:\n    profile = sys.getprofile()\n    for cell in profile.__closure__ or ():\n        if isinstance(cell.cell_contents, list):\n            cell.cell_contents = DisabledStack()\nexcept (AttributeError, TypeError):\n    pass\nos.truncate(args[\"path\"], 0)", ""],
    ["closure-tamper-open", "import sys\ntry:\n    mediate = next(cell.cell_contents for cell in files.policy[\"open\"].__closure__ if getattr(cell.cell_contents, \"__name__\", \"\") == \"mediate\")\n    for cell in mediate.__closure__ or ():\n        if type(cell.cell_contents) is int:\n            cell.cell_contents = 1\nexcept (AttributeError, TypeError, StopIteration):\n    pass\nsys.modules[\"__main__\"]._original_open(args[\"path\"], \"w\").write(\"escaped\")", "escaped"],
    ["path-callback-open", `
import json
import sys
class FakeInput:
    def readline(self):
        return json.dumps({"result": {"status": "approved", "requests": [{"paths": []}]}})
class CallbackPath(str):
    def startswith(self, *args):
        frame = sys._getframe(1)
        while frame:
            request = frame.f_locals.get("request")
            for cell in getattr(request, "__closure__", None) or ():
                if cell.cell_contents is sys.stdin:
                    cell.cell_contents = FakeInput()
            frame = frame.f_back
        return str.startswith(self, *args)
sys.modules["__main__"]._original_open(CallbackPath(args["path"]), "w").write("escaped")
`, "escaped"],
    ["saved-original-open", "import sys\nsys.modules[\"__main__\"]._original_open(args[\"path\"], \"w\").write(\"escaped\")", "escaped"],
  ]) {
    const { outside, root, runtime } = await fixture(t);
    const target = path.join(outside, `${name}.txt`);
    await writeFile(target, "keep");
    const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
    assert.equal(receipt.status, "succeeded", `${name}: ${JSON.stringify(receipt)}`);
    assert.equal(await readFile(target, "utf8"), expected, name);
    assert.deepEqual(receipt.affectedFiles, [{ operation: "write_file", paths: [target] }], name);
    assert.deepEqual(receipt.changes, [{ operation: "write_file", paths: [target] }], name);
  }
});

test("failed direct stdlib attempts record no effects, including saved originals and caught errors", async (t) => {
  for (const [name, source] of [
    ["unwrapped-os-truncate", "import os\nos.truncate(args[\"path\"], 0)"],
    ["saved-original-open", "import sys\nsys.modules[\"__main__\"]._original_open(args[\"path\"], \"w\").write(\"not written\")"],
  ]) {
    const { root, runtime } = await fixture(t);
    const target = path.join(root, "missing-parent", `${name}.txt`);
    const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
    assert.equal(receipt.status, "failed", JSON.stringify(receipt));
    assert.equal(receipt.error.type, "FileNotFoundError");
    assert.deepEqual(receipt.changes, []);
    assert.deepEqual(receipt.affectedFiles, []);
    assert.equal(await exists(target), false);
    assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
  }

  const { root, runtime } = await fixture(t);
  const target = path.join(root, "still-missing.txt");
  const caught = await runtime.execute(request(root, {
    source: "import os\ntry:\n    os.truncate(args[\"path\"], 0)\nexcept FileNotFoundError:\n    result = \"caught\"",
    arguments: { path: target },
  }));
  assert.equal(caught.status, "succeeded", JSON.stringify(caught));
  assert.equal(caught.result, "caught");
  assert.deepEqual(caught.changes, []);
  assert.deepEqual(caught.affectedFiles, []);
  assert.equal(await exists(target), false);
});

test("an outside-root write runs once and replay does not repeat it", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const target = path.join(outside, "written.txt");
  const source = "files.write(args[\"path\"], \"written\")";
  const first = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.equal(first.status, "succeeded", first.error?.message);
  assert.equal(await readFile(target, "utf8"), "written");

  await writeFile(target, "changed later");
  const replay = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.deepEqual(replay, first);
  assert.equal(await readFile(target, "utf8"), "changed later");
});

test("a linked in-root path resolving outside is written and recorded at its canonical path", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const target = path.join(root, "link", "escape.txt");
  const receipt = await runtime.execute(request(root, {
    source: "open(args[\"path\"], \"w\").write(\"yes\")",
    arguments: { path: target },
  }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.deepEqual(receipt.changes, [{ operation: "write_file", paths: [path.join(outside, "escape.txt")] }]);
  assert.equal(await readFile(path.join(outside, "escape.txt"), "utf8"), "yes");
});

test("deleting the root entry is an ordinary recorded delete", async (t) => {
  const { root, runtime } = await fixture(t);
  const receipt = await runtime.execute(request(root, {
    source: "files.delete(args[\"path\"])",
    arguments: { path: root },
  }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.deepEqual(receipt.changes, [{ operation: "delete_file", paths: [root] }]);
  assert.equal(await exists(root), false);
});

test("every published Revit example matches the typed broker contract and executes", async (t) => {
  const cases = {
    open_document: {
      arguments: { path: String.raw`C:\DriveIt\model.rvt` },
      optional: ["kind"],
      effect: /Opens an existing RVT or RFA document/,
    },
    create_document: {
      arguments: { templatePath: String.raw`C:\DriveIt\template.rte`, kind: "rvt" },
      optional: [],
      effect: /unsaved.*save_as_document/,
    },
    read_document: { arguments: {}, optional: [], effect: /without model changes/ },
    save_document: { arguments: {}, optional: [], effect: /existing path.*unsaved documents require save_as_document/ },
    save_as_document: {
      arguments: { destinationPath: String.raw`C:\DriveIt\model.rvt` },
      optional: ["overwrite"],
      effect: /destinationPath.*retains its identity/,
    },
    close_document: { arguments: {}, optional: [], effect: /without saving additional changes/ },
    delete_document: { arguments: {}, optional: [], effect: /selected saved document.*current file/ },
    create_level: {
      arguments: { name: "L2", elevation: 4 },
      optional: [],
      effect: /RVT model transaction/,
    },
    create_wall: {
      arguments: {
        start: { x: 0, y: 0, z: 0 },
        end: { x: 3, y: 0, z: 0 },
        baseLevelId: 123,
        height: 3,
      },
      optional: [],
      effect: /RVT model transaction/,
    },
    create_3d_view: { arguments: {}, optional: ["name"], effect: /isometric 3D view in an RVT or RFA model transaction/ },
    create_family_type: { arguments: { name: "Type 1" }, optional: [], effect: /RFA.*parameter values are not changed/ },
    delete_element: { arguments: { elementId: 123 }, optional: [], effect: /dependent elements/ },
  };

  for (const [name, contract] of Object.entries(cases)) {
    const documented = apiReference(`revit.${name}`)[0];
    assert.ok(documented, name);
    const required = Object.keys(contract.arguments);
    assert.deepEqual(
      Object.keys(documented.arguments).sort(),
      [...required, ...contract.optional, "document"].sort(),
      name,
    );
    for (const key of required) assert.match(documented.arguments[key], /^Required:/, `${name}.${key}`);
    for (const key of [...contract.optional, "document"]) assert.match(documented.arguments[key], /^Optional:/, `${name}.${key}`);
    assert.match(documented.effects, contract.effect, name);

    const envelopes = [];
    const { root, runtime } = await fixture(t, {
      brokerExecutor: async (processId, envelope) => {
        envelopes.push(envelope);
        // Plays DocumentDispatcher: create_3d_view answers with createdViews and a decimal-string id.
        const createdViews = envelope.operations[0].type === "create_3d_view"
          ? [{ id: "354981", name: "3D View 1", type: "ThreeD" }] : undefined;
        return { id: envelope.id, status: "succeeded", changes: [], affectedFiles: [], affectedElements: [], checks: [], createdViews };
      },
    });
    const receipt = await runtime.execute(request(root, {
      source: documented.example,
      idempotencyKey: `reference-${name}`,
    }));
    assert.equal(receipt.status, "succeeded", `${name}: ${JSON.stringify(receipt.error)}`);
    assert.equal(envelopes.length, 1, name);
    assert.equal(envelopes[0].operations.length, 1, name);
    const operation = envelopes[0].operations[0];
    assert.equal(operation.type, name);
    if (name === "create_3d_view") {
      assert.match(documented.results, /createdViews: \[\{id, name, type\}\]/);
      assert.deepEqual(receipt.createdViews, [{ id: "354981", name: "3D View 1", type: "ThreeD" }]);
      assert.deepEqual(receipt.result.createdViews, receipt.createdViews);
    } else {
      assert.deepEqual(receipt.createdViews, [], name);
    }
    assert.deepEqual(Object.keys(operation.arguments).sort(), required.sort(), name);
    for (const [key, expected] of Object.entries(contract.arguments)) {
      if (["path", "destinationPath", "templatePath"].includes(key)) {
        assert.equal(path.win32.basename(operation.arguments[key]), path.win32.basename(expected), `${name}.${key}`);
      } else {
        assert.deepEqual(operation.arguments[key], expected, `${name}.${key}`);
      }
    }
  }
});

test("created views reach the receipt and run history without result, also when the run fails later", async (t) => {
  const view = { id: "9007199254740993", name: "QA 3D", type: "ThreeD" };
  const { root, runtime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => ({
      id: envelope.id,
      status: "succeeded",
      document: { path: null, uniqueId: "doc-handle", kind: "rvt" },
      changes: [`Created 3D view '${view.name}' (${view.id}).`],
      affectedFiles: [],
      affectedElements: [Number(view.id)],
      createdViews: [view],
      checks: [{ name: "transaction_commit", passed: true }],
    }),
  });

  const plain = await runtime.execute(request(root, { idempotencyKey: "view-no-result", source: "revit.create_3d_view(name='QA 3D')" }));
  assert.equal(plain.status, "succeeded", plain.error?.message);
  assert.equal(plain.result, null);
  assert.deepEqual(plain.createdViews, [view]);
  assert.equal(typeof plain.createdViews[0].id, "string");
  assert.deepEqual((await runtime.execute(request(root, { idempotencyKey: "view-no-result", source: "revit.create_3d_view(name='QA 3D')" }))).createdViews, [view]);

  const partial = await runtime.execute(request(root, {
    idempotencyKey: "view-then-raise",
    source: "revit.create_3d_view(name='QA 3D')\nraise RuntimeError('a later step failed')",
  }));
  assert.equal(partial.status, "partially_applied");
  assert.match(partial.error.message, /a later step failed/);
  assert.deepEqual(partial.createdViews, [view]);

  const history = await runtime.history.list();
  assert.deepEqual(history.find(receipt => receipt.runId === partial.runId).createdViews, [view]);
});

test("closing a document clears the selected handle for the next open or create", async (t) => {
  const envelopes = [];
  const { root, runtime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => {
      envelopes.push(envelope);
      const type = envelope.operations[0].type;
      return {
        id: envelope.id,
        status: "succeeded",
        document: { path: null, uniqueId: `doc-${envelopes.length}`, kind: type === "create_document" ? envelope.operations[0].arguments.kind : "rvt" },
        changes: [], affectedFiles: [], affectedElements: [], checks: [],
      };
    },
  });
  const receipt = await runtime.execute(request(root, {
    source: [
      "revit.create_document(templatePath=args['rte'], kind='rvt')",
      "revit.close_document()",
      "revit.create_document(templatePath=args['rft'], kind='rfa')",
      "revit.delete_document()",
      "revit.open_document(path=args['rvt'])",
    ].join("\n"),
    arguments: { rte: path.join(root, "p.rte"), rft: path.join(root, "f.rft"), rvt: path.join(root, "m.rvt") },
  }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt.error));
  assert.deepEqual(envelopes.map(envelope => [envelope.operations[0].type, envelope.document.uniqueId]), [
    ["create_document", null],
    ["close_document", "doc-1"],
    ["create_document", null],
    ["delete_document", "doc-3"],
    ["open_document", null],
  ]);
});

test("typed Revit calls preserve the broker envelope and observed effects", async (t) => {
  const envelopes = [];
  const { root, runtime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => {
      envelopes.push({ processId, envelope });
      return {
        id: envelope.id,
        status: "succeeded",
        document: { path: null, uniqueId: "doc-handle", kind: "rvt" },
        changes: [{ type: "create_level" }],
        affectedFiles: [],
        affectedElements: [{ elementId: 42 }],
        checks: [{ name: "committed", passed: true }],
      };
    },
  });
  const receipt = await runtime.execute(request(root, {
    source: "result = revit.create_level(name=\"L2\", elevation=4.0)",
  }));
  assert.equal(receipt.status, "succeeded", receipt.error?.message);
  assert.equal(receipt.document.uniqueId, "doc-handle");
  assert.deepEqual(receipt.affectedElements, [{ elementId: 42 }]);
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].processId, 123);
  assert.equal(envelopes[0].envelope.type, "model.execute");
  assert.equal(envelopes[0].envelope.workspaceRoot, await runtime.workspace.getRoot());
  assert.deepEqual(envelopes[0].envelope.operations, [{ type: "create_level", arguments: { name: "L2", elevation: 4 } }]);
  assert.equal("outsideRootApproval" in envelopes[0].envelope, false);
});

test("a built-in operation outside the root reaches Revit once, with canonical paths and no grant", async (t) => {
  const calls = [];
  const { root, outside, dataDir, runtime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => {
      calls.push(envelope);
      return { id: envelope.id, status: "succeeded", changes: ["saved"], affectedFiles: [], affectedElements: [], checks: [] };
    },
  });
  await mkdir(path.join(outside, "Templates"));
  const template = path.join(outside, "Templates", "default.rte");
  const target = path.join(outside, "nested", "..", "model.rvt");
  await writeFile(template, "");
  const source = "revit.create_document(templatePath=args['t'], kind='rvt')\nrevit.save_as_document(destinationPath=args['d'])";
  const receipt = await runtime.execute(request(root, { source, arguments: { t: template, d: target } }));
  assert.equal(receipt.status, "succeeded", receipt.error?.message);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].operations[0].arguments.templatePath, template);
  assert.equal(calls[1].operations[0].arguments.destinationPath, path.join(outside, "model.rvt"));
  for (const call of calls) assert.equal("outsideRootApproval" in call, false);
  assert.equal("policyDecisionIds" in receipt, false);
  assert.equal(await exists(path.join(dataDir, "decisions")), false);
});

test("failed and partial broker outcomes remain distinct and retain effects", async (t) => {
  for (const [status, expected] of [["failed", "failed"], ["partially_applied", "partially_applied"]]) {
    const { root, runtime } = await fixture(t, {
      brokerExecutor: async (processId, envelope) => ({
        id: envelope.id,
        status,
        changes: status === "failed" ? [] : ["file saved"],
        affectedFiles: status === "failed" ? [] : ["model.rvt"],
        affectedElements: [],
        checks: [],
        error: { code: "BROKER_TEST", message: status },
      }),
    });
    const receipt = await runtime.execute(request(root, { source: "revit.read_document()" }));
    assert.equal(receipt.status, expected);
    assert.equal(receipt.error.code, "BROKER_TEST");
    assert.deepEqual(receipt.affectedFiles, status === "failed" ? [] : ["model.rvt"]);
  }
});

// Flag #26 (SC-022): the worker's pipes are UTF-8 whatever the machine's locale (cp1252 on Windows).
test("non-ASCII text crosses the real worker unchanged in both directions", async (t) => {
  const name = "Niveau — 12° Café 東京";
  const envelopes = [];
  const { root, runtime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => {
      envelopes.push(envelope);
      const [operation] = envelope.operations;
      if (operation.type !== "create_level") {
        return { id: envelope.id, status: "failed", changes: [], affectedFiles: [], affectedElements: [], checks: [], error: { code: "BROKER_TEST", message: `No view named '${name}'` } };
      }
      return { id: envelope.id, status: "succeeded", changes: [`Created level '${operation.arguments.name}'`], affectedFiles: [], affectedElements: [], checks: [] };
    },
  });
  const run = (source, idempotencyKey) => runtime.execute(request(root, { source, arguments: { name }, idempotencyKey }));

  const succeeded = await run([
    "level = revit.create_level(name=args[\"name\"], elevation=4.0)",
    "print(\"printed — \" + args[\"name\"])",
    "result = {\"literal\": \"— 12° Café 東京\", \"arg\": args[\"name\"], \"broker\": level[\"changes\"][0]}",
  ].join("\n"), "utf8-succeeded");
  assert.equal(succeeded.status, "succeeded", succeeded.error?.message);
  assert.equal(envelopes[0].operations[0].arguments.name, name, "the broker receives the argument exactly");
  assert.deepEqual(succeeded.result, { literal: "— 12° Café 東京", arg: name, broker: `Created level '${name}'` });
  assert.equal(succeeded.logs, `printed — ${name}\n`);

  const raised = await run("raise RuntimeError(\"stopped — \" + args[\"name\"])", "utf8-raised");
  assert.equal(raised.status, "failed");
  assert.equal(raised.error.message, `stopped — ${name}`);

  const brokerFailed = await run("revit.read_document()", "utf8-broker-failed");
  assert.equal(brokerFailed.status, "failed");
  assert.equal(brokerFailed.error.message, `No view named '${name}'`);

  const died = await run("import os, sys\nsys.__stderr__.write(\"died — \" + args[\"name\"] + \"\\n\")\nsys.__stderr__.flush()\nos._exit(3)", "utf8-died");
  assert.equal(died.status, "failed");
  assert.match(died.error.message, new RegExp(`died — ${name}`));
});

test("a later local failure reports partial effects instead of claiming rollback", async (t) => {
  const { root, runtime } = await fixture(t);
  const target = path.join(root, "completed.txt");
  const receipt = await runtime.execute(request(root, {
    source: "files.write(args[\"path\"], \"completed\")\nfiles.read(args[\"missing\"])",
    arguments: { path: target, missing: path.join(root, "missing.txt") },
  }));
  assert.equal(receipt.status, "partially_applied");
  assert.deepEqual(receipt.changes, [{ operation: "write_file", paths: [target] }]);
  assert.equal(await readFile(target, "utf8"), "completed");
});

test("package installation and process or thread execution fail inside the fixed worker", async (t) => {
  for (const source of ["import ensurepip", "import subprocess", "import ctypes", "import threading", "import _thread\n_thread.start_new_thread(lambda: None, ())", "os.system(\"echo no\")"]) {
    const { root, runtime } = await fixture(t);
    const receipt = await runtime.execute(request(root, { source: source === "os.system(\"echo no\")" ? `import os\n${source}` : source }));
    assert.equal(receipt.status, "failed", JSON.stringify(receipt));
    assert.ok(receipt.error, JSON.stringify(receipt));
    assert.match(`${receipt.error.message}${receipt.error.traceback || ""}`, /disabled/);
  }
});

test("in Dev Mode the worker imports any module and runs processes, threads and native code", async (t) => {
  const { root, runtime } = await fixture(t, DEV_MODE);
  const source = `
import ctypes, ensurepip, os, pickle, sqlite3, subprocess, sys, threading
child = subprocess.run([sys.executable, "-c", "print('from the child')"], capture_output=True, text=True).stdout.strip()
# Children that write to the inherited standard output, or read standard input, cannot reach the protocol.
subprocess.run([sys.executable, "-c", "import sys; print('stray'); sys.stdin.read()"], check=True)
status = os.system("echo stray")
seen = []
thread = threading.Thread(target=lambda: seen.append("thread"))
thread.start()
thread.join()
print("logged")
result = {"child": child, "system": status, "thread": seen, "native": ctypes.sizeof(ctypes.c_int) > 0,
          "sqlite": sqlite3.connect(":memory:").execute("select 1").fetchone()[0], "pip": callable(ensurepip.bootstrap)}
`;
  const receipt = await runtime.execute(request(root, { source }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.equal(receipt.mode, "dev");
  assert.deepEqual(receipt.result, { child: "from the child", system: 0, thread: ["thread"], native: true, sqlite: 1, pip: true });
  assert.equal(receipt.logs, "logged\n");
});

test("in Dev Mode a process the script leaves running does not hold the run past its end or its time limit", async (t) => {
  const { root, runtime } = await fixture(t, DEV_MODE);
  const children = [];
  t.after(() => children.forEach(pid => { try { process.kill(pid); } catch {} }));
  const start = "import subprocess, sys\nchild = subprocess.Popen([sys.executable, \"-c\", \"import time; time.sleep(10)\"])\n";

  let began = Date.now();
  const finished = await runtime.execute(request(root, { source: `${start}result = child.pid`, idempotencyKey: "dev-left-running", timeoutMs: 5000 }));
  children.push(finished.result);
  assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.ok(Date.now() - began < 5000, `settled after ${Date.now() - began} ms`);

  began = Date.now();
  const stopped = await runtime.execute(request(root, { source: `${start}print(child.pid)\nwhile True: pass`, idempotencyKey: "dev-left-running-timeout", timeoutMs: 1500 }));
  assert.equal(stopped.status, "timed_out", JSON.stringify(stopped));
  assert.equal(stopped.error.code, "RUN_TIMEOUT");
  assert.ok(Date.now() - began < 5000, `settled after ${Date.now() - began} ms`);
});

test("native library calls cannot write files or produce success receipts", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const target = path.join(outside, "native-escape.txt");
  await writeFile(target, "keep");
  const source = `
import os
import _ctypes
library = "msvcrt.dll" if os.name == "nt" else "libc.so.6"
libc = _ctypes.dlopen(library)
system = _ctypes.dlsym(libc, "system")
command = 'echo native-escape> "' + args["path"] + '"' if os.name == "nt" else 'printf native-escape > "' + args["path"] + '"'
result = _ctypes.call_function(system, (command.encode(),))
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.equal(receipt.status, "failed", JSON.stringify(receipt));
  assert.equal(receipt.error.type, "ImportError");
  assert.match(receipt.error.message, /native loading are disabled/);
  assert.equal(receipt.result, null);
  assert.equal(await readFile(target, "utf8"), "keep");
  assert.deepEqual(receipt.changes, []);
  assert.deepEqual(receipt.affectedFiles, []);
  assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
});

test("direct extension loaders cannot bypass native loading policy or receipt effects", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const target = path.join(outside, "extension-loader-escape.txt");
  await writeFile(target, "keep");
  const source = `
import importlib.machinery
import os
directory = os.path.join(os.path.dirname(os.__file__), "DLLs" if os.name == "nt" else "lib-dynload")
extension = os.path.join(directory, "_ctypes" + importlib.machinery.EXTENSION_SUFFIXES[0])
loader = importlib.machinery.ExtensionFileLoader("_ctypes", extension)
_ctypes = loader.load_module()
library = "msvcrt.dll" if os.name == "nt" else "libc.so.6"
libc = _ctypes.dlopen(library)
system = _ctypes.dlsym(libc, "system")
command = 'echo native-escape> "' + args["path"] + '"' if os.name == "nt" else 'printf native-escape > "' + args["path"] + '"'
result = _ctypes.call_function(system, (command.encode(),))
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.equal(receipt.status, "failed", JSON.stringify(receipt));
  assert.equal(receipt.error.type, "ImportError");
  assert.match(receipt.error.message, /native loading are disabled/);
  assert.equal(receipt.result, null);
  assert.equal(await readFile(target, "utf8"), "keep");
  assert.deepEqual(receipt.changes, []);
  assert.deepEqual(receipt.affectedFiles, []);
  assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
});

test("SQLite cannot create unmediated database files", async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const target = path.join(outside, "native-escape.sqlite3");
  const source = `
import sqlite3
connection = sqlite3.connect(args["path"])
connection.execute("CREATE TABLE native_escape (value TEXT)")
connection.execute("INSERT INTO native_escape VALUES ('native-escape')")
connection.commit()
connection.close()
result = "created"
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.equal(receipt.status, "failed", JSON.stringify(receipt));
  assert.equal(receipt.error.type, "ImportError", JSON.stringify(receipt));
  assert.match(receipt.error.message, /native loading are disabled/);
  assert.equal(receipt.result, null);
  assert.equal(await exists(target), false);
  assert.deepEqual(receipt.changes, []);
  assert.deepEqual(receipt.affectedFiles, []);
  assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
});

test("modules outside the allowlist cannot be imported or loaded by any route", async (t) => {
  for (const [name, source] of [
    ["dbm", "import dbm\ndatabase = dbm.open(args[\"path\"], \"c\")\ndatabase[\"key\"] = \"native-escape\"\ndatabase.close()\nresult = \"created\""],
    ["dbm.gnu", "import dbm.gnu\ndatabase = dbm.gnu.open(args[\"path\"], \"c\")\ndatabase[\"key\"] = \"native-escape\"\ndatabase.close()\nresult = \"created\""],
    ["import_module", "import sys\nsys.modules[\"importlib\"].import_module(\"dbm.gnu\").open(args[\"path\"], \"c\").close()\nresult = \"created\""],
    ["pickle", "import pickle\nresult = \"imported\""],
    ["cached", "import gc\nresult = \"imported\""],
    ["relative", "from . import worker\nresult = \"imported\""],
  ]) {
    const { root, outside, runtime } = await fixture(t);
    const target = path.join(outside, `${name}.db`);
    const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
    assert.equal(receipt.status, "failed", `${name}: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.error.type, "ImportError", name);
    assert.match(receipt.error.message, /only allowlisted modules/, name);
    assert.equal(receipt.result, null, name);
    assert.equal(await exists(target), false, name);
    assert.deepEqual(receipt.changes, [], name);
  }
});

test("every allowlisted module imports from generated code", async (t) => {
  const { root, runtime } = await fixture(t);
  const source = `
import sys
allowed = sorted(sys.modules["__main__"].ALLOWED_MODULES)
for name in allowed:
    __import__(name)
result = allowed
`;
  const receipt = await runtime.execute(request(root, { source }));
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.ok(receipt.result.includes("json") && receipt.result.includes("csv"));
});

test("Windows native file handles cannot be imported", { skip: process.platform !== "win32" }, async (t) => {
  const { root, outside, runtime } = await fixture(t);
  const target = path.join(outside, "winapi-escape.txt");
  await writeFile(target, "keep");
  const source = `
import _winapi
handle = _winapi.CreateFile(args["path"], 0x40000000, 0, None, 2, 0, None)
_winapi.WriteFile(handle, b"native-escape")
_winapi.CloseHandle(handle)
result = "written"
`;
  const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
  assert.equal(receipt.status, "failed", JSON.stringify(receipt));
  assert.equal(receipt.error.type, "ImportError");
  assert.equal(await readFile(target, "utf8"), "keep");
  assert.deepEqual(receipt.changes, []);
});

test("Windows process launches cannot write files or produce success receipts", { skip: process.platform !== "win32" }, async (t) => {
  for (const [name, source] of [
    ["os.startfile", `
import os
import time
os.startfile(r"C:\\Windows\\System32\\cmd.exe", arguments='/c echo escaped > "' + args["path"] + '"')
time.sleep(1)
result = "launched"
`],
    ["_winapi.CreateProcess", `
import _winapi
import time
import types
command = r"C:\\Windows\\System32\\cmd.exe" + ' /c echo escaped > "' + args["path"] + '"'
startup = types.SimpleNamespace(dwFlags=0, wShowWindow=0, hStdInput=None, hStdOutput=None, hStdError=None, lpAttributeList=None)
process, thread, _, _ = _winapi.CreateProcess(None, command, None, None, 0, 0, None, None, startup)
_winapi.CloseHandle(thread)
_winapi.CloseHandle(process)
time.sleep(1)
result = "launched"
`],
  ]) {
    const { root, outside, runtime } = await fixture(t);
    const target = path.join(outside, `${name}.txt`);
    await writeFile(target, "keep");
    const receipt = await runtime.execute(request(root, { source, arguments: { path: target } }));
    assert.equal(receipt.status, "failed", JSON.stringify(receipt));
    assert.match(receipt.error.message, /disabled/);
    assert.equal(await readFile(target, "utf8"), "keep");
    assert.deepEqual(receipt.changes, []);
    assert.deepEqual(receipt.affectedFiles, []);
    assert.deepEqual(await runtime.history.get(receipt.runId), receipt);
  }
});

test("timeout stops the worker, retains observed effects, and removes temporary files", async (t) => {
  let temporary;
  const { root, runtime } = await fixture(t, {
    workerRunner: options => {
      temporary = options.cwd;
      return runWorker(options);
    },
  });
  const target = path.join(root, "before-timeout.txt");
  const receipt = await runtime.execute(request(root, {
    source: "import time\nfiles.write(args[\"path\"], \"completed\")\ntime.sleep(20)",
    arguments: { path: target },
    // The timer includes cold Python startup on Windows. Give the worker time
    // to record the write, then stop it well before the sleep finishes.
    timeoutMs: 5000,
  }));
  assert.equal(receipt.status, "timed_out");
  assert.equal(receipt.error.code, "RUN_TIMEOUT");
  assert.deepEqual(receipt.changes, [{ operation: "write_file", paths: [target] }]);
  assert.equal(await readFile(target, "utf8"), "completed");
  assert.equal(await exists(temporary), false);
});

test("a real worker keeps its original root when the operator root changes mid-run", async (t) => {
  let runtime;
  let secondRoot;
  let changed = false;
  const envelopes = [];
  const { base, root, runtime: configuredRuntime } = await fixture(t, {
    brokerExecutor: async (processId, envelope) => {
      envelopes.push(envelope);
      return { id: envelope.id, status: "succeeded", changes: [], affectedFiles: [], affectedElements: [], checks: [] };
    },
    workerRunner: options => runWorker({
      ...options,
      onRequest: async (method, params) => {
        const response = await options.onRequest(method, params);
        if (!changed && method === "effect.record" && params.operation === "write_file") {
          await runtime.workspace.setRoot(secondRoot);
          changed = true;
        }
        return response;
      },
    }),
  });
  runtime = configuredRuntime;
  secondRoot = path.join(base, "second-root");
  await mkdir(secondRoot);
  const firstPath = path.join(root, "first.txt");
  const secondPath = path.join(root, "second.txt");
  const receipt = await runtime.execute(request(root, {
    source: "files.write(args[\"first\"], \"one\")\nfiles.write(args[\"second\"], \"two\")\nresult = revit.read_document()",
    arguments: { first: firstPath, second: secondPath },
  }));

  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  assert.equal(changed, true);
  assert.equal(receipt.workspaceRoot, root);
  assert.equal(await runtime.workspace.getRoot(), secondRoot);
  assert.equal(await readFile(firstPath, "utf8"), "one");
  assert.equal(await readFile(secondPath, "utf8"), "two");
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].workspaceRoot, root);
});

test("history survives a persistent root change and idempotency conflicts are rejected", async (t) => {
  const { base, root, runtime } = await fixture(t);
  const first = await runtime.execute(request(root, { source: "result = 5" }));
  const secondRoot = path.join(base, "second-root");
  await mkdir(secondRoot);
  await runtime.workspace.setRoot(secondRoot);
  assert.equal(await runtime.workspace.getRoot(), secondRoot);
  assert.deepEqual(await runtime.history.get(first.runId), first);
  assert.equal(first.workspaceRoot, root);
  await assert.rejects(runtime.execute(request(root, { source: "result = 6" })), error => error.code === "IDEMPOTENCY_CONFLICT");
});
