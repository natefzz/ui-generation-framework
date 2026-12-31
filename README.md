# UI Generation Framework

Generate a web interface from a text prompt, then see what happened along the way. Run the same task with different settings to compare both the finished interfaces and the steps that produced them.

## System architecture

![System architecture showing how Workbench submits runs, how the backend calls models, and how Trace Viewer displays event logs and validated previews](docs/images/architecture.png)

## Workbench

Choose a task, model, output stack, and execution mode. Select multiple options to run their combinations as a batch, and use **Concurrent trials** to control how many runs happen at once. The **Run queue** shows planned runs and their progress.

![Workbench showing the generation form, run queue, and run history](docs/images/workbench.png)

## Trace

Open a recorded run to follow the interaction between the model and the framework. The timeline shows model responses, tool calls, and their results.

The [Field guide](https://ui-generation-framework-showcase.o8786791-07f.workers.dev/guide) explains where Trace gets its data, how it calculates timing and token statistics, and how it derives event details from run logs.

![Trace interface showing model responses and tool activity](docs/images/trace.png)

A simulated replay of a generation run.

![Animated Trace Viewer demo showing event playback, batched tool calls, and two balls added in the Result preview](docs/images/agent-timeline.gif)

## Getting started

With Node.js 22.13+ and Bun 1.3.3 or later installed, run these commands from the project root:

```sh
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run dev
```

Open Trace at `/` to explore the built-in examples, or go to Workbench at `/workbench` to set up a run.

### Try a generation

Copy [`.env.example`](.env.example) to `.env` and set the base URL for a provider listed in [`config/models.json`](config/models.json).

**Mock run** is on by default in development. It uses local sample output and records simulated tool activity in agent modes.

To use a model API, add the provider's API key to `.env`, install uv and Python 3.12, and start Docker with Compose. Run the setup commands from the project root.

```sh
bun run setup:harbor
bun run setup:docker
bun run check:runtime
```

In Workbench, uncheck **Mock run** before starting a run.

## Working on the project

The Workbench and CLI share the generation engine in [`src/`](src/). The Node.js HTTP API lives in [`server/`](server/), the frontend in [`web/`](web/), and the Python agent workers and Harbor integration in [`agents/`](agents/). Run outputs and batch records are saved locally in `.runs/` and `.batches/`.

To add a task or set up a batch, start with the [daily task manager example](tasks/example.json) or [example batch](batches/example.json). Tests use TypeScript and run through `tsx`. Use `bun run typecheck` to check source files and tests. Use `bun run test` to run the project tests, or see the [web development guide](web/README.md) for frontend details.
