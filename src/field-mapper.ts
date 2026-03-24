import type { AmoCustomField, AmoCustomFieldValue, FieldsCacheEntry, Logger } from './types.js';

/**
 * Маппинг кастомных полей AmoCRM.
 *
 * Кастомные поля идентифицируются по числовому field_id.
 * Агент оперирует человеческими именами → field-mapper транслирует.
 *
 * Подводные камни:
 * - select/multiselect — нужен enum_id, не текст. Иначе AmoCRM создаст дубль варианта
 * - multiselect при обновлении — передавать ВСЕ значения (replace, не patch)
 * - Незаполненное поле — отсутствует в ответе (не null)
 * - checkbox — строка "true"/"false", не boolean
 * - date — unix timestamp
 */

// ── Кэш полей (24 часа) ──

const fieldsCache: Map<string, FieldsCacheEntry> = new Map();
const CACHE_TTL_MS = Number(process.env.AMOCRM_FIELDS_CACHE_TTL_MS ?? String(24 * 60 * 60 * 1000));

export function getCachedFields(entityType: string): AmoCustomField[] | null {
  const entry = fieldsCache.get(entityType);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) {
    fieldsCache.delete(entityType);
    return null;
  }
  return entry.fields;
}

export function setCachedFields(entityType: string, fields: AmoCustomField[]): void {
  fieldsCache.set(entityType, { fields, cachedAt: Date.now() });
}

export function clearFieldsCache(): void {
  fieldsCache.clear();
}

/**
 * Найти field_id по имени поля в кэше.
 */
export function findFieldByName(
  entityType: string,
  fieldName: string,
): AmoCustomField | undefined {
  const fields = getCachedFields(entityType);
  if (!fields) return undefined;
  return fields.find(
    (f) => f.name.toLowerCase() === fieldName.toLowerCase(),
  );
}

/**
 * Найти enum_id по текстовому значению в select/multiselect поле.
 */
export function findEnumId(field: AmoCustomField, value: string): number | undefined {
  if (!field.enums) return undefined;
  const found = field.enums.find(
    (e) => e.value.toLowerCase() === value.toLowerCase(),
  );
  return found?.id;
}

/**
 * Собирает кастомные поля из объекта { field_name: value } в формат AmoCRM API.
 *
 * Формат AmoCRM:
 * custom_fields_values: [
 *   { field_id: 123, values: [{ value: "..." }] },
 *   { field_id: 456, values: [{ value: "...", enum_id: 789 }] }
 * ]
 */
export function mapCustomFields(
  entityType: string,
  customFields: Record<string, unknown>,
  logger: Logger,
): AmoCustomFieldValue[] {
  const result: AmoCustomFieldValue[] = [];

  for (const [name, value] of Object.entries(customFields)) {
    // Если передан числовой field_id напрямую
    const numericId = Number(name);
    if (!isNaN(numericId)) {
      result.push({
        field_id: numericId,
        values: [{ value }],
      });
      logger.debug(`custom field by id: ${numericId} = ${JSON.stringify(value)}`);
      continue;
    }

    // Поиск по имени в кэше
    const field = findFieldByName(entityType, name);
    if (!field) {
      logger.warn(`custom field "${name}" не найден в кэше для ${entityType}. Пропускаем.`);
      continue;
    }

    // select/multiselect — нужен enum_id
    if ((field.type === 'select' || field.type === 'multiselect') && typeof value === 'string') {
      const enumId = findEnumId(field, value);
      if (enumId) {
        result.push({
          field_id: field.id,
          values: [{ value, enum_id: enumId }],
        });
      } else {
        logger.warn(`enum "${value}" не найден в поле "${name}" (id=${field.id})`);
        result.push({
          field_id: field.id,
          values: [{ value }],
        });
      }
    } else if (field.type === 'multiselect' && Array.isArray(value)) {
      // multiselect — передаём ВСЕ значения (replace)
      const values = (value as string[]).map((v) => {
        const enumId = findEnumId(field, v);
        return enumId ? { value: v, enum_id: enumId } : { value: v };
      });
      result.push({ field_id: field.id, values });
    } else if (field.type === 'checkbox') {
      // checkbox — строка "true"/"false"
      result.push({
        field_id: field.id,
        values: [{ value: String(value) }],
      });
    } else {
      result.push({
        field_id: field.id,
        values: [{ value }],
      });
    }

    logger.debug(`custom field: "${name}" (${field.id}) = ${JSON.stringify(value)}`);
  }

  return result;
}

/**
 * Извлечь телефон и email из custom_fields_values контакта.
 */
export function extractContactInfo(
  customFieldsValues?: AmoCustomFieldValue[],
): { phone?: string; email?: string } {
  if (!customFieldsValues) return {};

  let phone: string | undefined;
  let email: string | undefined;

  for (const field of customFieldsValues) {
    const fieldName = field.field_name?.toLowerCase();
    if (fieldName === 'телефон' || fieldName === 'phone') {
      phone = field.values?.[0]?.value as string | undefined;
    }
    if (fieldName === 'email' || fieldName === 'электронная почта') {
      email = field.values?.[0]?.value as string | undefined;
    }
  }

  return { phone, email };
}
