import type { Repo, SourceHealth } from "../db/repo.ts";
import type { Logger } from "../logger.ts";

export interface HealthOptions {
  /** Network-type failures in a row before alerting (parse errors alert immediately). */
  failureThreshold?: number;
  alertCooldownMs?: number;
  /** Alert when a source has not produced valid data for this long. */
  staleAfterMs?: number;
}

export type AlertFn = (text: string) => void;

/**
 * Tracks the health of every provider and tells the admin when a source
 * breaks, returns implausible data, goes stale, or recovers.
 */
export class HealthMonitor {
  private readonly repo: Repo;
  private readonly alert: AlertFn;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly threshold: number;
  private readonly cooldown: number;
  private readonly staleAfter: number;

  constructor(repo: Repo, alert: AlertFn, logger: Logger, now: () => number = () => Date.now(), opts: HealthOptions = {}) {
    this.repo = repo;
    this.alert = alert;
    this.logger = logger;
    this.now = now;
    this.threshold = opts.failureThreshold ?? 3;
    this.cooldown = opts.alertCooldownMs ?? 60 * 60_000;
    this.staleAfter = opts.staleAfterMs ?? 3 * 60 * 60_000;
  }

  /** @param acceptedHash hash of the bodies whose data was stored (kept unchanged when omitted). */
  recordSuccess(providerId: string, warnings: readonly string[] = [], acceptedHash?: string): void {
    const now = this.now();
    const h = this.repo.getHealth(providerId);
    if (h.alerting) this.alert(`✅ Source <b>${providerId}</b> recovered.`);
    if (warnings.length > 0) {
      this.logger.warn(`${providerId}: ${warnings.join("; ")}`);
      if (!h.lastAlertAt || now - h.lastAlertAt > this.cooldown) {
        this.alert(`⚠️ Source <b>${providerId}</b> returned data with warnings:\n${warnings.map((w) => `• ${escape(w)}`).join("\n")}`);
        h.lastAlertAt = now;
      }
    }
    this.repo.putHealth({
      ...h,
      lastOkAt: now,
      lastAttemptAt: now,
      consecutiveFailures: 0,
      lastError: null,
      alerting: false,
      acceptedHash: acceptedHash ?? h.acceptedHash,
    });
  }

  /**
   * @param immediate parse / plausibility errors usually mean the page layout
   *   changed, so they alert on the first occurrence instead of after N tries.
   */
  recordFailure(providerId: string, error: string, immediate: boolean): void {
    const now = this.now();
    const h = this.repo.getHealth(providerId);
    const next: SourceHealth = {
      ...h,
      lastAttemptAt: now,
      consecutiveFailures: h.consecutiveFailures + 1,
      lastError: error,
    };
    this.logger.warn(`${providerId} failed (${next.consecutiveFailures}x): ${error}`);
    const shouldAlert = immediate || next.consecutiveFailures >= this.threshold;
    const cooledDown = !h.lastAlertAt || now - h.lastAlertAt > this.cooldown;
    // Error texts often embed varying details, so only the cooldown limits repeats.
    if (shouldAlert && (!h.alerting || cooledDown)) {
      this.alert(
        `🚨 Source <b>${providerId}</b> ${immediate ? "returned unusable data" : "is failing"} ` +
          `(${next.consecutiveFailures}x in a row):\n<code>${escape(error)}</code>`,
      );
      next.alerting = true;
      next.lastAlertAt = now;
    }
    this.repo.putHealth(next);
  }

  /** Alerts about providers that have not produced valid data for too long. */
  checkStaleness(providerIds: readonly string[]): void {
    const now = this.now();
    for (const id of providerIds) {
      const h = this.repo.getHealth(id);
      if (!h.lastOkAt || now - h.lastOkAt < this.staleAfter) continue;
      if (h.lastAlertAt && now - h.lastAlertAt < this.cooldown) continue;
      const hours = ((now - h.lastOkAt) / 3_600_000).toFixed(1);
      this.alert(`⏰ Source <b>${id}</b> has had no valid data for ${hours} h. Last error: ${escape(h.lastError ?? "none")}`);
      this.repo.putHealth({ ...h, alerting: true, lastAlertAt: now });
    }
  }

  getSnapshot(providerId: string): { failing: boolean; lastOkAt: number | null } {
    const h = this.repo.getHealth(providerId);
    return { failing: h.alerting || h.consecutiveFailures >= this.threshold, lastOkAt: h.lastOkAt };
  }

  isStale(providerId: string): boolean {
    const h = this.repo.getHealth(providerId);
    return h.lastOkAt !== null && this.now() - h.lastOkAt > this.staleAfter;
  }
}

function escape(s: string): string {
  // Truncate first so an entity like "&amp;" is never cut in half.
  return s.slice(0, 500).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
