// Reading a failed API call for staff. The backend answers a refused request with
// { error: CODE, message } (an AppError), and its message says what happened and what to
// do, so that message is shown as it is. Anything else gets a plain line instead of an
// HTML error page or an axios internal.

interface ErrLike {
  code?: string;
  message?: string;
  response?: { status?: number; data?: unknown };
}

/**
 * True when the request ran out of time before an answer came: the browser gave up, or a
 * proxy in front of the backend did (504, or Cloudflare's 524). The backend may still be
 * working on it, so the page should say so and reload its data rather than claim a failure.
 */
export function isTimeoutError(err: unknown): boolean {
  const e = err as ErrLike | null;
  if (e?.code === "ECONNABORTED" || e?.code === "ETIMEDOUT") return true;
  const status = e?.response?.status;
  return status === 504 || status === 524;
}

/** The backend's own message for a failed call, or a plain sentence when it sent none. */
export function apiErrorMessage(err: unknown): string {
  const e = err as ErrLike | null;
  const data = e?.response?.data;
  if (data && typeof data === "object") {
    const d = data as { message?: unknown; error?: unknown };
    if (typeof d.message === "string" && d.message.trim()) return d.message.trim();
    if (typeof d.error === "string" && d.error.trim()) return d.error.trim();
  }
  if (isTimeoutError(err)) return "No answer in time. The server may still be working on it.";
  const status = e?.response?.status;
  if (status) {
    return status >= 500
      ? `The server could not answer (HTTP ${status}). Try again in a minute.`
      : `The request was refused (HTTP ${status}).`;
  }
  if (e?.message === "Network Error") return "Could not reach the server. Check the connection and try again.";
  return e?.message?.trim() || "Something went wrong. Try again.";
}
