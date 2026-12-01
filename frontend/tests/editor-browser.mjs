import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { chromium } from "playwright";

const baseURL = process.env.CASE8_FRONT_URL || "http://127.0.0.1:5180";
const output = process.env.CASE8_VISUAL_DIR;
const updateVisual = process.env.CASE8_VISUAL_UPDATE === "1";
const browser = await chromium.launch({ executablePath: process.env.CASE8_CHROME || undefined });
const page = await browser.newPage({ baseURL, acceptDownloads: true, viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(12_000);

const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const nav = page.getByRole("navigation", { name: "Разделы приложения" });
const editor = page.getByRole("region", { name: "Холст схемы" });
const assistant = page.getByRole("complementary", { name: "Ассистент" });
const testRun = Date.now();
const projectName = `Проект проверки ${testRun}`;

async function submit(text, kind) {
  const pending = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/commands"));
  await assistant.getByRole("textbox", { name: "Запрос ассистенту" }).fill(text);
  await assistant.getByRole("button", { name: "Отправить", exact: true }).click();
  const response = await pending;
  assert.equal(response.status(), 202, await response.text());
  const accepted = await response.json();
  assert.equal(accepted.kind, kind);
  if (!accepted.job_id) return accepted;
  const finished = await page.waitForResponse(async (result) => {
    if (!result.ok() || !result.url().endsWith(`/jobs/${accepted.job_id}`)) return false;
    return ["completed", "partial", "needs_input", "failed"].includes((await result.json()).status);
  });
  const job = await finished.json();
  assert.notEqual(job.status, "failed", JSON.stringify(job.error));
  return job;
}

async function create(label, name) {
  await page.getByLabel(label, { exact: true }).fill(name);
  await button("Создать").click();
}

async function upload(file, provenance) {
  const pending = page.waitForEvent("filechooser");
  await assistant.getByRole("button", { name: "Прикрепить файл", exact: true }).click();
  await (await pending).setFiles(file);
  await page.getByLabel("Происхождение файла", { exact: true }).selectOption({ label: provenance });
  const uploaded = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/uploads"));
  await button("Загрузить").click();
  assert.equal((await uploaded).status(), 201);
  await page.getByRole("img", { name: basename(file), exact: true }).waitFor();
  await assistant.getByRole("button", { name: "Отправить", exact: true }).waitFor();
}

async function save() {
  const pending = page.waitForResponse((response) => response.request().method() === "POST" && /\/documents\/[^/]+\/editor$/.test(response.url()));
  await button("Сохранить версию").click();
  const response = await pending;
  assert.equal(response.status(), 201, await response.text());
  const saved = await response.json();
  await page.waitForFunction(() => Array.from(document.querySelectorAll("button")).some((button) => button.textContent.includes("Сохранить версию") && button.disabled));
  return saved;
}

try {
  await page.goto("/");
  await button("Создать проект").click();
  await create("Название проекта", projectName);
  await button("Создать чат").click();
  await create("Название чата", "Инженерный диалог");
  await button("Новая папка").click();
  await create("Название папки", "Аппараты");
  await page.locator(".project-folder").filter({ hasText: "Аппараты" }).waitFor();
  await button("Новая папка").click();
  await page.getByLabel("Родительская папка").selectOption({ label: "Аппараты" });
  await create("Название папки", "Схемы участка");
  await page.locator(".project-folder .project-folder").filter({ hasText: "Схемы участка" }).waitFor();
  const created = page.waitForResponse((response) => response.request().method() === "POST" && /\/projects\/[^/]+\/editor$/.test(response.url()));
  await button("Новый лист").click();
  await create("Название листа", "Редактируемый лист");
  const original = await (await created).json();
  await editor.waitFor();
  const divider = page.getByRole("separator", { name: "Ширина проводника" });
  const treeWidth = Number(await divider.getAttribute("aria-valuenow"));
  await divider.press("ArrowRight");
  assert.equal(Number(await divider.getAttribute("aria-valuenow")), treeWidth + 12);

  await button("Быстрая библиотека УГО").click();
  const catalog = page.getByRole("region", { name: "Быстрая библиотека УГО" });
  await catalog.getByRole("button", { name: "Колонна", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Индикатор уровня", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByLabel("Положение библиотеки").selectOption("left");
  await catalog.getByRole("button", { name: "Свернуть", exact: true }).click();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();
  assert.equal(await editor.locator("[data-node-id]").count(), 2);

  await button("Показать весь лист").click();
  await button("Соединить порты").click();
  await editor.getByRole("button", { name: /K-1 · Отбор уровня/ }).click({ force: true });
  await editor.getByRole("button", { name: /LT-1 · Сигнал/ }).click({ force: true });
  await editor.locator("[data-edge-id]").waitFor();
  const edge = editor.locator(".object-canvas-edge polyline").first();
  const before = await edge.getAttribute("points");
  await button("Выбрать объект").click();
  const node = await editor.locator('[data-node-id][data-kind="column"]').boundingBox();
  assert.ok(node);
  await page.mouse.move(node.x + node.width / 2, node.y + node.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(node.x + node.width / 2 - 80, node.y + node.height * 0.6 - 38, { steps: 8 });
  await page.mouse.up();
  const after = await edge.getAttribute("points");
  assert.notEqual(after, before);
  await button("Отменить действие").click();
  assert.equal(await edge.getAttribute("points"), before);
  await button("Повторить действие").click();
  assert.equal(await edge.getAttribute("points"), after);

  const saved = await save();
  assert.equal(saved.parent_id, original.id);
  const graphUrl = `/api/v1/versions/${saved.id}/editor`;
  const graph = await (await page.request.get(graphUrl)).json();
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 1);
  const source = await (await page.request.get(saved.source_artifact.href)).text();
  assert.match(source, /<polyline[^>]*data-role="attachment"/);
  const initial = await (await page.request.get(original.source_artifact.href)).text();
  assert.doesNotMatch(initial, /level-indicator/);
  console.log("Холст: вставка УГО, перенос, ортогональная связь, undo/redo и сохранённый SVG.");

  await page.reload();
  await editor.waitFor();
  await editor.locator("[data-edge-id]").waitFor();
  assert.equal(await editor.locator("[data-edge-id]").count(), 1);
  assert.equal(Number(await divider.getAttribute("aria-valuenow")), treeWidth + 12);
  await divider.press("ArrowLeft");
  await button("Быстрая библиотека УГО").click();
  assert.equal(await catalog.getByLabel("Положение библиотеки").inputValue(), "left");
  await catalog.getByRole("button", { name: "Развернуть", exact: true }).waitFor();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();

  await button("Новый лист").click();
  await create("Название листа", "Лист соединений");
  await editor.waitFor();
  await button("Быстрая библиотека УГО").click();
  await catalog.getByRole("button", { name: "Развернуть", exact: true }).click();
  await catalog.getByRole("button", { name: "Колонна", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Ёмкость", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Насос", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();
  await button("Показать весь лист").click();

  const colBox = await editor.locator('[data-node-id][data-kind="column"]').boundingBox();
  const vesselBox = await editor.locator('[data-node-id][data-kind="vessel"]').boundingBox();
  const pumpBox = await editor.locator('[data-node-id][data-kind="pump"]').boundingBox();
  assert.ok(colBox && vesselBox && pumpBox);
  await page.mouse.move(vesselBox.x + vesselBox.width / 2, vesselBox.y + vesselBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(vesselBox.x + vesselBox.width / 2 + 120, vesselBox.y + vesselBox.height / 2 - 70, { steps: 6 });
  await page.mouse.up();
  await page.mouse.move(pumpBox.x + pumpBox.width / 2, pumpBox.y + pumpBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pumpBox.x + pumpBox.width / 2 + 120, pumpBox.y + pumpBox.height / 2 + 110, { steps: 6 });
  await page.mouse.up();

  const colHoverBox = await editor.locator('[data-node-id][data-kind="column"]').boundingBox();
  await page.mouse.move(colHoverBox.x + colHoverBox.width / 2, colHoverBox.y + colHoverBox.height / 2);
  const colOutPort = await editor.getByRole("button", { name: /K-1 · Выход/ }).boundingBox();
  assert.ok(colOutPort);
  await page.mouse.move(colOutPort.x + colOutPort.width / 2, colOutPort.y + colOutPort.height / 2);
  await page.mouse.down();
  const vesselHoverBox = await editor.locator('[data-node-id][data-kind="vessel"]').boundingBox();
  const vesselInTarget = { x: vesselHoverBox.x, y: vesselHoverBox.y + vesselHoverBox.height / 2 };
  await page.mouse.move(vesselInTarget.x, vesselInTarget.y, { steps: 8 });
  await page.mouse.up();
  await editor.locator("[data-edge-id]").waitFor();
  assert.equal(await editor.locator("[data-edge-id]").count(), 1);

  const flowEdge = editor.locator("[data-edge-id]").first();
  await flowEdge.focus();
  await flowEdge.press("Enter");
  const edgeContext = page.getByRole("group", { name: "Действия с выбранной связью" });
  await edgeContext.waitFor();
  const autoPoints = await flowEdge.locator(".object-canvas-edge-line").getAttribute("points");
  const seg1 = await flowEdge.locator('[data-segment-index="1"]').boundingBox();
  assert.ok(seg1);
  await page.mouse.move(seg1.x + seg1.width / 2, seg1.y + seg1.height / 2);
  await page.mouse.down();
  await page.mouse.move(seg1.x + seg1.width / 2 + 30, seg1.y + seg1.height / 2, { steps: 5 });
  await page.mouse.up();
  assert.equal(await flowEdge.getAttribute("data-routing"), "manual");
  const manualPoints = await flowEdge.locator(".object-canvas-edge-line").getAttribute("points");
  assert.notEqual(manualPoints, autoPoints);

  const seg0 = await flowEdge.locator('[data-segment-index="0"]').boundingBox();
  await page.mouse.dblclick(seg0.x + seg0.width / 2, seg0.y + seg0.height / 2);
  const wpHandles = editor.locator(`[data-handle-edge-id][data-waypoint-index]`);
  const wpCountAfterAdd = await wpHandles.count();
  assert.ok(wpCountAfterAdd >= 3);
  await wpHandles.first().click();
  await edgeContext.getByRole("button", { name: "Удалить точку" }).click();
  assert.equal(await wpHandles.count(), wpCountAfterAdd - 1);
  await button("Отменить действие").click();
  assert.equal(await wpHandles.count(), wpCountAfterAdd);
  await edgeContext.getByRole("button", { name: "Автомаршрут" }).click();
  assert.equal(await flowEdge.getAttribute("data-routing"), "auto");
  await button("Отменить действие").click();
  assert.equal(await flowEdge.getAttribute("data-routing"), "manual");

  await edgeContext.getByRole("button", { name: "Ответвление" }).click();
  await editor.getByRole("button", { name: /P-1 · Вход/ }).click({ force: true });
  assert.equal(await editor.locator("[data-edge-id]").count(), 2);
  assert.ok((await editor.locator(".object-canvas-junction").count()) >= 1);

  await button("Быстрая библиотека УГО").click();
  await catalog.getByRole("button", { name: "Ёмкость", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();
  await button("Показать весь лист").click();
  const branchEdge = editor.locator("[data-edge-id]").nth(1);
  await branchEdge.focus();
  await branchEdge.press("Enter");
  const branchBeforeReconnect = await branchEdge.locator(".object-canvas-edge-line").getAttribute("points");
  const v2Box = await editor.locator('[data-node-id][data-kind="vessel"]').nth(1).locator(".object-canvas-shape").boundingBox();
  const toHandle = await editor.locator('[data-edge-handle="to"]').boundingBox();
  assert.ok(toHandle && v2Box);
  await page.mouse.move(toHandle.x + toHandle.width / 2, toHandle.y + toHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(v2Box.x, v2Box.y + v2Box.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.notEqual(await branchEdge.locator(".object-canvas-edge-line").getAttribute("points"), branchBeforeReconnect);
  await button("Отменить действие").click();
  assert.equal(await branchEdge.locator(".object-canvas-edge-line").getAttribute("points"), branchBeforeReconnect);

  const mainFlow = editor.locator("[data-edge-id]").first();
  await mainFlow.focus();
  await mainFlow.press("Enter");
  await edgeContext.getByLabel("Направление стрелки").selectOption("both");
  await edgeContext.getByLabel("Толщина линии").selectOption("3");
  await edgeContext.getByLabel("Тип линии").selectOption("dashed");

  const colNow = await editor.locator('[data-node-id][data-kind="column"]').boundingBox();
  await page.mouse.move(colNow.x + colNow.width / 2, colNow.y + colNow.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(colNow.x + colNow.width / 2 - 20, colNow.y + colNow.height * 0.6 + 20, { steps: 5 });
  await page.mouse.up();
  assert.equal(await mainFlow.getAttribute("data-routing"), "manual");

  const savedRoutes = await save();
  const savedRoutesGraph = await (await page.request.get(`/api/v1/versions/${savedRoutes.id}/editor`)).json();
  assert.equal(savedRoutesGraph.edges.length, 2);
  assert.equal(savedRoutesGraph.edges[0].routing, "manual");
  assert.ok(savedRoutesGraph.edges[0].waypoints.length >= 2);
  assert.equal(savedRoutesGraph.edges[0].direction, "both");
  assert.equal(savedRoutesGraph.edges[0].stroke_width, 3);
  assert.equal(savedRoutesGraph.edges[0].line_style, "dashed");
  const savedRoutesSvg = await (await page.request.get(savedRoutes.source_artifact.href)).text();
  assert.match(savedRoutesSvg, /stroke-dasharray="6 4"/);
  assert.match(savedRoutesSvg, /data-direction="both"/);

  await page.reload();
  await editor.waitFor();
  await editor.locator("[data-edge-id]").first().waitFor();
  assert.equal(await editor.locator("[data-edge-id]").count(), 2);
  assert.equal(await editor.locator("[data-edge-id]").first().getAttribute("data-routing"), "manual");
  assert.ok((await editor.locator(".object-canvas-junction").count()) >= 1);
  console.log("Соединения: hover-порты, drag-соединение, перегибы, ветвление, стили, перенос и сохранение.");

  const viewTools = page.getByRole("group", { name: "Вид схемы" });
  const scaleBadge = viewTools.locator(".object-canvas-scale");
  const minimapImage = page.locator(".object-canvas-minimap-image");
  const minimapFrame = page.locator(".object-canvas-minimap-visible");
  const initialMinimap = await minimapImage.boundingBox();
  assert.ok(initialMinimap && Math.abs(initialMinimap.width - 200) <= 4 && Math.abs(initialMinimap.height - 130) <= 4);

  await viewTools.getByRole("button", { name: "Масштаб 100%", exact: true }).click();
  assert.equal((await scaleBadge.textContent()).trim(), "100%");
  await viewTools.getByRole("button", { name: "Увеличить масштаб", exact: true }).click();
  assert.equal((await scaleBadge.textContent()).trim(), "110%");
  await viewTools.getByRole("button", { name: "Уменьшить масштаб", exact: true }).click();
  assert.equal((await scaleBadge.textContent()).trim(), "100%");

  const editorBox = await editor.boundingBox();
  assert.ok(editorBox);
  await page.mouse.move(editorBox.x + editorBox.width * 0.65, editorBox.y + editorBox.height * 0.45);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -180);
  await page.keyboard.up("Control");
  assert.notEqual((await scaleBadge.textContent()).trim(), "100%");
  await button("Показать весь лист").click();

  const resizeHandle = page.getByRole("button", { name: "Изменить размер мини-карты", exact: true });
  const resizeBox = await resizeHandle.boundingBox();
  assert.ok(resizeBox);
  await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + resizeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizeBox.x + resizeBox.width / 2 - 48, resizeBox.y + resizeBox.height / 2 - 31, { steps: 5 });
  await page.mouse.up();
  const resizedMinimap = await minimapImage.boundingBox();
  assert.ok(resizedMinimap && resizedMinimap.width >= initialMinimap.width + 35);

  await viewTools.getByRole("button", { name: "Масштаб 100%", exact: true }).click();
  for (let i = 0; i < 4; i++) await viewTools.getByRole("button", { name: "Увеличить масштаб", exact: true }).click();
  const minimapRect = await minimapImage.boundingBox();
  const frameBeforePan = await minimapFrame.boundingBox();
  assert.ok(minimapRect && frameBeforePan);
  await page.mouse.click(minimapRect.x + 12, minimapRect.y + 12);
  const frameAfterPan = await minimapFrame.boundingBox();
  assert.ok(frameAfterPan && (Math.abs(frameAfterPan.x - frameBeforePan.x) > 4 || Math.abs(frameAfterPan.y - frameBeforePan.y) > 4));
  await page.mouse.move(frameAfterPan.x + frameAfterPan.width / 2, frameAfterPan.y + frameAfterPan.height / 2);
  await page.mouse.down();
  await page.mouse.move(frameAfterPan.x + frameAfterPan.width / 2 + 28, frameAfterPan.y + frameAfterPan.height / 2 + 18, { steps: 5 });
  await page.mouse.up();
  const frameAfterDrag = await minimapFrame.boundingBox();
  assert.ok(frameAfterDrag && frameAfterDrag.x > frameAfterPan.x + 8 && frameAfterDrag.y > frameAfterPan.y + 5);

  await page.getByRole("button", { name: "Свернуть мини-карту", exact: true }).click();
  assert.equal(await minimapImage.count(), 0);
  await page.getByRole("button", { name: "Развернуть мини-карту", exact: true }).click();
  assert.equal(await minimapImage.count(), 1);

  const createdLarge = page.waitForResponse((response) => response.request().method() === "POST" && /\/projects\/[^/]+\/editor$/.test(response.url()));
  await button("Новый лист").click();
  await create("Название листа", "Большой лист");
  const largeDoc = await (await createdLarge).json();
  const largeSave = await page.request.post(`/api/v1/documents/${largeDoc.document_id}/editor`, {
    headers: { "Idempotency-Key": `large-sheet-${testRun}` },
    data: {
      expected_version_id: largeDoc.id,
      graph: {
        viewport: [0, 0, 20000, 12000],
        nodes: [
          { id: "big-col", kind: "column", x: 1200, y: 1400, width: 600, height: 1200, tag: "K-1" },
          { id: "big-pump", kind: "pump", x: 16800, y: 9200, width: 600, height: 600, tag: "P-1" },
        ],
        edges: [],
      },
    },
  });
  assert.equal(largeSave.status(), 201, await largeSave.text());
  await page.reload();
  await page.locator(".workspace-sidebar").getByRole("button", { name: "Большой лист", exact: true }).click();
  await editor.waitFor();
  await editor.locator('[data-node-id="big-col"]').waitFor();
  await viewTools.getByRole("button", { name: "Показать весь лист", exact: true }).click();
  const largeScaleText = (await scaleBadge.textContent()).trim();
  assert.notEqual(largeScaleText, "0%");
  await viewTools.getByRole("button", { name: "Масштаб 100%", exact: true }).click();
  const tinyFrameBox = await minimapFrame.boundingBox();
  assert.ok(tinyFrameBox && tinyFrameBox.width >= 4 && tinyFrameBox.height >= 4);

  const largeAudit = await submit("Проверь схему", "audit");
  const largeReportId = largeAudit.result_refs.find((ref) => ref.kind === "report").id;
  const largeReport = await (await page.request.get(`/api/v1/reports/${largeReportId}`)).json();
  const hoveredFinding = largeReport.findings.find((item) => (item.status === "violation" || item.status === "unknown") && item.evidence.some((ev) => ev.bbox !== null));
  assert.ok(hoveredFinding, `Expected finding with bbox, got ${JSON.stringify(largeReport.findings)}`);
  const cardButton = assistant.locator(`.conversation-finding[data-finding-id="${hoveredFinding.id}"]`).first();
  await cardButton.waitFor();
  await cardButton.hover();
  assert.equal(await editor.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).getAttribute("data-hovered"), "true");
  assert.equal(await minimapImage.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).getAttribute("data-hovered"), "true");
  const miniBox = await minimapImage.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).boundingBox();
  assert.ok(miniBox);
  await page.mouse.move(miniBox.x + miniBox.width / 2, miniBox.y + miniBox.height / 2);
  assert.equal(await cardButton.getAttribute("data-hovered"), "true");
  assert.equal(await editor.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).getAttribute("data-hovered"), "true");
  await page.mouse.move(10, 10);
  assert.equal(await cardButton.getAttribute("data-hovered"), null);
  await cardButton.click();
  await viewTools.getByRole("button", { name: "Показать область замечания", exact: true }).click();
  const canvasBox = await editor.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).boundingBox();
  assert.ok(canvasBox);
  await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
  assert.equal(await cardButton.getAttribute("data-hovered"), "true");
  assert.equal(await minimapImage.locator(`.object-canvas-evidence[data-finding-id="${hoveredFinding.id}"]`).getAttribute("data-hovered"), "true");
  await page.mouse.move(10, 10);
  assert.equal(await cardButton.getAttribute("data-hovered"), null);
  console.log("Масштаб и мини-карта: шаги, 100%, Fit, resize, drag-рамка, крупная схема и sync-hover.");

  const createdDraftSheet = page.waitForResponse((response) => response.request().method() === "POST" && /\/projects\/[^/]+\/editor$/.test(response.url()));
  await button("Новый лист").click();
  await create("Название листа", "Черновик для снимка");
  await createdDraftSheet;
  await editor.waitFor();
  await button("Быстрая библиотека УГО").click();
  await catalog.getByRole("button", { name: "Колонна", exact: true }).click();
  await catalog.getByRole("button", { name: "Вставить на лист", exact: true }).click();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();
  const baseSaved = await save();
  assert.equal(baseSaved.origin, "manual");

  await button("Показать весь лист").click();
  const draftCol = editor.locator('[data-node-id][data-kind="column"]');
  const draftColBoxBefore = await draftCol.boundingBox();
  assert.ok(draftColBoxBefore);
  await page.mouse.click(draftColBoxBefore.x + draftColBoxBefore.width / 2, draftColBoxBefore.y + draftColBoxBefore.height / 2);
  await page.getByRole("group", { name: "Действия с выбранными объектами" }).getByRole("button", { name: "Размеры" }).click();
  const dimsForm = page.getByRole("form", { name: "Размеры объекта" });
  await dimsForm.getByLabel("Ширина").fill("80");
  await dimsForm.getByRole("button", { name: "Применить", exact: true }).click();
  assert.equal(await button("Сохранить версию").isEnabled(), true);

  const pendingDraftCmd = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/commands"));
  await assistant.getByRole("textbox", { name: "Запрос ассистенту" }).fill("Проверь схему и предложи исправления");
  await assistant.getByRole("button", { name: "Отправить", exact: true }).click();
  const draftAccepted = await (await pendingDraftCmd).json();
  assert.equal(draftAccepted.kind, "audit");

  const draftColNow = await draftCol.boundingBox();
  assert.ok(draftColNow);
  await page.mouse.move(draftColNow.x + draftColNow.width / 2, draftColNow.y + draftColNow.height / 2);
  await page.mouse.down();
  await page.mouse.move(draftColNow.x + draftColNow.width / 2 + 45, draftColNow.y + draftColNow.height / 2 + 30, { steps: 5 });
  await page.mouse.up();
  const draftColAfterMove = await draftCol.boundingBox();
  assert.ok(draftColAfterMove && draftColAfterMove.x > draftColNow.x + 15);

  await editor.locator(".object-canvas-evidence").first().waitFor();
  const draftJob = await (await page.request.get(`/api/v1/jobs/${draftAccepted.job_id}`)).json();
  assert.equal(draftJob.status, "completed");
  const draftSnapId = draftJob.result_refs.find((ref) => ref.kind === "version").id;
  const draftReportId = draftJob.result_refs.find((ref) => ref.kind === "report").id;
  const draftSnap = await (await page.request.get(`/api/v1/versions/${draftSnapId}`)).json();
  const draftReport = await (await page.request.get(`/api/v1/reports/${draftReportId}`)).json();
  assert.equal(draftSnap.origin, "snapshot");
  assert.equal(draftSnap.parent_id, baseSaved.id);
  assert.equal(draftReport.verdict, "violations");
  assert.equal(draftReport.findings[0].actual.width, 80);

  await assistant.locator(".conversation-report-anchor").getByText("Найдены нарушения", { exact: true }).waitFor();
  assert.equal(await button("Сохранить версию").isEnabled(), true);
  const draftColAfterJob = await draftCol.boundingBox();
  assert.ok(draftColAfterJob && Math.abs(draftColAfterJob.x - draftColAfterMove.x) <= 2);

  const docAfterDraftAudit = await (await page.request.get(`/api/v1/documents/${baseSaved.document_id}`)).json();
  assert.equal(docAfterDraftAudit.current_version_id, baseSaved.id);
  const userHistoryAfterDraft = await (await page.request.get(`/api/v1/documents/${baseSaved.document_id}/versions`)).json();
  assert.ok(!userHistoryAfterDraft.some((item) => item.origin === "snapshot"));

  const finalManualSave = await save();
  assert.equal(finalManualSave.parent_id, baseSaved.id);
  assert.equal(finalManualSave.origin, "manual");
  console.log("Черновик и снимок: аудит несохранённой геометрии, сохранность текущей версии и живых правок.");

  await upload(resolve("../fixtures/demo-1/column-100x40.svg"), "Учебный файл");
  await page.getByText("Просмотр и аудит сохранённой схемы", { exact: true }).waitFor();
  const viewerTools = page.getByRole("group", { name: "Инструменты просмотра", exact: true });
  await viewerTools.waitFor();
  assert.equal(await page.getByRole("group", { name: "Инструменты редактирования" }).count(), 0);
  assert.equal(await viewerTools.getByRole("button", { name: "Выбрать область" }).count(), 0);
  await viewerTools.getByRole("button", { name: "Быстрая библиотека УГО" }).click();
  await catalog.waitFor();
  await catalog.getByRole("button", { name: "Закрыть библиотеку", exact: true }).click();
  await page.locator(".workspace-sidebar").getByRole("button", { name: "Редактируемый лист", exact: true }).click();
  await page.getByRole("group", { name: "Инструменты редактирования" }).waitFor();
  assert.equal(await viewerTools.count(), 0);
  await page.locator(".workspace-sidebar").getByRole("button", { name: "column-100x40.svg", exact: true }).click();
  await viewerTools.waitFor();
  const job = await submit("Проверь схему и предложи исправления", "audit");
  const patchId = job.result_refs.find((ref) => ref.kind === "patch").id;
  await assistant.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  assert.match(await page.locator(".viewer-image").getAttribute("src"), /\/patches\/.*\/preview/);
  await assistant.getByRole("button", { name: "Применить", exact: true }).click();
  await assistant.getByText("Правка применена", { exact: true }).waitFor();
  await assistant.getByRole("button", { name: "Отменить правку", exact: true }).click();
  await assistant.getByText("Правка отменена", { exact: true }).waitFor();
  const patch = await (await page.request.get(`/api/v1/patches/${patchId}`)).json();
  assert.equal(patch.status, "undone");
  const secondAudit = await submit("Проверь лист после отмены", "audit");
  const rejectedId = secondAudit.result_refs.find((ref) => ref.kind === "patch").id;
  await assistant.getByRole("button", { name: "Отклонить", exact: true }).click();
  await assistant.getByText("Правка отклонена", { exact: true }).waitFor();
  assert.equal((await (await page.request.get(`/api/v1/patches/${rejectedId}`)).json()).status, "rejected");

  const explanation = "Почему есть замечание по корпусу?";
  await submit(explanation, "reply");
  await assistant.getByText(explanation, { exact: true }).waitFor();
  await nav.getByRole("button", { name: "Диалоги", exact: true }).click();
  await assistant.getByText(explanation, { exact: true }).waitFor();
  assert.equal(await assistant.getByRole("textbox", { name: "Запрос ассистенту" }).count(), 1);
  console.log("Диалог: аудит, предпросмотр, подтверждение, откат, отклонение и общее сообщение в двух поверхностях.");

  if (process.env.CASE8_ORIGINAL_PNG) {
    await nav.getByRole("button", { name: "Проекты", exact: true }).click();
    await upload(process.env.CASE8_ORIGINAL_PNG, "Исходный PNG");
    const viewerTools = page.getByRole("group", { name: "Инструменты просмотра", exact: true });
    await viewerTools.waitFor();
    assert.equal(await page.getByRole("group", { name: "Инструменты редактирования" }).count(), 0);
    const viewer = page.getByRole("region", { name: "Просмотр схемы" });
    const [viewport, dock] = await Promise.all([viewer.boundingBox(), viewerTools.boundingBox()]);
    assert.ok(Math.abs((dock.x + dock.width / 2) - (viewport.x + viewport.width / 2)) < 3);
    assert.ok(viewport.y + viewport.height - (dock.y + dock.height) < 40);

    await viewerTools.getByRole("button", { name: "На весь экран" }).click();
    assert.equal(await assistant.isVisible(), false);
    await viewerTools.getByRole("button", { name: "Выйти из полноэкранного режима" }).click();
    assert.equal(await assistant.isVisible(), true);

    await viewerTools.getByRole("button", { name: "Рука", exact: true }).click();
    assert.equal(await viewerTools.getByRole("button", { name: "Рука", exact: true }).getAttribute("aria-pressed"), "true");
    const stage = viewer.getByRole("region", { name: "Холст схемы" });
    for (let index = 0; index < 7; index++) {
      await viewerTools.getByRole("button", { name: "Увеличить масштаб" }).click();
      if (await stage.evaluate((element) => element.scrollWidth > element.clientWidth + 40)) break;
    }
    const beforePan = await stage.evaluate((element) => element.scrollLeft);
    const frame = await stage.boundingBox();
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
    await page.mouse.down();
    await page.mouse.move(frame.x + frame.width / 2 - 60, frame.y + frame.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.ok((await stage.evaluate((element) => element.scrollLeft)) > beforePan);
    await viewerTools.getByRole("button", { name: "По размеру" }).click();
    await viewerTools.getByRole("button", { name: "Выбрать область" }).click();
    assert.equal(await viewerTools.getByRole("button", { name: "Рука", exact: true }).getAttribute("aria-pressed"), "false");
    assert.equal(await viewer.getByRole("group", { name: "Область в пикселях исходного PNG" }).isVisible(), true);
    await viewerTools.getByRole("button", { name: "Выбрать область" }).click();

    await page.locator(".workspace-sidebar").getByRole("button", { name: "Редактируемый лист", exact: true }).click();
    await page.getByRole("group", { name: "Инструменты редактирования" }).waitFor();
    assert.equal(await viewerTools.count(), 0);
    await page.locator(".workspace-sidebar").getByRole("button", { name: basename(process.env.CASE8_ORIGINAL_PNG), exact: true }).click();
    await viewerTools.waitFor();
    assert.equal(await page.getByRole("group", { name: "Инструменты редактирования" }).count(), 0);

    const png = await submit("Проверь схему", "audit");
    const reportId = png.result_refs.find((ref) => ref.kind === "report").id;
    const report = await (await page.request.get(`/api/v1/reports/${reportId}`)).json();
    assert.equal(report.verdict, "incomplete");
    assert.ok(report.findings.some((finding) => finding.rule_id === "demo.raster.ocr_text"));
    console.log("Исходный PNG: частичный отчёт и OCR через новый диалог.");
  }

  if (output) {
    await mkdir(output, { recursive: true });
    for (const [theme, label] of [["light", "Светлая"], ["dark", "Тёмная"]]) {
      await nav.getByRole("button", { name: "Настройки", exact: true }).click();
      await button(label).click();
      await nav.getByRole("button", { name: "Проекты", exact: true }).click();
      await page.locator(".workspace-sidebar").getByRole("button", { name: "Редактируемый лист", exact: true }).click();
      await editor.waitFor();
      await page.addStyleTag({ content: ".workspace-context > span:nth-child(3), .sheet-heading > div:first-child > p, .conversation-thread time { visibility:hidden } select[aria-label='Проект'] { color:transparent }" });
      for (const [width, height] of [[1280, 720], [1440, 900], [1920, 1080]]) {
        await page.setViewportSize({ width, height });
        await button("Показать весь лист").click();
        assert.equal(await page.locator("html").evaluate((root) => root.scrollWidth), width);
        const [tree, canvas, panel] = await Promise.all([page.locator(".workspace-sidebar").boundingBox(), page.locator(".workspace-main").boundingBox(), assistant.boundingBox()]);
        assert.ok(tree.x + tree.width <= canvas.x && canvas.x + canvas.width <= panel.x);
        const path = join(output, `editor-${theme}-${width}x${height}.png`);
        const capture = await page.screenshot({ animations: "disabled", caret: "hide" });
        if (updateVisual) await writeFile(path, capture);
        else assert.ok(capture.equals(await readFile(path)), `Снимок изменился: ${path}`);
      }
    }
    console.log(`${updateVisual ? "Сохранены снимки" : "Сравнены снимки"} обеих тем на трёх размерах окна.`);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
