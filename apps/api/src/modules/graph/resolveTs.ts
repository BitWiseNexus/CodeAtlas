import { z } from 'zod';
import {
  ancestorsOf,
  directoryOf,
  external,
  internal,
  joinPath,
  UNRESOLVED,
  type ImportTarget,
} from './paths.js';

/** Tried in this order when an import names no extension. */
const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/**
 * TypeScript sources import each other under the name of the file the compiler will
 * write: `./x.js` stands for `./x.ts`.
 */
const WRITTEN_AS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};

const CONFIG_FILE = /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/;
const MAX_EXTENDS_DEPTH = 5;

/** Whether a path is a TypeScript or JavaScript project file whose settings affect imports. */
export function isScriptConfig(path: string): boolean {
  return CONFIG_FILE.test(path);
}

/** JSON with comments and trailing commas, as `tsconfig.json` allows. Null if it is not that. */
export function parseJsonWithComments(text: string): unknown {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? '';
    const next = text[index + 1] ?? '';
    if (character === '"') {
      // A string: copied as it is, escapes included.
      let end = index + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      result += text.slice(index, end + 1);
      index = end + 1;
    } else if (character === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') {
        index += 1;
      }
    } else if (character === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else {
      result += character;
      index += 1;
    }
  }
  try {
    return JSON.parse(result.replace(/,(\s*[}\]])/g, '$1')) as unknown;
  } catch {
    return null;
  }
}

const configSchema = z.object({
  extends: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .catch(undefined),
  compilerOptions: z
    .object({
      baseUrl: z.string().optional().catch(undefined),
      paths: z.record(z.string(), z.array(z.string())).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  references: z
    .array(z.object({ path: z.string() }))
    .optional()
    .catch(undefined),
});

interface PathPattern {
  prefix: string;
  /** Null for a pattern without `*`, which must match the whole specifier. */
  suffix: string | null;
  targets: string[];
}

interface Settings {
  /** Repository path that non-relative imports are looked up under, if set. */
  baseUrl: string | null;
  /** Repository path the targets of `paths` are relative to. */
  pathsBase: string;
  paths: PathPattern[];
}

const NO_SETTINGS: Settings = { baseUrl: null, pathsBase: '', paths: [] };

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') && parts.length > 1
    ? `${parts[0] ?? ''}/${parts[1] ?? ''}`
    : (parts[0] ?? specifier);
}

/**
 * Resolves the imports of TypeScript and JavaScript files against the list of files in a
 * repository: relative paths, missing extensions, directory `index` files, and the
 * `baseUrl` and `paths` of the nearest `tsconfig.json` or `jsconfig.json`.
 *
 * Works from paths and the text of the config files alone; the file system is not touched.
 * `node_modules` is not in a repository, so anything not found inside it is an external
 * package.
 */
export function createTsResolver(
  paths: ReadonlySet<string>,
  configs: ReadonlyMap<string, string>,
): (sourcePath: string, specifier: string) => ImportTarget {
  const resolveFile = (base: string | null): string | null => {
    if (base === null) {
      return null;
    }
    if (base !== '') {
      if (paths.has(base)) {
        return base;
      }
      for (const [written, sources] of Object.entries(WRITTEN_AS)) {
        if (base.endsWith(written)) {
          const stem = base.slice(0, -written.length);
          const found = sources
            .map((extension) => stem + extension)
            .find((path) => paths.has(path));
          if (found !== undefined) {
            return found;
          }
        }
      }
      const withExtension = EXTENSIONS.map((extension) => base + extension).find((path) =>
        paths.has(path),
      );
      if (withExtension !== undefined) {
        return withExtension;
      }
    }
    const prefix = base === '' ? 'index' : `${base}/index`;
    return (
      EXTENSIONS.map((extension) => prefix + extension).find((path) => paths.has(path)) ?? null
    );
  };

  const parsed = new Map<string, z.infer<typeof configSchema> | null>();
  const read = (path: string): z.infer<typeof configSchema> | null => {
    let config = parsed.get(path);
    if (config === undefined) {
      const text = configs.get(path);
      const result =
        text === undefined ? null : configSchema.safeParse(parseJsonWithComments(text));
      config = result?.success === true ? result.data : null;
      parsed.set(path, config);
    }
    return config;
  };

  /** A config's own settings merged over those of the configs it extends. */
  const settingsOf = (path: string, depth: number): Settings | null => {
    const config = read(path);
    if (config === null) {
      return null;
    }
    const directory = directoryOf(path);
    let inherited: Settings = NO_SETTINGS;
    if (depth < MAX_EXTENDS_DEPTH) {
      const parents = config.extends === undefined ? [] : [config.extends].flat();
      for (const parent of parents) {
        // A config taken from a package is not in the repository.
        if (!parent.startsWith('.')) {
          continue;
        }
        const target = joinPath(directory, parent);
        const found = [target, target === null ? null : `${target}.json`].find(
          (candidate) => candidate !== null && configs.has(candidate),
        );
        const settings = found == null ? null : settingsOf(found, depth + 1);
        if (settings !== null) {
          inherited = settings;
        }
      }
    }

    const options = config.compilerOptions;
    const ownBase = options?.baseUrl === undefined ? null : joinPath(directory, options.baseUrl);
    const baseUrl = ownBase ?? inherited.baseUrl;
    if (options?.paths === undefined) {
      return { ...inherited, baseUrl, pathsBase: baseUrl ?? inherited.pathsBase };
    }
    const patterns: PathPattern[] = Object.entries(options.paths).map(([pattern, targets]) => {
      const star = pattern.indexOf('*');
      return star === -1
        ? { prefix: pattern, suffix: null, targets }
        : { prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1), targets };
    });
    return { baseUrl, pathsBase: baseUrl ?? directory, paths: patterns };
  };

  const nearest = new Map<string, Settings>();
  /** The settings that apply to the files of a directory. */
  const settingsFor = (directory: string): Settings => {
    const cached = nearest.get(directory);
    if (cached !== undefined) {
      return cached;
    }
    let result = NO_SETTINGS;
    for (const ancestor of ancestorsOf(directory)) {
      const prefix = ancestor === '' ? '' : `${ancestor}/`;
      const path = [`${prefix}tsconfig.json`, `${prefix}jsconfig.json`].find((candidate) =>
        configs.has(candidate),
      );
      if (path === undefined) {
        continue;
      }
      let settings = settingsOf(path, 0);
      if (settings !== null && settings.baseUrl === null && settings.paths.length === 0) {
        // A solution-style config only lists the projects that hold the real settings.
        for (const reference of read(path)?.references ?? []) {
          const target = joinPath(ancestor, reference.path);
          const found = [
            target,
            target === null ? null : `${target}.json`,
            target === null ? null : `${target}/tsconfig.json`,
          ].find((candidate) => candidate !== null && configs.has(candidate));
          const referenced = found == null ? null : settingsOf(found, 0);
          if (referenced !== null && (referenced.baseUrl !== null || referenced.paths.length > 0)) {
            settings = referenced;
            break;
          }
        }
      }
      result = settings ?? NO_SETTINGS;
      break;
    }
    nearest.set(directory, result);
    return result;
  };

  return (sourcePath, written) => {
    // A bundler's suffix (`./logo.svg?url`) is not part of the file name.
    const specifier = written.replace(/\?.*$/, '');
    if (specifier === '') {
      return UNRESOLVED;
    }
    const directory = directoryOf(sourcePath);

    if (specifier === '.' || specifier === '..' || /^\.\.?\//.test(specifier)) {
      const target = resolveFile(joinPath(directory, specifier));
      return target === null ? UNRESOLVED : internal(target);
    }
    if (specifier.startsWith('/')) {
      return UNRESOLVED;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) {
      // `node:fs` is a package of the runtime; an address is nothing CodeAtlas can name.
      return external(specifier.startsWith('node:') ? packageName(specifier) : null);
    }

    const settings = settingsFor(directory);
    let aliased = false;
    // The pattern with the longest fixed start wins, as in the compiler.
    const patterns = [...settings.paths].sort((a, b) => b.prefix.length - a.prefix.length);
    for (const pattern of patterns) {
      let matched: string;
      if (pattern.suffix === null) {
        if (specifier !== pattern.prefix) {
          continue;
        }
        matched = '';
      } else {
        if (
          specifier.length < pattern.prefix.length + pattern.suffix.length ||
          !specifier.startsWith(pattern.prefix) ||
          !specifier.endsWith(pattern.suffix)
        ) {
          continue;
        }
        matched = specifier.slice(pattern.prefix.length, specifier.length - pattern.suffix.length);
      }
      aliased = true;
      for (const template of pattern.targets) {
        const target = resolveFile(joinPath(settings.pathsBase, template.replace('*', matched)));
        if (target !== null) {
          return internal(target);
        }
      }
      break;
    }
    if (settings.baseUrl !== null) {
      const target = resolveFile(joinPath(settings.baseUrl, specifier));
      if (target !== null) {
        return internal(target);
      }
    }
    // An alias of the project that leads to no file is a broken import, not a package.
    return aliased ? UNRESOLVED : external(packageName(specifier));
  };
}
