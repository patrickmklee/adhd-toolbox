#!/usr/bin/env node
// Read-only analytics for the what-were-we-doing-again handoff, from Claude Code transcripts:
//   Trigger  - does the Stop hook ask on the right turns, and does the session comply?
//   Format   - does each handoff follow the template (words, slots, grounds, rival, owner)?
//   Pick-up  - are saved handoffs resumed by a later session, and how did the pick-up land?
// Turns and headings use the hook's own analyzeTurn/findHeading, so "turn" and "handoff" mean what the hook means.
// Never calls decide(): that writes ~/.claude/handoffs and marker files. Unreadable data is counted, not fatal.
//
// node plugins/adhd-kit/scripts/handoff-analytics.js [--projects DIR] [--since YYYY-MM-DD]
//      [--exclude REGEX (default: agent-toolbox|skill-creator|workspace-optimizer, the dev and eval folders; "" for none)] [--json] [--details]
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const H = require("../hooks/handoff.js");

const HOOK_FILE = /hooks[\\/]handoff\.js/;
const NUDGE_TEXT = /This turn made \d+ tool calls\. End your message with one/;
const SAVED_MSG = /^Handoff saved: (.+?)\s*$/;
const LEADING_REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/;
// A pick-up names a handoff, or resumes/picks up a thread, session or where we left off. "pick up the pace" and
// "resume the <command> run" are not pick-ups.
const PICKUP_PROMPT = /\.claude[\\/]handoffs|\b(?:resume|pick(?:ing)? up)\b[^\n]{0,60}?\bhandoffs?\b|\bhandoffs?\b[^\n]{0,60}?\b(?:resume|pick(?:ing)? up)\b|\b(?:resume|pick(?:ing)? up)\b[^.\n]{0,40}?\b(?:thread|where (?:we|i|you) left|left off|last session)\b|what were we doing/i;
const SKILL_COMMAND = /<command-name>\/(?:adhd-kit:)?what-were-we-doing-again<\/command-name>/;
const ASKED_PROMPT = /handoff|step(?:ping)? away|what were we doing|wrap(?:ping)? up|gotta (?:run|go)|heading (?:out|off)|write (?:it )?down|where we are|signing off|\bbrb\b/i;
const GROUNDS = /\(\s*(verified\b|operator\b|recall\b)/i;
const RIVAL = /\b(over|instead of|rather than)\b/i;
// A slot opens on "- **Decided**: …", "**Decided:** …", "**Decided** (owner):" or a bare "**Next**" line.
const SLOT_LINE = /^ ?(?:[-*]\s+)?\*\*\s*(Decided|Changed|Verified|Open|Next)\b([^*]*)\*\*(.*)$/i;
const SUB_LINE = /^\s*[-*]\s+(.*)$/;

const lower = (s) => String(s).toLowerCase();

// "<folder>/<file>" for a path under .../handoffs/<folder>/<file>.md, lower-cased; null otherwise.
function keyOf(p) {
  const m = String(p).match(/handoffs[\\/]+([^\\/]+)[\\/]+([^\\/]+\.md)$/i);
  return m ? `${lower(m[1])}/${lower(m[2])}` : null;
}

// The pick-up reply's first line: what kind of pick-up, and which handoff files it names.
function parseResumed(text) {
  if (!H.RESUMED_LINE.test(String(text))) return null;
  const first = String(text).trim().split("\n")[0];
  const head = first.slice(0, 400);
  const kind = /;\s*audit\b/i.test(head) ? "audit"
    : /state (?:has )?moved/i.test(head) ? "moved"
    : /Next:\s*done\b|\bis (?:already )?done\b/i.test(head) ? "done"
    : /Next:|Next is still|still (?:pending|waiting)/i.test(head) ? "pending" : "other";
  const tokens = first.match(/[^\s`'"(),;]+\.md\b/g) || [];
  const refs = tokens.map((t) => {
    const m = t.match(/handoffs[\\/]+([^\\/]+)[\\/]+([^\\/]+\.md)$/i);
    // An elided folder ("…/x.md") names the file only.
    return m && !/^(?:\u2026|\.{2,})$/.test(m[1]) ? { folder: lower(m[1]), file: lower(m[2]) } : { folder: null, file: lower(path.basename(t.replace(/\\/g, "/"))) };
  });
  const full = refs.filter((r) => r.folder);
  return { kind, first, refs: full.length ? full : refs };
}

function units(slot) {
  if (!slot) return [];
  if (slot.subs.length) return slot.subs;
  return slot.inline.split(/(?<=[.!?])\s+(?=[A-Z`"(])/).map((s) => s.trim()).filter(Boolean);
}

// Template checks on one `## Handoff: <topic>` section.
function checkFormat(section) {
  const text = String(section);
  const heading = H.findHeading(text);
  const topic = heading ? heading.topic : null;
  const all = text.split("\n");
  const body = all.slice(1);
  const words = body.join(" ").split(/\s+/).filter((w) => /\w/.test(w)).length;
  const slots = {};
  let cur = null;
  for (const line of body) {
    const m = line.match(SLOT_LINE);
    if (m) {
      const lm = m[3].match(/^\s*(\([^)]*\))?\s*:?\s*/);
      cur = slots[lower(m[1])] = { label: m[2] + (lm[1] || ""), inline: m[3].slice(lm[0].length), subs: [] };
      continue;
    }
    if (!cur || !line.trim()) continue;
    const s = line.match(SUB_LINE);
    if (s) cur.subs.push(s[1].trim());
    else if (cur.subs.length) cur.subs[cur.subs.length - 1] += " " + line.trim();
    else cur.inline += " " + line.trim();
  }
  const dec = units(slots.decided);
  const lead = units(slots.open).filter((u) => /\blead(?:ing)?\b/i.test(u));
  const next = slots.next;
  const nextText = next ? [next.label, next.inline, ...next.subs].join(" ") : "";
  // The template tags Next "(you)" or "(me)"; an owner named in words ("(operator)", "Yours:", "I build") also counts.
  const tagM = nextText.match(/\(\s*(you|me)\b[^)]*\)/i);
  const wordM = tagM || nextText.match(/\(\s*(?:the )?(user|operator|owner)(?:'s)?\s*\)/i) || nextText.match(/\b(yours|your call|you)\b/i)
    || nextText.match(/\b(operator|owner|user)\b/i) || nextText.match(/\b(I|me|my)\b/);
  const ownerOf = (w) => (/^(yours|your call|you)$/i.test(w) ? "you" : /^(i|me|my)$/i.test(w) ? "me" : lower(w));
  const f = {
    topic,
    words,
    slots: Object.fromEntries(["decided", "changed", "verified", "open", "next"].map((k) => [k, !!slots[k]])),
    decided: { units: dec.length, grounded: dec.filter((u) => GROUNDS.test(u)).length, withRival: dec.filter((u) => RIVAL.test(u)).length },
    open: { leading: lead.length, leadingGrounded: lead.filter((u) => GROUNDS.test(u)).length },
    next: { present: !!next, owner: wordM ? ownerOf(wordM[1]) : null, templateTag: !!tagM },
  };
  f.fails = [];
  if (!topic) f.fails.push("no topic");
  if (words > 200) f.fails.push("over 200 words");
  if (!next) f.fails.push("no Next");
  else if (!f.next.owner) f.fails.push("Next has no owner");
  if (f.decided.grounded < f.decided.units) f.fails.push("Decided without grounds");
  if (f.open.leadingGrounded < f.open.leading) f.fails.push("leading answer without grounds");
  f.pass = f.fails.length === 0;
  return f;
}

function parseEntries(lines) {
  const out = [];
  for (const raw of lines) {
    if (!raw || !raw.trim()) continue;
    try { const o = JSON.parse(raw); if (o && typeof o === "object") out.push({ raw, o }); } catch { /* skip garbage */ }
  }
  return out;
}

function nudgeIn(o) {
  const a = o.type === "attachment" && o.attachment;
  if (a && a.type === "hook_blocking_error") {
    const b = a.blockingError;
    return NUDGE_TEXT.test(typeof b === "string" ? b : String((b && b.blockingError) || ""));
  }
  const c = o.type === "user" && o.isMeta && o.message && o.message.content;
  return typeof c === "string" && NUDGE_TEXT.test(c);
}

function hookSeen(o) {
  if (o.type === "system" && o.subtype === "stop_hook_summary") return (o.hookInfos || []).some((h) => HOOK_FILE.test(String(h && h.command)));
  const a = o.type === "attachment" && o.attachment;
  return !!(a && a.hookName === "Stop" && (HOOK_FILE.test(String(a.command || (a.blockingError && a.blockingError.command) || "")) || SAVED_MSG.test(String(a.content || ""))));
}

// One record per human-started turn of one transcript.
function analyzeTranscript(lines, meta = {}) {
  const entries = parseEntries(lines);
  const starts = [];
  entries.forEach((e, i) => { if (H.isHumanPrompt(e.o)) starts.push(i); });
  const turns = [];
  starts.forEach((s, k) => {
    const slice = entries.slice(s, k + 1 < starts.length ? starts[k + 1] : entries.length);
    const t = H.analyzeTurn(slice.map((e) => e.raw));
    let hookActive = false, nudgeIdx = -1, lastTextIdx = -1;
    const saves = [];
    slice.forEach(({ o }, i) => {
      if (o.isSidechain) return;
      if (hookSeen(o)) hookActive = true;
      if (nudgeIn(o)) { hookActive = true; if (nudgeIdx < 0) nudgeIdx = i; }
      const a = o.type === "attachment" && o.attachment;
      if (a && a.type === "hook_system_message") {
        const m = String(a.content || "").match(SAVED_MSG);
        if (m) saves.push({ path: m[1], key: keyOf(m[1]), ts: o.timestamp || t.promptTs });
      }
      if (o.type === "assistant" && ((o.message && o.message.content) || []).some((b) => b && b.type === "text" && b.text && b.text.trim())) lastTextIdx = i;
    });
    const heading = H.findHeading(t.lastText);
    const section = heading ? t.lastText.slice(heading.index).trim() : null;
    const resumed = parseResumed(t.lastText);
    const prompt = String(t.prompt || "").replace(LEADING_REMINDERS, "");
    const nudged = nudgeIdx >= 0;
    let skipReason = null;
    if (hookActive && !nudged && t.tools >= H.MIN_TOOLS) {
      skipReason = heading ? "ended-with-handoff" : t.exitPlan ? "plan" : t.wrapUp ? "wrap-up" : resumed ? "pick-up" : t.bgPending > 0 ? "background" : "unexplained";
    }
    turns.push({
      // A forked or resumed transcript keeps each copied record's original sessionId: credit the turn to that session.
      sessionId: slice[0].o.sessionId ? String(slice[0].o.sessionId).slice(0, 8) : meta.sessionId || null, folder: meta.folder || null, promptTs: t.promptTs, prompt: prompt.slice(0, 120),
      tools: t.tools, hookActive, nudged, complied: nudged && !!heading && lastTextIdx > nudgeIdx,
      endedWithHandoff: !!heading, topic: heading ? heading.topic : null, section, saves, skipReason, resumed,
      pickupPrompt: PICKUP_PROMPT.test(prompt), skillCommand: SKILL_COMMAND.test(prompt), askedPrompt: ASKED_PROMPT.test(prompt) || SKILL_COMMAND.test(prompt),
      promptUuid: slice[0].o.uuid || null, records: slice.length,
      ownFile: !!(meta.sessionId && slice[0].o.sessionId && String(slice[0].o.sessionId).startsWith(meta.sessionId)),
      afterHandoff: turns.length > 0 && turns[turns.length - 1].endedWithHandoff, firstPrompt: k === 0 ? prompt : null,
    });
  });
  return turns;
}

// Eval runs replay one prompt across many fresh sessions. Drop every session whose full first prompt is shared by
// 3+ sessions; real sessions that start with the same slash command still differ in what follows it.
// Slash commands, interrupt markers and short prompts repeat in real use, so they never mark a session.
const GENERIC_PROMPT = /^\s*(?:<command-|\[Request interrupted)/;
function dropRepeatedSessions(turns, min = 3) {
  const firsts = new Map();
  for (const t of turns) {
    const p = t.firstPrompt;
    if (typeof p === "string" && p.trim().length >= 40 && !GENERIC_PROMPT.test(p)) firsts.set(t.sessionId, p);
  }
  const n = new Map();
  for (const p of firsts.values()) n.set(p, (n.get(p) || 0) + 1);
  const drop = new Set([...firsts].filter(([, p]) => n.get(p) >= min).map(([sid]) => sid));
  return { turns: turns.filter((t) => !drop.has(t.sessionId)), dropped: drop.size };
}

// A forked or resumed session copies its parent's records, uuids included, into a new file, sometimes before the
// turn has finished, and a fork can go on inside the copied turn. Keep one copy per prompt uuid, in the first copy's
// place: the one in the owning session's own file, else the one with the most records.
function dedupeTurns(turns) {
  const best = new Map();
  for (const t of turns) {
    if (!t.promptUuid) continue;
    const b = best.get(t.promptUuid);
    if (!b || (t.ownFile && !b.ownFile) || (t.ownFile === b.ownFile && t.records > b.records)) best.set(t.promptUuid, t);
  }
  const placed = new Set();
  const out = [];
  for (const t of turns) {
    if (!t.promptUuid) { out.push(t); continue; }
    if (placed.has(t.promptUuid)) continue;
    placed.add(t.promptUuid);
    out.push(best.get(t.promptUuid));
  }
  return out;
}

const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

function summarize(turns) {
  const active = turns.filter((t) => t.hookActive);
  const heavy = active.filter((t) => t.tools >= H.MIN_TOOLS);
  const nudged = active.filter((t) => t.nudged);
  const skip = {};
  heavy.filter((t) => !t.nudged).forEach((t) => inc(skip, t.skipReason));
  const light = active.filter((t) => t.tools < H.MIN_TOOLS && t.endedWithHandoff && !t.nudged);
  const trigger = {
    turns: active.length, heavyTurns: heavy.length, heavyTurnsHookInactive: turns.filter((t) => !t.hookActive && t.tools >= H.MIN_TOOLS).length,
    nudged: nudged.length, nudgedComplied: nudged.filter((t) => t.complied).length, skipped: skip,
    lightHandoffs: light.length, lightHandoffsAsked: light.filter((t) => t.askedPrompt).length,
    lightHandoffsAfterHandoff: light.filter((t) => !t.askedPrompt && t.afterHandoff).length,
  };

  const hs = turns.filter((t) => t.section).map((t) => ({ t, f: checkFormat(t.section) }));
  const fails = {};
  hs.forEach(({ f }) => f.fails.forEach((r) => inc(fails, r)));
  const sum = (fn) => hs.reduce((n, x) => n + fn(x.f), 0);
  const slotCounts = {};
  hs.forEach(({ f }) => Object.entries(f.slots).forEach(([k, v]) => v && inc(slotCounts, k)));
  const bySession = new Map();
  hs.forEach(({ t, f }) => { if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, []); bySession.get(t.sessionId).push(f.topic ? H.slugify(f.topic) : null); });
  let topicSwitches = 0, multiTopicSessions = 0;
  for (const list of bySession.values()) {
    for (let i = 1; i < list.length; i++) if (list[i] !== list[i - 1]) topicSwitches++;
    if (new Set(list).size > 1) multiTopicSessions++;
  }
  const format = {
    handoffs: hs.length, pass: hs.filter((x) => x.f.pass).length, fails, wordsMedian: median(hs.map((x) => x.f.words)),
    slotCounts, decidedUnits: sum((f) => f.decided.units), decidedGrounded: sum((f) => f.decided.grounded), decidedWithRival: sum((f) => f.decided.withRival),
    nextTemplateTag: sum((f) => (f.next.templateTag ? 1 : 0)),
    leading: sum((f) => f.open.leading), leadingGrounded: sum((f) => f.open.leadingGrounded),
    sessionsWithHandoffs: bySession.size, multiTopicSessions, topicSwitches,
  };

  // Versions: consecutive saves of one file by one session collapse into one version.
  const events = turns.flatMap((t) => t.saves.filter((s) => s.key).map((s) => ({ ...s, sessionId: t.sessionId }))).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const versions = new Map();
  for (const e of events) {
    const list = versions.get(e.key) || [];
    const last = list[list.length - 1];
    if (last && last.sessionId === e.sessionId) last.lastTs = e.ts;
    else list.push({ key: e.key, sessionId: e.sessionId, firstTs: e.ts, lastTs: e.ts, resumedBy: [] });
    versions.set(e.key, list);
  }
  const resumes = turns.filter((t) => t.resumed);
  const kinds = {};
  let matched = 0;
  const unmatched = [];
  for (const t of resumes) {
    inc(kinds, t.resumed.kind);
    let key = null;
    for (const r of t.resumed.refs) {
      if (r.folder) { key = `${r.folder}/${r.file}`; break; }
      const cands = [...versions.keys()].filter((k) => k.endsWith("/" + r.file));
      const before = cands.map((k) => [k, versions.get(k).filter((v) => String(v.lastTs) < String(t.promptTs)).pop()]).filter(([, v]) => v);
      if (before.length) { key = before.sort((a, b) => String(b[1].lastTs).localeCompare(String(a[1].lastTs)))[0][0]; break; }
    }
    const list = key && versions.get(key);
    const v = list && list.filter((x, i) => x.sessionId !== t.sessionId && String(x.lastTs) < String(t.promptTs) && (!list[i + 1] || String(t.promptTs) < String(list[i + 1].firstTs) || list[i + 1].sessionId === t.sessionId)).pop();
    if (v) { matched++; v.resumedBy.push(t.sessionId); } else unmatched.push(t.resumed.first.slice(0, 160));
  }
  const allVersions = [...versions.values()].flat();
  const pickupPrompts = turns.filter((t) => t.pickupPrompt);
  const cmd = turns.filter((t) => t.skillCommand);
  const pickup = {
    files: versions.size, filesResumed: [...versions.values()].filter((l) => l.some((v) => v.resumedBy.length)).length,
    versions: allVersions.length, versionsResumed: allVersions.filter((v) => v.resumedBy.length).length,
    resumes: resumes.length, matched, unmatched: unmatched.length, kinds,
    outsideFiles: resumes.filter((t) => t.resumed.refs.every((r) => !r.folder && ![...versions.keys()].some((k) => k.endsWith("/" + r.file)))).length,
    pickupPrompts: pickupPrompts.length, pickupPromptsResumed: pickupPrompts.filter((t) => t.resumed).length,
    skillCommand: { turns: cmd.length, resumed: cmd.filter((t) => t.resumed).length, wroteHandoff: cmd.filter((t) => !t.resumed && t.endedWithHandoff).length },
  };

  const months = {};
  const mo = (t) => (months[String(t.promptTs).slice(0, 7)] ||= { nudged: 0, complied: 0, handoffs: 0, pass: 0, decidedUnits: 0, decidedGrounded: 0 });
  nudged.forEach((t) => { const m = mo(t); m.nudged++; if (t.complied) m.complied++; });
  hs.forEach(({ t, f }) => { const m = mo(t); m.handoffs++; if (f.pass) m.pass++; m.decidedUnits += f.decided.units; m.decidedGrounded += f.decided.grounded; });

  const details = {
    nudgedNotComplied: nudged.filter((t) => !t.complied).map((t) => `${t.promptTs} ${t.sessionId} tools=${t.tools} ${t.prompt}`),
    unexplainedSkips: heavy.filter((t) => t.skipReason === "unexplained").map((t) => `${t.promptTs} ${t.sessionId} tools=${t.tools} ${t.prompt}`),
    formatFails: hs.filter((x) => !x.f.pass).map(({ t, f }) => `${t.promptTs} ${t.sessionId} "${f.topic}": ${f.fails.join(", ")}`),
    lightHandoffsOther: light.filter((t) => !t.askedPrompt && !t.afterHandoff).map((t) => `${t.promptTs} ${t.sessionId} tools=${t.tools} ${t.prompt}`),
    unmatchedResumes: unmatched,
    pickupPromptsNotResumed: pickupPrompts.filter((t) => !t.resumed).map((t) => `${t.promptTs} ${t.sessionId} ${t.prompt}`),
  };
  return { trigger, format, pickup, months, details };
}

const pct = (n, d) => (d ? `${n}/${d} (${Math.round((100 * n) / d)}%)` : `${n}/0`);
const kv = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

function report(s, showDetails) {
  const { trigger: T, format: F, pickup: P } = s;
  const out = [
    `# Handoff analytics`,
    ``,
    `${s.transcripts} transcripts (${s.unreadable} unreadable), ${s.turns} turns, ${s.firstTs || "?"} to ${s.lastTs || "?"}. Excluded folders: ${s.excludedFolders}; eval-style sessions (same first prompt in 3+ sessions) dropped: ${s.repeatedPromptSessions}; turns copied into forked or resumed transcripts, counted once: ${s.copiedTurns}.`,
    ``,
    `## Trigger`,
    `- Turns with the hook active: ${T.turns}; with ${H.MIN_TOOLS}+ tool calls: ${T.heavyTurns} (${T.heavyTurnsHookInactive} more such turns had no sign of the hook and are left out)`,
    `- Nudged: ${T.nudged}; complied (ended with a handoff after the nudge): ${pct(T.nudgedComplied, T.nudged)}`,
    `- Heavy turns not nudged, by reason: ${kv(T.skipped)}`,
    `- Handoffs on light turns, not nudged: ${T.lightHandoffs}: prompt asks for one or says stepping away ${T.lightHandoffsAsked}; the turn before also ended with a handoff ${T.lightHandoffsAfterHandoff}; other ${T.lightHandoffs - T.lightHandoffsAsked - T.lightHandoffsAfterHandoff}`,
    ``,
    `## Format`,
    `- Handoffs: ${F.handoffs}; pass every check: ${pct(F.pass, F.handoffs)}; median ${F.wordsMedian} words`,
    `- Failures: ${kv(F.fails)}`,
    `- Slots present: ${kv(F.slotCounts)}`,
    `- Decided units with a grounds tag: ${pct(F.decidedGrounded, F.decidedUnits)}; naming the option beaten: ${pct(F.decidedWithRival, F.decidedUnits)}`,
    `- Next with the template's (you)/(me) tag: ${pct(F.nextTemplateTag, F.handoffs)}`,
    `- Leading answers with a grounds tag: ${pct(F.leadingGrounded, F.leading)}`,
    `- Sessions with handoffs: ${F.sessionsWithHandoffs}; with more than one topic: ${F.multiTopicSessions}; topic switches between consecutive handoffs: ${F.topicSwitches}`,
    ``,
    `## Pick-up`,
    `- Handoff files seen saved: ${P.files}; resumed at least once: ${pct(P.filesResumed, P.files)}`,
    `- Versions (one session's saves of a file): ${P.versions}; resumed by a later session before being replaced: ${pct(P.versionsResumed, P.versions)}`,
    `- Pick-up replies: ${P.resumes}; matched to a saved version: ${pct(P.matched, P.resumes)}; kinds: ${kv(P.kinds)}`,
    `- Prompts asking to resume a handoff or thread: ${P.pickupPrompts}; ended with a Resumed line: ${pct(P.pickupPromptsResumed, P.pickupPrompts)}`,
    `- /what-were-we-doing-again invoked: ${P.skillCommand.turns} turns; ended Resumed ${P.skillCommand.resumed}; wrote a handoff ${P.skillCommand.wroteHandoff}; neither ${P.skillCommand.turns - P.skillCommand.resumed - P.skillCommand.wroteHandoff}`,
    `- Pick-up replies naming no file under ~/.claude/handoffs: ${P.outsideFiles}`,
    ``,
    `## By month`,
    `| Month | Nudges complied | Handoffs passing format | Decided units grounded |`,
    `|---|---|---|---|`,
    ...Object.keys(s.months).sort().map((k) => { const m = s.months[k]; return `| ${k} | ${pct(m.complied, m.nudged)} | ${pct(m.pass, m.handoffs)} | ${pct(m.decidedGrounded, m.decidedUnits)} |`; }),
  ];
  if (showDetails) {
    for (const [k, list] of Object.entries(s.details)) {
      out.push("", `### ${k} (${list.length})`, ...list.slice(0, 25).map((x) => `- ${x.replace(/\s+/g, " ")}`));
    }
  }
  return out.join("\n") + "\n";
}

function main(argv) {
  const arg = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt; };
  const root = arg("--projects", path.join(os.homedir(), ".claude", "projects"));
  const since = arg("--since", null);
  const exPat = arg("--exclude", "agent-toolbox|skill-creator|workspace-optimizer");
  const exclude = exPat ? new RegExp(exPat, "i") : null;
  let transcripts = 0, unreadable = 0, excludedFolders = 0;
  const turns = [];
  for (const folder of fs.readdirSync(root, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    if (exclude && exclude.test(folder.name)) { excludedFolders++; continue; }
    const dir = path.join(root, folder.name);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n");
        transcripts++;
        for (const t of analyzeTranscript(lines, { sessionId: f.replace(/\.jsonl$/, "").slice(0, 8), folder: folder.name })) {
          if (!since || String(t.promptTs) >= since) turns.push(t);
        }
      } catch { unreadable++; }
    }
  }
  const unique = dedupeTurns(turns);
  const copies = turns.length - unique.length;
  const kept = dropRepeatedSessions(unique);
  turns.length = 0;
  turns.push(...kept.turns);
  const stamps = turns.map((t) => t.promptTs).filter(Boolean).sort();
  const s = { transcripts, unreadable, excludedFolders, repeatedPromptSessions: kept.dropped, copiedTurns: copies, turns: turns.length, firstTs: stamps[0] || null, lastTs: stamps[stamps.length - 1] || null, ...summarize(turns) };
  if (!argv.includes("--details")) delete s.details;
  process.stdout.write(argv.includes("--json") ? JSON.stringify(s, null, 2) + "\n" : report(s, argv.includes("--details")));
}

if (require.main === module) main(process.argv.slice(2));

const isPickupPrompt = (p) => PICKUP_PROMPT.test(String(p));

module.exports = { analyzeTranscript, checkFormat, parseResumed, summarize, keyOf, isPickupPrompt, dropRepeatedSessions, dedupeTurns };
