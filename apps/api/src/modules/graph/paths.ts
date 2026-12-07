/**
 * Helpers for repository paths: relative to the repository root, `/` as separator, no
 * leading slash, the root itself written as the empty string. Nothing here touches a disk.
 */

/** The directory a path lies in; the empty string for a path in the root. */
export function directoryOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/**
 * A path reached from a directory by a relative path with `.` and `..` parts. Null when it
 * would leave the repository.
 */
export function joinPath(directory: string, relative: string): string | null {
  const parts = directory === '' ? [] : directory.split('/');
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/** A directory and its parents up to the root, nearest first. */
export function ancestorsOf(directory: string): string[] {
  const result: string[] = [];
  let current = directory;
  for (;;) {
    result.push(current);
    if (current === '') {
      return result;
    }
    current = directoryOf(current);
  }
}

/** Where an import leads. */
export interface ImportTarget {
  /** The file in the repository, if the import leads to one. */
  targetPath: string | null;
  /** True for a package from outside the repository. False and no target: leads nowhere. */
  isExternal: boolean;
  externalPackage: string | null;
}

export const UNRESOLVED: ImportTarget = {
  targetPath: null,
  isExternal: false,
  externalPackage: null,
};

export function internal(targetPath: string): ImportTarget {
  return { targetPath, isExternal: false, externalPackage: null };
}

export function external(externalPackage: string | null): ImportTarget {
  return { targetPath: null, isExternal: true, externalPackage };
}
