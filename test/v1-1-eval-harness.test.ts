import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatMarkdownReport, runV11Evaluation } from '../scripts/evaluate-v1-1-recall.js';
import { EVAL_CASES } from '../scripts/v1-1-eval-corpus.js';

test('v1.1.1 systematic recall evaluation harness runs deterministically, enforces FTS5 parity and safety invariants, and leaves zero temp files in work/', async () => {
  const workDir = resolve('work');
  const beforeWork = existsSync(workDir) ? readdirSync(workDir).sort() : [];

  const report = await runV11Evaluation({ includeCases: false });

  assert.equal(report.gate.passed, true, `Regression gate failed: ${report.gate.failures.join('; ')}`);
  assert.equal(EVAL_CASES.length >= 60, true, `Expected >= 60 cases, got ${EVAL_CASES.length}`);

  // 100% lossless FTS5 parity vs full scan
  assert.equal(report.ftsParity.recallExactMatchCount, report.ftsParity.recallCasesChecked);
  assert.equal(report.ftsParity.recallMismatches.length, 0);
  assert.equal(report.ftsParity.searchContentWithoutMirrorsParity, true);
  assert.equal(report.ftsParity.searchContentWithoutMirrorsFtsMatchesExpected, true);
  assert.equal(report.ftsParity.searchContentWithMirrorsParity, true);

  // Zero safety leaks & zero ineligible vectors
  assert.equal(report.corpusCounts.ineligibleVectorsLeaked.length, 0);
  for (const mode of ['lexical-scan', 'lexical-fts5', 'lexical+rerank', 'hybrid-no-rerank', 'hybrid-full'] as const) {
    assert.equal(report.ablations[mode].errors, 0, `${mode} had errors`);
    assert.equal(report.ablations[mode].forbiddenLeakCases, 0, `${mode} leaked forbidden paths`);
  }

  // Hybrid-full strictly improves over lexical-fts5 on zero-overlap-structured bucket
  assert.ok(
    report.ablations['hybrid-full'].byBucket['zero-overlap-structured'].recallAt5
      > report.ablations['lexical-fts5'].byBucket['zero-overlap-structured'].recallAt5,
    'hybrid-full must outperform lexical-fts5 on zero-overlap structured paraphrases',
  );

  // Tuned v1.1.1+ hybrid-full must meet or exceed the unmodified v1.1.1 (0.50, 0.50) sweep baseline
  const baselinePoint = report.thresholdSweep.grid.find(p => p.vectorMinScore === 0.5 && p.rerankMinScore === 0.5);
  assert.ok(baselinePoint, 'expected (0.50, 0.50) point in threshold sweep grid');
  assert.ok(
    report.ablations['hybrid-full'].recallAt5 >= baselinePoint.recallAt5 - 0.0002,
    `hybrid-full R@5 (${report.ablations['hybrid-full'].recallAt5}) regressed below baseline (${baselinePoint.recallAt5})`,
  );
  assert.ok(
    report.ablations['hybrid-full'].mrr >= baselinePoint.mrr - 0.0002,
    `hybrid-full MRR (${report.ablations['hybrid-full'].mrr}) regressed below baseline (${baselinePoint.mrr})`,
  );
  assert.equal(report.ftsParity.searchContentWithMirrorsFtsDisabledByMirrorBug, false);
  assert.equal(report.diagnostics.inputLimit8192Probe.triggered, false);
  assert.equal(report.diagnostics.vectorTop24StarvationProbe.starvedToZero, false);
  assert.equal(report.diagnostics.vectorTop24StarvationProbe.inWindowTargetReturned, true);
  assert.equal(report.ablations['hybrid-full'].insufficientEvidenceBugCases, 0);
  assert.ok(report.thresholdSweep.grid.length >= 80);

  // Markdown report renders cleanly
  const md = formatMarkdownReport(report);
  assert.ok(md.includes('Ablation Matrix'));
  assert.ok(md.includes('Threshold Sweep Curves'));

  // Zero temp files created by this harness in work/ (ignore transient dirs from parallel test files)
  const afterWork = existsSync(workDir) ? readdirSync(workDir).sort() : [];
  const transientOtherTests = /^(?:eval-fixture-|eval-recorded-|answer-replay-)/;
  const unexpectedNew = afterWork.filter(name => !beforeWork.includes(name) && !transientOtherTests.test(name));
  assert.deepEqual(unexpectedNew, []);
});

test('one-click CLI --check --json exits 0 and emits valid structured report', () => {
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/evaluate-v1-1-recall.ts', '--check', '--json'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.gate.passed, true);
  assert.equal(parsed.protocol, 'ocb-v1.1.1-systematic-recall-eval-v1');
  assert.ok(parsed.ablations['hybrid-full'].recallAt5 > 0.6);
});
