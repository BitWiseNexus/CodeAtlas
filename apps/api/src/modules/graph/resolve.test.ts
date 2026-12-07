import { describe, expect, it } from 'vitest';
import { createImportResolver } from './resolve.js';
import { createPyResolver } from './resolvePy.js';
import { createTsResolver, isScriptConfig, parseJsonWithComments } from './resolveTs.js';

function scripts(files: string[], configs: Record<string, unknown> = {}) {
  return createTsResolver(
    new Set([...files, ...Object.keys(configs)]),
    new Map(Object.entries(configs).map(([path, value]) => [path, JSON.stringify(value)])),
  );
}

const INTERNAL = (targetPath: string) => ({ targetPath, isExternal: false, externalPackage: null });
const NOWHERE = { targetPath: null, isExternal: false, externalPackage: null };
const PACKAGE = (name: string | null) => ({
  targetPath: null,
  isExternal: true,
  externalPackage: name,
});

describe('TypeScript and JavaScript imports', () => {
  it('resolves relative paths from the directory of the importing file', () => {
    const resolve = scripts(['src/a/one.ts', 'src/a/two.ts', 'src/b/three.ts', 'root.ts']);

    expect(resolve('src/a/one.ts', './two.ts')).toEqual(INTERNAL('src/a/two.ts'));
    expect(resolve('src/a/one.ts', '../b/three.ts')).toEqual(INTERNAL('src/b/three.ts'));
    expect(resolve('src/a/one.ts', '../../root.ts')).toEqual(INTERNAL('root.ts'));
    expect(resolve('root.ts', './src/a/one.ts')).toEqual(INTERNAL('src/a/one.ts'));
  });

  it('adds the extension, TypeScript before JavaScript', () => {
    const resolve = scripts(['a.ts', 'b.tsx', 'c.js', 'd.jsx', 'e.d.ts', 'f.json', 'g.ts', 'g.js']);

    expect(resolve('main.ts', './a')).toEqual(INTERNAL('a.ts'));
    expect(resolve('main.ts', './b')).toEqual(INTERNAL('b.tsx'));
    expect(resolve('main.ts', './c')).toEqual(INTERNAL('c.js'));
    expect(resolve('main.ts', './d')).toEqual(INTERNAL('d.jsx'));
    expect(resolve('main.ts', './e')).toEqual(INTERNAL('e.d.ts'));
    expect(resolve('main.ts', './f')).toEqual(INTERNAL('f.json'));
    expect(resolve('main.ts', './g')).toEqual(INTERNAL('g.ts'));
  });

  it('reads an import written as .js as the TypeScript file it is compiled from', () => {
    const resolve = scripts(['a.ts', 'b.tsx', 'c.mts', 'd.cts', 'real.js', 'real.ts', 'only.js']);

    expect(resolve('main.ts', './a.js')).toEqual(INTERNAL('a.ts'));
    expect(resolve('main.ts', './b.js')).toEqual(INTERNAL('b.tsx'));
    expect(resolve('main.ts', './b.jsx')).toEqual(INTERNAL('b.tsx'));
    expect(resolve('main.ts', './c.mjs')).toEqual(INTERNAL('c.mts'));
    expect(resolve('main.ts', './d.cjs')).toEqual(INTERNAL('d.cts'));
    // A file that exists under the written name is taken as it is.
    expect(resolve('main.ts', './real.js')).toEqual(INTERNAL('real.js'));
    expect(resolve('main.ts', './only.js')).toEqual(INTERNAL('only.js'));
  });

  it('resolves a directory to its index file, and prefers a file of the same name', () => {
    const resolve = scripts([
      'lib/index.ts',
      'ui/index.tsx',
      'both.ts',
      'both/index.ts',
      'index.ts',
    ]);

    expect(resolve('main.ts', './lib')).toEqual(INTERNAL('lib/index.ts'));
    expect(resolve('main.ts', './ui/')).toEqual(INTERNAL('ui/index.tsx'));
    expect(resolve('main.ts', './both')).toEqual(INTERNAL('both.ts'));
    expect(resolve('lib/index.ts', '..')).toEqual(INTERNAL('index.ts'));
    expect(resolve('main.ts', '.')).toEqual(INTERNAL('index.ts'));
  });

  it('resolves to files that are not code, and ignores a query suffix', () => {
    const resolve = scripts(['styles.css', 'logo.svg']);

    expect(resolve('main.ts', './styles.css')).toEqual(INTERNAL('styles.css'));
    expect(resolve('main.ts', './logo.svg?url')).toEqual(INTERNAL('logo.svg'));
  });

  it('reports a relative import that leads to no file, or out of the repository, as leading nowhere', () => {
    const resolve = scripts(['a.ts']);

    expect(resolve('main.ts', './missing')).toEqual(NOWHERE);
    expect(resolve('main.ts', '../outside')).toEqual(NOWHERE);
    expect(resolve('src/main.ts', '../../../etc/passwd')).toEqual(NOWHERE);
    expect(resolve('main.ts', '/absolute/path')).toEqual(NOWHERE);
    expect(resolve('main.ts', '')).toEqual(NOWHERE);
  });

  it('records anything else as an external package, by its package name', () => {
    const resolve = scripts(['a.ts']);

    expect(resolve('main.ts', 'react')).toEqual(PACKAGE('react'));
    expect(resolve('main.ts', 'lodash/fp/merge')).toEqual(PACKAGE('lodash'));
    expect(resolve('main.ts', '@scope/name')).toEqual(PACKAGE('@scope/name'));
    expect(resolve('main.ts', '@scope/name/deep/file.js')).toEqual(PACKAGE('@scope/name'));
    expect(resolve('main.ts', 'node:fs/promises')).toEqual(PACKAGE('node:fs'));
    expect(resolve('main.ts', 'fs')).toEqual(PACKAGE('fs'));
    expect(resolve('main.ts', 'https://example.com/mod.js')).toEqual(PACKAGE(null));
    // A file of the repository is never found by a bare name without configuration.
    expect(resolve('main.ts', 'a')).toEqual(PACKAGE('a'));
  });

  it('applies the path aliases of the nearest tsconfig.json', () => {
    const resolve = scripts(['web/src/lib/math.ts', 'web/src/app.ts', 'web/shared/log.ts'], {
      'web/tsconfig.json': {
        compilerOptions: {
          paths: { '@/*': ['./src/*'], '@log': ['./shared/log.ts'], 'shared/*': ['./shared/*'] },
        },
      },
    });

    expect(resolve('web/src/app.ts', '@/lib/math')).toEqual(INTERNAL('web/src/lib/math.ts'));
    expect(resolve('web/src/app.ts', '@log')).toEqual(INTERNAL('web/shared/log.ts'));
    expect(resolve('web/src/deep/er/file.ts', 'shared/log')).toEqual(INTERNAL('web/shared/log.ts'));
    // The alias is the project's own, so a miss is a broken import, not a package.
    expect(resolve('web/src/app.ts', '@/lib/gone')).toEqual(NOWHERE);
    expect(resolve('web/src/app.ts', '@logger')).toEqual(PACKAGE('@logger'));
    // A file outside the directory of the config is not affected by it.
    expect(resolve('other/app.ts', '@/lib/math')).toEqual(PACKAGE('@/lib'));
  });

  it('resolves alias targets against baseUrl when there is one, and tries each target in turn', () => {
    const resolve = scripts(['app/code/util.ts', 'app/generated/api.ts'], {
      'app/tsconfig.json': {
        compilerOptions: { baseUrl: './code', paths: { '#/*': ['*', '../generated/*'] } },
      },
    });

    expect(resolve('app/code/main.ts', '#/util')).toEqual(INTERNAL('app/code/util.ts'));
    expect(resolve('app/code/main.ts', '#/api')).toEqual(INTERNAL('app/generated/api.ts'));
  });

  it('prefers the alias with the longest fixed start', () => {
    const resolve = scripts(['a/special/x.ts', 'b/special/x.ts'], {
      'tsconfig.json': {
        compilerOptions: { paths: { '@/*': ['a/*'], '@/special/*': ['b/special/*'] } },
      },
    });

    expect(resolve('main.ts', '@/special/x')).toEqual(INTERNAL('b/special/x.ts'));
  });

  it('looks bare names up under baseUrl before calling them packages', () => {
    const resolve = scripts(['src/utils/date.ts', 'src/config.ts'], {
      'tsconfig.json': { compilerOptions: { baseUrl: 'src' } },
    });

    expect(resolve('src/app.ts', 'utils/date')).toEqual(INTERNAL('src/utils/date.ts'));
    expect(resolve('src/app.ts', 'config')).toEqual(INTERNAL('src/config.ts'));
    expect(resolve('src/app.ts', 'react')).toEqual(PACKAGE('react'));
  });

  it('follows extends to a config in the repository, the nearer settings winning', () => {
    const resolve = scripts(['packages/a/src/x.ts', 'shared/y.ts'], {
      'tsconfig.base.json': { compilerOptions: { paths: { '~/*': ['shared/*'] } } },
      'packages/a/tsconfig.json': { extends: '../../tsconfig.base.json' },
      'packages/b/tsconfig.json': {
        extends: ['../../tsconfig.base', '@tsconfig/node20/tsconfig.json'],
        compilerOptions: { paths: { '~/*': ['src/*'] } },
      },
    });

    // Inherited aliases stay relative to the config that wrote them.
    expect(resolve('packages/a/src/x.ts', '~/y')).toEqual(INTERNAL('shared/y.ts'));
    // The package's own `paths` replace the inherited ones.
    expect(resolve('packages/b/src/x.ts', '~/y')).toEqual(NOWHERE);
  });

  it('uses the referenced project of a solution-style config', () => {
    const resolve = scripts(['web/src/lib/api.ts'], {
      'web/tsconfig.json': {
        files: [],
        references: [{ path: './tsconfig.node.json' }, { path: './tsconfig.app.json' }],
      },
      'web/tsconfig.node.json': { compilerOptions: { module: 'nodenext' } },
      'web/tsconfig.app.json': { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
    });

    expect(resolve('web/src/pages/Home.tsx', '@/lib/api')).toEqual(INTERNAL('web/src/lib/api.ts'));
  });

  it('reads jsconfig.json when there is no tsconfig.json', () => {
    const resolve = scripts(['src/store.js'], {
      'jsconfig.json': { compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } },
    });

    expect(resolve('src/main.js', '@/store')).toEqual(INTERNAL('src/store.js'));
  });

  it('survives a config that is not valid, or not what it should be', () => {
    const files = new Set(['src/a.ts', 'tsconfig.json']);
    for (const text of ['{ not json', '[]', '"text"', '{"compilerOptions": {"paths": 5}}', '']) {
      const resolve = createTsResolver(files, new Map([['tsconfig.json', text]]));
      expect(resolve('src/main.ts', './a')).toEqual(INTERNAL('src/a.ts'));
      expect(resolve('src/main.ts', '@/a')).toEqual(PACKAGE('@/a'));
    }
  });

  it('does not loop on configs that extend each other', () => {
    const resolve = scripts(['src/a.ts'], {
      'tsconfig.json': { extends: './other.json' },
      'other.json': { extends: './tsconfig.json', compilerOptions: { baseUrl: 'src' } },
    });

    expect(resolve('main.ts', 'a')).toEqual(INTERNAL('src/a.ts'));
  });
});

describe('tsconfig parsing', () => {
  it('accepts comments and trailing commas', () => {
    const text = `{
      // line comment
      "compilerOptions": {
        /* block
           comment */
        "baseUrl": "./src", // trailing
        "paths": { "@/*": ["*"], },
      },
    }`;

    expect(parseJsonWithComments(text)).toEqual({
      compilerOptions: { baseUrl: './src', paths: { '@/*': ['*'] } },
    });
  });

  it('leaves what looks like a comment inside a string alone', () => {
    expect(parseJsonWithComments('{"a": "http://x/*y*/", "b": "q\\"//z"}')).toEqual({
      a: 'http://x/*y*/',
      b: 'q"//z',
    });
  });

  it('returns null for anything that is not JSON', () => {
    expect(parseJsonWithComments('{ nope')).toBeNull();
    expect(parseJsonWithComments('')).toBeNull();
  });

  it('knows which files are project configs', () => {
    expect(isScriptConfig('tsconfig.json')).toBe(true);
    expect(isScriptConfig('apps/web/tsconfig.app.json')).toBe(true);
    expect(isScriptConfig('jsconfig.json')).toBe(true);
    expect(isScriptConfig('packages/x/tsconfig.build.json')).toBe(true);
    expect(isScriptConfig('package.json')).toBe(false);
    expect(isScriptConfig('src/mytsconfig.json')).toBe(false);
    expect(isScriptConfig('tsconfig.json.bak')).toBe(false);
  });
});

describe('Python imports', () => {
  const FILES = [
    'app/__init__.py',
    'app/models.py',
    'app/views.py',
    'app/util/__init__.py',
    'app/util/text.py',
    'app/util/deep/more.py',
    'tool.py',
    'stubs/typed.pyi',
    'backend/src/core/engine.py',
    'backend/tests/test_engine.py',
    'backend/shared.py',
  ];
  const resolve = createPyResolver(new Set(FILES));

  it('resolves relative imports from the package of the importing file', () => {
    expect(resolve('app/views.py', '.models', 'User')).toEqual(INTERNAL('app/models.py'));
    expect(resolve('app/views.py', '.util.text', 'slugify')).toEqual(INTERNAL('app/util/text.py'));
    expect(resolve('app/util/text.py', '..models', 'User')).toEqual(INTERNAL('app/models.py'));
    expect(resolve('app/util/deep/more.py', '...models', 'User')).toEqual(
      INTERNAL('app/models.py'),
    );
    expect(resolve('app/util/text.py', '.', null)).toEqual(INTERNAL('app/util/__init__.py'));
  });

  it('leads a from-import to the submodule when the name is one, and to the package otherwise', () => {
    expect(resolve('app/views.py', '.', 'models')).toEqual(INTERNAL('app/models.py'));
    expect(resolve('app/views.py', '.', 'util')).toEqual(INTERNAL('app/util/__init__.py'));
    expect(resolve('app/views.py', '.', 'something')).toEqual(INTERNAL('app/__init__.py'));
    expect(resolve('tool.py', 'app.util', 'text')).toEqual(INTERNAL('app/util/text.py'));
    expect(resolve('tool.py', 'app.util', 'helper')).toEqual(INTERNAL('app/util/__init__.py'));
  });

  it('resolves absolute imports from the directories above the importing file', () => {
    expect(resolve('tool.py', 'app.models', null)).toEqual(INTERNAL('app/models.py'));
    expect(resolve('app/views.py', 'app.util.text', null)).toEqual(INTERNAL('app/util/text.py'));
    expect(resolve('app/views.py', 'app', null)).toEqual(INTERNAL('app/__init__.py'));
    // A module beside the importing file, as when the file is run as a script.
    expect(resolve('app/views.py', 'models', null)).toEqual(INTERNAL('app/models.py'));
    expect(resolve('backend/tests/test_engine.py', 'shared', null)).toEqual(
      INTERNAL('backend/shared.py'),
    );
  });

  it('looks in a src directory beside each of those', () => {
    expect(resolve('backend/tests/test_engine.py', 'core.engine', 'run')).toEqual(
      INTERNAL('backend/src/core/engine.py'),
    );
    expect(resolve('backend/tests/test_engine.py', 'core', 'engine')).toEqual(
      INTERNAL('backend/src/core/engine.py'),
    );
  });

  it('finds a module in a directory without __init__.py, and type stubs', () => {
    expect(resolve('tool.py', 'app.util.deep.more', null)).toEqual(
      INTERNAL('app/util/deep/more.py'),
    );
    expect(resolve('tool.py', 'stubs.typed', null)).toEqual(INTERNAL('stubs/typed.pyi'));
  });

  it('records a module found nowhere as an external package, by its first name', () => {
    expect(resolve('app/views.py', 'os', null)).toEqual(PACKAGE('os'));
    expect(resolve('app/views.py', 'os.path', 'join')).toEqual(PACKAGE('os'));
    expect(resolve('app/views.py', 'django.db.models', 'Model')).toEqual(PACKAGE('django'));
  });

  it('reports a missing module of the project, or a relative import that leads nowhere, as leading nowhere', () => {
    expect(resolve('tool.py', 'app.missing', 'thing')).toEqual(NOWHERE);
    expect(resolve('app/views.py', '.missing', 'thing')).toEqual(NOWHERE);
    expect(resolve('tool.py', '..above', 'thing')).toEqual(NOWHERE);
    // A directory with Python files but no `__init__.py` is a package with no file of its own.
    expect(resolve('tool.py', 'stubs', null)).toEqual(NOWHERE);
  });
});

describe('the import resolver', () => {
  const resolve = createImportResolver({
    paths: new Set([
      'src/a.ts',
      'src/b.ts',
      'pkg/__init__.py',
      'pkg/mod.py',
      'main.py',
      'notes.md',
    ]),
    configs: new Map(),
  });

  it('applies the rules of the language of the importing file', () => {
    expect(resolve('src/a.ts', { specifier: './b', importedNames: ['x'] })).toEqual(
      INTERNAL('src/b.ts'),
    );
    expect(resolve('main.py', { specifier: 'pkg', importedNames: ['mod'] })).toEqual(
      INTERNAL('pkg/mod.py'),
    );
    expect(resolve('main.py', { specifier: 'pkg', importedNames: ['mod as m'] })).toEqual(
      INTERNAL('pkg/mod.py'),
    );
    expect(resolve('main.py', { specifier: 'pkg', importedNames: ['*'] })).toEqual(
      INTERNAL('pkg/__init__.py'),
    );
    expect(resolve('main.py', { specifier: 'pkg.mod', importedNames: ['* as m'] })).toEqual(
      INTERNAL('pkg/mod.py'),
    );
    expect(resolve('main.py', { specifier: 'pkg.mod', importedNames: [] })).toEqual(
      INTERNAL('pkg/mod.py'),
    );
  });

  it('resolves nothing for a file of a language it has no rules for', () => {
    expect(resolve('notes.md', { specifier: './a', importedNames: [] })).toEqual(NOWHERE);
  });
});
