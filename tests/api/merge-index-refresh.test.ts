import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { enqueuePullEvent, parsePullEvent } from '../../src/pull-request-events';
import { processMergeRefresh, type WorkflowServices } from '../../src/pull-request-workflow-core';

test('concurrent merges, redelivery and a manual refresh share one repository deadline', {
  skip: !process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL,
}, async () => {
  const schema = 'merge_' + randomUUID().replaceAll('-','');
  const pool = new Pool({connectionString:process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL,options:'-c search_path='+schema});
  try {
    await pool.query('CREATE SCHEMA '+schema);
    for (const file of ['001_repository_api','002_pull_request_workflows','008_ignored_pr_authors','009_check_threshold','012_merge_index_refresh', '018_automatic_round_limit']) {
      await pool.query(await readFile(new URL('../../migrations/'+file+'.sql',import.meta.url),'utf8'));
    }
    await pool.query(`CREATE TABLE "githubConnection"(id text,"organizationId" text,"installationId" text,repositories jsonb);
      CREATE TABLE "githubRepositoryClaim"("organizationId" text,"repositoryId" text,"accountId" text);
      CREATE TABLE member("organizationId" text,"userId" text);
      INSERT INTO "githubConnection" VALUES('c','org','7','[{"id":17,"fullName":"org/repo"}]');
      INSERT INTO "githubRepositoryClaim" VALUES('org','17','owner');
      INSERT INTO member VALUES('org','owner');
      INSERT INTO api_repository_worker(organization_id,repository_id,connection_id,installation_id,full_name,queue_database,queue_schema,app_id,private_key_file)
      VALUES('org','17','c',7,'org/repo','app','queue',1,'unused')`);
    const start = Date.now();
    const event = (number:number,time:number) => enqueuePullEvent({installation:7,repository:17,fullName:'org/repo',number,mergedAt:new Date(time).toISOString()},pool);
    const rows = async () => (await pool.query('SELECT * FROM api_merge_index_refresh')).rows;
    await Promise.all([1,2,3].map(n=>event(n,start)));
    const [first] = await rows();
    assert.equal((await rows()).length,1);
    assert.equal(first.due_at.getTime(),start+3_600_000);
    const last=start+600_000;
    await Promise.all([event(4,last),event(2,start)]);
    const [latest]=await rows();
    assert.equal(latest.due_at.getTime(),last+3_600_000);
    assert.notEqual(first.request_id,latest.request_id);
    let enqueued=0, fresh=false;
    const services={eligibility:()=>({allowed:true}),latestIndex:async()=>null,admitIndex:async()=>{},
      enqueueIndex:async (_worker:unknown,id:string)=>{enqueued++;return {id};}} as unknown as WorkflowServices;
    const checks={storedIndex:async()=>({id:'existing',status:'completed' as const,created_at:'',updated_at:'',
      progress:{indexed:true,stage:'completed',chunks:1,reused:0,embedded:1,logs:[],scan:{stage:'completed',total:1,processed:1,read:1,chunks:1,skipped:0}}}),
      indexFreshness:async()=>({up_to_date:fresh})};
    const tick=()=>processMergeRefresh(new AbortController().signal,services,pool,checks);
    assert.equal(await tick(),false);
    await pool.query("UPDATE api_merge_index_refresh SET due_at=now()-interval '1 second'");
    await Promise.all([tick(),tick(),tick()]);
    assert.equal(enqueued,1);
    await event(4,last);
    assert.equal((await rows())[0].due_at,null);
    await event(5,last+1);
    fresh=true;
    await pool.query("UPDATE api_merge_index_refresh SET due_at=now()-interval '1 second'");
    assert.equal(await tick(),true);
    assert.equal(enqueued,1);
    assert.equal((await rows())[0].due_at,null);
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await pool.end();
  }
});

test('disabled automation accepts explicit review and apply requests and deduplicates redelivery', {
  skip: !process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL,
}, async () => {
  const schema = 'manual_review_' + randomUUID().replaceAll('-', '');
  const pool = new Pool({ connectionString: process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL, options: '-c search_path=' + schema });
  try {
    await pool.query('CREATE SCHEMA ' + schema);
    for (const migration of ['002_pull_request_workflows', '003_pull_request_message_notes','020_apply_suggestion','020_apply_suggestion']) {
      await pool.query(await readFile(new URL('../../migrations/' + migration + '.sql', import.meta.url), 'utf8'));
    }
    await pool.query(`CREATE TABLE "githubConnection"(id text,"organizationId" text,"installationId" text,repositories jsonb);
      CREATE TABLE "githubRepositoryClaim"("organizationId" text,"repositoryId" text);
      INSERT INTO "githubConnection" VALUES('c','org','7','[{"id":17,"fullName":"org/repo"}]');
      INSERT INTO "githubRepositoryClaim" VALUES('org','17');
      INSERT INTO api_review_settings(organization_id,automatic,updated_by) VALUES ('org',false,'owner')`);
    const scope = { installation: 7, repository: 17, fullName: 'org/repo', number: 9 };
    await enqueuePullEvent(scope, pool);
    assert.equal((await pool.query('SELECT id FROM api_pull_request_workflow')).rowCount, 0);
    const sender = { login: 'owner', type: 'User' };
    const request = parsePullEvent('issue_comment', { installation: { id: 7 }, repository: { id: 17, full_name: 'org/repo' },
      action: 'created', issue: { number: 9, pull_request: {} }, sender, comment: { id: 123, user: sender, body: '@inkspectbot review' } });
    assert.ok(request);
    await Promise.all([enqueuePullEvent(request, pool), enqueuePullEvent(request, pool)]);
    assert.deepEqual((await pool.query('SELECT number FROM api_pull_request_workflow')).rows, [{ number: 9 }]);
    assert.deepEqual((await pool.query('SELECT comment_id,sender,intent FROM api_pull_request_message')).rows,
      [{ comment_id: '123', sender: 'owner', intent: 'review' }]);
    const actor = {...sender,id:45};
    const apply = parsePullEvent('pull_request_review_comment', { installation:{id:7},repository:{id:17,full_name:'org/repo'},
      action:'created',sender:actor,pull_request:{number:9,head:{ref:'feature',sha:'a'.repeat(40)}},
      comment:{id:124,user:actor,in_reply_to_id:73,body:'@inkspectbot apply'} });
    assert.ok(apply);
    await Promise.all([enqueuePullEvent(apply,pool),enqueuePullEvent(apply,pool)]);
    assert.deepEqual((await pool.query("SELECT reply_to,state,note FROM api_pull_request_message WHERE intent='apply'")).rows,
      [{reply_to:'73',state:{apply:{actor:45,branch:'feature',head:'a'.repeat(40)}},note:null}]);
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await pool.end();
  }
});

test("merged PRs stay merged across delayed webhook deliveries and all recorded revisions", { skip: !process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL }, async () => {
  const { withPullStates } = await import("../../src/review-pull-state");
  const { pools } = await import("../../src/database");
  const schema = "pr_history_" + randomUUID().replaceAll("-","");
  const pool = new Pool({ connectionString: process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL, options: "-c search_path=" + schema });
  pools.set("app", pool);
  try {
    await pool.query("CREATE SCHEMA " + schema);
    await pool.query(await readFile(new URL("../../migrations/014_review_pull_state.sql", import.meta.url), "utf8"));
    await pool.query(`CREATE TABLE "githubConnection"(id text,"organizationId" text,"installationId" text,repositories jsonb);
      CREATE TABLE "githubRepositoryClaim"("organizationId" text,"repositoryId" text);
      CREATE TABLE api_review_settings(organization_id text,automatic boolean);
      INSERT INTO api_review_settings VALUES('org',false);
      INSERT INTO "githubConnection" VALUES('c','org','7','[{"id":17,"fullName":"org/repo"}]');
      INSERT INTO "githubRepositoryClaim" VALUES('org','17')`);
    const scope = { organization_id:"org",repository_id:"17",connection_id:"c",installation_id:"7" };
    const reviews = [1,2].map(id => ({ id, snapshot:{url:"https://github.com/org/repo/pull/9"} }));
    assert.deepEqual(await withPullStates(scope, reviews), reviews);
    assert.equal((await pool.query("SELECT count(*)::int n FROM api_review_pull_state WHERE next_check_at IS NOT NULL")).rows[0].n, 1);
    const event = (state: string, merged: boolean, at: string) => parsePullEvent("pull_request", {
      repository:{id:17,full_name:"org/repo",default_branch:"main"},installation:{id:7},number:9,action:state === "closed" ? "closed" : "reopened",
      pull_request:{number:9,state,merged,updated_at:at,base:{ref:"release",repo:{id:17}}}
    })!;
    await enqueuePullEvent(event("closed",true,"2026-11-28T01:00:00Z"),pool);
    await enqueuePullEvent(event("open",false,"2026-11-27T01:00:00Z"),pool);
    assert.deepEqual(await withPullStates(scope,reviews),reviews.map(row=>({...row,pull_state:"merged"})));
    assert.deepEqual(await withPullStates({...scope,organization_id:"other"},reviews),reviews);
  } finally {
    pools.delete("app");
    await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await pool.end();
  }
});
