import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { readJson, writeJsonAtomic } from "./store.js";

export async function canonicalPath(target, pathImpl = path) {
  // Keep this check ahead of resolve/realpath so a Revit display path cannot become a relative file path.
  if (/^\s*[a-z][a-z0-9+. -]+:/i.test(target)) {
    const error = new Error("This operation requires a filesystem path. Use the broker uniqueId to select an already-open model.");
    error.code = "unsupported_document_path";
    throw error;
  }
  const absolute = pathImpl.resolve(target);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = pathImpl.dirname(absolute);
    if (parent === absolute) throw error;
    const canonicalParent = await canonicalPath(parent, pathImpl);
    return pathImpl.join(canonicalParent, pathImpl.basename(absolute));
  }
}

export class WorkspaceStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, "workspace.json");
  }

  async getRoot() {
    const config = await readJson(this.file);
    if (!config?.root) {
      const error = new Error("Select a Drive It workspace root before executing scripts.");
      error.code = "WORKSPACE_NOT_SELECTED";
      throw error;
    }
    return canonicalPath(config.root);
  }

  async setRoot(root) {
    const canonical = await canonicalPath(root);
    const info = await stat(canonical);
    if (!info.isDirectory()) throw new Error("The workspace root must be a directory.");
    await writeJsonAtomic(this.file, { root: canonical });
    return canonical;
  }
}

/**
 * Canonicalizes the paths a run reaches, for its receipt and dry-run evidence. Every path is allowed, in standard mode
 * and Dev Mode alike (decision #107): no path waits for a person, and Windows ACLs decide what the user can reach.
 */
export class WorkspacePolicy {
  async authorize(requests, root) {
    const canonical = [];
    for (const request of requests) {
      const paths = [];
      for (const target of request.paths) paths.push(await canonicalPath(target));
      canonical.push({ operation: request.operation, paths });
    }
    return { status: "allowed", requests: canonical, root };
  }
}
