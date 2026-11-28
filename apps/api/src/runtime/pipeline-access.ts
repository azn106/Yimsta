export interface PipelineAccessPrincipal {
  sub: number;
  role: string;
}

export interface DownloadJobOwner {
  userId: number | null;
}

export function filterDownloadJobsForPrincipal<T extends { job: DownloadJobOwner }>(
  entries: T[],
  principal: PipelineAccessPrincipal,
): T[] {
  if (principal.role === 'admin') return entries;
  return entries.filter((entry) => entry.job.userId === principal.sub);
}

export function canManageDownloadJob(
  job: DownloadJobOwner,
  principal: PipelineAccessPrincipal,
): boolean {
  return principal.role === 'admin' || job.userId === principal.sub;
}

export function downloadHistoryOwnerId(
  principal: PipelineAccessPrincipal,
): number | undefined {
  return principal.role === 'admin' ? undefined : principal.sub;
}
