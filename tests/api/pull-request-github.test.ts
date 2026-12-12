import { linkedFindingSummary, originalThread } from '../../src/continuing-findings';
import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubFailure, findingAnchor, lineScope, patchRightLines, PullGitHub, type Delivery, type ReviewCheck } from "../../src/pull-request-github";
import type { Worker } from "../../src/repository-store";

test('GitHub comment delivery recovers an ambiguous POST, reuses its ID and refuses foreign comments', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'inkspect-comment-'));
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const privateKey = join(directory, 'test.pem');
  await writeFile(privateKey, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const worker: Worker = { organization_id: 'org', repository_id: '17', connection_id: 'c', installation_id: '44', full_name: 'team/repo', queue_database: 'app', queue_schema: 'queue', app_id: '1', private_key_file: privateKey, size_bytes: '100', access_verified_at: new Date(), access_error: null };
  const marker = '<!-- inkspect:pr:unique -->';
  let granted = false, expectChecks = false;
  let posts = 0, patches = 0, drop = true, foreign = false;
  let comment: Record<string, unknown> | undefined;
  const saved: Delivery = {};
  const reactions: string[] = [];
  let state: Delivery = {};
  const save = async () => { Object.assign(saved, structuredClone(state)); };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/installation')) return Response.json({ id: 44, app_id: 1, permissions: { checks: granted ? 'write' : 'read' } });
    if (path.endsWith('/access_tokens')) {
      const payload = JSON.parse(String(init.body));
      assert.deepEqual(payload.permissions, { metadata: 'read', pull_requests: 'write', ...(expectChecks ? { checks: 'write' } : {}) });
      assert.deepEqual(payload.repository_ids, [17]);
      return Response.json({ token: 'test-only-token', repositories: [{ id: 17 }] });
    }
    if (path.endsWith('/pulls/1')) return Response.json({number:1,state:'open',draft:false,user:{login:'dependabot[bot]'},head:{sha:'b'.repeat(40)},base:{ref:'main',sha:'a'.repeat(40),repo:{id:17,full_name:'team/repo'}}});
    if (['/repos/team/repo/issues/comments/123/reactions', '/repos/team/repo/pulls/comments/456/reactions'].includes(path)) {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(String(init.body)), { content: 'eyes' });
      reactions.push(path);
      return Response.json({ id: 1 }, { status: reactions.length === 1 ? 201 : 200 });
    }
    if (path.endsWith('/issues/1/comments') && init.method === 'GET') return Response.json(comment ? [comment] : []);
    if (path.endsWith('/issues/1/comments') && init.method === 'POST') {
      posts++; assert.equal(saved.sending, true);
      comment = { id: 110 + posts, body: JSON.parse(String(init.body)).body, user: { type: 'Bot' }, performed_via_github_app: { id: 1 } };
      if (drop) throw new Error('connection lost after GitHub saved the comment');
      return Response.json(comment);
    }
    if (path.endsWith('/issues/comments/111') && init.method === 'GET') return comment ? Response.json({ ...comment, ...(foreign ? { performed_via_github_app: { id: 99 } } : {}) }) : Response.json({ message: 'Not Found' }, { status: 404 });
    if (path.endsWith('/issues/comments/111') && init.method === 'PATCH') { patches++; comment!.body = JSON.parse(String(init.body)).body; return Response.json(comment); }
    throw new Error(`Unexpected request ${init.method} ${path}`);
  });
  try {
    const signal = new AbortController().signal;
    assert.equal((await PullGitHub.open(worker, 1, signal, false, true)).checksEnabled, false);
    granted = true; expectChecks = true;
    assert.equal((await PullGitHub.open(worker, 1, signal, false, true)).checksEnabled, true);
    expectChecks = false;
    const github = await PullGitHub.open(worker, 1, signal);
    assert.equal(github.checksEnabled, false);
    assert.equal((await github.snapshot()).author,'dependabot[bot]');
    await github.commentEyes('issue', '123');
    await github.commentEyes('inline', '456');
    assert.deepEqual(reactions, ['/repos/team/repo/issues/comments/123/reactions', '/repos/team/repo/pulls/comments/456/reactions']);
    await assert.rejects(github.deliver(state, marker, 'Indexing', 'issue', save, async () => {}), /connection lost/);
    assert.equal(posts, 1); assert.equal(saved.sending, true);
    state = structuredClone(saved); drop = false;
    await github.deliver(state, marker, 'Reviewing', 'issue', save, async () => {});
    assert.equal(posts, 1); assert.equal(patches, 1); assert.equal(state.id, 111);
    await github.deliver(state, marker, 'Report ready', 'issue', save, async () => {});
    assert.equal(posts, 1); assert.equal(patches, 2);
    foreign = true;
    await assert.rejects(github.deliver(state, marker, 'Another report', 'issue', save, async () => {}), /ownership/);
    assert.equal(patches, 2);
    comment = undefined;
    await assert.rejects(github.deliver({ sending: true }, marker, 'Unknown', 'issue', async () => {}, async () => {}), /uncertain/);
    assert.equal(posts, 1);
    foreign = false;
    let guarded = false;
    await github.deliver(state, marker, 'Replacement after deletion', 'issue', save, async () => { guarded = true; });
    assert.equal(posts, 2); assert.equal(state.id, 112); assert.equal(state.sending, false);
    assert.equal(guarded, true);
    assert.equal(state.body, `${marker}\nReplacement after deletion`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a report-only review recovers the submitted review after a lost response', async () => {
  const marker = '<!-- inkspect:review:workflow:job -->';
  const head = 'a'.repeat(40);
  const delivery: Delivery = {};
  const receipt = { id: 45, user: {type:'Bot',login:'review[bot]'}, body: marker + '\nReport', commit_id: head, state:'COMMENTED' };
  let visible = false, posts = 0, guards = 0;
  const github: PullGitHub = Object.assign(Object.create(PullGitHub.prototype), {
    worker: {full_name:'team/repo'}, number:1, appSlug:'review',
    list: async () => [{...receipt, commit_id:'other'}, {...receipt, state:'PENDING'},
      {...receipt, user:{type:'User',login:'review'}}, ...(visible ? [receipt] : [])],
    request: async (path:string, method:string, payload:unknown) => {
      assert.equal(path, '/repos/team/repo/pulls/1/reviews');
      assert.equal(method, 'POST');
      assert.deepEqual(payload, {event:'COMMENT',commit_id:head,body:receipt.body});
      assert.ok(delivery.sending);
      if (++posts === 1) throw new GitHubFailure(429);
      throw new Error('lost response');
    },
  });
  const send = () => github.deliverReportReview(delivery, marker, head, 'Report', async () => {}, async () => { guards++; });
  await assert.rejects(send, /github_429/);
  await assert.rejects(send, /lost response/);
  await assert.rejects(send, /uncertain/);
  visible = true;
  await send(); await send();
  assert.equal(guards, 2); assert.equal(posts, 2); assert.equal(delivery.id, receipt.id);
});

test('a grouped review recovers only app-owned root receipts after losing the create response', async () => {
  const head = 'a'.repeat(40);
  const hint = 'Tekrar inceleme için `@custom-bot review again` yazın.';
  const findings = ['First finding\n\n**Verification**\nCheck the result.', 'Second finding'];
  const entries = findings.map((body, i) => ({ marker: `<!-- inkspect:finding:workflow:job:f${i + 1} -->`,
    delivery: {} as Delivery, body: body+'\n\n'+hint, anchor: {path:'app.ts',line:i+1,side:'RIGHT'} }));
  const roots = entries.map((entry,i) => ({ id:100+i, body:entry.marker+'\n'+findings[i]+(i === 1 ? '\n\n'+hint : ''),
    user:{type:'Bot',login:'review[bot]'} }));
  let posts = 0, visible = false, savedIntent = false;
  const github: PullGitHub = Object.assign(Object.create(PullGitHub.prototype), {
    worker:{full_name:'team/repo'},number:5,appSlug:'review',
    list: async () => [...roots.map(root => ({...root,user:{type:'User',login:'review'}})),
      {...roots[0],id:90,in_reply_to_id:2}, ...(visible ? roots : [])],
    request: async (path:string,method:string,payload:Record<string,unknown>) => {
      assert.equal(path,'/repos/team/repo/pulls/5/reviews'); assert.equal(method,'POST');
      assert.equal(payload.event,'COMMENT'); assert.equal(payload.commit_id,head);
      assert.deepEqual(payload.comments,entries.map((entry,i)=>({...entry.anchor,body:roots[i].body})));
      assert.ok(savedIntent); posts++; throw new Error('lost response');
    },
  });
  const send = () => github.deliverReview(entries,head,async()=>{savedIntent=entries.every(e=>e.delivery.sending);},async()=>{});
  await assert.rejects(send,/lost response/);
  await assert.rejects(send,/uncertain/);
  visible=true; await send(); await send();
  assert.equal(posts,1); assert.deepEqual(entries.map(e=>e.delivery.id),[100,101]);
});

test('a rejected grouped review retries once and links each submitted comment by marker',async () => {
  const head='b'.repeat(40);
  const entries = [1,2].map(n => ({marker:`<!-- inkspect:finding:w:j:f${n} -->`,body:'diagnosis',delivery:{} as Delivery,
    anchor:{path:'module.ts',side:'RIGHT',line:n+3,start_line:n,start_side:'RIGHT'}}));
  let attempts=0;
  const github: PullGitHub=Object.assign(Object.create(PullGitHub.prototype),{
    worker:{full_name:'team/repo'},number:8,appSlug:'review',
    request:async () => { if (++attempts===1) throw new GitHubFailure(422); return {id:123}; },
    list:async (path:string) => path.endsWith('/reviews/123/comments') ? entries.map((entry,i)=>({
      id:40+i,user:{type:'Bot',login:'review[bot]'},body:entry.marker+'\n'+entry.body,
    })).reverse() : [],
  });
  const send=()=>github.deliverReview(entries,head,async()=>{},async()=>{});
  await assert.rejects(send,/github_422/);
  assert.ok(entries.every(e=>!e.delivery.sending));
  await send(); await send();
  assert.equal(attempts,2); assert.deepEqual(entries.map(e=>e.delivery.id),[40,41]);
});

test('moved findings require an unambiguous diagnosis in the same file and named code scope', () => {
  const patch = (owner: string, extra: string[]) => patchRightLines([
    '@@ -1,4 +1,' + (5 + extra.length) + ' @@', ' class ' + owner + ' {',
    '   func refreshCache() {', ...extra, '+    cache.clear()', '   }', ' }',
  ].join('\n'));
  const scope = lineScope(patch('First', ['+    prepare()']), 4);
  const oldScope = lineScope(patch('First', []), 3);
  assert.ok(oldScope);
  const old={id:1,job:'previous',finding:'f1',path:'a.swift',line:3,outdated:true,scope:oldScope,body:'The cache refresh overwrites the last valid result'};
  const finding={id:'f2',location:{path:old.path,start_line:4}};
  const match=(threads:typeof old[],body=old.body)=>originalThread(threads,'current',finding,body,scope);
  assert.equal(match([old])?.id,1);
  const otherClass = lineScope(patch('Second', ['+    prepare()']), 4);
  assert.equal(originalThread([old],'current',finding,old.body,otherClass),undefined);
  const partial = patchRightLines('@@ -2 +8 @@ func refreshCache() {\n-old\n+new');
  assert.equal(lineScope(partial,8),undefined);
  assert.equal(lineScope(patchRightLines('@@ -7,2 +7,2 @@\n   func refreshCache() {\n+    cache.clear()'),8),undefined);
  const twoHunks = '@@ -1,2 +1,2 @@\n class First {\n   func refreshCache() {\n@@ -20 +20 @@ func refreshCache() {\n-old\n+    cache.clear()';
  assert.equal(lineScope(patchRightLines(twoHunks),20),undefined);
  assert.equal(lineScope(patch('First', []),4),undefined);
  assert.equal(match([{...old,path:'b.swift'}]),undefined);
  assert.equal(match([old],'A different defect'),undefined);
  assert.equal(match([old,{...old,id:2}]),undefined);
});

test('check delivery recovers a lost create receipt and updates the app-owned check', async () => {
  const check: ReviewCheck = { job: 'J-test', head: 'b'.repeat(40) };
  const writes: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const receipt = { external_id: check.job, head_sha: check.head, name: 'Inkspect', app: { id: 1 }, id: 42 };
  let guards = 0;
  const guard = async () => { guards++; };
  const github: PullGitHub = Object.assign(Object.create(PullGitHub.prototype), {
    worker: { full_name: 'team/repo', app_id: '1' },
    request: async (path: string, method = 'GET', body: Record<string, unknown>) => {
      if (method === 'GET') {
        assert.match(path, new RegExp('/commits/' + check.head + '/check-runs'));
        return { check_runs: [{ ...receipt, app: { id: 2 }, id: 11 }, ...(writes.length ? [receipt] : [])] };
      }
      writes.push({ path, method, body });
      if (method === 'POST') throw new Error('Lost create receipt');
      return receipt;
    },
  });
  await assert.rejects(github.updateCheck(check, 'in_progress', 'https://example.org', guard), /check unavailable/);
  await github.updateCheck(check, 'clean', 'https://example.org', guard);
  assert.equal(guards, 2);
  assert.deepEqual(writes.map(w => [w.method, w.path, w.body.status, w.body.conclusion]), [
    ['POST', '/repos/team/repo/check-runs', 'in_progress', undefined],
    ['PATCH', '/repos/team/repo/check-runs/42', 'completed', 'success'],
  ]);
  assert.equal(writes[0].body.head_sha, check.head);
  assert.equal(check.id, 42);
  assert.equal(check.phase, 'clean');
  const notice = { title: 'Review unavailable', summary: 'Check workspace settings.' };
  await github.updateCheck(check, 'unavailable', 'https://example.org', guard, notice);
  assert.equal(writes.at(-1)?.body.status, 'completed');
  assert.equal(writes.at(-1)?.body.conclusion, 'failure');
  assert.deepEqual(writes.at(-1)?.body.output, notice);
  check.threshold = 'P2';
  await github.updateCheck(check, 'blocking', 'https://example.org', guard);
  assert.equal(writes.at(-1)?.body.conclusion, 'failure');
  assert.match((writes.at(-1)?.body.output as { summary: string }).summary, /P0–P2/);
});

test('thread lookup selects the earliest open current-line finding by this app on this PR', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'inkspect-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privateKey = join(directory, 'test.pem');
  await writeFile(privateKey, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const method = PullGitHub.prototype.findingThreads;
  const github = Object.assign(Object.create(PullGitHub.prototype), {
    worker: { full_name: 'team/repo', app_id: '1', installation_id: '44', repository_id: '17', private_key_file: privateKey }, number: 7, appSlug: 'review-app', signal: new AbortController().signal,
  });
  const root = { body: '<!-- inkspect:finding:workflow:old-job:old-id -->\nFirst finding', fullDatabaseId: '4500000001', replyTo: null, author: { __typename: 'Bot', login: 'review-app' } };
  const thread = { id: 'current', path: 'manifest.json', line: 269, startLine: 263, diffSide: 'RIGHT', isOutdated: false, isResolved: false, comments: { nodes: [root] } };
  let pages = 0, history = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/installation')) return Response.json({ id: 44, app_id: 1, app_slug: 'review-app' });
    if (url.endsWith('/access_tokens')) {
      assert.deepEqual(JSON.parse(String(init.body)), { repository_ids: [17], permissions: { metadata: 'read', contents: 'read', pull_requests: 'read' } });
      return Response.json({ token: 'history-fixture', repositories: [{id: 17}] });
    }
    assert.equal(url, 'https://api.github.com/graphql');
    const { query, variables } = JSON.parse(String(init.body));
    assert.match(query, /originalCommit @include\(if: \$history\)/);
    assert.deepEqual(variables, { owner: 'team', repo: 'repo', number: 7, cursor: pages ? 'after-first' : null, history });
    if (history) assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer history-fixture');
    pages++;
    const nodes = pages === 1 ? [
      { ...thread, isResolved: true }, { ...thread, id: 'outdated', isOutdated: true, line: null, originalStartLine: 230, originalLine: 235 }, { ...thread, diffSide: 'LEFT' },
      ...[{ author: { __typename: 'Bot', login: 'other' } }, { author: { __typename: 'User', login: 'review-app' } },
        { replyTo: { id: 'reply' } }, { body: root.body.replace('workflow', 'different') }, { fullDatabaseId: '4500000002' }]
        .map(fields => ({ ...thread, comments: { nodes: [{ ...root, ...fields }] } })),
    ] : [thread];
    return Response.json({ data: { repository: { pullRequest: { reviewThreads: {
      nodes, pageInfo: { hasNextPage: pages === 1, endCursor: 'after-first' },
    } } } } });
  });
  assert.deepEqual((await method.call(github, 'workflow')).map(t => t.id), [4500000001, 4500000002]);
  assert.equal(pages, 2);
  pages = 0; history = true;
  const all = await method.call(github, 'workflow', true);
  assert.deepEqual(all.filter(t => t.outdated).map(t => [t.nodeId, t.line]), [['outdated', 230]]);
  assert.equal(all.find(t => !t.outdated)?.line, 263);
});

test('summary links posted finding titles and retains unmatched findings and report notes', () => {
  const findings = [{id:'a',title:'First [item]'}, {id:'b',title:'Second'}];
  const inlineBodies = Object.fromEntries(findings.map(f => [f.id, `**P2 · ${f.title}**\n\nDetails`]));
  const blocks = findings.map(f => `#### P2 · ${f.title}\n\nLocation: src/main.ts\n\n**Reason:** why ${f.id}\n\n**Suggested fix:** fix\n\n**Verification:** verify\n\n`);
  const body = '### Findings\n\n' + blocks.join('') + '> Verification gap: test\n\nFooter';
  const summary = linkedFindingSummary(body, findings, {a:{id:123}}, 'https://github.com/org/repo/pull/7', inlineBodies);
  assert.ok(summary.includes('[First &#91;item&#93;](https://github.com/org/repo/pull/7#discussion_r123)'));
  assert.ok(!summary.includes('why a')); assert.ok(summary.includes(blocks[1]));
  assert.ok(summary.endsWith('> Verification gap: test\n\nFooter'));
  const reordered = body.replace(blocks.join(''), [...blocks].reverse().join(''));
  assert.ok(linkedFindingSummary(reordered, findings, {a:{id:123}}, 'unused', inlineBodies).startsWith(reordered));
  const ambiguous = reordered.replace('#### P2 · Second', '#### P2 · First [item]');
  assert.ok(linkedFindingSummary(ambiguous, findings, {a:{id:123}}, 'unused', {a:inlineBodies.a, b:inlineBodies.a}).startsWith(ambiguous));
  const shortened = '### Findings\n\n' + blocks[0] + '> This comment omits findings';
  assert.ok(linkedFindingSummary(shortened, findings, {a:{id:123}}, 'unused', inlineBodies).startsWith(shortened));
  assert.equal(linkedFindingSummary(body, findings, {a:{}}, 'unused', inlineBodies), body);
});

test('verified inline findings appear once as links while undelivered details stay in the summary', () => {
  const findings = ['one', 'two', 'three'].map(id => ({ id, title: 'Issue ' + id }));
  const rule = '[REVIEW.md:8](https://github.com/org/repo/blob/main/REVIEW.md#L8)\n\n';
  const proof = 'Verified in 123abc456def.\n- src/one.ts:9–11\n- src/two.ts:18–18\n\n';
  const intro = '## Review summary\n\nChange overview\n\n### Scores\n\n4/5\n\n```mermaid\nflowchart TD\na --> b\n```\n\n';
  const footer = '[View the full report in Inkspect](https://example.test)\n\n---';
  const block = (id: string) => `#### P2 · Issue ${id}\n\nLocation: src/${id}.ts\n\n${id === 'one' ? rule : ''}**Reason:** why ${id}\n\n${proof}**Suggested fix:** fix\n\n**Verification:** verify\n\n`;
  const report = intro + '### Findings\n\n' + findings.map(f => block(f.id)).join('') + footer;
  const bodies = Object.fromEntries(findings.map(({id}) => [id, `**P2 · Issue ${id}**\n\nwhy ${id}\n\n**Suggested fix**\nfix\n\n${id === 'one' ? rule : ''}${proof}**Verification**\nverify`]));
  const posted = linkedFindingSummary(report, findings, {one:{id:123},two:{continued:456}}, 'pull', bodies);
  assert.ok(posted.startsWith(intro));
  assert.ok(posted.includes(block('three') + footer));
  assert.ok(!posted.includes('why one') && !posted.includes('why two'));
  assert.ok(!posted.includes('### Inline findings'));
  assert.equal(posted.match(/#discussion_r123/g)?.length, 1);
  assert.equal(posted.match(/#discussion_r456/g)?.length, 1);
  const mismatch = report.replace('123abc456def', '999abc456def');
  assert.ok(linkedFindingSummary(mismatch, findings, {one:{id:123}}, 'pull', bodies).startsWith(mismatch));
});

test('a partially recognized summary cannot transfer an inline receipt to the next finding', () => {
  const findings = [{ id: 'first', title: 'First' }, { id: 'second', title: 'Second' }];
  const inlineBodies = Object.fromEntries(findings.map(f => [f.id, `**P2 · ${f.title}**\n\nDetails`]));
  const blocks = findings.map(f =>
    `#### P2 · ${f.title}\n\nLocation: src/main.ts\n\n**Reason:** why ${f.id}\n\n**Suggested fix:** fix\n\n**Verification:** verify\n\n`);
  const report = '### Findings\n\n' + blocks[0].replace('why first', 'why first\ncontinued') + blocks[1] + '---';
  for (const receipt of [{ id: 123 }, { continued: 123 }]) {
    const summary = linkedFindingSummary(report, findings, { first: receipt }, 'https://github.com/org/repo/pull/7', inlineBodies);
    assert.ok(summary.startsWith(report));
    assert.ok(summary.includes('[First](https://github.com/org/repo/pull/7#discussion_r123)'));
  }
});

test('GitHub review anchors cover the entire engine range or leave it in the summary', () => {
  const lines = patchRightLines('@@ -1 +263,7 @@\n-old\n' + '+new\n'.repeat(7) + '@@ -30 +290 @@\n added');
  assert.deepEqual(findingAnchor(lines, { start_line: 263, end_line: 269 }), { start_line: 263, start_side: 'RIGHT', line: 269, side: 'RIGHT' });
  assert.deepEqual(findingAnchor(lines, { start_line: 269 }), { line: 269, side: 'RIGHT' });
  for (const end of [262, 270, 290, Number.MAX_SAFE_INTEGER]) {
    assert.equal(findingAnchor(lines, { start_line: 263, end_line: end }), undefined);
  }
});

test('single-line prose uses an unambiguous adjacent edit in the same hunk; patches keep their exact range', () => {
  const lines = patchRightLines('@@ -35,3 +35,3 @@\n before\n-old\n+new\n \n@@ -50,3 +50,3 @@\n+left\n \n+right');
  assert.deepEqual(findingAnchor(lines, { start_line: 37 }), { line: 36, side: 'RIGHT' });
  assert.equal(findingAnchor(lines, { start_line: 51 }), undefined);
  assert.deepEqual(findingAnchor(lines, { start_line: 37 }, true), { line: 37, side: 'RIGHT' });
  assert.deepEqual(findingAnchor(lines, { start_line: 36, end_line: 37 }, true),
    { start_line: 36, start_side: 'RIGHT', line: 37, side: 'RIGHT' });
});

test('resolution retries across reviews reuse the original app reply without editing or posting again', async () => {
  const requests: string[] = [];
  const parent = 29;
  const marker = (job: string) => `<!-- inkspect:resolution:${job}:${parent} -->`;
  const original = { id: 90, in_reply_to_id: parent, user: { type: 'Bot' }, performed_via_github_app: { id: 1 },
    body: marker('old') + '\nOriginal evidence' };
  const rows = [
    { ...original, id: 10, performed_via_github_app: { id: 9 } },
    { ...original, id: 11, in_reply_to_id: 30 },
    { ...original, id: 12, body: '<!-- inkspect:resolution:old:30 -->\nOther finding' },
    { ...original, id: 13, body: 'Verified in a different commit' },
  ];
  const github: PullGitHub = Object.assign(Object.create(PullGitHub.prototype), {
    worker: { full_name: 'team/repo', app_id: '1' }, number: 1,
    list: async () => rows,
    request: async (path: string, method: string, payload: { body: string }) => {
      requests.push(method);
      assert.equal(path, '/repos/team/repo/pulls/1/comments/29/replies');
      assert.equal(method, 'POST');
      rows.push({ ...original, body: payload.body });
      throw Error('lost response');
    },
  });
  const send = (state: Delivery, job: string) => github.deliver(state, marker(job), 'Evidence ' + job,
    'inline', async () => {}, async () => {}, { reply_to: parent }, 'first-resolution');
  const pending: Delivery = {};
  await assert.rejects(send(pending, 'old'), /lost response/);
  assert.equal(pending.sending, true);
  const posted = rows.pop()!;
  await assert.rejects(send(pending, 'next'), /comment_creation_uncertain/);
  rows.push(posted);
  const recovered: Delivery[] = [pending, {}, {}];
  for (const [index, state] of recovered.entries()) {
    await send(state, 'new-' + index);
    assert.equal(state.id, original.id);
    assert.equal(state.body, marker('old') + '\nEvidence old');
  }
  assert.deepEqual(requests, ['POST']);
});

test('localized reports link findings and preserve the language of continuing threads', async () => {
  const { englishPublicationLabels } = await import('../../src/pull-request-report');
  const { sameIssue } = await import('../../src/continuing-findings');
  const labels = { ...englishPublicationLabels, findings: 'Bulgular', location: 'Konum', reason: 'Neden',
    fix: 'Önerilen düzeltme', verification: 'Doğrulama', inline: 'Satır içi bulgular', continued: 'Devam eden bulgular',
    full_report: 'Raporun tamamını görüntüle' };
  const body = '### Bulgular\n\n#### P2 · Eksik kontrol\n\nKonum: `a.ts:1..1`\n\n**Neden:** Süre doldu.\n\n**Önerilen düzeltme:** Süreyi kontrol edin.\n\n**Doğrulama:** Deneyin.\n\n[Raporun tamamını görüntüle](https://example.test)';
  const finding = { id: 'a', title: 'Eksik kontrol' };
  const inline = '**P2 · Eksik kontrol**\n\nSüre doldu.\n\n**Önerilen düzeltme**\nSüreyi kontrol edin.\n\n**Doğrulama**\nDeneyin.';
  const posted = linkedFindingSummary(body, [finding], {a: {id:123}}, 'pull', {a:inline}, labels);
  assert.equal(posted, '### Bulgular\n\n- [Eksik kontrol](pull#discussion_r123)\n\n[Raporun tamamını görüntüle](https://example.test)');
  const continued = linkedFindingSummary(body, [finding], {a:{continued:123}}, 'pull', {a:inline}, labels);
  assert.ok(continued.includes('### Devam eden bulgular (1)'));
  assert.ok(!continued.includes('### Bulgular') && !continued.includes('earlier reviews'));
  assert.ok(sameIssue(inline, inline.replace('Deneyin.', 'Yeniden deneyin.')));
});

test('verified thread resolution uses a repository-scoped contents writer and checks the mutation receipt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'inkspect-resolve-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privateKey = join(directory, 'test.pem');
  await writeFile(privateKey, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const worker = { full_name: 'team/repo', repository_id: '17', installation_id: '44', app_id: '1', private_key_file: privateKey } as Worker;
  let contents = 'read', writes = 0, tokens = 0;
  let reply: object = { data: { resolveReviewThread: { thread: { id: 'thread', isResolved: true } } } };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/installation')) return Response.json({ id: 44, app_id: 1, permissions: { contents } });
    const body = JSON.parse(String(init.body));
    if (path.endsWith('/access_tokens')) {
      assert.deepEqual(body.repository_ids, [17]);
      const writer = body.permissions.contents === 'write';
      assert.deepEqual(body.permissions, { metadata: 'read', pull_requests: 'write', ...(writer ? { contents: 'write' } : {}) });
      if (writer) tokens++;
      return Response.json({ token: writer ? 'resolver' : 'publisher', repositories: [{ id: 17 }] });
    }
    assert.equal(path, '/graphql');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer resolver');
    assert.match(body.query, /^mutation .*resolveReviewThread/);
    assert.deepEqual(body.variables, { thread: 'thread' });
    writes++;
    return Response.json(reply);
  });
  const open = () => PullGitHub.open(worker, 1, new AbortController().signal);
  assert.equal(await (await open()).resolveFindingThread('thread'), false);
  assert.equal(writes, 0);
  contents = 'write';
  const client = await open();
  assert.equal(await client.resolveFindingThread('thread'), undefined);
  reply = { errors: [{ type: 'FORBIDDEN' }] };
  assert.equal(await client.resolveFindingThread('thread'), false);
  reply = { data: { resolveReviewThread: { thread: { id: 'thread', isResolved: false } } } };
  await assert.rejects(client.resolveFindingThread('thread'), /Cannot confirm/);
  reply = { errors: [{ type: 'RATE_LIMITED' }] };
  await assert.rejects(client.resolveFindingThread('thread'), /Cannot confirm/);
  assert.equal(tokens, 1);
  assert.equal(writes, 4);
});

test('dashboard thread snapshots include historical roots, reject foreign markers, and reflect reopening', async () => {
  let closed = true;
  const root = (body: string, login = 'review-app[bot]') => ({
    fullDatabaseId: 7, body, author: { __typename: 'Bot', login }
  });
  const marked = '<!-- inkspect:finding:flow:job:f -->\nOriginal';
  const client = Object.assign(Object.create(PullGitHub.prototype), {
    worker: {full_name:'team/repo'}, number:1, appSlug:'review-app',
    githubRequest: async (_path: string,_method: string, body: {variables:{cursor:string|null}}) => {
      const first = body.variables.cursor === null;
      const roots = first ? [root(marked,'other[bot]'),root(marked.replace('flow','another'))] : [root(marked)];
      return { data: { repository: { pullRequest: { reviewThreads: {
        nodes: roots.map(r => ({ isOutdated:true, isResolved:closed, comments:{nodes:[r]} })),
        pageInfo:{ hasNextPage:first,endCursor:first?'next':null }
      } } } } };
    },
  });
  assert.deepEqual(await client.resolvedFindingThreads('flow'), {'job:f':'7'});
  closed = false;
  assert.deepEqual(await client.resolvedFindingThreads('flow'), {});
  client.githubRequest = async () => ({errors:[{message:'unavailable'}]});
  await assert.rejects(client.resolvedFindingThreads('flow'), /Incomplete/);
});
