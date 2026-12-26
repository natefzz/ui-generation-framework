# UI Generation Framework Web App

The React, TypeScript, and Vite frontend lets you submit single runs or batches from Workbench, explore recorded interactions in Trace, and preview generated interfaces.

## Installation and development

Requires Node.js 22.13+ and Bun 1.3.3. All commands below run from `web/` unless specified otherwise.

```sh
bun install --frozen-lockfile
bun run dev
```

Open `http://localhost:5173/` to browse bundled traces and the guide without a backend. To use generation controls, start `bun run api` from the project root after completing the root README setup. Vite proxies same-origin `/api` requests to `http://localhost:4317`. If the backend port changes, create `.env.local` here:

```dotenv
BENCH_API_URL=http://localhost:4317
```

This value configures the Vite server and contains no model credentials. The web app does not read parent `.runs/`, `.env`, or generation-engine source files. Copy this directory into a separate repository to use it independently.

Alternatively, run `bun run dev` at the project root to start the API and Vite together. Ctrl-C stops both. This launcher enables the development Mock run endpoint. The Mock run checkbox appears in Vite development mode and is enabled by default for individual runs and batches. Mock runs use local model output, validate in Docker when available, and fall back to a local simulation when the runtime is unavailable. They save run artifacts without calling a model API. Clear Mock run to submit a real generation. When starting the API separately, use `BENCH_DEV_SIMULATION=1 bun run api` to enable that endpoint.

## Build and checks

```sh
bun run build
bun run lint
bun run typecheck
bun run test
bun run preview
```

`bun run preview` also proxies `/api` and requires the framework API. A static `dist/` deployment needs SPA fallback and a same-origin `/api` reverse proxy. Artifact preview URLs use a loopback origin, supporting workflows where the browser and API run on the same machine.

At the project root, `bun run viewer` first builds this project, then serves `dist/` through the API server at `http://localhost:4317/`.

## Pages and data

- `/`: explore bundled traces and browse their events offline.
- `/workbench`: generation controls and live API records.
- `/workbench/runs/<run-id>`: directly addressable workbench run details.
- `/guide`: timeline field descriptions and usage instructions.

The Workbench time limit applies to each generation in both individual runs and batches, including One-shot. It excludes dependency installation and building. One-shot uses this limit instead of the model configuration timeout; Maximum iterations defaults to 100 for agent modes.

Before submission, Run queue previews the selected combinations. Once the submitted batch manifest arrives, the queue displays its trials and matches each status by `trialId`. Completed rows leave the queue. Submitting a single run keeps Generate open. Select a record in Run history to see its details.

In Lifecycle, **Platform** marks steps arranged by the framework, such as worker startup and validation. **Model** marks model output and model-initiated actions, including the associated tool results. Agent-mode mock runs write simulated events to both the agent log and Lifecycle. The UI labels them **Simulated**.

The frontend polls run lists, batch status, and events every two seconds. The API releases the execution slot when a mock job finishes, including when it fails. Events use byte-cursor pagination; common and raw agent events are read separately. Previews support discovered routes and desktop/mobile sizes, falling back to saved screenshots when no built artifact exists.

## API boundary

`src/api/types.ts` defines public frontend data structures; `src/api/client.ts` centralizes HTTP requests.

| Endpoint | Purpose |
|---|---|
| GET /api/options | Tasks, public model settings, readiness |
| GET /api/status | Active run/batch |
| GET /api/runs | Run records |
| POST /api/runs | Launch a run |
| POST /api/dev/simulate | Launch a Mock run or batch when development simulation is enabled |
| GET /api/batches | Batch records |
| POST /api/batches | Submit/resume a batch |
| POST /api/batches/:id/stop | Stop a batch |
| GET /api/runs/:id/activity | Common event pages |
| GET /api/runs/:id/agent-activity | Raw agent event pages |
| GET /api/runs/:id/preview | Isolated-origin preview URL |
| GET /api/runs/:id/capture | Screenshot for a route and viewport |

Write requests retain local-host and same-origin checks. Vite preserves Host and Origin together. The backend provides artifact files and preview services; the frontend has no filesystem server.

## Frontend tests

Run `bun run test` from `web/` to test execution plans, event pairing, trace parsing, model timing, and command highlighting. The tests use synthetic events and bundled traces. They require no backend, API keys, or local logs. From the root, `bun run test:web` runs this suite and `bun run test` runs it followed by the root suite. API, proxy, and browser tests live under the root `tests/` directory.

## Fixture tools

Use these commands from `web/` for timing and command diagnostics. Both read the bundled traces by default.

```sh
bun run check:timing
bun run check:ops
```

To compare model timing, tools, and token counts against the fixture logs, run `bun run check:timing /path/to/logs`. The directory must contain the run folders for `95sh0v`, `yizlam`, `xfi4ns`, and `ot5jgv`.

To inspect command highlighting for your own runs, use `bun run check:ops /path/to/runs` or set `BENCH_RUNS_DIR`. Pass `--fixtures` to ignore that variable and check bundled traces only.

To create a trace, run `node --import=tsx scripts/make-fixture.ts /path/to/agent-events.jsonl`. The importer reads adjacent `result.json` and `prompt.json` files when available and writes to `src/fixtures/`. Review the output before committing it. Previewing a generated site requires the complete run artifacts on the backend.
