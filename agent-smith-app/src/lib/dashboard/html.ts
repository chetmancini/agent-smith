import { SUPPORTED_AGENT_TOOLS, toolLabel } from "../agent-hosts";
import { issueCategories } from "./coverage";
import crtCss from "./crt.css" with { type: "text" };
import reportCss from "./report.css" with { type: "text" };
import css from "./dashboard.css" with { type: "text" };
// Bun 1.4 emits raw fonts as separate files. Text imports keep the CLI self-contained.
import display from "./fonts/big-shoulders-display-latin-800-normal.woff2.base64" with { type: "text" };
import displayLicense from "./fonts/big-shoulders-display-OFL.txt" with { type: "text" };
import mono from "./fonts/ibm-plex-mono-latin-500-normal.woff2.base64" with { type: "text" };
import monoLicense from "./fonts/ibm-plex-mono-OFL.txt" with { type: "text" };
import portrait from "./intercept.jpg.base64" with { type: "text" };
import { type Snapshot, measurementPolicy, selectWindow, summarizeWindow } from "./model";
import { createHistory } from "./history";
import { analyzeIncidents, incidentPolicy } from "./incidents";
import { createChannels, createFeed, monitorCapacity } from "./feed";
import { mountHealth } from "./health";
import healthCss from "./health.css" with { type: "text" };
import { monitor } from "./monitor";
import monitorCss from "./monitor.css" with { type: "text" };
import replayCss from "./replay.css" with { type: "text" };
import { createReplay, loadReplay, replayFrames } from "./replay";
import { mountDashboard } from "./view";

function face(name: string, weight: number, base64: string, license: string) {
  return `/* ${name} · ${license} */
  @font-face{font-family:"${name}";font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${base64.trim()}) format("woff2")}`;
}

export function renderHtml(source: Snapshot, live = false): string {
  return dashboardDocument(JSON.stringify(source), live);
}

export function dashboardDocument(serializedSnapshot: string, live = false): string {
  const agentNames = SUPPORTED_AGENT_TOOLS.map((tool) => [tool, toolLabel(tool).split(" ")[0]]);
  const setup = live
    ? `
    const incidentPolicy = ${JSON.stringify(incidentPolicy)};
    const analyze = ${analyzeIncidents.toString()};
    const historyReader = (${createHistory.toString()})(analyze, incidentPolicy);
    const feed = (${createFeed.toString()})((${createChannels.toString()})(analyze, incidentPolicy.windowMs), ${monitorCapacity});
    const panel = (${monitor.toString()})(feed, replay, names, incidentPolicy.windowMs);
    (${mountHealth.toString()})(panel);`
    : "";
  // Keep telemetry out of executable source and prevent a literal HTML end tag inside JSON.
  const payload = serializedSnapshot.replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; ${live ? "connect-src 'self';" : ""} font-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Activity report · Agent Smith</title><style>
${face("Big Shoulders Display", 800, display, displayLicense)}
${face("IBM Plex Mono", 500, mono, monoLicense)}
${reportCss}
${crtCss}
${css}
${replayCss}
${live ? monitorCss.replace("PORTRAIT", portrait.trim()) + healthCss : ""}</style></head>
<body class="intercept"><div class="glass" aria-hidden="true"></div>
<header><div class="wrap">
  <div class="brand identity"><svg viewBox="0 0 42 40" fill="currentColor" aria-hidden="true"><path d="M0 1h42l-4 7H13l10 12-10 12h29l-4 7H0l15-19z"/><path d="M22 12h16l-3 5H26zm4 11h12l-3 5H22z"/></svg><strong data-text="Agent Smith">Agent Smith</strong></div>
  <nav id="nav" aria-label="Report views"></nav>
  <div class="utility local"><span data-status>${live ? "Connecting" : "Snapshot"}</span><button data-crt aria-pressed="true" title="Toggle screen texture">CRT</button><button class="export" id="print" title="Print this view" aria-label="Print report"></button></div>
</div></header>
<main class="wrap"><div id="content"><noscript>Enable JavaScript to explore this local report.</noscript></div></main>
<footer class="wrap"><div class="row"><span>Agent Smith / Local snapshot</span><span id="stamp"></span></div></footer>
<script id="snapshot" type="application/json">${payload}</script>
<script>
const names = new Map(${JSON.stringify(agentNames)});
const measurement = ${JSON.stringify(measurementPolicy)};
const selectWindow = ${selectWindow.toString()};
const summarizeWindow = ${summarizeWindow.toString()};
const replay = (${createReplay.toString()})(${replayFrames.toString()}, new Set(${JSON.stringify([...issueCategories.keys()])})${live ? `, ${loadReplay.toString()}` : ""});
${setup}
(${mountDashboard.toString()})(JSON.parse(document.getElementById('snapshot').textContent), (source, scope) => summarizeWindow(selectWindow(source, scope), source.capabilities, measurement), replay, names, measurement${live ? ", panel, historyReader" : ""});</script>
</body></html>\n`;
}
