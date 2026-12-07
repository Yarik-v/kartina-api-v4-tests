import type { FullConfig, FullResult, Reporter, Suite, TestError } from '@playwright/test/reporter';
import {
  LIST_ONLY,
  collectRunSummary,
  describeFlaky,
  describeTargets,
  formatRunError,
  lastAttemptErrors,
  lastAttemptStdout,
  lastAttemptTracePath,
  runVerdict,
  skippedByReason,
  traceHasSessionCookies,
} from './runSummary';

/**
 * Terminal reporter for local runs: a summary, then full detail only for failed tests
 * and one line per `known-issue`. Errors outside tests are printed too, and a cut-short
 * or all-skipped run never reads as passed (see `runVerdict`). The HTML twin is
 * `./htmlReport.ts`; a failed test's trace path is printed for `playwright show-trace`.
 */
export default class FailuresOnlyReporter implements Reporter {
  private startedAt = new Date();
  private rootSuite!: Suite;
  private runErrors: TestError[] = [];

  onBegin(_config: FullConfig, suite: Suite): void {
    this.startedAt = new Date();
    this.rootSuite = suite;
    if (LIST_ONLY) {
      const tests = suite.allTests();
      for (const test of tests) console.log(`  ${test.titlePath().filter(Boolean).join(' › ')}`);
      console.log(`Total: ${tests.length} tests`);
      return;
    }
    console.log(`\nRun started: ${this.startedAt.toLocaleString()} (${describeTargets(suite)})`);
  }

  onError(error: TestError): void {
    this.runErrors.push(error);
  }

  onEnd(result: FullResult): void {
    if (LIST_ONLY) {
      for (const error of this.runErrors) console.log(`\n${formatRunError(error)}`);
      return;
    }
    const summary = collectRunSummary(this.rootSuite, this.startedAt);
    const { tests, passed, skippedTests, notRun, flakyTests, failures, knownIssues, durationSec } = summary;
    const verdict = runVerdict(summary, result.status, this.runErrors.length);

    console.log(
      `${tests.length} tests — ${passed} passed, ${skippedTests.length} skipped, ${failures.length} failed` +
        (notRun > 0 ? `, ${notRun} never ran` : '') +
        (flakyTests.length > 0 ? `, ${flakyTests.length} flaky` : '') +
        (knownIssues.length > 0 ? `, ${knownIssues.length} known issue(s)` : '') +
        ` (${durationSec}s)\n`,
    );

    if (this.runErrors.length > 0) {
      console.log(`ERRORS OUTSIDE TESTS (${this.runErrors.length}) — e.g. a spec file that failed to load:`);
      for (const error of this.runErrors) {
        console.log(`\n${'='.repeat(80)}`);
        for (const line of formatRunError(error).split('\n')) console.log(`  ${line}`);
      }
      console.log(`${'='.repeat(80)}\n`);
    }

    if (flakyTests.length > 0) {
      console.log(`FLAKY — failed, then passed on a retry (${flakyTests.length}):`);
      for (const test of flakyTests) {
        const { attempts, firstError } = describeFlaky(test);
        console.log(`  ↻ ${test.titlePath().slice(1).join(' › ')} (passed on attempt ${attempts})`);
        if (firstError) console.log(`    first failure: ${firstError}`);
      }
      console.log('');
    }

    if (knownIssues.length > 0) {
      console.log(`KNOWN ISSUES — passed, but hit a documented product problem (${knownIssues.length}):`);
      for (const { test, description } of knownIssues) {
        console.log(`  ⚠ ${test.titlePath().slice(1).join(' › ')}`);
        if (description) console.log(`    ${description}`);
      }
      console.log('');
    }

    if (skippedTests.length > 0) {
      console.log(`SKIPPED (${skippedTests.length}):`);
      for (const { reason, tests: group } of skippedByReason(skippedTests)) {
        console.log(`  ${reason}`);
        for (const test of group) console.log(`    - ${test.titlePath().slice(1).join(' › ')}`);
      }
      console.log('');
    }

    if (failures.length === 0) {
      console.log(verdict.tone === 'ok' ? 'No failures.' : verdict.text);
      return;
    }

    console.log(`${verdict.text}:`);
    for (const test of failures) {
      console.log(`\n${'='.repeat(80)}`);
      console.log(`✘ ${test.titlePath().slice(1).join(' › ')}`);
      console.log(`  ${test.location.file}:${test.location.line}\n`);

      const errors = lastAttemptErrors(test);
      if (errors.length === 0) console.log('  (no error details captured)');
      errors.forEach(({ message, snippet }, i) => {
        if (i > 0) console.log('');
        if (message) for (const line of message.split('\n')) console.log(`  ${line}`);
        if (snippet) {
          console.log('');
          for (const line of snippet.split('\n')) console.log(`  ${line}`);
        }
      });

      const stdout = lastAttemptStdout(test);
      if (stdout.trim()) {
        console.log('\n  stdout:');
        for (const line of stdout.trimEnd().split('\n')) console.log(`  ${line}`);
      }

      const tracePath = lastAttemptTracePath(test);
      if (tracePath) {
        console.log(`\n  Trace: npx playwright show-trace ${tracePath}`);
        if (traceHasSessionCookies(test)) {
          console.log(`  ⚠ This trace records the logged-in session's cookies — don't share or attach it.`);
        }
      }
    }
    console.log(`${'='.repeat(80)}\n`);
  }
}
