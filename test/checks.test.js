'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture } = require('./support')
const { review, gate, markdown } = require('../lib')
const { checkCommands, counts, runCommand } = require('../lib/checks')
const pass = [process.execPath, '--test', '--test-reporter=tap', 'main.test.js']
const js = (source) => [process.execPath, '-e', source]
test('verbose Go results count tests and subtests, not package summaries', () => {
  const output = [
    '=== RUN   TestRead',
    '--- PASS: TestRead (0.01s)',
    '--- FAIL: TestWrite (0.00s)',
    '    --- SKIP: TestWrite/offline (0.00s)',
    '    --- FAIL: TestWrite/local (0.00s)',
    'FAIL\texample.org/store\t0.010s',
  ].join('\r\n')
  assert.deepEqual(counts(output), { format: 'Go', passed: 1, failed: 2, skipped: 1 })
  assert.equal(counts('ok  example.org/store  0.01s'), null)
  assert.equal(counts('--- PASS: TestIncomplete'), null)
  assert.equal(counts('--- PASS: BenchmarkRead (0.01s)'), null)
})
const sample = (t) => {
  const r = fixture(t)
  r.change()
  return r
}
test('a real pass is associated with the exact diff and test counts', async (t) => {
  const p = await review({ repos: sample(t).repos, commands: [pass] })
  const r = p.repositories[0]
  assert.equal(p.status, 'passed')
  assert.equal(p.unverified, false)
  assert.equal(r.checks[0].digest, r.digest)
  assert.equal(p.stats.passed, 1)
  assert.equal(r.checks[0].exitCode, 0)
  assert.ok(r.checks[0].durationMs > 0)
  assert.equal(gate(p, 'unverified'), false)
})
test('a real test failure produces evidence and blocks default policy', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "require('node:test')('broken',()=>{throw new Error('secret-message')})")
  const p = await review({ repos: r.repos, commands: [pass] })
  assert.equal(p.stats.failed, 1)
  assert.equal(p.status, 'failed')
  assert.equal(p.unverified, true)
  assert.equal(gate(p), true)
  assert.equal(gate(p, 'none'), false)
  assert.ok(!JSON.stringify(p).includes('secret-message'))
})
test('skipped, empty and unsupported suites never claim a pass', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "require('node:test').skip('later',()=>{})")
  const p = await review({
    repos: r.repos,
    commands: [pass, js('process.exit(0)'), js("console.log('# tests 0\\n# pass 0\\n# fail 0')")],
  })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.skipped, 1)
  assert.equal(p.stats.commands, 3)
  assert.ok(p.repositories[0].checks.every((c) => c.state === 'unverified'))
})
test('Playwright summaries count every result, and a flaky test is not a clean pass', async (t) => {
  const format = 'Playwright'
  assert.deepEqual(counts('Running 5 tests using 1 worker\n\n  5 passed (3.2s)\n'), {
    format, passed: 5, failed: 0, skipped: 0,
  })
  const flaky =
    '  1 flaky\n    pw/a.spec.js:3:1 › flaky ─────────\n  1 skipped\n  2 passed (809ms)\n'
  assert.deepEqual(counts(flaky), { format, passed: 2, failed: 0, skipped: 1, flaky: 1 })
  const failed =
    '  1 failed\n    pw/a.spec.js:4:21 › bad ─────────\n  1 interrupted\n    pw/b.spec.js:4:21 › slow ─────────\n  2 skipped\n  3 did not run\n  2 passed (1.4m)\n'
  assert.deepEqual(counts(failed), { format, passed: 2, failed: 2, skipped: 5 })
  assert.equal(counts('  1 failed\n    pw/a.spec.js:4:21 › bad ─────────\n').failed, 1)
  assert.equal(counts('  3 skipped\n'), null)
  assert.equal(counts('5 passed (3.2s)'), null)
  const p = await review({
    repos: sample(t).repos,
    commands: [js('console.log("  1 flaky\\n    a.spec.js:3:1 › a\\n  2 passed (809ms)")')],
  })
  assert.equal(p.repositories[0].checks[0].state, 'unverified')
  assert.equal(p.status, 'unverified')
  assert.equal(p.repositories[0].gaps[0], 'Some tests passed only after a retry.')
  assert.ok(!p.repositories[0].gaps.some((g) => g.includes('no recognized test summary')))
  assert.match(markdown(p), /2 passed · 0 failed · 0 skipped · 1 flaky/)
})
test('mixed pass and skip leave evidence incomplete', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "const t=require('node:test'); t('ok',()=>{}); t.skip('later',()=>{})")
  const p = await review({ repos: r.repos, commands: [pass] })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.passed, 1)
  assert.equal(p.stats.skipped, 1)
})
test('the working tree changes during a check, stopping remaining commands', async (t) => {
  const r = sample(t)
  r.put(
    'main.test.js',
    "require('node:test')('rewrite',()=>require('fs').writeFileSync('main.js','new'))",
  )
  const p = await review({ repos: r.repos, commands: [pass, pass] })
  assert.equal(p.repositories[0].stale, true)
  assert.ok(p.unverified)
  assert.equal(p.stats.commands, 1)
})
test('staged-only comparison with unstaged edits withholds execution', async (t) => {
  const r = sample(t)
  r.git('add', 'main.js')
  r.put('main.js', 'different')
  const p = await review({ repos: r.repos, commands: [pass], mode: 'staged' })
  assert.equal(p.stats.commands, 0)
  assert.equal(p.repositories[0].aligned, false)
})
test('a clean index with staged edits can be tested', async (t) => {
  const r = sample(t)
  r.git('add', 'main.js')
  assert.equal((await review({ repos: r.repos, commands: [pass], mode: 'staged' })).status, 'passed')
})
test('Bun and Deno summaries include skipped and ignored tests', () => {
  const bun = ' 2 pass\n 1 skip\n 1 todo\n 0 fail\n 1 expect() calls\nRan 4 tests across 1 file. [5.00ms]\n'
  assert.deepEqual(counts('bun test v1.5.0 (9749a871a)\n\n' + bun), {
    format: 'Bun', passed: 2, failed: 0, skipped: 2,
  })
  assert.equal(counts(bun.replace('0 fail', '1 fail')).failed, 1)
  assert.equal(counts(' 2 pass\n 0 fail\n'), null)
  const deno = 'steps ... ok (2ms)\n\nok | 3 passed (2 steps) | 0 failed | 1 ignored (9ms)\n'
  assert.deepEqual(counts(deno), { format: 'Deno', passed: 3, failed: 0, skipped: 1 })
  assert.deepEqual(
    counts('FAILED | 3 passed (2 steps) | 1 failed | 1 ignored (3ms)\n\nerror: Test failed\n' + deno),
    { format: 'Deno', passed: 6, failed: 1, skipped: 2 },
  )
  assert.equal(counts('ok | 1 passed | 0 failed | 3 filtered out (2ms)').skipped, 0)
})
test('Flutter and Dart read the last test summary rather than cumulative progress', () => {
  const format = 'Flutter / Dart'
  const passed = '00:03 +19: All tests passed!'
  const failed = '00:07 +63 -1: Some tests failed.'
  assert.deepEqual(counts(passed), { format, passed: 19, failed: 0, skipped: 0 })
  assert.equal(counts(failed + '\n' + passed), null)
  assert.deepEqual(counts(passed + '\r' + passed), { format, passed: 19, failed: 0, skipped: 0 })
  assert.deepEqual(counts('00:02 +5 ~1: All tests passed!'), { format, passed: 5, failed: 0, skipped: 1 })
  assert.deepEqual(counts('00:02 +0: All tests skipped.'), { format, passed: 0, failed: 0, skipped: 0 })
  assert.deepEqual(counts('00:02 +1: some unrelated log message\n# tests 2\n# pass 2\n# fail 0'), {
    format: 'TAP / Node', passed: 2, failed: 0, skipped: 0,
  })

  assert.deepEqual(counts('00:00 +0: loading test/example_test.dart\n' + failed + '\r\n'), {
    format, passed: 63, failed: 1, skipped: 0,
  })
  assert.deepEqual(counts('\r00:00 +0: loading test/example_test.dart   \r\x1b[32m00:03 +19\x1b[0m: All tests passed!    \r\n'), {
    format, passed: 19, failed: 0, skipped: 0,
  })
  assert.deepEqual(counts('00:01 +4 ~1: 1 skipped test.\n00:02 +5 ~1: All other tests passed!'), {
    format, passed: 5, failed: 0, skipped: 1,
  })
  assert.deepEqual(counts('00:02 +5 ~1 -1: Some tests failed.\n\nFailing tests:\n  test/example_test.dart: one'), {
    format, passed: 5, failed: 1, skipped: 1,
  })
  assert.deepEqual(counts('00:02 +0 ~6: All tests skipped.'), {
    format, passed: 0, failed: 0, skipped: 6,
  })
  assert.deepEqual(counts('100:59 +5: All tests passed! (2 flaky)'), {
    format, passed: 5, failed: 0, skipped: 0, flaky: 2,
  })
})
test('Flutter and Dart unfinished or inconsistent runs do not report a pass', async (t) => {
  const passed = '00:03 +19: All tests passed!'
  const incomplete = '00:00 +0: loading test/example_test.dart\r00:01 +1: test is still running'
  for (const text of [
    incomplete,
    passed + '\n' + incomplete,
    passed + '\r00:04 +20: another test',
    passed + '\r00:04 +20: ',
    passed + '\nNo tests ran.',
    passed + '\nTest run interrupted.',
    passed + '\nCaught SIGINT',
    '00:02 +2 -1: All tests passed!',
    '00:02 +0: All tests passed!',
    '00:02 +9007199254740991 ~1: All other tests passed!',
    '00:02 +1: All tests passed! (2 flaky)',
  ]) assert.equal(counts(text), null, text)
  const p = await review({
    repos: sample(t).repos,
    commands: [js('console.log(' + JSON.stringify(passed) + ')')],
  })
  assert.equal(p.status, 'passed')
  assert.match(markdown(p), /19 passed · 0 failed · 0 skipped/)
  const interrupted = await runCommand(process.cwd(), js('console.log(' + JSON.stringify(passed + '\n' + incomplete) + ')'), 5000)
  assert.equal(interrupted.state, 'unverified')
  assert.equal(interrupted.tests, null)
  const failure = await runCommand(process.cwd(), js('console.log("00:02 +5 ~1 -1: Some tests failed.")'), 5000)
  assert.equal(failure.state, 'failed')
})
test('dirty range checkout and historical head withhold execution', async (t) => {
  const r = sample(t)
  const head = r.commit('change')
  r.put('dirty.txt', 'new')
  const p = await review({ repos: r.repos, commands: [pass], mode: 'range', base: r.base, head })
  assert.equal(p.stats.commands, 0)
  assert.equal(p.repositories[0].aligned, false)
  r.commit('next')
  const q = await review({ repos: r.repos, commands: [pass], mode: 'range', base: r.base, head })
  assert.equal(q.stats.commands, 0)
  assert.equal(q.repositories[0].aligned, false)
})
test('empty change does not execute tests', async (t) => {
  const p = await review({ repos: fixture(t).repos, commands: [pass] })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.commands, 0)
})
test('Maven Surefire counts the final summary once, excluding per-class timings', () => {
  const format = 'Maven Surefire'
  const summary = 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 0'
  const detail = '[INFO] ' + summary + ', Time elapsed: 0.1 s -- in AppTest'
  assert.deepEqual(counts(summary), { format, passed: 5, failed: 0, skipped: 0 })
  assert.deepEqual(counts(detail + '\r\n[INFO] Results:\r\n[INFO] \x1b[32m' + summary + '\x1b[0m\r\n'), {
    format, passed: 5, failed: 0, skipped: 0,
  })
  assert.deepEqual(counts('[WARNING] Tests run: 3, Failures: 0, Errors: 0, Skipped: 1'), {
    format, passed: 2, failed: 0, skipped: 1,
  })
  assert.equal(counts(detail), null)
  assert.equal(counts('Tests run: 1, Failures: 1, Errors: 1, Skipped: 0'), null)
  assert.equal(counts('Tests run: 9007199254740992, Failures: 0, Errors: 0, Skipped: 0'), null)
})
test('Maven Surefire sums module totals and counts errors as failures', () => {
  const output = [
    '[INFO] Building core',
    '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0',
    '[INFO] Building app',
    '[ERROR] Tests run: 5, Failures: 1, Errors: 2, Skipped: 1, Time elapsed: 1 s - in AppTest',
    '[ERROR] Tests run: 5, Failures: 1, Errors: 2, Skipped: 1',
    '[INFO] BUILD FAILURE',
  ].join('\n')
  assert.deepEqual(counts(output), { format: 'Maven Surefire', passed: 3, failed: 3, skipped: 1 })
})
test('Maven Surefire retains earlier failures when the last module passes', () => {
  const output = [
    '[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0',
    '[INFO] Tests run: 1, Failures: 0, Errors: 0, Skipped: 0',
  ].join('\n')
  assert.deepEqual(counts(output), { format: 'Maven Surefire', passed: 3, failed: 1, skipped: 0 })
})
test('Maven Surefire needs valid totals for every module to verify a successful command', async () => {
  const summary = 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 0'
  assert.equal(counts('Tests run: 2, Failures: 0\n' + summary), null)
  assert.equal(counts('Tests run: 1, Failures: 1, Errors: 0, Skipped: 1\n' + summary), null)
  assert.equal(counts('Tests run: 9007199254740991, Failures: 0, Errors: 0, Skipped: 0\n' + summary), null)
  assert.equal(counts(summary + '\n' + summary + ', Time elapsed: 1 s -- in AppTest'), null)
  const run = (output) =>
    runCommand(process.cwd(), js('console.log(' + JSON.stringify(output) + ')'), 5000)
  const result = await run(summary)
  assert.equal(result.state, 'passed')
  assert.ok(!JSON.stringify(result).includes('Tests run:'))
  assert.equal((await run('Tests run: 1, Failures: 0, Errors: 1, Skipped: 0')).state, 'failed')
  assert.equal((await run('Tests run: 2, Failures: 0, Errors: 0, Skipped: 2')).state, 'unverified')
  assert.equal((await run(summary + '\n[INFO] Tests run: 2, Failures: 0')).state, 'unverified')
})
test('Gradle summaries count passed, failed and skipped tests', () => {
  const format = 'Gradle'
  const output = [
    '> Task :test FAILED',
    '',
    'CalculatorTest > dividesByZero() FAILED',
    '    java.lang.ArithmeticException at CalculatorTest.java:14',
    '',
    '5 tests completed, 1 failed, 1 skipped',
    '',
    'FAILURE: Build failed with an exception.',
  ].join('\n')
  assert.deepEqual(counts(output), { format, passed: 3, failed: 1, skipped: 1 })
  assert.deepEqual(counts('1 test completed, 1 failed'), { format, passed: 0, failed: 1, skipped: 0 })
  assert.deepEqual(counts('3 tests completed, 1 skipped'), { format, passed: 2, failed: 0, skipped: 1 })
  // Several modules in one build are added up.
  assert.deepEqual(counts('2 tests completed, 1 failed\n4 tests completed, 1 skipped'), {
    format, passed: 4, failed: 1, skipped: 1,
  })
})
test('Gradle leaves empty or inconsistent summaries unverified', async () => {
  assert.equal(counts('> Task :test NO-SOURCE\n0 tests completed'), null)
  assert.equal(counts('2 tests completed, 2 failed, 1 skipped'), null)
  assert.equal(counts('5 tests completed, 1 failed, see the report'), null)
  const run = (output) =>
    runCommand(process.cwd(), js('console.log(' + JSON.stringify(output) + ')'), 5000)
  assert.equal((await run('5 tests completed, 1 failed')).state, 'failed')
  assert.equal((await run('0 tests completed')).state, 'unverified')
})
test('PHPUnit summaries count errors, failures, skipped and incomplete tests', () => {
  const format = 'PHPUnit'
  assert.deepEqual(counts('Time: 00:00, Memory: 14.00 MB\n\nOK (2 tests, 3 assertions)\n'), {
    format, passed: 2, failed: 0, skipped: 0,
  })
  assert.equal(counts('OK (1 test, 1 assertion)').passed, 1)
  const failed =
    'ERRORS!\nTests: 7, Assertions: 3, Errors: 1, Failures: 1, Warnings: 1, Skipped: 1, Incomplete: 1, Risky: 1.\n'
  assert.deepEqual(counts(failed), { format, passed: 3, failed: 2, skipped: 2 })
  const skipped = 'OK, but some tests were skipped!\nTests: 2, Assertions: 1, Skipped: 1.\n'
  assert.deepEqual(counts(skipped), { format, passed: 1, failed: 0, skipped: 1 })
  // Several suites in one run.
  assert.deepEqual(counts(failed + '\nOK (2 tests, 3 assertions)\n'), { format, passed: 5, failed: 2, skipped: 2 })
  assert.equal(counts('OK (looks fine)'), null)
  assert.equal(counts('OK, but some tests were skipped!'), null)
})
test('a missing executable is a failed check with a machine-readable reason', async (t) => {
  const p = await review({ repos: sample(t).repos, commands: [['not-a-diffreceipt-program-83463']] })
  assert.equal(p.status, 'failed')
  assert.equal(p.repositories[0].checks[0].error, 'ENOENT')
})
test('cargo-nextest summaries count failed and timed out tests', () => {
  const run = (line) => {
    const c = counts('   Compiling demo v0.1.0\n------------\n' + line + '\n')
    return c && [c.format, c.passed, c.failed, c.skipped]
  }
  assert.deepEqual(run('     Summary [   0.006s] 2 tests run: 2 passed, 4 skipped'), ['cargo-nextest', 2, 0, 4])
  assert.deepEqual(run('     Summary [   0.012s] 1 test run: 1 passed (1 flaky), 5 skipped'), ['cargo-nextest', 1, 0, 5])
  assert.deepEqual(run('     Summary [   1.011s] 5 tests run: 2 passed, 2 failed, 1 timed out, 1 skipped'), ['cargo-nextest', 2, 3, 1])
  assert.deepEqual(run('     Summary [   0.014s] 3/5 tests run: 2 passed, 1 failed, 1 skipped'), ['cargo-nextest', 2, 1, 1])
  assert.deepEqual(run('     Summary [   2.500s] 4 tests run: 2 passed (1 slow, 1 leaky), 1 failed, 1 exec failed, 0 skipped'), ['cargo-nextest', 2, 2, 0])
  assert.deepEqual(run('5 tests run: 5 passed, 0 skipped'), ['cargo-nextest', 5, 0, 0])
  assert.equal(run(' Nextest run ID b446b057 with nextest profile: default'), null)
  assert.equal(run('warning: 2/5 tests were not run due to test failure'), null)
})
test('a timeout and user cancellation terminate the command', async (t) => {
  const r = sample(t),
    wait = js('setTimeout(()=>{},20000)')
  assert.equal((await runCommand(r.root, wait, 120)).state, 'timeout')
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  assert.equal((await runCommand(r.root, wait, 5000, controller.signal)).state, 'cancelled')
})
test('arguments are literal and logs and private arguments stay out of reports', async (t) => {
  const r = sample(t)
  const result = await runCommand(
    r.root,
    [
      ...js('console.log("my hidden output");process.exit(process.argv[1]==="a && b"?0:1)'),
      'a && b',
      '--token',
      'fake_private_key',
    ],
    5000,
  )
  assert.equal(result.exitCode, 0)
  assert.ok(!JSON.stringify(result).includes('my hidden output'))
  assert.ok(!result.command.includes('fake_private_key'))
})
test('dotnet test summaries add several projects together', () => {
  const line = (word, failed, passed, skipped) =>
    `${word}!  - Failed: ${String(failed).padStart(5)}, Passed: ${String(passed).padStart(5)}, Skipped: ${String(skipped).padStart(5)}, Total: ${String(failed + passed + skipped).padStart(5)}, Duration: 12 ms - App.Tests.dll (net8.0)`
  const run = (...rows) => {
    const c = counts('Starting test execution, please wait...\r\n\r\n' + rows.join('\r\n') + '\r\n')
    return c && [c.format, c.passed, c.failed, c.skipped]
  }
  assert.deepEqual(run(line('Passed', 0, 5, 0)), ['dotnet test', 5, 0, 0])
  assert.deepEqual(run(line('Failed', 1, 3, 1)), ['dotnet test', 3, 1, 1])
  assert.deepEqual(run(line('Skipped', 0, 0, 2)), ['dotnet test', 0, 0, 2])
  assert.deepEqual(run(line('Passed', 0, 5, 1), line('Failed', 2, 7, 0)), ['dotnet test', 12, 2, 1])
  assert.deepEqual(run('Passed! - Failed: 0, Passed: 5, Skipped: 0, Total: 5'), ['dotnet test', 5, 0, 0])
  assert.equal(run('Passed! The build is ready.'), null)
})
test('summary parsers support common test formats and reject ambiguous noise', () => {
  for (const text of [
    '# tests 2\n# pass 2\n# fail 0',
    'ℹ tests 2\nℹ pass 2\nℹ fail 0',
    '=== 2 passed in 0.04s ===',
    'Tests: 2 passed, 2 total',
    ' Tests  2 passed (2)',
    'test result: ok. 2 passed; 0 failed; 0 ignored;',
    'Ran 2 tests in 0.010s\n\nOK',
  ])
    assert.equal(counts(text)?.passed, 2, text)
  assert.equal(counts('the build was successful'), null)
  assert.equal(counts('# tests 0\n# pass 5\n# fail 0'), null)
  assert.equal(counts('1 failed, 7 passed in 1.10s').failed, 1)
  assert.equal(counts('1 passed, 3 skipped in 5.2s').skipped, 3)
})
test('RSpec subtracts failures and pending examples from the total', () => {
  const format = 'RSpec'
  assert.deepEqual(counts('1 example, 0 failures'), { format, passed: 1, failed: 0, skipped: 0 })
  assert.deepEqual(counts('2 examples, 1 failure'), { format, passed: 1, failed: 1, skipped: 0 })
  const output = 'Finished in 0.02 seconds\r\n\x1b[32m5 examples, 0 failures, 1 pending\x1b[0m\r\n'
  assert.deepEqual(counts(output), {
    format, passed: 4, failed: 0, skipped: 1,
  })
  assert.deepEqual(counts('3 examples, 1 failure, 1 pending\n1 example, 0 failures'), {
    format, passed: 2, failed: 1, skipped: 1,
  })
})
test('RSpec leaves empty or inconsistent summaries unverified', async () => {
  const empty = '0 examples, 0 failures'
  assert.equal(counts(empty), null)
  assert.equal(counts('1 example, 1 failure, 1 pending'), null)
  assert.equal(counts('2 examples, 0 failures, 1 error'), null)
  assert.equal(counts('2 examples, 1 failure\n3 examples, 0 failures, unknown'), null)
  assert.equal(counts('9007199254740992 examples, 0 failures'), null)
  const run = (output) =>
    runCommand(process.cwd(), js('console.log(' + JSON.stringify(output) + ')'), 5000)
  assert.equal((await run(empty)).state, 'unverified')
  assert.equal((await run('1 example, 0 failures, 1 pending')).state, 'unverified')
})
test('mocha summaries read passing, pending and failing together', () => {
  const run = (text) => {
    const c = counts(text)
    return c && [c.format, c.passed, c.failed, c.skipped]
  }
  assert.deepEqual(run('\n  5 passing (10ms)\n\n'), ['Mocha', 5, 0, 0])
  assert.deepEqual(run('\n  5 passing (2s)\n  2 pending\n\n'), ['Mocha', 5, 0, 2])
  assert.deepEqual(run('\n  0 passing (3ms)\n  1 failing\n\n  1) a\n'), ['Mocha', 0, 1, 0])
  assert.deepEqual(run('\n  5 passing (1m)\n  2 pending\n  1 failing\n\n  1) a\n'), ['Mocha', 5, 1, 2])
  // Two packages in one command.
  assert.deepEqual(run('  2 passing (4ms)\n\n  3 passing (9ms)\n  1 failing\n'), ['Mocha', 5, 1, 0])
  assert.equal(run('3 passing cars (2ms)\nall 5 passing\n  4 passing tests\n  2 pending\n  1 failing'), null)
})
test('invalid command arrays and timeouts rejected before execution', async () => {
  for (const input of ['node --test', [[]], [['']], [[null]], [['a\0']], [['test', 123]]])
    assert.throws(() => checkCommands(input))
  await assert.rejects(review({ timeout: -5 }))
})

test('pytest summaries can start with deselected tests or reruns', () => {
  assert.deepEqual(counts('=== 3 deselected, 2 passed in 0.1s ==='), {
    format: 'pytest', passed: 2, failed: 0, skipped: 0,
  })
  assert.deepEqual(counts('1 rerun, 1 failed in 1.2s'), {
    format: 'pytest', passed: 0, failed: 1, skipped: 0,
  })
})

test('plain TAP counts a completed numbered or unnumbered plan, including SKIP and TODO', () => {
  const format = 'TAP / Node'
  const mixed = 'TAP version 13\r\n1..5\r\nok 1 - first\r\nnot ok 2 - second\r\nok 3 - optional # SKIP reason\r\nnot ok 4 - pending # TODO soon\r\nok 5 - later # todo accepted\r\n'
  assert.deepEqual(counts(mixed), { format, passed: 1, failed: 1, skipped: 3 })
  assert.deepEqual(counts('ok first\nok second\n1..2\n'), { format, passed: 2, failed: 0, skipped: 0 })
  assert.deepEqual(counts('1..0 # SKIP no tests today'), { format, passed: 0, failed: 0, skipped: 0 })
})
test('plain TAP validates nested plans and counts the enclosing test point only once', () => {
  const output = [
    'ok 1 - simple',
    '# Subtest: nested',
    '    TAP version 13',
    '    # Subtest: deeper',
    '        ok 1 - check',
    '        1..1',
    '    ok 1 - deeper',
    '    ok 2 - optional # SKIP',
    '    1..2',
    'ok 2 - nested',
    '1..2',
  ].join('\n')
  assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 2, failed: 0, skipped: 0 })
  assert.equal(counts(output.replace('        1..1', '        1..2')), null)
  assert.equal(counts(output.replace('        ok 1 - check', '        not ok 1 - check')), null)
  assert.deepEqual(counts(output.replace('    ok 1 - deeper', '    not ok 1 - deeper').replace('ok 2 - nested', 'not ok 2 - nested')), {
    format: 'TAP / Node', passed: 1, failed: 1, skipped: 0,
  })
  assert.deepEqual(counts('TAP version 13\n    not ok 1 - known problem\n    1..1\nnot ok 1 - group # TODO\n1..1'), {
    format: 'TAP / Node', passed: 0, failed: 0, skipped: 1,
  })
})
test('plain TAP ignores YAML diagnostics and preserves native Node summaries', () => {
  const output = 'TAP version 13\nnot ok 1 - rejected\n  ---\n  message: |\n    ok 9 - diagnostic text\n    1..3\n  ...\n1..1\n'
  assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 0, failed: 1, skipped: 0 })
  assert.equal(counts(output.replace('  ...\n', '')), null)
  const summary = nodeTapSummary(3, 3)
  const nested = 'TAP version 13\n# Subtest: group\n    ok 1 - a\n    ok 2 - b\n    1..2\nok 1 - group\n1..1\n'
  assert.deepEqual(counts(nested + summary), { format: 'TAP / Node', passed: 3, failed: 0, skipped: 0 })
  assert.deepEqual(counts('--- PASS: TestRead (0.01s)\nok\texample.org/store\t0.010s'), {
    format: 'Go', passed: 1, failed: 0, skipped: 0,
  })
})
test('plain TAP rejects truncated, ambiguous, or contradictory output', () => {
  for (const output of [
    'TAP version 13',
    '1..2\nok 1 - first',
    'ok 1 - first',
    'ok 1 - first\nok 1 - duplicate\n1..2',
    'ok 1 - first\nok 3 - missing\n1..2',
    'ok 1 - first\n1..1\nok 2 - too many',
    'ok 1 - first\n1..1\n1..1',
    '1..1\nBail out! stopped\nok 1 - first',
    'TAP version 13\n    ok 1 - child\n    1..1\n1..1',
    'TAP version 13\n    ok 1 - child\nok 1 - parent\n1..1',
    'ok 1 - first\n1..9007199254740992',
    'ok 1 - first\n1..1\nTAP version 13\n1..2\nok 1 - second stream',
  ]) assert.equal(counts(output), null, output)
})
test('plain TAP evidence appears in reviews and incomplete commands do not pass', async (t) => {
  const run = (output) => js('console.log(' + JSON.stringify(output) + ')')
  const complete = 'TAP version 13\nok 1 - first\nok 2 - second\n1..2'
  const reviewResult = await review({ repos: sample(t).repos, commands: [run(complete)] })
  assert.equal(reviewResult.status, 'passed')
  assert.match(markdown(reviewResult), /2 passed · 0 failed · 0 skipped/)
  const incomplete = await runCommand(process.cwd(), run('1..2\nok 1 - first'), 5000)
  assert.equal(incomplete.state, 'unverified')
  assert.equal(incomplete.tests, null)
  const failed = await runCommand(process.cwd(), run('1..1\nnot ok 1 - broken'), 5000)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.tests.failed, 1)
})
test('plain TAP rejects malformed plans, indented bailouts and outdented diagnostics', () => {
  const valid = 'ok 1 - first\n1..1'
  for (const output of [
    valid + '\n2..3',
    valid + '\n0..0',
    valid + '\n1..x',
    valid + '\n\tBail out! stopped',
    valid + '\n\tok 2 - unexpected',
    'ok 1 - first\n  ---\n1..9\n  ...\n1..1',
    'TAP version 13\n    ok 1 - inner\n    Bail out! stopped\n    1..1\nok 1 - parent\n1..1',
    'TAP version 13\nok 1 - first\n1..2\n# tests 1\n# pass 1\n# fail 0',
    'TAP version 13\nok 1 - first\n1..1\nBail out! stopped\n# tests 1\n# pass 1\n# fail 0',
    'TAP version 13\nnot ok 1 - failed\n1..1\n' + nodeTapSummary(1, 1),
  ]) assert.equal(counts(output), null, output)
})
test('plain TAP diagnostics are not mistaken for another runner summary or retained in evidence', async (t) => {
  const diagnostics = [
    '3 tests completed',
    '00:01 +30: All tests passed!',
    'Passed! - Failed: 0, Passed: 5, Skipped: 0, Total: 5',
    'Tests run: 6, Failures: 0, Errors: 0, Skipped: 0',
    'Bail out! diagnostic only',
    'ok 99 - not a test point',
    '1..99',
  ]
  for (const diagnostic of diagnostics) {
    const output = 'TAP version 13\nnot ok 1 - actual error\n  ---\n  message: |\n    ' + diagnostic + '\n  ...\n1..1'
    assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 0, failed: 1, skipped: 0 }, diagnostic)
  }
  const marker = 'synthetic-private-log-marker-7296'
  const output = 'not ok 1 - ' + marker + '\n  ---\n  message: |\n    ' + marker + '\n    3 tests completed\n  ...\n1..1'
  const command = js('console.log(' + JSON.stringify(output) + ')')
  const result = await runCommand(process.cwd(), command, 5000)
  assert.equal(result.state, 'failed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 0, failed: 1, skipped: 0 })
  assert.ok(!JSON.stringify(result).includes(marker))
  const pack = await review({ repos: sample(t).repos, commands: [command] })
  assert.equal(pack.status, 'failed')
  assert.ok(!JSON.stringify(pack).includes(marker))
  assert.ok(!markdown(pack).includes(marker))
  assert.ok(!require('../lib').html(pack).includes(marker))
})


function nodeTapSummary(total, passed, failed = 0, skipped = 0, todo = 0, cancelled = 0) {
  return [
    '# tests ' + total, '# suites 0', '# pass ' + passed, '# fail ' + failed,
    '# cancelled ' + cancelled, '# skipped ' + skipped, '# todo ' + todo, '# duration_ms 1.25',
  ].join('\n')
}

test('plain TAP point counts take precedence over tape-style or arbitrary summary comments', () => {
  const format = 'TAP / Node'
  const passed = 'TAP version 13\nok 1 - actual point\n1..1\n'
  assert.deepEqual(counts(passed + '# tests 1\n# pass 1\n# ok'), { format, passed: 1, failed: 0, skipped: 0 })
  assert.deepEqual(counts(passed + '# tests 42\n# pass 42\n# fail 0'), { format, passed: 1, failed: 0, skipped: 0 })
  const mixed = 'TAP version 13\nok 1 - skipped # SKIP\nnot ok 2 - failed\n1..2\n# tests 2\n# pass 1\n# fail 1'
  assert.deepEqual(counts(mixed), { format, passed: 0, failed: 1, skipped: 1 })
})

test('native Node complete TAP streams may be concatenated with their own summaries', () => {
  const first = 'TAP version 13\nok 1 - first\n1..1\n' + nodeTapSummary(1, 1)
  const second = 'TAP version 13\nok 1 - second\nok 2 - skipped # SKIP\n1..2\n' + nodeTapSummary(2, 1, 0, 1)
  assert.deepEqual(counts(first + '\n' + second), { format: 'TAP / Node', passed: 2, failed: 0, skipped: 1 })
  assert.equal(counts(first + '\nTAP version 13\nok 1 - partial\n1..2'), null)
  assert.equal(counts(first + '\n' + second.replace('1..2', '1..3')), null)
})

test('only a real truncated capture permits a native Node TAP suffix', () => {
  const suffix = 'cut partial line\nok 1037 - test\n  ---\n  duration_ms: 0.1\n  ...\nok 1038 - test\n1..1038\n' + nodeTapSummary(1038, 1038)
  assert.equal(counts(suffix), null)
  const want = { format: 'TAP / Node', passed: 1038, failed: 0, skipped: 0 }
  assert.deepEqual(counts(suffix, true), want)
  for (const invalid of [
    suffix.replace('ok 1038', 'ok 1037'),
    suffix.replace('1..1038', '1..1039'),
    suffix.replace('ok 1038 - test', 'Bail out! stopped\nok 1038 - test'),
    suffix.replace('ok 1038 - test', 'ok - missing number'),
    suffix.replace('# cancelled 0', '# cancelled 1'),
    'TAP version 13\nok 1037 - test\nok 1038 - test\n1..1038\n' + nodeTapSummary(1038, 1038),
  ]) assert.equal(counts(invalid, true), null, invalid)
  assert.equal(counts(suffix.replace(nodeTapSummary(1038, 1038), '# tests 1038\n# pass 1038'), true), null)
})

test('native Node TAP retains its counters when real output exceeds the capture limit', { timeout: 30000 }, async (t) => {
  const r = sample(t)
  r.put('main.test.js', "const test = require('node:test')\nfor(let i=0;i<2000;i++) test('case '+i,()=>{})\n")
  const result = await runCommand(r.root, pass, 20000)
  assert.equal(result.exitCode, 0)
  assert.equal(result.state, 'passed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 2000, failed: 0, skipped: 0 })
})

test('TAP14 validates bare subtests whose first item is itself a subtest', () => {
  const output = [
    'TAP version 14',
    '        ok 1 - leaf',
    '        1..1',
    '    ok 1 - inner',
    '    1..1',
    'ok 1 - outer',
    '1..1',
  ].join('\n')
  assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 })
  assert.equal(counts(output.replace('    1..1\nok 1 - outer', 'ok 1 - outer')), null)
  assert.equal(counts(output.replace('        1..1', '        1..2')), null)
})

test('TAP14 named, unnamed, and empty subtests need matching correlated points', () => {
  const named = 'TAP version 14\n# Subtest: a # b\n    ok 1 - leaf\n    1..1\nok 1 - a \\# b\n1..1'
  const passed = { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 }
  assert.deepEqual(counts(named), passed)
  assert.deepEqual(counts(named.replace('ok 1 - a \\# b', 'ok 99 - unrelated log\nok 1 - a \\# b')), passed)
  assert.equal(counts(named.replace('ok 1 - a \\# b', 'ok 1 - unrelated')), null)
  assert.equal(counts('TAP version 14\n# Subtest: a\nok 1 - a\n1..1'), null)
  assert.deepEqual(counts('TAP version 14\n# Subtest\n    1..0\nok 1 # SKIP empty\n1..1'), {
    format: 'TAP / Node', passed: 0, failed: 0, skipped: 1,
  })
  // Native TAP13 uses a Subtest comment even for an ordinary root point.
  assert.deepEqual(counts('TAP version 13\n# Subtest: ordinary\nok 1 - ordinary\n1..1'), passed)
})

test('TAP14 permits reordered explicit point IDs but rejects duplicates or points outside the plan', () => {
  const output = 'TAP version 14\n1..3\nok 2 - b\nok 3 - c # SKIP\nnot ok 1 - a'
  assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 1, failed: 1, skipped: 1 })
  assert.deepEqual(counts('TAP version 14\nok 2\nok 1\n1..2'), {
    format: 'TAP / Node', passed: 2, failed: 0, skipped: 0,
  })
  assert.equal(counts(output.replace('not ok 1', 'not ok 2')), null)
  assert.equal(counts(output.replace('not ok 1', 'not ok 4')), null)
  assert.equal(counts('TAP version 14\nok 2\nok 3\n1..2'), null)
})

test('native footer-shaped comments cannot override TAP14 test points', () => {
  const output = 'TAP version 14\nok 1 - actual point\n1..1\n' + nodeTapSummary(3, 3)
  assert.deepEqual(counts(output), { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 })
})

test('native TAP footer cannot contradict a complete flat plan or skip-all', async () => {
  const skipAll = 'TAP version 13\n1..0 # SKIP nothing to test\n' + nodeTapSummary(3, 3)
  const flat = 'TAP version 13\nok 1 - actual point\n1..1\n' + nodeTapSummary(3, 3)
  const mismatchedSkip = 'TAP version 13\nok 1 - optional # SKIP\n1..1\n' + nodeTapSummary(1, 1)
  for (const output of [skipAll, flat, mismatchedSkip]) {
    assert.equal(counts(output), null, output)
    assert.equal(counts(output, true), null, output)
  }
  const receipt = await runCommand(process.cwd(), js('console.log(' + JSON.stringify(skipAll) + ')'), 5000)
  assert.equal(receipt.state, 'unverified')
  assert.equal(receipt.tests, null)
})

test('truncated native TAP footer cannot contradict the visible numbered root suffix', () => {
  const suffix = 'cut partial line\nok 2 - second\nok 3 - third\n1..3\n'
  assert.deepEqual(counts(suffix + nodeTapSummary(3, 3), true), {
    format: 'TAP / Node', passed: 3, failed: 0, skipped: 0,
  })
  for (const output of [
    suffix + nodeTapSummary(1, 1),
    suffix + nodeTapSummary(3, 1, 2),
    suffix.replace('ok 2 - second', 'ok 2 - second # SKIP') + nodeTapSummary(3, 3),
    suffix.replace(/ok [23]/g, 'not $&') + nodeTapSummary(3, 2, 1),
  ]) assert.equal(counts(output, true), null, output)
})

test('native Node spec reporter distinguishes actual tests from TAP-like console logs', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "require('node:test')('ordinary log',()=>console.log('ok 99 - string\\n1..99'))")
  const result = await runCommand(r.root, [process.execPath, '--test', '--test-reporter=spec', 'main.test.js'], 5000)
  assert.equal(result.state, 'passed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 })
})

test('native Node TAP ignores footer-like diagnostic prefixes before a complete stream', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "const test=require('node:test');test('ordinary log',()=>console.log('tests 3\\nsuites 0'));test('control',()=>{})")
  const result = await runCommand(r.root, pass, 5000)
  assert.equal(result.state, 'passed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 2, failed: 0, skipped: 0 })
})

test('native suite callback failure retains test counters but cannot yield a passing receipt', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "const {describe,test}=require('node:test');describe('broken suite',()=>{throw Error('expected suite failure')});test('control',()=>{})")
  const result = await runCommand(r.root, pass, 5000)
  assert.equal(result.state, 'failed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 })
  const impossibleSuccess = "TAP version 13\nnot ok 1 - suite\n  ---\n  type: 'suite'\n  ...\nok 2 - control\n1..2\n" +
    nodeTapSummary(1, 1).replace('# suites 0', '# suites 1')
  const receipt = await runCommand(r.root, js('console.log(' + JSON.stringify(impossibleSuccess) + ')'), 5000)
  assert.equal(receipt.state, 'unverified')
  assert.equal(receipt.tests, null)
})

const runStreams = (stdout, stderr, exitCode = 0) =>
  runCommand(process.cwd(), js(
    'process.stdout.write(' + JSON.stringify(stdout) + ');process.stderr.write(' +
    JSON.stringify(stderr) + ');process.exitCode=' + exitCode,
  ), 5000)

test('stderr cannot supply missing plain TAP points, plans or diagnostic closures', async () => {
  for (const [stdout, stderr] of [
    ['1..2\nok 1 - first', 'ok 2 - second'],
    ['ok 1 - first', '1..1'],
    ['not ok 1 - check\n  ---\n  message: failure', '  ...\n1..1'],
    ['', 'TAP version 13\nok 1 - stderr only\n1..1'],
  ]) {
    const result = await runStreams(stdout, stderr)
    assert.equal(result.state, 'unverified')
    assert.equal(result.tests, null)
  }
  const failed = await runStreams('1..2\nok 1 - first', 'ok 2 - second', 1)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.tests, null)
})

test('real capture truncation cannot borrow a native TAP plan or footer from stderr', async () => {
  const script = "process.stdout.write('x'.repeat(140000)+'\\nok 2 - second\\nok 3 - third');" +
    'process.stderr.write(' + JSON.stringify('1..3\n' + nodeTapSummary(3, 3)) + ')'
  const result = await runCommand(process.cwd(), js(script), 5000)
  assert.equal(result.state, 'unverified')
  assert.equal(result.tests, null)
})

test('complete stdout TAP is authoritative even with unrelated stderr diagnostics', async () => {
  const output = 'TAP version 13\nok 1 - actual result\n1..1'
  const diagnostics = 'not ok 99 - logged text\nBail out! diagnostic\n=== 8 passed in 0.1s ==='
  const result = await runStreams(output, diagnostics)
  assert.equal(result.state, 'passed')
  assert.deepEqual(result.tests, { format: 'TAP / Node', passed: 1, failed: 0, skipped: 0 })
  const failed = await runStreams(output.replace('ok 1', 'not ok 1'), diagnostics)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.tests.failed, 1)
})

test('legacy non-TAP stderr summaries still count and cannot override incomplete stdout TAP', async () => {
  const unittest = await runStreams('', 'Ran 3 tests in 0.01s\n\nOK')
  assert.equal(unittest.state, 'passed')
  assert.deepEqual(unittest.tests, { format: 'unittest', passed: 3, failed: 0, skipped: 0 })
  const node = await runStreams('', '# tests 3\n# pass 3\n# fail 0')
  assert.equal(node.state, 'passed')
  assert.deepEqual(node.tests, { format: 'TAP / Node', passed: 3, failed: 0, skipped: 0 })
  const failed = await runStreams('not ok 1 - broken\n1..1', '=== 5 passed in 0.04s ===')
  assert.equal(failed.state, 'failed')
  assert.equal(failed.tests.failed, 1)
  const incomplete = await runStreams('1..2\nok 1 - first', '=== 5 passed in 0.04s ===')
  assert.equal(incomplete.state, 'unverified')
  assert.equal(incomplete.tests, null)
})

test('isolated stderr TAP-like logs do not hide independent non-TAP summaries', async () => {
  for (const diagnostic of ['ok 1 - log message', '1..8', 'TAP version 13 (diagnostic)']) {
    const result = await runStreams('', diagnostic + '\nRan 1 test in 0.001s\n\nOK')
    assert.equal(result.state, 'passed')
    assert.deepEqual(result.tests, { format: 'unittest', passed: 1, failed: 0, skipped: 0 })
  }
  const pytest = await runStreams('=== 2 passed in 0.04s ===', 'ok 1 - log message')
  assert.deepEqual(pytest.tests, { format: 'pytest', passed: 2, failed: 0, skipped: 0 })
  const failed = await runStreams('test result: FAILED. 1 passed; 1 failed; 0 ignored;', 'ok 1 - log message', 1)
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.tests, { format: 'Rust', passed: 1, failed: 1, skipped: 0 })
})

test('credible or ambiguous TAP streams remain unverified despite a legacy passing summary', async () => {
  const summary = 'Ran 1 test in 0.001s\n\nOK'
  for (const diagnostic of [
    'TAP version 13',
    'ok 1 - first\nok 2 - second',
    'ok 1 - first\n1..1',
    '1..0 # SKIP empty',
    'not ok 1 - broken',
    'Bail out! stopped',
  ]) {
    const result = await runStreams(summary, diagnostic)
    assert.equal(result.state, 'unverified')
    assert.equal(result.tests, null)
  }
  const counters = await runStreams('', 'ok 1 - partial\n# tests 3\n# pass 3\n# fail 0')
  assert.equal(counters.state, 'unverified')
  assert.equal(counters.tests, null)
  const incomplete = await runStreams('ok 1 - partial', summary)
  assert.equal(incomplete.state, 'unverified')
  assert.equal(incomplete.tests, null)
})
