import { ReviewError } from '@inkspect/core/lib/review-access';
import { commitFiles, validateFixPull } from './engine-fix-core';
import { CommitFailure } from './engine-fix-receipt';
import { loadJob } from './engine-store';
import { MetadataFailure, repositoryToken } from './metadata';
import { isApplyCommand, type ApplyRequest } from './pull-request-events';
import { applyHint, GitHubFailure, PullGitHub, withoutReviewHint, type Delivery } from './pull-request-github';
import type { Workflow } from './pull-request-workflow-core';
import type { Worker } from './repository-store';

export type ApplyState = {
  apply?: ApplyRequest;
  applying?: boolean;
  commit?: string;
  outcome?: string;
  delivery?: Delivery;
  done?: boolean;
  ignored?: boolean;
};
type Command = { comment_id: string; kind: string; reply_to: string | null; sender: string; state: ApplyState };
const stale = 'This suggestion is no longer current. Review the latest commit before applying a change.';
const unavailable = 'This finding has no applicable suggestion for this branch. No changes were made.';
const uncertain = 'GitHub did not confirm the commit. Check the branch history before retrying.';
const sha = /^[a-f0-9]{40}$/;
const dependencies = { loadJob, reader: PullGitHub.reader, repositoryToken, commitFiles };

function safePath(path: string) {
  return typeof path === 'string' && path.length <= 512 && !/[\\:\p{Cc}]/u.test(path)
    && path.split('/').length <= 32 && path.split('/').every(part => part && !part.startsWith('.'));
}

// Walk the pinned tree. The contents endpoint can follow a symlink and a
// createCommitOnBranch addition cannot express the executable mode.
async function readFile(reader: PullGitHub, head: string, path: string) {
  const commit = await reader.request(reader.root + '/git/commits/' + head);
  let oid = commit.tree?.sha;
  if (commit.sha !== head || !sha.test(oid)) return;
  const parts = path.split('/');
  for (const [i, name] of parts.entries()) {
    const tree = await reader.request(reader.root + '/git/trees/' + oid);
    if (tree.sha !== oid || tree.truncated) return;
    const entry = tree.tree?.find((item: {path:string}) => item.path === name);
    if (!entry || !sha.test(entry.sha)) return;
    if (i < parts.length - 1 ? entry.type !== 'tree' || entry.mode !== '040000'
      : entry.type !== 'blob' || entry.mode !== '100644' || entry.size > 256_000) return;
    oid = entry.sha;
  }
  const blob = await reader.request(reader.root + '/git/blobs/' + oid);
  if (blob.sha !== oid || blob.encoding !== 'base64' || typeof blob.content !== 'string') return;
  const bytes = Buffer.from(blob.content, 'base64');
  if (bytes.length !== blob.size || bytes.length > 256_000 || bytes.includes(0)) return;
  const text = bytes.toString('utf8');
  if (Buffer.from(text).equals(bytes)) return text;
}

export function replaceRange(text: string, start: number, end: number, replacement: string[]) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || start > end
      || /\r(?!\n)/.test(text) || (text.includes('\r\n') && /(?<!\r)\n/.test(text))) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const newline = text.endsWith(eol);
  if (newline) lines.pop();
  if (end > lines.length) return;
  const changed = [...lines.slice(0, start - 1), ...replacement, ...lines.slice(end)];
  const result = changed.join(eol) + (newline && changed.length ? eol : '');
  if (text !== result && Buffer.byteLength(result) <= 256_000) return result;
}

// Never parse a patch out of a GitHub comment. Check that the exact engine
// replacement is visible in the original app-owned thread before using it.
function visible(body: string, rendered: unknown, lines: unknown): lines is string[] {
  if (typeof rendered !== 'string' || !Array.isArray(lines) || lines.length > 256
    || lines.some(line => typeof line !== 'string' || /[\p{Cc}]/u.test(line.replaceAll('\t','')))) return false;
  const source = lines.join('\n');
  if (Buffer.byteLength(source) > 58_000) return false;
  const fence = '`'.repeat(Math.max(2, ...Array.from(source.matchAll(/`+/g), m => m[0].length)) + 1);
  const block = '\n\n' + fence + 'suggestion\n' + source + (lines.length ? '\n' : '') + fence + '\n\n';
  const shown = body.replaceAll('\r\n','\n');
  const base = shown.endsWith(applyHint) ? shown.slice(0, -applyHint.length) : shown;
  return (base === rendered || base === withoutReviewHint(rendered)) && base.includes(block);
}

export async function applySuggestion(row: Workflow, worker: Worker, github: PullGitHub, message: Command,
  save: () => Promise<void>, guard: () => Promise<void>, guardBinding: () => Promise<void>, deps = dependencies) {
  const state = message.state, request = state.apply, parent = Number(message.reply_to), id = Number(message.comment_id);
  const ignore = async () => { state.ignored = true; await save(); };
  if (!request || message.kind !== 'inline' || ![parent,id,request.actor].every(n => Number.isSafeInteger(n) && n > 0)
     || !sha.test(request.head) || !request.branch) return ignore();
  const {head, branch, actor} = request;
  const command = async () => {
    const reply = await github.request(github.root + '/pulls/comments/' + id);
    return reply.id === id && reply.in_reply_to_id === parent && reply.user?.type === 'User'
      && reply.user.id === actor && reply.user.login === message.sender
      && reply.pull_request_url === 'https://api.github.com' + github.root + '/pulls/' + row.number
      && typeof reply.body === 'string' && isApplyCommand(reply.body)
      && await github.canReview(message.sender, actor);
  };
  const prepare = async () => {
    if (!await command()) return;
    const thread = (await github.findingThreads(row.id)).find(t => t.id === parent && !t.outdated);
    if (!thread) return;
    const s = row.state;
    if (head !== s.head || thread.job !== s.published || s.job !== s.published
      || s.findings?.[thread.finding]?.id !== parent) return stale;
    const job = await deps.loadJob(worker, thread.job);
    if (!job || job.status !== 'completed' || job.request.number !== row.number || job.snapshot.head !== head
      || job.snapshot.base_tip !== s.base || job.report?.run?.target?.revision_id !== head) return stale;
    const f = job.report.findings?.find((item: {id:string}) => item.id === thread.finding);
    if (!f || !safePath(thread.path) || f.location?.path !== thread.path || thread.line !== f.location.start_line
      || thread.endLine !== f.location.end_line
      || !visible(thread.body, job.report.presentation?.github_findings?.[f.id], f.replacement_lines)) return unavailable;
    const checkBranch = async () => {
      const pull = await github.request(github.root + '/pulls/' + row.number);
      validateFixPull(pull, worker, job, branch);
      if (pull.base.sha !== s.base) throw new ReviewError(409, 'Target changed');
    };
    await checkBranch();
    const reader = await deps.reader(worker, row.number, github.signal, true);
    const text = await readFile(reader, head, thread.path);
    if (text === undefined) return unavailable;
    const content = replaceRange(text, thread.line, f.location.end_line, f.replacement_lines);
    if (content === undefined) return unavailable;
    const token = await deps.repositoryToken(worker, github.signal, 'write');
    await guard();
    await checkBranch();
    if (!await command()) return;
    await guardBinding();
    // The workflow holds a per-PR lock. Persist intent before the only
    // mutation, including when a response may be lost during a restart.
    state.applying = true;
    await save();
    try {
      state.commit = await deps.commitFiles(worker, branch, head, [{path:thread.path, content}], token,
        github.signal, { headline:'fix: apply Inkspect suggestion', body:'Source-Review: ' + job.id + '\nReview-Comment: ' + parent });
      return 'Applied in [`' + state.commit.slice(0,7) + '`](https://github.com/' + worker.full_name + '/commit/' + state.commit + ').';
    } catch (error) {
      return error instanceof CommitFailure && error.definitive ? 'GitHub rejected the commit. Check the branch and repository rules.' : uncertain;
    }
  };
  try {
    if (!state.outcome) {
      const result = state.applying ? uncertain : await prepare();
      if (!result) return ignore();
      state.outcome = result;
      await save();
    }
    await github.deliver(state.delivery ??= {}, '<!-- inkspect:apply:' + row.id + ':' + id + ' -->',
      state.outcome, 'inline', save, guardBinding, {reply_to:parent});
    state.done = true;
    await save();
  } catch (e) {
    if (e instanceof GitHubFailure && [403,404,422].includes(e.status)) return ignore();
    if (!state.applying && (e instanceof ReviewError || e instanceof MetadataFailure)) {
      state.outcome = e instanceof ReviewError ? stale : 'Check the Inkspect installation and its repository contents write permission.';
      await save();
      return;
    }
    throw e;
  }
}
