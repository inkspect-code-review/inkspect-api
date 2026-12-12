import { englishPublicationLabels, type PublicationLabels } from './pull-request-report';
import type { FindingThread } from './pull-request-github';

// Compare the issue and the proposed repair separately. Verification steps and
// the bot's footer are often identical across unrelated findings.
function sections(body: string) {
  const match = /^\*\*[^\n]*? · (.+?)\*\*\n\n([\s\S]+?)\n\n\*\*[^*\n]+\*\*\n([\s\S]+?)\n\n\*\*[^*\n]+\*\*/.exec(body);
  return match && { title: match[1], reason: match[2], fix: match[3] };
}

const common = new Set('about after along also before both check code could from into need should that their then these this update using when while with would'.split(' '));
function words(text: string) {
  return new Set((text.toLowerCase().replaceAll('\\', '').match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? [])
    .filter(word => word.length >= 3 && !common.has(word)));
}
function overlap(a: string, b: string) {
  const left = words(a), right = words(b);
  const shared = [...left].filter(word => right.has(word)).length;
  return { shared, fraction: shared / Math.max(1, Math.min(left.size, right.size)) };
}

export function sameIssue(before: string, now: string) {
  if (before === now) return true;
  const a = sections(before), b = sections(now);
  if (!a || !b) return false;
  const title = overlap(a.title, b.title);
  const reason = overlap(a.reason, b.reason);
  const fix = overlap(a.fix, b.fix);
  if (a.title === b.title && (a.reason === b.reason || a.fix === b.fix)) return true;
  return title.shared >= 1 && reason.shared >= 4 && reason.fraction >= 0.4 && fix.shared >= 3 && fix.fraction >= 0.4;
}

export function originalThread(threads: FindingThread[], job: string, finding: { id: string; location: { path: string; start_line: number } }, body: string, scope?: string) {
  const candidates = threads.filter(thread => thread.job !== job && thread.path === finding.location.path);
  const exact = candidates.find(thread => !thread.outdated && thread.line === finding.location.start_line &&
    (thread.finding === finding.id || sameIssue(thread.body, body)));
  if (exact) return exact;
  // A moved or outdated anchor needs both a matching code scope and a matching diagnosis.
  // Never pick arbitrarily between two threads about similar code.
  if (!scope) return;
  const moved = candidates.filter(thread => thread.scope === scope && sameIssue(thread.body, body));
  return moved.length === 1 ? moved[0] : undefined;
}

type SummaryFinding = { id: string; title: string };
type Receipt = { id?: number; continued?: number };

// Version 1 engine summaries render finding sections in report order and may
// omit a suffix to fit GitHub. Preserve partial or unrecognized sections verbatim.
export function linkedFindingSummary(report: string, findings: SummaryFinding[], deliveries: Record<string, Receipt>, pullUrl: string, inlineBodies: Record<string, string>, labels: PublicationLabels = englishPublicationLabels) {
  if (!findings.length) return report;
  const link = (finding: SummaryFinding, id: number) => {
    const title = finding.title.slice(0, 500).replace(/\s+/g, ' ').replace(/[\\`*_{}\[\]()<>~|@!#&]/g, ch => '&#' + ch.charCodeAt(0) + ';');
    return `- [${title}](${pullUrl}#discussion_r${id})`;
  };
  const linked = new Set<string>();
  let summary = report;
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = '### ' + labels.findings + '\n\n';
  const parts = report.split(new RegExp('^' + escapeRegex(heading), 'm'));
  if (parts.length === 2) {
    const [intro, section] = parts;
    // The summary has no finding IDs. Require contiguous v1 blocks in report
    // order and check each heading against the engine's ID-keyed inline body.
    // A v1 block may also contain a base-rule link and verified source
    // ranges. Only collapse those when the matching inline body has them too.
    const rule = String.raw`(\[[^\n]+\]\(https://github\.com/[^\n]+#L\d+\)\n\n)?`;
    const verified = labels.verified.split('{revision}').map(escapeRegex).join('[a-fA-F0-9]{1,12}');
    const evidence = String.raw`(${verified}(?:\n- [^\n]+:\d+–\d+)*\n\n)?`;
    const block = new RegExp([
      String.raw`#### ([^\n]+)\n\n${escapeRegex(labels.location)}: [^\n]+\n\n`,
      rule,
      String.raw`\*\*${escapeRegex(labels.reason)}:\*\* [^\n]*\n\n`,
      evidence,
      String.raw`\*\*${escapeRegex(labels.fix)}:\*\* [^\n]*\n\n\*\*${escapeRegex(labels.verification)}:\*\* [^\n]*\n\n`,
    ].join(''), 'y');
    const blocks: string[] = [];
    const headings = new Set<string>();
    let end = 0;
    for (const finding of findings) {
      const match = block.exec(section);
      const inline = inlineBodies[finding.id];
      if (!match || headings.has(match[1]) || !inline?.startsWith(`**${match[1]}**\n\n`)) break;
      if ([match[2], match[3]].some(extra => extra && !inline.includes('\n\n' + extra))) break;
      headings.add(match[1]);
      blocks.push(match[0]);
      end = block.lastIndex;
    }
    const tail = section.slice(end);
    const validTail = /^(?:$|>|---)/.test(tail) || tail.startsWith('[' + labels.full_report + '](');
    if (blocks.length === findings.length && validTail) {
      const body = blocks.map((original, index) => {
        const finding = findings[index];
        const delivery = deliveries[finding.id];
        if (delivery?.continued) return '';
        if (!delivery?.id) return original;
        linked.add(finding.id);
        return link(finding, delivery.id) + '\n\n';
      }).join('');
      summary = intro + (body ? heading + body : '') + tail;
    }
  }
  for (const continued of [false, true]) {
    const rows = findings.filter(f => continued ? deliveries[f.id]?.continued : deliveries[f.id]?.id && !linked.has(f.id));
    if (!rows.length) continue;
    summary += continued ? `\n\n### ${labels.continued} (${rows.length})` : `\n\n### ${labels.inline}`;
    for (const f of rows) {
      const entry = '\n' + link(f, (deliveries[f.id].continued ?? deliveries[f.id].id)!);
      if (Buffer.byteLength(summary + entry) > 64000) break;
      summary += entry;
    }
  }
  return summary;
}
