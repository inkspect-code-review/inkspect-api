import type { PoolClient } from 'pg';
import { database } from "./database";
import type { EngineJob } from "./engine-store";

// Use the same admission predicate for queue selection and the locked claim.
const eligible = `j.status='queued' AND NOT j.cancel_requested AND NOT EXISTS (
  SELECT 1 FROM api_engine_job a WHERE a.organization_id=j.organization_id AND a.repository_id=j.repository_id
    AND a.status IN ('running','paused') AND (
      NOT $1::boolean OR a.request ? 'fix_of' OR j.request ? 'fix_of'
      OR a.request->>'number' IS NULL OR j.request->>'number' IS NULL
      OR a.request->>'number'=j.request->>'number'
    )
) AND (NOT $1::boolean OR NOT EXISTS (
  SELECT 1 FROM api_engine_job prior
  WHERE prior.organization_id=j.organization_id AND prior.repository_id=j.repository_id
    AND prior.status='queued' AND NOT prior.cancel_requested AND (prior.created_at,prior.id)<(j.created_at,j.id)
    AND (prior.request ? 'fix_of' OR prior.request->>'number'=j.request->>'number')
)) AND (NOT (j.request ? 'fix_of') OR j.request ? 'byok' OR NOT EXISTS (
  SELECT 1 FROM api_engine_job f WHERE f.status IN ('running','paused') AND f.request ? 'fix_of' AND NOT (f.request ? 'byok')
))`;

export async function queuedReviews(kind: 'all' | 'fix' | 'review', limit: number, exclude: string[] = []) {
  const filter = kind === 'all' ? '' : kind === 'fix' ? "AND j.request ? 'fix_of'" : "AND NOT (j.request ? 'fix_of')";
  return (await database().query<EngineJob>(`SELECT j.* FROM api_engine_job j WHERE ${eligible} ${filter}
    AND NOT (j.id=ANY($2::text[])) ORDER BY j.created_at,j.id LIMIT $3`, [kind === 'review', exclude, limit])).rows;
}

// Caller holds the job's session lock for the entire execution. A shared lock
// on runtime serializes admission with deployment activation, without touching
// the contexts or ownership of reviews that already started.
export async function claimReview(tx: PoolClient, job: EngineJob, generation: string, parallelPulls = false) {
  await tx.query('BEGIN');
  try {
    const runtime = (await tx.query('SELECT generation FROM api_engine_runtime WHERE id FOR SHARE')).rows[0];
    if (runtime.generation !== generation) { await tx.query('ROLLBACK'); return false; }
    const managedFix=typeof job.request.fix_of==='string'&&!job.request.byok;
    if(managedFix)await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('claude-runner-admission',0))");
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`rust-repository:${job.organization_id}:${job.repository_id}`]);
    const result = await tx.query(`UPDATE api_engine_job j SET status='running',owner=$2
      WHERE j.id=$3 AND ${eligible} RETURNING j.id`, [parallelPulls, generation, job.id]);
    await tx.query('COMMIT'); return result.rowCount === 1;
  } catch (error) { await tx.query('ROLLBACK'); throw error; }
}

export async function recoverReview(tx: PoolClient, id: string, usage: object) {
  await tx.query('BEGIN');
  try {
    const owned = (await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok', [`rust-review:${id}`])).rows[0].ok;
    const updated = owned ? await tx.query("UPDATE api_engine_job SET status='failed',billing_usage=$2,error_code='engine.interrupted',finished_at=now() WHERE id=$1 AND status IN ('running','paused') RETURNING id", [id, usage]) : undefined;
    await tx.query('COMMIT'); return updated?.rowCount === 1;
  } catch (error) { await tx.query('ROLLBACK'); throw error; }
}
