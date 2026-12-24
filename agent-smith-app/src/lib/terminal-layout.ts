// Measure unstyled text in terminal cells, including double-width project names.
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const clean = Bun.stripANSI(text).replace(/\p{Cc}/gu, " ");
  if (Bun.stringWidth(clean) <= width) return clean;
  let shown = "";
  for (const ch of clean) {
    if (Bun.stringWidth(shown + ch) >= width) break;
    shown += ch;
  }
  return `${shown}…`;
}

export function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));
}

export function sparkline(values: number[]): string {
  const peak = Math.max(1, ...values);
  return values.map((n) => (n ? "▁▂▃▄▅▆▇█"[Math.ceil((n / peak) * 8) - 1] : ".")).join("");
}
