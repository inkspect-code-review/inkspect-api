import test from 'node:test';
import assert from 'node:assert/strict';
import { advancePull, type Workflow } from '../../src/pull-request-workflow-core';
import type { Delivery } from '../../src/pull-request-github';

function workflow(limit?: number) {
  type Inputs = Parameters<typeof advancePull>;
  const row: Workflow = { id: 'workflow', organization_id: 'workspace', repository_id: '42', installation_id: '1', connection_id: 'connection', number: 7, state: {} };
  const worker = { automatic: true, automatic_round_limit: limit, subject: 'owner', full_name: 'example/repo' } as Inputs[1];
  const snapshot = { head: '', base: 'a'.repeat(40), baseRef: 'main', draft: false, open: true };
  const messages: Inputs[5] = [];
  const notices: string[] = [];
  let starts = 0, indexReads = 0;
  let job: { job: { id: string; status: string }; snapshot: { head: string; base_tip: string; repository_id: string } };
  const github = {
    snapshot: async () => ({ ...snapshot }), eyes: async () => {}, commentEyes: async () => {},
    canReview: async (sender: string) => sender === 'owner',
    deliver: async (receipt: Delivery, marker: string, body: string) => {
      if (marker.includes('round-limit') && body !== receipt.body) notices.push(body);
      receipt.id ??= 1; receipt.body = body;
    },
  } as unknown as Inputs[2];
  const services = {
    engineRequest: async () => job,
    lastIndexed: async () => { indexReads++; return { progress: { indexed: true } }; },
    reviewLifecycle: { start: async () => {
      starts++;
      job = { job: { id: 'J-' + String(starts).padStart(32, '0'), status: 'running' },
        snapshot: { head: snapshot.head, base_tip: snapshot.base, repository_id: row.repository_id } };
      return job;
    }, settle: async () => {} },
  } as unknown as Inputs[7];
  const step = () => advancePull(row, worker, github, async () => {}, async () => {}, messages, async () => {}, services);
  const push = (n: number) => { snapshot.head = n.toString(16).padStart(40, '0'); return step(); };
  const request = (sender: string) => messages.push({ comment_id: String(messages.length + 1), kind: 'issue', intent: 'review', reply_to: null, sender, state: {} });
  return { row, step, push, request, worker, notices, get starts() { return starts; }, get indexReads() { return indexReads; } };
}

test('twenty automatic admissions per PR, one pause notice and one manual admission per authorized request', async () => {
  const f = workflow();
  for (let head = 1; head <= 20; head++) { await f.push(head); await f.step(); }
  assert.equal(f.starts, 20);
  for (const head of [21, 21, 22]) assert.equal(await f.push(head), null);
  f.request('visitor'); await f.step();
  assert.equal(f.indexReads, 20);
  assert.equal(f.starts, 20);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /20 automatic review rounds/);
  assert.match(f.notices[0], /@[a-z0-9-]+ review`/);
  f.request('owner'); await f.step(); await f.step();
  assert.equal(f.starts, 21);
  assert.equal(f.row.state.automaticRounds, 20);
  await f.push(23);
  assert.equal(f.starts, 21);
  assert.equal(f.notices.length, 1);
  const other = workflow(); await other.push(1);
  assert.equal(other.starts, 1);
});

test('with automation disabled only a fresh authorized comment starts a review', async () => {
  const f = workflow();
  f.worker.automatic = false;
  await f.push(1);
  f.request('visitor'); await f.step();
  assert.equal(f.indexReads, 0);
  assert.equal(f.row.state.eyes, undefined);
  f.request('owner'); await f.step(); await f.step();
  assert.equal(f.starts, 1);
  assert.equal(f.row.state.automaticRounds, 0);
  await f.push(2);
  assert.equal(f.indexReads, 1);
  assert.equal(f.starts, 1);
  f.request('owner'); await f.step(); await f.step();
  assert.equal(f.starts, 2);
  assert.equal(f.row.state.automaticRounds, 0);
});

test('raising or disabling the limit resumes the current head; manual reviews do not use a round', async () => {
  const f = workflow(1);
  f.request('owner'); await f.push(1);
  assert.equal(f.row.state.automaticRounds, 0);
  await f.push(2); await f.push(3);
  assert.equal(f.starts, 2);
  f.worker.automatic_round_limit = 2; await f.step(); await f.push(4);
  assert.equal(f.starts, 3);
  f.worker.automatic_round_limit = 0; await f.step(); await f.push(5);
  assert.equal(f.starts, 5);
});

test('existing PRs use their saved rounds and finish an already admitted job', async () => {
  const f = workflow(5); await f.push(1);
  delete f.row.state.automaticRounds;
  f.row.state.round = 5;
  await f.step();
  assert.equal(f.row.state.automaticRounds, 5);
  assert.equal(f.notices.length, 0);
  await f.push(2);
  assert.equal(f.starts, 1);
  assert.equal(f.notices.length, 1);
});
