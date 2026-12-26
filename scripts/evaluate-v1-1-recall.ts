// Systematic OCB v1.1.1 Recall Evaluation & One-Click Regression Harness.
// Exercises the REAL unmodified SQLite/FTS5 + semantic_vectors Int8 + bge-reranker-base pipeline
// over a 100% synthetic bilingual corpus with zero network access and zero temp files in work/.
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { activityPath } from '../src/activity.js';
import { backfillNotesFtsBatch } from '../src/notes-fts.js';
import { captureMemory, MEMORY_SCOPE } from '../src/memory.js';
import { retrieveContext } from '../src/retrieval.js';
import { indexStatus, searchContent, type SearchEnv } from '../src/search.js';
import { plainText, type SemanticEnv } from '../src/semantic-lite.js';
import {
  cosineInt8,
  EMBEDDING_DIMS,
  quantizeInt8,
  syncSemanticVectors,
  toUint8Array,
  vectorIndexStats,
  vectorRecallCandidates,
} from '../src/semantic-vectors.js';
import {
  buildSyntheticCorpus,
  createOfflineAiBinding,
  EVAL_CASES,
  FROZEN_CLOCK,
  SEARCH_CONTENT_PARITY_CASES,
  simulateBgeM3Embedding,
  simulateBgeRerankerScore,
  type BucketId,
  type EvalCase,
  type InstrumentedAiLog,
} from './v1-1-eval-corpus.js';

export type AblationMode =
  | 'lexical-scan'
  | 'lexical-fts5'
  | 'lexical+rerank'
  | 'hybrid-no-rerank'
  | 'hybrid-full';

export interface CaseMetrics {
  id: string;
  bucket: BucketId;
  negativeOnly: boolean;
  boundaryTag?: string;
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  recallAt10: number;
  matchesOnlyRecallAt5: number;
  mrr: number;
  precisionAt5: number | null;
  falsePositivesAt5: number;
  falsePositiveRateAt5: number;
  forbiddenLeakCount: number;
  forbiddenLeaks: string[];
  candidateTruncated: boolean;
  truncationReasons: string[];
  ftsUsed: boolean | null;
  ftsFallback: boolean;
  semanticStatus: string | null;
  semanticCalls: number;
  supplementPath: string | null;
  insufficientEvidenceFlag: boolean;
  insufficientEvidenceBug: boolean;
  returnedPathsAt5: string[];
  funnel?: FunnelTrace;
  dropStage?: string;
  error: string | null;
}

export interface FunnelTrace {
  targetPath: string;
  indexedInDb: boolean;
  embeddedInVectors: boolean;
  lexicalCandidate: boolean;
  lexicalTop5: boolean;
  vectorCandidateAt050: boolean;
  vectorMaxCosine: number | null;
  mergedRerankPool: boolean;
  rerankTopScore: number | null;
  rerankTargetScore: number | null;
  finalReturnedAt5: boolean;
  finalReturnedAt10: boolean;
}

export interface ModeSummary {
  mode: AblationMode;
  positiveCases: number;
  negativeCases: number;
  errors: number;
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  matchesOnlyRecallAt5: number;
  recallAt10: number;
  mrr: number;
  precisionAt5: number;
  falsePositiveRateAt5: number;
  totalFalsePositivesAt5: number;
  forbiddenLeakCases: number;
  candidateTruncatedCases: number;
  ftsUsedCases: number;
  ftsFallbackCases: number;
  ftsFallbackIds: string[];
  supplementsAdded: number;
  supplementRescues: number;
  insufficientEvidenceBugCases: number;
  totalAiCalls: number;
  byBucket: Record<BucketId, {
    cases: number;
    positiveCases: number;
    recallAt1: number;
    recallAt3: number;
    recallAt5: number;
    recallAt10: number;
    mrr: number;
    precisionAt5: number;
    fprAt5: number;
    forbiddenLeaks: number;
  }>;
}

export interface SweepPoint {
  vectorMinScore: number;
  rerankMinScore: number;
  recallAt5: number;
  structuredZeroOverlapRecallAt5: number;
  mrr: number;
  precisionAt5: number;
  falsePositiveRateAt5: number;
  supplementsAdded: number;
  trueSupplements: number;
  falseSupplements: number;
}

export interface EvaluationReport {
  protocol: string;
  clock: string;
  corpusCounts: {
    userNotes: number;
    mirrorNotes: number;
    memories: number;
    activities: number;
    episodes: number;
    vectorsEmbedded: number;
    vectorsSkipped: number;
    ineligibleVectorsLeaked: string[];
  };
  ftsParity: {
    recallCasesChecked: number;
    recallExactMatchCount: number;
    recallMismatches: Array<{ id: string; reason: string }>;
    searchContentWithoutMirrorsParity: boolean;
    searchContentWithoutMirrorsFtsMatchesExpected: boolean;
    searchContentWithMirrorsParity: boolean;
    searchContentWithMirrorsFtsDisabledByMirrorBug: boolean;
  };
  ablations: Record<AblationMode, ModeSummary>;
  funnelBreakdown: {
    stageCounts: {
      totalPositiveTargets: number;
      indexedInDb: number;
      embeddedInVectors: number;
      lexicalCandidate: number;
      lexicalTop5: number;
      vectorCandidateAt050: number;
      mergedRerankPool: number;
      finalReturnedAt5: number;
      finalReturnedAt10: number;
    };
    dropStageCounts: Record<string, number>;
    misses: Array<{
      id: string;
      bucket: BucketId;
      boundaryTag?: string;
      dropStage: string;
      targetPath: string;
      semanticStatus: string | null;
      vectorMaxCosine: number | null;
      rerankTopScore: number | null;
      rerankTargetScore: number | null;
      returnedPathsAt5: string[];
    }>;
  };
  thresholdSweep: {
    vectorSweepAtRerank050: SweepPoint[];
    rerankSweepAtVector050: SweepPoint[];
    grid: SweepPoint[];
    defaultPointMatchesHybridFull: boolean;
  };
  diagnostics: {
    int8QuantizationAudit: {
      pairsChecked: number;
      smoothMaxAbsError: number;
      smoothMeanAbsError: number;
      rogueOutlierMaxAbsError: number;
      rogueOutlierMeanAbsError: number;
    };
    inputLimit8192Probe: {
      triggered: boolean;
      status: string | null;
      candidatesAttempted: number;
    };
    vectorTop24StarvationProbe: {
      starvedToZero: boolean;
      outOfWindowDistractors: number;
      inWindowTargetReturned: boolean;
    };
  };
  gate: {
    passed: boolean;
    failures: string[];
  };
  casesByMode?: Record<AblationMode, CaseMetrics[]>;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function floatCosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function alignDbClock(db: D1Database, utcDay: string): D1Database {
  const origPrepare = db.prepare.bind(db);
  const origBatch = db.batch.bind(db);
  return {
    ...db,
    prepare(sql: string) {
      // Keep SQLite date('now') aligned with mocked JS Date so reserveCall() UTC-day guard is deterministic.
      const rewritten = sql.includes("date('now')") ? sql.replaceAll("date('now')", `'${utcDay}'`) : sql;
      return origPrepare(rewritten);
    },
    batch(stmts: D1PreparedStatement[]) {
      return origBatch(stmts);
    },
  } as unknown as D1Database;
}

function wrapDbWithSqlTracker(db: D1Database) {
  const queries: string[] = [];
  const origPrepare = db.prepare.bind(db);
  const origBatch = db.batch.bind(db);
  const wrapped = {
    ...db,
    prepare(sql: string) {
      queries.push(sql);
      return origPrepare(sql);
    },
    batch(stmts: D1PreparedStatement[]) {
      return origBatch(stmts);
    },
  } as unknown as D1Database;
  return { db: wrapped, queries };
}

function makeOfflineNoteFetcher(sql: ReturnType<Awaited<ReturnType<typeof buildSyntheticCorpus>>['fixture']['sql']['prepare']> extends never ? never : Awaited<ReturnType<typeof buildSyntheticCorpus>>['fixture']['sql']): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const prefix = '/dav/fixture/';
    if (url.origin !== 'https://dav.jianguoyun.com' || !url.pathname.startsWith(prefix)) {
      throw new Error(`Unexpected offline fetch URL: ${url.href}`);
    }
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const row = sql.prepare('SELECT content FROM notes WHERE path=?').get(path) as { content: string } | undefined;
    if (!row) return new Response(null, { status: 404 });
    return new Response(row.content, { headers: { etag: 'etag-v11-eval' } });
  }) as typeof fetch;
}

function computeCaseMetrics(
  tc: EvalCase,
  at5: {
    matchesPaths: string[];
    supplementPath: string | null;
    candidateTruncated: boolean;
    truncation: string[];
    semanticStatus: string | null;
    semanticCalls: number;
    insufficientEvidence: boolean;
    ftsUsed: boolean | null;
    ftsFallback: boolean;
    error: string | null;
  },
  at10Paths: string[],
  funnel?: FunnelTrace,
  dropStage?: string,
): CaseMetrics {
  const effective5 = at5.supplementPath && !at5.matchesPaths.includes(at5.supplementPath)
    ? [...at5.matchesPaths, at5.supplementPath]
    : [...at5.matchesPaths];
  const expectedSet = new Set(tc.expectedPaths);
  const acceptableSet = new Set([...tc.expectedPaths, ...(tc.acceptablePaths ?? [])]);
  const forbiddenSet = new Set(tc.forbiddenPaths ?? []);

  const forbiddenLeaks = [...new Set([...effective5, ...at10Paths])].filter(p => forbiddenSet.has(p));

  if (tc.negativeOnly || tc.expectedPaths.length === 0) {
    const fps = effective5.length;
    return {
      id: tc.id,
      bucket: tc.bucket,
      negativeOnly: true,
      boundaryTag: tc.boundaryTag,
      recallAt1: 1,
      recallAt3: 1,
      recallAt5: 1,
      recallAt10: 1,
      matchesOnlyRecallAt5: 1,
      mrr: 1,
      precisionAt5: fps === 0 ? 1 : 0,
      falsePositivesAt5: fps,
      falsePositiveRateAt5: fps > 0 ? 1 : 0,
      forbiddenLeakCount: forbiddenLeaks.length,
      forbiddenLeaks,
      candidateTruncated: at5.candidateTruncated,
      truncationReasons: at5.truncation,
      ftsUsed: at5.ftsUsed,
      ftsFallback: at5.ftsFallback,
      semanticStatus: at5.semanticStatus,
      semanticCalls: at5.semanticCalls,
      supplementPath: at5.supplementPath,
      insufficientEvidenceFlag: at5.insufficientEvidence,
      insufficientEvidenceBug: Boolean(at5.supplementPath && at5.insufficientEvidence),
      returnedPathsAt5: effective5,
      funnel,
      dropStage,
      error: at5.error,
    };
  }

  // Ranking positions: matches occupy 1..matchesPaths.length; supplement occupies matchesPaths.length+1
  // (rank 1 if lexical matches is empty, rank 6 if 5 lexical distractors sit ahead).
  // For Recall@5, supplement returned in a limit=5 response counts as recalled in that response.
  const top1 = new Set(effective5.slice(0, 1));
  const top3 = new Set(effective5.slice(0, 3));
  const top5 = new Set(effective5); // matches (<=5) + supplement (<=1)
  const matchesOnly5 = new Set(at5.matchesPaths.slice(0, 5));
  const top10 = new Set(at10Paths);

  const frac = (s: Set<string>) => tc.expectedPaths.filter(p => s.has(p)).length / tc.expectedPaths.length;
  const firstIdx = effective5.findIndex(p => expectedSet.has(p));
  const mrr = firstIdx >= 0 ? 1 / (firstIdx + 1) : 0;

  const falsePositivesAt5 = effective5.filter(p => !acceptableSet.has(p)).length;
  const precisionAt5 = effective5.length > 0 ? (effective5.length - falsePositivesAt5) / effective5.length : 0;
  const falsePositiveRateAt5 = effective5.length > 0 ? falsePositivesAt5 / effective5.length : 0;

  return {
    id: tc.id,
    bucket: tc.bucket,
    negativeOnly: false,
    boundaryTag: tc.boundaryTag,
    recallAt1: frac(top1),
    recallAt3: frac(top3),
    recallAt5: frac(top5),
    recallAt10: frac(top10),
    matchesOnlyRecallAt5: frac(matchesOnly5),
    mrr,
    precisionAt5,
    falsePositivesAt5,
    falsePositiveRateAt5,
    forbiddenLeakCount: forbiddenLeaks.length,
    forbiddenLeaks,
    candidateTruncated: at5.candidateTruncated,
    truncationReasons: at5.truncation,
    ftsUsed: at5.ftsUsed,
    ftsFallback: at5.ftsFallback,
    semanticStatus: at5.semanticStatus,
    semanticCalls: at5.semanticCalls,
    supplementPath: at5.supplementPath,
    insufficientEvidenceFlag: at5.insufficientEvidence,
    insufficientEvidenceBug: Boolean(at5.supplementPath && at5.insufficientEvidence),
    returnedPathsAt5: effective5,
    funnel,
    dropStage,
    error: at5.error,
  };
}

function summarizeMode(mode: AblationMode, rows: CaseMetrics[]): ModeSummary {
  const pos = rows.filter(r => !r.negativeOnly);
  const neg = rows.filter(r => r.negativeOnly);
  const avg = (arr: number[]) => (arr.length ? round4(arr.reduce((s, v) => s + v, 0) / arr.length) : 0);

  const buckets: BucketId[] = [
    'exact-bilingual',
    'zh-longtail-edge',
    'zero-overlap-structured',
    'zero-overlap-raw-notes',
    'boundary-hard-negatives',
  ];
  const byBucket = {} as ModeSummary['byBucket'];
  for (const b of buckets) {
    const bAll = rows.filter(r => r.bucket === b);
    const bPos = bAll.filter(r => !r.negativeOnly);
    byBucket[b] = {
      cases: bAll.length,
      positiveCases: bPos.length,
      recallAt1: avg(bPos.map(r => r.recallAt1)),
      recallAt3: avg(bPos.map(r => r.recallAt3)),
      recallAt5: avg(bPos.map(r => r.recallAt5)),
      recallAt10: avg(bPos.map(r => r.recallAt10)),
      mrr: avg(bPos.map(r => r.mrr)),
      precisionAt5: avg(bPos.map(r => r.precisionAt5 ?? 0)),
      fprAt5: avg(bPos.map(r => r.falsePositiveRateAt5)),
      forbiddenLeaks: bAll.filter(r => r.forbiddenLeakCount > 0).length,
    };
  }

  return {
    mode,
    positiveCases: pos.length,
    negativeCases: neg.length,
    errors: rows.filter(r => r.error !== null).length,
    recallAt1: avg(pos.map(r => r.recallAt1)),
    recallAt3: avg(pos.map(r => r.recallAt3)),
    recallAt5: avg(pos.map(r => r.recallAt5)),
    matchesOnlyRecallAt5: avg(pos.map(r => r.matchesOnlyRecallAt5)),
    recallAt10: avg(pos.map(r => r.recallAt10)),
    mrr: avg(pos.map(r => r.mrr)),
    precisionAt5: avg(pos.map(r => r.precisionAt5 ?? 0)),
    falsePositiveRateAt5: avg(pos.map(r => r.falsePositiveRateAt5)),
    totalFalsePositivesAt5: rows.reduce((s, r) => s + r.falsePositivesAt5, 0),
    forbiddenLeakCases: rows.filter(r => r.forbiddenLeakCount > 0).length,
    candidateTruncatedCases: rows.filter(r => r.candidateTruncated).length,
    ftsUsedCases: rows.filter(r => r.ftsUsed === true).length,
    ftsFallbackCases: rows.filter(r => r.ftsFallback).length,
    ftsFallbackIds: rows.filter(r => r.ftsFallback).map(r => r.id),
    supplementsAdded: rows.filter(r => r.supplementPath !== null).length,
    supplementRescues: pos.filter(r => r.recallAt5 > r.matchesOnlyRecallAt5).length,
    insufficientEvidenceBugCases: rows.filter(r => r.insufficientEvidenceBug).length,
    totalAiCalls: rows.reduce((s, r) => s + r.semanticCalls, 0),
    byBucket,
  };
}

async function runMode(
  mode: AblationMode,
  options: { captureRawResponses?: boolean } = {},
) {
  const built = await buildSyntheticCorpus();
  const { fixture: f } = built;
  f.env.SEARCH_DB = alignDbClock(f.env.SEARCH_DB, FROZEN_CLOCK.slice(0, 10));
  const noteFetcher = makeOfflineNoteFetcher(f.sql);

  try {
    // Enable FTS5 for all modes except lexical-scan
    if (mode !== 'lexical-scan') {
      for (let round = 0; round < 20; round++) {
        const res = await backfillNotesFtsBatch(f.env, 100);
        if (res.indexed === 0 && res.pruned === 0) break;
      }
      const st = await indexStatus(f.env);
      if (!st.ftsReady) {
        throw new Error(`Expected ftsReady=true for mode ${mode}, got ${st.ftsIndexedNotes}/${st.searchableNotes}`);
      }
    }

    const aiLog: InstrumentedAiLog = { embedCalls: [], rerankCalls: [] };
    const ai = createOfflineAiBinding(aiLog);
    const useVectors = mode === 'hybrid-no-rerank' || mode === 'hybrid-full';
    const useReranker = mode === 'lexical+rerank' || mode === 'hybrid-full';

    let vectorsEmbedded = 0;
    let vectorsSkipped = 0;
    let ineligibleVectorsLeaked: string[] = [];

    if (useVectors) {
      const syncEnv: SearchEnv & SemanticEnv = {
        ...f.env,
        SEMANTIC_LITE: 'enabled',
        SEMANTIC_POLICY: 'filtered-v1',
        AI: ai,
      };
      const synced = await syncSemanticVectors(syncEnv, 100);
      vectorsEmbedded = synced.embedded;
      vectorsSkipped = synced.skipped;
      const rows = f.sql.prepare('SELECT record_id FROM semantic_vectors').all() as Array<{ record_id: string }>;
      const embeddedSet = new Set(rows.map(r => r.record_id));
      ineligibleVectorsLeaked = built.ineligibleVectorIds.filter(id => embeddedSet.has(id));
      // Reset daily quota after indexing so evaluation queries start with full 500/day budget
      f.sql.prepare('DELETE FROM semantic_daily_usage').run();
    }

    const baseEnv: SearchEnv & SemanticEnv = {
      ...f.env,
      ...(useReranker
        ? {
            SEMANTIC_LITE: 'enabled',
            SEMANTIC_POLICY: 'filtered-v1',
            ...(useVectors ? {} : { SEMANTIC_VECTORS: 'disabled' }),
            AI: ai,
          }
        : {
            SEMANTIC_LITE: 'disabled',
            SEMANTIC_VECTORS: 'disabled',
          }),
    };

    // Map of embedded paths for funnel diagnostics in hybrid-full
    const embeddedPaths = new Set<string>();
    const embeddedVecByPath = new Map<string, { kind: string; record_id: string; vec: Uint8Array; rawVec: number[] }>();
    if (useVectors) {
      const rows = f.sql.prepare('SELECT kind, record_id, vector FROM semantic_vectors').all() as Array<{
        kind: string;
        record_id: string;
        vector: unknown;
      }>;
      for (const r of rows) {
        let p = '';
        if (r.kind === 'memory') p = `Agent共享/个人记忆/事件/${r.record_id}.md`;
        else if (r.kind === 'activity') p = activityPath(r.record_id);
        else if (r.kind === 'episode') {
          const epRow = f.sql
            .prepare('SELECT period_start, revision FROM episode_records WHERE episode_id=? ORDER BY revision DESC LIMIT 1')
            .get(r.record_id) as { period_start: string; revision: number } | undefined;
          const [yyyy, mm] = (epRow?.period_start ?? '2026-02').split('-');
          p = `Agent共享/Episodes/${yyyy}/${mm}/${r.record_id}${epRow && epRow.revision > 1 ? `-r${epRow.revision}` : ''}.md`;
        }
        const u8 = toUint8Array(r.vector);
        if (p && u8) {
          embeddedPaths.add(p);
          embeddedVecByPath.set(p, { kind: r.kind, record_id: r.record_id, vec: u8, rawVec: [] });
        }
      }
    }

    const caseResults: CaseMetrics[] = [];
    const rawAt5 = new Map<string, { matches: unknown[]; truncation: string[]; candidate_truncated: boolean; insufficient_evidence: boolean }>();

    for (const tc of EVAL_CASES) {
      // Clear quota between cases only if approaching 500 so all 62 cases + limit=10 complete cleanly
      f.sql.prepare('DELETE FROM semantic_daily_usage').run();

      const tracked5 = wrapDbWithSqlTracker(baseEnv.SEARCH_DB!);
      const env5: SearchEnv & SemanticEnv = { ...baseEnv, SEARCH_DB: tracked5.db };
      const lexCandidatePaths = new Set<string>();
      aiLog.embedCalls.length = 0;
      aiLog.rerankCalls.length = 0;

      let matchesPaths5: string[] = [];
      let supplementPath5: string | null = null;
      let candidateTruncated5 = false;
      let truncation5: string[] = [];
      let semanticStatus5: string | null = null;
      let semanticCalls5 = 0;
      let insufficientEvidence5 = false;
      let errMsg: string | null = null;
      let vectorCandidates5: Array<{ path: string; similarity: number }> = [];

      try {
        const res5 = await retrieveContext(
          env5,
          { ...tc.request, limit: 5 },
          noteFetcher,
          paths => paths.forEach(p => lexCandidatePaths.add(p)),
        );
        matchesPaths5 = res5.matches.map(m => m.source.path);
        candidateTruncated5 = res5.candidate_truncated;
        truncation5 = [...res5.truncation];
        insufficientEvidence5 = res5.insufficient_evidence;
        if ('supplement' in res5 && res5.supplement) {
          supplementPath5 = res5.supplement.source.path;
        }
        if ('semantic_lite' in res5 && res5.semantic_lite) {
          semanticStatus5 = res5.semantic_lite.status;
          semanticCalls5 = res5.semantic_lite.calls;
        }
        if (options.captureRawResponses) {
          rawAt5.set(tc.id, {
            matches: res5.matches,
            truncation: res5.truncation,
            candidate_truncated: res5.candidate_truncated,
            insufficient_evidence: res5.insufficient_evidence,
          });
        }

        // For hybrid-no-rerank: execute REAL vectorRecallCandidates directly (bypassing reranker)
        if (mode === 'hybrid-no-rerank' && !tc.request.as_of && tc.request.strategy !== 'lexical') {
          const vecEnv: SearchEnv & SemanticEnv = {
            ...f.env,
            SEMANTIC_LITE: 'enabled',
            SEMANTIC_POLICY: 'filtered-v1',
            AI: ai,
          };
          const routingProjects = ('projects' in res5.routing ? res5.routing.projects : undefined) ?? [];
          const scopedProjects = routingProjects.length ? routingProjects : (tc.request.topics ?? []);
          const q = tc.request.query;
          const passGate = q.length <= 240 && q.trim().length >= 4 && !/\b[a-z]{2,10}\d{4,10}\b/i.test(q);
          if (passGate) {
            const recalled = await vectorRecallCandidates({
              env: vecEnv,
              query: q,
              asOf: res5.as_of,
              projects: scopedProjects,
              excludePaths: new Set(matchesPaths5),
              budget: 1024,
              focus: tc.request.focus,
              types: tc.request.types,
              from: tc.request.from,
              to: tc.request.to,
            });
            semanticCalls5 = recalled.calls;
            vectorCandidates5 = recalled.hits.map(h => ({ path: h.hit.source.path, similarity: h.similarity }));
            if (recalled.hits.length > 0) {
              supplementPath5 = recalled.hits[0].hit.source.path;
              semanticStatus5 = 'added_no_rerank';
            } else {
              semanticStatus5 = 'skipped';
            }
          } else {
            semanticStatus5 = 'skipped';
          }
        }
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }

      // Inspect FTS usage on notes_sql
      const notesSqlQueries = tracked5.queries.filter(q => q.includes('WITH candidates AS MATERIALIZED'));
      const ftsUsed = mode === 'lexical-scan'
        ? null
        : notesSqlQueries.length > 0
          ? notesSqlQueries.some(q => q.includes('notes_fts'))
          : null;
      const ftsFallback = mode !== 'lexical-scan' && notesSqlQueries.length > 0 && !notesSqlQueries.some(q => q.includes('notes_fts'));

      // Run limit=10 pass for Recall@10
      let at10Paths: string[] = [];
      try {
        f.sql.prepare('DELETE FROM semantic_daily_usage').run();
        const res10 = await retrieveContext(baseEnv, { ...tc.request, limit: 10 }, noteFetcher);
        at10Paths = res10.matches.map(m => m.source.path);
        if ('supplement' in res10 && res10.supplement && !at10Paths.includes(res10.supplement.source.path)) {
          at10Paths.push(res10.supplement.source.path);
        }
        if (mode === 'hybrid-no-rerank' && !tc.request.as_of && tc.request.strategy !== 'lexical') {
          const vecEnv: SearchEnv & SemanticEnv = {
            ...f.env,
            SEMANTIC_LITE: 'enabled',
            SEMANTIC_POLICY: 'filtered-v1',
            AI: ai,
          };
          const routingProjects10 = ('projects' in res10.routing ? res10.routing.projects : undefined) ?? [];
          const scopedProjects = routingProjects10.length ? routingProjects10 : (tc.request.topics ?? []);
          const q = tc.request.query;
          if (q.length <= 240 && q.trim().length >= 4 && !/\b[a-z]{2,10}\d{4,10}\b/i.test(q)) {
            const recalled10 = await vectorRecallCandidates({
              env: vecEnv,
              query: q,
              asOf: res10.as_of,
              projects: scopedProjects,
              excludePaths: new Set(at10Paths),
              budget: 1024,
              focus: tc.request.focus,
              types: tc.request.types,
              from: tc.request.from,
              to: tc.request.to,
            });
            if (recalled10.hits.length > 0) {
              const p = recalled10.hits[0].hit.source.path;
              if (!at10Paths.includes(p)) at10Paths.push(p);
            }
          }
        }
      } catch {
        // Error already captured if limit=5 failed
      }

      // Detailed stage-by-stage funnel trace for hybrid-full on positive cases
      let funnel: FunnelTrace | undefined;
      let dropStage: string | undefined;
      if (mode === 'hybrid-full' && !tc.negativeOnly && tc.expectedPaths.length > 0) {
        const targetPath = tc.expectedPaths[0];
        const embedded = embeddedPaths.has(targetPath);
        const targetVecInfo = embeddedVecByPath.get(targetPath);
        const queryVecQ = quantizeInt8(simulateBgeM3Embedding(tc.request.query));
        const vectorMaxCosine = targetVecInfo ? round4(cosineInt8(queryVecQ, targetVecInfo.vec)) : null;

        // Check whether target passed vectorRecallCandidates at default minScore=0.50
        let inVecCandidates = false;
        if (embedded) {
          f.sql.prepare('DELETE FROM semantic_daily_usage').run();
          const vecProbe = await vectorRecallCandidates({
            env: { ...f.env, SEMANTIC_LITE: 'enabled', SEMANTIC_POLICY: 'filtered-v1', AI: ai },
            query: tc.request.query,
            asOf: FROZEN_CLOCK,
            projects: tc.request.topics ?? [],
            excludePaths: new Set(matchesPaths5),
            budget: 1024,
            focus: tc.request.focus,
            types: tc.request.types,
            from: tc.request.from,
            to: tc.request.to,
          });
          inVecCandidates = vecProbe.hits.some(h => h.hit.source.path === targetPath);
        }

        // Check reranker pool
        const rerankCall = aiLog.rerankCalls[0];
        const targetSummary = lookupRecordSummary(f.sql, targetPath);
        const targetRerankIdx = rerankCall && targetSummary ? rerankCall.contexts.indexOf(targetSummary) : -1;
        const mergedRerankPool = targetRerankIdx >= 0;
        const rerankTopScore = rerankCall ? rerankCall.topScore : null;
        const rerankTargetScore = targetRerankIdx >= 0 ? rerankCall.scores[targetRerankIdx] : null;

        const lexicalTop5 = matchesPaths5.includes(targetPath);
        const finalReturnedAt5 = lexicalTop5 || supplementPath5 === targetPath;
        const finalReturnedAt10 = at10Paths.includes(targetPath);

        funnel = {
          targetPath,
          indexedInDb: true,
          embeddedInVectors: embedded,
          lexicalCandidate: lexCandidatePaths.has(targetPath),
          lexicalTop5,
          vectorCandidateAt050: inVecCandidates,
          vectorMaxCosine,
          mergedRerankPool,
          rerankTopScore,
          rerankTargetScore,
          finalReturnedAt5,
          finalReturnedAt10,
        };

        if (lexicalTop5) {
          dropStage = 'hit_lexical';
        } else if (supplementPath5 === targetPath) {
          dropStage = 'rescued_by_supplement';
        } else if (!embedded && !targetPath.startsWith('Agent共享/')) {
          dropStage = 'miss_raw_note_not_embedded';
        } else if (!embedded && targetPath.startsWith('Agent共享/活动记录/')) {
          dropStage = 'miss_activity_policy_not_embedded';
        } else if (semanticStatus5 === 'skipped' && !rerankCall && embedded) {
          if (tc.request.query.trim().length < 4) dropStage = 'miss_semantic_gate_query_lt4';
          else if (tc.request.query.length > 240) dropStage = 'miss_semantic_gate_query_gt240';
          else if (!plainText(tc.request.query)) dropStage = 'miss_semantic_plaintext_query_skip';
          else if (targetSummary && targetSummary.length > 180) dropStage = 'miss_summary_gt180_dropped';
          else if (vectorMaxCosine !== null && vectorMaxCosine < 0.5) dropStage = 'miss_vector_below_0.50_cutoff';
          else if (!inVecCandidates && targetPath.startsWith('Agent共享/活动记录/')) dropStage = 'miss_filtered_v1_unscoped_activity';
          else dropStage = 'miss_semantic_gate_other';
        } else if (embedded && !inVecCandidates && !mergedRerankPool) {
          if (vectorMaxCosine !== null && vectorMaxCosine < 0.5) dropStage = 'miss_vector_below_0.50_cutoff';
          else if (targetPath.startsWith('Agent共享/活动记录/')) dropStage = 'miss_filtered_v1_unscoped_activity';
          else dropStage = 'miss_vector_hydration_or_filter';
        } else if (inVecCandidates && !mergedRerankPool && targetSummary && targetSummary.length > 180) {
          dropStage = 'miss_summary_gt180_dropped';
        } else if (mergedRerankPool && semanticStatus5 === 'low_score') {
          dropStage = 'miss_reranker_below_0.50_cliff';
        } else if (mergedRerankPool && supplementPath5 !== targetPath) {
          dropStage = 'miss_reranker_lost_to_competitor';
        } else {
          dropStage = 'miss_lexical_and_semantic';
        }
      }

      caseResults.push(
        computeCaseMetrics(
          tc,
          {
            matchesPaths: matchesPaths5,
            supplementPath: supplementPath5,
            candidateTruncated: candidateTruncated5,
            truncation: truncation5,
            semanticStatus: semanticStatus5,
            semanticCalls: semanticCalls5,
            insufficientEvidence: insufficientEvidence5,
            ftsUsed,
            ftsFallback,
            error: errMsg,
          },
          at10Paths,
          funnel,
          dropStage,
        ),
      );
    }

    return {
      built,
      vectorsEmbedded,
      vectorsSkipped,
      ineligibleVectorsLeaked,
      caseResults,
      summary: summarizeMode(mode, caseResults),
      rawAt5,
    };
  } finally {
    f.sql.close();
  }
}

function lookupRecordSummary(
  sql: Awaited<ReturnType<typeof buildSyntheticCorpus>>['fixture']['sql'],
  path: string,
): string | null {
  if (path.startsWith('Agent共享/个人记忆/事件/')) {
    const id = path.split('/').at(-1)!.replace(/\.md$/, '');
    const row = sql.prepare("SELECT json_extract(payload,'$.summary') AS s FROM personal_memory WHERE memory_id=?").get(id) as
      | { s: string }
      | undefined;
    return row?.s ?? null;
  }
  if (path.startsWith('Agent共享/活动记录/')) {
    const id = path.split('/').at(-1)!.replace(/\.md$/, '');
    const row = sql.prepare("SELECT json_extract(payload,'$.summary') AS s FROM shared_activity WHERE event_id=?").get(id) as
      | { s: string }
      | undefined;
    return row?.s ?? null;
  }
  if (path.startsWith('Agent共享/Episodes/')) {
    const id = path.split('/').at(-1)!.replace(/(-r\d+)?\.md$/, '');
    const row = sql
      .prepare("SELECT json_extract(payload,'$.title') AS s FROM episode_records WHERE episode_id=? ORDER BY revision DESC LIMIT 1")
      .get(id) as { s: string } | undefined;
    return row?.s ?? null;
  }
  return null;
}

async function runThresholdSweep(hybridFullSummary: ModeSummary) {
  const built = await buildSyntheticCorpus();
  const { fixture: f } = built;
  f.env.SEARCH_DB = alignDbClock(f.env.SEARCH_DB, FROZEN_CLOCK.slice(0, 10));
  const noteFetcher = makeOfflineNoteFetcher(f.sql);
  try {
    for (let round = 0; round < 20; round++) {
      const res = await backfillNotesFtsBatch(f.env, 100);
      if (res.indexed === 0 && res.pruned === 0) break;
    }
    const ai = createOfflineAiBinding();
    const syncEnv: SearchEnv & SemanticEnv = {
      ...f.env,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      AI: ai,
    };
    await syncSemanticVectors(syncEnv, 100);

    // Precompute per-case lexical matches + lexical overflow pool + vector candidates at minScore=0.0
    // so we can faithfully simulate every (vectorMinScore, rerankMinScore) threshold pair!
    interface CaseSweepContext {
      tc: EvalCase;
      matchesPaths: string[];
      semanticEligible: boolean;
      lexicalOverflow: Array<{ path: string; summary: string }>;
      allVectorCandidates: Array<{ path: string; summary: string; similarity: number }>;
    }

    const contexts: CaseSweepContext[] = [];
    for (const tc of EVAL_CASES) {
      f.sql.prepare('DELETE FROM semantic_daily_usage').run();
      // Run lexical + reranker-only (no vectors) to capture the exact lexical overflow summaries semantic-lite sees
      const lexLog: InstrumentedAiLog = { embedCalls: [], rerankCalls: [] };
      const lexEnv: SearchEnv & SemanticEnv = {
        ...f.env,
        SEMANTIC_LITE: 'enabled',
        SEMANTIC_POLICY: 'filtered-v1',
        SEMANTIC_VECTORS: 'disabled',
        AI: createOfflineAiBinding(lexLog),
      };
      const resLex = await retrieveContext(lexEnv, { ...tc.request, limit: 5 }, noteFetcher);
      const matchesPaths = resLex.matches.map(m => m.source.path);
      const lexOverflowTexts = lexLog.rerankCalls[0]?.contexts ?? [];
      const lexicalOverflow = lexOverflowTexts.map(text => ({
        path: findPathBySummary(f.sql, text),
        summary: text,
      }));

      // Also check whether semantic-lite entry gate allows this query at all (same as semantic-lite.ts:107-109)
      const q = tc.request.query;
      const semanticEligible =
        !tc.request.as_of
        && tc.request.strategy !== 'lexical'
        && q.length <= 240
        && q.trim().length >= 4
        && !/\b[a-z]{2,10}\d{4,10}\b/i.test(q);

      let allVectorCandidates: Array<{ path: string; summary: string; similarity: number }> = [];
      if (semanticEligible) {
        f.sql.prepare('DELETE FROM semantic_daily_usage').run();
        const routingProjectsLex = ('projects' in resLex.routing ? resLex.routing.projects : undefined) ?? [];
        const scopedProjects = routingProjectsLex.length ? routingProjectsLex : (tc.request.topics ?? []);
        const recalled = await vectorRecallCandidates({
          env: syncEnv,
          query: q,
          asOf: resLex.as_of,
          projects: scopedProjects,
          excludePaths: new Set(matchesPaths),
          budget: 1024,
          minScore: 0.2,
          limit: 8,
          focus: tc.request.focus,
          types: tc.request.types,
          from: tc.request.from,
          to: tc.request.to,
        });
        const lexPaths = new Set(lexicalOverflow.map(x => x.path));
        allVectorCandidates = recalled.hits
          .filter(h => !matchesPaths.includes(h.hit.source.path) && !lexPaths.has(h.hit.source.path) && h.hit.summary.length <= 180)
          .map(h => ({ path: h.hit.source.path, summary: h.hit.summary, similarity: h.similarity }));
      }
      contexts.push({ tc, matchesPaths, semanticEligible, lexicalOverflow, allVectorCandidates });
    }

    const vectorThresholds = [0.25, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75];
    const rerankThresholds = [0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90];

    const evalPoint = (vectorMinScore: number, rerankMinScore: number): SweepPoint => {
      let sumRecall5 = 0;
      let sumStructRecall5 = 0;
      let structCount = 0;
      let sumMrr = 0;
      let sumPrec5 = 0;
      let sumFpr5 = 0;
      let posCount = 0;
      let supplementsAdded = 0;
      let trueSupplements = 0;
      let falseSupplements = 0;

      for (const ctx of contexts) {
        const { tc, matchesPaths, semanticEligible, lexicalOverflow, allVectorCandidates } = ctx;
        let supplementPath: string | null = null;
        if (semanticEligible) {
          const vecEntries = allVectorCandidates.filter(v => v.similarity >= vectorMinScore).slice(0, 8);
          const entries = vecEntries.length
            ? [...lexicalOverflow.slice(0, Math.max(0, 20 - vecEntries.length)), ...vecEntries].slice(0, 20)
            : lexicalOverflow.slice(0, 20);
          if (entries.length > 0) {
            let bestIdx = 0;
            let bestScore = -Infinity;
            for (let i = 0; i < entries.length; i++) {
              const sc = simulateBgeRerankerScore(tc.request.query, entries[i].summary);
              if (sc > bestScore) {
                bestScore = sc;
                bestIdx = i;
              }
            }
            if (bestScore >= rerankMinScore) {
              supplementPath = entries[bestIdx].path;
              supplementsAdded++;
              const acceptable = new Set([...tc.expectedPaths, ...(tc.acceptablePaths ?? [])]);
              if (acceptable.has(supplementPath)) trueSupplements++;
              else falseSupplements++;
            }
          }
        }
        if (tc.negativeOnly || tc.expectedPaths.length === 0) continue;
        posCount++;
        const effective = supplementPath && !matchesPaths.includes(supplementPath)
          ? [...matchesPaths, supplementPath]
          : [...matchesPaths];
        const expectedSet = new Set(tc.expectedPaths);
        const acceptableSet = new Set([...tc.expectedPaths, ...(tc.acceptablePaths ?? [])]);
        const r5 = tc.expectedPaths.filter(p => effective.includes(p)).length / tc.expectedPaths.length;
        const firstIdx = effective.findIndex(p => expectedSet.has(p));
        const mrr = firstIdx >= 0 ? 1 / (firstIdx + 1) : 0;
        const fp = effective.filter(p => !acceptableSet.has(p)).length;
        const p5 = effective.length ? (effective.length - fp) / effective.length : 0;
        const fpr5 = effective.length ? fp / effective.length : 0;
        sumRecall5 += r5;
        sumMrr += mrr;
        sumPrec5 += p5;
        sumFpr5 += fpr5;
        if (tc.bucket === 'zero-overlap-structured') {
          sumStructRecall5 += r5;
          structCount++;
        }
      }
      return {
        vectorMinScore,
        rerankMinScore,
        recallAt5: round4(sumRecall5 / posCount),
        structuredZeroOverlapRecallAt5: round4(sumStructRecall5 / structCount),
        mrr: round4(sumMrr / posCount),
        precisionAt5: round4(sumPrec5 / posCount),
        falsePositiveRateAt5: round4(sumFpr5 / posCount),
        supplementsAdded,
        trueSupplements,
        falseSupplements,
      };
    };

    const grid: SweepPoint[] = [];
    for (const v of vectorThresholds) {
      for (const r of rerankThresholds) {
        grid.push(evalPoint(v, r));
      }
    }
    const vectorSweepAtRerank050 = grid.filter(p => p.rerankMinScore === 0.5);
    const rerankSweepAtVector050 = grid.filter(p => p.vectorMinScore === 0.5);
    const defaultPoint = grid.find(p => p.vectorMinScore === 0.5 && p.rerankMinScore === 0.5)!;
    const defaultPointMatchesHybridFull =
      Math.abs(defaultPoint.recallAt5 - hybridFullSummary.recallAt5) < 0.0002
      && Math.abs(defaultPoint.mrr - hybridFullSummary.mrr) < 0.0002;

    return {
      vectorSweepAtRerank050,
      rerankSweepAtVector050,
      grid,
      defaultPointMatchesHybridFull,
    };
  } finally {
    f.sql.close();
  }
}

function findPathBySummary(
  sql: Awaited<ReturnType<typeof buildSyntheticCorpus>>['fixture']['sql'],
  summary: string,
): string {
  const mem = sql.prepare("SELECT memory_id FROM personal_memory WHERE json_extract(payload,'$.summary')=? LIMIT 1").get(summary) as
    | { memory_id: string }
    | undefined;
  if (mem) return `Agent共享/个人记忆/事件/${mem.memory_id}.md`;
  const act = sql.prepare("SELECT event_id FROM shared_activity WHERE json_extract(payload,'$.summary')=? LIMIT 1").get(summary) as
    | { event_id: string }
    | undefined;
  if (act) return activityPath(act.event_id);
  const ep = sql.prepare("SELECT episode_id, period_start, revision FROM episode_records WHERE json_extract(payload,'$.title')=? ORDER BY revision DESC LIMIT 1").get(summary) as
    | { episode_id: string; period_start: string; revision: number }
    | undefined;
  if (ep) {
    const [yyyy, mm] = ep.period_start.split('-');
    return `Agent共享/Episodes/${yyyy}/${mm}/${ep.episode_id}${ep.revision > 1 ? `-r${ep.revision}` : ''}.md`;
  }
  return `unknown:${summary.slice(0, 24)}`;
}

async function runSearchContentParityProbe() {
  // Test (A): without mirror rows in notes -> searchContent uses FTS5 and matches full scan 100%
  const noMirrorScan = await buildSyntheticCorpus();
  const noMirrorFts = await buildSyntheticCorpus();
  // Test (B): with mirror rows in notes -> verifies lossless parity AND checks search.ts:198-203 mirror bug
  const withMirrorScan = await buildSyntheticCorpus();
  const withMirrorFts = await buildSyntheticCorpus();

  try {
    for (const p of noMirrorScan.mirrorPaths) {
      noMirrorScan.fixture.sql.prepare('DELETE FROM notes WHERE path=?').run(p);
      noMirrorFts.fixture.sql.prepare('DELETE FROM notes WHERE path=?').run(p);
    }
    for (const target of [noMirrorFts, withMirrorFts]) {
      for (let round = 0; round < 20; round++) {
        const r = await backfillNotesFtsBatch(target.fixture.env, 100);
        if (r.indexed === 0 && r.pruned === 0) break;
      }
    }

    let noMirrorParity = true;
    let noMirrorFtsExpected = true;
    for (const tc of SEARCH_CONTENT_PARITY_CASES) {
      const tracked = wrapDbWithSqlTracker(noMirrorFts.fixture.env.SEARCH_DB);
      const [a, b] = await Promise.all([
        searchContent(noMirrorScan.fixture.env, tc.options),
        searchContent({ ...noMirrorFts.fixture.env, SEARCH_DB: tracked.db }, tc.options),
      ]);
      if (JSON.stringify(a) !== JSON.stringify(b)) noMirrorParity = false;
      const sql = tracked.queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes')) ?? '';
      if (sql.includes('notes_fts') !== tc.expectFts) noMirrorFtsExpected = false;
    }

    let withMirrorParity = true;
    let withMirrorAnyFtsUsed = false;
    for (const tc of SEARCH_CONTENT_PARITY_CASES) {
      const tracked = wrapDbWithSqlTracker(withMirrorFts.fixture.env.SEARCH_DB);
      const [a, b] = await Promise.all([
        searchContent(withMirrorScan.fixture.env, tc.options),
        searchContent({ ...withMirrorFts.fixture.env, SEARCH_DB: tracked.db }, tc.options),
      ]);
      if (JSON.stringify(a) !== JSON.stringify(b)) withMirrorParity = false;
      const sql = tracked.queries.find(q => q.includes('SELECT path,content,indexed_at,modified,etag FROM notes')) ?? '';
      if (sql.includes('notes_fts')) withMirrorAnyFtsUsed = true;
    }

    return {
      searchContentWithoutMirrorsParity: noMirrorParity,
      searchContentWithoutMirrorsFtsMatchesExpected: noMirrorFtsExpected,
      searchContentWithMirrorsParity: withMirrorParity,
      searchContentWithMirrorsFtsDisabledByMirrorBug: !withMirrorAnyFtsUsed,
    };
  } finally {
    noMirrorScan.fixture.sql.close();
    noMirrorFts.fixture.sql.close();
    withMirrorScan.fixture.sql.close();
    withMirrorFts.fixture.sql.close();
  }
}

async function runBoundaryDiagnosticProbes() {
  // 1. Int8 quantization accuracy audit: smooth corpus vectors vs rogue-outlier transformer vectors
  const queryVecs = EVAL_CASES.slice(0, 20).map(c => simulateBgeM3Embedding(c.request.query));
  const docTexts = [
    '京都慢游每天最多安排两个核心去处',
    '清晨改为冲泡炭焙乌龙茶提神',
    '跨时区协作优先使用异步书面提案，减少同步例会',
    '高山草甸单杆帐篷防风实测',
    '采用 bge-m3 1024 维 Int8 对称量化方案存储结构化语义向量',
    '手冲冲煮用水保持低矿物质软水以突出花果酸质',
  ];
  const docVecs = docTexts.map(simulateBgeM3Embedding);
  let pairsChecked = 0;
  let smoothMax = 0;
  let smoothSum = 0;
  let rogueMax = 0;
  let rogueSum = 0;

  for (const qv of queryVecs) {
    const qInt8 = quantizeInt8(qv);
    // Inject realistic transformer rogue-dimension outlier spikes (12x spike on 2 dims)
    const qRogue = [...qv];
    qRogue[17] = 12 * Math.max(...qv.map(Math.abs));
    qRogue[513] = -10 * Math.max(...qv.map(Math.abs));
    const qRogueInt8 = quantizeInt8(qRogue);

    for (const dv of docVecs) {
      const dInt8 = quantizeInt8(dv);
      const err = Math.abs(cosineInt8(qInt8, dInt8) - floatCosine(qv, dv));
      smoothMax = Math.max(smoothMax, err);
      smoothSum += err;

      const dRogue = [...dv];
      dRogue[17] = 11 * Math.max(...dv.map(Math.abs));
      dRogue[513] = -9 * Math.max(...dv.map(Math.abs));
      const dRogueInt8 = quantizeInt8(dRogue);
      const rErr = Math.abs(cosineInt8(qRogueInt8, dRogueInt8) - floatCosine(qRogue, dRogue));
      rogueMax = Math.max(rogueMax, rErr);
      rogueSum += rErr;
      pairsChecked++;
    }
  }

  // 2. 8192-byte pairwise input_limit all-or-nothing rerank abort probe (semantic-lite.ts:170)
  const fLimit = (await buildSyntheticCorpus()).fixture;
  fLimit.env.SEARCH_DB = alignDbClock(fLimit.env.SEARCH_DB, FROZEN_CLOCK.slice(0, 10));
  let inputLimitStatus: string | null = null;
  let inputLimitCount = 0;
  try {
    const memBase = {
      type: 'preference' as const,
      agent: 'eval-synth',
      session_ref: 'sess-limit',
      source_refs: ['synth:limit'],
      evidence: 'user_statement' as const,
      stance: 'confirmed' as const,
      occurred_at: '2026-03-01T00:00:00.000Z',
      valid_from: '2026-03-01T00:00:00.000Z',
      authorization_ref: 'auth-limit',
    };
    for (let i = 0; i < 22; i++) {
      await captureMemory(
        fLimit.env,
        {
          ...memBase,
          memory_id: `mem_bytelim_${String(i).padStart(2, '0')}`,
          topic: `byte-cap-topic-${i}`,
          summary: `关于长文本切分与陶艺烧窑温度控制的详细个人偏好记录编号${i}，` + '包含升温曲线釉面状态与窑炉通风细节说明。'.repeat(6),
        },
        [MEMORY_SCOPE],
        fLimit.fetcher,
      );
      inputLimitCount++;
    }
    const ai = createOfflineAiBinding();
    const envLim: SearchEnv & SemanticEnv = {
      ...fLimit.env,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      SEMANTIC_VECTORS: 'disabled',
      AI: ai,
    };
    const resLim = await retrieveContext(
      envLim,
      { query: '请帮我汇总关于长文本切分与陶艺烧窑温度控制的详细个人偏好记录', limit: 1 },
      makeOfflineNoteFetcher(fLimit.sql),
    );
    inputLimitStatus = 'semantic_lite' in resLim ? (resLim.semantic_lite?.status ?? null) : null;
  } finally {
    fLimit.sql.close();
  }

  // 3. Vector top-24 from/to starvation probe (semantic-vectors.ts:646)
  const fStarve = (await buildSyntheticCorpus()).fixture;
  fStarve.env.SEARCH_DB = alignDbClock(fStarve.env.SEARCH_DB, FROZEN_CLOCK.slice(0, 10));
  let starvedToZero = false;
  let inWindowReturned = false;
  try {
    const baseMem = {
      type: 'preference' as const,
      agent: 'eval-synth',
      session_ref: 'sess-starve',
      source_refs: ['synth:starve'],
      evidence: 'user_statement' as const,
      stance: 'confirmed' as const,
      authorization_ref: 'auth-starve',
    };
    // 26 out-of-window (2025) memories with identical high-cosine vector
    for (let i = 0; i < 26; i++) {
      await captureMemory(
        fStarve.env,
        {
          ...baseMem,
          memory_id: `mem_starve_old_${String(i).padStart(2, '0')}`,
          topic: `starve-old-${i}`,
          summary: `二零二五年山脊徒步装备记录 ${i}：防风帐篷与轻量化背负系统测试`,
          occurred_at: '2025-06-15T00:00:00.000Z',
          valid_from: '2025-06-15T00:00:00.000Z',
        },
        [MEMORY_SCOPE],
        fStarve.fetcher,
      );
    }
    // 1 in-window (2026-04) target memory with slightly lower cosine
    await captureMemory(
      fStarve.env,
      {
        ...baseMem,
        memory_id: 'mem_starve_target_2026',
        topic: 'starve-target',
        summary: '四月野外露营轻量避风外帐配置复盘',
        occurred_at: '2026-04-10T00:00:00.000Z',
        valid_from: '2026-04-10T00:00:00.000Z',
      },
      [MEMORY_SCOPE],
      fStarve.fetcher,
    );
    const highVec = simulateBgeM3Embedding('山脊徒步防风帐篷轻量化背负系统');
    const medVec = highVec.map((v, idx) => (idx % 5 === 0 ? v * 0.5 : v));
    const starveAi = {
      async run(_model: string, input: unknown) {
        const texts = (input as { text: string[] }).text;
        return {
          data: texts.map(t => (t.includes('四月野外露营') ? medVec : highVec)),
        };
      },
    };
    const envStarve: SearchEnv & SemanticEnv = {
      ...fStarve.env,
      SEMANTIC_LITE: 'enabled',
      SEMANTIC_POLICY: 'filtered-v1',
      AI: starveAi,
    };
    await syncSemanticVectors(envStarve, 100);
    fStarve.sql.prepare('DELETE FROM semantic_daily_usage').run();
    const resStarve = await vectorRecallCandidates({
      env: envStarve,
      query: '今年四月露营外帐怎么配置的',
      asOf: FROZEN_CLOCK,
      projects: [],
      excludePaths: new Set(),
      budget: 1024,
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-04-30T23:59:59.000Z',
    });
    starvedToZero = resStarve.hits.length === 0;
    inWindowReturned = resStarve.hits.some(h => h.hit.id === 'mem_starve_target_2026');
  } finally {
    fStarve.sql.close();
  }

  return {
    int8QuantizationAudit: {
      pairsChecked,
      smoothMaxAbsError: round4(smoothMax),
      smoothMeanAbsError: round4(smoothSum / pairsChecked),
      rogueOutlierMaxAbsError: round4(rogueMax),
      rogueOutlierMeanAbsError: round4(rogueSum / pairsChecked),
    },
    inputLimit8192Probe: {
      triggered: inputLimitStatus === 'input_limit',
      status: inputLimitStatus,
      candidatesAttempted: inputLimitCount,
    },
    vectorTop24StarvationProbe: {
      starvedToZero,
      outOfWindowDistractors: 26,
      inWindowTargetReturned: inWindowReturned,
    },
  };
}

export async function runV11Evaluation(options: { includeCases?: boolean } = {}): Promise<EvaluationReport> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Network access is strictly forbidden during offline v1.1.1 evaluation');
  };
  mock.timers.enable({ apis: ['Date'], now: Date.parse(FROZEN_CLOCK) });

  try {
    const scanRun = await runMode('lexical-scan', { captureRawResponses: true });
    const ftsRun = await runMode('lexical-fts5', { captureRawResponses: true });
    const lexRerankRun = await runMode('lexical+rerank');
    const hybNoRerankRun = await runMode('hybrid-no-rerank');
    const hybFullRun = await runMode('hybrid-full');

    // Verify 100% lossless FTS5 parity vs lexical-scan across ALL 62 cases
    const recallMismatches: Array<{ id: string; reason: string }> = [];
    for (const tc of EVAL_CASES) {
      const a = scanRun.rawAt5.get(tc.id);
      const b = ftsRun.rawAt5.get(tc.id);
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        recallMismatches.push({ id: tc.id, reason: 'matches/truncation/insufficient_evidence differed from lexical-scan' });
      }
    }

    const searchParity = await runSearchContentParityProbe();
    const thresholdSweep = await runThresholdSweep(hybFullRun.summary);
    const diagnostics = await runBoundaryDiagnosticProbes();

    // Aggregate stage-by-stage funnel drop-off from hybrid-full
    const posFull = hybFullRun.caseResults.filter(r => !r.negativeOnly && r.funnel);
    const dropStageCounts: Record<string, number> = {};
    for (const r of posFull) {
      const k = r.dropStage ?? 'unknown';
      dropStageCounts[k] = (dropStageCounts[k] ?? 0) + 1;
    }

    const misses = posFull
      .filter(r => r.recallAt5 < 1)
      .map(r => ({
        id: r.id,
        bucket: r.bucket,
        boundaryTag: r.boundaryTag,
        dropStage: r.dropStage ?? 'unknown',
        targetPath: r.funnel!.targetPath,
        semanticStatus: r.semanticStatus,
        vectorMaxCosine: r.funnel!.vectorMaxCosine,
        rerankTopScore: r.funnel!.rerankTopScore,
        rerankTargetScore: r.funnel!.rerankTargetScore,
        returnedPathsAt5: r.returnedPathsAt5,
      }));

    // Regression gate invariants
    const failures: string[] = [];
    const allSummaries = [scanRun.summary, ftsRun.summary, lexRerankRun.summary, hybNoRerankRun.summary, hybFullRun.summary];
    for (const s of allSummaries) {
      if (s.errors > 0) failures.push(`${s.mode}: ${s.errors} invocation errors`);
      if (s.forbiddenLeakCases > 0) failures.push(`${s.mode}: ${s.forbiddenLeakCases} forbidden leakage violations`);
    }
    if (recallMismatches.length > 0) failures.push(`FTS5 parity broken on ${recallMismatches.length} recall cases`);
    if (!searchParity.searchContentWithoutMirrorsParity || !searchParity.searchContentWithMirrorsParity) {
      failures.push('searchContent FTS5 parity mismatch vs full scan');
    }
    if (hybFullRun.ineligibleVectorsLeaked.length > 0) {
      failures.push(`Ineligible records embedded in semantic_vectors: ${hybFullRun.ineligibleVectorsLeaked.join(', ')}`);
    }
    if (diagnostics.int8QuantizationAudit.smoothMaxAbsError >= 0.005 || diagnostics.int8QuantizationAudit.smoothMeanAbsError >= 0.001) {
      failures.push(
        `Smooth Int8 cosine error exceeded bound: max=${diagnostics.int8QuantizationAudit.smoothMaxAbsError}, mean=${diagnostics.int8QuantizationAudit.smoothMeanAbsError}`,
      );
    }
    if (hybFullRun.summary.recallAt5 < 0.60) {
      failures.push(`hybrid-full Recall@5 regressed below 0.60 floor: ${hybFullRun.summary.recallAt5}`);
    }
    if (hybFullRun.summary.byBucket['zero-overlap-structured'].recallAt5 < 0.70) {
      failures.push(
        `hybrid-full zero-overlap-structured Recall@5 regressed below 0.70 floor: ${hybFullRun.summary.byBucket['zero-overlap-structured'].recallAt5}`,
      );
    }
    if (hybFullRun.summary.byBucket['exact-bilingual'].recallAt5 < 0.90) {
      failures.push(
        `hybrid-full exact-bilingual Recall@5 regressed below 0.90 floor: ${hybFullRun.summary.byBucket['exact-bilingual'].recallAt5}`,
      );
    }

    return {
      protocol: 'ocb-v1.1.1-systematic-recall-eval-v1',
      clock: FROZEN_CLOCK,
      corpusCounts: {
        ...hybFullRun.built.counts,
        vectorsEmbedded: hybFullRun.vectorsEmbedded,
        vectorsSkipped: hybFullRun.vectorsSkipped,
        ineligibleVectorsLeaked: hybFullRun.ineligibleVectorsLeaked,
      },
      ftsParity: {
        recallCasesChecked: EVAL_CASES.length,
        recallExactMatchCount: EVAL_CASES.length - recallMismatches.length,
        recallMismatches,
        ...searchParity,
      },
      ablations: {
        'lexical-scan': scanRun.summary,
        'lexical-fts5': ftsRun.summary,
        'lexical+rerank': lexRerankRun.summary,
        'hybrid-no-rerank': hybNoRerankRun.summary,
        'hybrid-full': hybFullRun.summary,
      },
      funnelBreakdown: {
        stageCounts: {
          totalPositiveTargets: posFull.length,
          indexedInDb: posFull.filter(r => r.funnel!.indexedInDb).length,
          embeddedInVectors: posFull.filter(r => r.funnel!.embeddedInVectors).length,
          lexicalCandidate: posFull.filter(r => r.funnel!.lexicalCandidate).length,
          lexicalTop5: posFull.filter(r => r.funnel!.lexicalTop5).length,
          vectorCandidateAt050: posFull.filter(r => r.funnel!.vectorCandidateAt050).length,
          mergedRerankPool: posFull.filter(r => r.funnel!.mergedRerankPool).length,
          finalReturnedAt5: posFull.filter(r => r.funnel!.finalReturnedAt5).length,
          finalReturnedAt10: posFull.filter(r => r.funnel!.finalReturnedAt10).length,
        },
        dropStageCounts,
        misses,
      },
      thresholdSweep,
      diagnostics,
      gate: {
        passed: failures.length === 0,
        failures,
      },
      ...(options.includeCases
        ? {
            casesByMode: {
              'lexical-scan': scanRun.caseResults,
              'lexical-fts5': ftsRun.caseResults,
              'lexical+rerank': lexRerankRun.caseResults,
              'hybrid-no-rerank': hybNoRerankRun.caseResults,
              'hybrid-full': hybFullRun.caseResults,
            },
          }
        : {}),
    };
  } finally {
    mock.timers.reset();
    globalThis.fetch = originalFetch;
  }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatMarkdownReport(report: EvaluationReport): string {
  const lines: string[] = [];
  lines.push(`# OCB v1.1.1 Systematic Recall Evaluation Report (${report.protocol})`);
  lines.push(
    `Corpus: ${report.corpusCounts.userNotes} user notes (+${report.corpusCounts.mirrorNotes} mirrors), `
    + `${report.corpusCounts.memories} memories, ${report.corpusCounts.activities} activities, ${report.corpusCounts.episodes} episodes | `
    + `Vectors: ${report.corpusCounts.vectorsEmbedded} embedded (${report.corpusCounts.vectorsSkipped} skipped, ${report.corpusCounts.ineligibleVectorsLeaked.length} ineligible leaked) | `
    + `Cases: ${EVAL_CASES.length} (${report.ablations['hybrid-full'].positiveCases} positive, ${report.ablations['hybrid-full'].negativeCases} safety/negative)`,
  );
  lines.push('');
  lines.push('## 1. Ablation Matrix (Overall Positive Cases)');
  lines.push('| Mode | R@1 | R@3 | R@5 (+sup) | R@5 (matches) | R@10 | MRR | P@5 | FPR@5 | Trunc | Sup(+) | InsuffBug | Leaks |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const modes: AblationMode[] = ['lexical-scan', 'lexical-fts5', 'lexical+rerank', 'hybrid-no-rerank', 'hybrid-full'];
  for (const m of modes) {
    const s = report.ablations[m];
    lines.push(
      `| ${m} | ${pct(s.recallAt1)} | ${pct(s.recallAt3)} | ${pct(s.recallAt5)} | ${pct(s.matchesOnlyRecallAt5)} | ${pct(s.recallAt10)} | ${s.mrr.toFixed(3)} | ${pct(s.precisionAt5)} | ${pct(s.falsePositiveRateAt5)} | ${s.candidateTruncatedCases} | ${s.supplementsAdded} (+${s.supplementRescues}) | ${s.insufficientEvidenceBugCases} | ${s.forbiddenLeakCases} |`,
    );
  }
  lines.push('');
  lines.push('## 2. Bucket Breakdown (Recall@5 / MRR: `lexical-fts5` -> `hybrid-no-rerank` -> `hybrid-full`)');
  lines.push('| Bucket | Pos Cases | lex-fts5 R@5 | lex+rr R@5 | hyb-no-rr R@5 | hyb-full R@5 | hyb-full MRR | hyb-full P@5 | hyb-full FPR@5 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const buckets: BucketId[] = [
    'exact-bilingual',
    'zh-longtail-edge',
    'zero-overlap-structured',
    'zero-overlap-raw-notes',
    'boundary-hard-negatives',
  ];
  for (const b of buckets) {
    const fts = report.ablations['lexical-fts5'].byBucket[b];
    const lrr = report.ablations['lexical+rerank'].byBucket[b];
    const hnr = report.ablations['hybrid-no-rerank'].byBucket[b];
    const hf = report.ablations['hybrid-full'].byBucket[b];
    lines.push(
      `| ${b} | ${hf.positiveCases} | ${pct(fts.recallAt5)} | ${pct(lrr.recallAt5)} | ${pct(hnr.recallAt5)} | ${pct(hf.recallAt5)} | ${hf.mrr.toFixed(3)} | ${pct(hf.precisionAt5)} | ${pct(hf.fprAt5)} |`,
    );
  }
  lines.push('');
  lines.push('## 3. FTS5 Parity & Fallback Diagnostics');
  lines.push(
    `- Recall FTS5 lossless parity vs lexical-scan: **${report.ftsParity.recallExactMatchCount}/${report.ftsParity.recallCasesChecked}**`,
  );
  lines.push(
    `- FTS5 used on ${report.ablations['lexical-fts5'].ftsUsedCases} cases; fell back to full scan on ${report.ablations['lexical-fts5'].ftsFallbackCases} cases: ${report.ablations['lexical-fts5'].ftsFallbackIds.join(', ') || 'none'}`,
  );
  lines.push(
    `- searchContent parity: withoutMirrors=${report.ftsParity.searchContentWithoutMirrorsParity} (expectedFTS=${report.ftsParity.searchContentWithoutMirrorsFtsMatchesExpected}), `
    + `withMirrors=${report.ftsParity.searchContentWithMirrorsParity} (ftsDisabledByMirrorBug=${report.ftsParity.searchContentWithMirrorsFtsDisabledByMirrorBug})`,
  );
  lines.push('');
  lines.push('## 4. Stage-by-Stage Funnel Drop-off (`hybrid-full`)');
  const sc = report.funnelBreakdown.stageCounts;
  lines.push(
    `Indexed(${sc.indexedInDb}) -> Embedded(${sc.embeddedInVectors}) | LexCand(${sc.lexicalCandidate}) -> LexTop5(${sc.lexicalTop5}) | VecCand@0.50(${sc.vectorCandidateAt050}) -> RerankPool(${sc.mergedRerankPool}) -> Final@5(${sc.finalReturnedAt5}) / Final@10(${sc.finalReturnedAt10})`,
  );
  lines.push('');
  lines.push('| Drop Stage | Count |');
  lines.push('| --- | ---: |');
  for (const [stage, count] of Object.entries(report.funnelBreakdown.dropStageCounts).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${stage} | ${count} |`);
  }
  lines.push('');
  lines.push('## 5. Threshold Sweep Curves');
  lines.push('### 5a. Vector Cosine Threshold Sweep (`rerankMinScore = 0.50`)');
  lines.push('| vecMin | R@5 | Struct-Zero R@5 | MRR | P@5 | FPR@5 | Sup(T/F) |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of report.thresholdSweep.vectorSweepAtRerank050) {
    lines.push(
      `| ${p.vectorMinScore.toFixed(2)} | ${pct(p.recallAt5)} | ${pct(p.structuredZeroOverlapRecallAt5)} | ${p.mrr.toFixed(3)} | ${pct(p.precisionAt5)} | ${pct(p.falsePositiveRateAt5)} | ${p.supplementsAdded} (${p.trueSupplements}/${p.falseSupplements}) |`,
    );
  }
  lines.push('');
  lines.push('### 5b. Reranker Score Cutoff Sweep (`vectorMinScore = 0.50`)');
  lines.push('| rrMin | R@5 | Struct-Zero R@5 | MRR | P@5 | FPR@5 | Sup(T/F) |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of report.thresholdSweep.rerankSweepAtVector050) {
    lines.push(
      `| ${p.rerankMinScore.toFixed(2)} | ${pct(p.recallAt5)} | ${pct(p.structuredZeroOverlapRecallAt5)} | ${p.mrr.toFixed(3)} | ${pct(p.precisionAt5)} | ${pct(p.falsePositiveRateAt5)} | ${p.supplementsAdded} (${p.trueSupplements}/${p.falseSupplements}) |`,
    );
  }
  lines.push('');
  lines.push('## 6. Boundary Probes & Regression Gate');
  const d = report.diagnostics;
  lines.push(
    `- Int8 Quantization (${d.int8QuantizationAudit.pairsChecked} pairs): smooth maxErr=${d.int8QuantizationAudit.smoothMaxAbsError}, meanErr=${d.int8QuantizationAudit.smoothMeanAbsError}; `
    + `rogue-10x-outlier maxErr=${d.int8QuantizationAudit.rogueOutlierMaxAbsError}, meanErr=${d.int8QuantizationAudit.rogueOutlierMeanAbsError}`,
  );
  lines.push(
    `- 8192B input_limit abort probe (${d.inputLimit8192Probe.candidatesAttempted} long memories): triggered=${d.inputLimit8192Probe.triggered} (status=${d.inputLimit8192Probe.status})`,
  );
  lines.push(
    `- Vector top-24 date-window starvation probe (${d.vectorTop24StarvationProbe.outOfWindowDistractors} old distractors): starvedToZero=${d.vectorTop24StarvationProbe.starvedToZero} (inWindowReturned=${d.vectorTop24StarvationProbe.inWindowTargetReturned})`,
  );
  lines.push(`- Sweep (0.50, 0.50) exact match vs hybrid-full: ${report.thresholdSweep.defaultPointMatchesHybridFull}`);
  lines.push(`- Gate: **${report.gate.passed ? 'PASSED' : 'FAILED'}**${report.gate.failures.length ? ` (${report.gate.failures.join('; ')})` : ''}`);
  return lines.join('\n');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const jsonMode = args.has('--json');
  const checkMode = args.has('--check');
  const includeCases = args.has('--cases');

  const report = await runV11Evaluation({ includeCases });
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMarkdownReport(report));
  }
  if (checkMode && !report.gate.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
