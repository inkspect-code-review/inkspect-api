import type { PoolClient } from 'pg';
import type { EngineClaims } from "@inkspect/core/lib/engine-client";
import type { ReviewIdentityInput } from "@inkspect/core/lib/review-identity";
import type { HostConfig } from "./engine-contract";
import type { Worker } from "./repository-store";

export type EngineScope = Omit<EngineClaims, 'expires'>;
export type RetrievalScope = { organization: string; user: string; repository: string; operation: string };
export interface EngineHttpPolicy {
  reviewBudgetNanoUsd?: number;
  reviewMaxOutputTokens?: (model: string) => number | undefined;
  configuration(host: HostConfig): Record<string, unknown>;
  admission(input: ReviewIdentityInput): Promise<{ job_id: string | null }>;
  attach(input: ReviewIdentityInput, jobId: string, tx: PoolClient): Promise<void>;
  additionalChat?: {
    accepts(claims: EngineScope): boolean;
    read(claims: EngineScope, mode: 'context' | 'source', body: Record<string, unknown>, host: HostConfig, signal: AbortSignal): Promise<unknown>;
  };
  chatAccess(claims: EngineScope, messageId: unknown): Promise<void>;
  retrieval(events: any[], host: HostConfig, scope: RetrievalScope): Promise<void>;
  fix(worker: Worker, claims: EngineScope, sourceId: string, method: string, host: HostConfig, signal: AbortSignal, retryOf?: string): Promise<{ available: boolean; [key: string]: unknown }>;
  fixPullOpen(worker: Worker, sourceId: string, signal: AbortSignal): Promise<boolean>;
  fixPullState?: (worker: Worker, sourceId: string, signal: AbortSignal) => Promise<{ pr_open: boolean; pr_ready: boolean; review_stale: boolean; review_reason?: string; review_blocker?: 'draft' | 'ignored_author' | 'automatic_disabled' | 'not_scheduled' | null; latest_review?: { id: string; status: string } | null }>;
  /** Optional fix request extension; the implementation validates its own fields. */
  fixWithOptions?: (worker: Worker, claims: EngineScope, sourceId: string, method: string, host: HostConfig, signal: AbortSignal, body: Record<string, unknown>) => Promise<{ available: boolean; [key: string]: unknown }>;
}
