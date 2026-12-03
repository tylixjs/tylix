export declare const QUEUE_HEARTBEAT_MS: number
export declare const QUEUE_STALE_MS: number
export declare const QUEUE_KEEP_DONE_DAYS: number
export declare const RECLAIMED_ERROR: string
/** Refreshes updated_at on a running job; true while it is still processing. */
export declare function heartbeatJob(id: number | string): Promise<boolean>
/** Heartbeats every QUEUE_HEARTBEAT_MS; call the returned function to stop. */
export declare function startHeartbeat(
  id: number | string,
  options?: { everyMs?: number; onError?: (err: unknown) => void },
): () => void
/** Puts processing jobs with no heartbeat for staleMs back on the queue, counting the lost run as an attempt; resolves to their ids. */
export declare function reclaimStaleJobs(options?: { only?: string[] | null; staleMs?: number; now?: number }): Promise<Array<number | string>>
/** Deletes done jobs older than `days` days (default 7); resolves to how many. */
export declare function pruneDoneJobs(options?: { days?: number; only?: string[] | null; now?: number }): Promise<number>
