// Port of the public Estelle CLI transcript transport. No hosted backend implementation.
import { open, mkdir, stat, readFile, writeFile, rename, unlink, opendir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cap, sanitize, FIELD_CAP } from './redact.mjs';
import { timelineIdentity } from './identity.mjs';
import { VERSION } from './version.mjs';
import { normalizeKimiRecord, normalizeKimiLoopEvent, kimiLoopTurnsIn } from './kimi-history.mjs';
import { noteTaskNotification, syncSubagents } from './stream-subagents.mjs';
import { noteCodexSpawn, syncCodexSubagents } from './stream-codex-subagents.mjs';

export const LIMITS = Object.freeze({
  readBytes: 8_000_000, skipBytes: 256_000_000, batchEvents: 50, batchBytes: 2_000_000,
  claudeEvents: 200, codexEvents: 1_000, codexWindows: 4, lines: 10_000,
  spoolBytes: 64 * 1024 * 1024, spoolFiles: 4096, drainFiles: 64, stateBytes: 32_000,
  messageBlocks: 100, directoryEntries: 2_000, prResultBytes: 4096,
  subagents: 40, subagentEvents: 400, subagentLines: 3_000, subagentStateBytes: 128_000,
});
const INJECTED = ['<system-reminder', '<command-', '<local-command', '<task-notification', '[SYSTEM NOTIFICATION', 'Caveat:'];
const CODEX_INJECTED = [...INJECTED, '<environment_context', '<user_instructions', '# AGENTS.md instructions', '<skill', '<turn_aborted', '<user_shell_command'];
const AGENTS = { claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex', kimi: 'kimi-code', 'kimi-code': 'kimi-code',
  grok: 'grok', cursor: 'cursor', dsh: 'deepseek-harness', 'deepseek-harness': 'deepseek-harness', opencode: 'opencode', pi: 'pi',
  hermes: 'hermes', 'qwen-code': 'qwen-code', 'gemini-cli': 'gemini-cli', antigravity: 'antigravity', openclaw: 'openclaw' };
const WAITING = 'waiting_for_review/input_required';
const string = value => typeof value === 'string' ? value : '';
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const safeSession = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const event = (event_id, kind, author, at, payload) => ({ event_id, kind, author, at, payload });
const agent = id => ({ kind: 'agent', id });
const lifecycle = (id, at, state, reason) => event(id, 'lifecycle', { kind: 'system', id: 'estelle-hook' }, at, { state, reason });
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(b => string(b.text)).filter(Boolean).join('\n') : '';
const injected = (text, prefixes) => prefixes.some(prefix => text.trimStart().startsWith(prefix));

function messageEvents(blocks, role, id, at, harness, notes, sidechain = false, child = false) {
  const out = [];
  if (blocks.length > LIMITS.messageBlocks) throw new Error('transcript message exceeds block bound; cursor retained');
  for (const [index, block] of blocks.entries()) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    const key = `${id}:${index}`;
    const text = string(block.text);
    if (['text', 'input_text', 'output_text'].includes(block.type) && text.trim()) {
      if (role === 'user' && injected(text, harness === 'codex' ? CODEX_INJECTED : INJECTED)) { noteTaskNotification(text, notes); continue; }
      if (role === 'user' && !sidechain) notes.title ??= text.trim().split('\n')[0].slice(0, 90);
      out.push(textEvent(key, role, at, harness, text, sidechain, child));
    } else if (role === 'user' && ['image', 'input_image'].includes(block.type)) {
      out.push(event(key, 'artifact', { kind: 'customer' }, at, { title: 'Image you attached', media: 'image', stored: false }));
    } else if (block.type === 'tool_result') {
      out.push(event(key, 'tool_result', agent(harness), at, { call_id: block.tool_use_id ?? null, ok: block.is_error !== true, output: cap(textOf(block.content)) }));
    } else if (role === 'assistant' && block.type === 'tool_use') {
      out.push(harness === 'cursor' ? cursorTool(block, key, at, sidechain, child) : claudeTool(block, key, at, sidechain, child, harness));
    } else if (role === 'assistant' && block.type === 'thinking' && string(block.thinking).trim()) {
      out.push(event(key, 'thinking', agent(sidechain || child ? 'subagent' : harness), at, { text: cap(block.thinking) }));
    }
    // Only public transcript text is transported; private/encrypted reasoning is never recovered.
  }
  if (role === 'user' && !sidechain && !child && out.some(item => item.kind === 'customer_message')) {
    out.push(lifecycle(`${id}:input`, at, 'running', 'input_received'));
  }
  return out;
}

/** One text block. In a subagent's transcript (every line `isSidechain`) a `user` turn is the parent's brief to it; inside the
    subagent's own timeline (`child`) its replies are the conversation, while a sidechain reply read inline is an aside. */
function textEvent(key, role, at, harness, text, sidechain, child) {
  if (role === 'user' && !sidechain) return event(key, 'customer_message', { kind: 'customer' }, at, { text: cap(text) });
  if (role === 'user') return event(key, 'agent_message', agent(harness), at, { text: cap(text), brief_to_subagent: true });
  return event(key, 'agent_message', agent(sidechain || child ? 'subagent' : harness), at,
    { text: cap(text), ...(sidechain && !child ? { subagent: true } : {}) });
}

// OpenCode names MCP tools `<server>_<tool>` (Estelle_verify); Claude Code and Pi name them `mcp__<server>__<tool>`.
const ESTELLE_TOOL = /mcp__estelle__|^estelle_/i;
function claudeTool(block, id, at, sidechain, child, harness = 'claude-code') {
  const name = string(block.name) || 'tool';
  const input = block.input ?? {};
  const who = sidechain || child ? 'subagent' : harness;
  if (child && name === 'SubagentHandback') return event(id, 'agent_message', agent(who), at, { text: cap(string(input.message)), report: true });
  if (['Write', 'Edit', 'MultiEdit'].includes(name)) {
    const edits = name === 'MultiEdit' ? input.edits ?? [] : [input];
    const diff = name === 'Write' ? string(input.content).split('\n').map(line => `+${line}`).join('\n')
      : edits.flatMap(edit => [...string(edit.old_string).split('\n').map(line => `-${line}`), ...string(edit.new_string).split('\n').map(line => `+${line}`)]).join('\n');
    return event(id, 'edit', agent(who), at, { path: string(input.file_path), diff: cap(diff), call_id: block.id ?? null });
  }
  const summary = name === 'Bash' ? `Ran ${string(input.description) || string(input.command).slice(0, 80)}` : name === 'Read' ? `Read ${string(input.file_path)}` : name;
  return event(id, 'tool_call', { kind: ESTELLE_TOOL.test(name) ? 'estelle' : 'agent', id: who }, at,
    { call_id: block.id ?? null, tool: name, summary: cap(summary), input: sanitize({ ...input, ...(input.file_path ? { path: input.file_path } : {}) }) });
}

/** Cursor tool_use blocks follow the Anthropic shape but with Cursor's names: `path` not `file_path`, `contents` on Write. */
function cursorTool(block, id, at, sidechain, child) {
  const name = string(block.name) || 'tool';
  const input = block.input ?? {};
  const who = sidechain || child ? 'subagent' : 'cursor';
  const path = string(input.path) || string(input.file_path);
  if (['Write', 'StrReplace', 'Edit'].includes(name)) {
    const diff = name === 'Write' ? string(input.contents ?? input.content).split('\n').map(line => `+${line}`).join('\n')
      : [...string(input.old_string).split('\n').map(line => `-${line}`), ...string(input.new_string).split('\n').map(line => `+${line}`)].join('\n');
    return event(id, 'edit', agent(who), at, { path, diff: cap(diff), call_id: block.id ?? null });
  }
  const summary = name === 'Shell' ? `Ran ${string(input.description) || string(input.command).slice(0, 80)}` : name === 'Read' ? `Read ${path}` : name;
  return event(id, 'tool_call', { kind: /estelle/i.test(name) ? 'estelle' : 'agent', id: who }, at,
    { call_id: block.id ?? null, tool: name, summary: cap(summary), input: sanitize({ ...input, ...(path ? { path } : {}) }) });
}

/** Claude JSONL UUIDs and Codex rollout byte offsets remain the server's replay identity. */
export function mapClaude(entry, offset, notes = {}, child = false) {
  if (!entry || !validTime(entry.timestamp) || !string(entry.uuid)) return [];
  const { timestamp: at, uuid: id } = entry;
  if (entry.type === 'system' && entry.subtype === 'turn_duration' && !child && !entry.isSidechain) {
    return [lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required')];
  }
  if (entry.type === 'attachment') return claudeAttachment(entry, notes, child);
  if (!['user', 'assistant'].includes(entry.type) || entry.isMeta || entry.isCompactSummary) return [];
  const content = entry.message?.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  // OpenCode's plugin writes its session in this same shape (adapters/opencode-mirror.mjs); notes.harness labels it.
  const sidechain = entry.isSidechain === true || notes.sidechain === true;
  const out = messageEvents(blocks, entry.type, id, at, notes.harness ?? 'claude-code', notes, sidechain, child);
  if (entry.type === 'assistant' && entry.message?.usage && out.length) {
    const usage = entry.message.usage;
    out[0].payload.usage = { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0,
      cache_read: usage.cache_read_input_tokens ?? 0, cache_write: usage.cache_creation_input_tokens ?? 0, model: entry.message.model ?? null };
  }
  return out;
}

function claudeAttachment(entry, notes, child) {
  const attachment = entry.attachment ?? {};
  if (attachment.type === 'queued_command') {
    const text = textOf(attachment.prompt).trim();
    if (!text || injected(text, INJECTED)) { noteTaskNotification(text, notes); return []; }
    notes.title ??= text.split('\n')[0].slice(0, 90);
    return [event(`${entry.uuid}:queued`, 'customer_message', { kind: 'customer' }, entry.timestamp, { text: cap(text) }),
      ...(child ? [] : [lifecycle(`${entry.uuid}:input`, entry.timestamp, 'running', 'input_received')])];
  }
  const hook = attachment.hookEvent || attachment.hookName;
  if (child || attachment.type !== 'hook_additional_context' || hook !== 'UserPromptSubmit') return [];
  const parts = typeof attachment.content === 'string' ? [attachment.content] : Array.isArray(attachment.content) ? attachment.content : [];
  const mine = parts.filter(part => typeof part === 'string' && /estelle/i.test(part));
  if (!mine.length) return [];
  return [event(`${entry.uuid}:estelle-context`, 'tool_result', { kind: 'estelle', id: 'estelle-hook' }, entry.timestamp,
    { source: 'estelle-hook', hook, output: cap(mine.join('\n\n')), parts: mine.length })];
}

// Core rollout schema, not app-server v2: openai/codex rust-v0.166.0
// protocol/src/items.rs (TurnItem) and protocol/src/protocol.rs (FileChange).
// Stateless metadata artifacts do not claim canonical commands, edits, PR links or semantic deduplication.
const PR_CANDIDATE_SOURCE = 'codex.gh_pr_create_candidate';
const NATIVE_COMPLETION_STATUSES = new Set(['completed', 'failed', 'declined']);
const nativeText = (value, limit = FIELD_CAP) => typeof value === 'string' && value.length > 0 && value.length <= limit ? value : null;

function nativeCommandMetadata(item, unavailable) {
  const argv = Array.isArray(item.command) && item.command.length > 0 && item.command.length <= LIMITS.messageBlocks
    && item.command.every(value => typeof value === 'string')
    && item.command.reduce((n, value) => n + value.length, 0) <= FIELD_CAP ? item.command : null;
  const cwd = nativeText(item.cwd);
  const recorded = Number.isInteger(item.exit_code) && item.exit_code >= -2147483648 && item.exit_code <= 2147483647;
  const exitState = recorded ? 'recorded' : item.exit_code == null ? 'unrecorded' : 'invalid';
  if (argv === null) unavailable.push('argv');
  if (cwd === null) unavailable.push('cwd');
  if (!recorded) unavailable.push('exit_code');
  return { argv, cwd, exit_code: recorded ? item.exit_code : null, exit_code_state: exitState };
}

function nativeChangesMetadata(item, unavailable) {
  const changes = item.changes;
  const paths = changes && typeof changes === 'object' && !Array.isArray(changes) ? Object.keys(changes) : null;
  if (paths === null || paths.length > LIMITS.messageBlocks) {
    unavailable.push('changes');
    return { changes: null, change_count: null };
  }
  const rows = [];
  let chars = 0;
  for (const path of paths) {
    const change = changes[path];
    const kind = change?.type;
    const move = kind === 'update' ? change.move_path : null;
    const body = kind === 'update' ? change?.unified_diff : change?.content;
    chars += path.length + (typeof move === 'string' ? move.length : 0);
    if (!path || chars > FIELD_CAP || !['add', 'delete', 'update'].includes(kind)
        || typeof body !== 'string' || (kind === 'update' && move !== null && typeof move !== 'string')) {
      unavailable.push('changes');
      return { changes: null, change_count: null };
    }
    rows.push({ path, change_type: kind, move_path: move });
  }
  return { changes: rows, change_count: rows.length };
}

function nativeCompletion(item, id, at) {
  if (!item || !['CommandExecution', 'FileChange'].includes(item.type)) return [];
  const unavailable = [];
  const nativeId = nativeText(item.id, 200);
  const status = NATIVE_COMPLETION_STATUSES.has(item.status) ? item.status : null;
  if (nativeId === null) unavailable.push('native_id');
  if (status === null) unavailable.push('status');
  const detail = item.type === 'CommandExecution' ? nativeCommandMetadata(item, unavailable) : nativeChangesMetadata(item, unavailable);
  let completion = 'unknown';
  if (unavailable.length === 0) {
    completion = status === 'completed' ? 'succeeded' : status;
    if (item.type === 'CommandExecution' && ((status === 'completed' && detail.exit_code !== 0)
        || (status === 'failed' && detail.exit_code === 0))) completion = 'inconsistent';
  }
  return [event(`${id}:0`, 'artifact', agent('codex'), at, sanitize({
    title: item.type === 'CommandExecution' ? 'Codex command completion recorded' : 'Codex file-change completion recorded',
    source: 'codex.event_msg.item_completed', schema: 'codex-rust-v0.166.0', native_type: item.type,
    native_id: nativeId, status, completion, ...detail, metadata_complete: unavailable.length === 0,
    unavailable_fields: unavailable, capture_scope: 'native completion metadata only; canonical work and PR association unverified',
    output_stored: false, diff_stored: false,
  }))];
}

// A small single-command recognizer, not a general shell interpreter. Unsupported syntax stays metadata.
function singleShellWords(text) {
  if (typeof text !== 'string' || text.length > FIELD_CAP || /[\x00-\x1f]/.test(text)) return null;
  const words = []; let part = '', quote = '', escaped = false, started = false;
  for (const ch of text) {
    if (quote === "'") { if (ch === "'") quote = ''; else part += ch; continue; }
    if (escaped) { part += ch; escaped = false; continue; }
    if (ch === '\\') { escaped = true; started = true; continue; }
    if (ch === '$' || ch === '`') return null;
    if (quote) { if (ch === quote) quote = ''; else part += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/[;&|<>(){}#]/.test(ch)) return null;
    if (ch === ' ') { if (started) words.push(part); part = ''; started = false; }
    else { part += ch; started = true; }
  }
  if (quote || escaped) return null;
  if (started) words.push(part);
  return words.length <= LIMITS.messageBlocks ? words : null;
}

function observedPrCandidate(item, id, at, repository, original) {
  if (original.payload.completion !== 'succeeded' || !repository || typeof item.aggregated_output !== 'string'
      || Buffer.byteLength(item.aggregated_output) > LIMITS.prResultBytes) return [];
  let argv = original.payload.argv;
  if (argv?.length === 3 && /(?:^|\/)(?:sh|bash|zsh)$/.test(argv[0]) && ['-c', '-lc'].includes(argv[1])) {
    argv = singleShellWords(argv[2]);
  }
  if (!argv || !/(?:^|\/)gh$/.test(argv[0]) || argv[1] !== 'pr' || argv[2] !== 'create') return [];
  const url = item.aggregated_output.trim();
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,7})$/.exec(url);
  if (!match || match[1] !== repository || match[1].includes('..') || Number(match[2]) > 10_000_000) return [];
  return [event(`${id}:pr-candidate`, 'artifact', agent('codex'), at, {
    title: 'Observed pull request target candidate', source: PR_CANDIDATE_SOURCE,
    completion_event_id: original.event_id, native_id: original.payload.native_id,
    repo: match[1], number: Number(match[2]), url,
  })];
}

export function mapCodex(record, offset, notes = {}) {
  if (!record || !validTime(record.timestamp)) return [];
  const at = record.timestamp;
  const id = `r${offset}`;
  const item = record.payload ?? record;
  if (record.type === 'event_msg') {
    if (item.type === 'item_completed') {
      noteCodexSpawn(item.item, at, notes);
      const original = nativeCompletion(item.item, id, at);
      return item.item?.type === 'CommandExecution' && original.length
        ? [...original, ...observedPrCandidate(item.item, id, at, notes.repository, original[0])] : original;
    }
    return ['task_complete', 'turn_aborted'].includes(item.type)
      ? [lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required')] : [];
  }
  if (record.type !== 'response_item' && record.payload) return [];
  if (item.type === 'message') {
    if (!['user', 'assistant'].includes(item.role)) return [];
    const blocks = typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : Array.isArray(item.content) ? item.content : [];
    return messageEvents(blocks, item.role, id, at, 'codex', notes);
  }
  if (item.type === 'agent_message') return [event(`${id}:0`, 'agent_message', agent('subagent'), at, { text: cap(textOf(item.content)), subagent: true })];
  if (item.type === 'reasoning' && textOf(item.summary).trim()) {
    return [event(`${id}:0`, 'thinking', agent('codex'), at, { text: cap(textOf(item.summary)) })];
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
    return [event(`${id}:0`, 'tool_result', agent('codex'), at, { call_id: item.call_id ?? null, ok: null,
      output: cap(textOf(item.output) || (item.output && typeof item.output === 'object' ? JSON.stringify(item.output) : '')) })];
  }
  if (!['function_call', 'custom_tool_call', 'local_shell_call'].includes(item.type)) return [];
  let input = { input: string(item.input) };
  if (item.type === 'function_call') {
    try { input = JSON.parse(string(item.arguments)); } catch { input = { arguments: string(item.arguments) }; }
  } else if (item.type === 'local_shell_call') input = item.action ?? {};
  const name = [item.namespace, item.name].filter(Boolean).join('.') || 'shell';
  if (name === 'apply_patch' || name.endsWith('.apply_patch')) {
    const patch = string(item.input);
    const path = patch.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m)?.[1] ?? '';
    return [event(`${id}:0`, 'edit', agent('codex'), at, { path, diff: cap(patch), call_id: item.call_id ?? null })];
  }
  return [event(`${id}:0`, 'tool_call', { kind: /estelle/i.test(name) ? 'estelle' : 'agent', id: 'codex' }, at,
    { call_id: item.call_id ?? null, tool: name, summary: cap(`Ran ${name}`), input: sanitize(input) })];
}

/** Current and legacy Kimi journal vocabulary, retaining original byte-offset replay IDs. */
export function mapKimi(record, offset, notes = {}) {
  record = (notes.kimiLoopTurns && normalizeKimiLoopEvent(record)) || normalizeKimiRecord(record) || record;
  if (!record || !Number.isFinite(record.time)) return [];
  if (!Number.isFinite(new Date(record.time).getTime())) return [];
  const at = new Date(record.time).toISOString();
  const id = `r${offset}`;
  if (record.type === 'turn.ended') return [lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required')];
  if (record.type !== 'context.append_message') return [];
  const message = record.message;
  if (!message || !['user', 'assistant', 'tool'].includes(message.role)) return [];
  if (message.role === 'tool') return [event(`${id}:0`, 'tool_result', agent('kimi-code'), at,
    { call_id: message.toolCallId ?? null, ok: typeof message.isError === 'boolean' ? !message.isError : null, output: cap(textOf(message.content)) })];
  const blocks = Array.isArray(message.content) ? message.content.map(block => block?.type === 'image_url' ? { type: 'input_image' } : block) : [];
  const out = messageEvents(blocks, message.role, id, at, 'kimi-code', notes);
  const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  if (calls.length > LIMITS.messageBlocks) throw new Error('Kimi tool-call record exceeds block bound; cursor retained');
  for (const [index, call] of calls.entries()) {
    if (!call || typeof call !== 'object') continue;
    const name = string(call.name) || string(call.function?.name);
    let input;
    try { input = JSON.parse(string(call.arguments ?? call.function?.arguments)); } catch { input = { arguments: string(call.arguments) }; }
    out.push(event(`${id}:tool-${index}`, 'tool_call', { kind: /estelle/i.test(name) ? 'estelle' : 'agent', id: 'kimi-code' }, at,
      { call_id: call.id ?? null, tool: name || 'tool', summary: cap(`Ran ${name || 'tool'}`), input: sanitize(input) }));
  }
  return out;
}

/** Capture time for dialects whose transcript lines carry no verified per-record timestamp. */
function observedAt(record, notes) {
  if (validTime(record?.timestamp)) return record.timestamp;
  const at = string(notes.observedAt);
  return validTime(at) ? at : null;
}

/**
 * Cursor agent-transcripts JSONL: `{"role":"user"|"assistant","message":{"content":[...]}}` lines with
 * Anthropic-shaped text/tool_use blocks (Cursor tool names: Shell, Write carries `contents`, `path` not
 * `file_path`), plus role-less control lines such as `{"type":"turn_ended","status":"success"}`.
 * Tool outputs are not recorded by the host. Confidence: inferred from third-party observations of
 * ~/.cursor/projects/<slug>/agent-transcripts/ (checked 2026-09/10), not verified against a live session.
 * Lines carry no timestamp, so events are stamped with capture time (notes.observedAt).
 */
export function mapCursor(record, offset, notes = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const at = observedAt(record, notes);
  if (!at) return [];
  const id = `c${offset}`;
  if (!['user', 'assistant'].includes(record.role)) {
    return record.role === undefined && record.type === 'turn_ended'
      ? [lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required')] : [];
  }
  const content = record.message?.content ?? record.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return messageEvents(blocks, record.role, id, at, 'cursor', notes);
}

/** ACP content is a single block; chat-history content may be a string or a block array. Depth is bounded. */
export function grokContentText(content, depth = 0) {
  if (typeof content === 'string') return content;
  if (depth >= 8 || !content || typeof content !== 'object') return '';
  if (Array.isArray(content)) return content.map(block => grokContentText(block, depth + 1)).filter(Boolean).join('\n');
  return string(content.text) || grokContentText(content.content, depth + 1);
}

/**
 * Grok Build hook `transcriptPath` JSONL. Confidence: INFERRED, not verified against a live Grok session.
 * Grok persists sessions as an ACP session-update stream (updates.jsonl) and as raw model messages
 * (chat_history.jsonl); which one transcriptPath names is unverified, so both recognized families are read
 * and everything else is skipped. ACP updates may arrive bare, under `update`, or as a session/update
 * notification (`params.update`). Message chunks are incremental: each chunk becomes one event.
 * Lines carry no verified timestamp, so events are stamped with capture time (notes.observedAt).
 */
export function mapGrok(record, offset, notes = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const at = observedAt(record, notes);
  if (!at) return [];
  const id = `g${offset}`;
  const update = record.params?.update ?? record.update ?? (typeof record.sessionUpdate === 'string' ? record : null);
  if (update && typeof update === 'object') {
    const kind = string(update.sessionUpdate);
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      const text = grokContentText(update.content);
      if (!text.trim() || (kind === 'user_message_chunk' && injected(text, INJECTED))) return [];
      if (kind === 'user_message_chunk') notes.title ??= text.trim().split('\n')[0].slice(0, 90);
      return [event(id, kind === 'user_message_chunk' ? 'customer_message' : 'agent_message',
        kind === 'user_message_chunk' ? { kind: 'customer' } : agent('grok'), at, { text: cap(text) })];
    }
    if (kind === 'agent_thought_chunk') {
      const text = grokContentText(update.content);
      return text.trim() ? [event(id, 'thinking', agent('grok'), at, { text: cap(text) })] : [];
    }
    if (kind === 'tool_call') {
      const name = string(update.title) || 'tool';
      const input = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
      return [event(id, 'tool_call', { kind: /estelle/i.test(name) ? 'estelle' : 'agent', id: 'grok' }, at,
        { call_id: string(update.toolCallId) || null, tool: name, summary: cap(name), input: sanitize(input) })];
    }
    if (kind === 'tool_call_update') {
      const status = string(update.status);
      return [event(id, 'tool_result', agent('grok'), at, { call_id: string(update.toolCallId) || null,
        ok: status === 'completed' ? true : status === 'failed' ? false : null, output: cap(grokContentText(update.content)) })];
    }
    return [];
  }
  if (record.role === 'tool') {
    return [event(id, 'tool_result', agent('grok'), at,
      { call_id: string(record.tool_call_id) || null, ok: null, output: cap(grokContentText(record.content)) })];
  }
  if (!['user', 'assistant'].includes(record.role)) return [];
  const content = record.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const out = messageEvents(blocks, record.role, id, at, 'grok', notes);
  const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
  if (calls.length > LIMITS.messageBlocks) throw new Error('Grok tool-call record exceeds block bound; cursor retained');
  for (const [index, call] of calls.entries()) {
    if (!call || typeof call !== 'object') continue;
    const name = string(call.name) || string(call.function?.name);
    let input;
    try { input = JSON.parse(string(call.arguments ?? call.function?.arguments)); } catch { input = { arguments: string(call.arguments ?? call.function?.arguments) }; }
    out.push(event(`${id}:tool-${index}`, 'tool_call', { kind: /estelle/i.test(name) ? 'estelle' : 'agent', id: 'grok' }, at,
      { call_id: string(call.id) || null, tool: name || 'tool', summary: cap(`Ran ${name || 'tool'}`), input: sanitize(input) }));
  }
  return out;
}

const DSH_AGENT = 'deepseek-harness';
const dshAt = time => Number.isSafeInteger(time) && time > 0 ? new Date(time).toISOString() : null;
const dshInput = raw => { try { return JSON.parse(string(raw)); } catch { return { arguments: string(raw) }; } };

function dshToolCall(data, id, at) {
  const name = string(data.name) || 'tool';
  const input = dshInput(data.arguments);
  const path = string(input.file_path);
  const call = string(data.callId) || null;
  if (name === 'write') return event(id, 'edit', agent(DSH_AGENT), at, { path, diff: cap(string(input.content).split('\n').map(line => `+${line}`).join('\n')), call_id: call });
  if (name === 'edit') {
    const lines = (value, mark) => string(value).split('\n').map(line => `${mark}${line}`);
    return event(id, 'edit', agent(DSH_AGENT), at, { path, diff: cap([...lines(input.old_string, '-'), ...lines(input.new_string, '+')].join('\n')), call_id: call });
  }
  const summary = name === 'bash' ? `Ran ${string(input.command).slice(0, 80)}` : name === 'read' ? `Read ${path}` : name;
  return event(id, 'tool_call', { kind: /mcp__estelle__/i.test(name) ? 'estelle' : 'agent', id: DSH_AGENT }, at,
    { call_id: call, tool: name, summary: cap(summary), input: sanitize({ ...input, ...(path ? { path } : {}) }) });
}

/**
 * The JSONL adapters/dsh-plugin.mjs writes: dsh's own canonical events, read from a real session log (format v4).
 * Every line has a type, a sequence number and a millisecond time. dsh sends its runtime context and skill catalog
 * as user-role messages too, so source.kind is what tells the person from the host.
 */
export function mapDsh(record, offset, notes = {}) {
  const at = dshAt(record?.time);
  const data = record?.data;
  if (!at || !data || typeof data !== 'object') return [];
  const id = `d${offset}`;
  if (record.type === 'user/message') {
    if (data.source?.kind !== 'user') return [];
    const blocks = Array.isArray(data.content) ? data.content : [];
    return messageEvents(blocks, 'user', id, at, DSH_AGENT, notes);
  }
  if (record.type === 'assistant/message') {
    const blocks = Array.isArray(data.message?.content) ? data.message.content : [];
    return messageEvents(blocks, 'assistant', id, at, DSH_AGENT, notes);
  }
  if (record.type === 'tool/call') return [dshToolCall(data, id, at)];
  if (record.type === 'tool/result') {
    const message = data.message ?? {};
    return [event(id, 'tool_result', agent(DSH_AGENT), at, { call_id: string(message.toolCallId) || null,
      ok: message.isError === true ? false : null, output: cap(textOf(message.content)) })];
  }
  if (record.type === 'turn/end') {
    return data.reason?.kind === 'completed' ? [lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required')] : [];
  }
  return [];
}

const PI_AGENT = 'pi';
/** Pi's own session file (docs/session-format.md, version 3): `message` entries carrying an AgentMessage. Extension
 *  messages (role `custom`, Estelle's own injected context among them) and system prompt records are not conversation. */
export function mapPi(entry, offset, notes = {}) {
  if (!entry || entry.type !== 'message' || !validTime(entry.timestamp) || !string(entry.id)) return [];
  const { timestamp: at, id } = entry;
  const message = entry.message;
  if (!message || typeof message !== 'object') return [];
  if (message.role === 'user') {
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    return messageEvents(blocks, 'user', id, at, PI_AGENT, notes);
  }
  if (message.role === 'toolResult') {
    return messageEvents([{ type: 'tool_result', tool_use_id: string(message.toolCallId) || null,
      is_error: message.isError === true, content: Array.isArray(message.content) ? message.content : [] }], 'tool', id, at, PI_AGENT, notes);
  }
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
  const blocks = message.content.map(block => block?.type === 'toolCall'
    ? { type: 'tool_use', id: block.id, name: block.name, input: block.arguments ?? {} } : block);
  const out = messageEvents(blocks, 'assistant', id, at, PI_AGENT, notes);
  if (message.usage && out.length) out[0].payload.usage = { input: message.usage.input ?? 0, output: message.usage.output ?? 0,
    cache_read: message.usage.cacheRead ?? 0, cache_write: message.usage.cacheWrite ?? 0, model: string(message.model) || null };
  // A reply that stopped without asking for a tool is the end of the turn: Pi waits for its person.
  if (message.stopReason === 'stop') out.push(lifecycle(`${id}:turn-end`, at, 'waiting_for_review', 'input_required'));
  return out;
}

const ANTIGRAVITY_AGENT = 'antigravity';
/** Antigravity's per-conversation transcript (`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`,
 *  `transcript_full.jsonl` beside it untruncated). One step per line: `{step_index, source, type, status, created_at?, content?,
 *  tool_calls?}`. The layout is read from a third-party write-up, not a real recording, so `current_format_verified` is false.
 *  `source` USER_EXPLICIT is the person; MODEL `PLANNER_RESPONSE` is a reply with tool calls; other MODEL steps are tool output. */
export function mapAntigravity(step, offset, notes = {}) {
  if (!step || typeof step !== 'object' || Array.isArray(step) || !Number.isSafeInteger(step.step_index)) return [];
  const at = validTime(step.created_at) ? step.created_at : validTime(notes.observedAt) ? notes.observedAt : null;
  if (!at) return [];
  const id = `ag${step.step_index}`;
  const content = string(step.content);
  if (step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT') {
    return messageEvents(content.trim() ? [{ type: 'text', text: content }] : [], 'user', id, at, ANTIGRAVITY_AGENT, notes);
  }
  if (step.source !== 'MODEL') return [];
  if (step.type !== 'PLANNER_RESPONSE') {
    return step.status === 'DONE' && content.trim()
      ? [event(id, 'tool_result', agent(ANTIGRAVITY_AGENT), at, { call_id: null, ok: true, output: cap(content) })] : [];
  }
  const calls = Array.isArray(step.tool_calls) ? step.tool_calls.slice(0, LIMITS.messageBlocks) : [];
  const blocks = [...(content.trim() ? [{ type: 'text', text: content }] : []),
    ...calls.filter(call => call && typeof call === 'object').map(call => ({ type: 'tool_use', id: null, name: string(call.name),
      input: call.args && typeof call.args === 'object' ? call.args : {} }))];
  return messageEvents(blocks, 'assistant', id, at, ANTIGRAVITY_AGENT, notes);
}

const QWEN_AGENT = 'qwen-code';
// Hook context Qwen Code appends to the person's prompt as its own part, e.g. `<qwen:user-prompt-submit-context>`.
export const QWEN_INJECTED = ['<qwen:', ...INJECTED];
/** Qwen Code's own chat recording (`~/.qwen/projects/<cwd>/chats/<session>.jsonl`, read from a real 0.28.0 session): one
 *  record per line with `type` `user` | `assistant` | `tool_result` | `system` and a Gemini-style `message.parts`. Only the
 *  person's own prompts (`provenance: real_user`) are user turns; `system` records (telemetry, memory catalogs) are not. */
export function mapQwen(entry, offset, notes = {}) {
  if (!entry || !validTime(entry.timestamp) || !string(entry.uuid)) return [];
  const { timestamp: at, uuid: id } = entry;
  const parts = Array.isArray(entry.message?.parts) ? entry.message.parts.slice(0, LIMITS.messageBlocks) : [];
  if (entry.type === 'user') {
    if (entry.provenance && entry.provenance !== 'real_user') return [];
    return messageEvents(parts.filter(part => typeof part?.text === 'string' && !injected(part.text, QWEN_INJECTED))
      .map(part => ({ type: 'text', text: part.text })),
      'user', id, at, QWEN_AGENT, notes);
  }
  if (entry.type === 'tool_result') {
    const failed = entry.toolCallResult?.status && entry.toolCallResult.status !== 'success';
    return messageEvents(parts.filter(part => part?.functionResponse).map(({ functionResponse: done }) => ({ type: 'tool_result',
      tool_use_id: string(done.id) || null, is_error: Boolean(failed || done.response?.error),
      content: string(done.response?.output) || string(done.response?.error) })), 'tool', id, at, QWEN_AGENT, notes);
  }
  if (entry.type !== 'assistant') return [];
  const blocks = parts.map(part => part?.functionCall
    ? { type: 'tool_use', id: part.functionCall.id, name: part.functionCall.name, input: part.functionCall.args ?? {} }
    : typeof part?.text === 'string' ? (part.thought === true ? { type: 'thinking', thinking: part.text } : { type: 'text', text: part.text })
      : null).filter(Boolean);
  const out = messageEvents(blocks, 'assistant', id, at, QWEN_AGENT, notes);
  const usage = entry.usageMetadata;
  if (usage && out.length) out[0].payload.usage = { input: usage.promptTokenCount ?? 0, output: usage.candidatesTokenCount ?? 0,
    cache_read: usage.cachedContentTokenCount ?? 0, cache_write: 0, model: string(entry.model) || null };
  return out;
}

const GEMINI_AGENT = 'gemini-cli';
const HOOK_CONTEXT = /<hook_context>[\s\S]*?<\/hook_context>/g;
// Gemini CLI's own context messages: its session context and what a hook's `additionalContext` becomes.
export const GEMINI_INJECTED = ['<session_context', '<hook_context>', ...INJECTED];
/** A Gemini CLI message's text parts. `content` is a string or Gemini parts; a hook's context is wrapped in `<hook_context>` and is not the person's words. */
export function geminiParts(content) {
  const parts = typeof content === 'string' ? [{ text: content }] : Array.isArray(content) ? content.slice(0, LIMITS.messageBlocks) : [];
  return parts.filter(part => typeof part?.text === 'string').map(part => ({ ...part, text: part.text.replace(HOOK_CONTEXT, '').trim() }))
    .filter(part => part.text && !GEMINI_INJECTED.some(prefix => part.text.startsWith(prefix)));
}
/** Gemini CLI's chat recording (`~/.gemini/tmp/<project>/chats/session-<time>-<id>.jsonl`, written by ChatRecordingService in
 *  @google/gemini-cli 0.71.1): a metadata line, then one line per message record `{id, timestamp, type, content, ...}` with `type`
 *  `user` | `gemini` | `info` | `error` | `warning`, and `{$set}` metadata updates. A message is appended again whenever it changes
 *  (its tool calls finishing, its token counts), so the same id repeats; every event key is derived from the id, which the server
 *  replays idempotently. A `gemini` message carries its tool calls with their results in `toolCalls`. */
export function mapGemini(entry, offset, notes = {}) {
  if (!entry || !validTime(entry.timestamp) || !string(entry.id)) return [];
  const { timestamp: at, id } = entry;
  if (entry.type === 'user') {
    return messageEvents(geminiParts(entry.content).map(({ text }) => ({ type: 'text', text })), 'user', id, at, GEMINI_AGENT, notes);
  }
  if (entry.type !== 'gemini') return [];
  const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls.slice(0, LIMITS.messageBlocks).filter(call => string(call?.id) && string(call?.name)) : [];
  const thoughts = Array.isArray(entry.thoughts) ? entry.thoughts.filter(item => string(item?.description).trim()) : [];
  const blocks = [...thoughts.map(item => ({ type: 'thinking', thinking: `${string(item.subject)} ${item.description}`.trim() })),
    ...geminiParts(entry.content).map(({ text }) => ({ type: 'text', text })),
    ...calls.map(call => ({ type: 'tool_use', id: call.id, name: GEMINI_TOOLS[call.name] ?? call.name, input: toolInput(call) }))];
  const out = messageEvents(blocks, 'assistant', id, at, GEMINI_AGENT, notes);
  for (const call of calls.filter(item => ['success', 'error', 'cancelled'].includes(item.status))) {
    const result = (Array.isArray(call.result) ? call.result : []).map(part => part?.functionResponse?.response).find(Boolean) ?? {};
    out.push(...messageEvents([{ type: 'tool_result', tool_use_id: call.id, is_error: call.status !== 'success',
      content: string(result.output) || string(result.error) || string(call.resultDisplay) }], 'tool', `${call.id}`, call.timestamp && validTime(call.timestamp) ? call.timestamp : at, GEMINI_AGENT, notes));
  }
  const tokens = entry.tokens;
  if (tokens && out.length) out[0].payload.usage = { input: tokens.input ?? 0, output: tokens.output ?? 0, cache_read: tokens.cached ?? 0,
    cache_write: 0, model: string(entry.model) || null };
  return out;
}
// Gemini CLI's file tools, under the names the shared edit rendering knows.
const GEMINI_TOOLS = Object.freeze({ write_file: 'Write', replace: 'Edit' });
const toolInput = call => (call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {});

export async function readJson(path, fallback, max = LIMITS.stateBytes) {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Error('state file exceeds bound');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > info.size) throw new Error('state file exceeds bound');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('stream state is unreadable or invalid', { cause: error });
  } finally { await handle?.close(); }
}

export async function saveJson(path, value) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function listBounded(dir, bound) {
  const files = [];
  let entries = 0;
  try {
    for await (const entry of await opendir(dir)) {
      if (++entries > bound + 1) throw new Error('stream directory entry bound reached');
      if (entry.isFile() && entry.name.endsWith('.json')) files.push(join(dir, entry.name));
      if (files.length > bound) throw new Error('spool file bound reached');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return files.sort();
}

export function retryable(error) {
  return !Number.isInteger(error.status) || error.status >= 500 || [401, 403, 408, 429].includes(error.status);
}

function associationPartial(response, events) {
  if (!events.some(e => e.payload?.source === PR_CANDIDATE_SOURCE)) return false;
  const row = response?.captured_pr;
  return !(row?.state === 'linked' && row.linked === 1 && row.deferred === 0 && row.unconfirmed === 0);
}

export async function sendBatch(request, session, events, host) {
  let pending = events;
  let dropped = 0;
  const bound = events.length + 1;
  for (let attempt = 0; attempt < bound; attempt++) {
    if (!pending.length) return { dropped };
    try {
      const response = await request('/session/events', { session_id: session, plugin_version: VERSION, ...(host ? { host } : {}), events: pending });
      return { dropped, association_partial: associationPartial(response, pending) };
    }
    catch (error) {
      const index = error.status === 400 ? /^event (\d+):/.exec(string(error.message))?.[1] : undefined;
      if (index === undefined || Number(index) >= pending.length) throw error;
      pending = pending.filter((_, i) => i !== Number(index));
      dropped++;
    }
  }
  throw new Error('event isolation exhausted its bound');
}

async function spoolBatch(dir, session, events, host) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const record = { session_id: session, ...(host ? { host } : {}), events };
  const body = JSON.stringify(record);
  const hash = createHash('sha256').update(body).digest('hex');
  const path = join(dir, `${hash}.json`);
  try { await stat(path); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const files = await listBounded(dir, LIMITS.spoolFiles);
  let bytes = Buffer.byteLength(body);
  for (const file of files) bytes += (await stat(file)).size;
  if (files.length >= LIMITS.spoolFiles || bytes > LIMITS.spoolBytes) throw new Error('stream spool is full; transcript cursor retained');
  await saveJson(path, record);
}

async function drainSpool(dir, request) {
  let replayed = 0;
  let associationIncomplete = false;
  const files = (await listBounded(dir, LIMITS.spoolFiles)).slice(0, LIMITS.drainFiles);
  for (const file of files) {
    const record = await readJson(file, null, LIMITS.batchBytes + 2048);
    if (!record || !Array.isArray(record.events) || !string(record.session_id)) throw new Error('invalid stream spool record');
    try {
      const result = await sendBatch(request, record.session_id, record.events, typeof record.host === 'string' ? record.host : undefined);
      associationIncomplete ||= result.association_partial === true;
      await unlink(file);
      replayed += record.events.length;
    } catch (error) { if (retryable(error)) break; }
  }
  return { replayed, ...(associationIncomplete ? { association_partial: true } : {}) };
}

export async function readWindow(file, offset) {
  const handle = await open(file, 'r');
  try {
    const length = (await handle.stat()).size;
    const start = offset > length ? 0 : offset;
    const buffer = Buffer.alloc(Math.min(LIMITS.readBytes, length - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
    const oversized = end === 0 && bytesRead === LIMITS.readBytes;
    const skipTo = oversized ? await endOfLongLine(handle, start + bytesRead, length) : null;
    return { buffer: buffer.subarray(0, end), start, length, incomplete: start + end < length, oversized, skipTo };
  } finally { await handle.close(); }
}

async function endOfLongLine(handle, from, length) {
  const chunk = Buffer.alloc(1_048_576);
  const max = Math.min(length, from + LIMITS.skipBytes);
  const windows = Math.ceil((max - from) / chunk.length);
  let at = from;
  for (let pass = 0; pass < windows; pass++) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, max - at), at);
    if (!bytesRead) break;
    const newline = chunk.subarray(0, bytesRead).indexOf(10);
    if (newline >= 0) return at + newline + 1;
    at += bytesRead;
  }
  return null; // Never advance into a line or past a bound that did not find its newline.
}

function collectWindow(window, host, notes, remaining, child = false) {
  const events = [];
  let used = 0;
  let invalid = 0;
  let lines = 0;
  const mapper = host === 'codex' ? mapCodex : host === 'kimi-code' ? mapKimi
    : host === 'grok' ? mapGrok : host === 'cursor' ? mapCursor : host === DSH_AGENT ? mapDsh : host === PI_AGENT ? mapPi
    : host === QWEN_AGENT ? mapQwen : host === GEMINI_AGENT ? mapGemini : host === ANTIGRAVITY_AGENT ? mapAntigravity : mapClaude;
  const buffer = window.buffer;
  for (let from = 0; from < buffer.length && lines < LIMITS.lines; lines++) {
    const end = buffer.indexOf(10, from) + 1;
    if (!end) break;
    let parsed;
    try { parsed = JSON.parse(buffer.subarray(from, end).toString('utf8')); } catch { invalid++; }
    const mapped = parsed ? mapper(parsed, window.start + from, notes, child) : [];
    if (events.length + mapped.length > remaining) break;
    events.push(...mapped);
    used = end;
    from = end;
    if (events.length >= remaining) break;
  }
  return { events, offset: window.start + used, invalid };
}

function collapse(events, last) {
  const kept = [];
  for (const item of events) {
    if (item.kind === 'lifecycle') {
      const key = `${item.payload.state}/${item.payload.reason}`;
      if (key === WAITING && last === WAITING) continue;
      last = key;
    }
    kept.push(item);
  }
  return { events: kept, last };
}

export function eventBatches(events) {
  const batches = [];
  let batch = [];
  let size = 0;
  for (const item of events) {
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (bytes > LIMITS.batchBytes) throw new Error('one stream event exceeds wire bound; cursor retained');
    if (batch.length && (batch.length >= LIMITS.batchEvents || size + bytes > LIMITS.batchBytes - 512)) {
      batches.push(batch); batch = []; size = 0;
    }
    batch.push(item); size += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** An OpenCode child session the plugin linked to the task call that created it (adapters/opencode-plugin.mjs), or null:
    an unlinked child is captured as its own session, as before. */
function openCodeSubagent(payload, host) {
  const call = payload.parent_call_id;
  if (!safeSession(payload.root_session_id) || typeof call !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(call)) return null;
  const parent = timelineIdentity(host, payload.root_session_id);
  return { parent, call, timeline: `${parent}/agent-${call}`, title: string(payload.subagent_title).trim().slice(0, 90) };
}

/** The hook's lifecycle word for this boundary. A subagent's turn end is its end, and its next prompt an explicit reopen. */
function boundaryEvents({ hook, timeline, offset, last, started, incomplete, sub, ended }) {
  if (started && hook === 'UserPromptSubmit') {
    if (sub) return ended ? { events: [lifecycle(`${timeline}:resumed:${offset}`, new Date().toISOString(), 'running', 'resumed')], ended: false } : { events: [], ended };
    const at = new Date(Math.max(Date.now(), validTime(last) ? Date.parse(last) : 0)).toISOString();
    return { events: [lifecycle(`${timeline}:prompt:${offset}`, at, 'running', 'input_received')], ended };
  }
  // A linked subagent's own SubagentStop (OpenCode: its session went idle) ends it like its Stop; any other SubagentStop is not a stop of this timeline.
  if (incomplete || !last || !(['Stop', 'SessionEnd'].includes(hook) || (sub && hook === 'SubagentStop'))) return { events: [], ended };
  if (sub) return ended ? { events: [], ended } : { events: [lifecycle(`${timeline}:end:${offset}`, last, 'ended', 'completed')], ended: true };
  const end = hook === 'SessionEnd';
  return { events: [lifecycle(`${timeline}:${end ? 'end' : 'stop'}:${offset}`, last, end ? 'ended' : 'waiting_for_review', end ? 'completed' : 'input_required')], ended };
}

/** request(path, body) must reject HTTP failures with {status,message}. No credentials are persisted here. */
export async function streamSession({ payload, host, repo, stateDir, request, now = Date.now() }) {
  const harness = AGENTS[host];
  if (!harness) return { sent: 0, unsupported: true, reason: 'transcript dialect is not verified for this host' };
  const session = payload.session_id;
  if (!safeSession(session)) throw new Error('invalid host session identity');
  if (typeof request !== 'function' || typeof stateDir !== 'string') throw new TypeError('stream request and state directory required');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const spoolDir = join(stateDir, 'spool');
  const replay = await drainSpool(spoolDir, request);
  const { replayed } = replay;
  if (!string(payload.transcript_path)) return { sent: 0, ...replay, incomplete: true, reason: 'host did not supply a transcript path' };
  const transcript = resolve(payload.transcript_path);
  const statePath = join(stateDir, `${harness}-${session}.stream.json`);
  const state = await readJson(statePath, { offset: 0, started: false, last_lifecycle: null });
  if (!Number.isSafeInteger(state.offset) || state.offset < 0) throw new Error('invalid transcript cursor');
  const sub = harness === 'opencode' ? openCodeSubagent(payload, host) : null;
  const timeline = sub ? sub.timeline : timelineIdentity(host, session);
  // A linked OpenCode child is its own timeline under the root, as a Claude Code subagent is; its user turn is the brief.
  const notes = { repository: repo, ...(sub ? { sidechain: true } : {}) };
  // Grok and Cursor transcript lines carry no verified timestamps; capture time stamps their events.
  if (harness === 'grok' || harness === 'cursor' || harness === ANTIGRAVITY_AGENT) notes.observedAt = new Date().toISOString();
  if (['opencode', 'hermes', 'openclaw'].includes(harness)) notes.harness = harness;
  // Kimi 2.6.0 records assistant and tool turns only as loop events; the first window that shows either vocabulary decides.
  if (harness === 'kimi-code' && typeof state.kimi_loop_turns === 'boolean') notes.kimiLoopTurns = state.kimi_loop_turns;
  let events = [];
  let offset = state.offset;
  let invalid = 0;
  let skipped = 0;
  let incomplete = false;
  const windows = harness === 'codex' ? LIMITS.codexWindows : 1;
  const budget = harness === 'codex' ? LIMITS.codexEvents : LIMITS.claudeEvents;
  for (let pass = 0; pass < windows && events.length < budget; pass++) {
    const window = await readWindow(transcript, offset);
    if (window.oversized) {
      if (window.skipTo === null) return { sent: 0, ...replay, incomplete: true, reason: 'unterminated transcript line exceeds read bound; cursor retained' };
      offset = window.skipTo; skipped++; incomplete = offset < window.length;
      continue;
    }
    if (harness === 'kimi-code' && notes.kimiLoopTurns === undefined) notes.kimiLoopTurns = kimiLoopTurnsIn(window.buffer);
    const collected = collectWindow(window, harness, notes, budget - events.length, Boolean(sub));
    events.push(...collected.events); invalid += collected.invalid;
    incomplete = collected.offset < window.length;
    if (collected.offset === offset) break;
    offset = collected.offset;
    if (!incomplete) break;
  }
  const first = events[0]?.at;
  const started = state.started || Boolean(first);
  if (!state.started && first) events.unshift(event(`${timeline}:started`, 'lifecycle', { kind: 'system', id: 'estelle-hook' }, first,
    { state: 'running', reason: 'started', title: cap(sub?.title || notes.title || `${harness} session`), repo, origin: harness,
      ...(sub ? { harness: 'subagent', parent: sub.parent, call_id: sub.call } : { harness }) }));
  // Do not announce a turn end ahead of still-unread transcript events.
  const last = events.at(-1)?.at ?? state.last_at;
  const boundary = boundaryEvents({ hook: payload.hook_event_name, timeline, offset, last, started, incomplete, sub, ended: state.ended === true });
  events.push(...boundary.events);
  const collapsed = collapse(events, state.last_lifecycle);
  const batches = eventBatches(collapsed.events.map(item => sanitize(item)));
  let sent = 0;
  let dropped = 0;
  let associationIncomplete = replay.association_partial === true;
  for (const [index, batch] of batches.entries()) {
    try {
      const result = await sendBatch(request, timeline, batch, host);
      dropped += result.dropped; sent += batch.length - result.dropped;
      associationIncomplete ||= result.association_partial === true;
    }
    catch (error) {
      if (retryable(error)) {
        for (const remaining of batches.slice(index)) await spoolBatch(spoolDir, timeline, remaining, host);
      }
      // Spooling preserves the failed batch across transcript deletion; only server ACK advances cursor.
      await saveJson(statePath, { ...state, last_error: 'stream upload pending', invalid_lines: invalid });
      return { sent, dropped, replayed, ...(associationIncomplete ? { association_partial: true } : {}),
        pending: true, incomplete: true, error: 'stream upload pending; cursor retained' };
    }
  }
  await saveJson(statePath, { ...(typeof notes.kimiLoopTurns === 'boolean' ? { kimi_loop_turns: notes.kimiLoopTurns } : {}), offset, started, last_at: events.at(-1)?.at ?? last, last_lifecycle: collapsed.last, invalid_lines: invalid, skipped_lines: skipped, last_error: null,
    ...(boundary.ended ? { ended: true } : {}) });
  // Each subagent is its own timeline, `<parent>/agent-<spawning call id>`; OpenCode reuses this dialect but has no such directory.
  const subagents = harness === 'claude-code'
    ? await syncSubagents({ transcript, parent: timeline, repo, stateDir, request, notified: notes.notified ?? [],
        stopped: payload.hook_event_name === 'SubagentStop' ? string(payload.agent_id).trim() : '', now })
    : harness === 'codex'
      ? await syncCodexSubagents({ transcript, session, parent: timeline, repo, stateDir, request, spawns: notes.spawns ?? [], now }) : null;
  return { sent, dropped, replayed, ...(subagents ? { subagents } : {}), ...(associationIncomplete ? { association_partial: true } : {}), backlog: incomplete, incomplete: incomplete || harness === 'kimi-code', invalid_lines: invalid, skipped_lines: skipped, offset, session_id: timeline,
    ...(harness === 'kimi-code' ? { transcript_format: 'kimi-wire', current_format_verified: true,
      capture_scope: 'main-agent journal; stream includes recorded branch history' } : {}),
    ...(harness === DSH_AGENT ? { transcript_format: 'dsh-session-events', current_format_verified: true,
      capture_scope: 'root agent; subagent sessions are not captured' } : {}),
    ...(harness === 'grok' ? { transcript_format: 'grok-jsonl-inferred', current_format_verified: false,
      event_times: 'capture-time', capture_scope: 'hook transcriptPath JSONL; ACP update and chat-history lines recognized, other lines skipped' } : {}),
    ...(harness === 'cursor' ? { transcript_format: 'cursor-jsonl-inferred', current_format_verified: false,
      event_times: 'capture-time', capture_scope: 'hook transcript_path JSONL; tool outputs are not recorded by the host' } : {}),
    ...(harness === 'opencode' ? { transcript_format: 'opencode-plugin-mirror', current_format_verified: true,
      capture_scope: 'messages the plugin read from OpenCode after each turn; a subagent session linked to the task call that created it is captured under its root, an unlinked one as its own session' } : {}),
    ...(harness === PI_AGENT ? { transcript_format: 'pi-session-v3', current_format_verified: true,
      capture_scope: "Pi's own session file, every branch in file order; extension messages are skipped" } : {}),
    ...(harness === 'hermes' ? { transcript_format: 'hermes-plugin-mirror', current_format_verified: true, event_times: 'capture-time',
      capture_scope: "the turn's messages the plugin read from Hermes's post_llm_call hook; subagent sessions are not linked to their parent" } : {}),
    ...(harness === GEMINI_AGENT ? { transcript_format: 'gemini-chat-recording', current_format_verified: true,
      capture_scope: "Gemini CLI's own chat recording; the person's prompts, replies, thoughts, tool calls and results; subagent sessions (chats/<parent>/) are not captured" } : {}),
    ...(harness === ANTIGRAVITY_AGENT ? { transcript_format: 'antigravity-transcript-jsonl-inferred', current_format_verified: false,
      capture_scope: "hook transcriptPath (brain/<conversation>/.system_generated/logs/transcript.jsonl): the person's prompts, planner replies, tool calls and step outputs; the layout is from third-party observation, not a recording" } : {}),
    ...(harness === 'openclaw' ? { transcript_format: 'openclaw-plugin-mirror', current_format_verified: false, event_times: 'capture-time',
      capture_scope: "the turn's messages the plugin read from OpenClaw's agent_end hook (message shape inferred from the docs, not yet seen live); subagents are not linked to their parent" } : {}),
    ...(harness === QWEN_AGENT ? { transcript_format: 'qwen-chat-recording', current_format_verified: true,
      capture_scope: "Qwen Code's own chat recording; the person's prompts, replies, tool calls and results; system records are skipped" } : {}) };
}
