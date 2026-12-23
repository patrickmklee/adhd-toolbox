#!/usr/bin/env node
// Claude Code Stop hook: when the session's context length crosses its model's threshold, block the stop once so
// Claude tells the operator the token count, the threshold and the model. Thresholds live in context-guard.json;
// a safety cap keeps the threshold at least 50K below the session's compaction point.
// Fails open on every error. No deps.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_THRESHOLD = 400000; // matches context-guard.json; used when that file is missing or malformed
const CONFIG_FILE = path.join(__dirname, "context-guard.json");
const MAX_ATTEMPTS = 2; // blocks per crossing: the first, plus one re-issue if its feedback never reached the transcript
const REARM_RATIO = 0.9; // a told level re-arms only once the context falls below 90% of that level's boundary
// Safety cap: the threshold never sits closer than CAP_MARGIN to the session's compaction point. The docs put
// compaction about COMPACT_MARGIN below the window (~367K on a 400K window, ~967K on 1M); 367K is the default.
const CAP_MARGIN = 50000;
const COMPACT_MARGIN = 33000;
const DEFAULT_COMPACTION = 367000;
const WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const FEEDBACK = /^\s*Stop hook feedback/;
const SENTINEL = /\[context-guard ([\w-]+)\]/;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Context tokens of one usage object: all three input fields count toward the window. Null if none is a number.
function contextOf(u) {
  if (!u || typeof u !== "object") return null;
  // With iterations (an advisor call splits one reply into several), the top level sums the message iterations;
  // the last message iteration is the context.
  if (Array.isArray(u.iterations)) {
    const msgs = u.iterations.filter((i) => i && typeof i === "object" && (!i.type || i.type === "message"));
    if (msgs.length) u = msgs[msgs.length - 1];
  }
  const parts = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].map(num);
  if (parts.every((p) => p === null)) return null;
  return parts.reduce((a, p) => a + (p || 0), 0);
}

// { tokens, model } of the latest main-thread assistant message with real usage, or null.
function measure(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    if (!o || o.type !== "assistant" || o.isSidechain || !o.message) continue;
    const model = typeof o.message.model === "string" && o.message.model ? o.message.model : null;
    if (model === "<synthetic>") continue; // API-error placeholders carry zero usage
    const tokens = contextOf(o.message.usage);
    if (!tokens) continue;
    return { tokens, model };
  }
  return null;
}

// Validate raw config data; anything malformed falls back to the defaults.
function normalizeConfig(raw) {
  const cfg = { default: DEFAULT_THRESHOLD, approachFraction: null, exact: {}, prefixes: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cfg;
  if (num(raw.default) > 0) cfg.default = raw.default;
  if (num(raw.approachFraction) > 0 && raw.approachFraction < 1) cfg.approachFraction = raw.approachFraction;
  const models = raw.models && typeof raw.models === "object" && !Array.isArray(raw.models) ? raw.models : {};
  for (const [key, t] of Object.entries(models)) {
    if (!(num(t) > 0) || !key) continue;
    if (key.endsWith("*")) { if (key.length > 1) cfg.prefixes.push([key.slice(0, -1), t]); }
    else cfg.exact[key] = t;
  }
  cfg.prefixes.sort((a, b) => b[0].length - a[0].length); // longest prefix first
  return cfg;
}

function loadConfig(file = CONFIG_FILE) {
  try { return normalizeConfig(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return normalizeConfig(null); }
}

// Exact id, then the longest matching prefix, else the default.
function thresholdFor(model, cfg) {
  if (model && Object.prototype.hasOwnProperty.call(cfg.exact, model)) return cfg.exact[model];
  if (model) for (const [p, t] of cfg.prefixes) if (model.startsWith(p)) return t;
  return cfg.default;
}

// 0 below everything, 1 approaching (only if approachFraction is set), 2 reached.
function levelOf(tokens, threshold, fraction) {
  if (tokens >= threshold) return 2;
  if (fraction && tokens >= fraction * threshold) return 1;
  return 0;
}

// A window setting as a positive number, or null: settings hold numbers, the env holds a digit string.
function windowValue(v) {
  if (typeof v === "string" && /^\s*\d+\s*$/.test(v)) v = Number(v);
  return num(v) > 0 ? v : null;
}

// Settings files, highest precedence first: the project's local and shared files, then the user's.
function defaultSettingsPaths(cwd) {
  const out = [];
  if (cwd) out.push(path.join(cwd, ".claude", "settings.local.json"), path.join(cwd, ".claude", "settings.json"));
  out.push(path.join(os.homedir(), ".claude", "settings.json"));
  return out;
}

// { point, source } of where this session compacts. A hook can't see a window set by the account, an experiment or
// Claude Code's own default, so: the env window, then modelSettings[model].autoCompactWindow in the settings files,
// then this session's last auto compaction, else the default.
function compactionPoint(model, lines, { env = process.env, settingsPaths = [] } = {}) {
  const fromEnv = windowValue(env && env[WINDOW_ENV]);
  if (fromEnv) return { point: fromEnv - COMPACT_MARGIN, source: "env" };
  for (const p of model ? settingsPaths : []) {
    try {
      const ms = JSON.parse(fs.readFileSync(p, "utf8")).modelSettings;
      const entry = ms && typeof ms === "object" && Object.prototype.hasOwnProperty.call(ms, model) ? ms[model] : null;
      const w = windowValue(entry && entry.autoCompactWindow);
      if (w) return { point: w - COMPACT_MARGIN, source: "settings" };
    } catch { /* missing or malformed: next file */ }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes("compact_boundary")) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    const md = o && o.type === "system" && o.subtype === "compact_boundary" && o.compactMetadata;
    if (md && md.trigger === "auto" && num(md.preTokens) > 0) return { point: md.preTokens, source: "observed" };
  }
  return { point: DEFAULT_COMPACTION, source: "default" };
}

// { threshold, capped, point }: the lower of the threshold and CAP_MARGIN below the compaction point.
function effectiveThreshold(threshold, cp) {
  const cap = cp.point - CAP_MARGIN;
  if (cap > 0 && cap < threshold) return { threshold: cap, capped: true, point: cp.point };
  return { threshold, capped: false, point: cp.point };
}

function sentinelOf(text) {
  const m = SENTINEL.exec(String(text || ""));
  return m ? m[1] : null;
}

// Did a Stop hook feedback entry (not a tool result) carry this sentinel id?
function delivered(lines, id) {
  const tag = `[context-guard ${id}]`;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(tag)) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    if (!o || o.type !== "user" || o.isSidechain || !o.message) continue;
    const c = o.message.content;
    const text = typeof c === "string" ? c
      : Array.isArray(c) && !c.some((b) => b && b.type === "tool_result") ? c.filter((b) => b && b.type === "text").map((b) => b.text || "").join("") : "";
    if (FEEDBACK.test(text) && text.includes(tag)) return true;
  }
  return false;
}

const fmt = (n) => Math.round(n).toLocaleString("en-US");

function reasonFor(level, tokens, eff, model, id) {
  const t = `the ${fmt(eff.threshold)}-token threshold${eff.capped ? ` (50K below compaction at ~${fmt(eff.point)})` : ""}`;
  const where = level === 2 ? `at or above ${t}` : `approaching ${t}`;
  return `[context-guard ${id}] This session's context is ${fmt(tokens)} tokens, ${where} for ${model || "unknown model"}. `
    + `Make the first line of your reply tell the operator these three values (token count, threshold, model), `
    + `above anything else, including any ## Handoff section.`;
}

function stateFile(dir, sessionId) {
  return path.join(dir, `${String(sessionId || "nosession").replace(/[^\w-]/g, "_")}.json`);
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    const told = [0, 1, 2].includes(s && s.told) ? s.told : 0;
    const p = s && s.pending;
    const pending = p && [1, 2].includes(p.level) && typeof p.id === "string" && num(p.attempts) ? p : null;
    return { told, pending };
  } catch { return { told: 0, pending: null }; }
}

// Returns a JSON-able decision or null (allow).
// state.told: the highest level the operator has been told of this crossing. state.pending: a block not yet seen
// in the transcript as Stop hook feedback ({ level, id, attempts }).
function decide(input, { configPath = CONFIG_FILE, stateDir = path.join(os.tmpdir(), "claude-context-guard"), env = process.env, settingsPaths } = {}) {
  const lines = fs.readFileSync(input.transcript_path, "utf8").split("\n").filter(Boolean);
  const m = measure(lines);
  if (!m) return null;
  const cfg = loadConfig(configPath);
  const eff = effectiveThreshold(thresholdFor(m.model, cfg), compactionPoint(m.model, lines, { env, settingsPaths: settingsPaths ?? defaultSettingsPaths(input.cwd) }));
  const threshold = eff.threshold;
  const level = levelOf(m.tokens, threshold, cfg.approachFraction);
  const sticky = levelOf(m.tokens / REARM_RATIO, threshold, cfg.approachFraction); // level with hysteresis

  fs.mkdirSync(stateDir, { recursive: true });
  const file = stateFile(stateDir, input.session_id);
  const state = readState(file);
  const before = JSON.stringify(state);
  const save = () => { if (JSON.stringify(state) !== before) fs.writeFileSync(file, JSON.stringify(state)); };

  // A real drop (compaction, rewind) re-arms the levels it fell below.
  state.told = Math.min(state.told, sticky);
  if (state.pending && state.pending.level > sticky) state.pending = null;

  if (state.pending) {
    if (delivered(lines, state.pending.id)) {
      state.told = Math.max(state.told, state.pending.level);
      state.pending = null;
    } else if (state.pending.level >= level) {
      if (state.pending.attempts >= MAX_ATTEMPTS) { // give up rather than nag
        state.told = Math.max(state.told, state.pending.level);
        state.pending = null;
        save();
        return null;
      }
      state.pending.attempts++;
      save();
      return { decision: "block", reason: reasonFor(state.pending.level, m.tokens, eff, m.model, state.pending.id) };
    }
  }

  if (level > state.told && (!state.pending || level > state.pending.level)) {
    const id = `${crypto.randomBytes(4).toString("hex")}-${level}`;
    state.pending = { level, id, attempts: 1 };
    save();
    return { decision: "block", reason: reasonFor(level, m.tokens, eff, m.model, id) };
  }
  save();
  return null;
}

if (require.main === module) {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const out = decide(input);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* fail open */ }
  process.exit(0);
}

module.exports = { compactionPoint, effectiveThreshold, measure, contextOf, normalizeConfig, loadConfig, thresholdFor, levelOf, sentinelOf, delivered, decide, DEFAULT_THRESHOLD };
