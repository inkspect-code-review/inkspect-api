import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { writeReviewKnowledge } from '../../src/review-knowledge';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('PR knowledge is selected within the authorized workspace, including reviews without repo rules',
  { skip: !process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL }, async () => {
    const pool = new Pool({ connectionString: process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL, max: 1 });
    const dir = await mkdtemp(join(tmpdir(), 'workspace-rules-'));
    const file = join(dir, 'documents');
    const signal = new AbortController().signal;
    try {
      await pool.query(`CREATE TEMP TABLE member ("organizationId" text, "userId" text);
        CREATE TEMP TABLE "knowledgeDocument" (id text, "organizationId" text, title text, content text, "alwaysInclude" boolean);
        INSERT INTO member VALUES ('workspace', 'reviewer'), ('empty', 'reviewer'), ('other', 'member');
        INSERT INTO "knowledgeDocument" VALUES
          ('a', 'workspace', 'Payments', 'Check retries', null),
          ('c', 'workspace', 'Required', 'Always apply', true),
          ('b', 'other', 'Payments', 'Other workspace policy', true)`);
      const job = { organization_id: 'workspace', subject: 'reviewer', snapshot: { title: 'Refund retries' } };
      assert.equal(await writeReviewKnowledge(job, file, signal, pool), true);
      assert.deepEqual((await readFile(file,'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)), [
        { title:'Payments', content:'Check retries', alwaysInclude:false },
        { title:'Required', content:'Always apply', alwaysInclude:true },
      ]);
      assert.equal(await writeReviewKnowledge({...job, organization_id:'empty'}, join(dir,'empty'), signal, pool), false);
      await assert.rejects(writeReviewKnowledge({...job, organization_id:'other'}, file, signal, pool), /access/);
    } finally { await pool.end(); await rm(dir,{recursive:true,force:true}); }
  });
