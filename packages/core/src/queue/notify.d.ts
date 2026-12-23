/** Calls back with the name of each job dispatched from now on, by any process. PostgreSQL only; elsewhere it does nothing. Returns a function that stops. */
export declare function onJobDispatched(callback: (job: string) => void): () => Promise<void>
