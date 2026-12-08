// Runs on the developer's machine, inside the hook. Turns a shell command into a category and
// a result into ok/not-ok, so that the command itself — which can hold paths, hostnames,
// secrets in env vars — never leaves the machine. Only the category is sent.

const RULES = [
  // order matters: first match wins
  ['commit', /\bgit\s+(?:-c\s+\S+\s+)*commit\b/],
  ['push', /\bgit\s+(?:-c\s+\S+\s+)*push\b/],
  ['test', new RegExp([
    String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b`,
    String.raw`\b(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?(?:jest|vitest|mocha|ava|playwright\s+test|cypress\s+run)\b`,
    String.raw`\bnode\s+(?:--[\w-]+(?:=\S+)?\s+)*--test\b`,
    String.raw`\bbun\s+test\b`,
    String.raw`\bdeno\s+test\b`,
    String.raw`\b(?:python3?\s+-m\s+)?pytest\b`,
    String.raw`\bpython3?\s+-m\s+unittest\b`,
    String.raw`\btox\b`,
    String.raw`\bgo\s+test\b`,
    String.raw`\bcargo\s+(?:test|nextest)\b`,
    String.raw`\b(?:mvn|mvnw|\./mvnw)\b.*\b(?:test|verify)\b`,
    String.raw`\b(?:gradle|gradlew|\./gradlew)\b.*\b(?:test|check)\b`,
    String.raw`\bdotnet\s+test\b`,
    String.raw`\b(?:bundle\s+exec\s+)?(?:rspec|rake\s+test)\b`,
    String.raw`\b(?:vendor/bin/)?(?:phpunit|pest)\b`,
    String.raw`\bmix\s+test\b`,
    String.raw`\bswift\s+test\b`,
    String.raw`\bmake\s+(?:test|check)\b`,
  ].join('|'))],
  ['lint', /\b(?:eslint|biome\s+(?:check|lint)|prettier\s+--check|ruff(?:\s+check)?|flake8|pylint|mypy|pyright|golangci-lint|cargo\s+clippy|rubocop|stylelint|shellcheck|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|check))\b/],
  ['build', /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|tsc\b|vite\s+build|webpack|esbuild|rollup|next\s+build|cargo\s+build|go\s+build|dotnet\s+build|make\b(?!\s+(?:test|check|clean))|cmake\s+--build|gradle\w*\s+(?:build|assemble)|mvnw?\s+(?:package|install|compile)|swift\s+build)/],
  ['install', /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|ci)\b|pip3?\s+install|uv\s+(?:pip|add|sync)|poetry\s+(?:install|add)|cargo\s+add|go\s+get|bundle\s+install|composer\s+(?:install|require)|brew\s+install|apt(?:-get)?\s+install)/],
  ['git', /\bgit\s+(?:status|diff|log|show|branch|checkout|switch|merge|rebase|pull|fetch|stash|add|reset|restore)\b/],
  ['search', /^\s*(?:rg|grep|find|fd|ag|ls|tree)\b/],
  ['run', /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)|node|python3?|deno\s+run|go\s+run|cargo\s+run|docker|docker-compose|kubectl|curl)\b/],
]

/** Category of a shell command, or 'shell' when nothing more specific fits. */
export function classifyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return 'shell'
  // A compound command is judged by its most meaningful part: `cd x && npm test` is a test.
  const c = cmd.replace(/\s+/g, ' ')
  for (const [cat, re] of RULES) if (re.test(c)) return cat
  return 'shell'
}

/** Category of a tool, by its name, across harnesses. Bash-like tools go to classifyCommand. */
export function classifyTool(toolName, input = {}) {
  const t = String(toolName || '').toLowerCase()
  if (['bash', 'shell', 'run_shell_command', 'exec_command', 'local_shell', 'terminal', 'powershell'].includes(t)) {
    return classifyCommand(input.command ?? input.cmd ?? (Array.isArray(input.argv) ? input.argv.join(' ') : ''))
  }
  if (['task', 'agent'].includes(t)) return 'subagent'
  if (['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'str_replace_editor', 'create_file', 'edit_file', 'write_file', 'replace'].includes(t)) return 'edit'
  if (['read', 'glob', 'grep', 'ls', 'read_file', 'list_dir', 'search', 'codebase_search', 'file_search'].includes(t)) return 'read'
  if (['webfetch', 'websearch', 'web_search', 'fetch'].includes(t)) return 'web'
  if (t.startsWith('mcp__')) return 'mcp'
  if (['todowrite', 'todoread', 'exitplanmode', 'enterplanmode'].includes(t)) return 'plan'
  return 'tool'
}

// Patterns that mean a test/build run failed, read from the end of its output. Only the
// boolean result is sent. Conservative: when unsure, a run counts as passed only if the exit
// status says so.
const FAIL_PATTERNS = [
  /\b\d+\s+(?:failed|failing|failures?|errors?)\b(?!.*\b0\s+failed)/i,
  /\bTests?:\s+\d+\s+failed/i,
  /^FAIL\b/m,
  /^not ok\b/m,
  /^# fail [1-9]/m,
  /\bFAILED\b/,
  /\berror(?:\[E\d+\])?:/i,
  /\bnpm ERR!/,
  /\bBUILD FAILED\b/,
  /\btest result: FAILED\b/,
  /^--- FAIL:/m,
  /\bTraceback \(most recent call last\)/,
]
const PASS_PATTERNS = [
  /\b0\s+(?:failed|failures)\b/i,
  /^# fail 0\b/m,
  /\btest result: ok\b/,
  /\bTests?:\s+\d+\s+passed(?!.*failed)/i,
  /\b\d+\s+passed\b(?!.*\bfailed)/i,
  /^ok\s+\S+\s+[\d.]+s$/m, // go test
  /\bBUILD SUCCESS(?:FUL)?\b/,
  /\bAll tests passed\b/i,
]

/**
 * Did a command succeed? Uses an exit code when the harness gives one; otherwise reads the
 * tail of the output. Returns true/false, or null when there is nothing to go on.
 */
export function inferOk({ exitCode, isError, interrupted, output } = {}) {
  if (interrupted) return false
  if (typeof exitCode === 'number') return exitCode === 0
  if (isError === true) return false
  if (typeof output === 'string' && output) {
    const tail = output.slice(-4000)
    if (PASS_PATTERNS.some((re) => re.test(tail)) && !/\b[1-9]\d*\s+failed\b/i.test(tail)) return true
    if (FAIL_PATTERNS.some((re) => re.test(tail))) return false
  }
  if (isError === false) return true
  return null
}
