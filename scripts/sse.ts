/** Collects the JSON events of one SSE stream. Used by the tests and the live checks. */
export async function openStream(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const response = await fetch(url, { headers, signal: abort.signal });
  const events: any[] = [];
  let ended = false;
  const read = async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const part of parts) if (part.startsWith('data: ')) events.push(JSON.parse(part.slice(6)));
    }
  };
  const done = read().catch(() => {}).finally(() => { ended = true; });
  const waitFor = async (match: (event: any) => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = events.find(match);
      if (found) return found;
      if (Date.now() > deadline || ended) return events.find(match) ?? null;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { status: response.status, events, waitFor, done, isEnded: () => ended, close: () => abort.abort() };
}
