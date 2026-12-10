/**
 * Default Cloudflare Free-tier CPU & subrequest budget guardrails (R1-R9).
 *
 * All Skipo Fetch backends obey these limits by default so a single repository
 * runs cleanly on Cloudflare Workers (Free), Vercel, and desktop/mobile wrappers.
 * Callers that genuinely require heavier execution must pass an explicit override,
 * making non-Cloudflare-Free and heavy desktop/mobile paths auditable.
 */

export const CLOUDFLARE_FREE_BUDGET = Object.freeze({
  profile: 'cloudflare-free-default',
  maxSubrequestsPerInvocation: 20,
  hardSubrequestCeiling: 50,
  maxCpuMs: 10,
  maxMemoryMb: 128,
  maxConcurrentConnections: 4,
  maxLiveRefreshesPerCall: 3,
  defaultFetchTimeoutMs: 8_000,
} as const);

export interface RuntimeBudgetOverride {
  reason: string;
  allowExceedCloudflareFree: true;
  heavyOnDesktopMobile?: boolean;
}

export interface BoundedMapOptions {
  /** Concurrent workers (default 3, capped at 4 unless explicitly overridden). */
  concurrency?: number;
  /** Maximum items processed per invocation (default 20 unless explicitly overridden). */
  maxItems?: number;
  /** Explicit opt-in override acknowledging non-Cloudflare-Free / heavy execution. */
  override?: RuntimeBudgetOverride;
}

export type BoundedItemResult<R> =
  | { ok: true; index: number; value: R }
  | { ok: false; index: number; error: string };

/**
 * Bounded-concurrency, per-item-isolated mapper enforcing R2, R3, and R9.
 * Replaces unbounded `Promise.all(items.map(...))` across shared Fetch backends.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: BoundedMapOptions = {},
): Promise<BoundedItemResult<R>[]> {
  const hasOverride = Boolean(
    options.override?.allowExceedCloudflareFree && options.override?.reason?.trim(),
  );
  const requestedConcurrency = options.concurrency ?? 3;
  const maxConcurrency = hasOverride
    ? Math.max(1, requestedConcurrency)
    : Math.min(CLOUDFLARE_FREE_BUDGET.maxConcurrentConnections, Math.max(1, requestedConcurrency));

  const maxItems = hasOverride
    ? (options.maxItems ?? items.length)
    : Math.min(
        options.maxItems ?? CLOUDFLARE_FREE_BUDGET.maxSubrequestsPerInvocation,
        CLOUDFLARE_FREE_BUDGET.maxSubrequestsPerInvocation,
      );

  if (!hasOverride && items.length > maxItems) {
    throw new Error(
      `[Skipo Budget] Batch size ${items.length} exceeds Cloudflare Free default cap (${maxItems}). ` +
        'Paginate/cap the input or pass an explicit RuntimeBudgetOverride.',
    );
  }

  const slice = items.slice(0, maxItems);
  const results = new Array<BoundedItemResult<R>>(slice.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < slice.length) {
      const index = cursor++;
      try {
        const value = await worker(slice[index], index);
        results[index] = { ok: true, index, value };
      } catch (err) {
        results[index] = {
          ok: false,
          index,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const workerCount = Math.min(maxConcurrency, slice.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

/**
 * External fetch wrapper enforcing R5 (explicit AbortSignal.timeout on every outbound request).
 */
export function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = CLOUDFLARE_FREE_BUDGET.defaultFetchTimeoutMs,
): Promise<Response> {
  if (init.signal) {
    return fetch(input, init);
  }
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetch(input, signal ? { ...init, signal } : init);
}
