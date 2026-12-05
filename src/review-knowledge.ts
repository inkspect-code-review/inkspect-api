// Stream a consistent workspace snapshot to the private review process. The
// engine searches it only after it has the verified, ignore-filtered diff.
import { open } from 'node:fs/promises';
import { database } from './database';
import { ReviewError } from '@inkspect/core/lib/review-access';
import type { EngineJob } from './engine-store';

type Document = { title: string; content: string; alwaysInclude: boolean };
export async function writeReviewKnowledge(job: Pick<EngineJob, 'organization_id' | 'subject'>,
  file: string, signal: AbortSignal, pool = database()) {
  const connection = await pool.connect();
  let output;
  try {
    await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const scope = [job.organization_id, job.subject];
    if (!(await connection.query('SELECT 1 FROM member WHERE "organizationId"=$1 AND "userId"=$2', scope)).rowCount)
      throw new ReviewError(403, 'Workspace access is no longer available.');
    await connection.query(`DECLARE review_docs NO SCROLL CURSOR FOR
      SELECT title, content, coalesce("alwaysInclude", false) AS "alwaysInclude" FROM "knowledgeDocument"
      WHERE "organizationId"=$1 ORDER BY id`, [job.organization_id]);
    for (;;) {
      signal.throwIfAborted();
      const {rows} = await connection.query<Document>('FETCH FORWARD 32 FROM review_docs');
      if (!rows.length) break;
      output ??= await open(file, 'w', 0o600);
      await output.writeFile(rows.map(row => JSON.stringify(row) + '\n').join(''));
    }
    await connection.query('COMMIT');
    return output !== undefined;
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    connection.release();
    await output?.close();
  }
}
