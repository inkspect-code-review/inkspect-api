// Read all pages before returning anything. A partial response must never reopen findings.
const query = `query FindingThreadStates($owner:String!, $repo:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
    reviewThreads(first:50,after:$cursor) { pageInfo { hasNextPage endCursor }
      nodes { isResolved comments(first:1) { nodes { fullDatabaseId body author { __typename login } replyTo { id } } } }
    }
  } }
}`;
export type ThreadRoot = { fullDatabaseId: string | number; body: string; author?: { __typename: string; login: string }; replyTo?: unknown };
export async function readResolvedThreads(fullName: string, number: number,
  request: (body: { query: string; variables: object }) => Promise<any>, identify: (root: ThreadRoot) => string | undefined) {
  const [owner, repo] = fullName.split('/');
  const resolved: Record<string,string> = {};
  const open = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const response = await request({ query, variables: { owner, repo, number, cursor } });
    const page = response.data?.repository?.pullRequest?.reviewThreads;
    if (response.errors?.length || !Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete GitHub thread snapshot');
    for (const thread of page.nodes) {
      const root = thread?.comments?.nodes?.[0];
      if (!root || root.replyTo || typeof root.body !== 'string') continue;
      const key = identify(root);
      if (!key) continue;
      if (typeof thread.isResolved !== 'boolean' || !/^[1-9]\d*$/.test(String(root.fullDatabaseId))) throw new Error('Invalid GitHub thread state');
      if (thread.isResolved) resolved[key] = String(root.fullDatabaseId);
      else open.add(key);
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor)) throw new Error('Invalid GitHub thread cursor');
    cursors.add(cursor);
  } while (cursor);
  for (const key of open) delete resolved[key];
  return resolved;
}
