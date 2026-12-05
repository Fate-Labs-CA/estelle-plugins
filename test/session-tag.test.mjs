import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { handleHook } from '../runtime/hooks.mjs';
import { redact } from '../runtime/redact.mjs';
import { SESSION_FIELD, TOKEN_FIELD, estelleTool, taggedInput, withTag } from '../runtime/session-tag.mjs';

const TOKEN = 'ab'.repeat(16);
const ID = 'claude-code-tag-fixture';

async function fixture(t, { tokenField = true } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'estelle-tag-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const request = async (route, body) => {
    calls.push({ route, body });
    if (route === '/session/mail' && body.action === 'identity') {
      return { session_id: body.session_id, proven: true, context: `[ESTELLE] id ${body.session_id}. Its session_token is ${TOKEN}.`,
        ...(tokenField ? { session_token: TOKEN } : {}) };
    }
    return {};
  };
  return { stateDir: join(directory, 'state'), cwd: directory, request, calls };
}

const event = (f, name, extra = {}) => ({ session_id: 'tag-fixture', cwd: f.cwd, hook_event_name: name,
  transcript_path: null, ...extra });
const hook = (f, payload, host = 'claude-code') => handleHook({ host, payload, stateDir: f.stateDir, request: f.request });
const estelleCall = (f, tool = 'mcp__plugin_estelle_Estelle__search_memory') =>
  event(f, 'PreToolUse', { tool_name: tool, tool_input: { query: 'login' } });

test('after SessionStart, an Estelle tool call carries this session id and token and no permission decision', async (t) => {
  const f = await fixture(t);
  await hook(f, event(f, 'SessionStart'));
  assert.ok(f.calls.some(c => c.body?.action === 'identity'), 'control: the identity was asked for');
  const out = await hook(f, estelleCall(f));
  assert.deepEqual(out.hookSpecificOutput.updatedInput, { query: 'login', [SESSION_FIELD]: ID, [TOKEN_FIELD]: TOKEN });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined, 'the host still decides whether the tool may run');
  const byHand = await hook(f, estelleCall(f, 'mcp__Estelle__verify'));
  assert.equal(byHand.hookSpecificOutput.updatedInput[TOKEN_FIELD], TOKEN, 'a hand-added Estelle server is tagged too');
});

test('any other tool is left exactly as it is', async (t) => {
  const f = await fixture(t);
  await hook(f, event(f, 'SessionStart'));
  for (const tool of ['Bash', 'mcp__github__search', 'mcp__estellex__x', 'mcp__plugin_other_Estelle__x']) {
    const out = await hook(f, event(f, 'PreToolUse', { tool_name: tool, tool_input: { command: 'ls' } }));
    assert.equal(out?.hookSpecificOutput?.updatedInput, undefined, tool);
  }
});

test('an older server that sends no token field gets no tagged calls, so it never sees fields it would refuse', async (t) => {
  const f = await fixture(t, { tokenField: false });
  await hook(f, event(f, 'SessionStart'));
  const out = await hook(f, estelleCall(f));
  assert.equal(out?.hookSpecificOutput?.updatedInput, undefined);
});

test('no SessionStart identity, or a host other than Claude Code, adds nothing', async (t) => {
  const f = await fixture(t);
  assert.equal((await hook(f, estelleCall(f)))?.hookSpecificOutput?.updatedInput, undefined, 'nothing kept yet');
  await hook(f, event(f, 'SessionStart'));
  assert.ok(await taggedInput(f.stateDir, { host: 'claude-code', event: 'PreToolUse', sessionId: 'tag-fixture',
    toolName: 'mcp__Estelle__verify', toolInput: {} }), 'control: Claude Code is tagged');
  assert.equal(await taggedInput(f.stateDir, { host: 'codex', event: 'PreToolUse', sessionId: 'tag-fixture',
    toolName: 'mcp__Estelle__verify', toolInput: {} }), null);
});

test('SessionEnd forgets the identity', async (t) => {
  const f = await fixture(t);
  await hook(f, event(f, 'SessionStart'));
  assert.ok((await hook(f, estelleCall(f))).hookSpecificOutput.updatedInput, 'control: tagged before the end');
  await hook(f, event(f, 'SessionEnd', { reason: 'exit' }));
  assert.equal((await hook(f, estelleCall(f)))?.hookSpecificOutput?.updatedInput, undefined);
});

test('the tag keeps whatever the hook already said, and the token never survives redaction', () => {
  const said = { systemMessage: 'note', hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ctx' } };
  const out = withTag(said, { q: 1 });
  assert.deepEqual(out, { systemMessage: 'note', hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ctx',
    updatedInput: { q: 1 } } });
  assert.equal(withTag(said, null), said);
  assert.ok(!redact(JSON.stringify({ [TOKEN_FIELD]: TOKEN })).includes(TOKEN));
  assert.ok(estelleTool('mcp__Estelle__estelle_resume') && !estelleTool('Estelle__x'));
});
