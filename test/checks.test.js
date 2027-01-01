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

test('unittest summaries report counts when tests fail', () => {
  const run = (total, end) => {
    const c = counts(`.F\nRan ${total} tests in 0.001s\n\n${end}\n`)
    return [c.format, c.passed, c.failed, c.skipped]
  }
  assert.deepEqual(run(3, 'FAILED (failures=1)'), ['unittest', 2, 1, 0])
  assert.deepEqual(run(5, 'FAILED (failures=1, errors=2, skipped=1)'), ['unittest', 1, 3, 1])
  assert.deepEqual(run(4, 'FAILED (errors=1, expected failures=1)'), ['unittest', 2, 1, 1])
  assert.deepEqual(run(2, 'FAILED (unexpected successes=1)'), ['unittest', 1, 1, 0])
  // Three subtests of one test failed, and a class that could not be set up ran no tests.
  assert.deepEqual(run(1, 'FAILED (failures=3)'), ['unittest', 0, 3, 0])
  assert.deepEqual(run(0, 'FAILED (errors=1)'), ['unittest', 0, 1, 0])
  assert.deepEqual(run(4, 'OK (skipped=1, expected failures=1)'), ['unittest', 2, 0, 2])
})
