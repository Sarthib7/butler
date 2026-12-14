import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

export function realPath(pathname: string): string {
  return realpathSync(pathname);
}

export function assertWorkspace(root: string): string {
  const resolved = path.resolve(root);
  if (!existsSync(resolved)) throw new Error(`workspace does not exist: ${resolved}`);
  return realpathSync(resolved);
}

function nearestExistingAncestor(pathname: string): string {
  let current = pathname;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`no existing ancestor for ${pathname}`);
    current = parent;
  }
  return realpathSync(current);
}

export function isInside(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(rootReal + path.sep);
}

/** Resolve a path inside the workspace. Symlink escapes are rejected through the nearest existing ancestor. */
export function resolveInsideWorkspace(workspaceReal: string, inputPath: string): string {
  if (inputPath.includes("\0")) throw new Error("path contains NUL");
  const absolute = path.resolve(workspaceReal, inputPath);
  const existing = nearestExistingAncestor(absolute);
  if (!isInside(workspaceReal, existing)) throw new Error(`path escapes workspace: ${inputPath}`);
  return absolute;
}

export function relativeInsideWorkspace(workspaceReal: string, absolute: string): string {
  const relative = path.relative(workspaceReal, absolute);
  return relative.length === 0 ? "." : relative;
}
