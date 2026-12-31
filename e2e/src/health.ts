import { verboseLog } from './logger';

export interface WaitForHealthOptions {
  maxAttempts?: number;
  intervalMs?: number;
  initialDelayMs?: number;
  label?: string;
}

/**
 * Retry a health-check function until it reports success or attempts are
 * exhausted. Returns true when healthy, false on timeout.
 */
export async function waitForHealth(
  healthCheck: () => Promise<{ success: boolean }>,
  options?: WaitForHealthOptions,
): Promise<boolean> {
  const maxAttempts = options?.maxAttempts ?? 100;
  const hasExplicitInterval = options?.intervalMs !== undefined;
  const baseIntervalMs = options?.intervalMs ?? 100;
  const initialDelayMs = options?.initialDelayMs ?? 0;
  const label = options?.label ?? 'Service';

  if (initialDelayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, initialDelayMs));
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await healthCheck();
    verboseLog(` 🔍 ${label} health check ${attempt}/${maxAttempts}: ${result.success ? '✅' : '❌'}`);

    if (result.success) {
      verboseLog(`  ✅ ${label} is healthy`);
      return true;
    }

    if (attempt < maxAttempts) {
      const delayMs = hasExplicitInterval
        ? baseIntervalMs
        : Math.min(attempt <= 10 ? baseIntervalMs : 250, 250);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  verboseLog(`  ❌ ${label} failed to become healthy`);
  return false;
}
