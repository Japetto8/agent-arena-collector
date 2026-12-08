import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyCommand, classifyTool, inferOk } from '../classify.mjs'
import { fromClaudeCode, fromCodexNotify, fromCursor } from '../normalize.mjs'
import { gitInfo } from '../arena-hook.mjs'
import { checkEvent } from '../protocol.mjs'

const ctx = { now: 1000, user: 'ada', team: '', repo: 'arena', branch: 'main', localHour: 9 }

test('commands are classified without sending them', () => {
  const cases = {
    'npm test': 'test', 'cd app && pnpm run test -- --watch=false': 'test', 'npx vitest run': 'test',
    'node --no-warnings --test test/': 'test', 'pytest -q tests/': 'test', 'python -m pytest': 'test',
    'go test ./...': 'test', 'cargo test': 'test', './gradlew test': 'test', 'dotnet test': 'test',
    'bundle exec rspec': 'test', 'make test': 'test',
    'npm run build': 'build', 'tsc -p .': 'build', 'cargo build --release': 'build', 'make': 'build',
    'npx eslint .': 'lint', 'ruff check src': 'lint', 'npm run lint': 'lint',
    'git commit -m "x"': 'commit', 'git -c user.name=x commit -am y': 'commit', 'git push -u origin main': 'push',
    'npm install': 'install', 'pip install -r requirements.txt': 'install',
    'git status': 'git', 'rg foo': 'search', 'npm run dev': 'run', 'echo hi': 'shell', '': 'shell',
  }
  for (const [cmd, want] of Object.entries(cases)) assert.equal(classifyCommand(cmd), want, cmd)
})

test('tools are classified by name across harnesses', () => {
  assert.equal(classifyTool('Bash', { command: 'npm test' }), 'test')
  assert.equal(classifyTool('Agent', {}), 'subagent')
  assert.equal(classifyTool('Task', {}), 'subagent')
  assert.equal(classifyTool('Edit', {}), 'edit')
  assert.equal(classifyTool('MultiEdit', {}), 'edit')
  assert.equal(classifyTool('Grep', {}), 'read')
  assert.equal(classifyTool('mcp__github__create_pr', {}), 'mcp')
  assert.equal(classifyTool('WebFetch', {}), 'web')
})

test('inferOk prefers the exit code and reads output only as a fallback', () => {
  assert.equal(inferOk({ exitCode: 0, output: '3 failed' }), true)
  assert.equal(inferOk({ exitCode: 1 }), false)
  assert.equal(inferOk({ interrupted: true }), false)
  assert.equal(inferOk({ output: 'Tests:       2 failed, 10 passed, 12 total' }), false)
  assert.equal(inferOk({ output: 'Tests:       12 passed, 12 total' }), true)
  assert.equal(inferOk({ output: '# pass 21\n# fail 0\n' }), true)
  assert.equal(inferOk({ output: '# pass 20\n# fail 1\n' }), false)
  assert.equal(inferOk({ output: '===== 5 passed in 0.12s =====' }), true)
  assert.equal(inferOk({ output: '===== 1 failed, 4 passed in 0.12s =====' }), false)
  assert.equal(inferOk({ output: 'test result: ok. 8 passed; 0 failed' }), true)
  assert.equal(inferOk({ output: '--- FAIL: TestX (0.00s)\nFAIL' }), false)
  assert.equal(inferOk({ output: 'nothing to see' }), null)
})

const cc = (hook_event_name, extra = {}) => ({ session_id: 'abc', cwd: '/w/arena', hook_event_name, transcript_path: '/secret/t.jsonl', ...extra })

test('claude code: the main hooks map to events, and no content leaks', () => {
  const all = [
    ...fromClaudeCode(cc('SessionStart', { source: 'startup', session_title: 'Fix login' }), ctx),
    ...fromClaudeCode(cc('UserPromptSubmit', { prompt: 'my secret prompt' }), ctx),
    ...fromClaudeCode(cc('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'API_KEY=xyz npm test' } }), ctx),
    ...fromClaudeCode(cc('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'API_KEY=xyz npm test 2>&1 | tail -5' }, tool_response: { stdout: 'Tests: 1 failed, 2 passed', stderr: '', interrupted: false } }), ctx),
    ...fromClaudeCode(cc('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Exit code 1\nboom' }), ctx),
    ...fromClaudeCode(cc('Notification', { notification_type: 'permission_prompt', message: 'Claude needs permission to run rm -rf' }), ctx),
    ...fromClaudeCode(cc('Notification', { notification_type: 'auth_success' }), ctx),
    ...fromClaudeCode(cc('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }), ctx),
    ...fromClaudeCode(cc('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', last_assistant_message: 'secret' }), ctx),
    ...fromClaudeCode(cc('Stop', { last_assistant_message: 'secret answer' }), ctx),
    ...fromClaudeCode(cc('Stop', { agent_id: 'a1' }), ctx),
    ...fromClaudeCode(cc('SessionEnd', { reason: 'prompt_input_exit' }), ctx),
  ]
  assert.deepEqual(all.map((e) => e.type), [
    'session.start', 'prompt', 'tool.start', 'tool.end', 'tool.end', 'agent.waiting',
    'subagent.start', 'subagent.end', 'turn.end', 'session.end',
  ])
  assert.equal(all[3].data.category, 'test')
  assert.equal(all[3].data.ok, false)
  assert.equal(all[4].data.ok, false)
  assert.equal(all[5].data.reason, 'permission')
  const text = JSON.stringify(all)
  for (const secret of ['secret', 'API_KEY', 'rm -rf', '/secret/t.jsonl', 'Exit code']) assert.ok(!text.includes(secret), secret)
  // Everything the normalizer emits must be a valid protocol event.
  for (const e of all) assert.deepEqual(checkEvent(e), [], e.type)
})

test('claude code: exit 0 without a pipe is trusted over noisy output', () => {
  const [e] = fromClaudeCode(cc('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'error: expected log line\n# fail 0', stderr: '', interrupted: false } }), ctx)
  assert.equal(e.data.ok, true)
  const [i] = fromClaudeCode(cc('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: '', interrupted: true } }), ctx)
  assert.equal(i.data.ok, false)
})

test('codex notify: a completed turn becomes a counted turn', () => {
  const events = fromCodexNotify({ type: 'agent-turn-complete', 'thread-id': 't1', cwd: '/w/x', 'input-messages': ['secret'], 'last-assistant-message': 'secret' }, ctx)
  assert.deepEqual(events.map((e) => e.type), ['prompt', 'tool.end', 'turn.end'])
  assert.equal(events[0].session, 't1')
  assert.ok(!JSON.stringify(events).includes('secret'))
  assert.deepEqual(fromCodexNotify({ type: 'other', 'thread-id': 't1' }, ctx), [])
})

test('cursor: after-hooks and stop map to events', () => {
  const base = { conversation_id: 'c1', workspace_roots: ['/w/arena'] }
  assert.equal(fromCursor({ ...base, hook_event_name: 'afterFileEdit', file_path: '/w/arena/secret.ts' }, ctx)[0].data.category, 'edit')
  const sh = fromCursor({ ...base, hook_event_name: 'afterShellExecution', command: 'npm test', output: '# fail 2' }, ctx)[0]
  assert.equal(sh.data.category, 'test')
  assert.equal(sh.data.ok, false)
  assert.deepEqual(fromCursor({ ...base, hook_event_name: 'stop', status: 'error' }, ctx).map((e) => e.type), ['error', 'turn.end'])
  assert.deepEqual(fromCursor({ ...base, hook_event_name: 'beforeShellExecution' }, ctx), [])
  // Shapes from Cursor's documented payloads (see normalize.mjs).
  const doc = { conversation_id: 'c1', generation_id: 'g1', model: 'm', workspace_roots: ['/work/repo'], user_email: 'dev@example.com', transcript_path: null }
  assert.equal(fromCursor({ ...doc, hook_event_name: 'sessionStart', session_id: 'c1', is_background_agent: false, composer_mode: 'agent' }, ctx)[0].type, 'session.start')
  assert.deepEqual(fromCursor({ ...doc, hook_event_name: 'sessionEnd', reason: 'user_close' }, ctx)[0].data.reason, 'user_close')
  const fail = fromCursor({ ...doc, hook_event_name: 'afterShellExecution', command: 'cargo test', output: 'test result: ok', duration: 1500, exit_code: 101 }, ctx)[0]
  assert.equal(fail.data.category, 'test')
  assert.equal(fail.data.ok, false, 'the exit code wins over hopeful output')
  assert.deepEqual(fromCursor({ ...doc, hook_event_name: 'stop', status: 'aborted', loop_count: 0 }, ctx).map((e) => e.type), ['turn.end'])
  assert.ok(!JSON.stringify(fromCursor({ ...doc, hook_event_name: 'sessionStart' }, ctx)).includes('example.com'), 'never the email')
  assert.ok(!JSON.stringify(fromCursor({ ...base, hook_event_name: 'afterFileEdit', file_path: '/w/arena/secret.ts' }, ctx)).includes('secret'))
})

test('gitInfo reads repo and branch from .git, and names worktrees after their main repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'git-'))
  try {
    mkdirSync(join(dir, 'shop/.git/worktrees/feat'), { recursive: true })
    writeFileSync(join(dir, 'shop/.git/HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(dir, 'shop/src/deep'), { recursive: true })
    assert.deepEqual(gitInfo(join(dir, 'shop/src/deep')), { repo: 'shop', branch: 'main' })
    writeFileSync(join(dir, 'shop/.git/worktrees/feat/HEAD'), 'ref: refs/heads/feature/x\n')
    mkdirSync(join(dir, 'wt-feat'))
    writeFileSync(join(dir, 'wt-feat/.git'), `gitdir: ${join(dir, 'shop/.git/worktrees/feat')}\n`)
    assert.deepEqual(gitInfo(join(dir, 'wt-feat')), { repo: 'shop', branch: 'feature/x' })
    assert.equal(gitInfo(join(dir, 'nogit-here-' + Date.now())).branch, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('codex rollout records map to events (legacy history mode)', async () => {
  const { mapRecord } = await import('../codex-watch.mjs')
  const state = { session: '', repo: '', branch: '', calls: new Map(), ended: new Set() }
  const c = { now: 1, user: 'ada', team: '', privacy: 'names', localHour: 9, gitInfo: () => ({ repo: 'shop', branch: 'main' }), redact: (n) => n }
  const recs = [
    { type: 'session_meta', payload: { id: 'u1', cwd: '/w/shop' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'secret', metadata: { exit_code: 1 } }) } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** secret patch' } },
    { type: 'event_msg', payload: { type: 'patch_apply_end', success: true } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'token_count' } },
  ]
  const events = recs.flatMap((r) => mapRecord(r, state, c))
  assert.deepEqual(events.map((e) => e.type), ['session.start', 'prompt', 'tool.start', 'tool.end', 'tool.start', 'tool.end', 'turn.end'])
  assert.equal(events[2].data.category, 'test')
  assert.equal(events[3].data.ok, false)
  assert.equal(events[0].repo, 'shop')
  assert.ok(!JSON.stringify(events).includes('secret'))
})

test('codex rollout: paginated mode reports tools as item_completed, each call counted once', async () => {
  const { mapRecord } = await import('../codex-watch.mjs')
  const state = { session: '', repo: '', branch: '', calls: new Map(), ended: new Set() }
  const c = { now: 1, user: 'ada', team: '', privacy: 'names', localHour: 9, gitInfo: () => ({ repo: 'shop', branch: 'main' }), redact: (n) => n }
  const done = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 't', turn_id: 'x', item } })
  const recs = [
    { timestamp: 't', type: 'session_meta', payload: { id: 'u1', cwd: '/w/shop', git: { branch: 'feat' } } },
    { type: 'event_msg', payload: { type: 'turn_started', turn_id: 'x' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'cargo test' }) } },
    done({ type: 'CommandExecution', id: 'c1', command: ['bash', '-lc', 'cargo test'], source: 'agent', status: 'completed', exit_code: 0, aggregated_output: 'secret' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 0' } },
    done({ type: 'CommandExecution', id: 'c3', command: ['ls'], source: 'user_shell', status: 'completed', exit_code: 0 }),
    done({ type: 'CommandExecution', id: 'c4', command: ['bash', '-lc', 'npm run build'], source: 'agent', status: 'failed', exit_code: 2 }),
    done({ type: 'FileChange', id: 'c5', changes: { '/w/shop/secret.rs': {} }, status: 'completed' }),
    done({ type: 'AgentMessage', id: 'm1' }),
    { type: 'event_msg', payload: { type: 'turn_complete', turn_id: 'x' } },
  ]
  const events = recs.flatMap((r) => mapRecord(r, state, c))
  assert.deepEqual(events.map((e) => e.type), ['session.start', 'prompt', 'tool.start', 'tool.end', 'tool.end', 'tool.end', 'turn.end'])
  assert.equal(events[0].branch, 'feat')
  assert.deepEqual([events[3].data.category, events[3].data.ok], ['test', true])
  assert.deepEqual([events[4].data.category, events[4].data.ok], ['build', false])
  assert.equal(events[5].data.category, 'edit')
  assert.ok(!JSON.stringify(events).includes('secret'))
})

test('codex lifecycle hooks: same shape as Claude Code, failures read from the output', async () => {
  const { fromCodexHooks } = await import('../normalize.mjs')
  const c = { now: 1, user: 'ada', team: '', localHour: 9, repo: 'shop', branch: 'main' }
  const common = { session_id: 'th-1', turn_id: 'tu-1', cwd: '/w/shop', model: 'gpt-5', transcript_path: null }
  const run = (p) => fromCodexHooks({ ...common, ...p }, c)
  assert.equal(run({ hook_event_name: 'SessionStart', source: 'startup' })[0].type, 'session.start')
  assert.equal(run({ hook_event_name: 'UserPromptSubmit', prompt: 'secret' })[0].type, 'prompt')
  const pass = run({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command: 'cargo test' }, tool_response: 'test result: ok. 12 passed; 0 failed' })[0]
  assert.deepEqual([pass.harness, pass.data.category, pass.data.ok], ['codex', 'test', true])
  const fail = run({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'c2', tool_input: { command: 'npm test' }, tool_response: 'secret\n# fail 2' })[0]
  assert.equal(fail.data.ok, false)
  const patch = run({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: '*** secret' }, tool_response: 'Success' })[0]
  assert.equal(patch.data.category, 'edit')
  assert.equal(run({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' })[0].type, 'agent.waiting')
  assert.equal(run({ hook_event_name: 'Stop', stop_hook_active: false })[0].type, 'turn.end')
  assert.ok(!JSON.stringify([pass, fail, patch]).includes('secret'))
})

test('setup: codex hooks.json gets our hooks once, async except SessionEnd, user hooks kept', async () => {
  const { codexHooksEdit } = await import('../setup.mjs')
  const mine = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }
  const r = codexHooksEdit(mine, '/n', '/h/arena-hook.mjs')
  assert.equal(r.added, 9)
  assert.equal(r.json.hooks.Stop.length, 2)
  assert.equal(r.json.hooks.Stop[0].hooks[0].command, 'say done')
  assert.equal(r.json.hooks.PostToolUse[0].hooks[0].async, true)
  assert.equal(r.json.hooks.SessionEnd[0].hooks[0].async, undefined)
  assert.match(r.json.hooks.PostToolUse[0].hooks[0].command, /arena-hook\.mjs" codex-hooks$/)
  assert.equal(codexHooksEdit(r.json, '/n', '/h/arena-hook.mjs').added, 0)
  assert.equal(mine.hooks.Stop.length, 1, 'input not mutated')
})

test('setup: codex notify is added at top level, never replaces an existing one', async () => {
  const { codexNotifyEdit } = await import('../setup.mjs')
  let r = codexNotifyEdit('model = "o4"\n\n[profiles.fast]\nmodel = "x"\n', '/n', '/h.mjs')
  assert.equal(r.status, 'added')
  assert.ok(r.toml.indexOf('notify') < r.toml.indexOf('[profiles.fast]'))
  assert.equal(codexNotifyEdit(r.toml, '/n', '/h.mjs').status, 'present')
  assert.equal(codexNotifyEdit('notify = ["other"]\n', '/n', '/h.mjs').status, 'conflict')
  assert.equal(codexNotifyEdit('', '/n', '/h.mjs').toml, 'notify = ["/n", "/h.mjs", "codex"]\n')
})

test('setup: cursor hooks merge with the user\'s own and are idempotent', async () => {
  const { cursorHooksEdit } = await import('../setup.mjs')
  const mine = { version: 1, hooks: { stop: [{ command: 'say done' }] } }
  const r = cursorHooksEdit(mine, '/n', '/x/arena-hook.mjs')
  assert.equal(r.added, 6)
  assert.equal(r.json.hooks.stop.length, 2)
  assert.equal(r.json.hooks.stop[0].command, 'say done')
  assert.equal(mine.hooks.stop.length, 1, 'input untouched')
  assert.equal(cursorHooksEdit(r.json, '/n', '/x/arena-hook.mjs').added, 0)
  assert.equal(r.json.hooks.beforeShellExecution, undefined, 'never a permission gate')
})

test('status: finds which harnesses are hooked up on this machine', async () => {
  const { localHarnesses } = await import('../setup.mjs')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  try {
    assert.deepEqual(localHarnesses(home, '/x/arena-hook.mjs', {}), { 'claude-code': '', codex: '', cursor: '' })
    mkdirSync(join(home, '.claude')); mkdirSync(join(home, '.codex')); mkdirSync(join(home, '.cursor'))
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'agent-arena@agent-arena': true } }))
    writeFileSync(join(home, '.codex', 'config.toml'), 'notify = ["node", "/x/arena-hook.mjs", "codex"]\n')
    writeFileSync(join(home, '.cursor', 'hooks.json'), JSON.stringify({ hooks: { stop: [{ command: 'node /y/other.mjs' }] } }))
    assert.deepEqual(localHarnesses(home, '/x/arena-hook.mjs', {}), { 'claude-code': 'plugin enabled', codex: 'notify', cursor: '' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
