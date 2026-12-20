import { lastInput } from "../runtime/events";
import { WuxError } from "../runtime/errors";
import { listRunMetadata, listRuns, type ListRunOptions, type RunMeta, type RunStatus } from "../runtime/runs";
import {
  classifySessionLiveness,
  connectionForMeta,
  probeSession,
  type TmuxConnection,
  type TmuxSessionProbe,
  type TmuxSessionState,
} from "../runtime/tmux";

export type DisplayStatus = RunStatus | "unknown";

export interface StatusRow {
  name: string;
  backend: string;
  status: DisplayStatus;
  owner: string;
  cwd: string;
  // Concurrency visibility derived from the latest mutation event (frozen §2/§3).
  lastInputBy?: string | null;
  lastInputAt?: string | null;
}

export interface StatusResult {
  rows: StatusRow[];
}

export type StatusJsonRun = RunMeta & { command: string[]; liveness: TmuxSessionState; derivedStatus: DisplayStatus };

export interface StatusJsonResult {
  runs: StatusJsonRun[];
}

export interface StatusJsonOptions {
  probe?: (session: string, connection: TmuxConnection) => Promise<TmuxSessionProbe>;
  readMeta?: ListRunOptions["readMeta"];
}

export async function statusRows(): Promise<StatusRow[]> {
  const runs = await listRuns();
  const rows = await Promise.all(
    runs.map(async (run) => {
      const [probe, input] = await Promise.all([probeSession(run.tmuxSession, connectionForMeta(run)), lastInput(run.name)]);
      return {
        name: run.name,
        backend: run.backend,
        status: run.status === "failed" && probe.state === "unavailable" ? "unknown" : deriveStatus(run, probe.state === "live"),
        owner: run.owner,
        cwd: run.cwd,
        lastInputBy: input.lastInputBy,
        lastInputAt: input.lastInputAt,
      };
    }),
  );

  return rows.sort((left, right) => left.name.localeCompare(right.name));
}

export function deriveStatus(run: RunMeta, live: boolean): DisplayStatus {
  if (live && (run.status === "waiting" || run.status === "blocked")) return run.status;
  if (live) return "running";
  if (run.status === "stopped") return "stopped";
  if (run.status === "failed") return "failed";
  return "unknown";
}

export function formatStatusRows(rows: StatusRow[]): string {
  const table = [
    ["NAME", "BACKEND", "STATUS", "OWNER", "CWD"],
    ...rows.map((row) => [row.name, row.backend, row.status, row.owner, row.cwd]),
  ];
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  const lines = table.map((row) =>
    row
      .map((cell, column) => {
        if (column === row.length - 1) return cell;
        return cell.padEnd(widths[column]);
      })
      .join("  ")
      .trimEnd(),
  );

  return `${lines.join("\n")}\n`;
}

export async function statusCommand(): Promise<StatusResult> {
  return { rows: await statusRows() };
}

export async function statusJsonCommand(options: StatusJsonOptions = {}): Promise<StatusJsonResult> {
  const runs = await listRunMetadata({ readMeta: options.readMeta });
  const enriched = await Promise.all(
    runs.map(async (run) => {
      let connection: TmuxConnection;
      try {
        connection = connectionForMeta(run);
      } catch (error) {
        if (error instanceof WuxError) {
          return { ...run, command: run.command ?? [], liveness: "unavailable" as const, derivedStatus: "unknown" as const };
        }
        throw error;
      }
      const probe = await (options.probe ?? probeSession)(run.tmuxSession, connection);
      const liveness = classifySessionLiveness(probe);
      return { ...run, command: run.command ?? [], liveness, derivedStatus: deriveJsonStatus(run, liveness) };
    }),
  );
  return { runs: enriched };
}

function deriveJsonStatus(run: RunMeta, liveness: TmuxSessionState): DisplayStatus {
  if (liveness === "unavailable") return "unknown";
  return deriveStatus(run, liveness === "live");
}
