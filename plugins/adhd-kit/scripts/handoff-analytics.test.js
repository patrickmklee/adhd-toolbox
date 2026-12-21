// node --test plugins/adhd-kit/scripts/handoff-analytics.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const A = require("./handoff-analytics.js");

const HOOK_CMD = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/handoff.js"';
const NUDGE = "This turn made 21 tool calls. End your message with one `## Handoff: <topic>` section (...)";
let clock = Date.parse("2026-12-01T10:00:00Z");
const ts = () => new Date((clock += 1000)).toISOString();

const user = (content, extra = {}) => JSON.stringify({ type: "user", message: { role: "user", content }, timestamp: ts(), isSidechain: false, cwd: "C:\\Users\\me\\proj", ...extra });
const say = (text) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: ts(), isSidechain: false });
const tool = (i, name = "Bash") => [
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + i + Math.random(), name, input: {} }] }, timestamp: ts() }),
  user([{ type: "tool_result", tool_use_id: "x", content: "ok" }]),
];
const tools = (n, last = "Bash") => Array.from({ length: n }, (_, i) => tool(i, i === n - 1 ? last : "Bash")).flat();
const stopSummary = () => JSON.stringify({ type: "system", subtype: "stop_hook_summary", hookInfos: [{ command: HOOK_CMD }], timestamp: ts() });
const nudge = () => [
  user("Stop hook feedback:\n" + NUDGE, { isMeta: true }),
  JSON.stringify({ type: "attachment", attachment: { type: "hook_blocking_error", hookName: "Stop", blockingError: { blockingError: NUDGE, command: HOOK_CMD } }, timestamp: ts() }),
];
const saved = (p) => JSON.stringify({ type: "attachment", attachment: { type: "hook_system_message", hookName: "Stop", content: "Handoff saved: " + p }, timestamp: ts() });

const GOOD = [
  "## Handoff: Repo reorg",
  "- **Decided**: Plain Node over a framework because nothing else is used (verified: `README.md`). Tests sit beside code (operator).",
  "- **Changed**: commit abc123.",
  "- **Open**: rename the folder? → leading answer: yes (recall).",
  "- **Next**: run `node --test plugins` (me).",
].join("\n");

const BAD = [
  "## Handoff: Pilot report",
  "- **Decided:**",
  "  - The Overview follows your three-part story.",
  "  - The scoring line says likeliest cause, because only 4 finished.",
  "- **Open:**",
  "  - Comment threads waiting. My leading answer to both is yes.",
  "- **Next (you):** press Publish.",
].join("\n");

test("checkFormat: a template handoff passes every check", () => {
  const f = A.checkFormat(GOOD);
  assert.equal(f.topic, "Repo reorg");
  assert.ok(f.words <= 200);
  assert.deepEqual(f.slots, { decided: true, changed: true, verified: false, open: true, next: true });
  assert.equal(f.decided.units, 2);
  assert.equal(f.decided.grounded, 2);
  assert.equal(f.decided.withRival, 1);
  assert.equal(f.open.leading, 1);
  assert.equal(f.open.leadingGrounded, 1);
  assert.equal(f.next.owner, "me");
  assert.equal(f.pass, true);
});

test("checkFormat: nested bullets without grounds fail; owner in the label still counts", () => {
  const f = A.checkFormat(BAD);
  assert.equal(f.decided.units, 2);
  assert.equal(f.decided.grounded, 0);
  assert.equal(f.decided.withRival, 0);
  assert.equal(f.open.leading, 1);
  assert.equal(f.open.leadingGrounded, 0);
  assert.equal(f.next.owner, "you");
  assert.equal(f.pass, false);
});

test("checkFormat: over 200 words fails; a missing Next fails", () => {
  const long = "## Handoff: Long one\n- **Next**: " + "word ".repeat(210) + "(me)";
  assert.equal(A.checkFormat(long).pass, false);
  assert.equal(A.checkFormat("## Handoff: No next\n- **Changed**: x").pass, false);
});

test("checkFormat: paragraph slots and bare slot headers with column-0 sub-bullets are read", () => {
  const para = A.checkFormat("## Handoff: Lane cap\n\n**Decided:** Memory over the handoffs folder because it was blocked (verified: `x`).\n\n**Next (me):** rerun.");
  assert.equal(para.slots.decided, true);
  assert.equal(para.decided.grounded, 1);
  assert.equal(para.next.owner, "me");
  const bare = A.checkFormat("## Handoff: P13\n\n**Decided** (owner, 2026-12-12):\n- Deep middle (operator).\n- Scenarios first.\n\n**Next**\n- you answer (you)");
  assert.equal(bare.decided.units, 2);
  assert.equal(bare.decided.grounded, 1);
  assert.equal(bare.next.owner, "you");
});

test("parseResumed: sentence-style replies get a kind; outside files keep no folder", () => {
  assert.equal(A.parseResumed("Resumed x from `~/.claude/handoffs/F/x.md`. The state has moved since it was written.").kind, "moved");
  assert.equal(A.parseResumed("Resumed x from `~/.claude/handoffs/F/x.md`. The commit it left open is done: `7fd1e88`.").kind, "done");
  assert.equal(A.parseResumed("Resumed x from `~/.claude/handoffs/F/x.md`. Next is still waiting on you: pick a.").kind, "pending");
  assert.deepEqual(A.parseResumed("Resumed p from `C:\\Users\\me\\AppData\\Local\\Temp\\handoff-p.md`.").refs, [{ folder: null, file: "handoff-p.md" }]);
});

test("pick-up prompts: real ones match, look-alikes do not", () => {
  for (const p of ["pick up where we left off yesterday on the MSTR postmortem", "Resume the bar-freshness thread", "go look at the handoffs folder and pick up", "what were we doing again?"]) assert.ok(A.isPickupPrompt(p), p);
  for (const p of ["pick up the pace, the probe is slow", "resume the python tools/n8n_pull.py run that got interrupted", "/handoff", "Just delete the handoff note unless it matters"]) assert.ok(!A.isPickupPrompt(p), p);
});

test("summarize: light-turn handoffs split into asked, after-a-handoff, other", () => {
  const lines = [
    user("build"), ...tools(21), say("x\n\n" + GOOD), stopSummary(),
    user("Approve, corrections only"), ...tools(2), say("ok\n\n" + GOOD), stopSummary(),
    user("gotta run, write down where we are"), ...tools(1), say("ok\n\n" + GOOD), stopSummary(),
    user("unrelated small question"), ...tools(1), say("answer"), stopSummary(),
    user("another small one"), ...tools(1), say("ok\n\n" + GOOD), stopSummary(),
  ];
  const s = A.summarize(A.analyzeTranscript(lines, { sessionId: "s1" }));
  assert.equal(s.trigger.lightHandoffs, 3);
  assert.equal(s.trigger.lightHandoffsAsked, 1);
  assert.equal(s.trigger.lightHandoffsAfterHandoff, 1);
});

test("dropRepeatedSessions: sessions sharing an identical full first prompt 3+ times are dropped", () => {
  const mk = (sid, p) => A.analyzeTranscript([user(p), say("a"), stopSummary()], { sessionId: sid });
  const same = "context got compacted. go look at the handoffs folder and pick up";
  const all = [...mk("a", same), ...mk("b", same), ...mk("c", same), ...mk("d", same + " but different"), ...mk("e", "x")];
  const { turns, dropped } = A.dropRepeatedSessions(all);
  assert.equal(dropped, 3);
  assert.deepEqual(turns.map((t) => t.sessionId), ["d", "e"]);
});

test("dropRepeatedSessions: slash commands, interrupts and short prompts never mark a session as an eval", () => {
  const cmd = "<command-message>adhd-kit:what-were-we-doing-again</command-message>\n<command-name>/adhd-kit:what-were-we-doing-again</command-name>";
  const mk = (sid, p) => A.analyzeTranscript([user(p), say("a"), stopSummary()], { sessionId: sid });
  const all = ["a", "b", "c"].flatMap((s) => mk(s, cmd)).concat(["d", "e", "f"].flatMap((s) => mk(s, "Say OK")));
  assert.equal(A.dropRepeatedSessions(all).dropped, 0);
});

test("dedupeTurns: a turn copied into a forked or resumed transcript counts once", () => {
  const p = user("build it", { uuid: "u-1" });
  const body = [p, ...tools(21), say("x\n\n" + GOOD), stopSummary()];
  const parent = A.analyzeTranscript(body, { sessionId: "s1" });
  const fork = A.analyzeTranscript([...body, user("more", { uuid: "u-2" }), say("y"), stopSummary()], { sessionId: "s2" });
  const turns = A.dedupeTurns([...parent, ...fork]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((t) => t.sessionId), ["s1", "s2"]);
  assert.equal(turns[1].firstPrompt, null);
});

test("checkFormat: owner named in words counts; the template tag is reported separately", () => {
  const f1 = A.checkFormat("## Handoff: T\n- **Next** (operator)\n- Merge the PR.");
  assert.equal(f1.next.owner, "operator");
  assert.equal(f1.next.templateTag, false);
  const f2 = A.checkFormat("## Handoff: T\n- **Next**\n- Yours: merge PR 27.");
  assert.equal(f2.next.owner, "you");
  assert.equal(A.checkFormat("## Handoff: T\n- **Next:** fill in Result after the match.").next.owner, null);
  assert.equal(A.checkFormat(GOOD).next.templateTag, true);
});

test("parseResumed: kinds and handoff paths", () => {
  const r1 = A.parseResumed("Resumed fix check from `~/.claude/handoffs/C--Users-me-proj/fix-check.md`; Next: done; next is X.");
  assert.equal(r1.kind, "done");
  assert.deepEqual(r1.refs, [{ folder: "c--users-me-proj", file: "fix-check.md" }]);
  const r2 = A.parseResumed("Resumed NaVi from `notes-2026.md` (and `~/.claude/handoffs/C--Users-me-proj/navi.md`); state moved.\nmore");
  assert.equal(r2.kind, "moved");
  assert.deepEqual(r2.refs, [{ folder: "c--users-me-proj", file: "navi.md" }]);
  assert.equal(A.parseResumed("Resumed x from C:\\Users\\me\\.claude\\handoffs\\C--Users-me-proj\\x.md; audit.").kind, "audit");
  assert.equal(A.parseResumed("Resumed x from `x.md`; Next: run the tests.").kind, "pending");
  assert.deepEqual(A.parseResumed("Resumed x from `x.md`; Next: run.").refs, [{ folder: null, file: "x.md" }]);
  assert.equal(A.parseResumed("Done."), null);
});

test("analyzeTranscript: nudged turn that complied, short turn, plan-mode skip, unexplained skip", () => {
  const lines = [
    user("build it"), ...tools(21), say("done"), stopSummary(), ...nudge(), say("Done.\n\n" + GOOD), saved("C:\\Users\\me\\.claude\\handoffs\\C--Users-me-proj\\repo-reorg.md"), stopSummary(),
    user("quick q"), ...tools(2), say("answer"), stopSummary(),
    user("plan it"), ...tools(22, "ExitPlanMode"), say("plan"), stopSummary(),
    user("big job"), ...tools(25), say("finished"), stopSummary(),
    user("old turn, no hook"), ...tools(30), say("finished"),
  ];
  const turns = A.analyzeTranscript(lines, { sessionId: "s1" });
  assert.equal(turns.length, 5);
  const [a, b, c, d, e] = turns;
  assert.equal(a.hookActive, true);
  assert.equal(a.nudged, true);
  assert.equal(a.endedWithHandoff, true);
  assert.deepEqual(a.saves.map((s) => s.key), ["c--users-me-proj/repo-reorg.md"]);
  assert.equal(b.tools, 2);
  assert.equal(b.nudged, false);
  assert.equal(c.skipReason, "plan");
  assert.equal(d.skipReason, "unexplained");
  assert.equal(e.hookActive, false);
});

test("analyzeTranscript: a pick-up turn is recognised and its prompt flagged", () => {
  const lines = [user("pick up the repo reorg handoff"), ...tools(3), say("Resumed Repo reorg from `~/.claude/handoffs/C--Users-me-proj/repo-reorg.md`; Next: run tests."), stopSummary()];
  const [t] = A.analyzeTranscript(lines, { sessionId: "s2" });
  assert.equal(t.pickupPrompt, true);
  assert.equal(t.resumed.kind, "pending");
  assert.equal(t.resumed.refs[0].file, "repo-reorg.md");
});

test("summarize: a version counts as picked up only when a later session resumes it", () => {
  const savedPath = "C:\\Users\\me\\.claude\\handoffs\\C--Users-me-proj\\repo-reorg.md";
  const s1 = A.analyzeTranscript([user("build"), ...tools(21), say("x\n\n" + GOOD), saved(savedPath), stopSummary()], { sessionId: "s1" });
  const s2 = A.analyzeTranscript([user("resume"), ...tools(2), say("Resumed Repo reorg from `repo-reorg.md`; Next: done; next is nothing."), stopSummary()], { sessionId: "s2" });
  const s3 = A.analyzeTranscript([user("other"), ...tools(21), say("y\n\n" + BAD), saved("C:\\Users\\me\\.claude\\handoffs\\C--Users-me-proj\\pilot-report.md"), stopSummary()], { sessionId: "s3" });
  const sum = A.summarize([...s1, ...s2, ...s3]);
  assert.equal(sum.pickup.versions, 2);
  assert.equal(sum.pickup.versionsResumed, 1);
  assert.equal(sum.pickup.resumes, 1);
  assert.equal(sum.pickup.unmatched, 0);
  assert.equal(sum.pickup.kinds.done, 1);
  assert.equal(sum.format.handoffs, 2);
  assert.equal(sum.format.pass, 1);
});

test("CLI: reads a projects folder read-only, skips subagents and excluded folders, prints a report", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ha-"));
  const proj = path.join(root, "C--Users-me-proj");
  fs.mkdirSync(path.join(proj, "s1", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(root, "C--Users-me-agent-toolbox"));
  const body = [user("build"), ...tools(21), say("x"), stopSummary(), ...nudge(), say("y\n\n" + GOOD), stopSummary()].join("\n") + "\n";
  fs.writeFileSync(path.join(proj, "s1.jsonl"), body);
  fs.writeFileSync(path.join(proj, "s1", "subagents", "agent-1.jsonl"), body);
  fs.writeFileSync(path.join(root, "C--Users-me-agent-toolbox", "s9.jsonl"), body);
  const before = fs.readdirSync(proj).sort();
  const r = spawnSync(process.execPath, [path.join(__dirname, "handoff-analytics.js"), "--projects", root, "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.transcripts, 1);
  assert.equal(out.trigger.nudged, 1);
  assert.equal(out.trigger.nudgedComplied, 1);
  assert.deepEqual(fs.readdirSync(proj).sort(), before);
  const md = spawnSync(process.execPath, [path.join(__dirname, "handoff-analytics.js"), "--projects", root], { encoding: "utf8" });
  assert.match(md.stdout, /## Trigger/);
});

test("parseResumed: an elided folder resolves by file name", () => {
  assert.deepEqual(A.parseResumed("Resumed m from `~/.claude/handoffs/…/market.md`; Next: go.").refs, [{ folder: null, file: "market.md" }]);
});

test("analyzeTranscript: invoking the skill's slash command counts as asking for a handoff", () => {
  const cmd = "<command-message>adhd-kit:what-were-we-doing-again</command-message>\n<command-name>/adhd-kit:what-were-we-doing-again</command-name>";
  const [t] = A.analyzeTranscript([user(cmd, { turnOrigin: "human" }), ...tools(2), say("ok\n\n" + GOOD), stopSummary()], { sessionId: "s1" });
  assert.equal(t.askedPrompt, true);
  assert.equal(t.skillCommand, true);
});

test("dedupeTurns: a copied turn is credited to the session named in its records, whichever file is read first", () => {
  const body = [user("build it", { uuid: "u-9", sessionId: "orig1234-aaaa" }), ...tools(21), say("x\n\n" + GOOD), stopSummary()];
  const fork = A.analyzeTranscript(body, { sessionId: "fork5678" });
  const orig = A.analyzeTranscript(body, { sessionId: "orig1234" });
  const [t] = A.dedupeTurns([...fork, ...orig]);
  assert.equal(t.sessionId, "orig1234");
});

test("dedupeTurns: when a fork copied a turn before it finished, the complete copy wins", () => {
  const head = [user("build it", { uuid: "u-7", sessionId: "orig1234-aaaa" }), ...tools(5)];
  const early = A.analyzeTranscript(head, { sessionId: "fork5678" });
  const full = A.analyzeTranscript([...head, ...tools(16), say("x\n\n" + GOOD), saved("C:\\h\\handoffs\\P\\t.md"), stopSummary()], { sessionId: "orig1234" });
  const [t] = A.dedupeTurns([...early, ...full]);
  assert.equal(t.saves.length, 1);
  assert.equal(t.tools, 21);
});

test("dedupeTurns: the copy in the owning session's own file wins over a longer fork continuation", () => {
  const head = [user("build it", { uuid: "u-8", sessionId: "orig1234-aaaa" }), ...tools(21), say("x\n\n" + GOOD), saved("C:\\h\\handoffs\\P\\t.md"), stopSummary()];
  const own = A.analyzeTranscript(head, { sessionId: "orig1234" });
  const fork = A.analyzeTranscript([...head, ...tools(30), say("fork went on"), stopSummary()], { sessionId: "fork5678" });
  const [t] = A.dedupeTurns([...fork, ...own]);
  assert.equal(t.saves.length, 1);
  assert.equal(t.tools, 21);
});
