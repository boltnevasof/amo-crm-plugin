import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from './api-client.js';
import { TokenStore, refreshOAuthToken } from './auth.js';
import { ChatsClient } from './chats-client.js';
import {
  mapCustomFields,
  extractContactInfo,
  getCachedFields,
  setCachedFields,
} from './field-mapper.js';
import type {
  OpenClawPluginApi,
  AmoCrmConfig,
  AmoContact,
  AmoLead,
  AmoTask,
  AmoNote,
  AmoPipeline,
  AmoCustomField,
  AmoCustomFieldValue,
  AmoLink,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ENV = {
  SUBDOMAIN: process.env.AMOCRM_SUBDOMAIN ?? '',
  CLIENT_ID: process.env.AMOCRM_CLIENT_ID ?? '',
  CLIENT_SECRET: process.env.AMOCRM_CLIENT_SECRET ?? '',
  ACCESS_TOKEN: process.env.AMOCRM_ACCESS_TOKEN ?? '',
  REFRESH_TOKEN: process.env.AMOCRM_REFRESH_TOKEN ?? '',
  CHAT_CHANNEL_ID: process.env.AMOCRM_CHAT_CHANNEL_ID ?? '',
  CHAT_CHANNEL_SECRET: process.env.AMOCRM_CHAT_CHANNEL_SECRET ?? '',
  REFRESH_INTERVAL_HOURS: Number(process.env.AMOCRM_REFRESH_INTERVAL_HOURS ?? '0'),
  REFRESH_BUFFER_MS: Number(process.env.AMOCRM_REFRESH_BUFFER_MS ?? String(2 * 60 * 60 * 1000)), // 2 часа
  DATA_DIR: process.env.AMOCRM_DATA_DIR ?? '',
};

export default function openclawAmocrm(api: OpenClawPluginApi): void {
  // ── Config (env приоритетнее pluginConfig) ──
  const pluginConfig = (api.config as Record<string, unknown>)['openclaw-amocrm'] as
    | Partial<AmoCrmConfig>
    | undefined;

  const subdomain = ENV.SUBDOMAIN || pluginConfig?.subdomain || '';
  const refreshIntervalHours = ENV.REFRESH_INTERVAL_HOURS || pluginConfig?.refreshIntervalHours || 12;
  const dataDir = path.resolve(
    __dirname,
    '..',
    ENV.DATA_DIR || pluginConfig?.dataDir || 'data',
  );

  // ── Dependencies ──
  const tokenStore = new TokenStore(dataDir, api.logger);
  const client = new ApiClient(tokenStore, api.logger);
  const chatsClient = new ChatsClient(
    ENV.CHAT_CHANNEL_ID || pluginConfig?.chatChannelId || '',
    ENV.CHAT_CHANNEL_SECRET || pluginConfig?.chatChannelSecret || '',
    api.logger,
  );

  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let weeklyRefreshTimer: ReturnType<typeof setInterval> | null = null;

  // ══════════════════════════════════════
  //  Утилиты
  // ══════════════════════════════════════

  function ensureConnected(): void {
    const td = tokenStore.get();
    if (td && td.status === 'disconnected') {
      throw new Error('Подключение к AmoCRM потеряно. Проверьте настройки через /crm');
    }
  }

  /**
   * Оборачивает execute-функцию tool'а в try/catch.
   * При ошибке возвращает { error: "..." } вместо необработанного exception.
   */
  function safe<T>(
    fn: (callId: string, params: Record<string, unknown>) => Promise<T>,
  ): (callId: string, params: Record<string, unknown>) => Promise<T | { error: string }> {
    return async (callId, params) => {
      try {
        return await fn(callId, params);
      } catch (err) {
        const message = (err as Error).message ?? 'Неизвестная ошибка';
        api.logger.error(`Tool error: ${message}`);
        return { error: message };
      }
    };
  }

  // ══════════════════════════════════════
  //  SERVICE: auth + token refresh
  // ══════════════════════════════════════

  api.registerService({
    id: 'amocrm-token-refresh',
    start: async () => {
      await tokenStore.load();
      const tokenData = tokenStore.get();

      // Инициализация клиента
      if (tokenData) {
        client.configure(tokenData.subdomain, tokenData.accessToken);
        if (tokenData.chatChannelId && tokenData.chatChannelSecret) {
          chatsClient.configure(tokenData.chatChannelId, tokenData.chatChannelSecret);
        }
      } else {
        const at = ENV.ACCESS_TOKEN || pluginConfig?.accessToken || '';
        client.configure(subdomain, at);
      }

      // Health check
      const healthy = await client.healthCheck();
      if (healthy) {
        api.logger.info('AmoCRM: подключение активно');
        if (tokenData) await tokenStore.updateStatus('connected');
      } else {
        api.logger.warn('AmoCRM: подключение неактивно');
        if (tokenData) await tokenStore.updateStatus('disconnected');
      }

      // Фоновый refresh каждые refreshIntervalHours
      const intervalMs = refreshIntervalHours * 60 * 60 * 1000;

      const doRefresh = async () => {
        const td = tokenStore.get();
        if (!td || !td.clientId || !td.clientSecret || !td.refreshToken) return;

        const expiresAt = td.tokenExpiresAt ?? 0;
        // Проактивный: если до истечения < 2 часа
        if (Date.now() + ENV.REFRESH_BUFFER_MS < expiresAt) return;

        try {
          const locked = await tokenStore.acquireLock();
          if (!locked) return;

          try {
            // Перечитать — мог обновить другой процесс
            const fresh = tokenStore.get();
            if (fresh && Date.now() + ENV.REFRESH_BUFFER_MS < (fresh.tokenExpiresAt ?? 0)) {
              client.updateAccessToken(fresh.accessToken);
              return;
            }

            const result = await refreshOAuthToken(
              td.subdomain,
              td.clientId,
              td.clientSecret,
              td.refreshToken,
              api.logger,
            );
            client.updateAccessToken(result.access_token);
            await tokenStore.updateTokens(
              result.access_token,
              result.refresh_token,
              result.expires_in,
            );
          } finally {
            await tokenStore.releaseLock();
          }
        } catch (err) {
          api.logger.error(`OAuth refresh error: ${(err as Error).message}`);
          await tokenStore.updateStatus('disconnected');
        }
      };

      // Принудительный refresh раз в 7 дней (гарантия что refresh_token не протухнет за 3 месяца)
      const forceRefresh = async () => {
        const td = tokenStore.get();
        if (!td || !td.clientId || !td.clientSecret || !td.refreshToken) return;

        try {
          const locked = await tokenStore.acquireLock();
          if (!locked) return;

          try {
            const result = await refreshOAuthToken(
              td.subdomain,
              td.clientId,
              td.clientSecret,
              td.refreshToken,
              api.logger,
            );
            client.updateAccessToken(result.access_token);
            await tokenStore.updateTokens(
              result.access_token,
              result.refresh_token,
              result.expires_in,
            );
            api.logger.info('Принудительный refresh токенов выполнен');
          } finally {
            await tokenStore.releaseLock();
          }
        } catch (err) {
          api.logger.error(`Force refresh error: ${(err as Error).message}`);
          await tokenStore.updateStatus('disconnected');
        }
      };

      await doRefresh();
      refreshTimer = setInterval(doRefresh, intervalMs);
      weeklyRefreshTimer = setInterval(forceRefresh, 7 * 24 * 60 * 60 * 1000);

      api.logger.info('AmoCRM auth сервис запущен');
    },
    stop: async () => {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      if (weeklyRefreshTimer) {
        clearInterval(weeklyRefreshTimer);
        weeklyRefreshTimer = null;
      }
      api.logger.info('AmoCRM auth сервис остановлен');
    },
  });

  // ══════════════════════════════════════
  //  TOOLS: Контакты
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_create_contact',
    name: 'amocrm_create_contact',
    description: 'Создать нового клиента в AmoCRM. Можно передать phone, email через custom_fields.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя контакта (обязательно)' },
        phone: { type: 'string', description: 'Телефон' },
        email: { type: 'string', description: 'Email' },
        company: { type: 'string', description: 'Название компании' },
        custom_fields: {
          type: 'object',
          description: 'Кастомные поля: { "имя_поля": значение }',
        },
      },
      required: ['name'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const body: Record<string, unknown> = {
        name: params.name,
      };

      // Телефон и email — через custom_fields_values
      const cfValues: AmoCustomFieldValue[] = [];
      if (params.phone) {
        cfValues.push({
          field_id: 0, // будет заменён на field_code
          field_name: 'Телефон',
          values: [{ value: params.phone }],
        });
      }
      if (params.email) {
        cfValues.push({
          field_id: 0,
          field_name: 'Email',
          values: [{ value: params.email }],
        });
      }

      // Дополнительные кастомные поля
      if (params.custom_fields) {
        const mapped = mapCustomFields(
          'contacts',
          params.custom_fields as Record<string, unknown>,
          api.logger,
        );
        cfValues.push(...mapped);
      }

      if (cfValues.length > 0) {
        // Фильтруем поля с field_id=0 (телефон/email) — используем field_code
        const finalFields: AmoCustomFieldValue[] = [];
        for (const cf of cfValues) {
          if (cf.field_name === 'Телефон' && cf.field_id === 0) {
            finalFields.push({ field_code: 'PHONE', values: cf.values } as unknown as AmoCustomFieldValue);
          } else if (cf.field_name === 'Email' && cf.field_id === 0) {
            finalFields.push({ field_code: 'EMAIL', values: cf.values } as unknown as AmoCustomFieldValue);
          } else {
            finalFields.push(cf);
          }
        }
        body.custom_fields_values = finalFields;
      }

      const res = await client.post<{ _embedded: { contacts: AmoContact[] } }>(
        '/api/v4/contacts',
        [body],
      );
      if (!res?._embedded?.contacts?.[0]) return { error: 'Не удалось создать контакт' };

      const contact = res._embedded.contacts[0];
      return {
        id: contact.id,
        name: contact.name,
        url: `https://${subdomain || tokenStore.get()?.subdomain}.kommo.com/contacts/detail/${contact.id}`,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_get_contact',
    name: 'amocrm_get_contact',
    description: 'Получить контакт по ID со связанными сделками и компаниями.',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'number', description: 'ID контакта' },
      },
      required: ['contact_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const res = await client.get<AmoContact>(
        `/api/v4/contacts/${params.contact_id}?with=leads,companies`,
      );
      if (!res) return { error: 'Контакт не найден' };

      const { phone, email } = extractContactInfo(res.custom_fields_values);

      return {
        id: res.id,
        name: res.name,
        phone,
        email,
        leads_ids: res._embedded?.leads?.map((l) => l.id) ?? [],
        companies_ids: res._embedded?.companies?.map((c) => c.id) ?? [],
        custom_fields: res.custom_fields_values,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_search_contacts',
    name: 'amocrm_search_contacts',
    description: 'Найти контакты по строке поиска (имя, телефон, email). До 250 записей за раз.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Строка поиска (имя, телефон, email)' },
        phone: { type: 'string', description: 'Фильтр по телефону' },
        email: { type: 'string', description: 'Фильтр по email' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50, max 250)' },
        page: { type: 'number', description: 'Номер страницы (с 1)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const qs: string[] = [];
      if (params.query) qs.push(`query=${encodeURIComponent(params.query as string)}`);
      if (params.limit) qs.push(`limit=${params.limit}`);
      if (params.page) qs.push(`page=${params.page}`);

      const qsStr = qs.length ? `?${qs.join('&')}` : '';
      const res = await client.get<{ _embedded: { contacts: AmoContact[] } }>(
        `/api/v4/contacts${qsStr}`,
      );

      // 204 = пустой результат
      if (!res) return { count: 0, contacts: [] };

      const contacts = res._embedded?.contacts ?? [];
      return {
        count: contacts.length,
        contacts: contacts.map((c) => {
          const { phone, email } = extractContactInfo(c.custom_fields_values);
          return { id: c.id, name: c.name, phone, email };
        }),
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_update_contact',
    name: 'amocrm_update_contact',
    description:
      'Обновить данные контакта. Делает GET перед PATCH (нужен updated_at, иначе silent fail).',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'number', description: 'ID контакта (обязательно)' },
        name: { type: 'string', description: 'Новое имя' },
        phone: { type: 'string', description: 'Новый телефон' },
        email: { type: 'string', description: 'Новый email' },
        custom_fields: {
          type: 'object',
          description: 'Кастомные поля: { "имя_поля": значение }',
        },
      },
      required: ['contact_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      // 1. GET для получения updated_at (обязательно — иначе silent fail)
      const current = await client.get<AmoContact>(
        `/api/v4/contacts/${params.contact_id}`,
      );
      if (!current) return { error: 'Контакт не найден' };

      const body: Record<string, unknown> = {
        updated_at: current.updated_at,
      };

      if (params.name) body.name = params.name;

      // Телефон и email — через custom_fields_values
      const cfValues: AmoCustomFieldValue[] = [];
      if (params.phone) {
        cfValues.push({ field_code: 'PHONE', values: [{ value: params.phone }] } as unknown as AmoCustomFieldValue);
      }
      if (params.email) {
        cfValues.push({ field_code: 'EMAIL', values: [{ value: params.email }] } as unknown as AmoCustomFieldValue);
      }
      if (params.custom_fields) {
        const mapped = mapCustomFields(
          'contacts',
          params.custom_fields as Record<string, unknown>,
          api.logger,
        );
        cfValues.push(...mapped);
      }
      if (cfValues.length > 0) {
        body.custom_fields_values = cfValues;
      }

      // 2. PATCH
      await client.patch(
        `/api/v4/contacts/${params.contact_id}`,
        body,
      );

      return { success: true, id: params.contact_id };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Сделки
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_create_lead',
    name: 'amocrm_create_lead',
    description:
      'Создать новую сделку. Если передан contact_id — привязывает контакт отдельным запросом (link). Без pipeline_id сделка попадёт в первую воронку.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Название сделки (обязательно)' },
        price: { type: 'number', description: 'Бюджет' },
        contact_id: { type: 'number', description: 'ID контакта для привязки' },
        pipeline_id: { type: 'number', description: 'ID воронки' },
        status_id: { type: 'number', description: 'ID статуса (этапа)' },
        custom_fields: {
          type: 'object',
          description: 'Кастомные поля: { "имя_поля": значение }',
        },
      },
      required: ['name'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const body: Record<string, unknown> = {
        name: params.name,
      };
      if (params.price !== undefined) body.price = params.price;
      if (params.pipeline_id) body.pipeline_id = params.pipeline_id;
      if (params.status_id) body.status_id = params.status_id;

      if (params.custom_fields) {
        body.custom_fields_values = mapCustomFields(
          'leads',
          params.custom_fields as Record<string, unknown>,
          api.logger,
        );
      }

      // 1. POST — создание сделки
      const res = await client.post<{ _embedded: { leads: AmoLead[] } }>(
        '/api/v4/leads',
        [body],
      );
      if (!res?._embedded?.leads?.[0]) return { error: 'Не удалось создать сделку' };

      const lead = res._embedded.leads[0];

      // 2. POST link — привязка контакта (если передан contact_id)
      if (params.contact_id) {
        await client.post(
          `/api/v4/leads/${lead.id}/link`,
          [{ to_entity_id: params.contact_id, to_entity_type: 'contacts' }],
        );
      }

      const sd = subdomain || tokenStore.get()?.subdomain;
      return {
        id: lead.id,
        name: lead.name,
        url: `https://${sd}.kommo.com/leads/detail/${lead.id}`,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_get_lead',
    name: 'amocrm_get_lead',
    description: 'Получить сделку по ID со связанными контактами и компаниями.',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'ID сделки' },
      },
      required: ['lead_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const res = await client.get<AmoLead>(
        `/api/v4/leads/${params.lead_id}?with=contacts,companies`,
      );
      if (!res) return { error: 'Сделка не найдена' };

      return {
        id: res.id,
        name: res.name,
        price: res.price,
        status_id: res.status_id,
        pipeline_id: res.pipeline_id,
        contact_ids: res._embedded?.contacts?.map((c) => c.id) ?? [],
        custom_fields: res.custom_fields_values,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_search_leads',
    name: 'amocrm_search_leads',
    description: 'Найти сделки по фильтрам. До 250 записей за раз.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Строка поиска' },
        status_id: { type: 'number', description: 'ID статуса' },
        pipeline_id: { type: 'number', description: 'ID воронки' },
        responsible_user_id: { type: 'number', description: 'ID ответственного' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50, max 250)' },
        page: { type: 'number', description: 'Номер страницы (с 1)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const qs: string[] = [];
      if (params.query) qs.push(`query=${encodeURIComponent(params.query as string)}`);
      if (params.limit) qs.push(`limit=${params.limit}`);
      if (params.page) qs.push(`page=${params.page}`);
      if (params.pipeline_id && params.status_id) {
        qs.push(`filter[statuses][0][pipeline_id]=${params.pipeline_id}`);
        qs.push(`filter[statuses][0][status_id]=${params.status_id}`);
      } else if (params.pipeline_id) {
        qs.push(`filter[pipe]=${params.pipeline_id}`);
      }
      if (params.responsible_user_id) {
        qs.push(`filter[responsible_user_id]=${params.responsible_user_id}`);
      }

      const qsStr = qs.length ? `?${qs.join('&')}` : '';
      const res = await client.get<{ _embedded: { leads: AmoLead[] } }>(
        `/api/v4/leads${qsStr}`,
      );

      if (!res) return { count: 0, leads: [] };

      const leads = res._embedded?.leads ?? [];
      return {
        count: leads.length,
        leads: leads.map((l) => ({
          id: l.id,
          name: l.name,
          price: l.price,
          status_id: l.status_id,
          pipeline_id: l.pipeline_id,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_update_lead',
    name: 'amocrm_update_lead',
    description:
      'Обновить сделку. Делает GET перед PATCH (нужен updated_at). При перемещении между воронками передавайте И pipeline_id И status_id.',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'ID сделки (обязательно)' },
        name: { type: 'string', description: 'Новое название' },
        price: { type: 'number', description: 'Новый бюджет' },
        status_id: { type: 'number', description: 'ID статуса (этапа)' },
        pipeline_id: { type: 'number', description: 'ID воронки' },
        custom_fields: {
          type: 'object',
          description: 'Кастомные поля: { "имя_поля": значение }',
        },
      },
      required: ['lead_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      // 1. GET для updated_at
      const current = await client.get<AmoLead>(
        `/api/v4/leads/${params.lead_id}`,
      );
      if (!current) return { error: 'Сделка не найдена' };

      const body: Record<string, unknown> = {
        updated_at: current.updated_at,
      };

      if (params.name) body.name = params.name;
      if (params.price !== undefined) body.price = params.price;
      if (params.status_id) body.status_id = params.status_id;
      if (params.pipeline_id) body.pipeline_id = params.pipeline_id;

      if (params.custom_fields) {
        body.custom_fields_values = mapCustomFields(
          'leads',
          params.custom_fields as Record<string, unknown>,
          api.logger,
        );
      }

      // 2. PATCH
      await client.patch(
        `/api/v4/leads/${params.lead_id}`,
        body,
      );

      return { success: true, id: params.lead_id };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Задачи
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_create_task',
    name: 'amocrm_create_task',
    description:
      'Создать задачу. task_type_id: 1=звонок, 2=встреча, 3=письмо. complete_till — дедлайн (unix timestamp в секундах).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст задачи (обязательно)' },
        entity_id: { type: 'number', description: 'ID привязанной сущности' },
        entity_type: { type: 'string', description: 'Тип сущности: leads или contacts' },
        complete_till: { type: 'number', description: 'Дедлайн (unix timestamp в секундах)' },
        task_type_id: { type: 'number', description: '1=звонок, 2=встреча, 3=письмо' },
        responsible_user_id: { type: 'number', description: 'ID ответственного' },
      },
      required: ['text'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const body: Record<string, unknown> = {
        text: params.text,
      };
      if (params.entity_id) body.entity_id = params.entity_id;
      if (params.entity_type) body.entity_type = params.entity_type;
      if (params.complete_till) body.complete_till = params.complete_till;
      if (params.task_type_id) body.task_type_id = params.task_type_id;
      if (params.responsible_user_id) body.responsible_user_id = params.responsible_user_id;

      const res = await client.post<{ _embedded: { tasks: AmoTask[] } }>(
        '/api/v4/tasks',
        [body],
      );
      if (!res?._embedded?.tasks?.[0]) return { error: 'Не удалось создать задачу' };

      const task = res._embedded.tasks[0];
      return {
        id: task.id,
        text: task.text,
        complete_till: task.complete_till,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_get_task',
    name: 'amocrm_get_task',
    description: 'Получить задачу по ID.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const res = await client.get<AmoTask>(
        `/api/v4/tasks/${params.task_id}`,
      );
      if (!res) return { error: 'Задача не найдена' };

      return {
        id: res.id,
        text: res.text,
        complete_till: res.complete_till,
        is_completed: res.is_completed,
        entity_id: res.entity_id,
        entity_type: res.entity_type,
        responsible_user_id: res.responsible_user_id,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_list_tasks',
    name: 'amocrm_list_tasks',
    description: 'Список задач с фильтрами.',
    parameters: {
      type: 'object',
      properties: {
        entity_id: { type: 'number', description: 'ID привязанной сущности' },
        entity_type: { type: 'string', description: 'Тип сущности: leads или contacts' },
        responsible_user_id: { type: 'number', description: 'ID ответственного' },
        is_completed: { type: 'boolean', description: 'Фильтр по завершённости' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50, max 250)' },
        page: { type: 'number', description: 'Номер страницы (с 1)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const qs: string[] = [];
      if (params.entity_id) qs.push(`filter[entity_id]=${params.entity_id}`);
      if (params.entity_type) qs.push(`filter[entity_type]=${params.entity_type}`);
      if (params.responsible_user_id) qs.push(`filter[responsible_user_id]=${params.responsible_user_id}`);
      if (params.is_completed !== undefined) qs.push(`filter[is_completed]=${params.is_completed ? 1 : 0}`);
      if (params.limit) qs.push(`limit=${params.limit}`);
      if (params.page) qs.push(`page=${params.page}`);

      const qsStr = qs.length ? `?${qs.join('&')}` : '';
      const res = await client.get<{ _embedded: { tasks: AmoTask[] } }>(
        `/api/v4/tasks${qsStr}`,
      );

      if (!res) return { count: 0, tasks: [] };

      const tasks = res._embedded?.tasks ?? [];
      return {
        count: tasks.length,
        tasks: tasks.map((t) => ({
          id: t.id,
          text: t.text,
          complete_till: t.complete_till,
          is_completed: t.is_completed,
          entity_id: t.entity_id,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_update_task',
    name: 'amocrm_update_task',
    description: 'Обновить задачу. Делает GET перед PATCH (нужен updated_at).',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи (обязательно)' },
        text: { type: 'string', description: 'Новый текст' },
        complete_till: { type: 'number', description: 'Новый дедлайн (unix timestamp)' },
        task_type_id: { type: 'number', description: '1=звонок, 2=встреча, 3=письмо' },
        responsible_user_id: { type: 'number', description: 'ID ответственного' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      // 1. GET для updated_at
      const current = await client.get<AmoTask>(
        `/api/v4/tasks/${params.task_id}`,
      );
      if (!current) return { error: 'Задача не найдена' };

      const body: Record<string, unknown> = {
        updated_at: current.updated_at,
      };
      if (params.text) body.text = params.text;
      if (params.complete_till) body.complete_till = params.complete_till;
      if (params.task_type_id) body.task_type_id = params.task_type_id;
      if (params.responsible_user_id) body.responsible_user_id = params.responsible_user_id;

      // 2. PATCH
      await client.patch(
        `/api/v4/tasks/${params.task_id}`,
        body,
      );

      return { success: true, id: params.task_id };
    }),
  });

  api.registerTool({
    id: 'amocrm_complete_task',
    name: 'amocrm_complete_task',
    description: 'Завершить задачу. Делает GET перед PATCH (нужен updated_at).',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи (обязательно)' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      // 1. GET для updated_at
      const current = await client.get<AmoTask>(
        `/api/v4/tasks/${params.task_id}`,
      );
      if (!current) return { error: 'Задача не найдена' };

      // 2. PATCH is_completed: true
      await client.patch(
        `/api/v4/tasks/${params.task_id}`,
        {
          updated_at: current.updated_at,
          is_completed: true,
        },
      );

      return { success: true, id: params.task_id };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Заметки
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_add_note',
    name: 'amocrm_add_note',
    description: 'Добавить текстовую заметку к контакту или сделке.',
    parameters: {
      type: 'object',
      properties: {
        entity_type: { type: 'string', description: 'Тип сущности: contacts или leads (обязательно)' },
        entity_id: { type: 'number', description: 'ID сущности (обязательно)' },
        text: { type: 'string', description: 'Текст заметки (обязательно)' },
      },
      required: ['entity_type', 'entity_id', 'text'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const res = await client.post<{ _embedded: { notes: AmoNote[] } }>(
        `/api/v4/${params.entity_type}/${params.entity_id}/notes`,
        [{
          note_type: 'common',
          params: { text: params.text },
        }],
      );
      if (!res?._embedded?.notes?.[0]) return { error: 'Не удалось добавить заметку' };

      const note = res._embedded.notes[0];
      return {
        id: note.id,
        note_type: note.note_type,
        text: params.text,
      };
    }),
  });

  api.registerTool({
    id: 'amocrm_list_notes',
    name: 'amocrm_list_notes',
    description: 'Список заметок сущности (контакта или сделки).',
    parameters: {
      type: 'object',
      properties: {
        entity_type: { type: 'string', description: 'Тип сущности: contacts или leads (обязательно)' },
        entity_id: { type: 'number', description: 'ID сущности (обязательно)' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50, max 250)' },
      },
      required: ['entity_type', 'entity_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const limit = params.limit ?? 50;
      const res = await client.get<{ _embedded: { notes: AmoNote[] } }>(
        `/api/v4/${params.entity_type}/${params.entity_id}/notes?limit=${limit}`,
      );

      if (!res) return { count: 0, notes: [] };

      const notes = res._embedded?.notes ?? [];
      return {
        count: notes.length,
        notes: notes.map((n) => ({
          id: n.id,
          note_type: n.note_type,
          text: n.params?.text,
          created_at: n.created_at,
        })),
      };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Сообщения (Chats API)
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_send_message',
    name: 'amocrm_send_message',
    description:
      'Отправить сообщение клиенту через мессенджер (Chats API). Требует настроенного канала (chat_channel_id, chat_channel_secret).',
    parameters: {
      type: 'object',
      properties: {
        scope_id: { type: 'string', description: 'Scope ID канала' },
        conversation_id: { type: 'string', description: 'ID диалога с клиентом' },
        text: { type: 'string', description: 'Текст сообщения (обязательно)' },
      },
      required: ['scope_id', 'conversation_id', 'text'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      if (!chatsClient.isConfigured) {
        return { error: 'Chats API не настроен. Укажите chatChannelId и chatChannelSecret в конфиге.' };
      }

      const result = await chatsClient.sendMessage(
        params.scope_id as string,
        params.conversation_id as string,
        params.text as string,
      );

      return result;
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Воронки
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_get_pipelines',
    name: 'amocrm_get_pipelines',
    description:
      'Получить список воронок и их статусов. Системные статусы: 142=успешно реализовано, 143=закрыто.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    execute: safe(async () => {
      ensureConnected();

      const res = await client.get<{ _embedded: { pipelines: AmoPipeline[] } }>(
        '/api/v4/leads/pipelines',
      );
      if (!res) return { error: 'Не удалось получить воронки' };

      const pipelines = res._embedded?.pipelines ?? [];
      return {
        pipelines: pipelines.map((p) => ({
          id: p.id,
          name: p.name,
          is_main: p.is_main,
          statuses: (p._embedded?.statuses ?? []).map((s) => ({
            id: s.id,
            name: s.name,
            color: s.color,
            sort: s.sort,
          })),
        })),
      };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Кастомные поля
  // ══════════════════════════════════════

  api.registerTool({
    id: 'amocrm_get_custom_fields',
    name: 'amocrm_get_custom_fields',
    description:
      'Получить список кастомных полей сущности. Результат кэшируется на 24 часа. 22+ типов: text, numeric, select, multiselect, date, checkbox, url...',
    parameters: {
      type: 'object',
      properties: {
        entity_type: {
          type: 'string',
          description: 'Тип сущности: contacts, leads или companies (обязательно)',
        },
      },
      required: ['entity_type'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      const entityType = params.entity_type as string;

      // Проверяем кэш
      const cached = getCachedFields(entityType);
      if (cached) {
        return { fields: cached, cached: true };
      }

      const res = await client.get<{ _embedded: { custom_fields: AmoCustomField[] } }>(
        `/api/v4/${entityType}/custom_fields`,
      );
      if (!res) return { fields: [], cached: false };

      const fields = res._embedded?.custom_fields ?? [];

      // Кэшируем
      setCachedFields(entityType, fields);

      return {
        fields: fields.map((f) => ({
          id: f.id,
          name: f.name,
          type: f.type,
          enums: f.enums?.map((e) => ({ id: e.id, value: e.value })),
        })),
        cached: false,
      };
    }),
  });

  // ══════════════════════════════════════
  //  COMMAND: /crm
  // ══════════════════════════════════════

  api.registerCommand({
    id: 'crm',
    name: 'crm',
    description: 'Статус подключения AmoCRM, информация об аккаунте',
    execute: async (args) => {
      const tokenData = tokenStore.get();

      if (args.trim() === 'disconnect') {
        await tokenStore.updateStatus('disconnected');
        return 'AmoCRM отключён.';
      }

      if (!tokenData || tokenData.status === 'disconnected') {
        return [
          'AmoCRM: не подключён',
          '',
          'Для подключения настройте subdomain, accessToken и refreshToken в конфиге плагина.',
        ].join('\n');
      }

      const healthy = await client.healthCheck();
      const sd = tokenData.subdomain;
      const expiresAt = tokenData.tokenExpiresAt
        ? new Date(tokenData.tokenExpiresAt).toISOString()
        : 'не указано';

      return [
        `AmoCRM: ${healthy ? 'подключён' : 'ошибка подключения'}`,
        `Аккаунт: ${sd}.kommo.com`,
        `Подключён: ${tokenData.connectedAt}`,
        `Токен истекает: ${expiresAt}`,
        `Статус: ${tokenData.status}`,
        `Chats API: ${chatsClient.isConfigured ? 'настроен' : 'не настроен'}`,
      ].join('\n');
    },
  });

  api.logger.info('Плагин openclaw-amocrm инициализирован');
}
