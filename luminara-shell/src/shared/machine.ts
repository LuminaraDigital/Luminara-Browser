/** Contracts for the disposable machine. Pure: shared by main, preload, renderer and tests. */

export type MachinePhase = "idle" | "starting" | "running" | "closing" | "elsewhere";

export interface MachineStep { at: number; text: string; tone?: "warn" }

export interface MachineReceipt {
  schema: "luminara.machine-receipt/v1";
  image: string;
  file: { name: string; bytes: number; sha256: string } | null;
  startedAt: string;
  endedAt: string;
  endedBy: "you" | "time limit" | "storage limit" | "machine" | "start failure";
  network: "off";
  shared: "nothing" | "one read-only copy";
  acceleration: string;
  imageUnchanged: boolean;
  workingFilesDeleted: boolean; suspended?: boolean; persistent?: boolean;
  steps: MachineStep[];
}

export interface PiCheckpoint {
  task: string; at: number; updatedAt?:number; steps: string[]; result: string; file?: string; session: number;
}
export interface MachineState {
  warm?:"preparing"|"ready"; preload?:boolean;
  checkpointAt?: number; checkpointing?: boolean;
  desktopId?: number;
  full?: boolean; suspended?: boolean; legacy?: boolean;
  persistent?: boolean;
  memory?: PiCheckpoint[];
  phase: MachinePhase;
  resources: Pick<MachineProfile, "cpus" | "memoryMb" | "minutes">;
  engineReady: boolean;
  image: { name: string; bytes: number } | null;
  file: { name: string; bytes: number } | null;
  waiting: { id: string; name: string; from: string }[];
  startedAt: number;
  endsAt: number;
  acceleration: string;
  steps: MachineStep[];
  receipt: MachineReceipt | null;
  error: string;
}

export type MachineAction =
  | "state" | "pick-image" | "pick-file" | "use-waiting" | "clear-file"
  | "preload" | "forget-tasks" | "start" | "stop" | "extend" | "save-receipt";

export type MachineInput =
  | { type: "move"; x: number; y: number }
  | { type: "button"; button: 0 | 1 | 2; down: boolean }
  | { type: "wheel"; up: boolean }
  | { type: "key"; code: string; down: boolean };

export interface MachineFrame { id: string; width: number; height: number; rgb: Uint8Array }

/** Keep in step with _RISKY_SUFFIXES in chromium-forge/forge/fallback_lanes.py (a test compares them). */
export const ISOLATE_SUFFIXES = [
  ".exe", ".msi", ".msix", ".appx", ".bat", ".cmd", ".ps1", ".scr", ".dll", ".jar",
  ".dmg", ".pkg", ".app", ".apk", ".deb", ".rpm", ".appimage", ".sh",
  ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".iso", ".img", ".vhd", ".vhdx"
];

export function needsIsolation(name: string): boolean {
  const lower = name.toLowerCase();
  return ISOLATE_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

export interface MachineProfile {
  schema: "luminara.sandbox/v1";
  backend: "qemu";
  image: string;
  memoryMb: number;
  cpus: number;
  minutes: number;
}

const clamp = (value: unknown, low: number, high: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, Math.round(value))) : fallback;

/** Read the version first, so a newer file is reported instead of half-understood. */
export function readProfile(text: string): MachineProfile {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const version = /^luminara\.sandbox\/v(\d+)$/.exec(String(raw?.schema))?.[1];
  if (!version) throw new Error("This is not a machine profile.");
  if (Number(version) > 1) throw new Error("This machine profile was saved by a newer version of Luminara.");
  if (raw.backend !== "qemu") throw new Error("This machine profile needs an engine Luminara does not have.");
  return {
    schema: "luminara.sandbox/v1", backend: "qemu",
    image: typeof raw.image === "string" ? raw.image : "",
    memoryMb: clamp(raw.memoryMb, 256, 16384, 2048),
    cpus: clamp(raw.cpus, 1, 8, 2),
    minutes: clamp(raw.minutes, 5, 120, 30)
  };
}

export const DEFAULT_PROFILE: MachineProfile =
  { schema: "luminara.sandbox/v1", backend: "qemu", image: "", memoryMb: 2048, cpus: 2, minutes: 30 };

export function formatLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}\u00a0B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < 2) { value /= 1024; unit++; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}\u00a0${units[unit]}`;
}
