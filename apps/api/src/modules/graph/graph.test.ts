import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyseRepository, describeEdges, type AnalysedFile } from '../../../test/graph.js';

const FIXTURE = fileURLToPath(new URL('../../../test/fixtures/graph/repo/', import.meta.url));

/** The fixture repository as `path → text`; its files end in `.txt` so the tooling leaves them alone. */
async function readFixture(): Promise<Record<string, string>> {
  const sources: Record<string, string> = {};
  const entries = await readdir(FIXTURE, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.txt')) {
      continue;
    }
    const absolute = path.join(entry.parentPath, entry.name);
    const relative = path.relative(FIXTURE, absolute).split(path.sep).join('/');
    sources[relative.slice(0, -'.txt'.length)] = await readFile(absolute, 'utf8');
  }
  return sources;
}

let files: AnalysedFile[];

beforeAll(async () => {
  files = await analyseRepository(await readFixture());
});

function fileAt(filePath: string): AnalysedFile {
  const file = files.find((candidate) => candidate.path === filePath);
  if (file === undefined) {
    throw new Error(`No parsed file at ${filePath}`);
  }
  return file;
}

/** `specifier -> where it leads` for every import of a file. */
function importsOf(filePath: string): string[] {
  return fileAt(filePath).dependencies.map((dependency) => {
    const target =
      dependency.targetPath ??
      (dependency.isExternal ? `package ${dependency.externalPackage ?? '(none)'}` : 'nowhere');
    return `${dependency.specifier} -> ${target}`;
  });
}

/** `name -> target (resolution)` for every use of a name in a file. */
function referencesOf(filePath: string): string[] {
  return fileAt(filePath).references.map(
    (reference) =>
      `${reference.kind} ${reference.name} -> ${reference.target ?? '-'} (${reference.resolution})`,
  );
}

describe('the fixture repository', () => {
  it('has the recorded edges', async () => {
    await expect(describeEdges(files)).toMatchFileSnapshot(
      '../../../test/fixtures/graph/edges.golden.txt',
    );
  });

  it('resolves TypeScript imports: relative, written as .js, aliases, packages, broken ones', () => {
    expect(importsOf('web/src/main.ts')).toEqual([
      'react -> package react',
      'node:fs/promises -> package node:fs',
      'lodash/merge -> package lodash',
      '@scope/validation/zod -> package @scope/validation',
      './app.js -> web/src/app.ts',
      '@/lib/math -> web/src/lib/math.ts',
      '@math -> web/src/lib/math.ts',
      // An alias of the project that leads to no file is broken, not a package.
      '@/lib/gone -> nowhere',
      './missing -> nowhere',
      './styles.css -> web/src/styles.css',
      './lazy -> web/src/lazy.ts',
    ]);
  });

  it('resolves a directory to its index file and CommonJS requires like imports', () => {
    expect(importsOf('web/src/app.ts')).toContain('./lib -> web/src/lib/index.ts');
    expect(importsOf('web/legacy/init.js')).toEqual([
      '../src/lib/math -> web/src/lib/math.ts',
      '../src/lib -> web/src/lib/index.ts',
      'path -> package path',
    ]);
  });

  it('records re-exports as dependencies of the file that passes them on', () => {
    expect(fileAt('web/src/lib/index.ts').dependencies).toMatchObject([
      { kind: 'reexport', importedNames: ['add'], targetPath: 'web/src/lib/math.ts' },
      { kind: 'reexport', importedNames: ['*'], targetPath: 'web/src/lib/calculator.ts' },
      { kind: 'reexport', importedNames: ['* as shapes'], targetPath: 'web/src/lib/types.ts' },
    ]);
  });

  it('follows names through a barrel file to where they are defined', () => {
    const references = referencesOf('web/src/app.ts');

    // `add as plus` and `Calculator` come through `lib/index.ts`.
    expect(references).toContain('call plus -> web/src/lib/math.ts#add (import_resolved)');
    expect(references).toContain(
      'instantiate Calculator -> web/src/lib/calculator.ts#Calculator (import_resolved)',
    );
    expect(references).toContain(
      'call Calculator.create -> web/src/lib/calculator.ts#Calculator.create (import_resolved)',
    );
    // `export * as shapes` makes a module of the name.
    expect(references).toContain(
      'type_ref shapes.Shape -> web/src/lib/types.ts#Shape (import_resolved)',
    );
    expect(references).toContain('call math.add -> web/src/lib/math.ts#add (import_resolved)');
  });

  it('finds what a file defines itself, and members through this', () => {
    const references = referencesOf('web/src/app.ts');

    expect(references).toContain('extends Base -> web/src/app.ts#Base (same_file)');
    expect(references).toContain('call describeShape -> web/src/app.ts#describeShape (same_file)');
    expect(references).toContain('call this.draw -> web/src/app.ts#App.draw (same_file)');
    // `render` is inherited: not found without following the class hierarchy.
    expect(references).toContain('call this.render -> - (unresolved)');
  });

  it('tells implementing a type from mentioning it', () => {
    const references = referencesOf('web/src/app.ts');

    expect(references).toContain(
      'implements Shape -> web/src/lib/types.ts#Shape (import_resolved)',
    );
    expect(references).toContain('type_ref Id -> web/src/lib/types.ts#Id (import_resolved)');
    expect(references).toContain('type_ref Shape -> web/src/lib/types.ts#Shape (import_resolved)');
  });

  it('links a default import to the default export', () => {
    expect(referencesOf('web/src/lib/calculator.ts')).toContain(
      'call multiply -> web/src/lib/math.ts#multiply (import_resolved)',
    );
    expect(referencesOf('web/src/main.ts')).toContain(
      'call multiply -> web/src/lib/math.ts#multiply (import_resolved)',
    );
  });

  it('leaves what comes from a package or from a broken import unresolved', () => {
    const references = referencesOf('web/src/main.ts');

    expect(references).toContain('call readFile -> - (unresolved)');
    expect(references).toContain('call merge -> - (unresolved)');
    expect(references).toContain('call React.createElement -> - (unresolved)');
    expect(references).toContain('call z.object -> - (unresolved)');
    expect(references).toContain('call gone -> - (unresolved)');
    expect(references).toContain('call nothing -> - (unresolved)');
  });

  it('matches a name that is neither imported nor defined to the one symbol that has it', () => {
    // `legacyInit` is exported from one file of the repository and imported nowhere.
    expect(referencesOf('web/src/main.ts')).toContain(
      'call legacyInit -> web/legacy/init.js#legacyInit (name_match)',
    );
  });

  it('does not record calls on values of unknown type, parameters or local variables', () => {
    const names = fileAt('web/src/main.ts').references.map((reference) => reference.name);

    expect(names).not.toContain('app.start');
    expect(names).not.toContain('console.log');
    expect(fileAt('web/src/app.ts').references.map((reference) => reference.name)).not.toContain(
      'calculator.sum',
    );
    expect(fileAt('service/app/views.py').references.map((reference) => reference.name)).toEqual(
      expect.not.arrayContaining(['render', 'first.save']),
    );
  });

  it('treats rendering a component as a use of it', () => {
    expect(referencesOf('web/src/View.tsx')).toEqual([
      'call Panel -> web/src/Panel.tsx#Panel (import_resolved)',
      'call ui.Panel -> web/src/Panel.tsx#Panel (import_resolved)',
      'call Unknown -> - (unresolved)',
    ]);
  });

  it('follows CommonJS bindings', () => {
    expect(referencesOf('web/legacy/init.js')).toEqual([
      'call add -> web/src/lib/math.ts#add (import_resolved)',
      'call lib.add -> web/src/lib/math.ts#add (import_resolved)',
      'call path.join -> - (unresolved)',
    ]);
  });

  it('resolves Python imports: relative, absolute, submodules, src layout, packages', () => {
    expect(importsOf('service/app/views.py')).toEqual([
      'os -> package os',
      'app.util.text -> service/app/util/text.py',
      // `from . import models` leads to the submodule, not to the package.
      '. -> service/app/models.py',
      '.models -> service/app/models.py',
      'app -> service/app/__init__.py',
      'app.util.text -> service/app/util/text.py',
      'app.util -> service/app/util/text.py',
    ]);
    expect(importsOf('service/tests/test_views.py')).toEqual([
      'requests -> package requests',
      'app.views -> service/app/views.py',
      // `app` is part of the project, so a module missing from it is a broken import.
      'app.missing -> nowhere',
      'pkg.core -> service/src/pkg/core.py',
    ]);
    expect(importsOf('service/scripts/run.py')).toEqual([
      'pkg.core -> service/src/pkg/core.py',
      'pkg -> service/src/pkg/core.py',
    ]);
  });

  it('follows Python names through modules, aliases and package re-exports', () => {
    const references = referencesOf('service/app/views.py');

    expect(references).toContain(
      'call models.User -> service/app/models.py#User (import_resolved)',
    );
    expect(references).toContain('call U -> service/app/models.py#User (import_resolved)');
    // `from app import User`: `app/__init__.py` imports it from `.models`.
    expect(references).toContain('call User -> service/app/models.py#User (import_resolved)');
    expect(references).toContain(
      'call slugify -> service/app/util/text.py#slugify (import_resolved)',
    );
    expect(references).toContain(
      'call app.util.text.slugify -> service/app/util/text.py#slugify (import_resolved)',
    );
    expect(references).toContain(
      'call text_module.slugify -> service/app/util/text.py#slugify (import_resolved)',
    );
    expect(references).toContain('call os.getcwd -> - (unresolved)');
    // Not imported, not defined here, and one function in the repository has the name.
    expect(references).toContain('call shout -> service/app/util/text.py#shout (name_match)');
  });

  it('finds Python methods through self, and base classes', () => {
    expect(referencesOf('service/app/models.py')).toEqual([
      'extends Base -> service/app/models.py#Base (same_file)',
      // Inherited from `Base`.
      'call self.validate -> - (unresolved)',
      'call self.touch -> service/app/models.py#User.touch (same_file)',
    ]);
  });

  it('says in which symbol a name is used', () => {
    const file = fileAt('web/src/lib/calculator.ts');
    const where = file.references.map(
      (reference) =>
        `${reference.symbol === null ? '(top level)' : (file.symbols[reference.symbol]?.qualifiedName ?? '?')} uses ${reference.name}`,
    );

    expect(where).toEqual([
      'Calculator.create uses Calculator',
      'Calculator.create uses Calculator',
      'Calculator.sum uses add',
      'Calculator.product uses multiply',
    ]);
    expect(
      fileAt('service/scripts/run.py').references.map((reference) => reference.symbol),
    ).toEqual([null, null]);
  });
});
