import { describe, expect, it } from 'vitest';
import { detectLanguage, inspectContent, skipReasonForPath } from './filter.js';

const MAX = 512 * 1024;

function reason(path: string, size = 100): string | null {
  return skipReasonForPath(path, size, MAX);
}

describe('skipReasonForPath', () => {
  it('accepts ordinary source files', () => {
    expect(reason('src/index.ts')).toBeNull();
    expect(reason('README.md')).toBeNull();
    expect(reason('Dockerfile')).toBeNull();
    expect(reason('.github/workflows/ci.yml')).toBeNull();
    expect(reason('docs/environment.md')).toBeNull();
  });

  it.each([
    'node_modules/react/index.js',
    'packages/web/node_modules/left-pad/index.js',
    'vendor/github.com/pkg/errors/errors.go',
    'dist/bundle.js',
    'build/output.js',
    'out/main.js',
    'target/classes/App.java',
    'coverage/lcov.info',
    'app/__pycache__/module.py',
    '.next/server/page.js',
    '.venv/lib/site.py',
    '.git/config',
    '.idea/workspace.xml',
    '.vscode/settings.json',
  ])('skips %s as an excluded directory', (path) => {
    expect(reason(path)).toBe('excluded_directory');
  });

  it('judges directories by whole path segments, and not the file name itself', () => {
    expect(reason('src/builder/index.ts')).toBeNull();
    expect(reason('distribution/readme.md')).toBeNull();
    // A file that merely has the name of an excluded directory.
    expect(reason('scripts/build')).toBeNull();
    expect(reason('src/vendor.ts')).toBeNull();
  });

  it.each([
    '.env',
    '.env.local',
    '.env.production',
    'config/.ENV',
    'certs/server.pem',
    'certs/server.key',
    'keystore.p12',
    'signing.pfx',
    'release.jks',
    'debug.keystore',
    'id_rsa',
    'id_rsa.pub',
    '.ssh/id_ed25519',
    'credentials.json',
    'gcp-credentials-prod.json',
    '.npmrc',
    '.netrc',
    '.pypirc',
    '.htpasswd',
  ])('skips %s as a file that may hold secrets', (path) => {
    expect(reason(path)).toBe('secret_file');
  });

  it('leaves out every file whose name starts with .env, examples included', () => {
    expect(reason('.env.example')).toBe('secret_file');
  });

  it('does not mistake look-alikes for secret files', () => {
    expect(reason('src/env.ts')).toBeNull();
    expect(reason('src/keyboard.ts')).toBeNull();
    expect(reason('docs/credentials.md')).toBeNull();
    expect(reason('src/pem.ts')).toBeNull();
  });

  it.each([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'apps/web/package-lock.json',
    'Cargo.lock',
    'Gemfile.lock',
    'poetry.lock',
    'composer.lock',
    'go.sum',
    'bun.lockb',
  ])('skips %s as a lockfile', (path) => {
    expect(reason(path)).toBe('lockfile');
  });

  it.each(['public/app.min.js', 'public/site.min.css', 'public/app.js.map', 'test/a.test.ts.snap'])(
    'skips %s as generated',
    (path) => {
      expect(reason(path)).toBe('generated');
    },
  );

  it.each([
    'logo.png',
    'photo.JPG',
    'fonts/inter.woff2',
    'release.zip',
    'manual.pdf',
    'lib/native.so',
    'model.onnx',
    'data.sqlite',
  ])('skips %s as binary by its extension', (path) => {
    expect(reason(path)).toBe('binary');
  });

  it('skips a file over the size limit, and keeps one exactly at it', () => {
    expect(skipReasonForPath('src/big.ts', MAX + 1, MAX)).toBe('too_large');
    expect(skipReasonForPath('src/big.ts', MAX, MAX)).toBeNull();
    expect(skipReasonForPath('src/big.ts', 2000, 1024)).toBe('too_large');
  });

  it('gives the first rule that applies', () => {
    // A secret file inside an excluded directory, far over the size limit.
    expect(skipReasonForPath('node_modules/pkg/.env', MAX * 2, MAX)).toBe('excluded_directory');
    expect(skipReasonForPath('certs/server.pem', MAX * 2, MAX)).toBe('secret_file');
    expect(skipReasonForPath('assets/video.mp4', MAX * 2, MAX)).toBe('binary');
  });
});

describe('inspectContent', () => {
  it('accepts text and counts its lines', () => {
    expect(inspectContent(Buffer.from('a\nb\nc\n'))).toEqual({ skipReason: null, lineCount: 3 });
    expect(inspectContent(Buffer.from('a\nb\nc'))).toEqual({ skipReason: null, lineCount: 3 });
    expect(inspectContent(Buffer.from('one line'))).toEqual({ skipReason: null, lineCount: 1 });
    expect(inspectContent(Buffer.from('\n'))).toEqual({ skipReason: null, lineCount: 1 });
  });

  it('accepts an empty file with zero lines', () => {
    expect(inspectContent(Buffer.alloc(0))).toEqual({ skipReason: null, lineCount: 0 });
  });

  it('treats a null byte near the start as binary', () => {
    const content = Buffer.concat([Buffer.from('MZ'), Buffer.from([0, 1, 2]), Buffer.from('rest')]);
    expect(inspectContent(content)).toEqual({ skipReason: 'binary', lineCount: 0 });
  });

  it('looks for null bytes only in the first 8 KB', () => {
    const content = Buffer.concat([Buffer.from('line\n'.repeat(2000)), Buffer.from([0])]);
    expect(content.length).toBeGreaterThan(8 * 1024);
    expect(inspectContent(content).skipReason).toBeNull();
  });

  it.each([
    '// @generated by protoc-gen-ts\nexport const a = 1;\n',
    '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage main\n',
    '# This file is automatically generated by the build.\nx = 1\n',
    '/* AUTO-GENERATED FILE. DO NOT MODIFY. */\nclass R {}\n',
    '// This file was auto-generated from schema.graphql\nexport {};\n',
  ])('skips a file with a generated marker in its first lines: %j', (text) => {
    expect(inspectContent(Buffer.from(text)).skipReason).toBe('generated');
  });

  it('ignores a generated marker further down the file', () => {
    const text = `${'const x = 1;\n'.repeat(12)}// @generated\n`;
    expect(inspectContent(Buffer.from(text)).skipReason).toBeNull();
  });

  it('does not take an email address or a similar word for a marker', () => {
    expect(
      inspectContent(Buffer.from('// contact: bot@generated.example\n')).skipReason,
    ).toBeNull();
    expect(inspectContent(Buffer.from('const regenerated = true;\n')).skipReason).toBeNull();
  });

  it('skips content whose lines average more than 500 characters as minified', () => {
    const minified = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}\n`;
    expect(inspectContent(Buffer.from(minified))).toEqual({ skipReason: 'minified', lineCount: 2 });
  });

  it('keeps a file with one long line among many short ones', () => {
    const text = `${'short line\n'.repeat(50)}${'x'.repeat(2000)}\n`;
    expect(inspectContent(Buffer.from(text)).skipReason).toBeNull();
  });
});

describe('detectLanguage', () => {
  it.each([
    ['src/index.ts', 'TypeScript'],
    ['src/App.tsx', 'TypeScript'],
    ['lib/util.mjs', 'JavaScript'],
    ['app/main.py', 'Python'],
    ['cmd/server/main.go', 'Go'],
    ['src/lib.rs', 'Rust'],
    ['src/Main.java', 'Java'],
    ['include/api.h', 'C'],
    ['src/engine.cpp', 'C++'],
    ['Program.CS', 'C#'],
    ['README.md', 'Markdown'],
    ['config.yaml', 'YAML'],
    ['schema.prisma', 'Prisma'],
    ['Dockerfile', 'Dockerfile'],
    ['docker/Dockerfile', 'Dockerfile'],
    ['Makefile', 'Makefile'],
    ['CMakeLists.txt', 'CMake'],
    ['Gemfile', 'Ruby'],
  ])('recognises %s as %s', (path, language) => {
    expect(detectLanguage(path)).toBe(language);
  });

  it('gives null for names it does not know', () => {
    expect(detectLanguage('LICENSE')).toBeNull();
    expect(detectLanguage('notes.txt')).toBeNull();
    expect(detectLanguage('.gitignore')).toBeNull();
    expect(detectLanguage('src/ts')).toBeNull();
  });
});
