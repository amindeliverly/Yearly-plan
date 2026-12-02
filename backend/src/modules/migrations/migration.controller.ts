import type { Request, Response } from "express";
import { NotFoundError } from "../../lib/errors.js";
import { listMigrationRuns, getMigrationRun, retryMigrationTask } from "./migration.service.js";

function summarizeTasks(tasks: { status: string }[]) {
  const counts: Record<string, number> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return counts;
}

export async function listMigrationsController(_req: Request, res: Response): Promise<void> {
  const runs = await listMigrationRuns();
  res.json(
    runs.map((r) => ({
      id: r.id,
      label: r.label,
      projectName: r.projectName,
      status: r.status,
      totalTasks: r.totalTasks,
      counts: summarizeTasks(r.tasks),
      createdByEmail: r.createdByEmail,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
  );
}

export async function getMigrationController(req: Request, res: Response): Promise<void> {
  const id = req.params.id;
  if (!id) throw new NotFoundError("Migration run");
  const run = await getMigrationRun(id);
  if (!run) throw new NotFoundError("Migration run");
  res.json(run);
}

export async function retryMigrationTaskController(req: Request, res: Response): Promise<void> {
  const taskId = req.params.taskId;
  if (!taskId) throw new NotFoundError("Migration task");
  const task = await retryMigrationTask(taskId);
  res.json(task);
}
