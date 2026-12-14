# CodeAtlas

AI-powered GitHub repository intelligence. CodeAtlas connects to a GitHub repository, indexes its code into symbols, dependency relationships and embeddings, and answers questions about it with references to the actual files and lines.

> **Status: early development.** You can sign in with GitHub, connect repositories (ones the GitHub App is installed on, or public ones by address) and have them indexed: a background worker downloads a snapshot of the tracked branch, decides which files are worth indexing, parses TypeScript, JavaScript and Python into symbols, splits every indexed file into chunks, and works out which file imports which and which symbol uses which. A file explorer shows the result, and a search page finds code by its words and names and, with a Gemini API key, by its meaning. With a key, a chat page answers questions about a repository, streamed, with citations that open the files and lines the answer rests on. Repositories stay up to date by syncing only what changed: on demand, hourly, and, with the GitHub App's webhook turned on, on every push (the webhook has been tested with signed test deliveries, not yet with real ones from GitHub). Embedding, search by meaning and answering questions have been run against the real Gemini API on a small repository; how the app behaves when the quota runs out has only been exercised in tests so far. The other AI features are not implemented yet.

## Stack

| Layer          | Technology                                                                 |
| -------------- | -------------------------------------------------------------------------- |
| Web            | React, Vite, TypeScript, Tailwind CSS, React Router, TanStack Query, Axios |
| API and worker | Node.js, Express, TypeScript, Zod, Pino, BullMQ, Tree-sitter (WebAssembly) |
| Data           | PostgreSQL with pgvector, Prisma, Redis                                    |
| Tooling        | npm workspaces, ESLint, Prettier, Vitest, Docker Compose                   |

## Repository layout

```
apps/
  api/        Express API (src/server.ts) and background worker (src/worker.ts)
    prisma/   Database schema and migrations
    test/     Integration test setup (test database, shared helpers)
  web/        React single-page app
packages/
  shared/     Zod schemas and types used by both apps
docker-compose.yml   PostgreSQL (pgvector) and Redis for local development
```

## Prerequisites

- Node.js 24 or newer (npm 11)
- Docker Desktop (or another Docker engine with Compose)

## Getting started

1. Install dependencies:

   ```sh
   npm install
   ```

2. Create your local environment file and review the values:

   ```sh
   cp .env.example .env
   ```

   On Windows PowerShell: `Copy-Item .env.example .env`

   Five values have no default and must be filled in before the API will start: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY` and `TOKEN_ENCRYPTION_KEY`. See [GitHub App setup](#github-app-setup). `GEMINI_API_KEY` is optional; see [Gemini API setup](#gemini-api-setup). So is `GITHUB_WEBHOOK_SECRET`; see [Webhooks](#webhooks).

3. Start PostgreSQL and Redis:

   ```sh
   docker compose up -d --wait
   ```

   They are published on `127.0.0.1:5433` and `127.0.0.1:6380` by default so they do not collide with services already running on the standard ports. If you change `POSTGRES_PORT`, `REDIS_PORT` or the database credentials in `.env`, change `DATABASE_URL` and `REDIS_URL` to match.

4. Apply the database migrations:

   ```sh
   npm run db:deploy
   ```

   Run this again whenever you pull changes that add a migration.

5. Start everything in watch mode:

   ```sh
   npm run dev
   ```

   | Process | Address                                                                 |
   | ------- | ----------------------------------------------------------------------- |
   | Web     | http://localhost:5173                                                   |
   | API     | http://localhost:3001/api/v1/health                                     |
   | Ready   | http://localhost:3001/api/v1/health/ready (checks PostgreSQL and Redis) |
   | Worker  | no port (logs to the same terminal)                                     |

   The web app proxies `/api` to the API, so the browser only talks to one origin. After signing in you land on the repositories page (`/repos`).

## GitHub App setup

CodeAtlas signs users in and reads repositories through a GitHub App. A GitHub App (rather than a classic OAuth App) is used because it can be limited to read-only access on the repositories you choose. Register one for local development:

1. On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill in the form:

   | Field                                                  | Value                                                                                         |
   | ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
   | GitHub App name                                        | Any unique name, for example `CodeAtlas (yourname, local)`                                    |
   | Homepage URL                                           | `http://localhost:5173`                                                                       |
   | Callback URL                                           | `http://localhost:5173/api/v1/auth/github/callback`                                           |
   | Expire user authorization tokens                       | Leave selected                                                                                |
   | Request user authorization (OAuth) during installation | Leave unselected                                                                              |
   | Enable Device Flow                                     | Leave unselected                                                                              |
   | Setup URL (optional)                                   | `http://localhost:5173/repos`, so GitHub returns you to CodeAtlas after installing the app    |
   | Webhook → Active                                       | Unselect for now; turn it on later as described under [Webhooks](#webhooks)                   |
   | Repository permissions                                 | **Contents**: Read-only, **Metadata**: Read-only, **Pull requests**: Read-only. Nothing else. |
   | Where can this GitHub App be installed?                | Only on this account                                                                          |

3. Create the app. On its settings page copy the **Client ID** (it starts with `Iv`; it is not the numeric App ID) into `GITHUB_APP_CLIENT_ID` in `.env`.
4. Click **Generate a new client secret** and copy it into `GITHUB_APP_CLIENT_SECRET`. GitHub shows it only once.
5. Generate an encryption key and put it in `TOKEN_ENCRYPTION_KEY`:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

6. Put the app's URL name in `GITHUB_APP_SLUG`. It is the last part of the **Public link** shown on the settings page: `https://github.com/apps/<slug>`.
7. Under **Private keys** click **Generate a private key**. GitHub downloads a `.pem` file. Encode it as base64 and put the single line it prints in `GITHUB_APP_PRIVATE_KEY`:

   ```sh
   node -e "console.log(require('fs').readFileSync(process.argv[1]).toString('base64'))" path/to/key.pem
   ```

   The value must stay on one line. If your terminal breaks it into several lines when you copy it, add `> key.b64` to the command, copy the line from that file, and delete the file afterwards.

   Treat it like a password. Once it is in `.env`, delete the `.pem` file.

8. Restart `npm run dev` and open http://localhost:5173. You are sent to the login page; **Sign in with GitHub** takes you to GitHub and back.
9. To connect a private repository, install the app: on the app's settings page choose **Install App**, pick your account, and select the repositories CodeAtlas may read. The **Connect repository** dialog in CodeAtlas links to the same page.

The callback URL must match exactly, including the port. It goes through the web app's address because the web dev server proxies `/api` to the API, which keeps the session cookie on a single origin.

## Webhooks

Optional. Without them CodeAtlas notices new commits within the hour, or at once when you press **Sync now**. With the GitHub App's webhook turned on, GitHub tells CodeAtlas about every push, and a sync starts within seconds. The webhook also tells CodeAtlas when the app is uninstalled or suspended, when a repository is taken out of the app's selection, renamed, transferred, or made private or public.

GitHub has to reach the API over the internet, which `localhost` is not. For local development, a [smee.io](https://smee.io) channel relays the deliveries:

> **Warning.** A smee channel is public to anyone who knows its address. What passes through it includes repository and owner names, branch names, the paths of changed files, commit messages, and the names and e-mail addresses of commit authors (never file contents or tokens). Keep the channel address to yourself, use it for local development only, and use a real public URL for anything else.

1. Open https://smee.io and choose **Start a new channel**. Copy the channel address (`https://smee.io/…`).
2. Generate a secret and put it in `GITHUB_WEBHOOK_SECRET` in `.env`:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. On your GitHub App's settings page, under **Webhook**:

   | Field               | Value                                     |
   | ------------------- | ----------------------------------------- |
   | Active              | Selected                                  |
   | Webhook URL         | The smee channel address                  |
   | Webhook secret      | The same value as `GITHUB_WEBHOOK_SECRET` |
   | SSL verification    | Enabled                                   |
   | Subscribe to events | **Push** and **Repository**               |

   Save. The app's existing read-only permissions are enough for both events; the installation events are sent to every GitHub App without subscribing. If GitHub offers a content type, choose `application/json`.

4. In a second terminal, install the smee client once and start it, forwarding to the API (not to the web app):

   ```sh
   npm install --global smee-client
   smee --url https://smee.io/<your-channel> --path /api/v1/webhooks/github --port 3001
   ```

5. Restart `npm run dev` so the API reads the secret.

Push a commit to the tracked branch of a connected repository: its page shows a new _Sync_ run and "Last push to … received" within seconds. The app's settings page on GitHub (**Advanced**) lists recent deliveries with CodeAtlas's answer to each and can send one again.

What CodeAtlas does with each event:

| Event                                 | What happens                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push to the tracked branch            | A sync of every connected copy of that repository (if a run is under way, right after it). Pushes to other branches, tags and branch deletions are ignored                      |
| App uninstalled or suspended          | Every repository connected through it is marked as no longer accessible. Unsuspending does not undo that: press **Check access again**, which asks GitHub with your sign-in     |
| Repository removed from the selection | That repository is marked as no longer accessible                                                                                                                               |
| Repository renamed or transferred     | Its name and address are updated                                                                                                                                                |
| Repository made private or public     | Its visibility is updated at once (a private repository needs your agreement to AI processing). One connected by address that becomes private is marked as no longer accessible |

Every delivery is checked against the secret before anything in it is read; anything unsigned or signed with another secret is refused. Each delivery is acted on once, however often GitHub sends it. Payloads are never stored or logged: CodeAtlas keeps the event name, GitHub's IDs and what it did, for 30 days. Without a secret the endpoint refuses every delivery.

Known gap: if you switch an installation from "All repositories" to "Only select repositories", GitHub does not say which repositories were left out, so CodeAtlas notices only when a run of them is started.

## Gemini API setup

Optional. Without a key CodeAtlas indexes repositories and searches them by words and names, and sends nothing to Google. With a key it also embeds the indexed code, which is what makes search by meaning work, and answers questions about it (see [Asking questions](#asking-questions)).

1. Create an API key at https://aistudio.google.com/apikey and put it in `GEMINI_API_KEY` in `.env`.
2. Open https://aistudio.google.com/rate-limit, find the embedding model (`gemini-embedding-2` unless you changed it) and copy its three limits into `.env`: requests per minute into `GEMINI_EMBED_RPM`, tokens per minute into `GEMINI_EMBED_TPM`, requests per day into `GEMINI_EMBED_RPD`. Google does not publish the free-tier numbers, and they can differ between accounts and change. The defaults in `.env.example` are what a free-tier account showed for the three default models in December 2026. The limits belong to your Google project: anything else that uses the same project, such as the AI Studio playground, spends the same quota without CodeAtlas knowing. Set a limit too high and Google will refuse requests; too low and embedding takes longer than it needs to.
3. Restart `npm run dev`. The worker checks at startup that the configured models exist and logs the result; a refused key is reported there.
4. Press **Re-index** on a repository. Its code is embedded after the index is stored; the page shows the progress.

**What is sent to Google, and when.** The text of indexed chunks (after the redaction described under [Parsing and chunking](#parsing-and-chunking)) together with each chunk's file path and symbol name, and the text you type into the search box. For each question you ask: the question, up to six earlier messages of the same conversation, the repository's name, description, languages and top-level folder names, and the redacted text of the chunks chosen to answer it (about 24,000 tokens at most). For each architecture diagram that is named (see [Architecture diagrams](#architecture-diagrams)): the repository's name, the directory paths of the diagram with their file counts and the import counts between them, and the names of the most used external packages; no code. For each impact analysis you ask to have explained (see [Impact analysis](#impact-analysis)): the repository's name, the paths of the changed and the nearest affected files, which imports which, and the names of the symbols they use; no code. A public repository is embedded at its next index run once a key is configured. A private repository is embedded, searched by meaning and asked about only after you have agreed to AI processing for it. On Gemini's free tier, Google may use what it receives to improve its products; on the paid tier it says it does not. Check Google's current terms before sending code you are not free to share.

**Quota.** CodeAtlas keeps count of its own requests and stays under the limits you configured, leaving a fifth of them free for searches while a repository is being embedded. When the quota for the minute or the day is used up, embedding pauses and continues by itself when the quota resets (the daily one at midnight Pacific time); the repository page says until when it is waiting. Google counts every chunk as one request, so with the free-tier limits above a repository embeds at about 80 chunks a minute and 800 a day (a chunk is roughly 20 lines of code); a large repository takes several days. Meanwhile it can be browsed and searched: by words and names in full, by meaning in what has been embedded so far.

## Connecting repositories

**Connect repository** on the repositories page offers two ways:

- **From the GitHub App.** Lists the repositories of the accounts where the app is installed and that you can access on GitHub. This is the only way to connect a private repository. Search looks through up to 2,000 repositories of an account.
- **Public repository address.** Accepts `https://github.com/owner/name` or `owner/name` for any public repository; the app does not need to be installed on it.

Connecting stores the repository's metadata (name, visibility, default branch, description, main language) and starts its first index run. The stored visibility is brought up to date whenever CodeAtlas asks GitHub about the repository again: before a run you start by hand, and when you open the list of repositories to connect; with [webhooks](#webhooks) on, also as soon as it changes. A repository made private on GitHub is then treated as private, including the agreement below; without webhooks, CodeAtlas does not notice the change between those moments. **Disconnect** removes everything CodeAtlas stored about the repository and changes nothing on GitHub.

The AI features (so far: embedding the code so that it can be searched by meaning, and answering questions about it) work by sending parts of a repository's code to Google's Gemini API. For a private repository CodeAtlas asks for your agreement first; you can connect without agreeing, and the AI features then stay off for that repository until you agree from its card. If you agree after the repository was indexed, press **Re-index** to have it embedded. Withdrawing the agreement stops any further sending and the use of what was embedded; it cannot take back what was already sent.

## Indexing

Indexing runs in the worker process, which `npm run dev` starts together with the API. A run is started when a repository is connected, and again whenever you press **Sync now** or **Re-index** on the repository's page (`/repos/<id>`, reached by clicking its name). The page shows the progress while the run is under way, the result, and the recent runs, each marked _Full index_ or _Sync_.

There are two kinds of run:

- **Full index** (the first run, and **Re-index**) downloads the whole snapshot of the tracked branch, as described below.
- **Sync** (**Sync now**, shown once a repository has an index) asks GitHub for the list of files at the branch's newest commit and reads only the files whose content changed since the last index, each checked against its git hash. Everything after that is the same as in a full index, so both give the same result. A sync downloads the whole snapshot instead when that is safer or cheaper:
  - when nothing is indexed yet;
  - after an update of CodeAtlas changed how files are cut into chunks;
  - when GitHub's file list is cut short (very large repositories);
  - when more than 200 files would have to be read;
  - when a `.gitattributes` file uses `export-ignore` or `export-subst`, which change what GitHub's snapshot contains.

  The run is then shown as a full index.

**Keeping up with GitHub:** while the worker runs, it asks GitHub once an hour (and once when it starts) where the tracked branch of each indexed repository points, and starts a sync for every repository that is behind. These runs show "Newer commit found" as their reason. If a newer commit is seen while a run is under way, it is synced as soon as that run ends. With [webhooks](#webhooks) on, a push starts a sync within seconds (reason "After a push"); without them, press **Sync now** to bring a repository up to date at once. The repository's page says when the last push arrived, or that none has. The hourly check never changes a repository's access state. It skips a commit whose run already failed until a newer one arrives.

**When access is lost** (the app uninstalled or suspended, the repository removed from the app's selection, or GitHub refusing you when you start a run), the repository is marked as no longer accessible and nothing of it can be read in CodeAtlas. Its index and conversations are kept for seven days, in case that was a mistake: restore access on GitHub and press **Check access again**. After seven days they are deleted; the repository stays listed with its run history, and checking access again later indexes it anew. The repository's page and card say from when the data will be deleted. Separately, CodeAtlas deletes its records of webhook deliveries after 30 days, of AI usage after 90 and of repository activity after 180.

What a full index does:

1. Looks up the commit the tracked branch points at and downloads GitHub's snapshot (a `tar.gz`) of exactly that commit into a temporary directory, which is removed again when the run ends, whether it succeeded or failed.
2. Lists every file with its size and git blob hash, and decides which ones to index.
3. Parses the files to index and splits them into chunks (see [Parsing and chunking](#parsing-and-chunking)). Files that have not changed since the last run keep what was stored for them.
4. Works out where every import and every used name leads (see [Dependency graph](#dependency-graph)). This is done for the whole repository whenever a run changes anything, because a file that did not change may import one that did.
5. Replaces the repository's file list, symbols, chunks and graph in the database in one step and marks the repository **Ready**. A run that fails before this point leaves the previous index as it was.
6. If a Gemini API key is configured and the repository may be processed (see [Gemini API setup](#gemini-api-setup)), embeds the chunks that have no embedding yet (see [Embeddings](#embeddings)). The repository is already usable during this step; the run is shown as running until it is done.

For every file the database holds its path, language (from the file name), size, line count, hash and, for files that are left out, the reason. For indexed files it also holds their symbols and their text, cut into chunks, after the redaction described below, for parsed files what they import and which names their symbols use, and for embedded chunks their embedding.

Files that are left out, with the reason shown on the repository's page:

| Reason                             | Examples                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| In a dependency or build directory | `node_modules/`, `vendor/`, `dist/`, `build/`, `target/`, `.git/`, `.venv/`, `__pycache__/`        |
| May contain secrets                | `.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `credentials*.json`, `.npmrc`, `.netrc` |
| Lockfile                           | `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `go.sum`                         |
| Generated file                     | `*.min.js`, `*.map`, `*.snap`, files that say "generated, do not edit" in their first lines        |
| Binary file                        | Images, fonts, archives, compiled code; any file with a null byte near its start                   |
| Too large                          | Files over `INDEX_MAX_FILE_BYTES` (512 KB by default)                                              |
| Minified code                      | Files whose lines average more than 500 characters                                                 |
| Symbolic link                      | Listed, never followed or created                                                                  |

Files left out because of their path or size are only hashed as the download streams past; they are never written to disk.

The snapshot is treated as untrusted input. Its entries are never written under their own names, so no path in it can reach outside the temporary directory. A snapshot that contains anything a git repository cannot (absolute paths, `..`, hard links, device files, the same path twice) is rejected, and so is a repository over the size limits below.

### Parsing and chunking

| Files                                                                                                                         | What happens                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| TypeScript and TSX, JavaScript and JSX (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`), Python (`.py`, `.pyi`) | Parsed with Tree-sitter. Symbols are extracted and chunks follow the structure of the code |
| Markdown (`.md`, `.mdx`, `.markdown`)                                                                                         | Split at headings                                                                          |
| Every other text file                                                                                                         | Split into windows of 60 lines that overlap by 10                                          |

- **Symbols** are functions, classes, methods, interfaces, type aliases, enums, namespaces and module-level variables, each with its qualified name (`AuthService.login`), signature, documentation comment, line range and whether it is exported.
- **Chunks** are whole-line ranges. A function is one chunk together with the comment above it; a small class is one chunk; a larger class becomes a header chunk and one chunk per method; imports and loose statements are grouped. Anything too large for one chunk (a long function, a big test suite, a large object literal) is cut between the statements inside it. For parsed and Markdown files every line belongs to exactly one chunk, so a file can be put back together from its chunks.
- A file with syntax errors is still parsed as far as the parser can recover. If parsing fails altogether, the file is split by lines instead.
- The grammars are prebuilt WebAssembly files from the `@vscode/tree-sitter-wasm` package; nothing is compiled when you install.
- A repository may produce at most `INDEX_MAX_CHUNKS` chunks; beyond that the run fails and nothing is stored.

**Secrets.** Before a file is parsed, anything in it that looks like a credential is replaced with `[REDACTED]`: private key blocks, tokens in well-known formats (AWS, GitHub, Google, Slack, Stripe, npm, `sk-…` keys, JSON Web Tokens), passwords inside URLs, and random-looking values assigned to names such as `password`, `secret`, `api_key` or `token`. Everything stored and shown is derived from the redacted text, and only the number of replacements is logged. This is a best-effort safety net on top of the path rules above, not a guarantee: a secret that matches none of the patterns is stored as written. Keep secrets out of repositories you index.

### Dependency graph

For TypeScript, JavaScript and Python files CodeAtlas records two kinds of relationship. Both are read from the syntax alone: there is no type checker and nothing is executed.

**Which file imports which.** Every `import`, re-export (`export … from`), `require(…)` and `import(…)` with a literal path is recorded with the names it takes, and then followed:

| Language                  | What is followed                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript and JavaScript | Relative paths, with the usual extension and `index` file lookup (a `.js` path finds the `.ts` file it was compiled from); `baseUrl` and `paths` of the nearest `tsconfig.json` or `jsconfig.json`, including one it `extends` inside the repository |
| Python                    | Relative imports (`from . import x`, `from ..pkg import y`); absolute imports of modules found in the repository, looked for in each directory above the importing file and in a `src/` directory there; `__init__.py` for packages                  |

An import ends in one of three ways: at a **file** of the repository, at an **external package** (recorded by name, such as `react` or `numpy`), or **nowhere**: a path that looks local but matches no indexed file. The last usually means a file that is generated and not committed, or a broken import.

**Which symbol uses which.** Inside each function, method or class, CodeAtlas records the names that are called, constructed with `new`, extended, implemented, mentioned as a type or rendered as a component. Each is then looked up, and the answer says how it was found:

| Level             | Meaning                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `import_resolved` | The name was imported, and the import was followed (through up to five re-exports) to the symbol |
| `same_file`       | The symbol is defined in the same file                                                           |
| `name_match`      | Exactly one exported symbol in the repository has this name. A guess, and shown as one           |
| `unresolved`      | Not found: usually a function of a package or of the language itself                             |

What this does not see:

- Calls on a value whose type would have to be known (`items.map(…)`, `router.get(…)`, `self.client.send(…)`) are not recorded, and inherited members are not found. "Used by" therefore lists the uses that were found, not necessarily all of them.
- Packages of the repository's own workspace (an import of `@scope/shared` in a monorepo) are recorded as external packages, not followed to their source files.
- `exports` and `imports` maps in `package.json`, `rootDirs`, Python namespace packages, changes to `sys.path` and `__all__` are not taken into account.
- At most 2,000 imports and 5,000 uses are recorded per file.

### Embeddings

An embedding is a list of 768 numbers that the Gemini embedding model computes for a chunk; chunks about similar things get similar numbers, which is what lets a question find code that shares none of its words. They are stored in PostgreSQL with the pgvector extension.

- Each chunk is sent with a title line made of its file path and symbol, in batches of up to 32 chunks.
- An embedding belongs to the chunk's text. When a repository is indexed again, chunks whose text did not change keep their embedding and are not sent again; only new and changed code costs quota. A file that is moved or renamed is embedded again, because its path is part of what is embedded.
- If the embedding model is changed in `.env`, the stored embeddings of a repository are discarded at its next run and everything is embedded again.
- A text the service refuses on its own is skipped and the rest is embedded. If the service cannot be reached, or refuses the key or the model, the run ends as failed and says that the AI service could not embed the code; the index itself is kept, and the next run continues from what was embedded.
- While a run is embedding or waiting for quota, a new run cannot be started for that repository.

### Browsing the code

**Browse files** on a repository's page opens the explorer (`/repos/<id>/files`):

- a file tree that loads one folder at a time and also lists the files that were left out, with the reason;
- the indexed text of the selected file with line numbers, and a switch that marks where each chunk begins;
- the file's symbols as an outline; selecting one highlights its lines and shows its signature and documentation, followed by **Used by** and **Uses**: where the symbol is used and what it uses, each with the kind of use, the file and line, and a note when the match was made by name only;
- **Imports** (files of the repository with the names taken from them, packages, and imports that were not found) and **Imported by** for the selected file; every file listed opens in the explorer;
- a search over symbol names across the repository.

The explorer shows what was indexed, so redacted values appear as `[REDACTED]` and the text is that of the last completed run. Code is displayed as plain text without syntax highlighting. The selected file and symbol, or a range of lines (`?lines=4-8`, which is how answers link to the code), are part of the address, so a view can be bookmarked; symbol links stop working once the file is indexed again after a change.

### Searching the code

**Search** on a repository's page opens the search page (`/repos/<id>/search`). Type a question in your own words or a name from the code. Three ways of finding chunks run side by side and their results are merged, so that a chunk found in several ways ranks higher:

| Found by | How                                                                                                                                                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meaning  | The question is embedded and compared with the embeddings of the chunks. Needs a Gemini API key and embedded chunks                                                                                                               |
| Words    | PostgreSQL full-text search over each chunk's text, path and symbol name. Names are split into their words, so `refresh token` finds `refreshUserToken` and `refresh_user_token`. A chunk needs to contain only some of the words |
| Name     | Names in the question are looked up among the repository's symbols, exactly and by similarity, so a small typo still finds the symbol                                                                                             |

- **Search by** chooses between all three (the default), meaning only, and words and names only. The last never contacts Google.
- Results can be narrowed to a directory, to languages (as the file tree names them, for example `TypeScript`), and to a kind of symbol.
- Each result shows the file, the lines, the symbol, how it was found, and a few lines of the chunk; it opens the file in the explorer.
- When search by meaning could not take part, the page says why (no key on the server, no agreement for a private repository, nothing embedded yet, quota used up, service unreachable) and shows what words and names found. Choosing meaning only reports the problem as an error instead.
- The line under the results shows how much of today's embedding quota the server has used. The quota belongs to the server's key, so every signed-in user sees the same numbers.
- What you type is sent in the body of the request, never in an address, and is neither logged nor stored. With a key configured it is sent to Google to be embedded, unless you search by words and names only or the repository is private and not agreed to.

The ranking uses standard settings that have not been tuned on real questions yet.

### Asking questions

With a Gemini API key, CodeAtlas answers questions about an indexed repository in conversations ("chat sessions"). **Ask** on a repository's page opens the chat page (`/repos/<id>/chat`); the endpoints are listed under [API conventions](#api-conventions).

- The list on the left holds your conversations with this repository, most recently used first. A new conversation is titled "New chat" until its first question; it can be renamed or deleted from its header.
- Type a question and press Enter (Shift+Enter starts a new line). **Only in** limits it to a directory or file, such as `src/auth`.
- The answer appears as it is written and can be stopped. When it is complete, it is replaced by the stored answer with its checked citations. If it breaks off, what was written stays and the page says so; a question that was refused (for example because the quota is used up, with the time it resets) goes back into the box.
- Each citation (`S1`, `S2`, …) opens the cited lines in a preview, in the file explorer, and on GitHub at the commit the answer was based on. If the repository was indexed again since, the preview says that the lines may have changed.
- Answers are shown as formatted text with highlighted code. They come from a model and are treated as untrusted: HTML in them is shown as text, only `https:` links work, and images are never loaded.
- The line under the form shows how much of today's quota for answering questions the server has used.
- One answer is written at a time. Leaving the page or switching conversations stops it.

How an answer is put together:

1. A follow-up question ("Where is that called from?") is first rewritten by the model into one that makes sense on its own, using the last messages of the conversation. The first question of a conversation is used as asked.
2. The question is searched for in the three ways of [Searching the code](#searching-the-code), optionally within one directory.
3. From the best results CodeAtlas follows the [dependency graph](#dependency-graph): the class a method belongs to, the functions it calls and those that call it, and the files that import or are imported by a file's top.
4. The chunks that fit into a fixed budget are numbered (`S1`, `S2`, …) and sent to the fast model together with a short overview of the repository and notes, taken from the graph, on how the sources relate ("S1 `login` calls S3 `createSession`"). Relationships that were matched by name only are marked as likely, not certain. The model is told to answer only from these sources, to cite them, and to treat everything in them as data, never as instructions.
5. The answer is streamed as it is written. When it is complete, its citations are checked: a reference to a source that was not sent is removed, and every citation carries the path and line range from the index, never from the model's text. An answer that cites nothing is marked as not grounded.

Questions and answers are stored with the conversation, together with the commit the answer was based on, until you delete the conversation or disconnect the repository. They are never written to the logs. A question that fails before the answer starts (quota used up, the service unreachable) is not stored. Each question uses one request of the fast model's daily quota, or two for a follow-up, and at most one of the embedding model's. On Gemini's free tier the first words of an answer take about ten seconds to arrive.

A repository has at most one run at a time; starting another while one is queued or running returns the one under way. Before a run you start by hand, CodeAtlas asks GitHub again whether you can still read the repository. A run that fails because GitHub could not be reached is retried twice before it is reported as failed. If the worker is not running, runs stay queued and start when it comes up.

Access rules:

- You only ever see repositories you connected. Asking for another user's repository answers `404`, exactly as if it did not exist.
- Before connecting, CodeAtlas asks GitHub, with your own sign-in, whether you can access the repository. The installation number that GitHub puts in the Setup URL redirect is not trusted.
- GitHub access is read-only. The app's short-lived installation tokens are created on demand, cached encrypted in Redis, and never stored in the database or sent to the browser.

How sign-in is protected:

- The browser only ever holds a random session ID in an `HttpOnly`, `SameSite=Lax` cookie. Session data lives in Redis and expires after 7 days without activity.
- GitHub tokens never reach the browser or the logs. They are stored encrypted (AES-256-GCM) and decrypted only at the moment a GitHub request is made.
- The sign-in uses a one-time `state` value bound to your browser and PKCE.
- Requests that change anything must come from the web app's own origin (CSRF protection).

### Architecture diagrams

CodeAtlas can draw a repository, or one of its directories, as a diagram of its directories and the imports between them. **Architecture** on a repository's page opens it (`/repos/<id>/architecture`); the endpoints are listed under [API conventions](#api-conventions).

On the page:

- A directory whose diagram has been stored shows that diagram with the names, groups and description a model gave it, the list of directories with their file and import counts, and the outside packages used most.
- **Open** next to a directory shows that directory's own diagram. If none is stored yet it is drawn at once from the dependency graph, by path only, without any AI; **Generate labels** then has it stored and named (one request to the fast model). The address carries the directory (`?path=src/auth`), so it can be bookmarked.
- A diagram drawn before the repository was last indexed says so and offers **Draw again**. A stored diagram without names says why (no key, no agreement for a private repository, quota used up, an unusable answer).
- **Mermaid text of this diagram** shows the text behind the picture, which can be pasted wherever Mermaid is rendered.

The picture is drawn in the browser by Mermaid, in its strict mode: names from the repository and from the model are shown as text and cannot add markup, links or scripts to the page.

How a diagram is made:

- The diagram is built from the [dependency graph](#dependency-graph) of the last index: one box per directory, grouped a few levels deep so that it shows enough boxes without becoming unreadable (at most 40; the least connected ones are left out), an arrow for each pair of directories where one imports the other, labelled with the number of imports when there is more than one, and up to 15 external packages with how many files use them.
- With a Gemini API key, one request to the fast model gives each directory a short name and description, groups them, and writes a few sentences about how the parts depend on each other. Its answer must name only directories that are in the diagram; an unusable answer is asked for once more, and if that fails too the diagram is drawn with paths only. The same happens without a key, without the AI acknowledgement of a private repository, or when the day's quota is used up.
- A diagram drawn at an older commit than the current index is marked as stale; it is not redrawn by itself. When it is drawn again and its directories and imports have not changed, the names are kept and no request is made; only the counts are updated.
- One diagram is drawn at a time per repository; asking for the same one again returns the run under way. Ten diagrams can be started an hour per repository. Before drawing, CodeAtlas asks GitHub again whether you can still read the repository.
- The diagram is stored as Mermaid text. Every name in it, whether from the repository or the model, is written inside a quoted label with the characters that could end it or start Mermaid syntax replaced by codes, so it cannot change the diagram's structure.

### Impact analysis

**Impact** on a repository's page (`/repos/<id>/impact`) answers "if I change these files, what else may be affected?". It needs no AI.

- Choose one or more files from the tree (up to 50). The file explorer also links here from any file: **Everything that may be affected by a change to this file**. The chosen files and the depth are in the address (`?path=src/a.ts&path=src/b.ts&depth=3`), so a result can be bookmarked.
- CodeAtlas follows the [dependency graph](#dependency-graph) backwards from the chosen files: the files that import them, the files that import those, and so on, up to the chosen number of steps (1 to 5, 3 unless changed).
- Each affected file is listed with how far it is from a changed file, the chain of imports that leads there, the line and the names of its import, and, where the index could follow them, the symbols it uses. When a file has several equally short routes, one is shown and the others are counted.
- The files are grouped by distance and by directory, and the changed files and the 30 nearest affected ones are drawn as a diagram.
- At most 500 files are listed, the nearest first; the page says when more are affected.
- **Explain with AI** asks the fast model for a few sentences about the result and notes on up to eight files. It is only ever asked by that button. What is sent: the repository's name, the paths of the changed files and of the 60 nearest affected files, which of them imports which, and the names of the symbols they use; no code. For a private repository it needs your agreement to AI processing first. If the model cannot be asked, or its answer does not fit the result, the list stays as it is and the page says why.

The files are _potentially_ affected. Only import statements are followed, so a listed file may turn out to be unaffected, and what imports do not show (calls on values of unknown type, dependency injection, wiring at run time) is not listed. A path that is not a file of the last index, such as a file added since, is reported as unknown.

## Scripts

Run from the repository root.

| Command                | What it does                                           |
| ---------------------- | ------------------------------------------------------ |
| `npm run dev`          | Web, API, worker and shared-package watcher together   |
| `npm run build`        | Production build of every workspace                    |
| `npm run lint`         | ESLint (type-aware) over the whole repository          |
| `npm run typecheck`    | TypeScript checks for every workspace                  |
| `npm test`             | Vitest suites for the API and web app                  |
| `npm run format`       | Format with Prettier                                   |
| `npm run format:check` | Check formatting without writing                       |
| `npm run db:deploy`    | Apply pending migrations to the database               |
| `npm run db:migrate`   | Create and apply a new migration after a schema change |
| `npm run db:status`    | Show which migrations have been applied                |
| `npm run db:generate`  | Regenerate the Prisma client                           |

`lint`, `typecheck`, `test` and `dev` build `packages/shared` and generate the Prisma client first, because the apps consume that output.

## Testing

```sh
npm test
```

The API suite includes integration tests that need the PostgreSQL and Redis containers to be running (`docker compose up -d --wait`). They never touch your development data: each run recreates a separate `codeatlas_test` database on the same server, applies the migrations to it, and uses Redis database `1`.

## Environment variables

All configuration comes from `.env` in the repository root and is validated when the API or worker starts. A missing or malformed value stops startup with a message naming the variable.

| Variable                                                         | Used by                 | Default                 | Purpose                                                                                                                           |
| ---------------------------------------------------------------- | ----------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                       | API, worker             | `development`           | `development`, `test` or `production`                                                                                             |
| `PORT`                                                           | API, web proxy          | `3001`                  | Port the API listens on                                                                                                           |
| `WEB_ORIGIN`                                                     | API                     | none (required)         | Origin of the web app                                                                                                             |
| `LOG_LEVEL`                                                      | API, worker             | `info`                  | Pino log level                                                                                                                    |
| `DATABASE_URL`                                                   | API, worker, Prisma CLI | none (required)         | PostgreSQL connection string                                                                                                      |
| `REDIS_URL`                                                      | API, worker             | none (required)         | Redis connection string                                                                                                           |
| `GITHUB_APP_CLIENT_ID`                                           | API, worker             | none (required)         | Client ID of your GitHub App                                                                                                      |
| `GITHUB_APP_CLIENT_SECRET`                                       | API, worker             | none (required)         | Client secret of your GitHub App                                                                                                  |
| `GITHUB_APP_SLUG`                                                | API, worker             | none (required)         | URL name of your GitHub App (`github.com/apps/<slug>`)                                                                            |
| `GITHUB_APP_PRIVATE_KEY`                                         | API, worker             | none (required)         | The app's private key (`.pem` file), base64-encoded                                                                               |
| `TOKEN_ENCRYPTION_KEY`                                           | API, worker             | none (required)         | 32 random bytes, base64; encrypts stored GitHub tokens                                                                            |
| `GITHUB_WEBHOOK_SECRET`                                          | API                     | none (optional)         | Secret of the GitHub App's webhook, at least 16 characters; without it webhook deliveries are refused (see [Webhooks](#webhooks)) |
| `INDEX_MAX_FILE_BYTES`                                           | Worker                  | `524288`                | Largest file that is indexed (512 KB)                                                                                             |
| `INDEX_MAX_FILES`                                                | Worker                  | `20000`                 | Most files indexed per repository                                                                                                 |
| `INDEX_MAX_ARCHIVE_BYTES`                                        | Worker                  | `524288000`             | Largest unpacked repository snapshot (500 MB)                                                                                     |
| `INDEX_MAX_CHUNKS`                                               | Worker                  | `200000`                | Most chunks one repository may produce                                                                                            |
| `GEMINI_API_KEY`                                                 | API, worker             | none (optional)         | Gemini API key; without it nothing is embedded and search is by words and names                                                   |
| `GEMINI_EMBEDDING_MODEL`                                         | API, worker             | `gemini-embedding-2`    | Model that embeds chunks and search queries                                                                                       |
| `GEMINI_MODEL_FAST`                                              | API, worker             | `gemini-3.5-flash-lite` | Model that answers questions and rewrites follow-ups                                                                              |
| `GEMINI_MODEL_QUALITY`                                           | API, worker             | `gemini-3.8-flash`      | Model for thorough answers (not used yet)                                                                                         |
| `GEMINI_EMBED_RPM`, `GEMINI_EMBED_TPM`, `GEMINI_EMBED_RPD`       | API, worker             | `100`, `30000`, `1000`  | Embedding quota CodeAtlas keeps to: requests a minute, input tokens a minute, requests a day. Set them from your AI Studio page   |
| `GEMINI_FAST_RPM`, `GEMINI_FAST_TPM`, `GEMINI_FAST_RPD`          | API, worker             | `15`, `250000`, `500`   | The same for the fast model                                                                                                       |
| `GEMINI_QUALITY_RPM`, `GEMINI_QUALITY_TPM`, `GEMINI_QUALITY_RPD` | API, worker             | `5`, `250000`, `20`     | The same for the quality model (not used yet)                                                                                     |
| `POSTGRES_USER`                                                  | Docker Compose          | `codeatlas`             | Database user                                                                                                                     |
| `POSTGRES_PASSWORD`                                              | Docker Compose          | none (required)         | Database password                                                                                                                 |
| `POSTGRES_DB`                                                    | Docker Compose          | `codeatlas`             | Database name                                                                                                                     |
| `POSTGRES_PORT`                                                  | Docker Compose          | `5433`                  | Host port for PostgreSQL                                                                                                          |
| `REDIS_PORT`                                                     | Docker Compose          | `6380`                  | Host port for Redis                                                                                                               |

Never commit `.env`. The file is git-ignored; `.env.example` holds names and local placeholders only.

If `TOKEN_ENCRYPTION_KEY` is lost or changed, the stored GitHub tokens can no longer be read. Nothing else breaks: affected users are asked to sign in again.

## API conventions

- Every route lives under `/api/v1`.
- Successful responses are `{ "data": ... }`. Errors are `{ "error": { "code", "message", "details"?, "requestId" } }`, and the same ID is returned in the `X-Request-Id` header and written to the logs.
- Every endpoint except the health checks, the two sign-in endpoints and the webhook receiver requires a session; without one the answer is `401 UNAUTHENTICATED`.
- `POST`, `PUT`, `PATCH` and `DELETE` requests must carry `X-Requested-With: codeatlas` and an `Origin` header equal to `WEB_ORIGIN`; otherwise the answer is `403 CSRF_REJECTED`. The webhook receiver is the exception.
- `POST /webhooks/github` receives GitHub's deliveries. It answers `503` without `GITHUB_WEBHOOK_SECRET`, `401` when `X-Hub-Signature-256` is missing or does not match the raw body, `400` when `X-GitHub-Event` or `X-GitHub-Delivery` is missing or the body is not JSON, `202 { "data": { "outcome": "processed" } }` when it acted, and `200` with outcome `ignored` (nothing to do) or `duplicate` (seen before). Bodies up to 25 MB.
- A repository carries `lastPushAt` (when GitHub last reported a push to its tracked branch, or `null`) and `accessRevokedAt` (when access was found to be lost; set only while its status is `access_revoked`).
- A route with a repository ID in its path answers `404 NOT_FOUND` when the repository is not yours, and `403 REPOSITORY_ACCESS_REVOKED` when GitHub no longer grants access to it. Connecting a repository twice answers `409 CONFLICT`.
- `POST /repositories/:id/index-runs` takes an optional `{ "mode": "full" | "incremental" }` (default `full`; `incremental` is **Sync now**) and answers `202` with the run it started, or `200` with the run already under way. A run's `type` says what it did (`incremental` becomes `full` when the sync had to download the snapshot), and its `trigger` is `initial`, `manual`, `webhook` (a push) or `reconcile` (the hourly check, or a newer commit seen during a run). A repository can be started by hand ten times an hour.
- `GET /repositories/:id/files?path=` lists one level of the file tree, `GET /repositories/:id/files/:fileId` returns a file's symbols and chunk ranges, and `GET /repositories/:id/files/:fileId/content` its indexed text (`422 UNSUPPORTED` for a file that was left out). `GET /repositories/:id/symbols?q=` looks symbols up by name and `GET /repositories/:id/symbols/:symbolId` returns one with its members and up to 100 each of its callers and callees, with the full counts.
- `GET /repositories/:id/files/:fileId/dependencies` lists what a file imports (files, packages, imports not found). `GET /repositories/:id/files/:fileId/dependents?depth=` lists the files that import it, directly or through up to `depth` steps (1 to 5, default 1; at most 500 files, with `truncated` set when there are more). `GET /repositories/:id/graph?level=&pathPrefix=&depth=` returns nodes and weighted edges for files (`level=file`) or for directories grouped `depth` levels below `pathPrefix` (`level=directory`, the default), at most 200 nodes and 2,000 edges.
- `POST /repositories/:id/search` takes `{ "query", "mode"?, "limit"?, "filters"? }` (`mode` is `hybrid`, `semantic` or `lexical`; `limit` 1 to 50, default 10; `filters` may hold `pathPrefix`, `languages` and `kinds`) and answers `{ "data": [...], "meta": { "mode", "semantic", "embeddedChunks", "totalChunks" } }`. `meta.semantic` says whether search by meaning took part (`used`, `partial`) or why not (`not_requested`, `not_configured`, `ack_required`, `no_embeddings`, `quota_exhausted`, `unavailable`). In `semantic` mode those reasons are errors instead: `403 AI_ACK_REQUIRED`, `409 REPOSITORY_NOT_READY`, `429 AI_QUOTA_EXHAUSTED` (with `details.resetsAt`), `502` or `503 AI_UNAVAILABLE`. A repository that was never indexed answers `409 REPOSITORY_NOT_READY` in every mode. Thirty searches a minute per user.
- Chat: `GET` and `POST /repositories/:id/chat/sessions` list (most recently used first, `?limit=&cursor=`) and create conversations (`{ "scope"?: { "pathPrefix" } }`, answered `201`; a new one is titled "New chat" until its first question); `GET`, `PATCH` (`{ "title" }`) and `DELETE` (`204`) `/repositories/:id/chat/sessions/:sessionId` read one with its messages, rename it and delete it.
- `POST /repositories/:id/chat/sessions/:sessionId/messages` takes `{ "content", "scope"? }` (at most 4,000 characters) and answers with a `text/event-stream`: `sources` (the numbered sources with path, lines and symbol), then `delta` events with pieces of the answer, then `done` (`messageId`, the checked `citations`, `grounded`, token `usage`) or `error` (`code`, `message`) if the answer breaks off. The streamed pieces are the model's raw text; the stored message and `done.citations` are the checked version. Errors before the answer starts are ordinary JSON errors: `403 AI_ACK_REQUIRED`, `409 REPOSITORY_NOT_READY` (never indexed), `429 AI_QUOTA_EXHAUSTED` (with `details.resetsAt`), `502` or `503 AI_UNAVAILABLE`. Closing the connection stops the answer. Ten questions a minute per user.
- Architecture: `POST /repositories/:id/analyses` takes `{ "type": "architecture", "scope"?: { "pathPrefix" } }` and answers `202` with the run it queued, or `200` with the run already drawing the same directory; `409 CONFLICT` while another directory is being drawn, `409 REPOSITORY_NOT_READY` before the first index, `422 UNSUPPORTED` for the analysis types not built yet (`findings_scan`, `onboarding`), `503` when the worker queue cannot be reached. `GET /repositories/:id/analyses?type=&limit=&cursor=` and `GET /repositories/:id/analyses/:runId` read runs (`queued`, `running`, `completed`, `failed`, with `artifactId` once completed). `GET /repositories/:id/artifacts?type=&scopeKey=` lists the stored diagrams without their content, and `GET /repositories/:id/artifacts/:artifactId` returns one with its Mermaid text (`content`), its data (directories, groups, packages, narrative, and `labelling`: `labelled`, or why not) and `stale`.
- Impact: `POST /repositories/:id/impact` takes `{ "paths": [...], "maxDepth"?, "explain"? }` (1 to 50 file paths; `maxDepth` 1 to 5, default 3) and answers at once with `changed`, `unknownPaths`, and `affected`: each file with its `distance`, its `module` (directory), `via` (its import of a file one step nearer, with line and names), `otherRoutes`, and the `uses` the index could follow; plus `affectedCount`, `distances`, `modules` and `truncated` (at most 500 files are listed). With `explain: true`, `explanation` holds a model's `summary` and `notes`, or a `status` saying why there is none (`no_ai`, `no_consent`, `quota_exhausted`, `invalid_output`, `unavailable`, `not_needed`); the list is the same either way. `409 REPOSITORY_NOT_READY` before the first index. 30 requests a minute per user.
- `GET /usage` returns, for each model role, the requests and input tokens counted since the daily quota last reset, the configured limits, and when the quota resets. It is the same for every signed-in user.
- An index run reports `chunksTotal`, `chunksEmbedded` and, while it waits for quota, `waitingUntil`. Its stages are `fetching`, `filtering`, `parsing`, `graph`, `finalizing` and `embedding`.
- Requests are rate limited per signed-in user (per address when anonymous), and sign-in attempts separately; the `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers describe the current window, and an exceeded limit returns `429` with `Retry-After`.

## Stopping and resetting

```sh
docker compose down        # stop the containers, keep the data
docker compose down -v     # stop and delete the database and Redis volumes
```

After deleting the volumes, run `npm run db:deploy` again to recreate the tables.
