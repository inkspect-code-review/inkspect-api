import type { Pool, PoolClient } from "pg";
import type { PullState } from "@inkspect/core/lib/review-pull";
import { database } from "./database";
import type { Worker } from "./repository-store";

type Scope = Pick<Worker, "organization_id" | "repository_id" | "connection_id" | "installation_id">;
export async function savePullState(db: PoolClient | Pool, scope: Scope, number: number, state: PullState, observedAt: string) {
  await db.query(`INSERT INTO api_review_pull_state(organization_id,repository_id,connection_id,installation_id,number,state,observed_at,checked_at,next_check_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,now(),NULL)
    ON CONFLICT(organization_id,repository_id,connection_id,installation_id,number) DO UPDATE
    SET state=excluded.state,observed_at=excluded.observed_at,checked_at=now(),next_check_at=NULL
    WHERE api_review_pull_state.state IS DISTINCT FROM 'merged' AND
      (excluded.state='merged' OR api_review_pull_state.observed_at IS NULL OR excluded.observed_at>=api_review_pull_state.observed_at)`,
    [scope.organization_id,scope.repository_id,scope.connection_id,scope.installation_id,number,state,observedAt]);
}

export async function withPullStates<T extends { snapshot: { url?: string } }>(scope: Scope, rows: T[]) {
  const numbers = rows.map(row => Number(row.snapshot?.url?.match(/\/pull\/([1-9]\d*)\/?$/)?.[1]));
  const valid = [...new Set(numbers.filter(n => Number.isSafeInteger(n) && n <= 2147483647))];
  if (!valid.length) return rows;
  const args = [scope.organization_id,scope.repository_id,scope.connection_id,scope.installation_id,valid];
  const stored = await database().query<{ number: number; state: PullState | null; stale: boolean }>(`SELECT number,state,
    (state <> 'merged' AND checked_at<now()-interval '1 day' AND next_check_at IS NULL) AS stale FROM api_review_pull_state
    WHERE organization_id=$1 AND repository_id=$2 AND connection_id=$3 AND installation_id=$4 AND number=ANY($5::int[])`, args);
  const states = new Map(stored.rows.map(row => [row.number,row.state]));
  const missing = valid.filter(n => !states.has(n));
  if (missing.length) await database().query(`INSERT INTO api_review_pull_state(organization_id,repository_id,connection_id,installation_id,number)
    SELECT $1,$2,$3,$4,n FROM unnest($5::int[]) n ON CONFLICT DO NOTHING`, [...args.slice(0,4),missing]);
  const stale = stored.rows.filter(row => row.stale).map(row => row.number);
  if (stale.length) await database().query(`UPDATE api_review_pull_state SET next_check_at=now() WHERE organization_id=$1 AND repository_id=$2 AND connection_id=$3 AND installation_id=$4
    AND number=ANY($5::int[]) AND state<>'merged' AND checked_at<now()-interval '1 day' AND next_check_at IS NULL`, [...args.slice(0,4),stale]);
  return rows.map((row,i) => states.get(numbers[i]) ? { ...row, pull_state: states.get(numbers[i]) } : row);
}
