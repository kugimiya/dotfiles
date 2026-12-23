# obscura-web — web_fetch и web_search для pi

Экстеншн для [pi](https://github.com/badlogic/pi-mono) (coding agent harness),
добавляющий агенту два инструмента работы с интернетом:

| Инструмент | Что делает |
|---|---|
| `web_fetch` | Загружает конкретный URL через локальный браузер-демон Obscura и возвращает страницу как markdown (по умолчанию), text или html |
| `web_search` | Ищет в **Google и DuckDuckGo параллельно** через настоящий интерфейс обоих поисковиков и возвращает перемешанные по ранжиру результаты |

Ключевая особенность: запросы уходят **как из настоящего Firefox пользователя** —
с куками вашего Firefox-профиля, с User-Agent реальной версии Firefox, с
`Referer: https://www.google.com/` (как будто вы пришли из поисковой выдачи)
и в stealth-режиме демона. Это сильно снижает вероятность bot-check'ов
по сравнению с наивными HTTP-клиентами.

## Архитектура

```
pi (агент)
  │  вызов web_fetch / web_search
  ▼
obscura-web (этот экстеншн, TypeScript)
  │  puppeteer-core → Chrome DevTools Protocol (ws://127.0.0.1:9222)
  ▼
obscura serve (headless browser daemon, Rust)
  │  systemd user service: obscura.service
  ▼
интернет
```

Зависимости на машине:

- **pi** — harness, загружающий экстеншн из `~/.pi/agent/extensions/`
- **[obscura](https://github.com/h4ckf0r0day/obscura)** — headless-браузер
  для AI-агентов (CDP-сервер, stealth-режим, ~30 MB RAM); бинарь в `~/.local/bin/obscura`
- **`obscura.service`** — systemd user-юнит (лежит в dotfiles:
  `home/.config/systemd/user/obscura.service`), запускает
  `obscura serve --stealth` на `127.0.0.1:9222`
- **`~/.local/share/obscura/`** (тоже в dotfiles:
  `home/.local/share/obscura/`):
  - `start-obscura.sh` — обёртка запуска демона (читает `obscura.env`)
  - `sync-firefox-cookies.py` — синхронизирует куки
    из активного профиля Firefox (профиль находится автопоиском: `profiles.ini`
    в `~/.mozilla/firefox`, `~/.config/mozilla/firefox`, snap/flatpak-рутах;
    unusual-расположение — override через `--cookies-sqlite`)
- **`~/.config/obscura/obscura.env`** — UA Firefox, таймзона, опциональный прокси
  (читается юнитом через `EnvironmentFile`; **не коммитится**, contains UA)

## Установка

На новой машине (при условии, что dotfiles репо уже склонирован и
`install.sh` отработал):

1. Установить obscura в `~/.local/bin/obscura`
2. Клонировать dotfiles и отработать `install.sh` — скрипты
   `start-obscura.sh` и `sync-firefox-cookies.py` окажутся на месте
   через симлинки. Вручную осталось создать только `~/.config/obscura/obscura.env`
   (machine-specific, вне репо): `OBSCURA_FIREFOX_UA` (генерится:
   `sync-firefox-cookies.py --print-ua`), `OBSCURA_TIMEZONE`, опционально
   `OBSCURA_PROXY`; chmod 600
3. Включить сервис:

```bash
systemctl --user daemon-reload
systemctl --user enable --now obscura.service
```

4. Установить зависимости экстеншна:

```bash
cd ~/.pi/agent/extensions/obscura-web
npm install        # ставит puppeteer-core в node_modules
```

`node_modules` в git не коммитится (см. `.gitignore` в корне dotfiles-репо).

Проверка:

```bash
systemctl --user status obscura.service
curl -s http://127.0.0.1:9222/json/version   # должен ответить JSON
```

Затем запустить `pi` — экстеншн подхватится автоматически
(авто-обнаружение: `~/.pi/agent/extensions/obscura-web/index.ts`),
и попросить агента: «зайди на https://example.com и скажи, что там» 
или «найди в интернете ...».

## Как использовать

Просто в разговоре с агентом — инструменты вызываются моделью сама:

- **«почитай страницу ...»** → `web_fetch` (url, опционально `format: markdown|text|html`,
  `timeoutMs` до 120000, дефолт 30000)
- **«поищи в интернете ...»** → `web_search` (query, `num_results` 1–50, дефолт 10)

В TUI вызовы отображаются как `web_fetch <url>` / `web_search "<query>"`
со статусом (in-progress: «Syncing Firefox cookies...», «Searching Google...»,
результат: заголовок страницы или «N results»).

## Как это работает внутри

### Общий pipeline (оба инструмента)

1. **Синхронизация куков** — запускается `sync-firefox-cookies.py --print-cookies`:
   скрипт находит активный профиль Firefox (profiles.ini в `~/.mozilla/firefox`,
   `~/.config/mozilla/firefox`, snap/flatpak-рутах), делает hot-snapshot
   `cookies.sqlite` (живая база заблокирована Firefox в WAL-режиме), берёт
   неистёкшие куки дефолтного контейнера и печатает JSON-массив.
   Синхронизация best-effort: при ошибке запрос всё равно выполняется,
   но с предупреждением в выдаче.
2. **Подключение кдемону** — `puppeteer-core.connect()` к
   `ws://127.0.0.1:9222` (или `$OBSCURA_CDP_ENDPOINT`). Если демон лежит,
   экстеншн один раз делает `systemctl --user start obscura.service`
   и до 30 секунд поллит подключение.
3. **Инъекция куков** — через CDP `Network.setCookies` в новую страницу.
   При отказе батча куки ставятся по одной, чтобы одна «плохая» кука
   не заблокировала весь jar. Host-only куки сохраняют точный host
   (через поле `url`, без leading-dot domain).
4. **Truncation (обрезка)** — результат обрезается встроенными лимитами pi
   (`DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES`); полный текст уходит
   во временный файл, путь к нему возвращается модели.

### web_fetch

- Открывает страницу с перехватом запросов (`Fetch`-interception):
  для document-запросов подставляется `Referer: https://www.google.com/`.
  Это нужно, потому что obscura не прокидывает ни `goto`-опцию referer,
  ни `Network.setExtraHTTPHeaders` для главного документа — а заголовок
  на wire именно через interception доходит (проверено echo-сервисом).
- Извлечение контента: сначала пробует CDP-метод `LP.getMarkdown`
  (родной markdown-экстрактор obscura), при неудаче падает обратно
  на `document.body.innerText`.
- В выдачу включается заголовок: final URL, title, HTTP-статус,
  сколько куков инжектнуто, предупреждения если куки не синхронизировались.

### web_search

- Открывает **обе** страницы (google.com и duckduckgo.com) в параллельно,
  находит поисковое поле (несколько кандидатов-селекторов под смену вёрстки),
  **печатает запрос по буквам** (`keyboard.type`, delay 35ms) и жмёт Enter —
  т.е. ведёт себя как человек, а не дергает API.
- Обе страницы опрашиваются параллельно (`Promise.all`); результат
  каждого движка — до 20 секунд с одним ретраем (движки иногда рендерят
  пустую выдачу при быстрых повторных запросах).
- **Bot-check детектится** (URL `/sorry/`, тексты «unusual traffic»,
  «anomaly», captcha): если один движок забанен, результаты второго
  отдаются как есть, с пометкой в выдаче.
- Парсинг: Google — заголовки `#rso h3` с нормализацией ссылок
  (`/url?q=` → целевой URL; современные `/goto?url=`-редиректоры
  разрешаются отдельно, sequential- fetch'ами с `redirect: manual`,
  т.к. параллельные /goto-хиты Google троттлит); DuckDuckGo —
  `data-testid="result"` блоки с декодом `/l/`-редиректов через `uddg`.
- Результаты **чередуются строго по ранжиру** (1-й Google, 1-й DDG,
  2-й Google, ...), каждый помечен `[Google]`/`[DuckDuckGo]`.
  Один и тот же сайт в обоих движках сохраняется дважды —
  это сигнал «оба движка сошлись на этом».
- Если результатов ноль — возвращается `isError: true` с diagnose'ом
  по каждому движку, чтобы модель могла ретраить или упростить запрос.

## Файлы

```
obscura-web/
├── index.ts          # весь экстеншн: два pi.registerTool() + логика
├── package.json      # deps: puppeteer-core
├── package-lock.json
├── node_modules/     # npm install (не в git)
└── README.md         # этот файл
```

## Troubleshooting

| Симптом | Что делать |
|---|---|
| `Obscura CDP server ... unavailable` | `systemctl --user restart obscura.service`, логи: `journalctl --user -u obscura.service` |
| `Firefox cookie sync failed` в выдаче | Скрипт ищет профиль в `~/.mozilla/firefox`, `~/.config/mozilla/firefox` и snap/flatpak-рутах через `profiles.ini`; если профиль в необычном месте — запустить скрипт с `--cookies-sqlite <путь>` или подправить `FIREFOX_ROOTS`. Без куков всё равно работает, но больше bot-check'ов |
| Google отдаёт bot-check | Нормально частично; DDG-результаты придут. Можно поменять UA в `obscura.env` (`sync-firefox-cookies.py --print-ua`) или повесить `OBSCURA_PROXY` |
| DuckDuckGo пустая выдача | Экстеншн ретраит сам; при частых проблемах — прокси в `obscura.env` |
| Изменилась вёрстка поисковика | Селекторы в `index.ts` (`findSearchBox`, `pollEngineResults`, `extract*Results`) — править под новый DOM |