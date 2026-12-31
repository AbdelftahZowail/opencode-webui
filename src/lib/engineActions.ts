/** Engine-level config action not wrapped by the REST client surface. */
export async function reloadEngineConfig(): Promise<void> {
  const res = await fetch("/api/location/reload", { method: "POST" });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      /* plain body */
    }
    throw new Error(message);
  }
}
