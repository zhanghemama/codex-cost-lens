#!/usr/bin/env node

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const DEFAULT_PRICE_PER_MILLION = 2.65;
const OFFICIAL_PRICING_URL = "https://developers.openai.com/api/docs/pricing";
const DEFAULT_FETCH_TIMEOUT_MS = 1800;
const DEFAULT_TOKENIZER_SAMPLE_CHARS = 120_000;
const DEFAULT_TOOL_TOP_N = 5;
const DEFAULT_LABEL_MAX_CHARS = 160;
const DEFAULT_HOOK_REPORT_MODE = "compact";
const DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_DESKTOP_VISIBLE_HOOK_OUTPUT = true;
const DEFAULT_DIAGNOSTICS_ENABLED = false;

let lastHookPayloadForDiagnostics = {};

// Basic hook payload and file helpers.
function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hookEventName(payload = {}) {
  return String(
    payload.hook_event_name ||
    payload.hookEventName ||
    payload.eventName ||
    ""
  );
}

function normalizedHookEvent(payload = {}) {
  return hookEventName(payload).replace(/[_\-\s]/g, "").toLowerCase();
}

function transcriptPath(payload = {}) {
  const candidate = payload.transcript_path || payload.transcriptPath || payload.rollout_path || payload.rolloutPath;
  if (!candidate || fs.existsSync(candidate)) return candidate;

  const archived = path.join(os.homedir(), ".codex", "archived_sessions", path.basename(candidate));
  return fs.existsSync(archived) ? archived : candidate;
}

function turnId(payload = {}) {
  return payload.turn_id || payload.turnId || null;
}

// Optional diagnostics. Disabled by default for normal plugin use.
function writeHookState(payload, status, detail = {}) {
  if (!diagnosticsEnabled()) return;

  const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), ".codex");
  const statePath = path.join(dataDir, "codex-cost-lens-last-hook.json");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(statePath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      event: hookEventName(payload) || "unknown",
      status,
      session_id: payload.session_id || payload.sessionId || null,
      turn_id: turnId(payload),
      transcript_path: transcriptPath(payload) || null,
      ...detail,
    }, null, 2)}\n`);
  } catch {
    // Diagnostics should never affect hook behavior.
  }
}

function diagnosticsEnabled() {
  return envBoolean("CODEX_COST_LENS_DIAGNOSTICS", DEFAULT_DIAGNOSTICS_ENABLED);
}

function diagnosticLogPath() {
  const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), ".codex");
  return path.join(dataDir, "codex-cost-lens-hook-events.jsonl");
}

function rotateDiagnosticLogIfNeeded(filePath) {
  const maxBytes = Math.max(
    256 * 1024,
    envNumber("CODEX_COST_LENS_DIAGNOSTIC_MAX_BYTES") ?? DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES
  );
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= maxBytes) return;
    const rotated = `${filePath}.1`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      // Best-effort rotation only.
    }
    fs.renameSync(filePath, rotated);
  } catch {
    // Diagnostics should never affect hook behavior.
  }
}

function fileSnapshot(filePath) {
  if (!filePath) {
    return { exists: false };
  }
  try {
    const stat = fs.statSync(filePath);
    return {
      exists: true,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      is_file: stat.isFile(),
    };
  } catch (error) {
    return {
      exists: false,
      error: error.code || error.message,
    };
  }
}

function safeKeys(value, limit = 80) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value).sort().slice(0, limit);
}

function diagnosticPayloadSummary(payload = {}) {
  const resolvedTranscriptPath = transcriptPath(payload);
  const rawTranscriptPath =
    payload.transcript_path ||
    payload.transcriptPath ||
    payload.rollout_path ||
    payload.rolloutPath ||
    null;

  return {
    payload_keys: safeKeys(payload),
    raw_event: hookEventName(payload) || null,
    normalized_event: normalizedHookEvent(payload) || null,
    session_id: payload.session_id || payload.sessionId || null,
    turn_id: turnId(payload),
    cwd: payload.cwd || null,
    model: payload.model || null,
    tool_name: payload.tool_name || null,
    tool_use_id: payload.tool_use_id || null,
    has_tool_input: payload.tool_input !== undefined,
    has_tool_response: payload.tool_response !== undefined,
    tool_input_keys: safeKeys(payload.tool_input),
    tool_response_keys: safeKeys(payload.tool_response),
    transcript_path_raw: rawTranscriptPath,
    transcript_path_resolved: resolvedTranscriptPath || null,
    transcript_file: fileSnapshot(resolvedTranscriptPath),
  };
}

function appendHookDiagnostic(payload = {}, stage, detail = {}) {
  if (!diagnosticsEnabled()) return;
  try {
    const logPath = diagnosticLogPath();
    rotateDiagnosticLogIfNeeded(logPath);
    appendJsonLine(logPath, {
      schema_version: 1,
      timestamp: new Date().toISOString(),
      stage,
      ...diagnosticPayloadSummary(payload),
      detail,
      process: {
        pid: process.pid,
        ppid: process.ppid,
        argv: process.argv,
        cwd: process.cwd(),
        node: process.version,
        plugin_root: process.env.PLUGIN_ROOT || null,
        plugin_data: process.env.PLUGIN_DATA || null,
        cache_dir: costLensCacheDir(),
      },
    });
  } catch {
    // Diagnostics should never affect hook behavior.
  }
}

// Transcript parsing and local prompt footprint attribution.
function normalizeUsage(usage = {}) {
  const inputTokens = number(usage.input_tokens);
  const cachedInputTokens = number(usage.cached_input_tokens);
  const outputTokens = number(usage.output_tokens);
  const reasoningOutputTokens = number(usage.reasoning_output_tokens);
  const totalTokens =
    number(usage.total_tokens) ||
    inputTokens + outputTokens;

  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    fresh_input_tokens: Math.max(0, inputTokens - cachedInputTokens),
    output_tokens: outputTokens,
    visible_output_tokens: Math.max(0, outputTokens - reasoningOutputTokens),
    reasoning_output_tokens: reasoningOutputTokens,
    total_tokens: totalTokens,
  };
}

function number(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function addUsage(left, right) {
  for (const key of Object.keys(left)) {
    left[key] += number(right[key]);
  }
  return left;
}

function emptyUsage() {
  return normalizeUsage();
}

function safeLineJson(line) {
  if (
    !line ||
    !line.includes('"token_count"') &&
      !line.includes('"task_started"') &&
      !line.includes('"turn_context"') &&
      !line.includes('"session_meta"') &&
      !line.includes('"user_message"')
  ) {
    return null;
  }
  return parseJson(line);
}

function parseTranscript(transcriptPath, targetTurnId) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      usage: emptyUsage(),
      aggregate: null,
      events: [],
      foundTargetTurn: false,
      source: "missing_transcript",
    };
  }

  const events = [];
  const allTokenEvents = [];
  let inTargetTurn = !targetTurnId;
  let foundTargetTurn = !targetTurnId;
  let model = null;
  let contextWindow = null;
  let latestAggregate = null;
  let sessionMeta = null;
  let pendingUserMessage = null;
  let targetUserMessage = null;

  const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const event = safeLineJson(line);
    if (!event) continue;

    const payload = event.payload || {};
    if (event.type === "session_meta") {
      sessionMeta = payload;
      continue;
    }

    if (payload.type === "user_message") {
      pendingUserMessage = payload;
      if (!targetTurnId) {
        targetUserMessage = payload;
      }
      continue;
    }

    if (payload.type === "task_started") {
      const turnId = payload.turn_id;
      if (targetTurnId && turnId === targetTurnId) {
        inTargetTurn = true;
        foundTargetTurn = true;
        targetUserMessage = pendingUserMessage;
      } else if (targetTurnId && foundTargetTurn) {
        inTargetTurn = false;
      }
      continue;
    }

    if (event.type === "turn_context" && payload.turn_id === targetTurnId) {
      model = payload.model || model;
      continue;
    }

    if (payload.type !== "token_count" || !payload.info?.last_token_usage) {
      continue;
    }

    const tokenEvent = {
      timestamp: event.timestamp,
      usage: normalizeUsage(payload.info.last_token_usage),
      aggregate: payload.info.total_token_usage
        ? normalizeUsage(payload.info.total_token_usage)
        : null,
    };
    contextWindow = payload.info.model_context_window || contextWindow;
    allTokenEvents.push(tokenEvent);

    if (inTargetTurn) {
      events.push(tokenEvent);
      latestAggregate = tokenEvent.aggregate || latestAggregate;
    }
  }

  const selected = events.length ? events : allTokenEvents.slice(-1);
  const usage = selected.reduce((sum, event) => addUsage(sum, event.usage), emptyUsage());

  return {
    usage,
    aggregate: latestAggregate,
    events: selected,
    foundTargetTurn,
    model,
    contextWindow,
    promptAttribution: buildPromptAttribution(sessionMeta, targetUserMessage),
    source: events.length ? "turn_token_events" : "latest_token_event_fallback",
  };
}

function envNumber(name) {
  if (!process.env[name]) return null;
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : null;
}

function envBoolean(name, defaultValue = false) {
  if (!process.env[name]) return defaultValue;
  return !["0", "false", "no", "off"].includes(process.env[name].toLowerCase());
}

function costLensCacheDir() {
  return process.env.CODEX_COST_LENS_CACHE_DIR ||
    path.join(os.homedir(), ".cache", "codex-cost-lens");
}

function htmlDecode(text) {
  return text
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function unwrapAstro(value) {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === "number") {
    return unwrapAstro(value[1]);
  }
  if (Array.isArray(value)) {
    return value.map(unwrapAstro);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, unwrapAstro(child)])
    );
  }
  return value;
}

function normalizeModelName(model) {
  return String(model || "")
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/\([^)]*\)/g, "")
    .trim();
}

function numericRate(value) {
  if (value === null || value === undefined || value === "" || value === "-" || value === "/") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseOfficialPricing(html, tier = "standard") {
  const rates = {};
  const islands = html.matchAll(/<astro-island\b[^>]*component-export="TextTokenPricingTables"[^>]*props="([^"]+)"/g);

  for (const match of islands) {
    const props = unwrapAstro(JSON.parse(htmlDecode(match[1])));
    if (props.tier !== tier || !Array.isArray(props.rows)) {
      continue;
    }

    for (const row of props.rows) {
      if (!Array.isArray(row) || row.length < 4) continue;
      const model = normalizeModelName(row[0]);
      const input = numericRate(row[1]);
      const cachedInput = numericRate(row[2]);
      const output = numericRate(row[3]);

      if (!model || input === null || output === null) continue;
      rates[model] = {
        input,
        cachedInput,
        output,
      };
    }
  }

  return rates;
}

function pricingCachePath() {
  return process.env.CODEX_COST_LENS_PRICE_CACHE ||
    path.join(costLensCacheDir(), "openai-pricing.json");
}

function readPricingCache() {
  const cachePath = pricingCachePath();
  if (!fs.existsSync(cachePath)) return null;
  const cached = parseJson(fs.readFileSync(cachePath, "utf8"));
  if (!cached?.rates || !cached?.fetched_at) return null;
  return cached;
}

function writePricingCache(cache) {
  const cachePath = pricingCachePath();
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`);
}

function findModelRate(rates, model) {
  const normalized = normalizeModelName(model);
  if (rates[normalized]) {
    return { model: normalized, rate: rates[normalized] };
  }

  const candidates = Object.keys(rates)
    .filter((name) => normalized.startsWith(`${name}-`) || normalized.startsWith(name))
    .sort((a, b) => b.length - a.length);

  const match = candidates[0];
  return match ? { model: match, rate: rates[match] } : null;
}

async function fetchOfficialPricing() {
  const tier = process.env.CODEX_COST_LENS_PRICING_TIER || "standard";
  const response = await fetch(OFFICIAL_PRICING_URL, {
    signal: AbortSignal.timeout(envNumber("CODEX_COST_LENS_PRICE_FETCH_TIMEOUT_MS") ?? DEFAULT_FETCH_TIMEOUT_MS),
    headers: {
      "accept": "text/html",
      "user-agent": "codex-cost-lens/0.1",
    },
  });

  if (!response.ok) {
    throw new Error(`OpenAI pricing fetch failed: HTTP ${response.status}`);
  }

  const html = await response.text();
  const rates = parseOfficialPricing(html, tier);
  if (!Object.keys(rates).length) {
    throw new Error("OpenAI pricing page did not contain parsable model rates.");
  }

  const cache = {
    fetched_at: new Date().toISOString(),
    source_url: OFFICIAL_PRICING_URL,
    tier,
    rates,
  };
  writePricingCache(cache);
  return { cache, source: "official_live" };
}

async function loadOfficialPricing() {
  if (!envBoolean("CODEX_COST_LENS_USE_OFFICIAL_PRICING", true)) {
    return null;
  }

  const ttlMs = Math.max(
    0,
    envNumber("CODEX_COST_LENS_PRICE_CACHE_TTL_MS") ??
      (envNumber("CODEX_COST_LENS_PRICE_CACHE_TTL_HOURS") ?? 24) * 60 * 60 * 1000
  );
  const cached = readPricingCache();
  const cachedAge = cached ? Date.now() - Date.parse(cached.fetched_at) : Number.POSITIVE_INFINITY;

  if (cached && cachedAge <= ttlMs) {
    return { cache: cached, source: "official_cache" };
  }

  try {
    return await fetchOfficialPricing();
  } catch (error) {
    if (cached) {
      return { cache: cached, source: "official_stale_cache", error };
    }
    return { cache: null, source: "official_unavailable", error };
  }
}

// Tool attribution cache. Stores compact metrics, not full tool output.
function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function sessionIdFromTranscriptPath(filePath) {
  const match = path.basename(String(filePath || "")).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : null;
}

function safeSessionKey(payload) {
  const resolvedTranscriptPath = transcriptPath(payload);
  const source =
    payload.session_id ||
    payload.sessionId ||
    sessionIdFromTranscriptPath(resolvedTranscriptPath) ||
    resolvedTranscriptPath ||
    payload.cwd ||
    "unknown";
  const normalized = String(source).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 72);
  return normalized || sha256Hex(source).slice(0, 24);
}

function toolAttributionPath(payload) {
  return path.join(costLensCacheDir(), "tool-attribution", `${safeSessionKey(payload)}.jsonl`);
}

function valueToText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function localTokenizerCount(text) {
  if (!text) return 0;

  let tokens = 0;
  const pattern = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]|\s+/gu;
  const matches = text.matchAll(pattern);

  for (const match of matches) {
    const part = match[0];
    if (/^\s+$/u.test(part)) {
      tokens += Math.max(1, Math.ceil(part.length / 12));
    } else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(part)) {
      tokens += 1;
    } else if (/^[\p{N}_]+$/u.test(part)) {
      tokens += Math.max(1, Math.ceil(part.length / 3));
    } else if (/^[\p{L}\p{N}_]+$/u.test(part)) {
      tokens += Math.max(1, Math.ceil(part.length / 4));
    } else {
      tokens += Math.max(1, Math.ceil(part.length / 2));
    }
  }

  return tokens;
}

function estimateTextTokens(text) {
  if (!text) return 0;

  const sampleChars = Math.max(
    1_000,
    envNumber("CODEX_COST_LENS_TOKENIZER_SAMPLE_CHARS") ?? DEFAULT_TOKENIZER_SAMPLE_CHARS
  );
  if (text.length <= sampleChars) {
    return localTokenizerCount(text);
  }

  const sample = text.slice(0, sampleChars);
  const sampleTokens = localTokenizerCount(sample);
  return Math.ceil((sampleTokens / sample.length) * text.length);
}

function textMetrics(value) {
  const text = valueToText(value);
  return {
    chars: text.length,
    bytes: Buffer.byteLength(text),
    lines: text ? text.split(/\r\n|\r|\n/).length : 0,
    estimated_tokens: estimateTextTokens(text),
    sample_sha256: sha256Hex(text.slice(0, 16_384)).slice(0, 16),
    tokenizer: "local-regex-v1",
    sampled: text.length > (envNumber("CODEX_COST_LENS_TOKENIZER_SAMPLE_CHARS") ?? DEFAULT_TOKENIZER_SAMPLE_CHARS),
  };
}

function baseInstructionsText(sessionMeta) {
  const base = sessionMeta?.base_instructions;
  if (!base) return "";
  if (typeof base === "string") return base;
  if (typeof base.text === "string") return base.text;
  return valueToText(base);
}

function extractPromptSection(text, startPatterns, endPatterns) {
  if (!text) return "";
  const starts = startPatterns
    .map((pattern) => {
      const match = text.match(pattern);
      return match ? match.index : -1;
    })
    .filter((index) => index >= 0);
  if (!starts.length) return "";

  const start = Math.min(...starts);
  const afterStart = text.slice(start + 1);
  const ends = endPatterns
    .map((pattern) => {
      const match = afterStart.match(pattern);
      return match ? start + 1 + match.index : -1;
    })
    .filter((index) => index > start);
  const end = ends.length ? Math.min(...ends) : text.length;
  return text.slice(start, end);
}

function buildPromptAttribution(sessionMeta, userMessagePayload) {
  const baseText = baseInstructionsText(sessionMeta);
  const skillsText = extractPromptSection(
    baseText,
    [/(^|\n)## Skills\b/, /(^|\n)### Available skills\b/],
    [/(^|\n)## Plugins\b/, /(^|\n)<plugins_instructions>/]
  );
  const dynamicToolsText = valueToText(sessionMeta?.dynamic_tools || "");
  const userText = valueToText(userMessagePayload?.message || userMessagePayload?.text_elements || "");

  const baseTokens = estimateTextTokens(baseText);
  const skillTokens = estimateTextTokens(skillsText);
  const dynamicToolTokens = estimateTextTokens(dynamicToolsText);
  const harnessTokens = Math.max(0, baseTokens - skillTokens) + dynamicToolTokens;

  return {
    user_prompt_tokens: estimateTextTokens(userText),
    skill_prompt_tokens: skillTokens,
    harness_prompt_tokens: harnessTokens,
    dynamic_tool_schema_tokens: dynamicToolTokens,
    base_instruction_tokens: baseTokens,
  };
}

function truncateMiddle(text, maxChars = DEFAULT_LABEL_MAX_CHARS) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const half = Math.max(12, Math.floor((maxChars - 3) / 2));
  return `${clean.slice(0, half)}...${clean.slice(-half)}`;
}

function addPathCandidate(paths, value) {
  const clean = String(value || "")
    .replace(/^['"`(<[{]+|['"`)>}\],:;]+$/g, "")
    .trim();
  if (!clean || clean.length > 240) return;
  if (/\s/.test(clean) && !clean.startsWith("/") && !clean.startsWith("./") && !clean.startsWith("../")) return;
  if (
    clean.startsWith("/") ||
    clean.startsWith("./") ||
    clean.startsWith("../") ||
    /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.@%+=:,/~-]+/.test(clean) ||
    /\.[A-Za-z0-9]{1,8}$/.test(clean)
  ) {
    paths.add(clean);
  }
}

function extractPatchPaths(command) {
  const paths = new Set();
  const pattern = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  for (const match of String(command || "").matchAll(pattern)) {
    addPathCandidate(paths, match[1]);
  }
  return [...paths];
}

function extractCommandPaths(command) {
  const paths = new Set();
  const pattern = /(?:^|\s)(["'`]?)(\/[A-Za-z0-9_.@%+=:,/~-]+|\.{1,2}\/[A-Za-z0-9_.@%+=:,/~-]+|[A-Za-z0-9_.@%+=:-]+\/[A-Za-z0-9_.@%+=:,/~-]+|[A-Za-z0-9_.@%+=:-]+\.[A-Za-z0-9]{1,8})\1(?=$|\s|[,;:])/g;
  for (const match of String(command || "").matchAll(pattern)) {
    addPathCandidate(paths, match[2]);
  }
  return [...paths].slice(0, 8);
}

function collectStructuredPaths(value, paths = new Set(), depth = 0) {
  if (depth > 3 || value === null || value === undefined) return paths;
  if (typeof value === "string") {
    addPathCandidate(paths, value);
    return paths;
  }
  if (Array.isArray(value)) {
    value.slice(0, 40).forEach((item) => collectStructuredPaths(item, paths, depth + 1));
    return paths;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/path|file|filename|workdir|cwd|uri|url/i.test(key) && typeof child === "string") {
        addPathCandidate(paths, child);
      }
      collectStructuredPaths(child, paths, depth + 1);
      if (paths.size >= 12) break;
    }
  }
  return paths;
}

function toolPaths(payload) {
  const input = payload.tool_input || {};
  const paths = collectStructuredPaths(input);
  const command = typeof input.command === "string" ? input.command :
    typeof input.cmd === "string" ? input.cmd :
      "";

  extractPatchPaths(command).forEach((candidate) => addPathCandidate(paths, candidate));
  extractCommandPaths(command).forEach((candidate) => addPathCandidate(paths, candidate));
  return [...paths].slice(0, 8);
}

function toolLabel(payload) {
  const toolName = payload.tool_name || "tool";
  const input = payload.tool_input || {};
  const command = typeof input.command === "string" ? input.command :
    typeof input.cmd === "string" ? input.cmd :
      "";
  const paths = toolPaths(payload);

  if (command) {
    const patchPaths = extractPatchPaths(command);
    if (patchPaths.length) {
      return truncateMiddle(`${toolName}: ${patchPaths.slice(0, 4).join(", ")}`);
    }
    return truncateMiddle(`${toolName}: ${command}`);
  }

  if (paths.length) {
    return truncateMiddle(`${toolName}: ${paths.slice(0, 4).join(", ")}`);
  }

  const summary = valueToText(input);
  return summary ? truncateMiddle(`${toolName}: ${summary}`) : toolName;
}

function appendJsonLine(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`);
}

function recordToolAttribution(payload, phase) {
  const entry = {
    schema_version: 1,
    phase,
    timestamp: new Date().toISOString(),
    session_id: payload.session_id || null,
    turn_id: payload.turn_id || null,
    tool_use_id: payload.tool_use_id || null,
    tool_name: payload.tool_name || "tool",
    cwd: payload.cwd || null,
    label: toolLabel(payload),
    paths: toolPaths(payload),
    input: textMetrics(payload.tool_input),
  };

  if (phase === "post") {
    entry.response = textMetrics(payload.tool_response);
  }

  appendJsonLine(toolAttributionPath(payload), entry);
}

function loadToolAttribution(payload) {
  const filePath = toolAttributionPath(payload);
  if (!fs.existsSync(filePath)) {
    return { items: [], source: "missing" };
  }

  const targetTurnId = payload.turn_id || null;
  const byToolUse = new Map();
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);

  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parseJson(line);
    if (!entry || entry.schema_version !== 1) continue;
    if (targetTurnId && entry.turn_id !== targetTurnId) continue;

    const key = entry.tool_use_id || `${entry.tool_name}:${entry.timestamp}`;
    const item = byToolUse.get(key) || {
      tool_use_id: entry.tool_use_id,
      tool_name: entry.tool_name,
      label: entry.label,
      paths: entry.paths || [],
      input_tokens: 0,
      output_tokens: 0,
      input_chars: 0,
      output_chars: 0,
      phases: new Set(),
      timestamps: [],
    };

    item.label = entry.label || item.label;
    item.paths = [...new Set([...(item.paths || []), ...(entry.paths || [])])].slice(0, 8);
    item.phases.add(entry.phase);
    item.timestamps.push(entry.timestamp);

    if (entry.input) {
      item.input_tokens = Math.max(item.input_tokens, number(entry.input.estimated_tokens));
      item.input_chars = Math.max(item.input_chars, number(entry.input.chars));
    }
    if (entry.response) {
      item.output_tokens = Math.max(item.output_tokens, number(entry.response.estimated_tokens));
      item.output_chars = Math.max(item.output_chars, number(entry.response.chars));
    }

    byToolUse.set(key, item);
  }

  const items = [...byToolUse.values()].map((item) => ({
    ...item,
    phases: [...item.phases],
    estimated_tokens: item.input_tokens + item.output_tokens,
  }));

  items.sort((a, b) => b.estimated_tokens - a.estimated_tokens);
  return { items, source: filePath };
}

function formatChars(chars) {
  if (chars >= 1_000_000) return `${(chars / 1_000_000).toFixed(1)}M chars`;
  if (chars >= 1_000) return `${Math.round(chars / 100) / 10}K chars`;
  return `${Math.round(chars)} chars`;
}

function formatToolAttribution(attribution) {
  const topN = Math.max(0, envNumber("CODEX_COST_LENS_TOOL_TOP_N") ?? DEFAULT_TOOL_TOP_N);
  if (!topN || !attribution.items.length) return [];

  const top = attribution.items
    .filter((item) => item.estimated_tokens > 0)
    .slice(0, topN);
  if (!top.length) return [];

  const lines = ["Tool attribution (local tokenizer estimate):"];
  top.forEach((item, index) => {
    const output = formatTokens(item.output_tokens);
    const input = formatTokens(item.input_tokens);
    const chars = formatChars(item.output_chars || item.input_chars);
    lines.push(`${index + 1}. ${truncateMiddle(item.label, 110)} - ${formatTokens(item.estimated_tokens)} est tokens (${output} output, ${input} input; ${chars}).`);
  });

  if (attribution.items.length > top.length) {
    lines.push(`... ${attribution.items.length - top.length} more tool call(s) omitted.`);
  }
  lines.push("Note: this attribution is a local tokenizer-style estimate; the turn total above comes from Codex token_count events.");
  return lines;
}

function activitySummary(attribution) {
  const items = attribution?.items || [];
  const byTool = new Map();

  for (const item of items) {
    const name = item.tool_name || "tool";
    const bucket = byTool.get(name) || {
      tool_name: name,
      calls: 0,
      hook_records: 0,
      estimated_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
    };

    bucket.calls += 1;
    bucket.hook_records += item.phases?.length || 0;
    bucket.estimated_tokens += number(item.estimated_tokens);
    bucket.input_tokens += number(item.input_tokens);
    bucket.output_tokens += number(item.output_tokens);
    byTool.set(name, bucket);
  }

  const tools = [...byTool.values()].sort((a, b) =>
    b.calls - a.calls ||
    b.estimated_tokens - a.estimated_tokens ||
    a.tool_name.localeCompare(b.tool_name)
  );

  return {
    tool_calls: items.length,
    observed_tool_hook_records: items.reduce((sum, item) => sum + (item.phases?.length || 0), 0),
    tools,
  };
}

function formatActivityCompact(attribution) {
  const summary = activitySummary(attribution);
  if (!summary.tool_calls) return "";

  const topTools = summary.tools
    .slice(0, 3)
    .map((tool) => `${tool.tool_name} x${tool.calls}`);
  const omitted = summary.tools.length > topTools.length
    ? ` +${summary.tools.length - topTools.length} types`
    : "";

  return `activity ${summary.tool_calls} tool calls: ${topTools.join(", ")}${omitted}`;
}

function formatActivityLines(attribution) {
  const summary = activitySummary(attribution);
  if (!summary.tool_calls) return [];

  const lines = [
    "Activity summary (from observed tool hooks):",
    `1. ${summary.tool_calls} tool call(s), ${summary.observed_tool_hook_records} Pre/Post tool hook record(s). Desktop's Ran count also includes the final Stop hook and any other hook records.`,
  ];

  summary.tools.slice(0, 8).forEach((tool, index) => {
    lines.push(
      `${index + 2}. ${tool.tool_name}: ${tool.calls} call(s), ${formatTokens(tool.estimated_tokens)} est tokens (${formatTokens(tool.output_tokens)} output, ${formatTokens(tool.input_tokens)} input).`
    );
  });

  if (summary.tools.length > 8) {
    lines.push(`... ${summary.tools.length - 8} more tool type(s) omitted.`);
  }

  return lines;
}

function shellCommandFromItem(item) {
  const label = String(item?.label || "");
  const prefix = `${item?.tool_name || "Bash"}:`;
  return label.startsWith(prefix) ? label.slice(prefix.length).trim() : label;
}

function shellExecutable(command) {
  const tokens = String(command || "").trim().split(/\s+/).filter(Boolean);
  while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
    tokens.shift();
  }
  if (tokens[0] === "env") {
    tokens.shift();
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens.shift();
    }
  }
  if (tokens[0] === "command" || tokens[0] === "time" || tokens[0] === "sudo") {
    tokens.shift();
  }
  return (tokens[0] || "").replace(/^['"]|['"]$/g, "");
}

function behaviorInfo(item) {
  const toolName = String(item?.tool_name || "tool");
  const normalizedTool = toolName.toLowerCase();
  const label = String(item?.label || "");
  const normalizedLabel = label.toLowerCase();
  const command = shellCommandFromItem(item);
  const normalizedCommand = command.toLowerCase();
  const exe = shellExecutable(command).toLowerCase();

  if (normalizedTool.includes("openaideveloperdocs") || normalizedTool.includes("docs") || normalizedLabel.includes("developers.openai.com")) {
    return {
      key: "docs_lookup",
      label: "docs lookup",
      advice: "narrow docs queries and fetch exact sections after search",
    };
  }
  if (normalizedTool.includes("browser") || normalizedLabel.includes("browser") || /\b(navigate|screenshot|current tab|click)\b/.test(normalizedLabel)) {
    return {
      key: "browser",
      label: "browser",
      advice: "reuse the current page and capture only targeted screenshots or DOM snippets",
    };
  }
  if (normalizedTool.includes("figma")) {
    return {
      key: "design",
      label: "design/Figma",
      advice: "inspect focused nodes instead of broad design pages",
    };
  }
  if (normalizedTool.includes("google") || normalizedTool.includes("drive") || normalizedTool.includes("sheets") || normalizedTool.includes("docs")) {
    return {
      key: "workspace_docs",
      label: "workspace docs",
      advice: "read targeted ranges or sections from connected documents",
    };
  }
  if (normalizedTool.includes("view_image") || normalizedTool.includes("image")) {
    return {
      key: "image_review",
      label: "image review",
      advice: "attach only the screenshots needed for the decision",
    };
  }
  if (normalizedTool === "apply_patch" || normalizedLabel.startsWith("apply_patch:")) {
    return {
      key: "file_edits",
      label: "file edits",
      advice: "keep patches scoped and avoid unrelated rewrites",
    };
  }

  if (normalizedTool === "bash") {
    if (/^(rg|grep|ag|ack|find|fd|ls|tree)$/.test(exe)) {
      return {
        key: "file_search",
        label: "file search/list",
        advice: "search with focused patterns and paths before reading files",
      };
    }
    if (/^(cat|sed|head|tail|nl|wc|jq|awk|cut|sort|uniq)$/.test(exe)) {
      return {
        key: "file_reads",
        label: "file/log reads",
        advice: "read smaller ranges and filter JSON/logs before showing output",
      };
    }
    if (exe === "git") {
      return {
        key: "git_inspection",
        label: "git inspection",
        advice: "start with git diff --stat, then inspect specific files with small context",
      };
    }
    if (/(^|\s)(npm|pnpm|yarn|bun)\s+(test|run\s+test|vitest|jest)|(^|\s)(pytest|go\s+test|cargo\s+test|swift\s+test|xcodebuild\s+test)\b/.test(normalizedCommand)) {
      return {
        key: "tests",
        label: "tests",
        advice: "capture failing cases and concise logs instead of full test output",
      };
    }
    if (/(^|\s)(npm|pnpm|yarn|bun)\s+(run\s+build|build|lint|typecheck)|(^|\s)(tsc|eslint|cargo\s+build|go\s+build|make)\b/.test(normalizedCommand)) {
      return {
        key: "checks_builds",
        label: "checks/builds",
        advice: "summarize build failures and keep full logs outside the model context",
      };
    }
    if (/^(node|python|python3|ruby|perl|deno)$/.test(exe)) {
      return {
        key: "local_scripts",
        label: "local analysis scripts",
        advice: "print only the fields or summary needed from local scripts",
      };
    }
    if (/^(strings|otool|plutil|sqlite3|file|du|stat)$/.test(exe)) {
      return {
        key: "local_inspection",
        label: "local inspection",
        advice: "inspect only the specific binary, database, or metadata fields needed",
      };
    }
    if (/^(cp|mv|mkdir|rm|touch|chmod|chown|ln)$/.test(exe)) {
      return {
        key: "file_ops",
        label: "file ops",
        advice: "group simple file operations and suppress unnecessary output",
      };
    }
    return {
      key: "shell",
      label: "shell commands",
      advice: "limit command output to the evidence needed for the next step",
    };
  }

  if (normalizedTool.startsWith("mcp__")) {
    return {
      key: "mcp_tools",
      label: "MCP tools",
      advice: "request narrower ranges, fewer results, or exact objects from MCP tools",
    };
  }

  return {
    key: "other_tools",
    label: "other tools",
    advice: "scope tool calls to the smallest useful result",
  };
}

function behaviorCostRate(price) {
  return price?.rate?.input ?? price?.rate?.cachedInput ?? DEFAULT_PRICE_PER_MILLION;
}

function behaviorSummary(attribution, price) {
  const byBehavior = new Map();
  const rate = behaviorCostRate(price);

  for (const item of attribution?.items || []) {
    const behavior = behaviorInfo(item);
    const bucket = byBehavior.get(behavior.key) || {
      key: behavior.key,
      label: behavior.label,
      advice: behavior.advice,
      calls: 0,
      estimated_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost: 0,
      top_item: null,
    };

    const estimatedTokens = number(item.estimated_tokens);
    bucket.calls += 1;
    bucket.estimated_tokens += estimatedTokens;
    bucket.input_tokens += number(item.input_tokens);
    bucket.output_tokens += number(item.output_tokens);
    bucket.estimated_cost += (estimatedTokens / 1_000_000) * rate;
    if (!bucket.top_item || estimatedTokens > number(bucket.top_item.estimated_tokens)) {
      bucket.top_item = item;
    }

    byBehavior.set(behavior.key, bucket);
  }

  return [...byBehavior.values()].sort((a, b) =>
    b.estimated_tokens - a.estimated_tokens ||
    b.calls - a.calls ||
    a.label.localeCompare(b.label)
  );
}

function formatBehaviorCompact(attribution, price) {
  const behaviors = behaviorSummary(attribution, price)
    .filter((behavior) => behavior.estimated_tokens > 0)
    .slice(0, 3);
  if (!behaviors.length) return "";

  const pieces = behaviors.map((behavior) =>
    `${behavior.label} ${formatTokens(behavior.estimated_tokens)} (~${formatMoney(behavior.estimated_cost)})`
  );
  return pieces.join(" | ");
}

function formatBehaviorLines(attribution, price) {
  const behaviors = behaviorSummary(attribution, price)
    .filter((behavior) => behavior.estimated_tokens > 0);
  if (!behaviors.length) return [];

  const lines = ["Behavior cost estimates (included in input/context):"];
  behaviors.slice(0, 8).forEach((behavior, index) => {
    const top = behavior.top_item
      ? ` Top: ${truncateMiddle(behavior.top_item.label, 90)}.`
      : "";
    lines.push(
      `${index + 1}. ${behavior.label}: ${behavior.calls} call(s), ${formatTokens(behavior.estimated_tokens)} est tokens, ${formatMoney(behavior.estimated_cost)} input-impact est.${top}`
    );
  });
  if (behaviors.length > 8) {
    lines.push(`... ${behaviors.length - 8} more behavior bucket(s) omitted.`);
  }
  return lines;
}

function behaviorTips(attribution, price) {
  return behaviorSummary(attribution, price)
    .filter((behavior) => behavior.estimated_tokens > 5_000)
    .slice(0, 2)
    .map((behavior) => behavior.advice);
}

// Pricing lookup and report formatting.
async function estimateCost(usage, model) {
  const blended =
    envNumber("CODEX_COST_LENS_PRICE_PER_MILLION_USD") ??
    envNumber("CODEX_COST_LENS_USD_PER_M") ??
    DEFAULT_PRICE_PER_MILLION;

  const input = envNumber("CODEX_COST_LENS_INPUT_USD_PER_M");
  const cached = envNumber("CODEX_COST_LENS_CACHED_INPUT_USD_PER_M");
  const output = envNumber("CODEX_COST_LENS_OUTPUT_USD_PER_M");
  const reasoning = envNumber("CODEX_COST_LENS_REASONING_OUTPUT_USD_PER_M");

  if (input === null && cached === null && output === null && reasoning === null) {
    const official = await loadOfficialPricing();
    const match = official?.cache ? findModelRate(official.cache.rates, model) : null;
    if (match) {
      const cost =
        (usage.fresh_input_tokens / 1_000_000) * match.rate.input +
        (usage.cached_input_tokens / 1_000_000) * (match.rate.cachedInput ?? match.rate.input) +
        (usage.output_tokens / 1_000_000) * match.rate.output;

      const fetchedAt = official.cache.fetched_at.slice(0, 10);
      const freshness =
        official.source === "official_live" ? "live" :
        official.source === "official_stale_cache" ? "stale cached" :
        "cached";

      return {
        cost,
        mode: "official",
        rate: match.rate,
        note: `Uses ${freshness} OpenAI ${official.cache.tier} pricing for ${match.model} from ${official.cache.source_url} (fetched ${fetchedAt}).`,
      };
    }

    const unavailable = official?.source === "official_unavailable"
      ? " OpenAI pricing fetch was unavailable."
      : official?.cache
        ? ` No OpenAI pricing row matched ${model}.`
        : "";

    return {
      cost: (usage.total_tokens / 1_000_000) * blended,
      mode: "blended",
      rate: {
        input: blended,
        cachedInput: blended,
        output: blended,
        reasoningOutput: blended,
      },
      note: `Uses local blended estimate $${blended}/1M tokens.${unavailable}`,
    };
  }

  const visibleOutput = reasoning === null ? usage.output_tokens : usage.visible_output_tokens;
  const rate = {
    input: input ?? blended,
    cachedInput: cached ?? input ?? blended,
    output: output ?? blended,
    reasoningOutput: reasoning ?? output ?? blended,
  };
  const cost =
    (usage.fresh_input_tokens / 1_000_000) * rate.input +
    (usage.cached_input_tokens / 1_000_000) * rate.cachedInput +
    (visibleOutput / 1_000_000) * rate.output +
    (usage.reasoning_output_tokens / 1_000_000) * rate.reasoningOutput;

  return {
    cost,
    mode: "component",
    rate,
    note: "Uses CODEX_COST_LENS_*_USD_PER_M environment rates.",
  };
}

function formatTokens(tokens) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 100) / 10}K`;
  return `${Math.round(tokens)}`;
}

function formatMoney(value) {
  if (value >= 100) return `$${Math.round(value).toLocaleString()}`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(4)}`;
}

function costBreakdown(usage, price) {
  const rate = price.rate || {};
  const effectiveRate = usage.total_tokens > 0
    ? (price.cost / usage.total_tokens) * 1_000_000
    : DEFAULT_PRICE_PER_MILLION;
  const inputRate = rate.input ?? effectiveRate;
  const cachedRate = rate.cachedInput ?? inputRate;
  const outputRate = rate.output ?? effectiveRate;
  const reasoningRate = rate.reasoningOutput ?? outputRate;

  const freshInputCost = (usage.fresh_input_tokens / 1_000_000) * inputRate;
  const cachedContextCost = (usage.cached_input_tokens / 1_000_000) * cachedRate;
  const visibleOutputCost = (usage.visible_output_tokens / 1_000_000) * outputRate;
  const modelReasoningCost = (usage.reasoning_output_tokens / 1_000_000) * reasoningRate;

  return {
    rates: {
      input: inputRate,
      cachedInput: cachedRate,
      output: outputRate,
      reasoningOutput: reasoningRate,
    },
    fresh_input: {
      tokens: usage.fresh_input_tokens,
      cost: freshInputCost,
    },
    cached_context: {
      tokens: usage.cached_input_tokens,
      cost: cachedContextCost,
    },
    visible_output: {
      tokens: usage.visible_output_tokens,
      cost: visibleOutputCost,
    },
    model_reasoning: {
      tokens: usage.reasoning_output_tokens,
      cost: modelReasoningCost,
    },
    total: freshInputCost + cachedContextCost + visibleOutputCost + modelReasoningCost,
  };
}

function formatCostBreakdownCompact(usage, price) {
  const cost = costBreakdown(usage, price);
  return [
    `input ${formatMoney(cost.fresh_input.cost)}`,
    `context ${formatMoney(cost.cached_context.cost)}`,
    `model ${formatMoney(cost.model_reasoning.cost)}`,
    `output ${formatMoney(cost.visible_output.cost)}`,
  ].join(" | ");
}

function formatSpendBySourceCompact(usage, price) {
  const cost = costBreakdown(usage, price);
  const sources = [
    {
      label: "old chat carried forward",
      tokens: cost.cached_context.tokens,
      cost: cost.cached_context.cost,
    },
    {
      label: "new prompt/files/tools",
      tokens: cost.fresh_input.tokens,
      cost: cost.fresh_input.cost,
    },
    {
      label: "assistant answer",
      tokens: cost.visible_output.tokens,
      cost: cost.visible_output.cost,
    },
    {
      label: "model reasoning",
      tokens: cost.model_reasoning.tokens,
      cost: cost.model_reasoning.cost,
    },
  ]
    .filter((source) => source.tokens > 0 || source.cost > 0)
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
    .slice(0, 3);

  if (!sources.length) return "";
  return sources
    .map((source) => `${source.label} ${formatMoney(source.cost)}/${formatTokens(source.tokens)}`)
    .join(" | ");
}

function userFacingDriverName(driverName) {
  const map = {
    "fresh input": "new prompt/files/tools",
    "cached input": "old chat carried forward",
    "assistant output": "assistant answer",
    "reasoning output": "model reasoning",
  };
  return map[driverName] || driverName;
}

function toolCostAttribution(attribution, price) {
  const items = attribution?.items || [];
  const outputTokens = items.reduce((sum, item) => sum + number(item.output_tokens), 0);
  const inputTokens = items.reduce((sum, item) => sum + number(item.input_tokens), 0);
  const rate = price.rate?.input ?? DEFAULT_PRICE_PER_MILLION;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    estimated_tokens: inputTokens + outputTokens,
    estimated_cost: ((inputTokens + outputTokens) / 1_000_000) * rate,
  };
}

function localAttributionCosts(parsed, attribution, price) {
  const inputCost = costBreakdown(parsed.usage, price);
  const inputTokens = Math.max(parsed.usage.input_tokens, 1);
  const blendedInputCostPerToken =
    (inputCost.fresh_input.cost + inputCost.cached_context.cost) / inputTokens;
  const prompt = parsed.promptAttribution || {};
  const tool = toolCostAttribution(attribution, price);

  return {
    user_prompt: {
      tokens: number(prompt.user_prompt_tokens),
      estimated_cost: number(prompt.user_prompt_tokens) * blendedInputCostPerToken,
    },
    skills: {
      tokens: number(prompt.skill_prompt_tokens),
      estimated_cost: number(prompt.skill_prompt_tokens) * blendedInputCostPerToken,
    },
    harness: {
      tokens: number(prompt.harness_prompt_tokens),
      estimated_cost: number(prompt.harness_prompt_tokens) * blendedInputCostPerToken,
    },
    tools: tool,
    note: "local attribution estimates are included in input/context, not separate billable line items",
  };
}

function formatLocalAttributionCompact(parsed, attribution, price) {
  const local = localAttributionCosts(parsed, attribution, price);
  const pieces = [];
  if (local.tools.estimated_tokens > 0) {
    pieces.push(`tools ${formatMoney(local.tools.estimated_cost)} est`);
  }
  if (local.skills.tokens > 0) {
    pieces.push(`skills ${formatMoney(local.skills.estimated_cost)} est`);
  }
  if (local.harness.tokens > 0) {
    pieces.push(`harness ${formatMoney(local.harness.estimated_cost)} est`);
  }
  return pieces.length ? `local ${pieces.join(", ")} incl in input/context` : "";
}

function formatCostBucketLines(usage, price) {
  const cost = costBreakdown(usage, price);
  return [
    `Fresh input: ${formatTokens(cost.fresh_input.tokens)} tokens, ${formatMoney(cost.fresh_input.cost)}.`,
    `Cached context: ${formatTokens(cost.cached_context.tokens)} tokens, ${formatMoney(cost.cached_context.cost)}.`,
    `Model reasoning output: ${formatTokens(cost.model_reasoning.tokens)} tokens, ${formatMoney(cost.model_reasoning.cost)}.`,
    `Visible output: ${formatTokens(cost.visible_output.tokens)} tokens, ${formatMoney(cost.visible_output.cost)}.`,
  ];
}

function formatLocalAttributionLines(parsed, attribution, price) {
  const local = localAttributionCosts(parsed, attribution, price);
  const lines = [];

  if (local.user_prompt.tokens > 0) {
    lines.push(`User prompt: ${formatTokens(local.user_prompt.tokens)} est tokens, ${formatMoney(local.user_prompt.estimated_cost)} blended input-cost est.`);
  }
  if (local.skills.tokens > 0) {
    lines.push(`Skills prompt footprint: ${formatTokens(local.skills.tokens)} est tokens, ${formatMoney(local.skills.estimated_cost)} blended input-cost est.`);
  }
  if (local.harness.tokens > 0) {
    lines.push(`Harness/tool schema footprint: ${formatTokens(local.harness.tokens)} est tokens, ${formatMoney(local.harness.estimated_cost)} blended input-cost est.`);
  }
  if (local.tools.estimated_tokens > 0) {
    lines.push(`Tool calls observed: ${formatTokens(local.tools.estimated_tokens)} est tokens, ${formatMoney(local.tools.estimated_cost)} input-impact est (${formatTokens(local.tools.output_tokens)} output, ${formatTokens(local.tools.input_tokens)} input).`);
  }

  if (!lines.length) {
    return [];
  }

  return [
    "Local attribution estimates (included in input/context, not separate billable line items):",
    ...lines.map((line, index) => `${index + 1}. ${line}`),
  ];
}

function formatPercent(part, total) {
  if (!total) return "0%";
  const percent = (part / total) * 100;
  if (percent >= 10) return `${Math.round(percent)}%`;
  if (percent >= 1) return `${percent.toFixed(1)}%`;
  return "<1%";
}

function expensiveSourceLines(usage, attribution = null) {
  const total = Math.max(usage.total_tokens, 1);
  const components = [
    ["cached input", usage.cached_input_tokens],
    ["fresh input", usage.fresh_input_tokens],
    ["assistant output", usage.visible_output_tokens],
    ["reasoning output", usage.reasoning_output_tokens],
  ]
    .filter(([, tokens]) => tokens > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([name, tokens]) => `${name}: ${formatTokens(tokens)} (${formatPercent(tokens, total)} of turn tokens)`);

  const topTool = attribution?.items?.find((item) => item.estimated_tokens > 0);
  if (topTool) {
    components.push(
      `tool estimate: ${truncateMiddle(topTool.label, 96)} - ${formatTokens(topTool.estimated_tokens)} est (${formatTokens(topTool.output_tokens)} output, ${formatTokens(topTool.input_tokens)} input)`
    );
  }

  return components;
}

function topDriver(usage) {
  const drivers = [
    ["fresh input", usage.fresh_input_tokens, "new prompt, files, tool results, and instructions"],
    ["cached input", usage.cached_input_tokens, "conversation context carried forward"],
    ["assistant output", usage.visible_output_tokens, "visible response text"],
    ["reasoning output", usage.reasoning_output_tokens, "reported reasoning tokens"],
  ].filter(([, tokens]) => tokens > 0);

  drivers.sort((a, b) => b[1] - a[1]);
  return drivers[0] || ["tokens", usage.total_tokens, "the Codex task"];
}

function compactTips(usage, eventCount, contextWindow, attribution = null, price = null) {
  const total = Math.max(usage.total_tokens, 1);
  const tips = [];
  const topTool = attribution?.items?.[0];

  if (usage.cached_input_tokens / total > 0.45) {
    tips.push("compact/new chat to drop old context");
  }
  for (const tip of behaviorTips(attribution, price)) {
    tips.push(tip);
  }
  if (topTool && topTool.output_tokens > 5_000) {
    tips.push(`limit ${truncateMiddle(topTool.label, 42)} output`);
  }
  if (usage.fresh_input_tokens / total > 0.25) {
    tips.push("read narrower file ranges");
  }
  if (usage.reasoning_output_tokens / total > 0.08) {
    tips.push("lower reasoning for simple checks");
  }
  if (usage.visible_output_tokens / total > 0.15) {
    tips.push("ask for concise answers");
  }
  if (eventCount >= 5) {
    tips.push("checkpoint before more tool reads");
  }
  if (contextWindow && usage.input_tokens / contextWindow > 0.65) {
    tips.push("compact soon");
  }

  return [...new Set(tips)].slice(0, 2);
}

function recommendations(usage, eventCount, contextWindow, attribution = null, promptAttribution = null, price = null) {
  const total = Math.max(usage.total_tokens, 1);
  const recs = [];
  const topTool = attribution?.items?.[0];
  const prompt = promptAttribution || {};

  if (usage.cached_input_tokens / total > 0.45) {
    recs.push("Compact or start a fresh chat before unrelated work; old conversation context is a large cached-input share.");
  }
  for (const tip of behaviorTips(attribution, price)) {
    recs.push(tip);
  }
  if (topTool && topTool.output_tokens > 5_000) {
    recs.push(`Narrow the noisiest tool output (${truncateMiddle(topTool.label, 72)}) with targeted paths, rg filters, head/tail, or smaller ranges.`);
  }
  if (usage.fresh_input_tokens / total > 0.25) {
    recs.push("Scope file reads and long command output before the next model step.");
  }
  if (usage.reasoning_output_tokens / total > 0.08) {
    recs.push("Use high reasoning for planning or diagnosis, and lower effort for simple checks.");
  }
  if (usage.visible_output_tokens / total > 0.15) {
    recs.push("Ask for concise final answers when you do not need a full walkthrough.");
  }
  if (eventCount >= 5) {
    recs.push("Add checkpoints in long workflows so new tool output is summarized before it becomes future context.");
  }
  if (contextWindow && usage.input_tokens / contextWindow > 0.65) {
    recs.push("Compact soon; active input is getting close to the model context window.");
  }
  if (number(prompt.skill_prompt_tokens) > 6_000) {
    recs.push("Load heavyweight skills only when they matter; skill instructions become prompt context.");
  }
  if (number(prompt.harness_prompt_tokens) > 12_000) {
    recs.push("For small chats, disable unused plugins/apps/tools when possible; tool schemas and harness instructions add prompt overhead.");
  }

  if (!recs.length) {
    recs.push("No single large waste pattern stood out; keep prompts and tool output scoped to the current task.");
  } else {
    recs.push("For deeper attribution, add spans around child agents, reviewers, tools, and retries.");
  }
  return [...new Set(recs)].slice(0, 3);
}

function reportMode(defaultMode = "full") {
  return String(
    process.env.CODEX_COST_LENS_REPORT ||
    process.env.CODEX_COST_LENS_HOOK_REPORT ||
    defaultMode
  ).toLowerCase();
}

function hookOutputForReport(report) {
  const desktopVisible = envBoolean("CODEX_COST_LENS_DESKTOP_VISIBLE", DEFAULT_DESKTOP_VISIBLE_HOOK_OUTPUT);
  const output = {
    continue: !desktopVisible,
    systemMessage: report,
  };

  if (desktopVisible) {
    output.stopReason = report;
  }

  return output;
}

function compactReport({ usage, price, driverName, driverTokens, parsed, attribution }) {
  const topTool = attribution.items.find((item) => item.estimated_tokens > 0);
  const tips = compactTips(usage, parsed.events.length, parsed.contextWindow, attribution, price);
  const activity = formatActivityCompact(attribution);
  const behavior = formatBehaviorCompact(attribution, price);
  const spend = formatSpendBySourceCompact(usage, price);
  const lines = [
    "Codex Cost Lens:",
    `Total: ${formatTokens(usage.total_tokens)} tokens | ${formatMoney(price.cost)} est | not a bill`,
    `Biggest source: ${userFacingDriverName(driverName)} ${formatTokens(driverTokens)} (${formatPercent(driverTokens, Math.max(usage.total_tokens, 1))})`,
  ];

  if (spend) {
    lines.push(`Spend by source: ${spend}`);
  }

  if (behavior) {
    lines.push(`Actions observed: ${behavior}`);
  }

  if (topTool) {
    lines.push(`Largest tool result: ${truncateMiddle(topTool.label, 72)} | ${formatTokens(topTool.estimated_tokens)} est tokens`);
  }

  if (activity) {
    lines.push(`Tool activity: ${activity.replace(/^activity\s+/, "")}`);
  }

  if (tips.length) {
    lines.push(`Suggestion: ${tips.join("; ")}`);
  }

  lines.push("Note: action estimates explain the Total; they are not extra charges");
  return lines.join("\n");
}

async function buildReport(payload, parsed, options = {}) {
  const usage = parsed.usage;
  const model = payload.model || parsed.model || "unknown";
  const price = await estimateCost(usage, model);
  const [driverName, driverTokens, driverDetail] = topDriver(usage);
  const attribution = loadToolAttribution(payload);
  const recs = recommendations(usage, parsed.events.length, parsed.contextWindow, attribution, parsed.promptAttribution, price);
  const attributionLines = formatToolAttribution(attribution);
  const mode = reportMode(options.defaultMode);

  if (mode === "off" || mode === "0" || mode === "false") {
    return "";
  }

  if (mode !== "full" && mode !== "verbose") {
    return compactReport({ usage, price, driverName, driverTokens, parsed, attribution });
  }

  const expensiveLines = expensiveSourceLines(usage, attribution);
  const costBucketLines = formatCostBucketLines(usage, price);
  const localAttributionLines = formatLocalAttributionLines(parsed, attribution, price);
  const behaviorLines = formatBehaviorLines(attribution, price);
  const activityLines = formatActivityLines(attribution);
  const lines = [
    `Codex Cost Lens: this task used ${formatTokens(usage.total_tokens)} tokens, estimated ${formatMoney(price.cost)}.`,
    `Breakdown: ${formatTokens(usage.fresh_input_tokens)} fresh input, ${formatTokens(usage.cached_input_tokens)} cached input, ${formatTokens(usage.visible_output_tokens)} visible output, ${formatTokens(usage.reasoning_output_tokens)} reasoning output.`,
    `Top driver: ${driverName} (${formatTokens(driverTokens)}) from ${driverDetail}.`,
    `Model: ${model}. ${price.note} This is not a billing record.`,
    "Cost buckets:",
    ...costBucketLines.map((line, index) => `${index + 1}. ${line}`),
    "Most expensive sources:",
    ...expensiveLines.map((line, index) => `${index + 1}. ${line}.`),
    ...localAttributionLines,
    ...behaviorLines,
    ...activityLines,
    ...attributionLines,
    "Optimization suggestions:",
    ...recs.map((rec, index) => `${index + 1}. ${rec}`),
  ];

  if (!parsed.foundTargetTurn) {
    lines.push("Note: target turn was not found in the transcript, so the latest token event was used.");
  }

  return lines.join("\n");
}

// Hook and manual CLI entrypoints.
async function hookMain() {
  const stdin = readStdin();
  const decodedPayload = parseJson(stdin);
  const payload = decodedPayload || {};
  lastHookPayloadForDiagnostics = payload;

  appendHookDiagnostic(payload, "entered", {
    stdin_bytes: Buffer.byteLength(stdin),
    json_parsed: Boolean(decodedPayload),
    stdin_sha256: sha256Hex(stdin).slice(0, 16),
  });

  const event = normalizedHookEvent(payload);

  if (event === "pretooluse") {
    try {
      recordToolAttribution(payload, "pre");
      appendHookDiagnostic(payload, "pre_tool_recorded", {
        attribution_path: toolAttributionPath(payload),
      });
    } catch (error) {
      appendHookDiagnostic(payload, "pre_tool_record_failed", {
        error: error.message,
      });
      // Tool profiling should never block the user's tool call.
    }
    writeHookState(payload, "completed", { phase: "pre" });
    appendHookDiagnostic(payload, "state_written", { phase: "pre" });
    return;
  }

  if (event === "posttooluse") {
    try {
      recordToolAttribution(payload, "post");
      appendHookDiagnostic(payload, "post_tool_recorded", {
        attribution_path: toolAttributionPath(payload),
      });
    } catch (error) {
      appendHookDiagnostic(payload, "post_tool_record_failed", {
        error: error.message,
      });
      // Tool profiling should never block the user's tool call.
    }
    writeHookState(payload, "completed", { phase: "post" });
    appendHookDiagnostic(payload, "state_written", { phase: "post" });
    return;
  }

  const resolvedTranscriptPath = transcriptPath(payload);
  appendHookDiagnostic(payload, "stop_parse_start", {
    target_turn_id: turnId(payload),
    resolved_transcript_path: resolvedTranscriptPath || null,
  });

  const parsed = parseTranscript(resolvedTranscriptPath, turnId(payload));
  appendHookDiagnostic(payload, "stop_parsed", {
    source: parsed.source,
    found_target_turn: parsed.foundTargetTurn,
    token_event_count: parsed.events.length,
    model: parsed.model || payload.model || null,
    context_window: parsed.contextWindow || null,
    usage: parsed.usage,
    aggregate: parsed.aggregate,
    prompt_attribution: parsed.promptAttribution,
  });

  const report = parsed.usage.total_tokens
    ? await buildReport(payload, parsed, { defaultMode: DEFAULT_HOOK_REPORT_MODE })
    : "Codex Cost Lens: no token_count event was found for this task yet.";

  if (!report) {
    writeHookState(payload, "completed", { phase: event || "unknown", report: "off" });
    appendHookDiagnostic(payload, "report_disabled", {
      phase: event || "unknown",
    });
    process.stdout.write(JSON.stringify({ continue: true }));
    appendHookDiagnostic(payload, "stdout_written", {
      continue: true,
      has_system_message: false,
    });
    return;
  }

  writeHookState(payload, "completed", {
    phase: event || "unknown",
    total_tokens: parsed.usage.total_tokens,
    report,
  });
  appendHookDiagnostic(payload, "report_ready", {
    phase: event || "unknown",
    total_tokens: parsed.usage.total_tokens,
    report_bytes: Buffer.byteLength(report),
    report_preview: truncateMiddle(report, 320),
  });
  const hookOutput = hookOutputForReport(report);
  process.stdout.write(JSON.stringify(hookOutput));
  appendHookDiagnostic(payload, "stdout_written", {
    continue: hookOutput.continue,
    has_system_message: true,
    has_stop_reason: Boolean(hookOutput.stopReason),
    system_message_bytes: Buffer.byteLength(report),
  });
}

function latestFromSqlite(dbPath) {
  const result = spawnSync("sqlite3", [
    "-json",
    dbPath,
    "select id, rollout_path, model, cwd, updated_at_ms from threads where tokens_used > 0 order by updated_at_ms desc limit 1;",
  ], { encoding: "utf8" });

  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || "sqlite3 query failed");
  }
  const rows = parseJson(result.stdout || "[]") || [];
  if (!rows.length) throw new Error("No Codex thread with token usage was found.");
  return rows[0];
}

async function cliMain(argv) {
  const dbPath = process.env.CODEX_COST_LENS_DB || path.join(os.homedir(), ".codex", "state_5.sqlite");
  const thread = latestFromSqlite(dbPath);
  const parsed = parseTranscript(thread.rollout_path, null);
  process.stdout.write(`${await buildReport({
    model: thread.model,
    transcript_path: thread.rollout_path,
  }, parsed, { defaultMode: DEFAULT_HOOK_REPORT_MODE })}\n`);
}

if (require.main === module) {
  const isHook = process.argv.includes("--hook");
  const main = isHook ? hookMain : () => cliMain(process.argv.slice(2));
  main().catch((error) => {
    if (isHook) {
      appendHookDiagnostic(lastHookPayloadForDiagnostics, "fatal_error", {
        error: error.message,
        stack: String(error.stack || "").split("\n").slice(0, 8),
      });
      writeHookState(lastHookPayloadForDiagnostics, "failed", { error: error.message });
      const report = `Codex Cost Lens: cost report failed (${error.message}).`;
      process.stdout.write(JSON.stringify(hookOutputForReport(report)));
      return;
    }
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
