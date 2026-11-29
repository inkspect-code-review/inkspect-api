import type { ReviewReport } from "@inkspect/core/lib/review-types";

// Operational messages still quote participant text. Review content comes
// exclusively from the engine, including escaping, scores and diagrams.
export const safeText = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('@', '@\u200b');

function comment(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 58000) throw new Error('Missing or invalid engine presentation');
  return value;
}

export function reportBody(report: ReviewReport) {
  if (report.presentation?.version !== 1) throw new Error('Unsupported engine presentation');
  return comment(report.presentation.github_summary);
}

export function findingBody(report: ReviewReport, id: string) {
  if (report.presentation?.version !== 1) throw new Error('Unsupported engine presentation');
  return comment(report.presentation.github_findings[id]);
}

// The engine supplies validated plain-text labels for new localized reports.
// Historical presentations use the original English publishing template.
export const englishPublicationLabels = {
  findings: 'Findings', location: 'Location', reason: 'Reason', fix: 'Suggested fix', verification: 'Verification',
  full_report: 'View the full report in Inkspect', continued: 'Still present from earlier reviews', inline: 'Inline findings',
  followup: 'The follow-up review of {revision} is complete. The latest result is in {link}.', first_comment: 'the first comment',
  verified: 'Verified in {revision}.', view_change: 'View the reviewed change',
  check_blocking: 'Blocking findings', check_clean: 'No blocking findings', check_incomplete: 'Review incomplete',
  check_range: 'Blocking severity range: {range}.', incomplete: 'Inkspect could not verify a complete review of this commit.',
};
export type PublicationLabels = typeof englishPublicationLabels;

export function publicationLabels(report: ReviewReport & { presentation?: { publication_labels?: PublicationLabels } }) {
  return report.presentation?.publication_labels;
}
