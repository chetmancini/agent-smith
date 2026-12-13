import css from "./dashboard.css" with { type: "text" };
import logo from "../../../../assets/agent-smith.svg" with { type: "text" };
import { type Snapshot, summarize } from "./model";
import { mountDashboard } from "./view";

export function renderHtml(source: Snapshot): string {
  // Keep telemetry out of executable source and prevent a literal HTML end tag inside JSON.
  const payload = JSON.stringify(source).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Activity report · Agent Smith</title><style>${css}</style></head>
<body>
<header><div class="wrap">
  <div class="brand">${logo} Agent Smith</div>
  <nav id="nav" aria-label="Report views"></nav>
  <button class="export" id="print">Print report</button>
</div></header>
<main class="wrap" id="content"><noscript>Enable JavaScript to explore this local report.</noscript></main>
<footer class="wrap"><div class="row"><span>Agent Smith · Local snapshot</span><span id="stamp"></span></div></footer>
<script id="snapshot" type="application/json">${payload}</script>
<script>(${mountDashboard.toString()})(JSON.parse(document.getElementById('snapshot').textContent), ${summarize.toString()});</script>
</body></html>\n`;
}
