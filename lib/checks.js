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
// Plain TAP has a plan and test points, but it need not have Node's summary.
// A subtest is represented by its enclosing point; check its own plan without
// counting both the child assertions and the parent result in the receipt.
const tapEvidence = /^(?:TAP version\b|\d+\.\.|(?:not )?ok[ \t]+\d+(?=[ \t]|$)|[ \t]*Bail out!)/i
function plainTap(lines, rootOffset = 0, requireRootNumbers = false, details = false) {
  if (!lines.some((line) => tapEvidence.test(line))) return undefined
  const scope = () => ({
    count: 0, passed: 0, failed: 0, skipped: 0, plan: null, child: null, version: false,
    expectedChild: undefined, ids: new Set(), maxId: 0, failedSuites: 0, lastFailed: false,
  })
  const stack = [scope()]
  stack[0].count = rootOffset
  const complete = (s) => s.plan === s.count && s.maxId <= s.plan && !s.child && s.expectedChild === undefined
  let yamlIndent = null, yamlScope = null
  let tap14 = false, nested = false
  const unescapeDescription = (s) => s.replace(/\\([\\#])/g, '$1')
  for (const raw of lines) {
    const indentation = raw.match(/^[ \t]*/)[0]
    const indent = indentation.length
    const line = raw.slice(indent).trimEnd()
    // YAML diagnostic blocks may themselves contain lines that look like TAP.
    if (yamlIndent !== null) {
      if (indent === yamlIndent && line === '...') {
        yamlIndent = null
        yamlScope = null
      } else if (line && indent < yamlIndent) return null
      else if (indent === yamlIndent && yamlScope?.lastFailed && line === "type: 'suite'") {
        // Node excludes failed suite containers from its test counters.
        yamlScope.failedSuites++
        yamlScope.lastFailed = false
      }
      continue
    }
    if (line === '---' && indent > (stack.length - 1) * 4 && stack.at(-1).count > 0) {
      if (indentation.includes('\t')) return null
      yamlIndent = indent
      yamlScope = stack.at(-1)
      continue
    }
    if (/^Bail out!/i.test(line)) return null
    const version = /^TAP version (?:13|14)$/i.test(line)
    const plan = line.match(/^1\.\.(\d+)(?:[ \t]+#.*)?$/)
    const point = line.match(/^(not ok|ok)(?:[ \t]+(\d+)(?=[ \t]|$))?(?=$|[ \t])(.*)$/i)
    // TAP14 defines subtest comments as structure. Node's TAP13 reporter
    // also uses them for ordinary tests; keep those comments informational.
    const subtest = tap14 && line.match(/^# Subtest(?:: (.*))?$/)
    if (!version && !plan && !point && !subtest) {
      if (/^(?:TAP version\b|\d+\.\.)/i.test(line)) return null
      continue
    }
    if (indent % 4 || indentation.includes('\t')) return null
    const depth = indent / 4
    // Close only complete child streams; each must have a corresponding parent point.
    while (stack.length - 1 > depth) {
      const child = stack.pop()
      const parent = stack.at(-1)
      if (!complete(child) || parent.child) return null
      parent.child = child
    }
    // A subtest's first line can itself introduce another subtest. Every
    // resulting scope still needs its own plan and correlated parent point.
    while (depth >= stack.length) {
      const parent = stack.at(-1)
      if (parent.child || parent.plan === parent.count) return null
      nested = true
      stack.push(scope())
    }
    const current = stack.at(-1)
    if (version) {
      if (current.version || current.plan !== null || current.count || current.child) return null
      current.version = true
      if (!depth && /^TAP version 14$/i.test(line)) tap14 = true
    } else if (subtest) {
      if (current.expectedChild !== undefined || current.child || current.plan === current.count) return null
      current.expectedChild = unescapeDescription(subtest[1] || '')
    } else if (plan) {
      if (current.plan !== null || current.child || current.expectedChild !== undefined) return null
      current.plan = +plan[1]
      if (!Number.isSafeInteger(current.plan) || current.maxId > current.plan || (current.count && current.plan !== current.count)) return null
    } else {
      const ok = point[1].toLowerCase() === 'ok'
      const skipped = /[ \t]+#[ \t]*(?:SKIP|TODO)(?:[ \t]|$)/i.test(point[3])
      if (current.expectedChild !== undefined) {
        const description = point[3].replace(/[ \t]+#[ \t]*(?:SKIP|TODO)(?:[ \t]|$).*$/i, '').trim().replace(/^-(?:[ \t]+|$)/, '')
        // A named TAP14 child ends only at its matching parent point.
        if (unescapeDescription(description) !== current.expectedChild) continue
        if (!current.child) return null
        current.expectedChild = undefined
      }
      if (current.plan !== null && current.count >= current.plan) return null
      current.count++
      if (!Number.isSafeInteger(current.count)) return null
      if (requireRootNumbers && depth === 0 && point[2] === undefined) return null
      if (tap14) {
        // TAP14 permits uniquely numbered points in any order.
        const id = point[2] === undefined ? current.count : +point[2]
        if (!Number.isSafeInteger(id) || id < 1 || current.ids.has(id) || (current.plan !== null && id > current.plan)) return null
        current.ids.add(id)
        current.maxId = Math.max(current.maxId, id)
      } else if (point[2] !== undefined && +point[2] !== current.count) return null
      if (current.child?.failed && ok && !skipped) return null
      current.child = null
      current.lastFailed = !ok && !skipped
      current[skipped ? 'skipped' : ok ? 'passed' : 'failed']++
    }
  }
  if (yamlIndent !== null || stack.length !== 1 || !complete(stack[0])) return null
  const { passed, failed, skipped } = stack[0]
  const result = { format: 'TAP / Node', passed, failed, skipped }
  return details ? { ...result, rootCount: stack[0].count, nested, failedSuites: stack[0].failedSuites } : result
}
// Node's TAP reporter has an ordered footer including suite, cancellation,
// skip and TODO counts. Other TAP producers can use # tests/pass/fail as
// different kinds of comments; only this native footer replaces point counts.
function nodeTapFooter(lines, index, prefix = '#') {
  const labels = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
  const metrics = labels.map((label, offset) =>
    lines[index + offset]?.match(new RegExp('^' + prefix + ' ' + label + ' (\\d+)\\s*$')),
  )
  if (metrics.some((m) => !m) ||
    !new RegExp('^' + prefix + ' duration_ms \\d+(?:\\.\\d+)?\\s*$').test(lines[index + labels.length] || ''))
    return null
  const [total, suites, passed, failed, cancelled, skipped, todo] = metrics.map((m) => +m[1])
  if (!metrics.every((m) => Number.isSafeInteger(+m[1])) || passed + failed + cancelled + skipped + todo !== total)
    return null
  return { total, suites, passed, failed, cancelled, skipped: cancelled + skipped + todo }
}
// runCommand retains a bounded tail of stdout. A true truncated native Node
// stream may lack its first points; validate the visible numbered root suffix
// through the plan instead of mistaking truncation for a failed test run.
function truncatedNodeTap(lines) {
  // A visible beginning/abort is not proof of a missing prefix, even if the
  // retained output was cut elsewhere. Never use truncation to excuse it.
  if (/^(?:TAP version\b|\d+\.\.)/i.test(lines[0] || '') || /^\s*Bail out!/i.test(lines[0] || ''))
    return null
  // The first retained line may have been cut through its middle.
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*Bail out!/i.test(line) || /^(?:TAP version\b|\d+\.\.)/i.test(line)) return null
    const m = line.match(/^(?:not )?ok[ \t]+(\d+)(?=[ \t]|$)/i)
    if (!m) continue
    const first = +m[1]
    if (!Number.isSafeInteger(first) || first < 1) return null
    return plainTap(lines.slice(i), first - 1, true, true)
  }
  return null
}
function nativeNodeTap(lines, stdoutTruncated, allowFailedSuite) {
  let start = 0, seen = false, passed = 0, failed = 0, skipped = 0
  for (let i = 0; i < lines.length; i++) {
    if (!/^# tests\b/.test(lines[i]) || !/^# suites\b/.test(lines[i + 1] || '')) continue
    const summary = nodeTapFooter(lines, i)
    const stream = lines.slice(start, i)
    const complete = plainTap(stream, 0, false, true)
    // Footer-looking diagnostics before a stream ends are not its summary.
    if (!summary) {
      if (complete) return null
      continue
    }
    const tap = complete || (!seen && stdoutTruncated ? truncatedNodeTap(stream) : null)
    if (!tap) continue
    if (tap.failed && !summary.failed && !summary.cancelled &&
      !(allowFailedSuite && tap.failedSuites === tap.failed && summary.suites >= tap.failedSuites)) return null
    // A full empty plan cannot report executed tests. For a full flat native
    // stream without suites, the points and footer must agree. Nested suites
    // report different totals by design; retained suffixes lack their prefix.
    if (complete && !tap.rootCount && (summary.total || summary.suites)) return null
    if (!summary.suites && (
      tap.rootCount > summary.total || tap.passed > summary.passed ||
      tap.failed > summary.failed + summary.cancelled || tap.skipped > summary.skipped - summary.cancelled
    )) return null
    if (complete && !tap.nested && !summary.suites && (
      tap.rootCount !== summary.total || tap.passed !== summary.passed ||
      tap.failed !== summary.failed + summary.cancelled || tap.skipped !== summary.skipped - summary.cancelled
    )) return null
    seen = true
    passed += summary.passed
    failed += summary.failed
    skipped += summary.skipped
    i += 7
    start = i + 1
  }
  if (!seen) return undefined
  if (plainTap(lines.slice(start)) !== undefined || !Number.isSafeInteger(passed + failed + skipped)) return null
  return { format: 'TAP / Node', passed, failed, skipped }
}
// The native spec reporter's ordered info footer is distinct from TAP.
// Its console logs and test descriptions can include raw TAP-like lines.
function nativeNodeSpec(lines) {
  let seen = false, passed = 0, failed = 0, skipped = 0
  for (let i = 0; i < lines.length; i++) {
    const prefix = lines[i].match(/^(ℹ|i) tests\b/)?.[1]
    if (!prefix || !lines[i + 1]?.startsWith(prefix + ' suites ')) continue
    const summary = nodeTapFooter(lines, i, prefix)
    if (!summary) continue
    seen = true
    passed += summary.passed
    failed += summary.failed
    skipped += summary.skipped
    i += 7
  }
  if (!seen) return undefined
  if (!Number.isSafeInteger(passed + failed + skipped)) return null
  return { format: 'TAP / Node', passed, failed, skipped }
}
function nodeCounters(text) {
  const values = (label) =>
    [...text.matchAll(new RegExp('^(?:#|ℹ|i)\\s+' + label + '\\s+(\\d+)\\s*$', 'gm'))].map((m) => +m[1])
  const totals = values('tests'), passes = values('pass'), failures = values('fail')
  if (!totals.length && !passes.length && !failures.length) return undefined
  if (totals.length && passes.length === totals.length && failures.length === totals.length) {
    const sum = (a) => a.reduce((x, y) => x + y, 0)
    const passed = sum(passes), failed = sum(failures), total = sum(totals)
    if (passed + failed <= total)
      return { format: 'TAP / Node', passed, failed, skipped: total - passed - failed }
  }
  return null
}
// Keep a short tail in memory only. Unsupported or ambiguous summaries
// remain unverified even when a process exits successfully.
function counts(output, stdoutTruncated = false, allowFailedSuite = true, stderr = '') {
  let clean = output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  let text = clean.replace(/\r/g, '')
  let lines = text.split('\n')
  if (!lines.some((line) => /^TAP version\b/i.test(line))) {
    const spec = nativeNodeSpec(lines)
    if (spec !== undefined) return spec
  }
  const tap = plainTap(lines)
  // Recognize TAP before other runners: diagnostics may contain their summary
  // text. Keep only Node's actual native footer, not arbitrary TAP comments.
  if (tap !== undefined) {
    // TAP14 producers may use Node-footer-shaped comments for diagnostics.
    if (lines.some((line) => /^TAP version 14\s*$/i.test(line))) return tap
    const native = nativeNodeTap(lines, stdoutTruncated, allowFailedSuite)
    return native === undefined ? tap : native
  }
  const cleanStderr = stderr.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
  // TAP requires a single stream. Never complete its plan, points or native
  // footer using stderr; other runner summaries retain their legacy behavior.
  const stderrLines = cleanStderr.replace(/\r/g, '').split('\n')
  const stderrTap = plainTap(stderrLines)
  if (stderrTap !== undefined) {
    // A lone TAP-like stderr log must not hide an independent non-TAP
    // summary. Complete transcripts, multiple markers, explicit headers,
    // failed points and bailouts remain ambiguous and cannot certify a pass.
    const markers = stderrLines.filter((line) => tapEvidence.test(line.trimStart()))
    if (stderrTap || markers.length !== 1 ||
      /^(?:TAP version \d+\s*$|not ok\b|Bail out!)/i.test(markers[0].trimStart())) return null
  }
  clean += '\n' + cleanStderr
  text = clean.replace(/\r/g, '')
  lines = text.split('\n')
  const dart = flutterOrDart(clean)
  if (dart !== undefined) return dart
  const runtime = bunOrDeno(text)
  if (runtime) return runtime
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
  // Node's generic counters must not certify incomplete stderr TAP.
  const node = stderrTap === undefined ? nodeCounters(text) : null
  if (node) return node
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
  if (/^Ran \d+ tests? in [\d.]+s$/m.test(text) && /^OK(?: \(.*\))?$/m.test(text)) {
    const total = +text.match(/^Ran (\d+) tests? in/m)[1],
      skip = +(text.match(/skipped=(\d+)/)?.[1] || 0) + +(text.match(/expected failures=(\d+)/)?.[1] || 0)
    return { format: 'unittest', passed: total - skip, failed: 0, skipped: skip }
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
      stdoutTruncated = false,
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
      const tests = counts(stdout, stdoutTruncated, exitCode !== 0, stderr)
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
        if (stdout.length + s.length > 131072) stdoutTruncated = true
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
