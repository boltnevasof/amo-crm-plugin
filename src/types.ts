// ── OpenClaw Plugin API ──

export interface ToolContext {
  chatId?: string;
  userId?: string;
}

export interface CommandContext {
  chatId?: string;
  userId?: string;
}

export interface ToolDefinition {
  id: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    callId: string,
    params: Record<string, unknown>,
    context?: ToolContext,
  ) => Promise<unknown>;
}

export interface CommandDefinition {
  id: string;
  name: string;
  description: string;
  execute: (args: string, context: CommandContext) => Promise<string>;
}

export interface ServiceDefinition {
  id: string;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  debug: (msg: string) => void;
}

export interface OpenClawPluginApi {
  registerTool: (tool: ToolDefinition) => void;
  registerCommand: (command: CommandDefinition) => void;
  registerService: (service: ServiceDefinition) => void;
  registerHook: (hook: Record<string, unknown>) => void;
  logger: Logger;
  config: Record<string, unknown>;
}

// ── AmoCRM Plugin Config ──

export interface AmoCrmConfig {
  subdomain: string;
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  chatChannelId: string;
  chatChannelSecret: string;
  dataDir: string;
  refreshIntervalHours: number;
}

// ── AmoCRM API Response ──

export interface AmoCrmResponse<T = unknown> {
  _embedded?: T;
  _links?: Record<string, { href: string }>;
  _page?: number;
  _page_count?: number;
}

// ── Token Storage ──

export interface TokenData {
  subdomain: string;
  clientId?: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  chatChannelId?: string;
  chatChannelSecret?: string;
  connectedAt: string;
  status: 'connected' | 'disconnected';
}

export interface OAuthTokenResponse {
  token_type: string;
  expires_in: number;
  access_token: string;
  refresh_token: string;
}

// ── Контакты ──

export interface AmoContact {
  id: number;
  name: string;
  first_name?: string;
  last_name?: string;
  responsible_user_id?: number;
  updated_at?: number;
  custom_fields_values?: AmoCustomFieldValue[];
  _embedded?: {
    leads?: { id: number }[];
    companies?: { id: number }[];
    tags?: { id: number; name: string }[];
  };
}

// ── Сделки ──

export interface AmoLead {
  id: number;
  name: string;
  price?: number;
  responsible_user_id?: number;
  status_id?: number;
  pipeline_id?: number;
  updated_at?: number;
  custom_fields_values?: AmoCustomFieldValue[];
  _embedded?: {
    contacts?: { id: number; is_main?: boolean }[];
    companies?: { id: number }[];
    tags?: { id: number; name: string }[];
  };
}

// ── Задачи ──

export interface AmoTask {
  id: number;
  text: string;
  entity_id?: number;
  entity_type?: string;
  complete_till: number;
  task_type_id?: number;
  responsible_user_id?: number;
  is_completed: boolean;
  updated_at?: number;
  result?: { text: string };
}

// ── Заметки ──

export interface AmoNote {
  id: number;
  note_type: string;
  params?: { text?: string };
  created_at?: number;
  updated_at?: number;
  responsible_user_id?: number;
}

// ── Воронки ──

export interface AmoPipeline {
  id: number;
  name: string;
  sort?: number;
  is_main?: boolean;
  _embedded?: {
    statuses?: AmoPipelineStatus[];
  };
}

export interface AmoPipelineStatus {
  id: number;
  name: string;
  sort?: number;
  color?: string;
  pipeline_id?: number;
}

// ── Кастомные поля ──

export interface AmoCustomField {
  id: number;
  name: string;
  type: string;
  enums?: AmoCustomFieldEnum[];
}

export interface AmoCustomFieldEnum {
  id: number;
  value: string;
  sort?: number;
}

export interface AmoCustomFieldValue {
  field_id: number;
  field_name?: string;
  field_type?: string;
  values: { value: unknown; enum_id?: number }[];
}

// ── Link (привязка сущностей) ──

export interface AmoLink {
  to_entity_id: number;
  to_entity_type: string;
  metadata?: Record<string, unknown>;
}

// ── Кэш полей ──

export interface FieldsCacheEntry {
  fields: AmoCustomField[];
  cachedAt: number;
}
