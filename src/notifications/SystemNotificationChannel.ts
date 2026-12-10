import { getLoggerFor } from 'global-logger-factory';

export type SystemNotificationEventKind =
  | 'approval_required'
  | 'run_completed'
  | 'run_failed'
  | 'worker_blocked'
  | 'test';

export interface SystemNotificationEvent {
  readonly kind: SystemNotificationEventKind;
  readonly title: string;
  readonly body: string;
  /** Relative or absolute URL to open when the user taps the notification (e.g. /tasks/...). */
  readonly url?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly approvalId?: string;
  readonly priority?: 'normal' | 'high';
  readonly createdAt: number;
}

export interface ChannelDeliveryResult {
  readonly channelId: string;
  readonly attempted: number;
  readonly delivered: number;
  readonly failed: number;
  readonly skipped?: boolean;
  readonly error?: string;
}

/**
 * Unified first-party system notification channel interface.
 *
 * Built-in generic implementations:
 * - `webpush` (W3C Web Push RFC 8291/8292 for iOS Safari PWA, macOS, Desktop browsers)
 * - `email` (optional opt-in SMTP email alerts)
 *
 * Future channels (e.g. HarmonyOS Push Kit) register through the exact same interface.
 */
export interface SystemNotificationChannel {
  readonly id: string;
  isConfigured(): boolean;
  send(recipientWebId: string, event: SystemNotificationEvent): Promise<ChannelDeliveryResult>;
}

export class SystemNotificationDispatcher {
  private readonly logger = getLoggerFor(this);
  private readonly channels = new Map<string, SystemNotificationChannel>();

  public constructor(initialChannels: readonly SystemNotificationChannel[] = []) {
    for (const channel of initialChannels) {
      this.register(channel);
    }
  }

  public register(channel: SystemNotificationChannel): void {
    const id = channel.id.trim().toLowerCase();
    if (!id) throw new Error('Notification channel id cannot be empty');
    this.channels.set(id, channel);
  }

  public get(id: string): SystemNotificationChannel | undefined {
    return this.channels.get(id.trim().toLowerCase());
  }

  public listChannels(): Array<{ id: string; configured: boolean }> {
    return [...this.channels.values()].map((channel) => ({
      id: channel.id,
      configured: channel.isConfigured(),
    }));
  }

  /**
   * Dispatch a notification across all registered channels without ever throwing
   * or blocking caller execution.
   */
  public async dispatch(
    recipientWebId: string,
    event: SystemNotificationEvent,
  ): Promise<ChannelDeliveryResult[]> {
    const channels = [...this.channels.values()];
    const settled = await Promise.allSettled(
      channels.map(async (channel) => {
        if (!channel.isConfigured()) {
          return {
            channelId: channel.id,
            attempted: 0,
            delivered: 0,
            failed: 0,
            skipped: true,
          } satisfies ChannelDeliveryResult;
        }
        return channel.send(recipientWebId, event);
      }),
    );

    return settled.map((entry, idx) => {
      const channel = channels[idx]!;
      if (entry.status === 'fulfilled') {
        return entry.value;
      }
      const message = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
      this.logger.warn(`Notification channel "${channel.id}" failed: ${message}`);
      return {
        channelId: channel.id,
        attempted: 1,
        delivered: 0,
        failed: 1,
        error: message,
      };
    });
  }
}
