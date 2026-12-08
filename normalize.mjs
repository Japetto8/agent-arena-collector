// Harness payload → arena events. Pure functions, no I/O, so every mapping is unit-tested.
//
// Privacy rule for everything in this file: an event may carry names (tool, category, repo,
// branch) and booleans, never content. No prompt text, no command lines, no file paths, no
// model output. `classify.mjs` reads the command and the output locally and keeps only the
// verdict.

import { basename } from 'node:path'
import { classifyTool, classifyCommand, inferOk } from './classify.mjs'

function base(harness, session, cwd, ctx) {
  return {
    ts: ctx.now,
    user: ctx.user,
    team: ctx.team,
    harness,
    session: String(session || ''),
    repo: ctx.repo ?? (cwd ? basename(cwd) : ''),
    branch: ctx.branch ?? '',
    data: { localHour: ctx.localHour },
  }
}

function ev(b, type, data = {}) {
  return { ...b, type, data: { ...b.data, ...data } }
}

// ---------------------------------------------------------------------------------------------
// Claude Code — hooks reference: https://code.claude.com/docs/en/hooks
// stdin JSON: session_id, transcript_path, cwd, hook_event_name, + event-specific fields.

const WAITING_NOTIFICATIONS = new Set([
  'permission_prompt', 'idle_prompt', 'agent_needs_input', 'elicitation_dialog', 'elicitation_url_dialog',
])

export function fromClaudeCode(p, ctx) {
  return fromLifecycleHooks('claude-code', p, ctx)
}

// Codex has Claude-style lifecycle hooks too (~/.codex/hooks.json; stable and on by default
// since the `hooks` feature graduated). Same stdin shape: session_id, cwd, hook_event_name,
// tool_name, tool_input, tool_response. Checked against codex-rs/hooks in Codex's source.
// Differences that matter here: shell commands arrive as tool_name "Bash" with
// tool_response being the output TEXT only (no exit code), and there is no
// PostToolUseFailure, so a failed test run can only be read from its output.
export function fromCodexHooks(p, ctx) {
  return fromLifecycleHooks('codex', p, ctx)
}

function fromLifecycleHooks(harness, p, ctx) {
  if (!p || typeof p !== 'object') return []
  // A hook firing inside a subagent carries agent_id. Its tools still count for the parent
  // session — that is where the work lands — but its own Stop is the subagent's, not ours.
  const b = base(harness, p.session_id, p.cwd, ctx)
  switch (p.hook_event_name) {
    case 'SessionStart':
      return [ev(b, 'session.start', { title: p.session_title || '', reason: p.source || '' })]
    case 'SessionEnd':
      // `clear` and `resume` hand the conversation to a new session id; the old bot goes home.
      return [ev(b, 'session.end', { reason: p.reason || '' })]
    case 'UserPromptSubmit':
      return [ev(b, 'prompt')] // never p.prompt
    case 'PreToolUse': {
      const category = classifyTool(p.tool_name, p.tool_input)
      return [ev(b, 'tool.start', { tool: p.tool_name, category })]
    }
    case 'PostToolUse': {
      const category = classifyTool(p.tool_name, p.tool_input)
      const r = p.tool_response
      let ok = true
      if (r && typeof r === 'object' && r.interrupted === true) ok = false
      else if (['test', 'build', 'lint'].includes(category)) {
        // PostToolUse means the command exited 0 (a non-zero exit fires PostToolUseFailure
        // instead — checked against real payloads). The exit code lies only when a pipe
        // swallowed it, `npm test | tail`, so only then is the output read.
        const cmd = String(p.tool_input?.command ?? '')
        const exitCode = r && typeof r === 'object' ? (r.exit_code ?? r.exitCode ?? r.returnCode) : undefined
        if (typeof exitCode === 'number') ok = exitCode === 0
        else if (harness === 'codex' && typeof r === 'string') ok = inferOk({ output: r }) ?? true
        else if (/[^|]\|[^|]/.test(cmd)) {
          const output = r && typeof r === 'object' ? `${r.stdout ?? ''}\n${r.stderr ?? ''}` : typeof r === 'string' ? r : ''
          ok = inferOk({ output }) ?? true
        }
      }
      return [ev(b, 'tool.end', { tool: p.tool_name, category, ok })]
    }
    case 'PostToolUseFailure': {
      const category = classifyTool(p.tool_name, p.tool_input)
      return [ev(b, 'tool.end', { tool: p.tool_name, category, ok: false })]
    }
    case 'Notification':
      if (WAITING_NOTIFICATIONS.has(p.notification_type)) {
        return [ev(b, 'agent.waiting', { reason: p.notification_type === 'permission_prompt' ? 'permission' : 'input' })]
      }
      return []
    case 'PermissionRequest':
      return [ev(b, 'agent.waiting', { reason: 'permission' })]
    case 'Stop':
      return p.agent_id ? [] : [ev(b, 'turn.end')]
    case 'StopFailure':
      return [ev(b, 'error', { reason: 'api' }), ev(b, 'turn.end')]
    case 'SubagentStart':
      return [ev(b, 'subagent.start', { agentId: p.agent_id || '', agentType: p.agent_type || '' })]
    case 'SubagentStop':
      return [ev(b, 'subagent.end', { agentId: p.agent_id || '', agentType: p.agent_type || '' })]
    default:
      return []
  }
}

// ---------------------------------------------------------------------------------------------
// Codex — `notify` in ~/.codex/config.toml runs a program with one JSON argument after each
// turn: { type: 'agent-turn-complete', 'thread-id', 'turn-id', cwd, 'input-messages',
// 'last-assistant-message' }. That is all notify gives, so a Codex hero is seen finishing turns;
// `codex-watch.mjs` can add live tool activity from the session files.

export function fromCodexNotify(p, ctx) {
  if (!p || typeof p !== 'object') return []
  const session = p['thread-id'] || p.thread_id || p.session_id || p['session-id']
  if (!session) return []
  const b = base('codex', session, p.cwd, ctx)
  if (p.type === 'agent-turn-complete') {
    // notify fires only at the end; mark the start too so the turn is counted as one with work.
    return [ev(b, 'prompt'), ev(b, 'tool.end', { tool: 'turn', category: 'tool', ok: true }), ev(b, 'turn.end')]
  }
  return []
}

// ---------------------------------------------------------------------------------------------
// Cursor — agent hooks in ~/.cursor/hooks.json (or .cursor/hooks.json in a project).
// stdin JSON: conversation_id (= session_id), generation_id, hook_event_name, workspace_roots,
// + per-event: afterShellExecution has command, output, duration, exit_code; afterFileEdit has
// file_path, edits; stop has status completed | aborted | error; sessionEnd has reason.
// Checked against Cursor's own hooks example (github.com/cursor/cookbook, hooks/) and the
// payload fixtures Warp's Cursor-compatible hook runner encodes from Cursor's reference.
// Only observing hooks are installed: sessionStart/End, the "after" hooks and `stop`. Those
// fail open and need no answer. The "before" hooks, subagentStart and preToolUse are
// permission gates, and an observer has no business answering one. Every payload also carries
// user_email and the model; neither is read.

export function fromCursor(p, ctx) {
  if (!p || typeof p !== 'object') return []
  const cwd = Array.isArray(p.workspace_roots) ? p.workspace_roots[0] : p.cwd
  const b = base('cursor', p.conversation_id, cwd, ctx)
  if (!b.session) return []
  switch (p.hook_event_name) {
    case 'sessionStart':
      return [ev(b, 'session.start', { reason: p.is_background_agent ? 'background' : '' })]
    case 'sessionEnd':
      return [ev(b, 'session.end', { reason: p.reason || '' })]
    case 'afterFileEdit':
      return [ev(b, 'tool.end', { tool: 'edit', category: 'edit', ok: true })]
    case 'afterShellExecution': {
      const category = classifyCommand(p.command)
      const ok = inferOk({ exitCode: p.exit_code ?? p.exitCode, output: typeof p.output === 'string' ? p.output : '' }) ?? true
      return [ev(b, 'tool.end', { tool: 'shell', category, ok })]
    }
    case 'afterMCPExecution':
      return [ev(b, 'tool.end', { tool: 'mcp', category: 'mcp', ok: true })]
    case 'afterAgentResponse':
      return [ev(b, 'tool.end', { tool: 'response', category: 'tool', ok: true })]
    case 'stop':
      if (p.status === 'error') return [ev(b, 'error', { reason: 'agent' }), ev(b, 'turn.end')]
      // aborted: the person stopped it, so they already know; the turn is simply over.
      return [ev(b, 'turn.end')]
    default:
      return []
  }
}

export const NORMALIZERS = {
  'claude-code': fromClaudeCode,
  codex: fromCodexNotify,
  'codex-hooks': fromCodexHooks,
  cursor: fromCursor,
}
