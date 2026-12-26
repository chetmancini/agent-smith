// Installed plugins keep the source registration's matchers, order, timeout,
// async flags and host-specific settings. Only their command changes.
const hosts = new Map([
  ["hooks/hooks.json", "claude"],
  [".codex/hooks.json", "codex"],
  ["gemini-extension/hooks/hooks.json", "gemini"],
  [".grok/hooks/hooks.json", "grok"],
  ["grok-plugin/hooks/hooks.json", "grok"],
]);

interface HookManifest {
  hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
}

export function nativeHookManifest(path: string, source: string): string {
  const host = hosts.get(path);
  if (!host) return source;
  const manifest = JSON.parse(source) as HookManifest;
  for (const group of Object.values(manifest.hooks).flat()) {
    for (const hook of group.hooks) {
      // Gemini expresses path separators as ${/}. Grok has two legacy paths
      // to the same script. Neither needs resolving in a native installation.
      const command = hook.command.replaceAll(/\$\{\/\}/g, "/");
      const script = command.match(/\/hooks\/([a-z-]+)\.sh\b/);
      const prefix = command.match(/^((?:[A-Z_]+=[a-z_]+ )*)bash /);
      if (!script || !prefix) throw new Error(`Unrecognized hook command in ${path}: ${hook.command}`);
      const name = script[1];
      const env = prefix[1] || `AGENT_SMITH_TOOL=${host} `;
      if (!env.split(" ").includes(`AGENT_SMITH_TOOL=${host}`)) throw new Error(`Wrong hook host in ${path}`);
      // The installer replaces this token with one shell-quoted absolute path.
      // Never retry a failed invocation: it may have already appended an event.
      const io =
        name === "analyze-trigger" ? " </dev/null >/dev/null 2>&1" : name === "vague-prompt" ? " 2>/dev/null" : "";
      hook.command = `${env}__SMITH_NATIVE_EXECUTABLE__ hook ${name}${io} || :`;
    }
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
