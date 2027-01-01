'use strict'
const { spawn } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const { scrub } = require('./util')
function checkCommands(commands) {
  if (
    !Array.isArray(commands) ||
    commands.length > 20 ||
    commands.some(
      (a) =>
        !Array.isArray(a) ||
        !a.length ||
        !a[0] ||
        a.length > 128 ||
        a.some((s) => typeof s !== 'string' || s.includes('\0') || s.length > 8192),
    )
  )
    throw new Error('Use up to 20 nonempty JSON argument arrays, for example ["node","--test"].')
}
function commandLabel(args) {
  const shown = [scrub(args[0])]
  for (let i = 1; i < args.length; i++) {
    const a = args[i],
      before = args[i - 1]
    if (
      /^(?:-e|--eval|-c|--command|--password|--secret|--key|--token|--auth|-p|--api-key)$/i.test(before)
    )
      shown.push('[hidden]')
    else if (/^(?:--?[\w.-]+|[\w.\/:@-]+)$/.test(a) && a.length <= 150) shown.push(scrub(a))
    else if (a.includes('=')) shown.push(scrub(a.split('=')[0]) + '=[hidden]')
    else shown.push('[argument]')
  }
  return shown.join(' ').slice(0, 512)
}
// Bun prints " 2 pass", " 1 skip", " 1 todo" and " 0 fail" on lines of their own, then "Ran 4 tests across 1 file."
// Deno prints "ok | 3 passed (2 steps) | 0 failed | 1 ignored (9ms)".
function bunOrDeno(text) {
  const total = (re) => [...text.matchAll(re)].reduce((n, m) => n + +m[1], 0)
  if (/^Ran \d+ tests? across \d+ files?\./m.test(text) && /^ \d+ fail$/m.test(text))
    return {
      format: 'Bun',
      passed: total(/^ (\d+) pass$/gm),
      failed: total(/^ (\d+) fail$/gm),
      skipped: total(/^ (\d+) (?:skip|todo)$/gm),
    }
  const deno = [...text.matchAll(/^(?:ok|FAILED) \| (\d+) passed(?: \([^)]*\))? \| (\d+) failed\b(.*)$/gm)]
  if (!deno.length) return null
  const add = (n) => deno.reduce((sum, m) => sum + n(m), 0)
  return {
    format: 'Deno',
    passed: add((m) => +m[1]),
    failed: add((m) => +m[2]),
    skipped: add((m) => +(m[3].match(/\| (\d+) ignored/)?.[1] || 0)),
  }
}
function flutterOrDart(text) {
  let final, complete = false
  let signature
  const interrupted = /^(?:No tests ran\.|(?:Test run )?(?:was )?(?:interrupted|cancelled|canceled|aborted|terminated)(?: by .+)?[.!]?|Caught SIG(?:INT|TERM|KILL).*)$/i
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim()
    const progress = line.match(/^\d{2,}:[0-5]\d \+(\d+)(?: ~(\d+))?(?: -(\d+))?: ?(.*)$/)
    if (!progress) {
      if (final && interrupted.test(line)) return null
      continue
    }
    const summary = progress[4].match(
      /^(All tests passed!|All other tests passed!|All tests skipped\.|Some tests failed\.)(?: \((\d+) flaky\))?$/,
    )
    complete = Boolean(summary)
    if (!summary) continue
    const passed = +progress[1], skipped = +(progress[2] || 0), failed = +(progress[3] || 0), flaky = +(summary[2] || 0)
    if (!Number.isSafeInteger(passed + skipped + failed) || flaky > passed) return null
    if (summary[1] === 'Some tests failed.') {
      if (!failed) return null
    } else {
      if (failed) return null
      if (summary[1] === 'All tests skipped.') {
        if (passed) return null
      } else if (!passed || (summary[1] === 'All other tests passed!' && !skipped)) return null
    }
    const current = [summary[1], passed, skipped, failed, flaky].join(':')
    if (signature && signature !== current) return null
    signature = current
    final = { format: 'Flutter / Dart', passed, failed, skipped, ...(flaky ? { flaky } : {}) }
  }
  if (!final) return undefined
  return complete ? final : null
}
// Keep a short tail in memory only. Unsupported or ambiguous summaries
// remain unverified even when a process exits successfully.
function counts(output) {
  const clean = output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  const dart = flutterOrDart(clean)
  if (dart !== undefined) return dart
  const text = clean.replace(/\r/g, '')
  const lines = text.split('\n')
  const runtime = bunOrDeno(text)
  if (runtime) return runtime
  const values = (label) =>
    [...text.matchAll(new RegExp('^(?:#|ℹ|i)\\s+' + label + '\\s+(\\d+)\\s*$', 'gm'))].map((m) => +m[1])
  const sum = (a) => a.reduce((x, y) => x + y, 0)
  // dotnet test prints one line for each test project, for example
  // "Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 9 ms - App.Tests.dll (net8.0)".
  const dotnet = [
    ...text.matchAll(
      /^\s*(?:Passed|Failed|Skipped)!\s+- Failed:\s*(\d+), Passed:\s*(\d+), Skipped:\s*(\d+), Total:\s*\d+\b/gm,
    ),
  ]
  if (dotnet.length) {
    const column = (n) => sum(dotnet.map((m) => +m[n]))
    return { format: 'dotnet test', passed: column(2), failed: column(1), skipped: column(3) }
  }
  // Surefire reports totals per module. A trailing class timing means
  // the last module's summary is missing.
  const surefirePrefix = /^\s*(?:\[(?:INFO|WARNING|ERROR)\]\s*)?Tests run:\s*/
  const surefire = lines.filter((line) => surefirePrefix.test(line))
  if (surefire.length) {
    if (surefire.at(-1).includes('Time elapsed:')) return null
    let total = 0
    let failed = 0
    let skipped = 0
    for (const line of surefire) {
      if (line.includes('Time elapsed:')) continue
      const m = line
        .replace(surefirePrefix, '')
        .match(/^(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)\s*$/)
      if (!m) return null
      const [run, failures, errors, skips] = m.slice(1).map(Number)
      if (failures + errors + skips > run) return null
      total += run
      failed += failures + errors
      skipped += skips
    }
    if (!Number.isSafeInteger(total)) return null
    return { format: 'Maven Surefire', passed: total - failed - skipped, failed, skipped }
  }
  // Gradle prints one summary for each test task, for example
  // "5 tests completed, 1 failed, 1 skipped". Passed is what is left
  // after the failed and skipped tests come out of the total.
  const gradle = lines.filter((line) => /^\s*\d+ tests? completed\b/.test(line))
  if (gradle.length) {
    let total = 0
    let failed = 0
    let skipped = 0
    for (const line of gradle) {
      const m = line.match(/^\s*(\d+) tests? completed(?:, (\d+) failed)?(?:, (\d+) skipped)?\s*$/)
      if (!m) return null
      const run = +m[1]
      const failures = +(m[2] || 0)
      const skips = +(m[3] || 0)
      if (!run || failures + skips > run) return null
      total += run
      failed += failures
      skipped += skips
    }
    if (!Number.isSafeInteger(total)) return null
    return { format: 'Gradle', passed: total - failed - skipped, failed, skipped }
  }
  const totals = values('tests')
  if (
    totals.length &&
    values('pass').length === totals.length &&
    values('fail').length === totals.length
  ) {
    const passed = sum(values('pass')),
      failed = sum(values('fail')),
      total = sum(totals)
    if (passed + failed <= total)
      return { format: 'TAP / Node', passed, failed, skipped: total - passed - failed }
  }
  // cargo nextest prints "Summary [   1.011s] 5 tests run: 2 passed (1 slow), 2 failed, 1 timed out, 1 skipped".
  const nextest = [
    ...text.matchAll(/^\s*(?:Summary \[\s*[\d.]+s\]\s+)?(?:\d+\/)?\d+ tests? run: (\d+ passed\b.*)$/gm),
  ].map((m) => m[1].replace(/\([^)]*\)/g, ''))
  if (nextest.length) {
    const metric = (k) => sum(nextest.map((l) => +(l.match(new RegExp('(\\d+) ' + k + '\\b'))?.[1] || 0)))
    return {
      format: 'cargo-nextest',
      passed: metric('passed'),
      failed: metric('failed') + metric('exec failed') + metric('timed out'),
      skipped: metric('skipped'),
    }
  }
  const summaries = lines.filter((l) => /^\s*test result: (?:ok|FAILED)\. \d+ passed;/.test(l))
  if (summaries.length) {
    const metric = (k) => sum(summaries.map((l) => +(l.match(new RegExp('(\\d+) ' + k))?.[1] || 0)))
    return {
      format: 'Rust',
      passed: metric('passed'),
      failed: metric('failed'),
      skipped: metric('ignored'),
    }
  }
  // Mocha prints "2 passing (4ms)", then "1 pending" and "1 failing" if there are any.
  const mocha = lines.flatMap((l, i) => {
    const passing = l.match(/^\s+(\d+) passing \(\d+(?:ms|[smhd])\)\s*$/)
    if (!passing) return []
    const pending = lines[i + 1]?.match(/^\s+(\d+) pending\s*$/)
    const failing = lines[i + (pending ? 2 : 1)]?.match(/^\s+(\d+) failing\s*$/)
    return [{ passed: +passing[1], failed: +(failing?.[1] || 0), skipped: +(pending?.[1] || 0) }]
  })
  if (mocha.length) {
    const add = (k) => sum(mocha.map((run) => run[k]))
    return { format: 'Mocha', passed: add('passed'), failed: add('failed'), skipped: add('skipped') }
  }
  // RSpec includes failures and pending examples in each run's total.
  const rspec = lines.filter((line) => /^\s*\d+ examples?,/.test(line))
  if (rspec.length) {
    let total = 0
    let failed = 0
    let skipped = 0
    for (const line of rspec) {
      const m = line.match(/^\s*(\d+) examples?, (\d+) failures?(?:, (\d+) pending)?\s*$/)
      if (!m) return null
      const examples = +m[1], failures = +m[2], pending = +(m[3] || 0)
      if (!examples || failures + pending > examples) return null
      total += examples
      failed += failures
      skipped += pending
    }
    if (!Number.isSafeInteger(total)) return null
    return { format: 'RSpec', passed: total - failed - skipped, failed, skipped }
  }
  const suites = lines.filter((l) =>
    /^\s*Tests(?:\s*:|\s{2,})\s*\d+ (?:passed|failed|skipped|todo)/.test(l),
  )
  // PHPUnit prints "OK (5 tests, 12 assertions)" if there is nothing else to say. Otherwise it prints, for example,
  // "Tests: 7, Assertions: 3, Errors: 1, Failures: 1, Skipped: 1, Incomplete: 1." without the zeros.
  const phpunit = lines.flatMap((l) => {
    const ok = l.match(/^OK \((\d+) tests?, \d+ assertions?\)\s*$/)
    const all = ok || l.match(/^Tests: (\d+), Assertions: \d+(?:, [A-Z][\w ]*: \d+)*\.\s*$/)
    if (!all) return []
    const n = (k) => +(l.match(new RegExp(', ' + k + ': (\\d+)'))?.[1] || 0)
    const failed = n('Errors') + n('Failures'),
      skipped = n('Skipped') + n('Incomplete')
    return [{ passed: Math.max(0, +all[1] - failed - skipped), failed, skipped }]
  })
  if (phpunit.length) {
    const add = (k) => sum(phpunit.map((run) => run[k]))
    return { format: 'PHPUnit', passed: add('passed'), failed: add('failed'), skipped: add('skipped') }
  }
  const pytest = lines.filter((l) =>
    /^(?:=+\s*)?\d+ (?:passed|failed|skipped|errors?|xfailed|deselected|rerun|warnings?).*\bin [\d.]+s\b/.test(l),
  )
  // Playwright prints one line for each result, for example "  1 flaky", "  2 skipped" and "  5 passed (3.2s)".
  // Under failed and flaky it lists the tests, which start further to the right.
  const playwright = lines.flatMap((l) => {
    const m = l.match(
      /^ {2}(\d+) (?:(passed) \([\d.]+(?:ms|[smhd])\)|(failed|flaky|interrupted|skipped|did not run))\s*$/,
    )
    return m ? [[m[2] || m[3], +m[1]]] : []
  })
  if (playwright.some(([k]) => ['passed', 'failed', 'flaky', 'interrupted'].includes(k))) {
    const n = (...keys) => sum(playwright.map(([k, v]) => (keys.includes(k) ? v : 0)))
    return {
      format: 'Playwright',
      passed: n('passed'),
      failed: n('failed', 'interrupted'),
      skipped: n('skipped', 'did not run'),
      ...(n('flaky') ? { flaky: n('flaky') } : {}),
    }
  }
  const rows = suites.length ? suites : pytest
  if (rows.length) {
    const n = (k) => sum(rows.map((l) => +(l.match(new RegExp('(\\d+) ' + k + '\\b'))?.[1] || 0)))
    return {
      format: suites.length ? 'Jest / Vitest' : 'pytest',
      passed: n('passed'),
      failed: n('failed') + n('errors?'),
      skipped: n('skipped') + n('todo') + n('xfailed') + n('xpassed'),
    }
  }
  // For example "Ran 3 tests in 0.001s", then "OK" or "FAILED (failures=1, skipped=1)".
  const ran = text.match(/^Ran (\d+) tests? in [\d.]+s$/m)
  const end = text.match(/^FAILED \((.*)\)$/m) || text.match(/^OK(?: \((.*)\))?$/m)
  if (ran && end) {
    // Split into names first, because "expected failures=1" also contains "failures=1".
    const result = Object.fromEntries((end[1] || '').split(', ').map((part) => part.split('=')))
    const n = (k) => +(result[k] || 0)
    const failed = n('failures') + n('errors') + n('unexpected successes'),
      skipped = n('skipped') + n('expected failures')
    // One test can fail in several subtests, so there can be more failures than tests.
    return { format: 'unittest', passed: Math.max(0, +ran[1] - failed - skipped), failed, skipped }
  }
  // Go's package summary has no test counts. Count each verbose result once,
  // including indented subtests, without treating benchmarks as tests.
  const go = { PASS: 0, FAIL: 0, SKIP: 0 }
  for (const line of lines) {
    const result = line.match(
      /^\s*--- (PASS|FAIL|SKIP): (?:Test|Example|Fuzz)\S* \(\d+(?:\.\d+)?s\)\s*$/,
    )
    if (result) go[result[1]]++
  }
  if (go.PASS || go.FAIL || go.SKIP)
    return { format: 'Go', passed: go.PASS, failed: go.FAIL, skipped: go.SKIP }
  return null
}
function runCommand(root, argv, timeout, signal) {
  checkCommands([argv])
  const startedAt = new Date().toISOString(),
    start = performance.now()
  let exe = argv[0],
    args = argv.slice(1)
  if (process.platform === 'win32' && /^(?:npm|npx)(?:\.cmd)?$/i.test(exe)) {
    const path = require('node:path')
    // The editor host executable is Code.exe. Resolve a real Node install
    // instead of giving cmd.exe an interpolated argument string.
    const exists = require('node:fs').existsSync
    const script = exe.toLowerCase().startsWith('npx') ? 'npx-cli.js' : 'npm-cli.js'
    for (const dir of [
      path.dirname(process.execPath),
      ...(process.env.PATH || '').split(path.delimiter),
    ]) {
      if (!path.isAbsolute(dir)) continue
      const npm = path.join(dir, 'node_modules', 'npm', 'bin', script)
      const node = path.join(dir, 'node.exe')
      if (exists(npm) && exists(node)) {
        exe = node
        args = [npm, ...args]
        break
      }
    }
  }
  return new Promise((resolve) => {
    let stdout = '',
      stderr = '',
      stopped = '',
      done = false,
      child,
      timer,
      killTimer
    function finish(exitCode, exitSignal, error) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      const tests = counts(stdout + '\n' + stderr)
      const state =
        stopped ||
        (error
          ? 'error'
          : exitCode !== 0 || tests?.failed
            ? 'failed'
            : tests?.passed > 0 && !tests.flaky
              ? 'passed'
              : 'unverified')
      resolve({
        command: commandLabel(argv),
        startedAt,
        durationMs: Math.round(performance.now() - start),
        exitCode,
        signal: exitSignal,
        state,
        tests,
        ...(error ? { error: error.code || 'SPAWN_ERROR' } : {}),
      })
    }
    function stop(reason) {
      if (done || stopped) return
      stopped = reason
      if (child?.pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            }).on('error', () => child.kill())
          } else process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      killTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        finish(null, null)
      }, 1500)
    }
    const abort = () => stop('cancelled')
    if (signal?.aborted) {
      stopped = 'cancelled'
      return finish(null, null)
    }
    try {
      const env = { ...process.env, NO_COLOR: '1' }
      for (const key of [
        'GITHUB_OUTPUT',
        'GITHUB_ENV',
        'GITHUB_PATH',
        'GITHUB_STEP_SUMMARY',
        'GITHUB_STATE',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'NODE_AUTH_TOKEN',
        'OVSX_PAT',
        'VSCE_PAT',
        'NPM_TOKEN',
        'ELECTRON_RUN_AS_NODE',
        'NODE_TEST_CONTEXT',
      ])
        delete env[key]
      child = spawn(exe, args, {
        cwd: root,
        env,
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      timer = setTimeout(() => stop('timeout'), timeout)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.setEncoding('utf8').on('data', (s) => {
        stdout = (stdout + s).slice(-131072)
      })
      child.stderr.setEncoding('utf8').on('data', (s) => {
        stderr = (stderr + s).slice(-131072)
      })
      child.once('error', (e) => finish(null, null, e))
      child.once('close', (code, sig) => finish(code, sig))
    } catch (e) {
      finish(null, null, e)
    }
  })
}
module.exports = { runCommand, counts, checkCommands }
