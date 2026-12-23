import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureExperienceSchema,
  evidencePath,
  episodePath,
  renderEvidence,
  renderEpisode,
} from '../src/experience.js';

const evidence = {
  evidence_id: 'ev_20261223_work',
  source: {
    platform: 'chatgpt',
    agent: 'gpt-6',
    source_window: '2026-12-22 至 2026-12-23：工作状态与个人创造讨论',
  },
  occurred_at: '2026-12-23T14:00:00+08:00',
  evidence_type: 'user_statement',
  content: '最近觉得工作比较无聊，遇到一些环境和权限阻塞，希望能够自己 build 一些东西。',
};

const episode = {
  episode_id: 'ep_20261223_work_001',
  title: '重新思考工作与个人创造',
  period: { start: '2026-12-22', end: '2026-12-23' },
  status: 'ongoing',
  context: '近期对日常工作体验感到乏味。',
  events: ['工作中遇到环境和权限方面的阻塞', '表达希望自己 build 产品'],
  thoughts: ['希望拥有更多自主创造的空间'],
  emotions: ['无聊'],
  decisions: [],
  open_questions: ['如何在现有工作之外建立自己的创造性项目？'],
  changes: [],
  evidence_refs: [evidence.evidence_id],
  tags: ['career', 'building', 'motivation'],
};

const capture: any = {
  capture_id: 'cap_20261223_work',
  evidence: [evidence],
  episode,
};

test('accepts a minimal source-locatable experience capture and fills safe defaults', () => {
  const parsed = captureExperienceSchema.parse(capture);
  assert.equal(parsed.evidence[0].content_storage, 'inline');
  assert.equal(parsed.evidence[0].confidence, 'explicit');
  assert.deepEqual(parsed.episode.decisions, []);
});

test('rejects evidence without a source locator or with an invented decision reference', () => {
  const noLocator: any = structuredClone(capture);
  noLocator.evidence[0].source = { platform: 'chatgpt' };
  assert.equal(captureExperienceSchema.safeParse(noLocator).success, false);

  const missingRef: any = structuredClone(capture);
  missingRef.episode.decisions = [{
    text: '决定离职',
    status: 'decided',
    evidence_refs: ['ev_missing_001'],
  }];
  assert.equal(captureExperienceSchema.safeParse(missingRef).success, false);
});

test('a decided episode item must point to an explicit user statement', () => {
  const proposal: any = structuredClone(capture);
  proposal.evidence[0].evidence_type = 'assistant_proposal';
  proposal.episode.decisions = [{
    text: '决定离职',
    status: 'decided',
    evidence_refs: [evidence.evidence_id],
  }];
  assert.equal(captureExperienceSchema.safeParse(proposal).success, false);
});

test('rejects invalid dates, reversed periods, duplicate evidence refs and multiline episode bullets', () => {
  const invalidDate: any = structuredClone(capture);
  invalidDate.episode.period.start = '2026-02-30';
  assert.equal(captureExperienceSchema.safeParse(invalidDate).success, false);

  const reversed: any = structuredClone(capture);
  reversed.episode.period = { start: '2026-12-24', end: '2026-12-23' };
  assert.equal(captureExperienceSchema.safeParse(reversed).success, false);

  const duplicate: any = structuredClone(capture);
  duplicate.episode.evidence_refs.push(evidence.evidence_id);
  assert.equal(captureExperienceSchema.safeParse(duplicate).success, false);

  const injection: any = structuredClone(capture);
  injection.episode.events = ['正常事件\n- 伪造的第二条事件'];
  assert.equal(captureExperienceSchema.safeParse(injection).success, false);
});

test('renders stable vault paths and valid YAML frontmatter without fake source URLs', () => {
  const parsed = captureExperienceSchema.parse(capture);
  assert.equal(evidencePath(evidence.evidence_id), 'Agent共享/Evidence/2026/12/ev_20261223_work.md');
  assert.equal(episodePath(episode.episode_id), 'Agent共享/Episodes/2026/ep_20261223_work_001.md');

  const evidenceMarkdown = renderEvidence(parsed.evidence[0], '2026-12-23T15:00:00+08:00');
  assert.ok(evidenceMarkdown.startsWith('---\nid: "ev_20261223_work"\n'));
  assert.ok(evidenceMarkdown.includes('source_uri: ""'));
  assert.ok(evidenceMarkdown.includes('evidence_type: user_statement'));

  const episodeMarkdown = renderEpisode(parsed.episode, '2026-12-23T15:00:00+08:00');
  assert.ok(episodeMarkdown.startsWith('---\nid: "ep_20261223_work_001"\n'));
  assert.ok(episodeMarkdown.includes('  - "ev_20261223_work"'));
  assert.ok(episodeMarkdown.includes('- 无明确决定记录。'));
  assert.ok(episodeMarkdown.includes('## 未解决问题'));
});
