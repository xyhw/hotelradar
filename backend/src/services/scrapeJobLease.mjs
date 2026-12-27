// Queue state writes must be fenced by the claim that produced them.
// Tokenless jobs are supported only for legacy, unleased execution paths.
export function scrapeJobLeaseFilter(job, now = new Date()) {
  return job.leaseToken
    ? { _id: job._id, status: 'running', leaseToken: job.leaseToken, leaseExpiresAt: { $gt: now } }
    : { _id: job._id, status: 'running', $or: [{ leaseToken: '' }, { leaseToken: null }] };
}

export function jobLeaseLostError() {
  return Object.assign(new Error('scrape_job_lease_lost'), { code: 'JOB_LEASE_LOST' });
}

export async function assertScrapeJobLease(model, job) {
  if (job.leaseToken && !(await model.exists(scrapeJobLeaseFilter(job)))) {
    throw jobLeaseLostError();
  }
}

export async function updateLeasedScrapeJob(model, job, update) {
  const updated = await model.findOneAndUpdate(scrapeJobLeaseFilter(job), update, { new: true });
  if (!updated && job.leaseToken) throw jobLeaseLostError();
  return updated;
}
