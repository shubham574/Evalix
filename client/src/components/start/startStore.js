/**
 * Hand-off for the resume picked in the Start sheet. A File cannot ride along in a URL, so the
 * sheet parks it here and the Roast / Interview pages take it on mount. It lives only in memory:
 * after a reload the page simply asks for the file again.
 */
let pending = null;

export const RESUME_ACCEPT =
  '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const RESUME_MAX_BYTES = 5 * 1024 * 1024;
const OK_TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);

/** Returns an error message for an unusable file, or null when it is fine. */
export const checkResumeFile = (file) => {
  if (!file) return 'Choose a file first.';
  if (!OK_TYPES.has(file.type) && !/\.(pdf|docx)$/i.test(file.name)) return 'Upload a PDF or DOCX file.';
  if (file.size > RESUME_MAX_BYTES) return 'That file is over 5 MB.';
  return null;
};

export const setPendingResume = (file) => {
  pending = file || null;
};

/** The parked file, without clearing it (so a page can be revisited in the same visit). */
export const peekPendingResume = () => pending;
