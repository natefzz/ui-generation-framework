import type { Backend, Framework } from '../api/types';

export type PlanSelection = {
  tasks: { path: string; id: string }[];
  models: { id: string }[];
  backends: Backend[];
  frameworks: Framework[];
  attempts: number;
};
export type PlannedRun = {
  sequence: number;
  task: string;
  model: string;
  backend: Backend;
  framework: Framework;
  attempt: number;
};

export function executionPlanPage(selection: PlanSelection, requestedPage = 0, pageSize = 50) {
  const { tasks, models, backends, frameworks, attempts } = selection;
  const total = tasks.length * models.length * backends.length * frameworks.length * attempts;
  if (
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    attempts > 100 ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 10000 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1
  ) {
    return { rows: [] as PlannedRun[], total: 0, page: 0, pageCount: 0 };
  }
  const pageCount = Math.ceil(total / pageSize);
  const page = Math.min(pageCount - 1, Math.max(0, Number.isInteger(requestedPage) ? requestedPage : 0));
  const start = page * pageSize;
  const rows: PlannedRun[] = [];
  // Match the backend's task → model → execution mode → output stack → attempt order.
  for (let sequence = start; sequence < Math.min(total, start + pageSize); sequence++) {
    let index = sequence;
    const attempt = (index % attempts) + 1;
    index = Math.floor(index / attempts);
    const framework = frameworks[index % frameworks.length];
    index = Math.floor(index / frameworks.length);
    const backend = backends[index % backends.length];
    index = Math.floor(index / backends.length);
    const model = models[index % models.length].id;
    index = Math.floor(index / models.length);
    rows.push({ sequence: sequence + 1, task: tasks[index].id, model, backend, framework, attempt });
  }
  return { rows, total, page, pageCount };
}
