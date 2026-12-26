# UI Generation Framework

Generate a web interface from a text prompt, then see what happened along the way. Run the same task with different settings to compare both the finished interfaces and the steps that produced them.

## Workbench

Choose a task, model, output stack, and execution mode. Select multiple options to run their combinations as a batch, and use **Concurrent trials** to control how many runs happen at once. The **Run queue** shows planned runs and their progress. Completed runs leave the queue; open them from **Run history** to inspect the activity or preview the result.

![Workbench showing the generation form, run queue, and run history](docs/images/workbench.png)

## Trace

Open a recorded run to follow the interaction between the model and the framework. The timeline shows model responses, tool calls, and their results. The home page includes example traces you can explore before generating anything.

![Trace interface showing model responses and tool activity](docs/images/trace.png)

## Getting started

With Node.js 22.13+ and Bun 1.3.3 or later installed, run these commands from the project root:

```sh
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run dev
```

Open [Trace](http://localhost:5173/) to explore the built-in examples, or go to [Workbench](http://localhost:5173/workbench) to set up a run.

### Try a generation

Copy [`.env.example`](.env.example) to `.env` and set the base URL for a provider listed in [`config/models.json`](config/models.json). Restart the dev server so the provider's models appear in Workbench.

**Mock run** is on by default in development. It uses local sample output. In agent modes, it also records simulated tool calls and results so you can explore the trace. For real runs, add the provider's API key to `.env`, install uv and Python 3.12+, and start Docker with Compose. Then run the following from the project root and clear **Mock run** in Workbench.

```sh
bun run setup:harbor
bun run setup:docker
bun run check:runtime
```

## Working on the project

The Workbench and CLI share the generation engine in [`src/`](src/). The Node.js HTTP API lives in [`server/`](server/), the frontend in [`web/`](web/), and the Python agent workers and Harbor integration in [`agents/`](agents/). Run outputs and batch records are saved locally in `.runs/` and `.batches/`.

To add a task or set up a batch, start with the [daily task manager example](tasks/example.json) or [example batch](batches/example.json). Use `bun run test` to run the project tests, or see the [web development guide](web/README.md) for frontend details.
