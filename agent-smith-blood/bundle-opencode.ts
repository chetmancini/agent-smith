import { join } from "node:path";

// Bundle from source so a stale npm build cannot leak into a native release.
export async function bundleOpenCode(): Promise<string> {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../opencode-plugin/src/index.ts")],
    target: "node",
  });
  if (!build.success || build.outputs.length !== 1) {
    throw new AggregateError(build.logs, "Expected one OpenCode plugin bundle");
  }
  return build.outputs[0].text();
}
