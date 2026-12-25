import css from "./dashboard.css" with { type: "text" };
// Bun 1.4 emits raw fonts as separate files. Text imports keep the CLI self-contained.
import display from "./fonts/big-shoulders-display-latin-800-normal.woff2.base64" with { type: "text" };
import mono from "./fonts/ibm-plex-mono-latin-500-normal.woff2.base64" with { type: "text" };
import displayLicense from "./fonts/big-shoulders-display-OFL.txt" with { type: "text" };
import monoLicense from "./fonts/ibm-plex-mono-OFL.txt" with { type: "text" };
import { type Snapshot, summarize } from "./model";
import { mountDashboard } from "./view";

function face(name: string, weight: number, base64: string, license: string) {
  return `/* ${name} · ${license} */
  @font-face{font-family:"${name}";font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${base64.trim()}) format("woff2")}`;
}

export function renderHtml(source: Snapshot): string {
  return dashboardDocument(JSON.stringify(source));
}

export function dashboardDocument(serializedSnapshot: string): string {
  // Keep telemetry out of executable source and prevent a literal HTML end tag inside JSON.
  const payload = serializedSnapshot.replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Activity report · Agent Smith</title><style>
${face("Big Shoulders Display", 800, display, displayLicense)}
${face("IBM Plex Mono", 500, mono, monoLicense)}
${css}</style></head>
<body>
<header><div class="wrap">
  <div class="brand"><svg viewBox="0 0 42 40" fill="currentColor" aria-hidden="true"><path d="M0 1h42l-4 7H13l10 12-10 12h29l-4 7H0l15-19z"/><path d="M22 12h16l-3 5H26zm4 11h12l-3 5H22z"/></svg>Agent Smith</div>
  <nav id="nav" aria-label="Report views"></nav>
  <div class="utility"><span>Snapshot</span><button class="export" id="print" title="Print this view" aria-label="Print report"></button></div>
</div></header>
<main class="wrap" id="content"><noscript>Enable JavaScript to explore this local report.</noscript></main>
<footer class="wrap"><div class="row"><span>Agent Smith / Local snapshot</span><span id="stamp"></span></div></footer>
<script id="snapshot" type="application/json">${payload}</script>
<script>(${mountDashboard.toString()})(JSON.parse(document.getElementById('snapshot').textContent), ${summarize.toString()});</script>
</body></html>\n`;
}
