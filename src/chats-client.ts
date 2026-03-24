import * as crypto from 'node:crypto';
import { RateLimiter, withRetry } from './rate-limiter.js';
import type { Logger } from './types.js';

const CHATS_BASE_URL = 'https://amojo.kommo.com';

/**
 * Клиент для Chats API AmoCRM (отправка сообщений).
 *
 * Отдельный от основного API:
 * - Другой base URL: https://amojo.kommo.com
 * - Другая авторизация: HMAC-SHA1 (channel_secret)
 * - Нужны chat_channel_id и chat_channel_secret из конфига
 */
export class ChatsClient {
  private readonly limiter = new RateLimiter(5, 1000, 150);

  constructor(
    private channelId: string,
    private channelSecret: string,
    private readonly logger: Logger,
  ) {}

  configure(channelId: string, channelSecret: string): void {
    this.channelId = channelId;
    this.channelSecret = channelSecret;
  }

  get isConfigured(): boolean {
    return !!(this.channelId && this.channelSecret);
  }

  /**
   * Генерация HMAC-SHA1 подписи для Chats API.
   */
  private sign(method: string, path: string, body: string): string {
    const checkStr = [method.toUpperCase(), path, body].join('\n');
    return crypto
      .createHmac('sha1', this.channelSecret)
      .update(checkStr)
      .digest('hex');
  }

  /**
   * Отправить сообщение через Chats API.
   *
   * POST /v2/origin/custom/{scope_id}/{conversation_id}/send
   */
  async sendMessage(
    scopeId: string,
    conversationId: string,
    text: string,
  ): Promise<{ success: boolean; message_id?: string }> {
    await this.limiter.acquire();

    const path = `/v2/origin/custom/${scopeId}/${conversationId}/send`;
    const body = JSON.stringify({
      text,
      type: 'text',
    });

    const signature = this.sign('POST', path, body);

    return withRetry(async () => {
      const url = `${CHATS_BASE_URL}${path}`;
      this.logger.debug(`CHAT POST ${url}`);

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': signature,
        },
        body,
      });

      if (res.status === 429) {
        throw new Error('Chats API rate limit exceeded (429)');
      }
      if (res.status >= 500) {
        throw new Error(`Chats API server error (${res.status})`);
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Chats API error (${res.status}): ${text}`);
      }

      const json = (await res.json()) as Record<string, unknown>;
      return {
        success: true,
        message_id: json.id as string | undefined,
      };
    }, 3, 1000);
  }
}
