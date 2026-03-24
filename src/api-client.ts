import { RateLimiter, withRetry } from './rate-limiter.js';
import { TokenStore, refreshOAuthToken } from './auth.js';
import type { Logger } from './types.js';

const ENV = {
  RATE_LIMIT_RPS: Number(process.env.AMOCRM_RATE_LIMIT_RPS ?? '5'),
  RATE_LIMIT_REFILL_MS: Number(process.env.AMOCRM_RATE_LIMIT_REFILL_MS ?? '1000'),
  RATE_LIMIT_COOLDOWN_MS: Number(process.env.AMOCRM_RATE_LIMIT_COOLDOWN_MS ?? '150'),
  TOKEN_BUFFER_MS: Number(process.env.AMOCRM_TOKEN_BUFFER_MS ?? String(60 * 60 * 1000)), // 1 час
  RETRY_MAX: Number(process.env.AMOCRM_RETRY_MAX ?? '3'),
  RETRY_BASE_DELAY_MS: Number(process.env.AMOCRM_RETRY_BASE_DELAY_MS ?? '1000'),
};

/**
 * HTTP-клиент для AmoCRM API v4.
 *
 * Base URL: https://{subdomain}.kommo.com/api/v4/
 * Авторизация: Bearer {access_token}
 *
 * Особенности:
 * - Rate limit 7 req/s на весь аккаунт (рабочий лимит 5 req/s)
 * - 204 No Content = конец пагинации (не пустой массив)
 * - PATCH не возвращает полную сущность (только id, updated_at)
 * - При 401 — refresh + retry (1 раз)
 */
export class ApiClient {
  private readonly limiter = new RateLimiter(
    ENV.RATE_LIMIT_RPS,
    ENV.RATE_LIMIT_REFILL_MS,
    ENV.RATE_LIMIT_COOLDOWN_MS,
  );
  private subdomain: string = '';
  private accessToken: string = '';

  constructor(
    private readonly tokenStore: TokenStore,
    private readonly logger: Logger,
  ) {}

  configure(subdomain: string, accessToken: string): void {
    this.subdomain = subdomain;
    this.accessToken = accessToken;
  }

  updateAccessToken(token: string): void {
    this.accessToken = token;
  }

  private get baseUrl(): string {
    return `https://${this.subdomain}.kommo.com`;
  }

  private get headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
    };
  }

  /**
   * Проверить и обновить токен перед запросом.
   */
  private async ensureToken(): Promise<void> {
    const tokenData = this.tokenStore.get();
    if (!tokenData) return;

    const expiresAt = tokenData.tokenExpiresAt ?? 0;
    if (Date.now() + ENV.TOKEN_BUFFER_MS < expiresAt) return;

    // Нужен refresh
    this.logger.info('OAuth: токен скоро истечёт, обновляем');
    await this.doRefresh(tokenData);
  }

  /**
   * Выполнить refresh с мьютексом.
   */
  private async doRefresh(tokenData: {
    subdomain?: string;
    clientId?: string;
    clientSecret?: string;
    refreshToken?: string;
  }): Promise<void> {
    if (!tokenData.clientId || !tokenData.clientSecret || !tokenData.refreshToken || !tokenData.subdomain) {
      throw new Error('OAuth refresh: отсутствуют clientId, clientSecret или refreshToken');
    }

    const locked = await this.tokenStore.acquireLock();
    if (!locked) {
      this.logger.warn('OAuth refresh: не удалось получить lock, пропускаем');
      return;
    }

    try {
      // Перечитать tokenExpiresAt — мог обновить другой процесс
      const fresh = this.tokenStore.get();
      if (fresh && Date.now() + ENV.TOKEN_BUFFER_MS < (fresh.tokenExpiresAt ?? 0)) {
        this.accessToken = fresh.accessToken;
        return;
      }

      const result = await refreshOAuthToken(
        tokenData.subdomain,
        tokenData.clientId,
        tokenData.clientSecret,
        tokenData.refreshToken,
        this.logger,
      );

      this.accessToken = result.access_token;
      await this.tokenStore.updateTokens(
        result.access_token,
        result.refresh_token,
        result.expires_in,
      );
    } finally {
      await this.tokenStore.releaseLock();
    }
  }

  /**
   * Универсальный HTTP-запрос к AmoCRM API v4.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    await this.ensureToken();
    await this.limiter.acquire();

    return withRetry(async () => {
      const url = `${this.baseUrl}${path}`;
      this.logger.debug(`${method} ${url}`);

      const init: RequestInit = {
        method,
        headers: this.headers,
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }

      const res = await fetch(url, init);

      // 204 No Content = конец пагинации или пустой результат
      if (res.status === 204) {
        return null;
      }

      if (res.status === 429) {
        throw new Error('Rate limit exceeded (429)');
      }
      if (res.status >= 500) {
        throw new Error(`Server error (${res.status})`);
      }

      // 401 — refresh + retry (1 раз)
      if (res.status === 401) {
        const tokenData = this.tokenStore.get();
        if (tokenData) {
          await this.doRefresh(tokenData);
          throw new Error('Token refreshed, retrying');
        }
        throw new Error('Unauthorized (401): токен невалиден или отозван');
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`AmoCRM API error (${res.status}): ${text}`);
      }

      return (await res.json()) as T;
    }, ENV.RETRY_MAX, ENV.RETRY_BASE_DELAY_MS);
  }

  // ── Shortcut methods ──

  async get<T = unknown>(path: string): Promise<T | null> {
    return this.request<T>('GET', path);
  }

  async post<T = unknown>(path: string, body: unknown): Promise<T | null> {
    return this.request<T>('POST', path, body);
  }

  async patch<T = unknown>(path: string, body: unknown): Promise<T | null> {
    return this.request<T>('PATCH', path, body);
  }

  /**
   * Health check: GET /api/v4/account.
   * Возвращает true если API доступен и токен валиден.
   */
  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.get('/api/v4/account');
      return !!res;
    } catch {
      return false;
    }
  }
}
