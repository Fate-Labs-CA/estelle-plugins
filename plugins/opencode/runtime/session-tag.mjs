// Estelle Insights: name each of this session's Estelle tool calls with its verified identity, so the server counts the
// model cost those calls cause under this session (estelle serve/mcp/caller_session.py, serve/session_cost.py).
//
// SessionStart: the server's identity answer carries `session_token` as its own field (estelle api_session_mail._identity).
// It is kept in this plugin's state directory, 0600 in a 0700 directory (io.writeJson), keyed by a hash of the session.
// PreToolUse: for an Estelle MCP tool, the hook answers `hookSpecificOutput.updatedInput` = the tool's input plus
// `caller_session_id` and `caller_session_token`, and no permission answer of any kind, so the host's own permission flow
// is unchanged. The server lifts both fields out before the tool, its schema guard or any log reads them.
//
// ⚠️ Why the model is not asked to send them: measured on Claude Code 2.1.316, a sentence in the session-start context
// got them sent on 0 of 14 calls (Haiku, Sonnet); this hook got 10 of 10.
// ⚠️ Safe ordering: an older server returns no `session_token` field, so nothing is kept and nothing is added. An older
// server would refuse the two fields as unknown on a declared tool, so the field's presence is the go-ahead.
// ⚠️ Claude Code only (TAG_HOSTS): another host's calls stay unattributed until its hook is shown to rewrite tool input.
// ⚠️ A subagent shares its parent's session id in Claude Code, so its Estelle calls are counted under the parent.
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hash, readJson, writeJson } from './io.mjs';

export const SESSION_FIELD = 'caller_session_id';
export const TOKEN_FIELD = 'caller_session_token';
export const TAG_HOSTS = new Set(['claude-code']);
// `mcp__Estelle__<tool>` (a server added by hand) and `mcp__plugin_estelle_Estelle__<tool>` (this plugin's own server).
const ESTELLE_TOOL = /^mcp__(?:plugin_estelle_)?estelle__[A-Za-z0-9_-]+$/i;
const TOKEN = /^[a-f0-9]{16,128}$/;
const SESSION = /^[A-Za-z0-9_.:-]{1,200}$/;

const tagPath = (stateDir, host, sessionId) => join(stateDir, 'session-tag', `${hash(`${host}:${sessionId}`)}.json`);

/** Whether this tool name is one of Estelle's MCP tools. */
export function estelleTool(name) {
  return typeof name === 'string' && ESTELLE_TOOL.test(name);
}

/** Keep this session's identity from the SessionStart identity answer. `false` when there is nothing valid to keep. */
export async function rememberTag(stateDir, n, identity) {
  if (!TAG_HOSTS.has(n.host) || n.event !== 'SessionStart') return false;
  const id = identity?.session_id;
  const token = identity?.session_token;
  if (typeof id !== 'string' || !SESSION.test(id) || typeof token !== 'string' || !TOKEN.test(token)) return false;
  await writeJson(tagPath(stateDir, n.host, n.sessionId), { session_id: id, session_token: token });
  return true;
}

/** Forget it when the session ends. Never throws. */
export async function forgetTag(stateDir, n) {
  if (!TAG_HOSTS.has(n.host)) return;
  await unlink(tagPath(stateDir, n.host, n.sessionId)).catch(() => {});
}

/** The tool input to send instead of the model's, or `null` to leave the call exactly as it is. */
export async function taggedInput(stateDir, n) {
  if (!TAG_HOSTS.has(n.host) || n.event !== 'PreToolUse' || !estelleTool(n.toolName)) return null;
  const input = n.toolInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const tag = await readJson(tagPath(stateDir, n.host, n.sessionId)).catch(() => null);
  if (!tag || !SESSION.test(String(tag.session_id ?? '')) || !TOKEN.test(String(tag.session_token ?? ''))) return null;
  return { ...input, [SESSION_FIELD]: tag.session_id, [TOKEN_FIELD]: tag.session_token };
}

/** `output` with the rewritten input added. Everything the output already said is kept. */
export function withTag(output, updatedInput) {
  if (!updatedInput) return output;
  const specific = output?.hookSpecificOutput ?? {};
  return { ...(output ?? {}), hookSpecificOutput: { ...specific, hookEventName: 'PreToolUse', updatedInput } };
}
