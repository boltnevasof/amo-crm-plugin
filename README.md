# AmoCRM Plugin

Плагин для интеграции AI-агента с AmoCRM. Позволяет агенту работать с контактами, сделками, задачами и заметками в CRM через API.

## Возможности

- Управление контактами (создание, поиск, обновление)
- Работа со сделками и воронками
- Создание задач и заметок
- Отправка сообщений через Chats API
- Маппинг кастомных полей
- OAuth-авторизация с автоматическим обновлением токенов
- Шифрование токенов (AES-256-GCM)
- Rate limiting и retry-логика

## Стек

TypeScript, Node.js

## Установка

```bash
npm install
npm run build
```

## Настройка

Скопируйте `.env.example` в `.env` и заполните необходимые поля:

```bash
cp .env.example .env
```

Основные переменные:
- `AMOCRM_SUBDOMAIN` — поддомен аккаунта AmoCRM
- `AMOCRM_CLIENT_ID` / `AMOCRM_CLIENT_SECRET` — OAuth-приложение
- `AMOCRM_ACCESS_TOKEN` / `AMOCRM_REFRESH_TOKEN` — токены доступа
- `AMOCRM_ENCRYPTION_KEY` — ключ шифрования для хранения токенов
