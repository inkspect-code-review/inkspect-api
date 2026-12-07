import { setTimeout } from 'node:timers/promises';
import { refreshFindingThreads, refreshHistoryPull, processMergeRefresh, processPullRequest, type WorkflowServices } from "./pull-request-workflow-core";
import { closeDatabases } from "./database";
import { backgroundHealth } from "./background-health";
import { captureError, installDiagnostics } from "@inkspect/core/lib/diagnostics/server";
export async function runPullRequestWorker(services: WorkflowServices, closeEdition = async () => {}) {
installDiagnostics();
const closeHealth = backgroundHealth('pull-requests');
const abort = new AbortController();
let draining = false;
for (const signal of ['SIGTERM','SIGINT','SIGUSR2'] as const) process.once(signal, () => { draining = true; });
const threadSync = (async () => {
  while (!draining) {
    let worked = false;
    try { worked = await refreshFindingThreads(AbortSignal.timeout(90_000), undefined, services.syncThreadReplies); }
    catch (error) { captureError("github.finding_threads_unavailable", error); }
    if (!draining) await setTimeout(worked ? 1000 : 5000);
  }
})();
let nextHistoryRead = 0;
while (!draining) {
  if (Date.now() >= nextHistoryRead) {
    nextHistoryRead = Date.now() + 15_000;
    try { await refreshHistoryPull(AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)])); }
    catch (error) { captureError("github.history_pull_unavailable", error); }
  }
  try { await processMergeRefresh(abort.signal, services); if (await processPullRequest(abort.signal, services)) continue; }
  catch (error) { captureError('github.workflow_unavailable', error); }
  try { await setTimeout(2000, undefined, { signal: abort.signal }); } catch { break; }
}
await threadSync;
closeHealth();
await closeDatabases();
await closeEdition();
}
