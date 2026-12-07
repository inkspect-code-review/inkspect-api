import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Client } from 'pg';

const database = process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL;
test('the default limit upgrade resumes affected PRs once and preserves custom limits', { skip: !database }, async () => {
  const db = new Client({ connectionString: database });
  const schema = 'round_limit_' + randomUUID().replaceAll('-', '');
  const migrate = async (file: string) => db.query(await readFile(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema}`);
    await migrate('002_pull_request_workflows.sql');
    await migrate('018_automatic_round_limit.sql');
    await db.query(`INSERT INTO api_review_settings (organization_id, updated_by, automatic_round_limit)
      VALUES ('old', 'owner', 5), ('custom', 'owner', 8), ('unlimited', 'owner', 0)`);
    for (const org of ['old', 'missing', 'custom', 'unlimited']) {
      await db.query(`INSERT INTO api_pull_request_workflow
        (id, organization_id, repository_id, connection_id, installation_id, number, state, next_run_at)
        VALUES ($1, $2, '42', 'connection', 1, 7, '{"automaticRounds":5,"limitNotice":{}}', NULL)`, [randomUUID(), org]);
    }

    const upgrade = '019_default_automatic_round_limit.sql';
    await migrate(upgrade);
    const resumed = await db.query('SELECT organization_id FROM api_pull_request_workflow WHERE next_run_at IS NOT NULL ORDER BY organization_id');
    assert.deepEqual(resumed.rows.map(row => row.organization_id), ['missing', 'old']);
    await db.query("INSERT INTO api_review_settings (organization_id, updated_by) VALUES ('new', 'owner')");
    const limits = await db.query('SELECT organization_id, automatic_round_limit FROM api_review_settings');
    assert.deepEqual(Object.fromEntries(limits.rows.map(row => [row.organization_id, row.automatic_round_limit])),
      { old: 20, custom: 8, unlimited: 0, new: 20 });

    await db.query("UPDATE api_review_settings SET automatic_round_limit = 5 WHERE organization_id = 'old'");
    await db.query('UPDATE api_pull_request_workflow SET next_run_at = NULL');
    await migrate('018_automatic_round_limit.sql');
    await migrate(upgrade);
    assert.equal((await db.query("SELECT automatic_round_limit FROM api_review_settings WHERE organization_id = 'old'")).rows[0].automatic_round_limit, 5);
    assert.equal((await db.query('SELECT id FROM api_pull_request_workflow WHERE next_run_at IS NOT NULL')).rowCount, 0);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
