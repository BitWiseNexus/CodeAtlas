# CodeAtlas

AI-powered GitHub repository intelligence. CodeAtlas connects to a GitHub repository, indexes its code into symbols, dependency relationships and embeddings, and answers questions about it with references to the actual files and lines.

> **Status: early development.** The foundation is in place: API core (validation, error handling, rate limiting, security headers), database migrations, web app shell, worker and local infrastructure. Repository features are not implemented yet.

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

| Variable            | Used by                 | Default         | Purpose                               |
| ------------------- | ----------------------- | --------------- | ------------------------------------- |
| `NODE_ENV`          | API, worker             | `development`   | `development`, `test` or `production` |
| `PORT`              | API, web proxy          | `3001`          | Port the API listens on               |
| `WEB_ORIGIN`        | API                     | none (required) | Origin of the web app                 |
| `LOG_LEVEL`         | API, worker             | `info`          | Pino log level                        |
| `DATABASE_URL`      | API, worker, Prisma CLI | none (required) | PostgreSQL connection string          |
| `REDIS_URL`         | API, worker             | none (required) | Redis connection string               |
| `POSTGRES_USER`     | Docker Compose          | `codeatlas`     | Database user                         |
| `POSTGRES_PASSWORD` | Docker Compose          | none (required) | Database password                     |
| `POSTGRES_DB`       | Docker Compose          | `codeatlas`     | Database name                         |
| `POSTGRES_PORT`     | Docker Compose          | `5433`          | Host port for PostgreSQL              |
| `REDIS_PORT`        | Docker Compose          | `6380`          | Host port for Redis                   |

Never commit `.env`. The file is git-ignored; `.env.example` holds names and local placeholders only.

## API conventions

- Every route lives under `/api/v1`.
- Successful responses are `{ "data": ... }`. Errors are `{ "error": { "code", "message", "details"?, "requestId" } }`, and the same ID is returned in the `X-Request-Id` header and written to the logs.
- Requests are rate limited per client; the `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers describe the current window, and an exceeded limit returns `429` with `Retry-After`.

## Stopping and resetting

```sh
docker compose down        # stop the containers, keep the data
docker compose down -v     # stop and delete the database and Redis volumes
```

After deleting the volumes, run `npm run db:deploy` again to recreate the tables.
