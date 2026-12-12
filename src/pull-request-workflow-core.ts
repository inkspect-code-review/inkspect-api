import { githubPullState } from "@inkspect/core/lib/review-pull";
import { savePullState } from "./review-pull-state";
import { matchingGithubReview } from './github-check-reconciliation';
import { publishResolutions, type FollowupReport, type ResolutionDelivery } from './finding-followup';
import { indexFreshness } from './index-freshness';
import { storedIndex } from './repository-store';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { engineRequest } from "@inkspect/core/lib/engine-client";
import type { ReviewLifecycle } from "@inkspect/core/lib/review-lifecycle";
import { admitIndex } from "@inkspect/core/lib/repository-store";
import { ReviewError } from "@inkspect/core/lib/review-access";
import type { ReportResponse, ReviewJob } from "@inkspect/core/lib/review-types";
import { database } from "./database";
import { eligibility, enqueueIndex, lastIndexed, latestIndex, type Worker } from "./repository-store";
import { CheckUnavailable, findingAnchor, lineScope, type PublishedComment, PullGitHub, type CheckNotice, type Delivery, type ReviewCheck, type CheckPhase } from "./pull-request-github";
import { overviewSeverity, overviewSeverities } from "@inkspect/core/lib/review-overview";
import { originalThread, linkedFindingSummary } from "./continuing-findings";
import { findingBody, reportBody, safeText, englishPublicationLabels, publicationLabels } from "./pull-request-report";
import { INVALID_IGNORE, REVIEW_BUDGET_LIMIT, reviewBudgetNotice } from "./engine-contract";
import { reviewCommandLogin } from "./pull-request-events";
import { applySuggestion, type ApplyState } from "./apply-suggestion";
import { isIgnoredAuthor, defaultAutomaticRoundLimit, checkThresholds, type CheckThreshold } from "./review-settings";

const ignoreDocs = '[how `.inkspectignore` works](https://inkspect.si/inkspectignore)';

export type ReviewNote = { author: string; body: string };
// notes: participant requests for the next admission, frozen while admitting.
// published: the completed job whose report is already on the pull request.
export type WorkflowState = { automaticRounds?: number; manualAdmission?: boolean; limitNotice?: Delivery; round?: number; head?: string; base?: string; index?: string; indexHead?: string; job?: string; rerun?: string; stopped?: boolean;
  stickySummary?: boolean; summaryRequest?: string; reviewedHead?: string; check?: ReviewCheck; eyes?: boolean; summary?: Delivery; progress?: Delivery; findings?: Record<string, Delivery & { continued?: number }>; error?: string;
  resolutions?: Record<string, ResolutionDelivery>; resolutionJob?: string; reportJob?: string; completionReplyJob?: string; reportReview?: Delivery & { job: string };
  lastCheckDelivery?: string; reuseCheck?: boolean; notes?: ReviewNote[]; admitting?: boolean; published?: string };
export type Workflow = { id: string; organization_id: string; repository_id: string; connection_id: string;
  installation_id: string; number: number; github_rerequest?: { delivery: string; check: number; head: string; base: string; sender: string }; state: WorkflowState };
type Binding = Worker & { subject: string; automatic: boolean; automatic_round_limit?: number; check_threshold?: CheckThreshold; ignored_authors?: string[] };
type Message = { comment_id: string; kind: 'issue' | 'inline'; sender: string; intent: 'review' | 'explain' | 'apply'; reply_to: string | null;
  note?: string | null; state: ApplyState & { eyes?: boolean; requested?: boolean; job?: string } };
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);
// Mirrors the engine's bounds: at most five notes and 2000 bytes per review.
const fitsNotes = (notes: ReviewNote[], note: ReviewNote) =>
  notes.length < 5 && [...notes, note].reduce((size, n) => size + Buffer.byteLength(n.body), 0) <= 2000;

const commonServices = { engineRequest, admitIndex, eligibility, enqueueIndex, lastIndexed, latestIndex };
export type WorkflowServices = typeof commonServices & { reviewLifecycle: ReviewLifecycle; pausedLabel: string; admissionHelp: string;
  beforeSummaryEdit?: (row: Workflow, comment: PublishedComment) => Promise<void>;
  dismissedThreads?: (row: Workflow, github: PullGitHub) => Promise<Set<number>>;
  syncThreadReplies?: (row: Workflow, github: PullGitHub) => Promise<void>;
  isFindingFeedback?: (row: Workflow, github: PullGitHub, commentId: string, kind: 'inline'|'issue') => Promise<boolean>;
  handlesAutomaticReview?: (repositoryId: string) => Promise<boolean>;
  prepareReviewIndex?: (row: Workflow, worker: Binding, save: () => Promise<void>) => Promise<string>;
  matchingReview?: (row: Workflow, head: string, base: string, baseRef: string, rerequest: boolean) => Promise<string | undefined>;
  admissionBlock?: (error: unknown) => CheckNotice | undefined;
  waitingBlock?: (row: Workflow, job: ReviewJob) => Promise<CheckNotice | undefined>;
  runningNotice?: (job: ReviewJob) => CheckNotice | undefined;
};
export const workflowServices = (reviewLifecycle: ReviewLifecycle, pausedLabel = 'Review paused', admissionHelp = 'Check repository access, model availability and instance provider configuration in Inkspect.'): WorkflowServices => ({ ...commonServices, reviewLifecycle, pausedLabel, admissionHelp });
export async function advancePull(row: Workflow, worker: Binding, github: PullGitHub,
  save: () => Promise<void>, guardBinding: () => Promise<void>, messages: Message[], saveMessage: (m: Message) => Promise<void>, services: WorkflowServices): Promise<number | null> {
  const s = row.state;
  // Older workflows only recorded the report after all follow-up writes finished.
  s.reportJob ??= s.published;
  // Older workflow receipts tracked one round per head, including a pending head.
  s.automaticRounds ??= s.head ? Math.max(0, (s.round ?? 1) - (s.job ? 0 : 1)) : 0;
  const limitReached = () => {
    const limit = worker.automatic_round_limit ?? defaultAutomaticRoundLimit;
    return limit > 0 && s.automaticRounds! >= limit;
  };
  const reviewCommand = `@${reviewCommandLogin()} review again`;
  const claims = { tenant: row.organization_id, subject: worker.subject, connection: row.connection_id,
    installation: Number(row.installation_id), repository: Number(row.repository_id) };
  const send = (path: string, method: 'GET' | 'POST' = 'GET', body?: object) => services.engineRequest(path, method, body, claims);
  let cachedReport: { job: string; response: Promise<ReportResponse> } | undefined;
  function completedReport(id: string) {
    if (cachedReport?.job !== id) cachedReport = { job: id, response: send(`/jobs/${id}/report`) as Promise<ReportResponse> };
    return cachedReport.response;
  }
  const current = await github.snapshot();
  await guardBinding();
  const reviewLink = (job?: string) => {
    const link = new URL('/dashboard', process.env.BETTER_AUTH_URL || 'https://app.inkspect.si');
    link.search = new URLSearchParams({ view: 'reviews', repositoryId: row.repository_id, ...(job ? { jobId: job } : {}) }).toString();
    return link.href;
  };
  const syncCheck = async (check: ReviewCheck, phase: CheckPhase, validate: () => Promise<void>, notice?: CheckNotice) => {
    if (!github.checksEnabled || check.phase === phase) return;
    // A completed check stays in history when the same job resumes.
    if (check.phase === 'unavailable' && ['queued', 'paused', 'in_progress'].includes(phase)) {
      check.attempt = (check.attempt ?? 0) + 1;
      delete check.id;
      delete check.phase;
      await save();
    }
    await github.updateCheck(check, phase, reviewLink(check.job.startsWith('J-') ? check.job : undefined), validate, notice);
    await save();
  };
  const blockedCheck = async (identity: string, notice: CheckNotice) => {
    if (s.check?.job !== identity) {
      const previous = s.reuseCheck && s.check?.head === current.head ? s.check : undefined;
      s.check = { job: identity, head: current.head, threshold: previous?.threshold ?? worker.check_threshold ?? 'P0' };
      await save();
    }
    try { await syncCheck(s.check, 'unavailable', guard, notice); }
    catch (error) { if (!(error instanceof CheckUnavailable)) throw error; }
    await publish(`## Inkspect · ${notice.title}\n\n${notice.summary}`);
    return 60_000;
  };
  const stopCheck = async () => {
    if (s.check && (!s.check.phase || ['queued', 'paused', 'in_progress'].includes(s.check.phase))) await syncCheck(s.check, 'cancelled', guardBinding);
  };
  if (isIgnoredAuthor(current.author, worker.ignored_authors) ||
      (current.open && !current.draft && await services.handlesAutomaticReview?.(row.repository_id))) {
    await stopCheck();
    s.stopped = true; await save();
    for (const message of messages) {
      message.state.ignored = true; await saveMessage(message);
    }
    if (s.job) {
      let old = await send(`/jobs/${s.job}`) as ReviewJob;
      if (!terminal(old.job.status)) old = await send(`/jobs/${s.job}/cancel`, 'POST', {}) as ReviewJob;
      await services.reviewLifecycle.settle(row.organization_id, old);
      // Running jobs finish cancellation asynchronously; keep settling them.
      if (!terminal(old.job.status)) return 10_000;
    }
    return null;
  }
  const roundTitle = () => s.round ? `Review round ${s.round} · \`${s.head!.slice(0, 7)}\`` : '';
  const roundBody = (body: string) => s.round ? `**${roundTitle()}**\n\n${body}` : body;
  const summaryMarker = `<!-- inkspect:pr:${row.id} -->`;
  if (!s.stickySummary) {
    // Older workers kept the latest round's receipt. Adopt the oldest surviving
    // app-owned summary and leave conversations on subsequent rounds intact.
    if (s.head && (s.round ?? 1) > 1) {
      const comments = await github.list(`${github.root}/issues/${row.number}/comments`);
      const first = comments.find(c => github.owns(c) && c.body?.startsWith(summaryMarker + '\n'));
      if (first) {
        s.summary = { id: first.id, body: first.body };
        s.reportJob ??= /^<!-- inkspect:report:(J-[a-f0-9]{32}) -->$/m.exec(first.body)?.[1]
          ?? /[?&]jobId=(J-[a-f0-9]{32})\)/.exec(first.body)?.[1];
      }
    }
    if (s.head && (s.summary || s.job)) s.reviewedHead = s.head;
    s.stickySummary = true;
    await save();
  }
  const guard = async () => {
    await guardBinding();
    const live = await github.snapshot();
    if (isIgnoredAuthor(live.author, worker.ignored_authors)) throw new ReviewError(409, 'Pull request author is ignored.');
    if (live.head !== current.head || live.base !== current.base || live.baseRef !== current.baseRef || live.open !== current.open || live.draft !== current.draft) throw new Error('Pull request changed');
  };
  const publishSummary = async (body: string, reportJob?: string) => {
    const marker = summaryMarker;
    body = roundBody(reportJob ? `<!-- inkspect:report:${reportJob} -->\n${body}` : body);
    s.summary ??= {};
    const receipt = s.summary;
    const saveSummary = async () => {
      if (reportJob && receipt.body === `${marker}\n${body}`) s.reportJob = reportJob;
      await save();
    };
    await github.deliver(receipt, marker, body, 'issue', saveSummary, guard, {}, 'update', async old => {
      if (services.beforeSummaryEdit) { await services.beforeSummaryEdit(row, old); await save(); }
    });
    if (reportJob && s.reportJob !== reportJob) { s.reportJob = reportJob; await save(); }
  };
  const publish = async (body: string) => {
    if (!s.reportJob) await publishSummary(body);
  };
  const publishLimitNotice = async () => {
    const limit = worker.automatic_round_limit ?? defaultAutomaticRoundLimit;
    const body = `This pull request has reached its limit of ${limit} automatic review ${limit === 1 ? 'round' : 'rounds'}. Automatic reviews are paused while work continues. When you’re ready for another review, comment \`@${reviewCommandLogin()} review\`.`;
    await github.deliver(s.limitNotice ??= {}, `<!-- inkspect:round-limit:${row.id} -->`, body, 'issue', save, guard);
  };
  const completedNotice = () => `Review complete. [View the updated report](https://github.com/${worker.full_name}/pull/${row.number}#issuecomment-${s.summary!.id}).`;
  const repliesInSummary = (message: Message) => message.kind === 'issue' && s.summaryRequest === message.comment_id;
  // An apply reply cannot become a review note or a paid review request.
  // Re-read the PR on the next pass because the head may have changed.
  const command = messages.find(m => m.intent === 'apply' && !m.state.done && !m.state.ignored);
  if (command) {
    if (!current.open || current.draft) {
      command.state.ignored = true;
      await saveMessage(command);
    } else {
      await applySuggestion(row, worker, github, command, () => saveMessage(command), guard, guardBinding);
    }
    return 1000;
  }
  if (!current.open || current.draft) {
    await stopCheck();
    s.stopped = true; await save();
    if (s.job) {
      const old = await send(`/jobs/${s.job}`) as ReviewJob;
      if (!terminal(old.job.status)) await send(`/jobs/${s.job}/cancel`, 'POST', {});
    }
    const stopped = 'Review stopped because this pull request was closed.';
    const reportJob = s.reportJob;
    const finished = !!reportJob && reportJob === s.job;
    if (reportJob ? s.progress : s.summary?.id) {
      await publish(finished ? completedNotice() : current.open
        ? '## Inkspect · Waiting for review readiness\n\nMark this pull request ready for review to continue.'
        : stopped);
    }
    if (!current.open) {
      for (const message of messages) {
        const delivery = message.state.delivery;
        if (message.intent !== 'review' || message.state.done || message.state.ignored) continue;
        if (repliesInSummary(message)) {
          message.state.done = true; await saveMessage(message); continue;
        }
        if (!delivery?.id) continue;
        const notice = reportJob && message.state.job === reportJob ? completedNotice() : stopped;
        await github.deliver(delivery, `<!-- inkspect:reply:${row.id}:${message.kind}:${message.comment_id} -->`, notice,
          message.kind, () => saveMessage(message), guard, message.kind === 'inline' ? { reply_to: Number(message.reply_to ?? message.comment_id) } : {});
        message.state.done = true;
        await saveMessage(message);
      }
    }
    return null;
  }
  const targetChanged = s.head !== current.head || s.base !== current.base;
  for (const message of messages) {
    if (message.state.done || message.state.ignored) continue;
    if ((!worker.automatic && (message.intent !== 'review' || (targetChanged && message.state.requested))) ||
        !await github.canReview(message.sender)) {
      message.state.ignored = true; await saveMessage(message);
    }
  }
  const manualRequest = messages.some(m => m.intent === 'review' && !m.state.done && !m.state.ignored);
  const canAdmit = () => worker.automatic || s.manualAdmission === true;
  if (!canAdmit() && !manualRequest && !s.job) {
    if (s.summary?.id) await publish(`## Inkspect · Automatic reviews disabled\n\nComment \`@${reviewCommandLogin()} review\` to review the current commit.`);
    return null;
  }
  if (targetChanged) {
    await stopCheck();
    if (s.job) {
      const old = await send(`/jobs/${s.job}`) as ReviewJob;
      if (!terminal(old.job.status)) await send(`/jobs/${s.job}/cancel`, 'POST', {});
      await services.reviewLifecycle.settle(row.organization_id, old);
    }
    if (s.head !== current.head) {
      s.round = s.head && (s.reviewedHead === s.head || s.job) ? (s.round ?? 1) + 1 : s.round ?? 1;
    }
    // Pending automatic notes follow the next commit. In manual mode a fresh
    // request for this revision supplies its own notes.
    if (!worker.automatic) delete s.notes;
    s.head = current.head; s.base = current.base; delete s.job; delete s.rerun; delete s.index; s.findings = {}; delete s.error;
    delete s.manualAdmission; delete s.admitting; delete s.published; delete s.reuseCheck;
    await save();
  }
  const ensureQueuedComment = async () => {
    s.reviewedHead = s.head;
    if (!s.eyes) { await guard(); await github.eyes(); s.eyes = true; await save(); }
    if (!s.summary?.id) await publish(`## Inkspect · Review queued\n\n👀 Preparing repository context for commit \`${s.head}\`.`);
  };
  if (s.job || s.manualAdmission || (worker.automatic && (s.admitting || !limitReached()))) await ensureQueuedComment();
  let job: ReviewJob | undefined = s.job ? await send(`/jobs/${s.job}`) : undefined;
  const requested = row.github_rerequest;
  const rerequest = !!(requested && requested.delivery !== s.lastCheckDelivery && requested.head === current.head && requested.base === current.base &&
    requested.check === s.check?.id && worker.automatic && await github.canReview(requested.sender));
  if (s.check?.head === current.head && (s.job || rerequest || (worker.automatic && !s.rerun && !s.notes?.length)) && !s.admitting) {
    const matching = await services.matchingReview?.(row, current.head, current.base, current.baseRef, rerequest);
    if (matching && matching !== s.job) {
      const replacement: ReviewJob = await send(`/jobs/${matching}`);
      if (replacement.job.id !== matching || replacement.snapshot.head !== current.head ||
          replacement.snapshot.base_tip !== current.base || replacement.snapshot.repository_id !== row.repository_id)
        throw new Error('Review reconciliation scope mismatch');
      job = replacement; s.job = matching; s.findings = {}; delete s.published;
      s.reuseCheck = true;
    }
    if (rerequest && requested) {
      s.lastCheckDelivery = requested.delivery;
      // A webhook replay must find this attempt even if the GitHub POST succeeded
      // before its receipt was saved. The source check ID is stable per re-run.
      s.check = { job: job?.job.id ?? s.check.job, head: current.head, threshold: s.check.threshold, attempt: requested.check };
      if (job && ['failed', 'cancelled'].includes(job.job.status)) {
        s.rerun = job.job.id; delete s.job; job = undefined; s.findings = {};
      }
      if (!job) s.manualAdmission = true;
      s.reuseCheck = true;
    }
    if (rerequest || matching && s.reuseCheck) await save();
  }
  if (s.stopped && worker.automatic) {
    if (job && ['cancelled', 'failed'].includes(job.job.status)) {
      await stopCheck();
      s.rerun = job.job.id; delete s.job; s.findings = {}; job = undefined;
    }
    delete s.stopped; await save();
  }

  let deferred = false;
  for (const message of messages) {
    if (message.state.done || message.state.ignored) continue;
    // Inline conversations attach to this app's own finding threads, or to the
    // thread where a participant addressed the App with a review note.
    const parent = message.kind === 'inline' && message.reply_to ? await github.inlineParent(Number(message.reply_to)) : undefined;
    const thread = parent?.id ?? (message.kind === 'inline' && message.intent === 'review' && message.note ? Number(message.reply_to ?? message.comment_id) : undefined);
    if (message.kind === 'inline' && !thread) { message.state.ignored = true; await saveMessage(message); continue; }
    if (message.note && (message.kind === 'issue' || parent?.body.startsWith(`<!-- inkspect:finding:${row.id}:`)) &&
        await services.isFindingFeedback?.(row, github, message.comment_id, message.kind)) {
      message.state.done = true; await saveMessage(message); continue;
    }
    const reply = async (body: string) => {
      message.state.delivery ??= {};
      await github.deliver(message.state.delivery, `<!-- inkspect:reply:${row.id}:${message.kind}:${message.comment_id} -->`, body,
        message.kind, () => saveMessage(message), guard, thread ? { reply_to: thread } : {});
    };
    if (message.intent === 'explain') {
      const explanation = parent?.body?.replace(/^<!--[^\n]*-->\n/, '');
      await reply(explanation || `I review new commits while automatic reviews are active. Comment \`${reviewCommand}\` to request another review. Include @${reviewCommandLogin()} when addressing me in a finding thread.`);
      message.state.done = true; await saveMessage(message); continue;
    }
    if (!message.state.eyes) {
      await guard();
      await github.commentEyes(message.kind, message.comment_id);
      message.state.eyes = true; await saveMessage(message);
    }
    const note = message.note ? { author: message.sender, body: message.note } : undefined;
    if (!message.state.requested) {
      // A finished report is published before another review replaces it. A
      // running or already admitted review cannot gain a note; the note waits
      // for the next one instead of being silently ignored.
      const unpublished = job?.job.status === 'completed' && s.published !== job.job.id;
      const busy = (job && !terminal(job.job.status)) || (s.admitting && !s.job);
      if (unpublished || (note && (busy || !fitsNotes(s.notes ?? [], note)))) {
        deferred = true;
        if (note) await reply(`I’ll review \`${s.head}\` again with your note as soon as the current review finishes.`);
        continue;
      }
      if (job && terminal(job.job.status)) {
        await stopCheck();
        s.rerun = job.job.id; delete s.job; s.findings = {}; delete s.notes; job = undefined;
      }
      if (!job && (!s.admitting || !worker.automatic)) s.manualAdmission = true;
      if (note) s.notes = [...(s.notes ?? []), note];
      if (!worker.automatic && message.kind === 'issue' && !s.summary && !message.state.delivery) {
        s.summaryRequest ??= message.comment_id;
      }
      await save();
      // Persist intent before starting; a crash cannot turn a duplicate delivery
      // into another attempt. Messages received during a run share that run.
      message.state.requested = true; await saveMessage(message);
    }
    if (repliesInSummary(message)) {
      if (!s.summary?.id) await ensureQueuedComment();
      if (job && message.state.job === job.job.id && terminal(job.job.status) &&
          (job.job.status !== 'completed' || s.reportJob === job.job.id)) {
        message.state.done = true; await saveMessage(message);
      }
      continue;
    }
    if (job && terminal(job.job.status) && message.state.job === job.job.id) {
      if (job.job.status === 'completed' && s.reportJob !== job.job.id) continue;
      const labels = job.job.status === 'completed' ? publicationLabels((await completedReport(job.job.id)).report) : undefined;
      const commentURL = `https://github.com/${worker.full_name}/pull/${row.number}#issuecomment-${s.summary!.id}`;
      await reply(job.job.status !== 'completed' ? `The [follow-up review](${reviewLink(job.job.id)}) of \`${s.head}\` could not complete.` : labels && labels.followup !== englishPublicationLabels.followup
        ? labels.followup.replace(/\{(link|revision)\}/g, (_, key) => key === 'link' ? `[${roundTitle() || labels.first_comment}](${commentURL})` : '\`' + s.head + '\`')
        : completedNotice());
      message.state.done = true; await saveMessage(message);
    } else if (note) {
      await reply(`I’m reviewing \`${s.head}\` again with your note added to the review context. I’ll update this reply and the review comment when the review finishes.`);
    } else {
      await reply(`I’m checking the latest commit, \`${s.head}\`. I’ll update this reply and the review comment when the review finishes.`);
    }
  }

  if (!s.job) {
    // Read the setting again at the point of paid admission, not only receipt.
    await guardBinding();
    if (!canAdmit()) return null;
    if (isIgnoredAuthor(current.author, worker.ignored_authors)) return 1000;
    const shouldPause = () => !s.manualAdmission && !s.admitting && limitReached();
    if (shouldPause()) { await publishLimitNotice(); return null; }
    await ensureQueuedComment();
    let indexNote = 'Repository index ready.';
    if (services.prepareReviewIndex) {
      indexNote = await services.prepareReviewIndex(row, worker, save);
    } else if (!(await services.lastIndexed(worker))?.progress.indexed) {
      let index = await services.latestIndex(worker);
      if (s.index && index?.id === s.index && index.status === 'failed') {
        await publish(index.progress.error_code === INVALID_IGNORE
          ? `## Inkspect · Indexing failed\n\nThe \`.inkspectignore\` file on the default branch is invalid, so the repository was not indexed. Fix it, retry indexing in Inkspect, then request another review. See ${ignoreDocs}.`
          : '## Inkspect · Indexing failed\n\nRepository indexing did not finish. Retry indexing in Inkspect, then request another review.');
        return 30_000;
      }
      if (!index || !['queued', 'running'].includes(index.status)) {
        const check = services.eligibility(worker);
        if (!check.allowed) { await publish(`## Inkspect · Preparing repository\n\n${safeText(check.reason || 'Checking repository access.')}`); return check.support_required ? null : 15_000; }
        if (!s.index || (index && index.id !== s.index)) s.index = randomUUID();
        await save();
        await guard();
        if (!canAdmit()) return null;
        if (shouldPause()) { await publishLimitNotice(); return null; }
        await services.admitIndex(row.organization_id, worker.subject, row.repository_id, s.index);
        index = await services.enqueueIndex(worker, s.index, worker.subject, false);
      }
      s.index = index.id; await save();
      const progress = index.progress;
      await publish(`## Inkspect · Indexing repository\n\nStage: **${safeText(progress.stage)}**\n\nFiles processed: ${progress.scan.processed}/${progress.scan.total} · Chunks embedded: ${progress.embedded}/${progress.chunks}\n\nReview will start when repository context is ready.`);
      return 10_000;
    }
    const admissionCheck = `admission/${row.id}/${current.head}/${current.base}/${s.rerun ?? 'first'}`;
    if (s.check?.job !== admissionCheck) await publish(`## Inkspect · Review queued\n\n${indexNote} Reviewing commit \`${s.head}\`.`);
    await guard();
    if (!canAdmit()) return null;
    if (shouldPause()) { await publishLimitNotice(); return null; }
    // Freeze the notes before the first attempt: an uncertain admission retries
    // with the identical request, so the engine and billing deduplicate it.
    s.admitting = true; await save();
    try {
      job = await services.reviewLifecycle.start({ organizationId: row.organization_id, userId: worker.subject, member: { role: 'member' }, connections: [] },
        { repository_id: Number(row.repository_id), number: row.number, base_tip: s.base, head: s.head, ...(s.rerun ? (s.reuseCheck ? { retry_of: s.rerun } : { rerun_of: s.rerun }) : {}),
          ...(s.notes?.length ? { review_notes: s.notes } : {}) }, claims, services.engineRequest);
      if (!job || !/^J-[a-f0-9]{32}$/.test(job.job.id)) throw new Error('Invalid review receipt');
      if (!s.manualAdmission) s.automaticRounds++;
      s.job = job.job.id; delete s.manualAdmission; delete s.admitting; delete s.notes; await save();
    } catch (error) {
      if (error instanceof ReviewError && [400, 402, 403, 409].includes(error.status)) {
        delete s.admitting; await save();
        const block = services.admissionBlock?.(error);
        if (block) return blockedCheck(admissionCheck, block);
        await publish(`## Inkspect · Review needs attention\n\nThe review could not start. ${services.admissionHelp}`);
        return 60_000;
      }
      throw error;
    }
  }
  if (!job) job = await send(`/jobs/${s.job}`);
  if (!job) throw new Error('Missing review job');
  // Each check keeps its original policy across polling, retries and later settings edits.
  // Receipts from before configurable thresholds used P0.
  const threshold = s.check && (s.check.job === s.job || s.reuseCheck) ? s.check.threshold ?? 'P0' : worker.check_threshold ?? 'P0';
  let retryCheck = false;
  const reviewCheck = async (phase: CheckPhase, notice?: CheckNotice) => {
    if (!github.checksEnabled) return;
    if (!s.job || job?.job.id !== s.job || s.head !== current.head || s.base !== current.base) throw new Error('Review check target mismatch');
    if (s.check?.job !== s.job) {
      s.check = { job: s.job, head: current.head, threshold };
      await save();
    }
    delete s.reuseCheck;
    try { await syncCheck(s.check, phase, guard, notice); }
    catch (error) {
      if (!(error instanceof CheckUnavailable)) throw error;
      // Comment delivery and settlement can proceed while the Checks API retries.
      retryCheck = true;
      console.error(JSON.stringify({ event: 'github.check_retry', workflow: row.id }));
    }
  };
  for (const message of messages) if (message.state.requested && !message.state.done && !message.state.ignored) {
    if (message.intent === 'review' && (repliesInSummary(message) || message.state.delivery?.id) && s.completionReplyJob !== s.job) {
      s.completionReplyJob = s.job;
      await save();
    }
    message.state.job = s.job; await saveMessage(message);
  }
  await services.reviewLifecycle.settle(row.organization_id, job);
  if (job.job.status === 'completed') {
    const result = await completedReport(s.job!);
    // Stored report reads do not contact GitHub and return `not_checked`.
    // Bind the report to this job and the live PR snapshot instead; deliver's
    // guard checks GitHub again immediately before each comment is written.
    if (job.job.id !== s.job || job.snapshot.repository_id !== row.repository_id ||
        job.snapshot.head !== current.head || job.snapshot.base_tip !== current.base ||
        result.report.run.target.repository_id !== row.repository_id || result.report.run.target.revision_id !== current.head ||
        result.report.run.id !== s.job || result.report.run.status !== 'completed' || result.report.run.freshness !== 'current') {
      if (job.job.id === s.job) await reviewCheck('cancelled');
      throw new Error('Report freshness not verified');
    }
    const cutoff = checkThresholds.indexOf(threshold);
    const blocking = result.report.findings.some(finding => overviewSeverities.indexOf(overviewSeverity(finding.severity)) <= cutoff);
    const labels = publicationLabels(result.report);
    const phase = blocking ? 'blocking' : 'clean';
    const range = threshold === 'P0' ? 'P0' : `P0–${threshold}`;
    await reviewCheck(phase, labels && {
      title: labels[`check_${phase}`],
      summary: labels.check_range.replace('{range}', range),
    });
    const report = reportBody(result.report);
    const deliveries = s.findings ??= {};
    const lines = await github.changedLines();
    const candidates = result.report.findings.map(finding => {
      const body = result.report.presentation?.github_findings?.[finding.id] ?? '';
      const anchor = findingAnchor(lines.get(finding.location.path), finding.location, /^`{3,}suggestion\s*$/m.test(body));
      return { finding, anchor };
    });
    const pending = candidates.filter(({ finding }) => !deliveries[finding.id]);
    const followup: FollowupReport = result.report;
    const complete = result.report.run.coverage_complete && !result.report.verification_gaps.some(gap => gap.blocking);
    const resolving = complete && (followup.resolved_findings?.length ?? 0) > 0 &&
      (job.snapshot as { base_ref?: string }).base_ref === current.baseRef && !!current.baseRef;
    let threads = pending.length || resolving ? await github.findingThreads(row.id, resolving) : [];
    if (threads.length && services.dismissedThreads) {
      const dismissed = await services.dismissedThreads(row, github);
      threads = threads.filter(thread => !dismissed.has(thread.id));
    }
    const usedThreads = new Set(Object.values(deliveries).map(delivery => delivery.continued));
    // Reserve exact anchors first. A moved match must be unique in both directions.
    for (const allowMoved of [false, true]) {
      const proposed = pending.filter(({finding}) => !deliveries[finding.id]).map(({finding,anchor}) => {
        const start = anchor?.start_line ?? anchor?.line ?? finding.location.start_line;
        const prior = originalThread(threads.filter(thread => !usedThreads.has(thread.id)), job.job.id,
          { id: finding.id, location: { path: finding.location.path, start_line: start } }, findingBody(result.report, finding.id),
          allowMoved ? lineScope(lines.get(finding.location.path), start) : undefined);
        return {finding,prior};
      });
      for (const {finding,prior} of proposed) {
        if (prior && proposed.filter(match => match.prior?.id === prior.id).length === 1) {
          usedThreads.add(prior.id);
          deliveries[finding.id] = {continued:prior.id};
        } else if (allowMoved) deliveries[finding.id] = {};
      }
    }
    // Freeze the publication plan before the first write. Replaying this job
    // must not create a new comment if someone subsequently resolves a thread.
    if (pending.length) await save();
    const entries = candidates.flatMap(({finding,anchor}) => anchor && !deliveries[finding.id].continued ? [{
      delivery: deliveries[finding.id], marker: `<!-- inkspect:finding:${row.id}:${s.job}:${finding.id} -->`,
      body: findingBody(result.report, finding.id), anchor: { path: finding.location.path, ...anchor },
    }] : []);
    // Persist the follow-up plan with the summary receipt. Once published,
    // reportJob points at this run and cannot tell a first report from an edit.
    if (!entries.length && s.summary?.id && s.reportJob && s.reportJob !== s.job && s.completionReplyJob !== s.job) {
      s.reportReview = { job: job.job.id };
    }
    try {
      if (entries.length) await github.deliverReview(entries, s.head!, save, guard);
    } finally {
      // Link only confirmed deliveries. On a rejected/uncertain inline post
      // the summary still contains the full finding while the worker retries.
      const continued = Object.values(deliveries).filter(delivery => delivery.continued).length;
      const counts = labels && labels.findings !== englishPublicationLabels.findings
        ? `${labels.findings} (${result.report.findings.length}) · ${labels.continued} (${continued})`
        : `${result.report.findings.length - continued} new · ${continued} continuing`;
      await publishSummary((result.report.findings.length ? counts + '\n\n' : '') + linkedFindingSummary(report, result.report.findings, deliveries,
        `https://github.com/${worker.full_name}/pull/${row.number}`, result.report.presentation?.github_findings ?? {}, labels), s.job);
    }
    if (!entries.length && s.reportReview?.job === job.job.id && s.completionReplyJob !== job.job.id) {
      await github.deliverReportReview(s.reportReview, `<!-- inkspect:review:${row.id}:${job.job.id} -->`, current.head,
        completedNotice(), save, guard);
    }
    if (resolving) {
      if (s.resolutionJob !== s.job) {
        s.resolutionJob = s.job;
        // Keep pending sends across pushes, especially if GitHub lost the POST response.
        s.resolutions = Object.fromEntries(Object.entries(s.resolutions ?? {}).filter(([, d]) => !d.resolved));
      }
      await publishResolutions(github, followup, threads, s.resolutions ??= {}, save, guard);
    }
    if (s.progress?.id) {
      // Finish a progress comment left by an older worker once.
      await github.deliver(s.progress, `<!-- inkspect:progress:${row.id} -->`, completedNotice(), 'issue', save, guard);
      delete s.progress;
    }
    s.published = s.job; await save();
    if (worker.automatic && limitReached()) await publishLimitNotice();
    // One more pass completes acknowledgments and starts any waiting request.
    return deferred || messages.some(m => m.state.requested && !m.state.done && !m.state.ignored) ? 1000 : retryCheck ? 30_000 : null;
  }
  if (terminal(job.job.status)) {
    const notice = job.job.status === 'failed' && job.job.error_code === REVIEW_BUDGET_LIMIT ? reviewBudgetNotice : undefined;
    await reviewCheck(job.job.status === 'cancelled' ? 'cancelled' : 'failed', notice);
    // Rules come from the pull request's base, so the fix has to land there first.
    await publish(notice ? `## Inkspect · ${notice.title}\n\n${notice.summary}` : job.job.status === 'failed' && job.job.error_code === INVALID_IGNORE
      ? `## Inkspect · Review failed\n\nThe \`.inkspectignore\` file on the base branch is invalid, so the review did not run. Fix it on the base branch, update this pull request from that branch, then comment \`${reviewCommand}\`. See ${ignoreDocs}.`
      : `## Inkspect · Review ${job.job.status === 'cancelled' ? 'cancelled' : 'failed'}\n\nThe review did not finish. Check the [review in Inkspect](${reviewLink(s.job)}), then comment \`${reviewCommand}\` to retry.`);
    if (worker.automatic && limitReached()) await publishLimitNotice();
    return deferred || messages.some(m => m.state.requested && !m.state.done && !m.state.ignored) ? 1000 : retryCheck ? 30_000 : null;
  }
  if (job.job.status === 'queued' || job.job.status === 'paused') {
    const block = await services.waitingBlock?.(row, job);
    if (block) {
      if (job.job.id !== s.job || job.snapshot.head !== current.head || job.snapshot.repository_id !== row.repository_id || job.snapshot.base_tip !== current.base) throw new Error('Review check target mismatch');
      return blockedCheck(job.job.id, block);
    }
  }
  await reviewCheck(job.job.status === 'queued' || job.job.status === 'paused' ? job.job.status : 'in_progress');
  if (services.runningNotice && job.job.status === 'running' && job.job.id === s.job && job.snapshot?.repository_id === row.repository_id &&
      job.snapshot.head === current.head && job.snapshot.base_tip === current.base) {
    const notice = services.runningNotice(job);
    if (notice) {
      await publish(`## Inkspect · ${notice.title}\n\n${notice.summary}`);
      return 10_000;
    }
  }
  await publish(`## Inkspect · ${job.job.status === 'paused' ? services.pausedLabel : job.job.status === 'queued' ? 'Review queued' : 'Review in progress'}\n\nCommit \`${s.head}\`.\n\n${s.reportJob ? 'The review comment for this commit will contain the updated report.' : 'The final report will replace this message.'}`);
  return 10_000;
}

async function bindingFor(tx: PoolClient, row: Pick<Workflow, 'organization_id' | 'repository_id' | 'connection_id' | 'installation_id'>): Promise<Binding | undefined> {
  return (await tx.query<Binding>(`SELECT w.*,m."userId" AS subject,coalesce(s.automatic,true) AS automatic,
    coalesce(s.automatic_round_limit,${defaultAutomaticRoundLimit}) AS automatic_round_limit,coalesce(s.check_threshold,'P0') AS check_threshold,coalesce(s.ignored_authors,'{}'::text[]) AS ignored_authors
    FROM api_repository_worker w JOIN "githubConnection" c ON c.id=w.connection_id AND c."organizationId"=w.organization_id AND c."installationId"=w.installation_id::text
    JOIN "githubRepositoryClaim" claim ON claim."organizationId"=w.organization_id AND claim."repositoryId"=w.repository_id
    JOIN member m ON m."organizationId"=w.organization_id AND m."userId"=claim."accountId"
    LEFT JOIN api_review_settings s ON s.organization_id=w.organization_id
    WHERE w.organization_id=$1 AND w.repository_id=$2 AND w.connection_id=$3 AND w.installation_id=$4
      AND coalesce(w.access_error,'') NOT IN ('revoked','access_unavailable')
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(c.repositories::jsonb) r WHERE r->>'id'=w.repository_id AND lower(r->>'fullName')=lower(w.full_name))`,
  [row.organization_id, row.repository_id, row.connection_id, row.installation_id])).rows[0];
}

// Claim with a timestamp fence. A webhook or another worker can invalidate an
// in-flight read without letting its older snapshot overwrite the newer one.
export async function refreshFindingThreads(signal: AbortSignal, pool = database(), syncReplies?: WorkflowServices['syncThreadReplies']) {
  const tx = await pool.connect();
  try {
    const row = (await tx.query<Workflow & { lease: string }>(`UPDATE api_pull_request_workflow
      SET thread_sync_due=clock_timestamp()+interval '10 minutes'
      WHERE id=(SELECT id FROM api_pull_request_workflow WHERE thread_sync_due<=now()
        ORDER BY thread_sync_due,id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *,thread_sync_due::text AS lease`)).rows[0];
    if (!row) return false;
    const worker = await bindingFor(tx, row);
    if (!worker) {
      await tx.query("UPDATE api_pull_request_workflow SET thread_sync_due=now()+interval '1 day' WHERE id=$1 AND thread_sync_due=$2", [row.id,row.lease]);
      return true;
    }
    const github = await PullGitHub.reader(worker, row.number, signal);
    const resolved = await github.resolvedFindingThreads(row.id);
    await tx.query(`UPDATE api_pull_request_workflow SET resolved_threads=$3::jsonb,
      thread_sync_due=now()+interval '1 hour' WHERE id=$1 AND thread_sync_due=$2`,
      [row.id,row.lease,JSON.stringify(resolved)]);
    if (syncReplies && worker.automatic) await syncReplies(row, github);
    return true;
  } finally { tx.release(); }
}

// Historical jobs can predate webhook tracking. Lease one distinct PR without delaying a history read.
export async function refreshHistoryPull(signal: AbortSignal, pool = database()) {
  const tx = await pool.connect();
  try {
    const row = (await tx.query<Workflow>(`UPDATE api_review_pull_state SET next_check_at=now()+interval '1 hour'
      WHERE (organization_id,repository_id,connection_id,installation_id,number) IN
      (SELECT organization_id,repository_id,connection_id,installation_id,number FROM api_review_pull_state
       WHERE next_check_at<=now() ORDER BY next_check_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows[0];
    if (!row) return;
    const worker = await bindingFor(tx, row);
    if (!worker) return;
    const gh = await PullGitHub.reader(worker, row.number, signal);
    const pr = await gh.request(`${gh.root}/pulls/${row.number}`);
    const state = githubPullState(pr);
    if (state && pr.number === row.number && String(pr.base?.repo?.id) === worker.repository_id) {
      await savePullState(tx, worker, row.number, state, pr.updated_at);
    }
  } finally { tx.release(); }
}

// Hold the schedule row while admitting to the separate index queue. A merge
// arriving during admission creates a new deadline after this transaction.
export async function processMergeRefresh(signal: AbortSignal, services: WorkflowServices, pool = database(), checks = { storedIndex, indexFreshness }) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const row = (await tx.query(`SELECT * FROM api_merge_index_refresh WHERE due_at<=now()
      ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
    if (row) {
      let delay: number | null = null;
      try {
        const worker = await bindingFor(tx, row as Workflow);
        if (worker && !await services.handlesAutomaticReview?.(row.repository_id) && await checks.storedIndex(worker)) {
          const check = services.eligibility(worker);
          const latest = await services.latestIndex(worker);
          if (latest && ['running','queued'].includes(latest.status)) delay = 60;
          else if (!check.allowed) delay = check.support_required ? null : 300;
          else if (!(await checks.indexFreshness(worker, signal, true)).up_to_date) {
            await services.admitIndex(worker.organization_id, worker.subject, worker.repository_id, row.request_id);
            const job = await services.enqueueIndex(worker, row.request_id, worker.subject, false);
            // A manually started run may have won admission after our check.
            if (job.id !== row.request_id) delay = 60;
          }
        }
      } catch {
        delay = 300;
        console.error(JSON.stringify({event:'repository.merge_refresh_retry'}));
      }
      await tx.query(`UPDATE api_merge_index_refresh SET due_at=now()+$2::integer*interval '1 second' WHERE request_id=$1`, [row.request_id,delay]);
    }
    await tx.query('COMMIT');
    return !!row;
  } catch (error) { await tx.query('ROLLBACK'); throw error; } finally { tx.release(); }
}

export async function processPullRequest(signal: AbortSignal, services: WorkflowServices, pool = database()) {
  const tx = await pool.connect();
  const abort = new AbortController();
  const lost = () => abort.abort(); tx.on('error', lost);
  let locked: string | undefined;
  try {
    const candidates = (await tx.query<Workflow>('SELECT * FROM api_pull_request_workflow WHERE next_run_at<=now() ORDER BY next_run_at LIMIT 20')).rows;
    for (const candidate of candidates) {
      const lock = `pr-workflow:${candidate.id}`;
      if (!(await tx.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [lock])).rows[0].acquired) continue;
      locked = lock;
      const started = (await tx.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
      const row = (await tx.query<Workflow>('SELECT * FROM api_pull_request_workflow WHERE id=$1 AND next_run_at<=now()', [candidate.id])).rows[0];
      if (!row) { await tx.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lock]); locked = undefined; continue; }
      const save = async () => { await tx.query('UPDATE api_pull_request_workflow SET state=$2,updated_at=clock_timestamp() WHERE id=$1', [row.id, JSON.stringify(row.state)]); };
      let delay: number | null = 15_000;
      try {
        const worker = await bindingFor(tx, row);
        if (worker) {
          const guard = async () => {
            if (abort.signal.aborted || signal.aborted) throw new Error('Worker stopped');
            const live = await bindingFor(tx, row);
            if (!live || live.subject !== worker.subject) throw new Error('Repository connection changed');
            worker.automatic = live.automatic;
            worker.automatic_round_limit = live.automatic_round_limit;
            worker.check_threshold = live.check_threshold;
            worker.ignored_authors = live.ignored_authors;
          };
          const github = await PullGitHub.open(worker, row.number, AbortSignal.any([signal, abort.signal, AbortSignal.timeout(120_000)]), false, true);
          const messages = (await tx.query<Message>(`SELECT * FROM api_pull_request_message WHERE workflow_id=$1 AND NOT coalesce((state->>'done')::boolean,false) AND NOT coalesce((state->>'ignored')::boolean,false) ORDER BY created_at LIMIT 50`, [row.id])).rows;
          const saveMessage = async (m: Message) => { await tx.query('UPDATE api_pull_request_message SET state=$4 WHERE workflow_id=$1 AND kind=$2 AND comment_id=$3', [row.id, m.kind, m.comment_id, JSON.stringify(m.state)]); };
          delay = await advancePull(row, worker, github, save, guard, messages, saveMessage, { ...services,
            matchingReview: (scope, head, base, baseRef, rerequest) => matchingGithubReview(tx, scope, head, base, baseRef, rerequest),
          });
          if (row.github_rerequest) {
            await tx.query('UPDATE api_pull_request_workflow SET github_rerequest=NULL WHERE id=$1 AND github_rerequest=$2',
              [row.id, row.github_rerequest]);
          }
          delete row.state.error;
        }
      } catch (error) {
        // No repository content, credentials, or private billing detail in logs.
        row.state.error = error instanceof ReviewError ? `review_${error.status}` : 'workflow_unavailable';
        console.error(JSON.stringify({ event: 'github.workflow_retry', workflow: row.id, code: row.state.error }));
        delay = 30_000;
      }
      await save();
      await tx.query(`UPDATE api_pull_request_workflow SET next_run_at=CASE WHEN wake_at>$2 THEN clock_timestamp()
        WHEN $3::integer IS NULL THEN NULL ELSE clock_timestamp()+$3*interval '1 millisecond' END WHERE id=$1`, [row.id, started, delay]);
      return true;
    }
    return false;
  } finally {
    if (locked) await tx.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [locked]).catch(() => abort.abort());
    tx.removeListener('error', lost); tx.release(abort.signal.aborted);
  }
}
