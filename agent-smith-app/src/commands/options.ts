import { validateToolName, type SupportedAgentTool } from "../lib/agent-hosts";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  isTTY?: boolean;
}

export class CliUsageError extends Error {}

export function shiftValue(args: string[], flag: string): string {
  const value = args.shift();
  if (!value) {
    throw new CliUsageError(`Missing value for ${flag}`);
  }
  return value;
}

export function parseInteger(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new CliUsageError(`Invalid integer for ${flag}: ${value}`);
  }
  return parsed;
}

export function shiftSupportedToolValue(args: string[], flag: string): SupportedAgentTool {
  const value = shiftValue(args, flag);
  if (!validateToolName(value)) {
    throw new CliUsageError(`Unsupported tool for ${flag}: ${value}`);
  }
  return value;
}

export function jsonFormat(args: string[], command: string): boolean {
  const value = shiftValue(args, "--format");
  if (value !== "json" && value !== "text") throw new CliUsageError(`Unsupported ${command} format: ${value}`);
  return value === "json";
}

export function jsonOnly(command: string, args: string[]): boolean {
  for (const flag of args) {
    if (flag !== "--json") throw new CliUsageError(`Unknown ${command} argument: ${flag}`);
  }
  return args.length > 0;
}

export function writeJson(io: CliIO, payload: unknown): void {
  io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
}
