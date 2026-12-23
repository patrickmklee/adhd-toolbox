// node --test "plugins/adhd-kit/hooks/context-guard.test.js"
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const HOOK = path.join(__dirname, "context-guard.js");
const HANDOFF = path.join(__dirname, "handoff.js");
const SHIPPED_CONFIG = path.join(__dirname, "context-guard.json");
const guard = require(HOOK);

// ---- transcript builders ----

function line(o) {
  return JSON.stringify({ isSidechain: false, cwd: "C:\\Users\\patri\\projects\\demo", timestamp: new Date().toISOString(), ...o });
}
function prompt(text = "Build the thing") {
  return line({ type: "user", message: { role: "user", content: text } });
}
function usage(tokens, extra = {}) {
  // Split the context across the three fields that count toward the window.
  const read = Math.floor(tokens * 0.9), create = Math.floor(tokens * 0.09);
  return { input_tokens: tokens - read - create, cache_read_input_tokens: read, cache_creation_input_tokens: create, output_tokens: 300, ...extra };
}
function assistant(tokens, { model = "claude-opus-5-5", text = "Done.", isSidechain = false, usageOverride } = {}) {
  return line({ type: "assistant", isSidechain, message: { role: "assistant", model, content: [{ type: "text", text }], usage: usageOverride ?? usage(tokens) } });
}
function tools(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(line({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t" + i, name: "Bash", input: { command: "ls" } }], usage: usage(1000) } }));
    out.push(line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: "ok" }] } }));
  }
  return out;
}
// The entry Claude Code appends when a Stop hook blocks: isMeta user text starting "Stop hook feedback:".
function feedback(...reasons) {
  return line({ type: "user", isMeta: true, message: { role: "user", content: "Stop hook feedback:\n" + reasons.join("\n") } });
}
const join = (lines) => lines.join("\n") + "\n";

// ---- runners ----

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// A 1M compaction window puts the cap (~917K) out of the way, so behaviour tests see the plain threshold.
const WINDOW_1M = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" };

// In-process: inject a config file, a state dir, the env and the settings files.
function decideWith(lines, { config, configPath, stateDir, sessionId = "sess-1", stopHookActive = false, env = WINDOW_1M, settingsPaths = [] } = {}) {
  const dir = stateDir ?? tmp("cg-state-");
  const tp = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(tp, typeof lines === "string" ? lines : join(lines));
  // Behaviour tests use a default-only table, so they test the mechanism and not the shipped per-model values.
  let cp = configPath;
  if (config === undefined && cp === undefined) config = { default: 500000 };
  if (config !== undefined) { cp = path.join(dir, "config.json"); fs.writeFileSync(cp, typeof config === "string" ? config : JSON.stringify(config)); }
  const out = guard.decide({ session_id: sessionId, transcript_path: tp, stop_hook_active: stopHookActive }, { configPath: cp ?? SHIPPED_CONFIG, stateDir: dir, env, settingsPaths });
  return { out, dir };
}

// As a child process, the way Claude Code runs it. HOME and cwd are a temp dir, so no real settings file is read.
function spawnHook(hook, transcriptText, { home, stopHookActive = false, sessionId = "sess-1234-abcd", transcriptPath, env = WINDOW_1M, cwd } = {}) {
  home ??= tmp("cg-home-");
  const tp = transcriptPath ?? path.join(home, "transcript.jsonl");
  if (transcriptText !== null) fs.writeFileSync(tp, transcriptText);
  const base = { ...process.env };
  delete base.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ session_id: sessionId, cwd: cwd ?? home, transcript_path: tp, stop_hook_active: stopHookActive }),
    encoding: "utf8",
    env: { ...base, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, ...env },
  });
  return { ...r, home, tp };
}

// ---- measurement ----

test("measure: context = input + cache_read + cache_creation of the latest assistant message, with its model", () => {
  const m = guard.measure([prompt(), assistant(1000, { model: "claude-fable-5-2" }), assistant(0, { usageOverride: { input_tokens: 7, cache_read_input_tokens: 500000, cache_creation_input_tokens: 3000, output_tokens: 900 } })]);
  assert.deepEqual(m, { tokens: 503007, model: "claude-opus-5-5" });
});

test("measure: with several usage iterations, the last message iteration is the context (the top level sums them)", () => {
  const u = {
    input_tokens: 4, cache_read_input_tokens: 1190000, cache_creation_input_tokens: 732, output_tokens: 10,
    iterations: [
      { type: "message", input_tokens: 2, cache_read_input_tokens: 594000, cache_creation_input_tokens: 904 },
      { type: "advisor_message", input_tokens: 0, cache_read_input_tokens: 598000, cache_creation_input_tokens: 902 },
      { type: "message", input_tokens: 2, cache_read_input_tokens: 595000, cache_creation_input_tokens: 828 },
    ],
  };
  assert.equal(guard.measure([assistant(0, { usageOverride: u })]).tokens, 595830);
});

test("measure: skips sidechain, <synthetic> and usage-less entries, walking back to the latest real one", () => {
  const m = guard.measure([
    assistant(420000, { model: "claude-fable-5-2" }),
    assistant(990000, { isSidechain: true }),
    assistant(0, { model: "<synthetic>", usageOverride: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
    assistant(777000, { model: "<synthetic>" }), // skipped by model, even with usage
    line({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [] } }),
    assistant(0, { usageOverride: { input_tokens: "lots" } }),
    "{not json",
  ]);
  assert.deepEqual(m, { tokens: 420000, model: "claude-fable-5-2" });
});

test("measure: no assistant entry with usage gives null", () => {
  assert.equal(guard.measure([prompt(), "garbage"]), null);
  assert.equal(guard.measure([]), null);
});

test("measure: a usage entry without a model id still measures, with model unknown", () => {
  const u = usage(510000);
  const m = guard.measure([line({ type: "assistant", message: { role: "assistant", content: [], usage: u } })]);
  assert.deepEqual(m, { tokens: 510000, model: null });
});

// ---- thresholds ----

const FIXTURE = {
  default: 500000,
  models: {
    "claude-fable-5*": 600000,
    "claude-fable-5-2*": 700000,
    "claude-opus-5-5": 300000,
    "claude-sonnet-5-5": 450000,
    "claude-sonnet-5-5*": 999999,
  },
};

test("thresholdFor: exact id, then the longest matching prefix, else the default", () => {
  const cfg = guard.normalizeConfig(FIXTURE);
  assert.equal(guard.thresholdFor("claude-opus-5-5", cfg), 300000, "exact");
  assert.equal(guard.thresholdFor("claude-fable-5-2", cfg), 700000, "longest prefix beats the shorter one");
  assert.equal(guard.thresholdFor("claude-fable-5-1", cfg), 600000, "shorter prefix");
  assert.equal(guard.thresholdFor("claude-fable-5", cfg), 600000, "a prefix matches the bare id itself");
  assert.equal(guard.thresholdFor("claude-sonnet-5-5", cfg), 450000, "exact beats a prefix of the same id");
  assert.equal(guard.thresholdFor("claude-opus-5-5-20270101", cfg), 500000, "an exact key is not a prefix");
  assert.equal(guard.thresholdFor("claude-opus-5", cfg), 500000, "a longer key never matches a shorter id");
  assert.equal(guard.thresholdFor("gpt-x", cfg), 500000, "unlisted model");
  assert.equal(guard.thresholdFor(null, cfg), 500000, "unknown model");
});

test("config: missing, malformed or invalid data falls back to 400,000 (the shipped default) with no crash", () => {
  const dir = tmp("cg-cfg-");
  const write = (name, body) => { const p = path.join(dir, name); fs.writeFileSync(p, body); return p; };
  for (const p of [path.join(dir, "nope.json"), write("bad.json", "{not json"), write("arr.json", "[1,2]"), write("null.json", "null")]) {
    const cfg = guard.loadConfig(p);
    assert.equal(guard.thresholdFor("claude-opus-5-5", cfg), 400000, p);
    assert.equal(cfg.approachFraction, null, p);
  }
  const cfg = guard.loadConfig(write("junk.json", JSON.stringify({ default: -3, approachFraction: 1.5, models: { "claude-opus-5-5": "big", "claude-fable-5*": 0, "claude-x": 250000 } })));
  assert.equal(cfg.default, 400000, "a non-positive default is ignored");
  assert.equal(cfg.approachFraction, null, "a fraction outside (0, 1) is ignored");
  assert.equal(guard.thresholdFor("claude-opus-5-5", cfg), 400000, "a non-numeric threshold is ignored");
  assert.equal(guard.thresholdFor("claude-fable-5-2", cfg), 400000, "a zero threshold is ignored");
  assert.equal(guard.thresholdFor("claude-x", cfg), 250000, "valid entries survive next to invalid ones");
});

// Decided 2026-12-22: one 400,000 threshold for every model, no per-model entries. 400K is a judgement call, not a
// measured quality limit.
test("shipped config: 400,000 for every model, no per-model entries, 'approaching' off", () => {
  const cfg = guard.loadConfig(SHIPPED_CONFIG);
  assert.equal(cfg.default, 400000);
  assert.equal(cfg.approachFraction, null);
  assert.deepEqual(cfg.exact, {});
  assert.deepEqual(cfg.prefixes, []);
  for (const m of ["claude-opus-5-5", "claude-fable-5-2", "claude-opus-5-6", "claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-5-5", null]) assert.equal(guard.thresholdFor(m, cfg), 400000);
});

test("end to end with the shipped file: 399,999 is silent, 400,000 blocks", () => {
  assert.equal(spawnHook(HOOK, join([prompt(), assistant(399999)])).stdout.trim(), "");
  const out = JSON.parse(spawnHook(HOOK, join([prompt(), assistant(400000)])).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /400,000-token threshold/);
});

// ---- safety cap: threshold = min(threshold, compaction point - 50K) ----
// Compaction point: env CLAUDE_CODE_AUTO_COMPACT_WINDOW, then settings modelSettings[model].autoCompactWindow
// (local > project > user), each as window - 33K; then this session's last auto compaction; else ~367K (the default).

function settingsFile(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  return p;
}
const windowFor = (model, w) => ({ modelSettings: { [model]: { effortLevel: "high", autoCompactWindow: w } } });
function compactBoundary(trigger, preTokens) {
  return line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger, preTokens, postTokens: 15000 } });
}
const cp = (lines, opts) => guard.compactionPoint(opts.model ?? "claude-opus-5-5", lines, { env: {}, settingsPaths: [], ...opts });

test("compaction point: the env window wins, minus the 33K docs margin", () => {
  const dir = tmp("cg-set-");
  const user = settingsFile(dir, "user.json", windowFor("claude-opus-5-5", 500000));
  assert.deepEqual(cp([compactBoundary("auto", 200000)], { env: WINDOW_1M, settingsPaths: [user] }), { point: 967000, source: "env" });
});

test("compaction point: an invalid env value is skipped", () => {
  const dir = tmp("cg-set-");
  const user = settingsFile(dir, "user.json", windowFor("claude-opus-5-5", 500000));
  for (const v of ["abc", "0", "-5", ""]) {
    assert.deepEqual(cp([], { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: v }, settingsPaths: [user] }), { point: 467000, source: "settings" }, v);
  }
});

test("compaction point: settings files in order, the model's own modelSettings entry only", () => {
  const dir = tmp("cg-set-");
  const local = settingsFile(dir, "local.json", { modelSettings: { "claude-fable-5-2": { autoCompactWindow: 300000 } } });
  const project = settingsFile(dir, "project.json", windowFor("claude-opus-5-5", 600000));
  const user = settingsFile(dir, "user.json", windowFor("claude-opus-5-5", 1000000));
  assert.deepEqual(cp([], { settingsPaths: [local, project, user] }), { point: 567000, source: "settings" }, "local has no opus entry; project wins over user");
  assert.deepEqual(cp([], { model: "claude-fable-5-2", settingsPaths: [local, project, user] }), { point: 267000, source: "settings" });
  assert.deepEqual(cp([], { model: "claude-opus-5", settingsPaths: [user] }).source, "default", "no prefix matching on settings keys");
  const short = settingsFile(dir, "short.json", windowFor("claude-opus-5", 1000000));
  assert.deepEqual(cp([], { settingsPaths: [short] }).source, "default", "a shorter key does not cover a longer model id");
});

test("compaction point: missing, malformed or odd settings files are skipped (fail open)", () => {
  const dir = tmp("cg-set-");
  const paths = [
    path.join(dir, "nope.json"),
    settingsFile(dir, "bad.json", "{not json"),
    settingsFile(dir, "arr.json", "[]"),
    settingsFile(dir, "str.json", windowFor("claude-opus-5-5", "big")),
    settingsFile(dir, "neg.json", windowFor("claude-opus-5-5", -1)),
    settingsFile(dir, "nomodel.json", { modelSettings: null }),
  ];
  assert.deepEqual(cp([], { settingsPaths: paths }), { point: 367000, source: "default" });
});

test("compaction point: with no env or settings, this session's last auto compaction is used; manual ones are not", () => {
  const lines = [compactBoundary("auto", 351000), assistant(20000), compactBoundary("manual", 150000), compactBoundary("auto", 362500), "{garbage"];
  assert.deepEqual(cp(lines, {}), { point: 362500, source: "observed" });
  assert.deepEqual(cp([compactBoundary("manual", 150000)], {}), { point: 367000, source: "default" });
  assert.deepEqual(cp([compactBoundary("auto", "lots")], {}), { point: 367000, source: "default" });
});

test("effective threshold: the lower of the threshold and 50K below the compaction point", () => {
  const eff = (point) => guard.effectiveThreshold(400000, { point, source: "x" }).threshold;
  assert.equal(eff(967000), 400000, "1M window");
  assert.equal(eff(467000), 400000, "500K window: cap 417K");
  assert.equal(eff(367000), 317000, "default window");
  assert.equal(eff(300000), 250000, "observed early compaction");
  assert.equal(guard.effectiveThreshold(400000, { point: 367000 }).capped, true);
  assert.equal(guard.effectiveThreshold(400000, { point: 967000 }).capped, false);
  assert.equal(eff(40000), 400000, "a cap at or below zero is ignored");
});

test("cap end to end: nothing set means the default window, so 317,000 blocks and the reason says why", () => {
  const silent = spawnHook(HOOK, join([prompt(), assistant(316999)]), { env: {} });
  assert.equal(silent.stdout.trim(), "");
  const out = JSON.parse(spawnHook(HOOK, join([prompt(), assistant(317000)]), { env: {} }).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /317,000-token threshold/);
  assert.match(out.reason, /50K below compaction at ~367,000/);
  assert.ok(out.reason.length < 450, "reason stays short");
});

test("cap end to end: the user settings file in HOME sets the window", () => {
  const home = tmp("cg-home-");
  settingsFile(path.join(home, ".claude"), "settings.json", windowFor("claude-opus-5-5", 1000000));
  assert.equal(spawnHook(HOOK, join([prompt(), assistant(399999)]), { home, env: {} }).stdout.trim(), "");
  assert.match(JSON.parse(spawnHook(HOOK, join([prompt(), assistant(400000)]), { home, env: {} }).stdout).reason, /400,000-token threshold/);
});

test("cap end to end: the project's .claude/settings.local.json beats the user file", () => {
  const home = tmp("cg-home-");
  const proj = tmp("cg-proj-");
  settingsFile(path.join(home, ".claude"), "settings.json", windowFor("claude-opus-5-5", 1000000));
  settingsFile(path.join(proj, ".claude"), "settings.local.json", windowFor("claude-opus-5-5", 300000));
  const out = JSON.parse(spawnHook(HOOK, join([prompt(), assistant(220000)]), { home, cwd: proj, env: {} }).stdout);
  assert.match(out.reason, /217,000-token threshold/);
});

// ---- behaviour: block reason ----

test("below the threshold: silent", () => {
  assert.equal(decideWith([prompt(), assistant(499999)]).out, null);
});

test("at the threshold: block, and the reason names tokens, threshold and model, and asks for them first", () => {
  const { out } = decideWith([prompt(), assistant(500000)]);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /500,000 tokens/);
  assert.match(out.reason, /500,000-token threshold/);
  assert.match(out.reason, /claude-opus-5-5/);
  assert.match(out.reason, /first line/i);
  assert.match(out.reason, /Handoff/, "placement above any handoff section is spelled out");
  assert.match(out.reason, /\[context-guard [\w-]+\]/, "carries a sentinel");
  assert.ok(out.reason.length < 450, "reason stays short");
});

test("per-model threshold from the data file drives the block", () => {
  const { out } = decideWith([prompt(), assistant(310000)], { config: FIXTURE });
  assert.equal(out.decision, "block");
  assert.match(out.reason, /300,000-token threshold/);
  assert.equal(decideWith([prompt(), assistant(650000, { model: "claude-fable-5-2" })], { config: FIXTURE }).out, null, "fable-5-2 is at 700K");
});

test("unknown model id: default threshold, reason says the model is unknown", () => {
  const u = usage(520000);
  const { out } = decideWith([prompt(), line({ type: "assistant", message: { role: "assistant", content: [], usage: u } })]);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /unknown model/);
});

// ---- behaviour: once per crossing ----

// Simulate a session: each step appends lines and runs a Stop, sharing one state dir.
function session(opts = {}) {
  const dir = tmp("cg-sess-");
  const lines = [prompt()];
  return {
    lines,
    stop(more, { stopHookActive = false } = {}) {
      lines.push(...more);
      return decideWith(lines, { ...opts, stateDir: dir, stopHookActive }).out;
    },
  };
}

test("once per crossing: the block lands, then later turns above the threshold stay silent", () => {
  const s = session();
  const first = s.stop([assistant(505000)]);
  assert.equal(first.decision, "block");
  assert.equal(s.stop([feedback(first.reason), assistant(506000, { text: "Context: 505,000 tokens …" })], { stopHookActive: true }), null);
  assert.equal(s.stop([prompt("next"), assistant(560000)]), null);
  assert.equal(s.stop([prompt("next"), assistant(800000)]), null);
});

test("re-arm: after a real drop (compaction) a new crossing blocks again with a new sentinel", () => {
  const s = session();
  const first = s.stop([assistant(505000)]);
  s.stop([feedback(first.reason), assistant(506000)], { stopHookActive: true });
  assert.equal(s.stop([prompt("after compact"), assistant(90000)]), null);
  const second = s.stop([prompt("grow"), assistant(501000)]);
  assert.equal(second.decision, "block");
  assert.notEqual(guard.sentinelOf(second.reason), guard.sentinelOf(first.reason));
});

test("jitter: a small dip below the threshold does not re-arm", () => {
  const s = session();
  const first = s.stop([assistant(502000)]);
  s.stop([feedback(first.reason), assistant(502500)], { stopHookActive: true });
  assert.equal(s.stop([prompt("x"), assistant(470000)]), null, "within 10% of the threshold");
  assert.equal(s.stop([prompt("y"), assistant(503000)]), null, "no second block");
});

test("a lost block is re-issued once, then the guard gives up (at most two blocks per crossing)", () => {
  const s = session();
  const first = s.stop([assistant(505000)]);
  assert.equal(first.decision, "block");
  const again = s.stop([feedback("some other hook's reason"), assistant(506000)], { stopHookActive: true });
  assert.equal(again.decision, "block", "no feedback carried our sentinel: re-issue");
  assert.equal(guard.sentinelOf(again.reason), guard.sentinelOf(first.reason), "same crossing, same sentinel");
  assert.equal(s.stop([feedback("still not ours"), assistant(507000)], { stopHookActive: true }), null, "cap reached");
  assert.equal(s.stop([prompt("z"), assistant(520000)]), null, "and the crossing counts as told");
});

test("the sentinel only counts inside a Stop hook feedback entry, not in a tool result", () => {
  const s = session();
  const first = s.stop([assistant(505000)]);
  const echoed = line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: first.reason }] } });
  const again = s.stop([echoed, assistant(506000)], { stopHookActive: true });
  assert.equal(again.decision, "block");
});

// ---- behaviour: approaching (off unless the data file sets approachFraction) ----

test("approaching is off by default: 80% of the threshold is silent", () => {
  assert.equal(decideWith([prompt(), assistant(420000)]).out, null);
});

test("with approachFraction set: one 'approaching' block, then one 'reached' block", () => {
  const s = session({ config: { default: 500000, approachFraction: 0.8 } });
  const a = s.stop([assistant(410000)]);
  assert.equal(a.decision, "block");
  assert.match(a.reason, /approaching/);
  assert.match(a.reason, /410,000 tokens/);
  s.stop([feedback(a.reason), assistant(411000)], { stopHookActive: true });
  assert.equal(s.stop([prompt("x"), assistant(450000)]), null);
  const r = s.stop([prompt("y"), assistant(500500)]);
  assert.equal(r.decision, "block");
  assert.doesNotMatch(r.reason, /approaching/);
  s.stop([feedback(r.reason), assistant(501000)], { stopHookActive: true });
  assert.equal(s.stop([prompt("z"), assistant(600000)]), null);
});

test("with approachFraction set: a jump straight past the threshold gives one 'reached' block only", () => {
  const s = session({ config: { default: 500000, approachFraction: 0.8 } });
  const r = s.stop([assistant(520000)]);
  assert.doesNotMatch(r.reason, /approaching/);
  s.stop([feedback(r.reason), assistant(521000)], { stopHookActive: true });
  assert.equal(s.stop([prompt("z"), assistant(530000)]), null);
});

// ---- fail open (as a child process) ----

test("fail open: missing transcript, empty transcript, garbage, no usage: exit 0, no output", () => {
  const home = tmp("cg-home-");
  const cases = [
    spawnHook(HOOK, null, { home, transcriptPath: path.join(home, "nope.jsonl") }),
    spawnHook(HOOK, ""),
    spawnHook(HOOK, "{not json\ngarbage\n"),
    spawnHook(HOOK, join([prompt(), line({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }] } })])),
  ];
  for (const r of cases) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "");
  }
  const badStdin = spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8" });
  assert.equal(badStdin.status, 0);
  assert.equal(badStdin.stdout.trim(), "");
});

test("end to end: a crossing blocks once from the real process; garbage lines are skipped", () => {
  const text = "{not json\n" + join([prompt(), assistant(512345)]);
  const first = spawnHook(HOOK, text);
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /512,345 tokens/);
  const text2 = text + join([feedback(out.reason), assistant(513000)]);
  const second = spawnHook(HOOK, text2, { home: first.home, stopHookActive: true });
  assert.equal(second.stdout.trim(), "");
});

// ---- interplay with handoff.js (both are Stop hooks on the same event) ----

const HANDOFF_TEXT = "## Handoff: Repo reorg\n- **Decided**: x\n- **Next**: you review\n";

test("interplay: heavy turn at the threshold, the harness delivers both reasons: one block each, then quiet", () => {
  const home = tmp("cg-home-");
  let text = join([prompt(), ...tools(25), assistant(505000)]);
  const h1 = spawnHook(HANDOFF, text, { home });
  const g1 = spawnHook(HOOK, text, { home });
  assert.equal(JSON.parse(h1.stdout).decision, "block");
  assert.equal(JSON.parse(g1.stdout).decision, "block");
  // Claude Code 2.1.352 writes one feedback entry per blocking hook (checked with two blocking Stop hooks, both orders).
  text += join([feedback(JSON.parse(h1.stdout).reason), feedback(JSON.parse(g1.stdout).reason), assistant(506000, { text: "Context: 505,000 tokens, threshold 500,000, claude-opus-5-5.\n\n" + HANDOFF_TEXT })]);
  const h2 = spawnHook(HANDOFF, text, { home, stopHookActive: true });
  const g2 = spawnHook(HOOK, text, { home, stopHookActive: true });
  assert.match(JSON.parse(h2.stdout).systemMessage, /Handoff saved/);
  assert.equal(g2.stdout.trim(), "", "our sentinel arrived: no second block");
  const saved = fs.readFileSync(path.join(home, ".claude", "handoffs", "C--Users-patri-projects-demo", "repo-reorg.md"), "utf8");
  assert.doesNotMatch(saved, /Context: 505,000/, "the token line sits above the handoff, so it is not saved into it");
});

test("interplay: the harness keeps only handoff's reason: the guard re-issues on the next stop, where handoff stays quiet", () => {
  const home = tmp("cg-home-");
  let text = join([prompt(), ...tools(25), assistant(505000)]);
  const h1 = spawnHook(HANDOFF, text, { home });
  const g1 = spawnHook(HOOK, text, { home });
  assert.equal(JSON.parse(g1.stdout).decision, "block");
  text += join([feedback(JSON.parse(h1.stdout).reason), assistant(506000, { text: HANDOFF_TEXT })]);
  const h2 = spawnHook(HANDOFF, text, { home, stopHookActive: true });
  const g2 = spawnHook(HOOK, text, { home, stopHookActive: true });
  assert.equal(JSON.parse(h2.stdout).decision, undefined, "handoff saves, does not block");
  assert.equal(JSON.parse(g2.stdout).decision, "block", "guard is the only blocker now");
  text += join([feedback(JSON.parse(g2.stdout).reason), assistant(507000, { text: "Context: 506,000 tokens, threshold 500,000, claude-opus-5-5." })]);
  assert.equal(spawnHook(HANDOFF, text, { home, stopHookActive: true }).stdout.trim(), "");
  assert.equal(spawnHook(HOOK, text, { home, stopHookActive: true }).stdout.trim(), "");
});
