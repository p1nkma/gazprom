# Кейс №8 ОмГТУ · первый проход API

Локальный стенд на FastAPI, SQLite и файловом хранилище. Командный API ведёт проекты, чаты, файлы, версии и задания. Три коротких сценария первого прохода по-прежнему доступны напрямую. Их структурированный Intent имитирует ответ Qwen и позволяет проверить SVG независимо от модели.

[Контракт для фронтенда](contracts/README.md) содержит форматы, маршруты, правила и границы профиля.

Проектные материалы

- [Техническое задание](docs/ТЗ-кейс-8.md)
- [Сценарии и решения команды](docs/Кейс-8-перед-брейнштормом.md)
- [Харнесс аудита и генерации](docs/Харнесс-кейса-8.md)
- [Бюджет модели](docs/Бюджет-модели-кейс-8.md)
- [Прогон сложных схем и макет V2](docs/Проверка-сложных-схем.md)
- [Локальный запуск Beads](.beads/README.md)

## Запуск

Из корня репозитория с Python 3.11+:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

export CASE8_SLIDE_PATH='/path/to/case-08.jpeg'
.venv/bin/python -m uvicorn backend.api:create_app --factory --host 127.0.0.1 --port 8000
```

На Windows из PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn backend.api:create_app --factory --host 127.0.0.1 --port 8000
```

`CASE8_SLIDE_PATH` указывает на оригинал стр. 12 в JPEG. Если оригинал лежит в другом месте, укажите его путь. При запуске без файла в отчёте сохраняются название слайда, страница и пункт, а `source_ref.href` будет `null`.

Swagger доступен по адресу [127.0.0.1:8000/docs](http://127.0.0.1:8000/docs), машиночитаемая схема - по [127.0.0.1:8000/openapi.json](http://127.0.0.1:8000/openapi.json). По умолчанию данные пишутся в `.demo-data/`. Переменная `CASE8_DATA_DIR` переопределяет корень. Для демонстрации используйте loopback и синтетические данные.

Если фронтенд запущен отдельно, перед запуском API задайте `CASE8_CORS_ORIGINS`.
Укажите адреса фронтенда через запятую, включая схему и порт, без завершающего слеша.
Например, `CASE8_CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173`.
При пустом списке браузер может обращаться к API с того же адреса.

## Веб-интерфейс

[Запуск рабочего места инженера](frontend/README.md) с учебной базой или локальным аудитом PNG.

## Учебная база с готовыми отчётами

Архив [demo-workspace.zip](fixtures/demo-workspace.zip) содержит SQLite и файловые артефакты двух синтетических листов. На контрольном листе отчёт `pass`, на втором - `violations` по пропорции корпуса. Распакуйте архив в новый каталог и запустите стенд с этим каталогом:

```bash
unzip fixtures/demo-workspace.zip -d .demo-data/synthetic-example
CASE8_DATA_DIR=./.demo-data/synthetic-example CASE8_MODEL_PROVIDER=demo_parser \
  .venv/bin/python -m uvicorn backend.api:create_app --factory --host 127.0.0.1 --port 8000
```

Проект «Учебные мнемосхемы» доступен через `GET /api/v1/projects`. Сводка проверок и ограничения описаны в [протоколе готовности](docs/backend-readiness.md).

## Воспроизводимая проверка стенда

После установки основных зависимостей можно запустить проверку учебных SVG. Команда проверяет 12 контрольных и 12 изменённых схем, отдельно считает пропуски и ложные срабатывания по двум выборкам и возвращает ненулевой код, если фактические находки разошлись с разметкой. Разделение выполнено по семействам компоновок.

```text
python -m tools.audit_acceptance
python -m tools.audit_acceptance --output-dir demo-audit-results
```

Вторая команда создаёт новую папку, записывает в неё 24 SVG и JSON с разметкой, результатом по каждому файлу и временем прогона. Каталог доступен по `GET /api/v1/profiles/demo-1/catalog`. Прогон измеряет учебный профиль на синтетической выборке. Нормативные шифры и правила проверяются после получения стандарта заказчика.

Установите зависимости стенда и тестов в одно окружение.

```text
python -m pip install -r requirements-test.txt
python -m unittest discover -s tests -v
```

Тест повтора растрового аудита использует имитацию ответа провайдера. Для живой проверки Yandex AI Studio нужны настроенные `YANDEX_FOLDER_ID` и `YANDEX_API_KEY`.

## 1. Сгенерировать и проверить первый SVG

В другом терминале из корня репозитория, с установленными `curl` и `jq`:

```bash
set -e
api=http://127.0.0.1:8000/api/v1
host=http://127.0.0.1:8000
demo_dir=$(mktemp -d)

curl -fsS -H 'Content-Type: application/json' \
  --data-binary @fixtures/demo-1/intent-k101.json \
  "$api/generations" > "$demo_dir/generation.json"

jq '{version: .version.id, verdict: .report.verdict, coverage: .report.coverage}' \
  "$demo_dir/generation.json"
jq -e '.report.mode == "first_export" and .report.verdict == "pass"' \
  "$demo_dir/generation.json"

curl -fsS "$host$(jq -r '.version.source_artifact.href' "$demo_dir/generation.json")" \
  > "$demo_dir/first.svg"
curl -fsS "$host$(jq -r '.version.scene_artifact.href' "$demo_dir/generation.json")" \
  > "$demo_dir/scene.json"
curl -fsS "$api/reports/$(jq -r '.version.report_id' "$demo_dir/generation.json")" \
  > "$demo_dir/first-report.json"
```

Ожидается `pass` по шести проверкам. Аудитор повторно читает байты записанного SVG и сверяет их с Intent. SHA-256 этого файла виден и в версии, и в отчёте.

## 2. Проверить отдельный SVG с дефектом

```bash
curl -fsS -H 'Content-Type: image/svg+xml' \
  --data-binary @fixtures/demo-1/column-100x40.svg \
  "$api/audits/svg" > "$demo_dir/ratio-report.json"

jq '.report.findings[] | {status, actual, expected, evidence, source_ref}' \
  "$demo_dir/ratio-report.json"
jq -e '.report.verdict == "violations" and any(.report.findings[];
  .rule_id == "demo.column.min_ratio" and .status == "violation"
  and .actual.ratio == 2.5 and .expected.min_ratio == 3
  and .evidence[0].bbox == [110, 28, 40, 100]
  and .source_ref.page == 12 and .source_ref.clause == "1")' "$demo_dir/ratio-report.json"
```

Корпус имеет высоту 100 и ширину 40. В отчёте факт `2.5`, минимум `3.0`, рамка `[110, 28, 40, 100]` в исходном `viewBox="100 20 300 180"` и ссылка на источник. При заданном `CASE8_SLIDE_PATH` адрес в `source_ref.href` открывает оригинал слайда.

## 3. Повторить аудит экспорта с удалённой подписью LT-101

```bash
python3 - "$demo_dir/first.svg" "$demo_dir/missing-tag.svg" <<'PY'
import sys
from xml.etree import ElementTree as ET

namespace = "http://www.w3.org/2000/svg"
ET.register_namespace("", namespace)
document = ET.parse(sys.argv[1])
root = document.getroot()
label = next(element for element in root.findall(f"{{{namespace}}}text") if element.text == "LT-101")
root.remove(label)
document.write(sys.argv[2], encoding="utf-8")
PY

intent_id=$(jq -r '.intent.id' "$demo_dir/generation.json")
revision=$(jq -r '.intent.revision' "$demo_dir/generation.json")
curl -fsS -H 'Content-Type: image/svg+xml' --data-binary "@$demo_dir/missing-tag.svg" \
  "$api/audits/svg?intent_id=$intent_id&intent_revision=$revision" \
  > "$demo_dir/missing-tag-report.json"

jq '.report | {verdict, findings: [.findings[] | select(.status == "violation")]}' \
  "$demo_dir/missing-tag-report.json"
jq -e '.report.verdict == "violations"
  and any(.report.findings[]; .rule_id == "demo.column.min_ratio" and .status == "pass")
  and any(.report.findings[]; .rule_id == "demo.intent.attachment" and .status == "pass")
  and any(.report.findings[]; .rule_id == "demo.intent.tag_present"
    and .status == "violation" and .expected.tag == "LT-101" and .actual.tag == null)' \
  "$demo_dir/missing-tag-report.json"
```

## Командный сценарий для фронтенда

По умолчанию сервер использует локальный учебный разбор текста (`CASE8_MODEL_PROVIDER=demo_parser`). Попробуйте «колонна К-101 с датчиком уровня LT-101» или «две ёмкости и PT-101», затем ответьте «к первой». Запрос «из ёмкости Е-101 через фильтр F-101 в насос Н-101» отдаёт частичный результат с двумя невыполненными связями в Intent.

Для нового сценария выполните в другом терминале:

```bash
set -e
api=http://127.0.0.1:8000/api/v1
demo_dir=$(mktemp -d)
nonce=$(python3 -c 'from uuid import uuid4; print(uuid4())')
project=$(curl -fsS -H "Idempotency-Key: p-$nonce" -H 'Content-Type: application/json' \
  -d '{"name":"Учебный участок"}' "$api/projects" | jq -r '.id')
chat=$(curl -fsS -H "Idempotency-Key: c-$nonce" -H 'Content-Type: application/json' \
  -d '{"title":"Аудит схемы"}' "$api/projects/$project/chats" | jq -r '.id')
upload=$(curl -fsS -H "Idempotency-Key: u-$nonce" -F 'synthetic=true' \
  -F 'file=@fixtures/audit/column-100x40.png;type=image/png' "$api/chats/$chat/uploads")
version=$(jq -r '.version.id' <<<"$upload")
job=$(jq -n --arg version "$version" '{version_id:$version}' |
  curl -fsS -H "Idempotency-Key: a-$nonce" -H 'Content-Type: application/json' \
    --data-binary @- "$api/chats/$chat/audits" | jq -r '.job_id')
for delay in {1..40}; do
  status=$(curl -fsS "$api/jobs/$job")
  if jq -e '.status != "queued" and .status != "running"' <<<"$status" >/dev/null; then
    break
  fi
  sleep 0.25
done
jq -e '.status == "completed" or .status == "partial"' <<<"$status" >/dev/null
report=$(jq -r '.result_refs[] | select(.kind=="report") | .id' <<<"$status")
curl -fsS "$api/reports/$report" | jq '{verdict, coverage, findings}'
curl -fsS "$api/reports/$report/exports/html" -o "$demo_dir/report.html"
printf '%s\n' "$demo_dir/report.html"
```

Для адресной правки загрузите `fixtures/demo-1/column-100x40.svg` как `image/svg+xml` и проверьте версию. В результате задания появится ссылка `kind: "patch"`. Сравнение открывается через `GET /patches/{id}/preview`. Для применения передайте `{expected_version_id: <ID исходной версии>}` в `POST /patches/{id}/apply`. Для отмены вызовите `POST /patches/{id}/undo` с ID текущей версии и новым ключом повтора.

### Локальный аудит исходного PNG

Запустите обновлённую сборку на локальном интерфейсе с отдельным хранилищем. Используйте хранилище исходных PNG только с этой или более новой сборкой, которая учитывает сохранённое происхождение файлов. Для OCR папка `CASE8_TESSDATA_DIR` должна содержать языковые файлы Tesseract.

```bash
CASE8_MODEL_PROVIDER=demo_parser CASE8_ALLOW_REAL_PNG=1 \
  CASE8_DATA_DIR=./.demo-data/local-png CASE8_TESSDATA_DIR=/path/to/tessdata \
  .venv/bin/python -m uvicorn backend.api:create_app --factory --host 127.0.0.1 --port 8000
```

Используйте сценарий выше с `-F 'synthetic=false'` и `-F 'file=@/path/to/diagram.png;type=image/png'`. В `GET /api/v1/settings` ожидаются `cloud_mode: false` и `synthetic_only: false`. Загрузка исходного PNG проверяет файл и сразу выдаёт превью. После команды аудита локальный OCR читает сохранённый исходник. Отчёт содержит прочитанный текст и его координаты. Итог задания - `partial`: пропорции корпуса и связи требуют отдельного подтверждения. При выключении опции или переходе в облачный режим уже сохранённые исходные PNG доступны для просмотра. Для этих версий запуск и повтор аудита возвращают `synthetic_required`.

Если отчёт содержит `demo.raster.ocr_limit`, при следующем запуске аудита можно передать `ocr_region`. Например, `{"version_id":"<UUID>","ocr_region":[840,14,275,60]}` отправляется в `POST /api/v1/chats/{chat_id}/audits` с новым `Idempotency-Key`. OCR прочитает выбранный фрагмент и вернёт рамки в координатах исходника. Пропорции корпусов и связи по-прежнему требуют отдельного подтверждения.

### Дополнительная конфигурация

- `CASE8_MODEL_PROVIDER=yandex` включает Yandex AI Studio с `qwen3.6-35b-a3b`. Задайте `YANDEX_API_KEY` и `YANDEX_FOLDER_ID` в окружении сервера. Для отправляемых в облако запросов и уточнений API требует `synthetic: true`. Для загрузок это поле передаётся в форме. Сервер отправляет `store: false` и `x-data-logging-enabled: false`. На вызов установлен тайм-аут сокета 20 секунд, доступна одна дополнительная попытка. Облачный режим можно отличить по `GET /api/v1/settings`. При отказе облака SVG-аудит остаётся доступен, растровый отчёт содержит локальные результаты и причину неполноты. [Документация Yandex](https://aistudio.yandex.ru/ru/docs/ai-studio/concepts/security/data-storage) · [Отключение логирования](https://aistudio.yandex.ru/ru/docs/ai-studio/operations/disable-logging).
- `CASE8_MODEL_PROVIDER=polza` включает Qwen 3.8 Flash через Polza.ai. Передайте `POLZA_API_KEY` через окружение сервера. Используйте отдельную `CASE8_DATA_DIR` для облачного учебного стенда. Для защиты от ошибочной маркировки знакомых архивных PNG задайте `CASE8_SCADA_INDEX` на локальный индекс хешей, созданный `tools.index_scada_archive`. Все облачные входы требуют явной отметки об учебном происхождении.
- Проверка Qwen из интерфейса. Загрузите один из учебных файлов [column-control.png](fixtures/audit/qwen/column-control.png) и [column-defect.png](fixtures/audit/qwen/column-defect.png), подтвердите учебное происхождение файла и текста, отправьте «Проверь пропорции корпуса колонны». В отчёте откройте «Пропорции корпуса». Для поддержанного шаблона серого скруглённого корпуса модель предлагает область, бэкенд уточняет контур по пикселям и возвращает размеры, рамку и ссылку на правило. Если контур не подтверждается или интервал погрешности пересекает 3:1, проверка возвращает «Требует проверки». Без подтверждения OCR позиционная метка Qwen остаётся предположением. Форматы с другими цветами и формами требуют отдельных проверенных шаблонов. [Протокол живого прогона](docs/model-audit/qwen-editor-e2e.json).
- Для локального OCR установите `tesserocr==2.13.0` в то же окружение и задайте `CASE8_TESSDATA_DIR` на папку с `eng.traineddata` и при необходимости `rus.traineddata`. Без OCR отчёт указывает недоступность текста. Измерение пропорций по растру доступно для учебного шаблона.
- Стенд запускается на Linux и Windows. Для доступа команды задайте `CASE8_HTTP_PASSWORD` и при необходимости `CASE8_HTTP_USER` (по умолчанию `demo`) и терминируйте HTTPS перед сервером. С одним аккаунтом доступны все проекты стенда. Аудит из чата принимает только версии и Intent того же проекта.
