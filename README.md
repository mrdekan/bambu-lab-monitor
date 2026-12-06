# Bambu Lab Monitor

Стежить за принтерами Bambu Lab (зараз A1, можна декілька) через хмарний MQTT Bambu Cloud і пише в Telegram, коли щось пішло не так.

Працює на **Cloudflare Workers (безкоштовний план)**: cron раз на хвилину, стан у D1.

## Що він помічає

| Ситуація | Що прийде |
|---|---|
| Друк на паузі (свідомо чи через помилку: закінчився філамент, засмічення тощо) | 🚨 тривога |
| Друк упав з помилкою (`FAILED`, `print_error`) | 🚨 тривога з кодом помилки |
| HMS-помилки (критичні / серйозні / звичайні; інформаційні ігноруються) | 🚨 тривога з кодами `XXXX_XXXX_XXXX_XXXX` |
| Друк «завис»: прогрес, шар і етап не змінюються `STUCK_AFTER_MINUTES` (30 хв) | 🚨 тривога |
| Принтер пропав зі зв'язку під час друку | 🚨 тривога |
| Від принтера взагалі немає даних годину (неправильний серійник?) | 🚨 тривога |
| Bambu Cloud не приймає токен (він живе ~3 місяці) | ⚠️ тривога з підказкою, як оновити |
| Друк почався / завершився / скасований | ℹ️ одне звичайне повідомлення |

### Як працюють тривоги

- Під кожною тривогою є кнопка **«👀 Я побачив»**.
- Не натиснули: тривога повторюється кожні `REMIND_EVERY_MINUTES` (5 хв), поки проблема не зникне. Кнопка лишається тільки на останньому повідомленні.
- Натиснули: нагадування зупиняються, поки проблему не вирішено. Якщо в цієї ж проблеми з'явилися **нові** коди помилок, тривога спрацює знову.
- Коли проблема зникла (два тіки поспіль без неї), прийде «✅ вирішено» відповіддю на останнє повідомлення.
- Поки немає зв'язку з Bambu Cloud, тривоги принтерів не закриваються: немає даних, щоб сказати, що все гаразд.

Команди бота: `/status` (стан принтерів і активні тривоги), `/id` (показує chat id).

## Як це влаштовано

```
Cron (щохвилини) ──► Worker ──TLS/MQTT──► us.mqtt.bambulab.com:8883
                       │                    device/<SN>/report   (стан)
                       │                    device/<SN>/request  (pushall)
                       ├──► D1 (стан принтерів, активні тривоги)
                       └──► Telegram Bot API
Telegram ──webhook──► Worker /telegram  (кнопка «Я побачив», /status)
```

- Кожен тік відкриває коротку MQTT-сесію (до `LISTEN_SECONDS`), збирає звіти й закриває з'єднання.
- A1/P1 надсилають лише змінені поля, тому монітор зберігає зведений стан і просить повний `pushall` не частіше ніж раз на `PUSHALL_EVERY_MINUTES` (5 хв). Часті `pushall` на цих моделях можуть гальмувати принтер.
- MQTT-клієнт власний і мінімальний (`src/mqtt.ts`), працює поверх `connect()` з `cloudflare:sockets`, без залежностей.

## Налаштування

Потрібні Node.js 20+ і акаунт Cloudflare.

```bash
npm install
npx wrangler login
```

**1. База D1**

```bash
npm run db:create          # скопіюйте database_id у wrangler.toml
npm run db:migrate
```

**2. Акаунт Bambu**

```bash
npm run login              # для акаунта на bambulab.cn: npm run login -- --region china
```

Скрипт попросить email, пароль і код з пошти (або 2FA), а потім покаже `BAMBU_USER_ID` і `PRINTERS` для `wrangler.toml` та запропонує одразу записати токен у секрет `BAMBU_TOKEN`. Він працює лише на вашому комп'ютері й нічого не зберігає.

Якщо вхід через скрипт не спрацював, візьміть токен з cookie `token` після входу на bambulab.com і виконайте `npm run login -- --token <TOKEN>`.

**3. Telegram** (бота зробимо окремо, тут лише що потрібно монітору)

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # будь-який довгий випадковий рядок
```

У `wrangler.toml` вкажіть `TELEGRAM_CHAT_ID` (його покаже бот на `/id` після кроку 5).

**4. Деплой**

```bash
npm run deploy
```

**5. Webhook для кнопки**

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d url="https://bambu-lab-monitor.<ваш-субдомен>.workers.dev/telegram" \
  -d secret_token="<TELEGRAM_WEBHOOK_SECRET>" \
  -d 'allowed_updates=["message","callback_query"]'
```

Worker приймає лише запити із правильним `X-Telegram-Bot-Api-Secret-Token`. Кнопки й `/status` працюють лише в чаті `TELEGRAM_CHAT_ID`.

## Параметри (`[vars]` у `wrangler.toml`)

| Змінна | За замовчуванням | Що це |
|---|---|---|
| `BAMBU_REGION` | `global` | `global` або `china` |
| `BAMBU_USER_ID` | | uid акаунта (з `npm run login`) |
| `PRINTERS` | | `SERIAL:Назва`, кілька через кому |
| `TELEGRAM_CHAT_ID` | | куди слати сповіщення |
| `TIMEZONE` | `Europe/Kyiv` | для часу в повідомленнях |
| `REMIND_EVERY_MINUTES` | `5` | як часто повторювати непобачену тривогу |
| `STUCK_AFTER_MINUTES` | `30` | скільки без прогресу вважати зависанням |
| `OFFLINE_AFTER_MINUTES` | `10` | скільки без даних під час друку вважати «зник» |
| `NEVER_SEEN_AFTER_MINUTES` | `60` | тривога, якщо від принтера взагалі немає даних |
| `MQTT_DOWN_ALERT_AFTER_FAILURES` | `5` | скільки невдалих підключень поспіль до тривоги |
| `PUSHALL_EVERY_MINUTES` | `5` | як часто просити повний стан |
| `LISTEN_SECONDS` | `15` | максимальна тривалість MQTT-сесії за тік |
| `NOTIFY_PRINT_EVENTS` | `true` | повідомлення про старт / кінець / скасування |

Секрети: `BAMBU_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`.

## Розробка

```bash
npm test             # тести з фейковим MQTT-брокером і фейковим Telegram
npm run typecheck
cp .dev.vars.example .dev.vars && npm run db:migrate:local
npm run dev          # потім: curl "http://localhost:8787/__scheduled"
```

## Обмеження, які варто знати

- **Токен Bambu живе близько 3 місяців.** Коли він протухне, прийде тривога; тоді треба знову запустити `npm run login`.
- На безкоштовному плані Workers ліміт CPU — 10 мс на виклик. Час очікування мережі в нього не входить, а розбір звітів займає частки мілісекунди, тож запасу вистачає. Якщо в логах з'являться `exceededCpu`, збільште `PUSHALL_EVERY_MINUTES`.
- Хмарний MQTT Bambu неофіційний і може змінитися. Якщо Bambu почне блокувати підключення з Cloudflare, ядро (`src/mqtt.ts`, `src/monitor.ts`) можна запустити на будь-якому Node-хостингу.
