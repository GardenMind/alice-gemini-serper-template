export async function fetchText(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(100, timeoutMs)) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("HTTP_" + response.status);
  }
  return response.text();
}
