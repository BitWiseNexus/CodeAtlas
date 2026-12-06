import { readFileSync } from 'node:fs';
import { z } from 'zod';

const packageJsonSchema = z.object({ version: z.string() });

/** `package.json` is two levels above this file in both `src/lib` and `dist/lib`. */
const packageJsonUrl = new URL('../../package.json', import.meta.url);

/** Version of the API package, read once at startup. */
export const apiVersion = packageJsonSchema.parse(
  JSON.parse(readFileSync(packageJsonUrl, 'utf8')),
).version;
