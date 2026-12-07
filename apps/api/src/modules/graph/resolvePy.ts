import {
  ancestorsOf,
  directoryOf,
  external,
  internal,
  joinPath,
  UNRESOLVED,
  type ImportTarget,
} from './paths.js';

/** How a module `base` can be stored: as a file, or as a package directory. */
const MODULE_FILES = ['.py', '/__init__.py', '.pyi', '/__init__.pyi'];

/**
 * Resolves the imports of Python files against the list of files in a repository.
 *
 * - Relative imports (`from . import x`, `from ..pkg import y`) start at the package of
 *   the importing file.
 * - Absolute imports are looked up in every directory from the importing file's up to the
 *   root, and in a `src` directory beside each: the places a project is usually run from.
 *   The nearest hit wins. A module found nowhere is an external package.
 * - `from pkg import name` leads to the submodule `pkg/name.py` when there is one, and to
 *   the package itself otherwise.
 *
 * What `sys.path` holds at run time cannot be known from the files, so a project laid out
 * in some other way has its internal imports reported as external.
 */
export function createPyResolver(
  paths: ReadonlySet<string>,
): (sourcePath: string, specifier: string, importedName: string | null) => ImportTarget {
  /** Every directory with a Python file somewhere beneath it. */
  const packages = new Set<string>();
  for (const path of paths) {
    if (!/\.pyi?$/.test(path)) {
      continue;
    }
    for (const ancestor of ancestorsOf(directoryOf(path))) {
      if (packages.has(ancestor)) {
        break;
      }
      packages.add(ancestor);
    }
  }

  const moduleFile = (base: string | null): string | null => {
    if (base === null || base === '') {
      return null;
    }
    return MODULE_FILES.map((ending) => base + ending).find((path) => paths.has(path)) ?? null;
  };

  /** The file an import of `name` from the module at `base` leads to. */
  const find = (base: string | null, name: string | null): string | null => {
    if (base === null) {
      return null;
    }
    const submodule = name === null ? null : moduleFile(base === '' ? name : `${base}/${name}`);
    return submodule ?? moduleFile(base);
  };

  return (sourcePath, specifier, importedName) => {
    const directory = directoryOf(sourcePath);
    const relative = /^(\.+)(.*)$/.exec(specifier);
    if (relative !== null) {
      const up = '../'.repeat((relative[1] ?? '.').length - 1);
      const rest = (relative[2] ?? '').split('.').join('/');
      const target = find(joinPath(directory, up + rest), importedName);
      return target === null ? UNRESOLVED : internal(target);
    }

    const parts = specifier.split('.');
    const first = parts[0] ?? specifier;
    let known = false;
    for (const ancestor of ancestorsOf(directory)) {
      for (const root of [ancestor, ancestor === '' ? 'src' : `${ancestor}/src`]) {
        const target = find(joinPath(root, parts.join('/')), importedName);
        if (target !== null) {
          return internal(target);
        }
        const top = joinPath(root, first);
        known ||= top !== null && (packages.has(top) || moduleFile(top) !== null);
      }
    }
    // Part of the project by its first name, but the module itself is not there.
    return known ? UNRESOLVED : external(first);
  };
}
