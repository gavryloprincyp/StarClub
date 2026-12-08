# StarClub: п'ять сервісів Railway без міграції PostgreSQL

## Архітектура
- **web** (залишаємо старий сервіс і домен): Mini App, Telegram-бот, HTTP-проксі. `/api/admin/*` та HTML/CSS/JS адмінки йдуть до StarClubAdmin; інші `/api/*` і `/health` до Worker. Старі домен, URL 1С, `/admin`, `/admin-pc`, `/admin-desktop`, авторизація, токени і контракти збережені. Бот не відкриває базу.
- **StarClubAdmin**: незалежний сервер адмін-інтерфейсу, проксі API до Worker. Не має власної бази. Публічний домен не потрібен.
- **StarClubWorker**: єдиний власник SQLite/PG, усі наявні API, бонуси, 1С, фото, клієнти та scheduled cleanup. Немає polling бота. Публічний домен не потрібен. Це не асинхронна черга: 1С як раніше очікує запис та HTTP-відповідь. Прямий PostgreSQL та delta sync відкладено.
- **Postgres**: стара база і volume без змін.
- **StarClubBackup**: наявний cron/R2 без змін, той самий DATABASE_URL.

## До розгортання (обов'язково)
1. Зробіть повний актуальний бекап PostgreSQL/R2, перевірте відновлення в окремій тестовій базі. Зафіксуйте робочий коміт та зробіть приватну резервну копію Variables старого web. Не надсилайте секрети в чат. Не видаляйте стару БД, Volume, резервні копії або чергу непереданих чеків. Не запускайте `npm run migrate:postgres`, `npm run seed` або migration preparation.
2. Від стабільної main (до гілки postgres-migration) створіть нову гілку railway-split. Розпакуйте цей архів поверх неї, не видаляючи .git. Перегляньте git status/diff; локальні *.sqlite, data, .env, node_modules, ключі не комітити. Пуш тільки в railway-split. Root railway.json, npm start залишаються старим монолітом для відкату; Railway має обрати файли конфігурації окремих сервісів нижче. Якщо main автоматично деплоїть production, НЕ змінюйте її до перевірки.
3. За можливості розгорніть окреме тестове середовище з копією бази та окремим тестовим Telegram-ботом; RUN_BOT=false якщо немає тестового токена. Не підключайте staging до production DB чи production polling. Перевірте всі основні сценарії.

## Railway: налаштування
Усі три Node-сервіси: той самий репозиторій, гілка railway-split, Root Directory `/`. У Settings -> Config as Code / Railway Config File вкажіть відповідний **абсолютний шлях**. Dockerfile визначено в цих файлах, збирає Node 22 без локальної SQLite-бази і node_modules. Прибрати старі ручні overrides Start Command, Dockerfile path, Root Directory, якщо суперечать файлу. Перевірте у deployment details реальну команду запуску. Кожен сервіс — одна репліка; Worker тільки один і в одному регіоні; не вмикати Serverless/sleep для web або Worker. У файлах є watch patterns, щоб зміни UI не перезапускали Worker; shared файли можуть викликати кілька деплоїв. Для Worker використовується послідовна передача блокування, з короткою перервою API. Див. розділ «Оновлення Worker після виправлення handoff».

| Сервіс | Config file | Start command | Port | Healthcheck |
|---|---|---|---|---|
| web | /deploy/miniapp.railway.json | node src/gateway-start.js miniapp | зберегти існуючий (зазвичай 8080) | /__starclub_health |
| StarClubAdmin | /deploy/admin.railway.json | node src/gateway-start.js admin | 8080 | /__starclub_health |
| StarClubWorker | /deploy/worker.railway.json | node src/worker-start.js | 8080 | **Не задано в Railway**; `/health` залишається перевіркою готовності API |

### Variables
`web` (Mini App + бот): зберегти наявний BOT_TOKEN, NODE_OPTIONS, production-домен. RUN_BOT=true. Додати:
```
CORE_API_URL=http://${{StarClubWorker.RAILWAY_PRIVATE_DOMAIN}}:8080
ADMIN_INTERNAL_URL=http://${{StarClubAdmin.RAILWAY_PRIVATE_DOMAIN}}:8080
WEB_APP_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
NODE_OPTIONS=--dns-result-order=ipv4first --no-network-family-autoselection
```
Якщо NODE_OPTIONS містить інші потрібні параметри — зберегти їх. DEBUG за бажанням прибрати. Не потрібно DATABASE_URL у gateway, але до підтвердження роботи можна залишити стару змінну для відкату; gateway її не використовує. Не змінювати існуючий публічний URL (включно з доменом бота).

`StarClubAdmin`:
```
PORT=8080
CORE_API_URL=http://${{StarClubWorker.RAILWAY_PRIVATE_DOMAIN}}:8080
```
Жодних секретів, жодного DATABASE_URL, жодного BOT_TOKEN; не генерувати публічний домен. Відкривається через старий `/admin` або `/admin-desktop` на web.

`StarClubWorker`: скопіювати ВСІ наявні бізнес-Variables старого web (особливо BOT_TOKEN для Telegram initData, ONE_C_API_TOKEN, ADMIN_API_KEY, ADMIN_OWNER_LOGIN, ADMIN_OWNER_PASSWORD, DEFAULT_OWNER_LOGIN/PASSWORD якщо використовуються, списки Owner/Admin ID, ALLOW_DEV_LOGIN, REWARD_TECHNICAL_PRICE_CENTS, PG_POOL_MAX та інші наявні налаштування). Значення секретів повинні збігатися зі старими. Не копіювати локальний DATABASE_FILE, якщо він вказує на чужий диск/том; стандартний шлях /app/data/star-club.sqlite відновлюється з PG. Задайте:
```
PORT=8080
DATABASE_URL=${{Postgres.DATABASE_URL}}
RUN_BOT=false
STARCLUB_WORKER_ENABLED=false
RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60
RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0
```
STARCLUB_WORKER_ENABLED залишити false до зупинки старого моноліту. Для Worker не створювати окремий volume і не відкривати публічний домен. NODE_OPTIONS можна залишити як у web. Не вмикати STARCLUB_LOCAL_TEST у production. Worker має перевірку наявності існуючого знімка та PostgreSQL advisory session lock, а попередній захист checksum залишається. Якщо lock зайнятий, Worker чекає до 5 хвилин на його звільнення (за нормальної доступності PG), не відкриваючи знімок і не запускаючи API; якщо блокування не знято, завершиться з помилкою. Не вимикайте захист. Legacy моноліт не використовує новий session lock — тому зупинка старого процесу обов'язкова.

## Безпечне переключення production
1. Погасіть прострочену оплату Railway. Створіть нові StarClubAdmin та StarClubWorker з гілки railway-split. Налаштуйте їх конфігурації (Worker поки disabled, або без DATABASE_URL). Не підключайте новий Worker до запису, поки старий працює. Налаштуйте admin URL, дочекайтеся healthcheck StarClubAdmin. Його API запрацює після Worker.
2. Технічне вікно: призупинити синхронізацію товарів/фото та передачу чеків (зберегти чергу), попросити персонал не користуватися клієнтською/адмінською системою; перевірити автоматичне очищення клієнтів і за потреби вимкнути його в старій адмінці. Дочекатися завершення поточних запитів та збереження, створити фінальний бекап.
3. Зупинити лише старий активний deployment сервісу web (Deployments -> ... -> Remove); **не видаляти сам web-сервіс**, домен, Variables, Postgres, Volume або Backup. Дочекатися повного зупинення процесу. Перевірити відсутність активних старих backend/polling процесів. Не запускати старий моноліт паралельно з Worker.
4. У StarClubWorker встановити STARCLUB_WORKER_ENABLED=true та Deploy. Потрібні логи: `exclusive database session acquired; existing snapshot found`, `restored persistent state from PostgreSQL`, `native SQLite + PostgreSQL persistence ready`. Якщо не стартує — НЕ скидайте DB/lock і не запускайте seed. Перевірити стан, за потреби відкат.
5. У вже існуючому web вибрати гілку railway-split, config `/deploy/miniapp.railway.json`, потрібні variables та Deploy. Перевірити логи `miniapp gateway listening`, `Telegram identity confirmed; starting polling`. Переконатися, що `web` більше не має логів SQLite/PG і не запускає старий index.js. Admin також має тільки gateway, Worker не запускає polling.
6. Перевірити старий публічний домен `/health` (має повернути `service: star-club`), `/`, `/admin`, `/admin-desktop`, `/start`, реальну Telegram-авторизацію, баланс, історію чеків, адміністративні API. Порівняти кількості з даними до переключення, перевірити 1С на контрольному пакеті та контрольному чеку; тільки після цього відновити передачу. Нова повна синхронізація не обов'язкова, бо база залишилася та сама. Перевірити наступний бекап і логи R2.

## Подальші оновлення і відкат
- UI/бот можна оновлювати незалежно від Worker. Залежність від API зберігається: якщо Worker недоступний, API дасть 503; не дублювати запити, перевіряти ідемпотентність чеків. /__starclub_health означає живий gateway, /health перевіряє Worker; healthcheck gateway навмисно не означає готовність БД.
- Для оновлення Worker: див. розділ нижче. Перший перехід зі старого моноліту, який не використовує lock, усе одно потребує його повної зупинки. Не знімайте захисний lock, не запускайте додаткові репліки Worker.
- Відкат: призупинити 1С, дочекатися завершення записів, зробити бекап, **спочатку зупинити web gateway (щоб вимкнути його polling) і Worker (щоб він відпустив DB)**. Повернути web до стабільної main/старого commit і root `/railway.json`, старої команди `npm start`, оригінальних Variables, попереднього healthcheck. Після запуску monolith повинен завантажити поточний snapshot із тієї самої PG. Не імпортувати старий локальний SQLite або старий backup без окремого рішення; це може втратити нові дані. Зупинити Admin за потреби. Backup залишити.

## Перевірка
`npm run check` та `npm run test:split`. Локальні інтеграційні тести запускають окремі Worker, Admin, Mini App на тимчасовій SQLite-копії: 4 магазини, окремі ціни, штрихкоди, фото в байтах, клієнтська сесія, чек та захист від дублю, адмін API, відмова Admin без відмови клієнтського API, відновлення Worker і перевірка сесії/чека/фото, блокування production Worker без PostgreSQL. Наявний SQLite-файл в архіві не змінюється. Реальний PostgreSQL/Telegram/Railway, R2 і робоча 1С не тестувалися у цьому середовищі. Тестові дані не включені в архів. Немає обіцянки повної відсутності регресій; staging та контрольне production-переключення обов'язкові.

## Виняток: свідомо створена нова порожня PostgreSQL
Якщо власник свідомо замінив PostgreSQL на нову порожню базу, після перевірки DATABASE_URL і зупинки всіх старих writer-процесів встановіть у StarClubWorker `STARCLUB_WORKER_ENABLED=true` та `STARCLUB_ALLOW_EMPTY_DB_INIT=true`. Встановіть власні DEFAULT_OWNER_LOGIN і DEFAULT_OWNER_PASSWORD, ENABLE_DEMO_ACCOUNT=false. Worker дозволить початкове створення лише за відсутності таблиць застосунку та будь-яких рядків у службових таблицях знімка/метаданих. Наявний валідний знімок завжди завантажується, незалежно від дозволу. Якщо знімок відсутній, але є інші таблиці/дані, запуск блокується. Worker використовує новий тимчасовий локальний файл у /tmp, не імпортує файл з архіву або старого Volume. Наявний seed створює системні налаштування та стандартні шаблони, але не історію клієнтів чи чеків (якщо ENABLE_DEMO_ACCOUNT=false).
Після першого успішного запуску перевірте таблицю starclub_database_state (рядок id=1), потім зупиніть Worker і встановіть STARCLUB_ALLOW_EMPTY_DB_INIT=false перед наступним запуском. Перевірте лог відновлення та лише потім запускайте web gateway. StarClubBackup має використовувати DATABASE_URL нової бази; старий Volume не видаляйте до окремої перевірки. Не запускайте старий моноліт паралельно. Тест логіки guard: `node --test scripts/test-worker-bootstrap.mjs` (імітація відповідей SQL, не реальний PostgreSQL).


## Оновлення Worker після виправлення handoff (8 грудня 2026)

Причина: Railway не зупиняє старий контейнер до успішного deployment healthcheck нового, а новий не може відкрити SQLite-знімок без advisory lock старого контейнера. Рішення: прибрати deployment healthcheck тільки у Worker, зберігши реальну перевірку готовності `/health`. Новий процес чекає на звільнення тієї самої блокировки 78341103, старий завершує HTTP-запити і викликає closeDb() перед виходом; при завершенні PostgreSQL-сесії lock звільняється автоматично. Блокування і checksum-захист не послаблено. Якщо старий процес не зупинився або вказано спільну DB, новий процес не відкриває і не перезаписує базу. Під час переключення API може повертати 503; безперервної доступності при нинішній гібридній базі не обіцяємо.

### Обов'язково один раз у Railway staging (потім окремо production після тестів)
1. Зробити бекап, перевірити, що база й токени належать відповідному середовищу. Для production призупинити важкі 1С/фото-запити і передачу чеків зі збереженням черги до підтвердження готовності. Не видаляти Postgres або Volume.
2. У StarClubWorker → Settings → Deploy **очистити Healthcheck Path (видалити `/health` і залишити поле порожнім)**. У файлі deploy/worker.railway.json healthcheckPath також прибраний; його відсутність не скидає старі ручні налаштування, тому обов'язково перевірити фактичні Settings/Deployment Details. Для web і Admin нічого не міняти. Worker має запускатися через `node src/worker-start.js`, 1 репліка, Serverless вимкнено.
3. Variables Worker: залишити `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `STARCLUB_WORKER_ENABLED=true`, `STARCLUB_ALLOW_EMPTY_DB_INIT=false` для вже ініціалізованої бази, `RUN_BOT=false`, `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0`, `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60`. Решту змінних не перезаписувати. Задеплоїти новий код з відповідної гілки. Якщо UI застосовує зміни окремим деплоєм зі старим кодом, він може ще раз відмовитися через lock; тоді запустити саме останній коміт з виправленням. Якщо потрібно, один раз вручну зупинити старий Worker у staging.
4. Можливий лог `waiting for previous database writer to stop; no database opened yet`, потім `exclusive database session acquired; existing snapshot found`, `restored persistent state from PostgreSQL`, `native SQLite + PostgreSQL persistence ready`. Railway може показати Active до готовності API, тому перевірити фактичний HTTP 200 за публічним URL web + `/health`. Не відновлювати 1С до перевірки. Якщо з'являється `Timed out waiting` — перевірити інший активний Worker і DATABASE_URL, не знімати lock вручну.
5. У web встановити `WEB_APP_URL=https://<домен відповідного середовища>` (або Railway reference `https://${{RAILWAY_PUBLIC_DOMAIN}}`). Для локального запуску бота потрібна явна HTTPS-адреса через WEB_APP_URL або APP_URL. У staging та production використовувати різні BOT_TOKEN; у web і Worker одного середовища токен однаковий. Якщо токен був показаний на скриншоті, перевипустити його у BotFather. Ніколи не публікувати його. Відкрити Mini App новою командою /start, старі повідомлення не змінюються.
6. Перевірити авторизацію, товари/ціни/чеки, бонуси, адмінку й наявність старих даних. Повторити деплой Worker на staging і перевірити відновлення. Лише потім переносити код у railway-split і окремо повторювати налаштування production.

Локальні тести: `npm run check` і `node --test scripts/test-worker-bootstrap.mjs scripts/test-worker-handoff.mjs scripts/test-split.mjs`. Handoff перевірений через модель двох PG-сесій; реальний Railway/PostgreSQL не перевірено. Тест трьох сервісів використовує тимчасову SQLite-копію, синтетичні підписи Telegram (правильний токен приймається, неправильний відхиляється), 1С, чеки, фото, адмінку та перезапуск. Схема, механізм збереження, бонуси, API, 1С та R2 не змінені. Захист не гарантує збереження незавершеної операції при примусовому SIGKILL або відмові хостингу; для таких операцій потрібні повторна передача/перевірка та бекап.
