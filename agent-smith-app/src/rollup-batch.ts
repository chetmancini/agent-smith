import { resolvePaths } from "./lib/paths";
import { rollupEvents } from "./lib/rollup";

const result = rollupEvents(resolvePaths(), { drain: true });
console.log(`Rollup complete: ${result.ingestedEvents} events, ${result.skippedLines} skipped lines`);
