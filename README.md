# CodeAtlas

AI-powered GitHub repository intelligence. CodeAtlas connects to a GitHub repository, indexes its code into symbols, dependency relationships and embeddings, and answers questions about it with references to the actual files and lines.

> **Status: early development.** The project skeleton is in place (API, web app, worker, local infrastructure). Repository features are not implemented yet.

## Stack

| Layer          | Technology                                               |
| -------------- | -------------------------------------------------------- |
| Web            | React, Vite, TypeScript, Tailwind CSS, React Router      |
| API and worker | Node.js, Express, TypeScript, Zod, Pino                  |
| Data           | PostgreSQL with pgvector, Redis                          |
| Tooling        | npm workspaces, ESLint, Prettier, Vitest, Docker Compose |

## Repository layout

```
apps/
  api/        Express API (src/server.ts) and background worker (src/worker.ts)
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

   They are published on `127.0.0.1:5433` and `127.0.0.1:6380` by default so they do not collide with services already running on the standard ports. Change `POSTGRES_PORT` and `REDIS_PORT` in `.env` if needed.

4. Start everything in watch mode:

   ```sh
   npm run dev
   ```

   | Process | Address                             |
   | ------- | ----------------------------------- |
   | Web     | http://localhost:5173               |
   | API     | http://localhost:3001/api/v1/health |
   | Worker  | no port (logs to the same terminal) |

   The web app proxies `/api` to the API, so the browser only talks to one origin. The home page shows whether the API is reachable.

## Scripts

Run from the repository root.

| Command                | What it does                                         |
| ---------------------- | ---------------------------------------------------- |
| `npm run dev`          | Web, API, worker and shared-package watcher together |
| `npm run build`        | Production build of every workspace                  |
| `npm run lint`         | ESLint (type-aware) over the whole repository        |
| `npm run typecheck`    | TypeScript checks for every workspace                |
| `npm test`             | Vitest suites for the API and web app                |
| `npm run format`       | Format with Prettier                                 |
| `npm run format:check` | Check formatting without writing                     |

`lint`, `typecheck`, `test` and `dev` build `packages/shared` first, because the apps consume its compiled output.

## Environment variables

All configuration comes from `.env` in the repository root and is validated when the API or worker starts. A missing or malformed value stops startup with a message naming the variable.

| Variable            | Used by        | Default         | Purpose                               |
| ------------------- | -------------- | --------------- | ------------------------------------- |
| `NODE_ENV`          | API, worker    | `development`   | `development`, `test` or `production` |
| `PORT`              | API, web proxy | `3001`          | Port the API listens on               |
| `WEB_ORIGIN`        | API            | none (required) | Origin of the web app                 |
| `LOG_LEVEL`         | API, worker    | `info`          | Pino log level                        |
| `POSTGRES_USER`     | Docker Compose | `codeatlas`     | Database user                         |
| `POSTGRES_PASSWORD` | Docker Compose | none (required) | Database password                     |
| `POSTGRES_DB`       | Docker Compose | `codeatlas`     | Database name                         |
| `POSTGRES_PORT`     | Docker Compose | `5433`          | Host port for PostgreSQL              |
| `REDIS_PORT`        | Docker Compose | `6380`          | Host port for Redis                   |

Never commit `.env`. The file is git-ignored; `.env.example` holds names and local placeholders only.

## Stopping and resetting

```sh
docker compose down        # stop the containers, keep the data
docker compose down -v     # stop and delete the database and Redis volumes
```
