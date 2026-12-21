export interface RequestMetric {
  count: number;
  bytes: number;
  inFlight: number;
  status: Record<string, number>;
}

const metrics: RequestMetric = { count: 0, bytes: 0, inFlight: 0, status: {} };
const startedAt = Date.now();

export function beginRequest(): () => void {
  metrics.count++;
  metrics.inFlight++;
  let ended = false;
  return () => {
    if (!ended) {
      ended = true;
      metrics.inFlight--;
    }
  };
}

export function finishRequest(status: number, bytes: number): void {
  const key = String(status);
  metrics.bytes += bytes;
  metrics.status[key] = (metrics.status[key] ?? 0) + 1;
}

export function snapshotMetrics(): RequestMetric & {
  uptimeSeconds: number;
  startedAt: string;
} {
  return {
    ...metrics,
    status: { ...metrics.status },
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    startedAt: new Date(startedAt).toISOString(),
  };
}
