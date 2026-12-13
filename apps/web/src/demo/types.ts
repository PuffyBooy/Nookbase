/**
 * The recorded demo (scripts/demo-site/capture.ts): GET /api answers by path and query,
 * and the live channel's last snapshot per topic plus a few updates to replay.
 */
export interface DemoSnapshot {
  /** When it was recorded (ISO). Timestamps in the data are moved forward by the age. */
  capturedAt: string;
  responses: Record<string, { status: number; body: unknown }>;
  live: {
    snapshots: Record<string, unknown>;
    updates: unknown[];
  };
}
