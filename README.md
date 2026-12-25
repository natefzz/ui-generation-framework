# UI Generation Framework

Generate React or vanilla HTML interfaces from a text prompt. Run the same task with a direct model call, OpenHands, or Claude Code, then compare the generated code, screenshots, and execution logs.

## Project structure

```text
ui-generation-framework/
├── src/                 # Generation engine
│   ├── cli/             # Commands, worker entry points, and process signals
│   ├── core/            # Run orchestration, batch planning, events, and manifests
│   ├── generation/      # Direct, OpenHands, and Claude Code adapters
│   ├── models/          # Provider configuration and OpenAI / Anthropic clients
│   ├── runtime/         # Docker images, Harbor sessions, and subprocesses
│   ├── validation/      # File checks, builds, and browser captures
│   └── paths.ts         # Shared project root
├── server/              # Node HTTP API and artifact services
│   ├── index.ts         # Startup, React static files, SPA routing
│   ├── routes/api.ts    # HTTP API routes
│   ├── services/        # Run control, records, isolated previews
│   ├── http.ts          # HTTP requests and file responses
│   └── paths.ts         # Backend root and frontend build paths
├── web/                 # Independent React / TypeScript / Vite project
│   ├── src/api/         # Public API types and client
│   ├── src/pages/       # Live workbench and trace examples
│   ├── src/components/  # Forms, run details, timelines, previews
│   ├── src/lib/         # Event parsing, timing, presentation
│   ├── src/fixtures/    # Offline trace examples
│   ├── scripts/         # Fixture import and inspection tools
│   └── tests/           # Frontend data-logic tests
├── agents/              # Python workers, Harbor bridge, protocol conversion
├── docker/              # Execution and validation environments
├── templates/           # Fixed React / Vanilla templates
├── examples/            # Saved model responses for local testing
├── config/              # Model and runtime settings
├── tasks/               # Task specifications
├── batches/             # Batch configurations
├── prompts/             # Shared system instructions
├── scripts/             # Development launcher
├── tests/               # Engine, API, container, browser integration tests
├── .runs/               # Run artifacts, excluded from version control
└── .batches/            # Batch records, excluded from version control
```

The CLI and API server share [single-run execution](src/core/run.ts), [batch planning](src/core/batchPlan.ts), and [batch execution](src/core/batch.ts). The server manages model settings, credentials, and run records. It serves generated sites on a separate loopback origin and stops previews when the server closes.

The React app in `web/` has its own dependencies and lockfiles. It communicates with the engine through the HTTP API and needs no direct access to the parent directory at runtime.

To add a task, copy [tasks/example.json](tasks/example.json), give it a unique `id`, and edit `spec`. To compare models, start with [batches/example.json](batches/example.json).

## Setup

Install Node.js 22.13+, Bun 1.3.3, uv, Python 3.12+, and Docker with Compose. Start Docker, then run these commands from the project root.

```sh
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run setup:harbor
bun run setup:docker
bun run check:runtime
cp -n .env.example .env
```

In `.env`, fill in the base URL and API key for at least one provider. Each provider in [config/models.json](config/models.json) names its variables through `baseUrlEnv` and `apiKeyEnv`. Use [.env.example](.env.example) as a starting point. The client appends `/chat/completions` or `/v1/messages` automatically. Providers without a base URL are skipped. If none are configured, model loading reports the required variables.

Bun manages framework and web dependencies. Node.js runs the framework. Docker uses npm with `docker/package.json` and `docker/package-lock.json` to keep the generation and validation environments reproducible.

## Generate an interface

```sh
bun run viewer
```

Open the [workbench](http://localhost:4317/workbench), choose a task, model, backend, and framework, then start a run. Open the run details to inspect the steps and preview the result.

For a command-line run, replace `MODEL_ID` with an enabled ID from [config/models.json](config/models.json) that matches your provider.

```sh
bun run run --task tasks/example.json --framework react --backend direct --model MODEL_ID
```

Each run saves its generated project in `.runs/<run-id>/workspace/` alongside logs, screenshots, and a result summary. Batch records live in `.batches/`. Both directories stay local.

## Development

Run these commands from the project root after installing both sets of dependencies.

| Command | Purpose |
| --- | --- |
| `bun run dev` | Start the API and Vite development servers |
| `bun run build` | Build the web app into `web/dist/` |
| `bun run format` | Format source files and tests with Prettier |
| `bun run format:check` | Check formatting without rewriting files |
| `bun run lint` | Lint the framework, server, web app, and tests |
| `bun run typecheck` | Check TypeScript in both projects |
| `bun run test:web` | Run standalone frontend tests |
| `bun run test:core` | Run framework, worker, and API tests |
| `bun run test` | Run the web suite followed by the root suite |
| `bun run check` | Check formatting, lint, types, and tests in sequence |

Keep development tools in the root or web package. When updating runtime dependencies shared with Docker, update `docker/package.json` and its npm lockfile too. Rebuild images with `bun run setup:docker` after changing container inputs.

### Tests

Root tests are grouped under `cli/`, `core/`, `generation/`, `models/`, `runtime/`, `validation/`, `server/`, `integration/`, and `e2e/`. Shared test tools and data live in `helpers/` and `fixtures/`.

[web/tests/](web/tests/) covers frontend data processing without a running server. [tests/](tests/) follows the engine modules and includes [API tests](tests/server/), [integration tests](tests/integration/), and [browser workflows](tests/e2e/). Some default tests bind a local port.

To include optional tests, set the corresponding variable when running `bun run test:core`.

| Variable | Additional coverage |
| --- | --- |
| `BENCH_DOCKER_TESTS=1` | Harbor batches and container cleanup |
| `BENCH_AGENT_DOCKER_TESTS=1` | OpenHands and Claude Code in Docker |
| `BENCH_UI_TESTS=1` | Vite proxy and Playwright workflows |

Docker tests require the images from setup. For UI tests, run `bun run build` first and install Playwright Chromium on the host.

### Web development

To explore the bundled traces and guide, install only the web dependencies and run `bun run --cwd web dev`. Open `http://localhost:5173/`. This requires Node.js and Bun. Generation and artifact previews need the backend and runtime setup above.

`bun run viewer` builds the React app and serves it through the API server. For development, run `bun run dev` from the project root to start both the API and [Vite](http://localhost:5173/). The backend defaults to port 4317. Set `VIEWER_PORT` to change it.

In Vite development mode, the workbench shows a Mock run checkbox, enabled by default for individual runs and batches. The root launcher enables its API endpoint. Mock runs use local model output and Docker validation when available, falling back to a local simulation when the runtime is unavailable. They save run artifacts without calling a model API. Clear Mock run to submit a real generation. If you start Vite and the API separately, enable the endpoint with `BENCH_DEV_SIMULATION=1 bun run api` from the project root.

| Route | Purpose |
| --- | --- |
| `/` | Explore example traces |
| `/workbench` | Start and manage individual runs and batches |
| `/workbench/runs/<run-id>` | Inspect events, logs, and previews for a run |
| `/guide` | Read the field guide |

Live previews use a 900px desktop height or an 844px mobile height. Mobile previews are capped at 390px wide, and desktop previews fill the available width.

For a separate frontend deployment, proxy `/api` to the backend. `BENCH_API_URL` sets the Vite proxy target. Static deployments of `web/dist/` need their own reverse proxy. See the [web development guide](web/README.md) for details.
