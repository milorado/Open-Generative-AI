// A lost submit response is not a rejection: retain spend and block fallback.
export function settleSubmissionError(library, jobId, error, { rejected = error?.submissionRejected === true } = {}) {
    library.markFailed(jobId, error?.message || 'submit failed', Date.now(), { refund: rejected });
    if (rejected) library.releaseSubmissionKey(jobId);
    return rejected;
}

export function uncertainSubmission(jobId) {
    return { code: 'submission_uncertain', job_id: jobId, error: 'The provider may have accepted this job. Spend remains reserved. Check the provider before starting a new request.' };
}
