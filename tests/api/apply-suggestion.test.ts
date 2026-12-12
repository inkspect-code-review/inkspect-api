import test from 'node:test';
import assert from 'node:assert/strict';
import { applySuggestion, replaceRange, type ApplyState } from '../../src/apply-suggestion';
import { addressedRequest, parsePullEvent } from '../../src/pull-request-events';
import { PullGitHub, applyHint } from '../../src/pull-request-github';
import { advancePull, type Workflow, type WorkflowServices } from '../../src/pull-request-workflow-core';
import type { Worker } from '../../src/repository-store';
import type { EngineJob } from '../../src/engine-store';
import { commitFiles } from '../../src/engine-fix-core';
import { CommitFailure } from '../../src/engine-fix-receipt';

const head = 'a'.repeat(40), base = 'b'.repeat(40), tree = 'c'.repeat(40), blob = 'd'.repeat(40), oid = 'e'.repeat(40);
const actor = {type:'User',id:10,login:'alice'};
const command = '@inkspectbot apply';
const body = '**P2 · Invalid input**\n\n```suggestion\n  submit(1);\n```\n\nVerify inputs.';
const worker = {repository_id:'4',full_name:'team/project'} as Worker;

test('only an exact command in a human inline reply can authorize a write', () => {
  const event = { installation:{id:5}, repository:{id:4,full_name:'team/project'}, action:'created',sender:actor,
    pull_request:{number:1,head:{ref:'feature',sha:head}},issue:{number:1,pull_request:{}},
    comment:{id:63,in_reply_to_id:61,body:command,user:actor} };
  assert.deepEqual(parsePullEvent('pull_request_review_comment',event)?.message,
    {id:63,kind:'inline',sender:'alice',intent:'apply',replyTo:61,apply:{actor:10,branch:'feature',head}});
  assert.equal(parsePullEvent('issue_comment',event),null);
  for (const comment of [{in_reply_to_id:undefined},{user:{...actor,id:11}},{body:command+' '.repeat(8000)+'other'}])
    assert.equal(parsePullEvent('pull_request_review_comment',{...event,comment:{...event.comment,...comment}}),null);
  for (const invalid of ['> '+command,'    '+command,'`'+command+'`','<!-- '+command+' -->',command+'!',command+' all'])
    assert.equal(addressedRequest(invalid).addressed,false);
  assert.equal(addressedRequest('@custom apply','custom').apply,true);
  assert.equal(addressedRequest('@inkspectbot review').review,true);
});

test('replacement preserves line endings and unrelated lines, supports deletion and rejects stale ranges', () => {
  assert.equal(replaceRange('a\r\nb\r\nc\r\n',1,2,['x','y']),'x\r\ny\r\nc\r\n');
  assert.equal(replaceRange('a\nb\nc',2,2,[]),'a\nc');
  assert.equal(replaceRange('a\n',1,1,[]),'');
  assert.equal(replaceRange('a\nb',2,2,['c']),'a\nc');
  assert.equal(replaceRange('a\nb',2,2,['b']),undefined);
  assert.equal(replaceRange('a\n',2,2,['c']),undefined);
  assert.equal(replaceRange('a\r\nb\n',1,1,['c']),undefined);
});

function fixture() {
  const row = {id:'flow',number:1,state:{head,base,job:'job',published:'job',findings:{finding:{id:61}}}} as unknown as Workflow;
  const message = {comment_id:'63',sender:'alice',kind:'inline',reply_to:'61',
    state:{apply:{actor:10,branch:'feature',head}} as ApplyState};
  const source = 'first\n  submit(0);\nlast\n';
  const finding = {id:'finding',location:{path:'index.ts',start_line:2,end_line:2},replacement_lines:['  submit(1);']};
  const job = {id:'job',request:{number:1},status:'completed',snapshot:{head,base_tip:base,base_ref:'main'},
    report:{run:{target:{revision_id:head}},findings:[finding],presentation:{github_findings:{finding:body}}}} as unknown as EngineJob;
  const thread = {id:61,outdated:false,job:'job',finding:'finding',path:'index.ts',line:2,endLine:2,body:body+applyHint};
  const pull = {number:1,state:'open',draft:false,head:{sha:head,ref:'feature',repo:{id:4,full_name:'team/project'}},
    base:{sha:base,ref:'main',repo:{id:4,default_branch:'main'}}};
  const reply = {id:63,user:actor,in_reply_to_id:61,pull_request_url:'https://api.github.com/repos/team/project/pulls/1',body:command};
  const entry = {path:'index.ts',type:'blob',mode:'100644',sha:blob,size:source.length};
  const calls = {commits:0,saves:0,permitted:true,replies:[] as string[],intent:false};
  const github = {
    root:'/repos/team/project',signal:new AbortController().signal,
    canReview:async (sender:string,id:number)=>calls.permitted && sender==='alice' && id===actor.id,
    findingThreads:async()=>[thread], deliver:async (_d:unknown,_m:string,text:string)=>{calls.replies.push(text)},
    request:async (path:string)=>{
      if(path.endsWith('/pulls/comments/63'))return reply;
      if(path.endsWith('/pulls/1'))return pull;
      if(path.endsWith('/git/commits/'+head))return {sha:head,tree:{sha:tree}};
      if(path.endsWith('/git/trees/'+tree))return {sha:tree,tree:[entry]};
      if(path.endsWith('/git/blobs/'+blob))return {sha:blob,encoding:'base64',size:source.length,content:Buffer.from(source).toString('base64')};
      assert.fail(path);
    }
  } as unknown as PullGitHub;
  const deps = {loadJob:async()=>job,reader:async()=>github,repositoryToken:async()=>'synthetic',
    commitFiles: (async (_worker,branch,sha,files)=>{
      calls.commits++;
      assert.ok(calls.intent);
      assert.equal(branch,'feature');assert.equal(sha,head);
      assert.deepEqual(files,[{path:'index.ts',content:'first\n  submit(1);\nlast\n'}]);
      return oid;
    }) as typeof commitFiles};
  const save = async()=>{calls.saves++;calls.intent=!!message.state.applying;};
  const run = (guard=async()=>{})=>applySuggestion(row,worker,github,message,save,guard,async()=>{},deps);
  return {run,message,calls,row,reply,thread,pull,entry,finding,deps,job,github};
}

test('apply stays out of review admission and feedback even when automatic reviews are off',async()=>{
  const f=fixture();
  f.calls.permitted=false;
  f.github.snapshot=async()=>({head,base,open:true,draft:false,baseRef:'main'});
  const services={engineRequest:()=>assert.fail('review admission'),isFindingFeedback:()=>assert.fail('classifier')} as unknown as WorkflowServices;
  const delay=await advancePull(f.row,{...worker,automatic:false,subject:'owner'},f.github,
    async()=>{},async()=>{},[{...f.message,kind:'inline',intent:'apply'}],async()=>{},services);
  assert.equal(delay,1000);
  assert.equal(f.message.state.ignored,true);
  assert.equal(f.calls.commits,0);
});

test('the exact displayed patch is committed once, after saving intent, with no review or model',async()=>{
  const f=fixture();await f.run();
  assert.equal(f.message.state.commit,oid);
  assert.ok(f.message.state.done);
  assert.match(f.calls.replies[0],/Applied in/);
  assert.equal(f.calls.commits,1);
});

test('native GitHub suggestions keep their complete range even when the bot cannot write',async()=>{
  for (const [write,fork] of [[true,false],[false,false],[true,true]]) {
    const marker='<!-- inkspect:finding:flow:job:finding -->';
    const anchor={path:'index.ts',start_line:2,start_side:'RIGHT',line:3,side:'RIGHT'};
    let posted='';
    const github:PullGitHub=Object.assign(Object.create(PullGitHub.prototype),{
      worker,number:1,appSlug:'test',contentsWriteGranted:write,
      request:async(path:string,method:string,payload:any)=>{
        if(path.endsWith('/pulls/1'))return {number:1,head:{sha:head,ref:'feature',repo:{id:fork?9:4}},
          base:{sha:base,repo:{id:4,full_name:'team/project',default_branch:'main'},ref:'main'},draft:false,state:'open'};
        assert.equal(path,'/repos/team/project/pulls/1/reviews');
        assert.equal(method,'POST');assert.equal(payload.commit_id,head);
        posted=marker+'\n'+body+(write&&!fork?applyHint:'');
        assert.deepEqual(payload.comments,[{...anchor,body:posted}]);
        return {id:25};
      },
      list:async()=>posted?[{id:61,user:{type:'Bot',login:'test[bot]'},body:posted}]:[]
    });
    await github.snapshot();
    await github.deliverReview([{marker,anchor,body,delivery:{}}],head,async()=>{},async()=>{});
    assert.ok(posted.includes('```suggestion\n  submit(1);\n```'));
  }
});

test('bot mutation targets one reviewed branch and file with an atomic head precondition',async t=>{
  const f=fixture();
  f.deps.commitFiles=commitFiles;
  const mock=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://api.github.com/graphql');
    assert.equal(init.method,'POST');
    const input=JSON.parse(String(init.body)).variables.input;
    assert.deepEqual(input.branch,{repositoryNameWithOwner:'team/project',branchName:'feature'});
    assert.equal(input.expectedHeadOid,head);
    assert.deepEqual(input.fileChanges,{additions:[{path:'index.ts',
      contents:Buffer.from('first\n  submit(1);\nlast\n').toString('base64')}]});
    return Response.json({data:{createCommitOnBranch:{commit:{oid}}}});
  });
  await f.run();assert.equal(mock.mock.callCount(),1);assert.equal(f.message.state.commit,oid);
});

test('authorization, ownership, stale snapshots, edits, forks, symlinks and missing patches fail closed',async()=>{
  const variants: ((f:ReturnType<typeof fixture>)=>void)[]=[
    f=>f.calls.permitted=false, f=>f.reply.body='edited', f=>f.reply.in_reply_to_id=64, f=>f.reply.pull_request_url+='0',
    f=>f.thread.outdated=true, f=>f.thread.job='older', f=>f.thread.id=70, f=>f.thread.body+='extra',
    f=>f.pull.head.repo.id=5, f=>f.pull.draft=true, f=>f.pull.state='closed', f=>f.pull.head.ref='main',
    f=>f.pull.head.sha=base, f=>f.pull.base.sha=head, f=>f.pull.head.ref='swapped',
    f=>f.entry.mode='120000', f=>f.entry.mode='100755', f=>f.finding.replacement_lines=['forged'],
    f=>f.finding.location.start_line=1, f=>f.finding.location.end_line=3, f=>f.job.status='failed',
    f=>f.row.state.job='newer', f=>f.row.state.findings!.finding.id=99,
    f=>f.thread.path=f.finding.location.path='.github/workflows/test.yml'
  ];
  for(const change of variants){
    const f=fixture();change(f);await f.run();assert.equal(f.calls.commits,0,String(change));
  }
  const f=fixture();await f.run(async()=>{f.calls.permitted=false});
  assert.equal(f.calls.commits,0);
});

test('uncertain or definitively rejected commits are never automatically sent a second time', async()=>{
  for(const e of [new Error('lost receipt'),new CommitFailure(true,{category:'rules',http_status:422})]){
    const f=fixture();
    f.deps.commitFiles=async()=>{f.calls.commits++;throw e};
    await f.run();assert.equal(f.calls.commits,1);
    assert.match(f.calls.replies[0],e instanceof CommitFailure?/rejected/:/did not confirm/);
    delete f.message.state.outcome;delete f.message.state.done;
    await f.run();assert.equal(f.calls.commits,1);
  }
});
