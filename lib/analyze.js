'use strict'
const { clean, MAX_FILES, MAX_PATH, bounded } = require('./util')

// File paths and changed statements only supply review cues. No source lines
// or test logs are copied into the pack.
const rules = {
  access: [
    'high',
    'Identity & access',
    'Check allowed and denied requests, tenant boundaries and expired sessions.',
  ],
  data: [
    'high',
    'Persistent data',
    'Check the migration on existing data, including rollback and empty values.',
  ],
  automation: [
    'high',
    'Build & deployment',
    'Review permissions, event triggers and deployment steps before running CI.',
  ],
  secrets: [
    'high',
    'Sensitive configuration',
    'Confirm no real key or private value enters Git or a build artifact.',
  ],
  billing: ['high', 'Payments', 'Check retries, rounding, duplicate requests and failed transactions.'],
  removal: [
    'high',
    'Destructive operation',
    'Review affected records and confirm there is a recovery path.',
  ],
  deps: ['medium', 'Dependencies', 'Compare versions, install scripts and the resolved lockfile.'],
  tests: [
    'medium',
    'Test removed or disabled',
    'Check why the expectation or test was removed and find replacement coverage.',
  ],
  size: ['medium', 'Large change', 'Review in smaller sections and verify boundary cases.'],
  interfaces: [
    'medium',
    'Public interface',
    'Compare request and response formats with existing clients.',
  ],
  delete: ['medium', 'File removed', 'Check imports, consumers and references to the removed file.'],
  binary: [
    'medium',
    'Binary change',
    'Inspect the original asset separately. The line diff cannot show its contents.',
  ],
  mode: [
    'medium',
    'File mode or link',
    'Check the executable bit, symlink target or referenced submodule revision.',
  ],
}
// Files that a tool writes, told by their folder or name. .gitattributes can add or take away more, see git.js.
const generated = new RegExp(
  [
    '(^|/)(dist|coverage|node_modules|generated|__generated__|\\.next)/',
    '\\.min\\.(c|m)?(js|css)$',
    '\\.(js|css)\\.map$',
    '(\\.pb\\.(go|cc|h)|_pb2(_grpc)?\\.pyi?|\\.g\\.(cs|dart)|\\.designer\\.cs|\\.generated\\.\\w+)$',
  ].join('|'),
  'i',
)
function file(path, status = 'modified') {
  return {
    path,
    status,
    additions: 0,
    deletions: 0,
    binary: false,
    hunks: 0,
    ranges: [],
    symbols: [],
    signals: [],
  }
}
// Tokens that can be told by how they start, whatever the variable is called.
const token = new RegExp(
  '(?:^|[^\\w-])(?:' +
    [
      'gh[pousr]_[A-Za-z0-9]{36}',
      'github_pat_\\w{22}',
      'glpat-[\\w-]{20}',
      '(?:AKIA|ASIA)[A-Z0-9]{16}\\b',
      'AIza[\\w-]{35}',
      'xox[abprs]-[A-Za-z0-9-]{10}',
      'npm_[A-Za-z0-9]{36}',
      'sk-(?:ant|proj)-[\\w-]{20}',
      '[sr]k_live_[A-Za-z0-9]{16}',
    ].join('|') +
    ')',
)
// API_KEY=value as in .env files and Dockerfiles. $NAME and <name> stand for a value that is somewhere else.
const plain =
  /^\s*(?:(?:export|ENV|ARG)\s+)?(?:[A-Z][A-Z0-9_]*_)?(?:PASSWORD|API_?KEY|SECRET|TOKEN)(?:_[A-Z0-9_]+)?=[^\s"'$<{(][^\s"'(]{5,}\s*$/
const yaml = /^\s*(?:-\s+)?[\w.-]*(?:password|api[_-]?key|secret|token):\s+[^\s"'#$&*!|>{[<][^\s"'(]{5,}\s*$/i
function flag(f, key, line, side) {
  const [level, title, review] = rules[key]
  const found = f.signals.find((s) => s.key === key)
  if (!found) f.signals.push({ key, level, title, review, ...(line ? { line, side } : {}) })
  else if (!found.line && line) Object.assign(found, { line, side })
}
// Tests that are switched off in JavaScript, Ruby, Python, Java and Rust.
const disabled = new RegExp(
  [
    '\\b(?:it|describe|test)\\.(?:skip|only|todo)\\s*\\(',
    '(?:^|[^\\w.$])x(?:it|test|describe|context|specify)\\s*(?:\\(|["\'])',
    '@pytest\\.mark\\.skip',
    '@(?:unittest\\.)?skip(?:If|Unless)?\\(',
    '@Disabled\\b',
    '#\\[ignore\\b',
  ].join('|'),
)
function inspect(f, body, line, side) {
  const s = body.slice(0, 4096)
  if (
    /\b(authori[sz]e|authenticate|is_admin|isAdmin|hasPermission|requireRole|checkAccess|requireAuth|canAccess|verifyToken|jwt\.verify|permission[s]?\s*:)\b/i.test(
      s,
    )
  )
    flag(f, 'access', line, side)
  if (side !== 'new') return
  if (/\b(?:drop\s+(?:column|table|database)|truncate\s+table|delete\s+from)\b/i.test(s))
    flag(f, 'removal', line, side)
  if (
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:password|api[_-]?key|secret|token)\s*[:=]\s*["'][^"']{6,}/i.test(
      s,
    ) ||
    token.test(s) ||
    plain.test(s) ||
    (/\.ya?ml$/i.test(f.path) && yaml.test(s))
  )
    flag(f, 'secrets', line, side)
  if (
    disabled.test(s) ||
    // Skip() is also a common method name, so only in Go's own test files.
    (/_test\.go$/.test(f.path) && /\b(?:t|b|f|tb)\.Skip(?:f|Now)?\s*\(/.test(s))
  )
    flag(f, 'tests', line, side)
  const symbol =
    s.match(
      /^\s*(?:(?:export|default|async|public|private|static|pub(?:\([^)]*\))?)\s+)*(?:class|def|function|fn|func|interface|enum|struct|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w{0,75})\b/,
    ) ||
    // const name = async (a, b = c()) => and const name: Type = value =>
    s.match(
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]{0,75})\s*(?::[^=]+)?=\s*(?:async\s+)?(?:<[^>]*>\s*)?(?:\((?:[^()]|\([^()]*\))*\)(?:\s*:[^=]+)?|[A-Za-z_$][\w$]*)\s*=>/,
    )
  if (symbol && f.symbols.length < 8 && !f.symbols.includes(symbol[1])) f.symbols.push(symbol[1])
}
// PaymentService.java and paymentGateway.ts read as separate words.
const words = (p) => p.replace(/([a-z\d])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$&_')
// Build and deployment files that can be in any folder. A patch does not show a whole file,
// so Kubernetes manifests are found by their folder or name.
const automation = new RegExp(
  '(^|/)(' +
    [
      '(azure|bitbucket)-pipelines[\\w.-]*\\.ya?ml',
      '(docker-)?compose([.-][\\w.-]+)?\\.ya?ml',
      '(Dockerfile|Containerfile)(\\.(?!([cm]?[jt]sx?|py|go|rb|rs|java|cs|mdx?)$)[\\w.-]+)?',
      '[\\w.-]+\\.Dockerfile',
      '(k8s|kubernetes|kustomize|helm|manifests)/([^/]+/)*[^/]+\\.ya?ml',
      '(kustomization|Chart)\\.ya?ml',
      '[\\w.-]+\\.k8s\\.ya?ml',
    ].join('|') +
    ')$',
  'i',
)
function finish(f) {
  if (!f.path) throw new Error('Missing file path in patch.')
  const paths = [f.path, f.previous].filter(Boolean)
  const test = /(^|[./_-])(__tests__|tests?|specs?|e2e)([./_-]|$)|Test\.(java|kt)$|Tests?\.cs$/i
  f.kind = test.test(f.path) ? 'test' : /\.(mdx?|rst|txt)$|^docs\//i.test(f.path) ? 'docs' : 'source'
  for (const p of paths) {
    if (p.length > MAX_PATH) throw new Error('A file path in the patch is too long.')
    if (
      /(^|[./_-])(auth(?!or(?!i[sz]))\w*|login|session[s]?|permissions?|roles?|rbac|identity|o_?auth\w*|acl|access|policy|policies)([./_-]|$)/i.test(
        words(p),
      )
    )
      flag(f, 'access')
    if (/(^|\/)(migrations?|schema|prisma)([./]|$)|\.sql$/i.test(p)) flag(f, 'data')
    if (
      /^(\.github\/(workflows|actions)\/|\.gitlab-ci|\.circleci\/|Dockerfile|Jenkinsfile|infra\/|deploy\/)|\.tf$/i.test(
        p,
      ) ||
      automation.test(p)
    )
      flag(f, 'automation')
    if (/(^|\/)(\.env([./]|$)|secrets?[./]|credentials\b)|\.(pem|p12|key)$/i.test(p))
      flag(f, 'secrets')
    if (/(^|[./_-])(payments?|billing|check_?out|refunds?|invoices?)([./_-]|$)/i.test(words(p)))
      flag(f, 'billing')
    if (
      /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|go\.(mod|sum)|poetry\.lock|uv\.lock|pyproject\.toml|requirements.*\.txt|Cargo\.(lock|toml)|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|Gemfile(\.lock)?|(bun|deno|mix|Pipfile)\.lock|[^/]+\.csproj|Directory\.Packages\.props|packages\.lock\.json)$/i.test(
        p,
      )
    )
      flag(f, 'deps')
    if (/(^|\/)(api|routes|openapi|graphql)([./]|$)|\.(proto|graphql)$/i.test(p)) flag(f, 'interfaces')
  }
  if (generated.test(f.path)) f.generated = true
  if (f.status === 'deleted') flag(f, f.kind === 'test' ? 'tests' : 'delete')
  if (f.binary) flag(f, 'binary')
  if (f.additions + f.deletions >= 300) flag(f, 'size')
  f.risk = risk(f)
  f.path = clean(f.path)
  if (f.previous) f.previous = clean(f.previous)
  return f
}
const risk = (f) => (f.signals.some((s) => s.level === 'high') ? 'high' : f.signals.length ? 'medium' : 'low')
// Git's core.quotePath uses C escapes, including octal byte sequences.
function decode(input) {
  if (!input.startsWith('"')) return input
  const value = input.match(/^"((?:\\.|[^"\\])*)"/)
  if (!value) throw new Error('Invalid quoted Git path.')
  const bytes = []
  for (const m of value[1].matchAll(/\\([0-7]{3}|.)|[^\\]+/g)) {
    if (!m[1]) bytes.push(Buffer.from(m[0]))
    else if (m[1].length === 3) bytes.push(Buffer.from([parseInt(m[1], 8)]))
    else
      bytes.push(
        Buffer.from({ n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b', f: '\f', v: '\v' }[m[1]] || m[1]),
      )
  }
  return Buffer.concat(bytes).toString('utf8')
}
function header(line) {
  const s = line.slice(11)
  if (s.startsWith('"')) {
    const pair = s.match(/^("(?:\\.|[^"\\])*") (.+)$/)
    if (pair) return decode(pair[2]).replace(/^b\//, '')
  }
  // No ---/+++ pair exists on mode-only and binary changes with spaces.
  for (const m of s.matchAll(/ b\//g)) {
    if (s.slice(2, m.index) === s.slice(m.index + 3)) return s.slice(m.index + 3)
  }
  return decode(s.slice(s.indexOf(' ') + 1)).replace(/^b\//, '')
}
function parsePatch(input) {
  bounded(Buffer.byteLength(input))
  const lines = input.toString().split('\n')
  const files = []
  let f,
    old = 0,
    next = 0,
    left = 0,
    right = 0,
    gitHeader = false,
    body = false,
    seen = false
  function close() {
    if (left || right) throw new Error('Truncated patch. The hunk counts do not match.')
    if (!f) return
    // After --- and +++ there is always at least one hunk.
    if (!seen || (body && !f.hunks)) throw new Error('Incomplete file header in patch.')
    if (files.length >= MAX_FILES) throw new Error('Too many files in review.')
    files.push(finish(f))
    f = undefined
    body = seen = gitHeader = false
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.startsWith('\\ No newline')) continue
    if (left || right) {
      const mark = line[0]
      if (mark === '-') {
        inspect(f, line.slice(1), old++, 'old')
        f.deletions++
        left--
      } else if (mark === '+') {
        inspect(f, line.slice(1), next++, 'new')
        f.additions++
        right--
      } else if (mark === ' ') {
        old++
        next++
        left--
        right--
      } else throw new Error('Malformed or truncated unified diff.')
      if (left < 0 || right < 0) throw new Error('Unexpected line count in patch.')
      continue
    }
    if (/^diff --(cc|combined) /.test(line))
      throw new Error('Combined merge diffs require a single base.')
    if (line.startsWith('diff --git ')) {
      close()
      f = file(header(line))
      gitHeader = true
      continue
    }
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      if (!gitHeader || body) close()
      let a = decode(line.slice(4).split('\t')[0]),
        b = decode(lines[++i].replace(/\r$/, '').slice(4).split('\t')[0])
      if ((a.startsWith('a/') || a === '/dev/null') && (b.startsWith('b/') || b === '/dev/null')) {
        a = a.replace(/^a\//, '')
        b = b.replace(/^b\//, '')
      }
      f ||= file('')
      f.path = b === '/dev/null' ? a : b
      if (a === '/dev/null') f.status = 'added'
      else if (b === '/dev/null') f.status = 'deleted'
      else if (a !== b) {
        f.previous = a
        if (f.status !== 'copied') f.status = 'renamed'
      }
      body = true
      continue
    }
    if (!f) continue
    if (line.startsWith('@@')) {
      const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      if (!h) throw new Error('Invalid unified diff header.')
      old = +h[1]
      left = +(h[2] ?? 1)
      next = +h[3]
      right = +(h[4] ?? 1)
      f.hunks++
      if (f.ranges.length < 40) f.ranges.push({ old, oldCount: left, line: next, count: right })
      seen = body = true
    } else if (/^(?:new file|deleted file|old|new) mode /.test(line)) {
      if (line.startsWith('new file')) f.status = 'added'
      else if (line.startsWith('deleted')) f.status = 'deleted'
      if (/^old mode|^new mode|120000|160000/.test(line)) flag(f, 'mode')
      seen = true
    } else if (/^(?:rename|copy) from /.test(line)) {
      f.previous = decode(line.replace(/^\w+ from /, ''))
      f.status = line.startsWith('copy') ? 'copied' : 'renamed'
    } else if (/^(?:rename|copy) to /.test(line)) {
      f.path = decode(line.replace(/^\w+ to /, ''))
      seen = true
    } else if (/^Binary files |^GIT binary patch/.test(line)) {
      f.binary = seen = true
    } else if (/^index .* (120000|160000)$/.test(line)) flag(f, 'mode')
    else if (gitHeader && !body && line.startsWith('--- ')) throw new Error('Incomplete file header in patch.')
    else if (body && /^[+-]/.test(line) && !/^-- $/.test(line))
      throw new Error('Unexpected extra diff lines.')
  }
  close()
  if (!files.length && input.toString().trim())
    throw new Error('Provide a Git or unified diff with file headers.')
  return files
}
function untracked(path, buf, link = false) {
  const f = file(path, 'untracked')
  if (link) flag(f, 'mode')
  f.binary = buf.subarray(0, 8192).includes(0)
  if (!f.binary && buf.length) {
    const lines = buf.toString().split('\n')
    if (lines.at(-1) === '') lines.pop()
    f.additions = lines.length
    f.hunks = 1
    f.ranges.push({ old: 0, oldCount: 0, line: 1, count: f.additions })
    lines.forEach((s, i) => inspect(f, s, i + 1, 'new'))
  }
  return finish(f)
}
// "src/ledger/**" is everything in a folder, and "*.key" is a name in any folder.
function pattern(glob) {
  const body = glob
    .replace(/^\//, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (m) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m])
  return new RegExp('^' + (glob.includes('/') ? '' : '(?:.*/)?') + body + '$')
}
// Adds the signals a project chose for its own paths. It cannot take any away.
function mark(files, paths) {
  for (const [key, list] of Object.entries(paths)) {
    const tests = list.map(pattern)
    for (const f of files) {
      if (![f.path, f.previous].some((p) => p && tests.some((t) => t.test(p)))) continue
      flag(f, key)
      f.risk = risk(f)
    }
  }
}
module.exports = { parsePatch, untracked, mark, keys: Object.keys(rules) }
