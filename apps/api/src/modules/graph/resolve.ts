import { sourceLanguage, type ImportDraft } from './bindings.js';
import { UNRESOLVED, type ImportTarget } from './paths.js';
import { createPyResolver } from './resolvePy.js';
import { createTsResolver } from './resolveTs.js';

export { isScriptConfig } from './resolveTs.js';
export type { ImportTarget } from './paths.js';

export type ImportResolver = (
  sourcePath: string,
  dependency: Pick<ImportDraft, 'specifier' | 'importedNames'>,
) => ImportTarget;

/**
 * Decides where the imports of a repository lead, from the list of its files and the text
 * of its `tsconfig.json` and `jsconfig.json` files. Pure: the same inputs always give the
 * same answer, which is what lets every index run work the edges out again.
 */
export function createImportResolver(input: {
  /** Every file of the snapshot, left-out ones included: an import may lead to any of them. */
  paths: ReadonlySet<string>;
  /** Text of the project config files, by path. */
  configs: ReadonlyMap<string, string>;
}): ImportResolver {
  const script = createTsResolver(input.paths, input.configs);
  const python = createPyResolver(input.paths);

  return (sourcePath, dependency) => {
    const language = sourceLanguage(sourcePath);
    if (language === 'script') {
      return script(sourcePath, dependency.specifier);
    }
    if (language === 'python') {
      // A `from` import carries one name per row; it may be a submodule.
      const entry = dependency.importedNames[0];
      const name =
        entry === undefined || entry.startsWith('*') ? null : (entry.split(' as ')[0] ?? null);
      return python(sourcePath, dependency.specifier, name);
    }
    return UNRESOLVED;
  };
}
