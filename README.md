# CodeAtlas

AI-powered GitHub repository intelligence. CodeAtlas connects to a GitHub repository, indexes its code into symbols, dependency relationships and embeddings, and answers questions about it with references to the actual files and lines.

> **Status: early development.** The foundation is in place: sign-in with GitHub, API core (validation, error handling, rate limiting, security headers), database migrations, web app shell, worker and local infrastructure. Repository features are not implemented yet.

## Stack

| Layer          | Technology                                                                 |
| -------------- | -------------------------------------------------------------------------- |
| Web            | React, Vite, TypeScript, Tailwind CSS, React Router, TanStack Query, Axios |
| API and worker | Node.js, Express, TypeScript, Zod, Pino                                    |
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

   Three values have no default and must be filled in before the API will start: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `TOKEN_ENCRYPTION_KEY`. See [GitHub App setup](#github-app-setup).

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

   The web app proxies `/api` to the API, so the browser only talks to one origin. The home page shows whether the API is reachable.

## GitHub App setup

CodeAtlas signs users in through a GitHub App. A GitHub App (rather than a classic OAuth App) is used because it can be limited to read-only access on the repositories you choose. Register one for local development:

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
   | Webhook → Active                                       | Unselect (webhooks are not used yet)                                                          |
   | Repository permissions                                 | **Contents**: Read-only, **Metadata**: Read-only, **Pull requests**: Read-only. Nothing else. |
   | Where can this GitHub App be installed?                | Only on this account                                                                          |

3. Create the app. On its settings page copy the **Client ID** (it starts with `Iv`; it is not the numeric App ID) into `GITHUB_APP_CLIENT_ID` in `.env`.
4. Click **Generate a new client secret** and copy it into `GITHUB_APP_CLIENT_SECRET`. GitHub shows it only once.
5. Generate an encryption key and put it in `TOKEN_ENCRYPTION_KEY`:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

6. Restart `npm run dev` and open http://localhost:5173. You are sent to the login page; **Sign in with GitHub** takes you to GitHub and back.

The callback URL must match exactly, including the port. It goes through the web app's address because the web dev server proxies `/api` to the API, which keeps the session cookie on a single origin. You do not need to install the app on a repository or generate a private key yet.

How sign-in is protected:

- The browser only ever holds a random session ID in an `HttpOnly`, `SameSite=Lax` cookie. Session data lives in Redis and expires after 7 days without activity.
- GitHub tokens never reach the browser or the logs. They are stored encrypted (AES-256-GCM) and decrypted only at the moment a GitHub request is made.
- The sign-in uses a one-time `state` value bound to your browser and PKCE.
- Requests that change anything must come from the web app's own origin (CSRF protection).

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

| Variable                   | Used by                 | Default         | Purpose                                                |
| -------------------------- | ----------------------- | --------------- | ------------------------------------------------------ |
| `NODE_ENV`                 | API, worker             | `development`   | `development`, `test` or `production`                  |
| `PORT`                     | API, web proxy          | `3001`          | Port the API listens on                                |
| `WEB_ORIGIN`               | API                     | none (required) | Origin of the web app                                  |
| `LOG_LEVEL`                | API, worker             | `info`          | Pino log level                                         |
| `DATABASE_URL`             | API, worker, Prisma CLI | none (required) | PostgreSQL connection string                           |
| `REDIS_URL`                | API, worker             | none (required) | Redis connection string                                |
| `GITHUB_APP_CLIENT_ID`     | API, worker             | none (required) | Client ID of your GitHub App                           |
| `GITHUB_APP_CLIENT_SECRET` | API, worker             | none (required) | Client secret of your GitHub App                       |
| `TOKEN_ENCRYPTION_KEY`     | API, worker             | none (required) | 32 random bytes, base64; encrypts stored GitHub tokens |
| `POSTGRES_USER`            | Docker Compose          | `codeatlas`     | Database user                                          |
| `POSTGRES_PASSWORD`        | Docker Compose          | none (required) | Database password                                      |
| `POSTGRES_DB`              | Docker Compose          | `codeatlas`     | Database name                                          |
| `POSTGRES_PORT`            | Docker Compose          | `5433`          | Host port for PostgreSQL                               |
| `REDIS_PORT`               | Docker Compose          | `6380`          | Host port for Redis                                    |

Never commit `.env`. The file is git-ignored; `.env.example` holds names and local placeholders only.

If `TOKEN_ENCRYPTION_KEY` is lost or changed, the stored GitHub tokens can no longer be read. Nothing else breaks: affected users are asked to sign in again.

## API conventions

- Every route lives under `/api/v1`.
- Successful responses are `{ "data": ... }`. Errors are `{ "error": { "code", "message", "details"?, "requestId" } }`, and the same ID is returned in the `X-Request-Id` header and written to the logs.
- Every endpoint except the health checks and the two sign-in endpoints requires a session; without one the answer is `401 UNAUTHENTICATED`.
- `POST`, `PUT`, `PATCH` and `DELETE` requests must carry `X-Requested-With: codeatlas` and an `Origin` header equal to `WEB_ORIGIN`; otherwise the answer is `403 CSRF_REJECTED`.
- Requests are rate limited per signed-in user (per address when anonymous), and sign-in attempts separately; the `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers describe the current window, and an exceeded limit returns `429` with `Retry-After`.

## Stopping and resetting

```sh
docker compose down        # stop the containers, keep the data
docker compose down -v     # stop and delete the database and Redis volumes
```

After deleting the volumes, run `npm run db:deploy` again to recreate the tables.
