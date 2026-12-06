import type { SkipReason } from '@codeatlas/shared';

/**
 * Decides which files of a repository are worth indexing. The rules run cheapest first:
 * the ones here that look only at a file's path and size are applied before any content
 * is kept, so excluded files (credentials in particular) are never written anywhere.
 */

/** Directories whose content is dependencies, build output or tooling state. */
const EXCLUDED_DIRECTORIES = new Set([
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '.git',
  '.idea',
  '.vscode',
  '.gradle',
  '.cache',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
]);

/** File names that typically hold credentials. */
const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..*)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/i,
  /credentials.*\.json$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^\.htpasswd$/i,
];

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'composer.lock',
  'gemfile.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'go.sum',
]);

/** Output of a tool rather than something a person wrote. */
const GENERATED_FILE_PATTERNS: readonly RegExp[] = [/\.min\.(?:js|css)$/i, /\.map$/i, /\.snap$/i];

// prettier-ignore
const BINARY_EXTENSIONS = new Set([
  // images
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'webp', 'avif', 'tif', 'tiff', 'psd', 'heic',
  // audio and video
  'mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'mp4', 'mov', 'avi', 'mkv', 'webm',
  // archives
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar', 'war', 'ear',
  // documents
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods',
  // fonts
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  // compiled code and data
  'exe', 'dll', 'so', 'dylib', 'a', 'o', 'obj', 'lib', 'class', 'pyc', 'pyo', 'wasm', 'bin',
  'dat', 'db', 'sqlite', 'sqlite3', 'parquet', 'npy', 'npz', 'pkl', 'onnx', 'pt', 'h5',
]);

/** Extension (lower case, without the dot) to a language name. */
const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  pyi: 'Python',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  scala: 'Scala',
  rb: 'Ruby',
  php: 'PHP',
  cs: 'C#',
  c: 'C',
  h: 'C',
  cc: 'C++',
  cpp: 'C++',
  cxx: 'C++',
  hpp: 'C++',
  swift: 'Swift',
  m: 'Objective-C',
  dart: 'Dart',
  lua: 'Lua',
  r: 'R',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  ps1: 'PowerShell',
  sql: 'SQL',
  html: 'HTML',
  htm: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  vue: 'Vue',
  svelte: 'Svelte',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  md: 'Markdown',
  mdx: 'Markdown',
  rst: 'reStructuredText',
  tf: 'Terraform',
  proto: 'Protocol Buffers',
  graphql: 'GraphQL',
  gql: 'GraphQL',
  prisma: 'Prisma',
};

const LANGUAGE_BY_FILE_NAME: Readonly<Record<string, string>> = {
  dockerfile: 'Dockerfile',
  makefile: 'Makefile',
  'cmakelists.txt': 'CMake',
  gemfile: 'Ruby',
  rakefile: 'Ruby',
};

/** How much of a file is inspected for the binary and generated-file checks. */
const SNIFF_BYTES = 8 * 1024;
/** A file whose lines average more than this is treated as minified. */
const MINIFIED_AVERAGE_LINE_LENGTH = 500;

const GENERATED_MARKERS: readonly RegExp[] = [
  // Not preceded by a word character, so an email address is not taken for the marker.
  /(?:^|[^\w.])@generated\b/m,
  /\bcode generated\b.*\bdo not edit\b/i,
  /\bauto-?generated\b.*\bdo not (?:edit|modify)\b/i,
  /\bthis file (?:is|was) (?:auto-?|automatically )generated\b/i,
];

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** The language a file is written in, judged by its name alone; `null` if unknown. */
export function detectLanguage(path: string): string | null {
  const name = fileName(path);
  return (
    LANGUAGE_BY_FILE_NAME[name.toLowerCase()] ?? LANGUAGE_BY_EXTENSION[extension(name)] ?? null
  );
}

/**
 * The rules that need only a path and a size. Returns why the file is left out, or `null`
 * if its content should be looked at.
 */
export function skipReasonForPath(
  path: string,
  sizeBytes: number,
  maxFileBytes: number,
): SkipReason | null {
  const segments = path.split('/');
  const name = segments[segments.length - 1] ?? '';

  if (segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORIES.has(segment))) {
    return 'excluded_directory';
  }
  if (SECRET_FILE_PATTERNS.some((pattern) => pattern.test(name))) {
    return 'secret_file';
  }
  if (LOCKFILES.has(name.toLowerCase())) {
    return 'lockfile';
  }
  if (GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(name))) {
    return 'generated';
  }
  if (BINARY_EXTENSIONS.has(extension(name))) {
    return 'binary';
  }
  if (sizeBytes > maxFileBytes) {
    return 'too_large';
  }
  return null;
}

export interface ContentVerdict {
  skipReason: SkipReason | null;
  lineCount: number;
}

/** The rules that need the content: binary data, generated-file markers, minified code. */
export function inspectContent(content: Uint8Array): ContentVerdict {
  const head = content.subarray(0, SNIFF_BYTES);
  if (head.includes(0)) {
    return { skipReason: 'binary', lineCount: 0 };
  }

  let newlines = 0;
  for (const byte of content) {
    if (byte === 0x0a) {
      newlines += 1;
    }
  }
  const endsWithNewline = content.length > 0 && content[content.length - 1] === 0x0a;
  const lineCount = content.length === 0 ? 0 : newlines + (endsWithNewline ? 0 : 1);

  // Only the first lines are read as text; a marker further down is somebody quoting one.
  const firstLines = Buffer.from(head).toString('utf8').split('\n', 10).join('\n');
  if (GENERATED_MARKERS.some((marker) => marker.test(firstLines))) {
    return { skipReason: 'generated', lineCount };
  }

  if (lineCount > 0 && content.length / lineCount > MINIFIED_AVERAGE_LINE_LENGTH) {
    return { skipReason: 'minified', lineCount };
  }

  return { skipReason: null, lineCount };
}
