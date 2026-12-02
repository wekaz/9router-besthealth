/**
 * Probe a single model with a small request.
 * Returns { ok: boolean, status: number|null, error: string|null, ms: number }.
 * Request is marked with x-health-probe: true so the router does not count it
 * toward usage / billing stats.
 */
export function probeBody(prompt = "Ping") {
  return {
    messages: [{ role: "user", content: prompt }],
    max_tokens: 1,
    stream: false,
  };
}

/**
 * Send probe to a model chat/completions endpoint.
 * @param {string} url - full endpoint URL, e.g. https://api.openai.com/v1/chat/completions
 * @param {object} opts { timeoutMs, prompt, headers, extraBody }
 * @returns {Promise<{ok, status, error, ms}>}
 */
export async function probeModel({ url, opts = {} }) {
  const timeoutMs = opts.timeoutMs || 8000;
  const prompt = opts.prompt || "Ping";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-health-probe": "true",
        ...(opts.headers || {}),
      },
      body: JSON.stringify({
        ...(opts.extraBody || {}),
        messages: [{ role: "user", content: prompt }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const body = await res.text();
    const ok = res.status === 200 && body && body.trim().length > 0;
    return { ok, status: res.status, error: null, ms: Date.now() - start };
  } catch (e) {
    clearTimeout(timer);
    const msg = e && e.message ? e.message : String(e);
    return { ok: false, status: null, error: msg, ms: Date.now() - start };
  }
}
