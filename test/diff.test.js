'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { parsePatch } = require('../lib/analyze')
const { review, gate, save, markdown, html } = require('../lib')
const { temp, fixture } = require('./support')
const patch = (name, body = 'function allow() {}') =>
  '--- a/' + name + '\n+++ b/' + name + '\n@@ -1 +1 @@\n-old\n+' + body + '\n'
test('access signals match whole words in camel-case paths', () => {
  const access = (name) => parsePatch(patch('src/' + name))[0].signals.some((s) => s.key === 'access')
  for (const name of ['userAuth.ts', 'useSession.ts', 'adminPermissions.go', 'AuthService.java', 'authmiddleware.js', 'authguard.ts', 'authorization.js', 'OAuth2.ts'])
    assert.ok(access(name), name)
  for (const name of ['author.js', 'bookAuthor.ts', 'sessionable.js'])
    assert.ok(!access(name), name)
})
test('raw Git patch counts deletions and additions without claiming a test', async () => {
  const p = await review({ patch: patch('src/auth.ts') })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.high, 1)
  assert.equal(p.stats.additions, 1)
  assert.equal(p.stats.deletions, 1)
  assert.deepEqual(p.repositories[0].files[0].symbols, ['allow'])
  assert.equal(p.intent, '')
  assert.ok(gate(p, 'high'))
  assert.ok(gate(p, 'unverified'))
  assert.ok(!gate(p, 'failed'))
  assert.throws(() => gate(p, 'always'))
})
test('raw standard multi-file diff, CRLF, deleted hunk, no trailing newline', () => {
  const list = parsePatch(
    (
      patch('a.md') + '--- a/x\n+++ /dev/null\n@@ -5,2 +4,0 @@\n-a\n-b\n\\ No newline at end of file\n'
    ).replaceAll('\n', '\r\n'),
  )
  assert.equal(list.length, 2)
  assert.equal(list[1].deletions, 2)
  assert.equal(list[1].status, 'deleted')
})
test('invalid, incomplete and combined patches fail closed', async () => {
  for (const v of [
    'abc',
    'diff --git a/file b/file\n',
    'diff --cc main.js\n',
    patch('a').replace(' -1 ', ' -1,2 '),
    '',
  ])
    await assert.rejects(review({ patch: v }))
  await assert.rejects(review({ patch: patch('a'), commands: [['node', '--version']] }))
  await assert.rejects(review({ patch: ' '.repeat(16 * 1024 * 1024 + 1) }))
})
test('disabled tests are flagged in Go, Rust, Ruby, Python and JavaScript, similar code is not', () => {
  const off = ([name, line]) => parsePatch(patch(name, line))[0].signals.some((s) => s.key === 'tests')
  for (const v of [
    ['a_test.go', '\tt.Skip("x")'],
    ['a_test.go', '\tt.Skipf("on %s", os)'],
    ['a_test.go', '\tb.SkipNow()'],
    ['src/lib.rs', '    #[ignore]'],
    ['src/lib.rs', '#[ignore = "slow"]'],
    ['spec/a_spec.rb', '  xit "a" do'],
    ['spec/a_spec.rb', "xdescribe 'a' do"],
    ['tests/a.py', '    @unittest.skip("x")'],
    ['tests/a.py', "@unittest.skipIf(sys.platform == 'win32', 'x')"],
    ['tests/a.py', '@pytest.mark.skipif(True, reason="x")'],
    ['a.test.js', "xit('a', () => {})"],
    ['a.test.js', "test.todo('a')"],
    ['a.test.js', "it.skip('a', () => {})"],
  ])
    assert.ok(off(v), v.join(' '))
  for (const v of [
    ['Page.cs', 'var rows = t.Skip(10).Take(5);'],
    ['a_test.go', '\trows.Skip(10)'],
    ['main.js', "exit('done')"],
    ['main.js', 'process.exit(1)'],
    ['main.js', 'maxit("a")'],
    ['main.js', 'db.todo("a")'],
    ['src/lib.rs', 'let ignore = true;'],
    ['a.py', '@skipper(1)'],
    ['a.py', 'skip("x")'],
  ])
    assert.ok(!off(v), v.join(' '))
})
test('quoted Git paths, octal UTF-8 and unusual separators', () => {
  const f = parsePatch(
    'diff --git "a/\\303\\251\\t.js" "b/\\303\\251\\t.js"\nold mode 100644\nnew mode 100755\n',
  )[0]
  assert.equal(f.path, 'é\\u0009.js')
  assert.equal(f.risk, 'medium')
})
// Makes Git patches with a known result. The seed is fixed, so a failure can be repeated.
function generator(seed) {
  // mulberry32
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  const upTo = (n) => Math.floor(random() * n)
  const pick = (list) => list[upTo(list.length)]
  // Lines that look like parts of a patch must be read as text.
  const text = () => pick(['', 'const a = 1', '-- old', '++ new', '@@ -1 +1 @@', 'diff --git a/x b/x', '\\ No newline', '\ttab', 'é 日本', ' '])
  const quote = (path) => {
    if (!/[^ -~]|["\\]/.test(path)) return path
    const bytes = [...Buffer.from(path)].map((b) =>
      b === 34 || b === 92 ? '\\' + String.fromCharCode(b) : b < 32 || b > 126 ? '\\' + b.toString(8).padStart(3, '0') : String.fromCharCode(b),
    )
    return '"' + bytes.join('') + '"'
  }
  // Text after a path with a space gets a tab, as Git does it.
  const side = (path) => quote(path) + (/ /.test(path) && !quote(path).startsWith('"') ? '\t' : '')
  function file(n) {
    const name = pick(['src/a', 'with space ', 'é', 'say "hi" ', 'b/']) + n + '.js'
    const kind = pick(['modified', 'modified', 'added', 'deleted', 'renamed', 'mode', 'binary'])
    const from = kind === 'renamed' ? 'old ' + name : name
    const lines = ['diff --git ' + quote('a/' + from) + ' ' + quote('b/' + name)]
    const want = { path: name, status: kind, additions: 0, deletions: 0, hunks: 0, binary: kind === 'binary' }
    // After these lines the patch up to here is complete, only shorter.
    const complete = new Set()
    if (kind === 'mode' || kind === 'binary') {
      want.status = 'modified'
      if (kind === 'mode') lines.push('old mode 100644', 'new mode 100755')
      else lines.push('index 1234567..89abcde 100644', 'Binary files ' + quote('a/' + name) + ' and ' + quote('b/' + name) + ' differ')
      if (kind === 'mode') complete.add(1)
      complete.add(lines.length - 1)
      return { lines, want, complete }
    }
    if (kind === 'added') lines.push('new file mode 100644')
    if (kind === 'deleted') lines.push('deleted file mode 100644')
    if (kind === 'renamed') {
      lines.push('similarity index 90%', 'rename from ' + quote(from), 'rename to ' + quote(name))
      want.previous = from
    }
    if (kind !== 'modified') complete.add(lines.length - 1)
    lines.push('index 1234567..89abcde 100644')
    if (kind !== 'modified') complete.add(lines.length - 1)
    lines.push('--- ' + (kind === 'added' ? '/dev/null' : side('a/' + from)), '+++ ' + (kind === 'deleted' ? '/dev/null' : side('b/' + name)))
    let old = 1,
      next = 1
    for (let h = kind === 'added' || kind === 'deleted' ? 1 : 1 + upTo(3); h > 0; h--) {
      const marks = Array.from({ length: 1 + upTo(8) }, () => (kind === 'added' ? '+' : kind === 'deleted' ? '-' : pick(['+', '-', ' '])))
      if (marks.every((m) => m === ' ')) marks.push('+')
      const plus = marks.filter((m) => m === '+').length,
        minus = marks.filter((m) => m === '-').length,
        same = marks.length - plus - minus
      const size = (n) => (n === 1 ? '' : ',' + n)
      // Git gives the line before an empty side.
      const start = (at, n) => (n ? at : at - 1)
      lines.push(
        '@@ -' + start(old, minus + same) + size(minus + same) + ' +' + start(next, plus + same) + size(plus + same) + ' @@' + pick(['', ' function a() {']),
      )
      for (const m of marks) lines.push(m + text())
      if (random() < 0.2 && h === 1) {
        complete.add(lines.length - 1)
        lines.push('\\ No newline at end of file')
      }
      complete.add(lines.length - 1)
      want.additions += plus
      want.deletions += minus
      want.hunks++
      old += minus + same + 5
      next += plus + same + 5
    }
    return { lines, want, complete }
  }
  return { upTo, patch: () => Array.from({ length: 1 + upTo(5) }, (_, n) => file(n)) }
}
test('generated patches give the right files and counts, and a cut patch always throws', () => {
  const make = generator(20261230)
  let cuts = 0
  for (let round = 0; round < 300; round++) {
    const files = make.patch()
    const lines = files.flatMap((f) => f.lines)
    const input = lines.join('\n') + '\n'
    const got = parsePatch(input)
    const seen = got.map(({ path, previous, status, additions, deletions, hunks, binary }) => ({
      path, status, additions, deletions, hunks, binary, ...(previous ? { previous } : {}),
    }))
    assert.deepEqual(seen, files.map((f) => f.want), input)
    // Cut after a random line. If that is not the end of a hunk or of a header, nothing may come back.
    let at = make.upTo(lines.length - 1)
    const cut = lines.slice(0, at + 1).join('\n') + '\n'
    const f = files.find((x) => x.lines.length > at || ((at -= x.lines.length), false))
    if (f.complete.has(at)) continue
    cuts++
    assert.throws(() => parsePatch(cut), Error, cut)
  }
  assert.ok(cuts > 100, 'enough patches were cut: ' + cuts)
})
test('review detects risky statements with correct original and new lines', () => {
  const f = parsePatch(
    '--- a/x\n+++ b/x\n@@ -14,2 +20,2 @@\n keep\n-authorize(user)\n+DROP TABLE orders;\n',
  )[0]
  assert.deepEqual(
    f.signals.map((s) => [s.key, s.line, s.side]),
    [
      ['access', 15, 'old'],
      ['removal', 21, 'new'],
    ],
  )
})
test('added declarations include Go methods, arrow functions and restricted Rust functions', () => {
  const names = (...added) =>
    parsePatch(
      `--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,${added.length} @@\n${added.map((l) => '+' + l + '\n').join('')}`,
    )[0].symbols
  assert.deepEqual(names('func (s *Server) Handle(w http.ResponseWriter) {'), ['Handle'])
  assert.deepEqual(names('func (Server) Close() error {', 'func Plain() {'), ['Close', 'Plain'])
  assert.deepEqual(names('export const handler = async () => {'), ['handler'])
  assert.deepEqual(
    names(
      'const add = (a, b = next()) => a + b',
      '  let twice = n => n * 2',
      'export const load: Loader = async (id: string): Promise<User> => {',
      'const same = <T>(x: T) => x',
      'const $el = () => {}',
    ),
    ['add', 'twice', 'load', 'same', '$el'],
  )
  assert.deepEqual(names('pub(crate) fn foo() {', 'pub(in crate::a) struct Bar;', 'pub fn baz() {'), ['foo', 'Bar', 'baz'])
  // A function inside a value is not a declaration.
  assert.deepEqual(
    names(
      'const ids = users.map((u) => u.id)',
      'const all = (await load()).filter((x) => x)',
      'const total = 5',
      'handler = () => {}',
      '// const old = () => {}',
    ),
    [],
  )
  const many = Array.from({ length: 12 }, (_, i) => `const f${i} = () => ${i}`)
  assert.equal(names(...many).length, 8)
})
test('long lines are read quickly', () => {
  for (const line of [
    'const a = (' + '('.repeat(4000),
    'const a' + ' '.repeat(4000) + '=',
    'const a: ' + ':'.repeat(4000),
    'func (' + ' '.repeat(4000),
    'const a = (' + 'x()'.repeat(1300),
  ]) {
    const start = performance.now()
    parsePatch(patch('src/a.ts', line))
    assert.ok(performance.now() - start < 200, line.slice(0, 20))
  }
})
test('file heuristics identify migrations, payments, dependencies, APIs, tests and automation', () => {
  for (const [k, v] of Object.entries({
    'db/migrations/01.sql': 'data',
    'src/payments.ts': 'billing',
    'Cargo.lock': 'deps',
    '.github/workflows/test.yml': 'automation',
    'api/x.js': 'interfaces',
    '.env.local': 'secrets',
  }))
    assert.equal(parsePatch(patch(k))[0].signals[0].key, v)
  for (const file of [
    'bun.lock',
    'deno.lock',
    'mix.lock',
    'Pipfile.lock',
    'src/App/App.csproj',
    'Directory.Packages.props',
    'src/App/packages.lock.json',
  ])
    assert.deepEqual(parsePatch(patch(file))[0].signals.map((s) => s.key), ['deps'], file)
  for (const file of ['src/lock.js', 'cabin.lock', 'docs/csproj.html', 'Directory.Build.props'])
    assert.deepEqual(parsePatch(patch(file))[0].signals, [], file)
  assert.equal(parsePatch(patch('lib/a.test.js', 'it.skip("x")'))[0].signals[0].key, 'tests')
  assert.equal(parsePatch(patch('README.md'))[0].kind, 'docs')
})
test('payment files are flagged in camelCase and separated names, unrelated names are not', () => {
  const billing = (name) => parsePatch(patch(name))[0].signals.some((s) => s.key === 'billing')
  for (const name of [
    'src/PaymentService.java',
    'src/paymentGateway.ts',
    'src/UserPayments.kt',
    'src/processRefund.js',
    'src/APIInvoiceClient.cs',
    'payment_service.py',
    'src/billing/index.ts',
    'src/CheckOut.js',
    'src/checkOut/index.ts',
    'src/checkout.js',
  ])
    assert.ok(billing(name), name)
  for (const name of ['src/RepaymentPlan.java', 'src/paymentless.ts', 'src/UserService.java', 'src/invoicing.py'])
    assert.ok(!billing(name), name)
})
test('key files and secret folders are flagged, similar names are not', () => {
  const secret = (name) => parsePatch(patch(name))[0].signals.some((s) => s.key === 'secrets')
  for (const name of [
    'server.key',
    'certs/live/server.PEM',
    'a.p12',
    '.env',
    'x/.env.local',
    'config/secrets/a.js',
    'secret.yml',
    'credentials.json',
  ])
    assert.ok(secret(name), name)
  for (const name of ['src/key.js', 'a.pem.md', 'keys/readme.md', 'environment.ts', 'src/secretary.js'])
    assert.ok(!secret(name), name)
})
test('a very long path cannot make a review slow', () => {
  for (const part of ['/a', '/requirements', '/.env', '_a', 'aA']) {
    const start = process.hrtime.bigint()
    assert.throws(() => parsePatch(patch('x' + part.repeat(150000))), /too long/)
    assert.equal(parsePatch(patch('x' + part.repeat(4000 / part.length))).length, 1)
    assert.ok(process.hrtime.bigint() - start < 2_000_000_000n, part)
  }
})
test('HTML and Markdown keep untrusted paths and intent inert and omit source', async () => {
  const p = await review({
    patch: patch('a<img src=x onerror=1>.js', 'const password = "sensitiveFakeValue"'),
    why: '</script><img src=x> [link](https://host) token=private123\n# injected \u202e',
  })
  for (const doc of [html(p), markdown(p), JSON.stringify(p)]) {
    assert.ok(!doc.includes('sensitiveFakeValue'))
    assert.ok(!doc.includes('private123'))
    assert.ok(!doc.includes('\u202e'))
  }
  assert.ok(!html(p).includes('<img src=x'))
  assert.ok(html(p).includes('Content-Security-Policy'))
  assert.ok(!markdown(p).includes('[link]'))
  assert.ok(!markdown(p).includes('<img src=x'))
  assert.equal((html(p).match(/<script /g) || []).length, 1)
})
test('build and deployment files are flagged in any folder', () => {
  const automation = (name) =>
    parsePatch(patch(name))[0].signals.some((s) => s.title === 'Build & deployment')
  for (const name of [
    'azure-pipelines.yml',
    'ci/azure-pipelines-release.yaml',
    'bitbucket-pipelines.yml',
    'docker-compose.yml',
    'docker-compose.prod.yaml',
    'app/compose.yaml',
    'Dockerfile',
    'services/api/Dockerfile',
    'services/api/Dockerfile.dev',
    'docker/api.Dockerfile',
    'k8s/deployment.yaml',
    'apps/web/kubernetes/base/service.yml',
    'manifests/ingress.yaml',
    'helm/web/templates/deployment.yaml',
    'overlays/prod/kustomization.yaml',
    'web/Chart.yaml',
    '.github/workflows/test.yml',
  ])
    assert.ok(automation(name), name)
  for (const name of [
    'src/compose.ts',
    'src/dockerfile.js',
    'src/dockerfileParser.ts',
    'docs/k8s.md',
    'src/k8s/client.go',
    'locales/en.yml',
    'public/manifest.json',
    'src/chart.yaml.ts',
  ])
    assert.ok(!automation(name), name)
})
test('worktree includes staged and untracked files, skips ignored paths and respects subfolders', async (t) => {
  const r = fixture(t)
  r.change()
  r.git('add', 'main.js')
  r.put('src/é new.txt', 'a\nb\n')
  r.put('ignored/demo', 'ignore')
  const p = await review({ repos: [path.join(r.root, 'src'), r.root] })
  assert.equal(p.repositories.length, 1)
  assert.deepEqual(
    p.repositories[0].files.map((f) => f.path),
    ['main.js', 'src/é new.txt'],
  )
  assert.equal(p.stats.additions, 3)
  assert.equal(p.stats.deletions, 1)
  const prev = p.digest
  r.put('src/é new.txt', 'c\nb\n')
  assert.notEqual((await review(r)).digest, prev)
})
test('staged diff handles renames, deleted tests, binary content and empty files', async (t) => {
  const r = fixture(t)
  r.git('mv', 'main.js', 'renamed file.js')
  r.git('rm', 'main.test.js')
  r.put('image file.png', Buffer.from([1, 0, 2]))
  r.put('empty', '')
  r.git('add', '-A')
  const p = await review({ repos: r.repos, mode: 'staged' })
  const f = p.repositories[0].files
  assert.equal(p.stats.binary, 1)
  assert.equal(p.stats.files, 4)
  assert.equal(f.find((x) => x.status === 'renamed').previous, 'main.js')
  assert.equal(f.find((x) => x.status === 'deleted').risk, 'medium')
  assert.equal(f.find((x) => x.binary).path, 'image file.png')
})
test('untracked symlinks are reviewed as links without following the target', async (t) => {
  const r = fixture(t)
  const target = path.join(temp(t), 'outside.js')
  fs.writeFileSync(target, 'function canAccess() {}\n// second line\n')
  fs.symlinkSync(target, path.join(r.root, 'external'), 'file')
  const p = await review({ repos: r.repos })
  const link = p.repositories[0].files[0]
  assert.equal(link.path, 'external')
  assert.equal(link.risk, 'medium')
  assert.deepEqual(
    link.signals.map((s) => s.key),
    ['mode'],
  )
  assert.equal(link.additions, 1)
  assert.deepEqual(link.symbols, [])
  fs.unlinkSync(target)
  assert.equal((await review({ repos: r.repos })).digest, p.digest)
})
test('generated files are labelled by path and by .gitattributes, and still count', async (t) => {
  const label = (name) => parsePatch(patch(name))[0].generated === true
  for (const name of ['dist/bundle.min.js', 'web/app.min.css', 'lib/a.js.map', 'api/user.pb.go', 'api/user_pb2.py', 'src/__generated__/types.ts', 'Form.Designer.cs', 'src/schema.generated.ts'])
    assert.ok(label(name), name)
  for (const name of ['src/distance.js', 'src/minify.js', 'src/generatedReport.js', 'docs/map.md', 'src/admin.js'])
    assert.ok(!label(name), name)
  const r = fixture(t)
  r.put('.gitattributes', 'api/*.js linguist-generated\ndist/keep.js -linguist-generated\nother.js linguist-generated=true\n')
  r.commit('attributes')
  for (const name of ['api/client é.js', 'dist/keep.js', 'dist/out.js', 'other.js', 'plain.js']) r.put(name, 'one\n')
  const p = await review({ repos: r.repos })
  const names = p.repositories[0].files.filter((f) => f.generated).map((f) => f.path)
  assert.deepEqual(names.sort(), ['api/client é.js', 'dist/out.js', 'other.js'])
  assert.equal(p.stats.files, 5)
  assert.equal(p.stats.additions, 5)
  assert.match(markdown(p), /other\.js<\/code> · untracked · generated/)
  assert.equal((html(p).match(/<small>generated<\/small>/g) || []).length, 3)
  r.git('add', '-A')
  const staged = await review({ repos: r.repos, mode: 'staged' })
  assert.equal(staged.repositories[0].files.filter((f) => f.generated).length, 3)
})
test('range resolves a merge base with separate commit context', async (t) => {
  const r = fixture(t)
  r.git('checkout', '-qb', 'other')
  r.put('other.js', 'hello\n')
  const other = r.commit('other')
  r.git('checkout', '-q', 'main')
  r.change()
  r.commit('Update main to two')
  const p = await review({ repos: r.repos, mode: 'range', base: other })
  assert.equal(p.stats.files, 1)
  assert.equal(p.repositories[0].base, r.base)
  assert.equal(p.repositories[0].note, 'Update main to two')
  assert.equal(p.intent, '')
  assert.equal(
    (await review({ repos: r.repos, mode: 'range', base: other, direct: true })).stats.files,
    2,
  )
})
test('credentials in the intent are hidden, ordinary addresses and hashes are not', async () => {
  const x = (n) => 'a1B2c3D4e5'.repeat(5).slice(0, n)
  const show = async (why) => (await review({ patch: patch('a.js'), why })).intent
  assert.equal(await show('use glp' + 'at-' + x(20) + ' now'), 'use [hidden] now')
  assert.equal(await show('use AIz' + 'a' + x(35) + ' now'), 'use [hidden] now')
  assert.equal(await show('use ey' + 'J' + x(20) + '.ey' + 'J' + x(20) + '.' + x(30) + ' now'), 'use [hidden] now')
  for (const kind of ['postgres', 'postgresql', 'mysql', 'mongodb+srv', 'redis', 'amqps'])
    assert.equal(await show('from ' + kind + '://app:fake@pass@db.example.com/shop?ssl=1'), 'from ' + kind + '://[hidden]@db.example.com/shop?ssl=1')
  assert.equal(await show('from redis://:fake12345@cache:6379/0'), 'from redis://[hidden]@cache:6379/0')
  for (const text of [
    'see https://example.com:8080/a?b=c and mail me@example.com',
    'clone ssh://git@example.com:22/team/app.git',
    'open postgres://db.example.com:5432/shop',
    'revert 3f786850e387550fdab836ed7e6dc881de23001b',
    'read eyJust.a.name',
  ])
    assert.equal(await show(text), text)
})
test('unknown revisions and option-like references rejected', async (t) => {
  const r = fixture(t)
  for (const base of ['unknown', '--help', 'foo\nbar', ''])
    await assert.rejects(review({ repos: r.repos, mode: 'range', base }))
})
test('secrets are found by their prefix and without quotes, and never shown', async () => {
  // Fake values, put together here so that no scanner takes them for real ones.
  const x = (n) => 'a1B2c3D4e5'.repeat(5).slice(0, n)
  const found = (name, line) => parsePatch(patch(name, line))[0].signals.some((s) => s.key === 'secrets')
  for (const value of [
    'ghp' + '_' + x(36),
    'github' + '_pat_' + x(30),
    'glp' + 'at-' + x(20),
    'AKI' + 'A' + 'ABCD1234'.repeat(2),
    'AIz' + 'a' + x(35),
    'xox' + 'b-' + x(20),
    'npm' + '_' + x(36),
    'sk' + '-ant-' + x(24),
    'sk' + '_live_' + x(24),
  ]) {
    assert.ok(found('src/main.js', 'const other = "' + value + '"'), value.slice(0, 6))
    const p = await review({ patch: patch('src/main.js', 'function a() {} // ' + value) })
    assert.equal(p.stats.high, 1)
    for (const doc of [html(p), markdown(p), JSON.stringify(p)]) assert.ok(!doc.includes(value))
  }
  for (const [name, line] of [
    ['app.env', 'API_KEY=fake12345'],
    ['run.sh', 'export DB_PASSWORD=fake12345'],
    ['Dockerfile', 'ENV NPM_TOKEN=fake12345'],
    ['config.yml', '  password: fake12345'],
    ['config.yaml', '- client-secret: fake12345'],
  ])
    assert.ok(found(name, line), line)
  for (const [name, line] of [
    ['app.env', 'API_KEY=$OTHER_KEY'],
    ['app.env', 'API_KEY=<your-key-here>'],
    ['app.env', 'API_KEY='],
    ['app.env', 'TOKENIZER=fast-tokenizer'],
    ['config.yml', '  password: ${{ secrets.DB_PASSWORD }}'],
    ['config.yml', '  secretName: database-login'],
    ['src/main.ts', '  token: TokenType'],
    ['src/main.ts', 'const token = readToken()'],
    ['src/main.ts', 'const id = "3f786850e387550fdab836ed7e6dc881de23001b"'],
    ['src/main.ts', 'task-sk-antelope'],
  ])
    assert.ok(!found(name, line), line)
})
test('multiple roots retain separate files and separate status', async (t) => {
  const a = fixture(t),
    b = fixture(t)
  a.change()
  b.put('orders.sql', 'select 1')
  const p = await review({ repos: [a.root, b.root] })
  assert.equal(p.stats.files, 2)
  assert.equal(p.stats.high, 1)
  assert.equal(p.repositories.length, 2)
})
test('bundle writes all three outputs, refuses overwrite, cleans partial writes', async (t) => {
  const p = await review({ patch: patch('a.js') }),
    folder = temp(t)
  fs.writeFileSync(path.join(folder, 'review.md'), 'keep')
  await assert.rejects(save(p, folder), /already exists/)
  assert.deepEqual(fs.readdirSync(folder), ['review.md'])
  assert.equal(fs.readFileSync(path.join(folder, 'review.md'), 'utf8'), 'keep')
  const fresh = await save(p, path.join(folder, 'new'))
  assert.deepEqual(fs.readdirSync(fresh).sort(), ['review.html', 'review.json', 'review.md'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh, 'review.json'))), p)
})
test('report colors have WCAG AA contrast in the dark, light and print themes', () => {
  const css = fs.readFileSync(path.join(__dirname, '../lib/report.css'), 'utf8')
  const colors = (block) =>
    Object.fromEntries([...block.matchAll(/--([a-z]+): ([^;]+);/g)].map((m) => [m[1], m[2]]))
  const root = (query) => css.slice(css.indexOf(query)).match(/:root \{([^}]*)\}/)[1]
  const dark = colors(root(':root'))
  const light = { ...dark, ...colors(root('@media print, (prefers-color-scheme: light)')) }
  const print = { ...light, ...colors(root('@media print {')) }
  assert.deepEqual(Object.keys(light), Object.keys(dark))
  assert.notEqual(light.bg, dark.bg)
  assert.equal(print.bg, 'white')
  const rgb = (color) => {
    const hex = color === 'white' ? 'fff' : color.slice(1)
    return (hex.length === 3 ? [...hex].map((c) => c + c) : hex.match(/../g)).map((c) => parseInt(c, 16))
  }
  const mix = (a, b, part) => a.map((v, i) => v * part + b[i] * (1 - part))
  const luminance = (c) => {
    const [r, g, b] = c.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m)
    return (x + 0.05) / (y + 0.05)
  }
  for (const [name, theme] of Object.entries({ dark, light, print })) {
    for (const text of ['ink', 'muted', 'good', 'bad', 'warn', 'low'])
      for (const back of ['bg', 'panel', 'hover']) {
        const [t, b] = [rgb(theme[text]), rgb(theme[back])]
        // A badge has 11% of its own color behind the text.
        for (const behind of [b, mix(t, b, 0.11)])
          assert.ok(contrast(t, behind) >= 4.5, `${name}: ${text} on ${back} is ${contrast(t, behind).toFixed(2)}`)
      }
  }
})
