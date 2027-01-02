// Self-contained browser report with no external fetches.
// Content comes from AI reading untrusted code, so always pass strings through `text` or `prose`.
import { createHash } from "node:crypto";
import { parseScanMode } from "../agents/mode.ts";
import type { Candidate, ExcludedPath, Finding, ScanReport, Trigger, UnitStatus, Verification } from "../contracts.ts";
import { displayLang, many, rt, type Text, toLang, writingIn } from "../i18n/index.ts";
import { depthLabel } from "../ui/ask.ts";
import { type FindingRow, localTime, type RunView, type Status, STATUSES, type UnitRow, usd, viewOf } from "../ui/run.ts";
import { cap, clean } from "./text.ts";

const ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITY[c]!);
const text = (value: unknown, max = 20_000) => escape(cap(clean(value), max));
const line = (value: unknown, max = 500) => text(clean(value).replace(/\s+/g, " ").trim(), max);

/** Anchor ID for a finding or work unit, also linked from the terminal UI. */
const anchor = (kind: string, id: string) => `${kind}-${id.replace(/[^A-Za-z0-9-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}`)}`;
export const findingAnchor = (id: string) => anchor("bug", id);
export const unitAnchor = (id: string) => anchor("unit", id);

// ───── Text formatting ─────

const inline = (value: string) =>
  value
    .split(/(`[^`\n]+`)/)
    .map((part) => (/^`[^`]+`$/.test(part) ? `<code>${escape(part.slice(1, -1))}</code>` : escape(part).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")))
    .join("");

/** Render a single-line title with inline code spans styled. */
const title = (value: unknown, max = 500) => inline(cap(clean(value).replace(/\s+/g, " ").trim(), max));

const codeBlock = (value: unknown, max = 40_000) => `<div class="code"><pre>${text(value, max).replace(/\n+$/, "")}</pre></div>`;

/** Render a small subset of AI-generated markdown (headings, lists, code, bold); emit everything else verbatim. */
function prose(value: unknown): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  let items: string[] = [];
  const flush = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
    if (items.length) out.push(`<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>`);
    paragraph = [];
    items = [];
  };
  const lines = cap(clean(value).trim(), 40_000).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
    if (fence) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence)) code.push(lines[i]!);
      out.push(codeBlock(code.join("\n")));
      continue;
    }
    const heading = /^#{1,6}\s+(.+)/.exec(l)?.[1];
    const item = /^\s*(?:[-*・]|\d+[.)])\s+(.+)/.exec(l)?.[1];
    if (heading) {
      flush();
      out.push(`<h4>${inline(heading)}</h4>`);
    } else if (item) {
      if (paragraph.length) flush();
      items.push(inline(item));
    } else if (!l.trim()) flush();
    else if (items.length && /^\s{2,}/.test(l)) items.push(`${items.pop()}<br>${inline(l.trim())}`);
    else {
      if (items.length) flush();
      paragraph.push(l);
    }
  }
  flush();
  return out.join("\n");
}

// ───── UI components ─────

const NAME: Record<Status, Text> = { confirmed: "Confirmed", verifying: "Verifying", open: "Unverified", undecided: "Undecided", ruled_out: "Ruled out", withdrawn: "Withdrawn" };
const SEVERITY: Record<Candidate["severity"], Text> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };
const UNIT: Record<UnitStatus, Text> = { pending: "Not started", running: "Interrupted", done: "Done", incomplete: "Incomplete" };
const TRIAGE: Record<string, Text> = { accepted: "Accepted", dismissed: "Dismissed", fixed: "Fixed" };
const TRIGGERS: Record<Trigger, Text> = {
  valid: "input that satisfies the spec and type preconditions",
  must_reject: "input the spec explicitly says must be rejected",
  external: "input arriving from outside the project",
};
const EXCLUDED: Record<ExcludedPath["reason"], Text> = {
  secret: "may contain secrets", outside_link: "link pointing outside the target", dependency: "dependency package", binary: "not text", too_large: "too large", special: "special file",
};

const say = (key: Text, ...values: Parameters<typeof rt> extends [unknown, ...infer V] ? V : never) => escape(rt(key, ...values));
const section = (name: Text, body: string) => (body ? `<section><h2>${say(name)}</h2>${body}</section>` : "");
const facts = (rows: Array<[Text, string]>) => `<dl>${rows.map(([name, value]) => `<div><dt>${say(name)}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
const folded = (name: string, body: string) => (body ? `<details><summary>${name}</summary>${body}</details>` : "");
const list = (items: readonly string[]) => (items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>` : "");
const severityOf = (c: Candidate) => (Object.hasOwn(SEVERITY, c.severity) ? c.severity : "low");
const severity = (c: Candidate) => `<span class="sev ${severityOf(c)}">${Object.hasOwn(SEVERITY, c.severity) ? say(SEVERITY[c.severity]) : "?"}</span>`;
const percent = (ratio: number) => `${Math.floor(Math.min(1, ratio) * 100)}%`;
const bar = (ratio: number) => `<progress max="100" value="${Math.floor(Math.min(1, ratio) * 100)}"></progress>`;

function verdict({ data, status }: FindingRow): string {
  const { runs } = data.verdict;
  const failures = runs.filter((r) => r.kind === "failure").length;
  const key: Text = status === "confirmed"
    ? !failures ? "Confirmed: reproduced by running code" : runs.some((r) => r.kind === "control") ? "Confirmed: failed in {0}, and the control run passed" : "Confirmed: failed in {0}"
    : status === "ruled_out" ? "Ruled out: judged not to be a bug"
    : status === "withdrawn" ? "Withdrawn: taken back before verification by the agent that recorded it"
    : data.openReason === "could_not_run" ? "Unverified: the reproduction could not be run here"
    : status === "undecided" ? "Undecided: investigated, but the result was not clear" : "Unverified: neither confirmed nor ruled out";
  return `<div class="verdict ${status}"><strong>${say(key, many(failures, "run"))}</strong>${prose(data.verdict.reason)}</div>`;
}

function output({ verdict: { runs } }: Finding): string {
  const result = runs.find((r) => r.kind === "failure")?.result;
  if (!result) return "";
  const streams = [["stdout", result.stdout], ["stderr", result.stderr]].filter(([, value]) => value);
  return `<p>${result.timedOut ? say("Timed out") : say("Exit code {0}", Number(result.code))}</p>${streams.map(([name, value]) => `<h4>${name}</h4>${codeBlock(value)}`).join("")}`;
}

function findingPage(f: FindingRow, run: RunView, previous: FindingRow | undefined, next: FindingRow | undefined): string {
  const { candidate: c, evidence, triage } = f.data;
  const unit = run.units.find((u) => u.data.unit.id === c.unitId);
  const link = (row: FindingRow | undefined, rel: Text) => (row ? `<a href="#${findingAnchor(row.data.candidate.id)}"><small>${say(rel)}</small>${title(row.data.candidate.title, 200)}</a>` : "<span></span>");
  return `<article class="page" id="${findingAnchor(c.id)}">
<p class="tags">${severity(c)}<span>${say(NAME[f.status])}</span>${triage && Object.hasOwn(TRIAGE, triage.status) ? `<span>${say(TRIAGE[triage.status]!)}</span>` : ""}<span>${line(c.id, 40)}</span><span>${line(c.category, 200)}</span></p>
<h1>${title(c.title)}</h1>
<p class="place"><code>${line(f.place, 1000)}</code></p>
${verdict(f)}
${triage?.note ? section("Triage", prose(triage.note)) : ""}
${section("Description", prose(c.description))}
${evidence ? section("Expected behavior", `${prose(evidence.basis)}${evidence.trigger ? `<p class="note">${say("Input used to reproduce: {0} (classified by the verifier AI)", rt(TRIGGERS[evidence.trigger]))}</p>` : ""}`) : ""}
${evidence?.counterevidence ? section("Counterevidence check", prose(evidence.counterevidence)) : ""}
${evidence?.severityReason ? section("Severity rationale", prose(evidence.severityReason)) : ""}
${evidence ? section("Explanation", prose(evidence.explanation)) : ""}
${evidence ? section("Reproduction code", `${codeBlock(evidence.repro.code)}${folded(say("Control code (normal input)"), codeBlock(evidence.repro.control))}`) : ""}
${section("Output of the reproduction", output(f.data))}
${unit ? `<p class="note">${say("Coverage")}: <a href="#${unitAnchor(unit.data.unit.id)}">${line(unit.data.unit.title, 200)}</a></p>` : ""}
<nav class="turn">${link(previous, "Previous")}${link(next, "Next")}</nav>
</article>`;
}

// ───── Overview page ─────

/** Surface unknowns and gaps at the top so the report is not misread as "bug-free". */
function warnings(run: RunView, running: boolean): string {
  const { report, count, units, undone } = run;
  const out: string[] = [];
  if (running) out.push(say("The scan is still running. These are its results so far."));
  else if (!report.complete)
    out.push(say(!units.length ? "No work units were created, so nothing was examined."
      : undone ? "Incomplete: {0} of {1} not done, so bugs may remain there."
      : "Incomplete: the work units are done, but some of the verification or the final summary did not finish.", undone, many(units.length, "work unit")));
  if (!count.confirmed && !running) out.push(`${say("No confirmed bugs")} — ${say("This does not mean there are no bugs.")}`);
  return out.map((w) => `<p class="warn">${w}</p>`).join("");
}

function overviewPage(run: RunView, running: boolean): string {
  const { report, count } = run;
  const { origin, setup, verifications = [], instructions } = report;
  const shown = STATUSES.filter((s) => count[s] || s === "confirmed" || s === "open");
  const address = origin && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(origin.url) ? `<a href="${escape(origin.url)}" rel="noreferrer">${escape(origin.url)}</a>` : line(origin?.url);
  const later = (v: Verification) =>
    `${escape(localTime(v.startedAt))} — ${say("Candidates concluded: {0}", v.settled.length)}, ${escape(usd(v.spentUsd))}${Number(v.changedFiles) > 0 ? ` (${say("Files changed since the scan: {0} (candidates were checked against the changed code)", Number(v.changedFiles))})` : ""}`;
  return `<article class="page" id="overview">
<p class="tags"><span>${say("Scan report")}</span></p>
<h1>${line(run.target)}</h1>
${warnings(run, running)}
<div class="counts">${shown.map((s) => `<div class="${s}"><strong>${count[s]}</strong>${say(NAME[s])}</div>`).join("")}</div>
${section("Summary", `${verifications.length && clean(report.summary).trim() ? `<p class="note">${say("This summary was written at the end of the scan. It does not include the later verification.")}</p>` : ""}${prose(report.summary)}`)}
${section("Cannot confirm", list((setup.limits ?? []).map((l) => line(l, 2000))))}
${section("Run", facts([
    ...(origin ? [["Repository", `${address} <code>${line(origin.commit.slice(0, 10))}</code>${origin.path ? ` ${line(origin.path)}` : ""}`]] : [["Target", `<code>${line(report.target, 2000)}</code>`]]) as Array<[Text, string]>,
    ["Started", escape(localTime(report.startedAt))],
    ["Duration", escape(run.duration)],
    ...(parseScanMode(report.mode) ? [["Scan mode", say(depthLabel(parseScanMode(report.mode)!))]] : []) as Array<[Text, string]>,
    ["Cost", report.cost.limitUsd !== null && Number.isFinite(report.cost.limitUsd) && report.cost.limitUsd > 0 ? `${escape(usd(report.cost.spentUsd))} / ${escape(usd(report.cost.limitUsd))}` : escape(usd(report.cost.spentUsd))],
    ...(verifications.length ? [["Later verification", escape(usd(run.laterUsd))]] : []) as Array<[Text, string]>,
    ["Model", line(run.models)],
    ["Run ID", `<code>${line(report.runId)}</code>`],
  ]))}
${section("Later verification", list(verifications.map(later)))}
${section("Instructions to the chief", (instructions ?? []).map((i) => `<div class="said">${prose(i.text)}<div>${i.reply ? prose(i.reply) : `<p class="note">${say(i.delivered ? "Delivered, no reply" : "Not delivered")}</p>`}</div></div>`).join(""))}
${section("Project overview", prose(report.overview))}
</article>`;
}

function unitBlock({ data: { unit, status, note }, ratio, read, lines, files }: UnitRow): string {
  return `<section class="unit" id="${unitAnchor(unit.id)}"><h3>${line(unit.title, 200)}</h3>
<p class="note">${say(Object.hasOwn(UNIT, status) ? UNIT[status] : "unknown")} ・ ${say("{0} read, {1} of {2}", percent(ratio), read, many(lines, "line"))}</p>${bar(ratio)}
${folded(say("Details"), `${unit.lens ? `<h4>${say("Focus")}</h4>${prose(unit.lens)}` : ""}${unit.reason ? `<h4>${say("Why")}</h4>${prose(unit.reason)}` : ""}${note ? `<h4>${say("Report from the agent")}</h4>${prose(note)}` : ""}
<h4>${say("Files")}</h4><table>${files.slice(0, 500).map((f) => `<tr><td><code>${line(f.path, 1000)}</code></td><td>${f.read} / ${f.lines}</td></tr>`).join("")}</table>`)}</section>`;
}

function coveragePage({ report, units }: RunView): string {
  const read = units.reduce((n, u) => n + u.read, 0);
  const total = units.reduce((n, u) => n + u.lines, 0);
  const excluded = [...(report.plan?.exclusions ?? []).map((e) => `<code>${line(e.path)}</code> ${line(e.reason)}`), ...report.excluded.map((e) => `<code>${line(e.path)}</code> ${say(EXCLUDED[e.reason] ?? "unknown")}`)];
  return `<article class="page" id="coverage">
<h1>${say("Coverage")}</h1>
<p class="note">${say("Computed from tool execution records. Code that was read is not necessarily free of bugs.")}</p>
${total ? `<p>${say("{0} read, {1} of {2}", percent(read / total), read, many(total, "line"))}</p>${bar(read / total)}` : ""}
${units.map(unitBlock).join("\n")}
${section("How the work was split", prose(report.plan?.rationale))}
${section("Excluded paths", `${list(excluded.slice(0, 500))}${excluded.length > 500 ? `<p class="note">${say("and {0} more", excluded.length - 500)}</p>` : ""}`)}
${section("Environment setup", list(report.setup.notes.map((n) => line(n, 2000))))}
</article>`;
}

function sidebar(run: RunView): string {
  const groups = STATUSES.flatMap((status) => {
    const rows = run.findings.filter((f) => f.status === status);
    if (!rows.length) return [];
    const items = rows.map(({ data: { candidate: c }, place }) => `<a href="#${findingAnchor(c.id)}" title="${line(place, 1000)}">${severity(c)}<span>${title(c.title, 300)}</span></a>`);
    return [`<details open><summary>${say(NAME[status])} <small>${rows.length}</small></summary>${items.join("\n")}</details>`];
  });
  return `<aside><p class="brand">plastic</p>
<nav><a href="#overview"><span>${say("Overview")}</span></a><a href="#coverage"><span>${say("Coverage")}</span></a></nav>
<input type="search" placeholder="${say("Filter")}" aria-label="${say("Filter")}" hidden>
<nav id="findings">${groups.join("\n")}</nav></aside>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--side:#f7f8f7;--raised:#f1f3f1;--border:#e3e6e3;--fg:#1c1f1c;--dim:#667066;--accent:#2f7d1c;--pick:#e3f0de;--crit:#c0183a;--high:#c2500f;--med:#8a6500;--warn:#7a5200;--warn-bg:#fff6df}
@media(prefers-color-scheme:dark){:root{--bg:#101110;--side:#161816;--raised:#1d201d;--border:#2a2e2a;--fg:#e8eae8;--dim:#949c94;--accent:#79c55f;--pick:#233320;--crit:#ff6b86;--high:#ff9a68;--med:#e3c567;--warn:#f0c469;--warn-bg:#2b2413}}
*{box-sizing:border-box}
html{scroll-padding-top:24px}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.75 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;display:grid;grid-template-columns:340px minmax(0,1fr)}
a{color:var(--accent)}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
aside{position:sticky;top:0;height:100vh;overflow-y:auto;background:var(--side);border-right:1px solid var(--border);padding:20px 12px}
.brand{margin:0 0 12px;padding:0 10px;font-weight:700;color:var(--accent)}
aside a{display:flex;gap:10px;align-items:baseline;padding:6px 10px;border-radius:6px;color:var(--fg);text-decoration:none;font-size:13.5px;line-height:1.5}
aside a>span:last-child{min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
aside a:hover{background:var(--raised)}
aside a[aria-current]{background:var(--pick)}
aside input{width:100%;margin:12px 0 4px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit;font-size:13.5px}
aside summary{padding:12px 10px 4px;font-size:13px;font-weight:600;cursor:pointer;color:var(--fg)}
small{color:var(--dim);font-weight:400}
main{padding:40px 48px 80px;min-width:0}
.page{max-width:820px;margin:0 auto 80px;scroll-margin-top:200px}
.js .page:not(.on){display:none}
h1{margin:4px 0 8px;font-size:24px;line-height:1.45;overflow-wrap:anywhere}
h2{margin:36px 0 8px;font-size:17px}
h3{margin:0;font-size:15px}
h4{margin:18px 0 4px;font-size:14px}
p,ul{margin:0 0 12px;overflow-wrap:anywhere}
ul{padding-left:22px}
p code,li code,dd code{background:var(--raised);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
.tags{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0;color:var(--dim);font-size:13px}
.sev{flex:none;font-weight:600;font-size:12.5px;color:var(--dim)}
.sev.critical{color:var(--crit)}.sev.high{color:var(--high)}.sev.medium{color:var(--med)}
.note{color:var(--dim);font-size:13.5px}
.verdict{margin:20px 0;padding:14px 18px;border-radius:8px;background:var(--raised)}
.verdict.confirmed strong{color:var(--accent)}
.verdict p{margin:4px 0 0;color:var(--dim);font-size:14px}
.warn{padding:12px 16px;border-radius:8px;background:var(--warn-bg);color:var(--warn)}
.counts{display:flex;flex-wrap:wrap;gap:12px 40px;margin:24px 0;color:var(--dim);font-size:13.5px}
.counts strong{display:block;font-size:30px;line-height:1.3;color:var(--fg)}
.counts .confirmed strong{color:var(--accent)}
.code{position:relative;margin:0 0 12px}
pre{margin:0;padding:14px 16px;overflow:auto;max-height:640px;border-radius:8px;background:var(--raised);line-height:1.6;tab-size:2}
.code button{position:absolute;top:8px;right:8px;padding:3px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit;font-size:12px;cursor:pointer}
main details{margin:8px 0}
main summary{cursor:pointer;color:var(--dim);font-size:14px}
main details[open]>summary{margin-bottom:8px}
dl{margin:0}
dl div{display:grid;grid-template-columns:150px minmax(0,1fr);padding:5px 0}
dt{color:var(--dim)}
dd{margin:0;overflow-wrap:anywhere}
.unit{margin:24px 0;scroll-margin-top:24px}
.unit p{margin:2px 0 6px}
progress{display:block;width:100%;height:6px;border:0;border-radius:3px;overflow:hidden;background:var(--raised);accent-color:var(--accent);appearance:none}
progress::-webkit-progress-bar{background:var(--raised)}
progress::-webkit-progress-value{background:var(--accent)}
progress::-moz-progress-bar{background:var(--accent)}
table{width:100%;border-collapse:collapse;font-size:13px}
td{padding:4px 0;border-bottom:1px solid var(--border);overflow-wrap:anywhere}
td:last-child{text-align:right;white-space:nowrap;padding-left:16px;color:var(--dim)}
.said{margin:0 0 20px}
.said>div{padding-left:16px;border-left:2px solid var(--border);color:var(--dim)}
.turn{display:flex;justify-content:space-between;gap:32px;margin-top:48px;padding-top:20px;border-top:1px solid var(--border);font-size:14px;line-height:1.5}
.turn a{max-width:48%;text-decoration:none;color:var(--fg)}
.turn a:last-child{text-align:right}
.turn a:hover{color:var(--accent)}
.turn small{display:block}
@media(max-width:860px){body{display:block}aside{position:static;height:auto;max-height:45vh;border-right:0;border-bottom:1px solid var(--border)}main{padding:24px 20px 60px}dl div{grid-template-columns:110px minmax(0,1fr)}}
@media print{body{display:block}aside,.turn,.code button{display:none}.js .page:not(.on){display:block}pre{max-height:none;white-space:pre-wrap}}
`;

/** Paginates views, adds filtering, and wires copy buttons; all pages remain readable inline even without JS. */
const SCRIPT = `
const pages=[...document.querySelectorAll(".page")],links=[...document.querySelectorAll("aside a")];
document.documentElement.classList.add("js");
function show(first){
  const spot=document.getElementById(location.hash.slice(1));
  const page=spot&&spot.closest(".page")||pages[0];
  for(const p of pages)p.classList.toggle("on",p===page);
  for(const l of links){const own=l.hash==="#"+page.id;l.toggleAttribute("aria-current",own);if(own&&first===true)l.scrollIntoView({block:"center"});}
  if(spot&&spot!==page){const more=spot.querySelector("details");if(more)more.open=true;spot.scrollIntoView();}else scrollTo(0,0);
}
addEventListener("hashchange",show);
show(true);
const search=document.querySelector("aside input");
search.hidden=false;
search.addEventListener("input",()=>{
  const words=search.value.toLowerCase().split(/\\s+/).filter(Boolean);
  for(const group of document.querySelectorAll("#findings details")){
    let some=false;
    for(const l of group.querySelectorAll("a")){const hay=(l.textContent+" "+l.title+" "+l.hash).toLowerCase();l.hidden=!words.every(w=>hay.includes(w));l.style.display=l.hidden?"none":"";some=some||!l.hidden;}
    group.style.display=some?"":"none";
  }
});
const {copy,copied}=document.body.dataset;
if(navigator.clipboard)for(const box of document.querySelectorAll(".code")){
  const button=document.createElement("button");
  button.textContent=copy;
  button.addEventListener("click",()=>navigator.clipboard.writeText(box.querySelector("pre").textContent).then(()=>{button.textContent=copied;setTimeout(()=>{button.textContent=copy},1500)},()=>{}));
  box.append(button);
}
`;

/** Strict CSP allowing only the hashed inline script above, blocking any injected script even if escaping ever fails. */
export const HTML_POLICY = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'; base-uri 'none'; form-action 'none'`;

/** Render headings in the scan's language. */
export function renderHtml(report: ScanReport, { running = false }: { running?: boolean } = {}): string {
  const lang = report.language === undefined ? displayLang() : toLang(report.language);
  return writingIn(lang, () => {
    const run = viewOf(report.runId, report, "");
    return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${HTML_POLICY}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${line(run.target, 200)} — plastic</title>
<style>${STYLE}</style>
</head>
<body data-copy="${say("Copy")}" data-copied="${say("Copied")}">
${sidebar(run)}
<main>
${overviewPage(run, running)}
${run.findings.map((f, i) => findingPage(f, run, run.findings[i - 1], run.findings[i + 1])).join("\n")}
${coveragePage(run)}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
  });
}
