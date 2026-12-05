import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { pools } from "../../src/database";
import { storedHistoryPage } from "../../src/engine-store";
import type { Worker } from "../../src/repository-store";

test("history pages cross current and legacy jobs with timestamp ties and scoped access", { skip: !process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL }, async () => {
  const schema = "history_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: process.env.INKSPECT_DEPLOY_TEST_DATABASE_URL, options: "-c search_path=" + schema });
  const worker = { organization_id: "one", repository_id: "11", connection_id: "conn", installation_id: "4", queue_database: "app", queue_schema: schema } as Worker;
  pools.set("app", pool);
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE api_engine_job(id text,organization_id text,repository_id text,connection_id text,installation_id bigint,
      request jsonb,snapshot jsonb,status text,cancel_requested boolean,error_code text,created_at timestamptz,billing_usage jsonb);
      CREATE TABLE jobs(id text,tenant_id text,scope jsonb,request jsonb,status text,attempts int,cancel_requested boolean,error_code text,created_at timestamptz);
      CREATE TABLE usage(tenant_id text,run_id text,body jsonb)`);
    await pool.query(`INSERT INTO api_engine_job(id,organization_id,repository_id,connection_id,installation_id,request,created_at)
      SELECT 'J-'||lpad(to_hex(i),32,'0'),'one','11','conn',4,'{}','2026-11-28'::timestamptz+i*interval '1 microsecond' FROM generate_series(1,42,2)i;
      INSERT INTO jobs(id,tenant_id,scope,request,created_at)
      SELECT 'J-'||lpad(to_hex(i),32,'0'),'one','{"repository_id":"11"}','{"connection_id":"conn","installation_id":"4"}',
      '2026-11-28'::timestamptz+i*interval '1 microsecond' FROM generate_series(2,42,2)i;
      INSERT INTO api_engine_job(id,organization_id,repository_id,connection_id,installation_id,request,created_at)
      VALUES ('foreign','two','11','conn',4,'{}',now()),('fix','one','11','conn',4,'{"fix_of":"parent"}',now())`);
    const ids: string[] = [];
    let before: { createdAt: string; id: string } | null = null;
    for (const expected of [21, 21, 2]) {
      const rows = await storedHistoryPage(worker, before, 21);
      assert.equal(rows.length, expected);
      const visible = rows.slice(0, 20);
      ids.push(...visible.map(row => row.job.id));
      const last = visible.at(-1)!.job;
      before = { createdAt: last.created_at.toISOString(), id: last.id };
    }
    assert.deepEqual(ids, Array.from({ length: 42 }, (_, i) => "J-" + (42 - i).toString(16).padStart(32, "0")));
  } finally {
    pools.delete("app");
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
});
