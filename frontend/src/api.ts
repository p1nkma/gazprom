import type { EditorGraph } from "./editorGraph";

export type Bounds = [number, number, number, number];
export type Point = [number, number];

interface Contract {
  schema_version: "1.0";
}

export interface Project extends Contract {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface Chat extends Contract {
  id: string;
  project_id: string;
  title: string;
  updated_at: string;
}

export interface Document extends Contract {
  id: string;
  project_id: string;
  name: string;
  current_version_id: string;
}

export interface ProjectDetail extends Project {
  documents: Document[];
  chats: Chat[];
}

export interface Folder { id: string; parent_id: string | null; name: string; }
export interface FolderTree { folders: Folder[]; placements: Record<string, string>; }

export interface Ref extends Contract {
  kind: "version" | "report" | "job" | "patch" | "intent";
  id: string;
  revision: number | null;
}

export interface Message extends Contract {
  id: string;
  chat_id: string;
  role: "user" | "assistant";
  text: string;
  refs: Ref[];
  created_at: string;
}

export interface ChatDetail extends Chat {
  messages: Message[];
}

type ImageType = "image/svg+xml" | "image/png" | "image/jpeg";

export interface Artifact {
  id: string;
  media_type: ImageType | "application/json";
  href: string;
  sha256: string;
}

export interface Version extends Contract {
  id: string;
  document_id: string;
  parent_id: string | null;
  origin: "generated" | "upload" | "manual" | "patch" | "undo" | "snapshot";
  source_is_synthetic?: boolean;
  catalog_version: string;
  source_artifact: Artifact;
  scene_artifact: Artifact;
  report_id: string | null;
  created_at: string;
}

export interface Evidence {
  artifact_id: string;
  coordinate_space: "svg_viewbox" | "raster_pixels";
  svg_element_id: string | null;
  bbox: Bounds | null;
  reason: string | null;
  confidence: number | null;
}

export type SymbolKind = "column" | "vessel" | "pump" | "level_indicator" | "pressure_indicator";

interface SymbolPort {
  id: string;
  point: Point;
}

interface SymbolNode {
  id: string;
  kind: SymbolKind;
  ugo_id: string | null;
  tag_raw: string | null;
  body_bounds: Bounds | null;
  body_size: Point | null;
  fill: string | null;
  label_font_family: string | null;
  label_position: Point | null;
  rendered_bounds: Bounds;
  ports: SymbolPort[];
  evidence: Evidence[];
}

interface Endpoint {
  node_id: string;
  port_id: string;
}

interface Edge {
  id: string;
  kind: "instrument_attachment" | "process_flow";
  from: Endpoint | null;
  to: Endpoint | null;
  direction: "none" | "forward";
  points: [Point, Point];
  evidence: Evidence[];
}

export interface Scene extends Contract {
  viewport: Bounds;
  scope: { profile_id: "demo-1"; frame_complete: boolean };
  nodes: SymbolNode[];
  edges: Edge[];
  text_observations: { text: string; evidence: Evidence }[];
  ocr_truncated?: boolean;
  navigation_main: Evidence | null;
  raster_candidates: SymbolNode[];
}

export interface SourceRef {
  kind: "case_slide" | "team_demo";
  document: string;
  page: number | null;
  clause: string | null;
  href: string | null;
}

export interface CatalogEntry extends Contract {
  ugo_id: string;
  kind: SymbolKind;
  element: "rect" | "circle";
  role: string;
  bounds: Bounds;
  fill: string;
  ports: SymbolPort[];
  source: SourceRef;
}

export interface ComponentPort {
  id: string;
  name: string;
  point: Point;
  direction: "in" | "out" | "control" | "neutral";
  kind: "process" | "instrument";
}

export interface ComponentDefinition extends Contract {
  id: string;
  ugo_id: string;
  name: string;
  type_label: string;
  category: string;
  description: string;
  version: string;
  author: string;
  origin: "corporate" | "library" | "user";
  readonly: boolean;
  derived_from_id: string | null;
  base_kind: SymbolKind;
  element: "rect" | "circle" | "custom";
  bounds: Bounds;
  fill: string;
  svg_markup: string | null;
  ports: ComponentPort[];
  rules_note: string;
  created_at: string;
  updated_at: string;
}

export interface ComponentCreateInput {
  name: string;
  type_label?: string;
  category?: string;
  description?: string;
  version?: string;
  author?: string;
  base_kind?: SymbolKind;
  element?: "rect" | "circle" | "custom";
  bounds?: Bounds;
  fill?: string;
  svg_markup?: string | null;
  svg_import?: string | null;
  ports?: ComponentPort[] | null;
  rules_note?: string;
  ugo_id?: string | null;
}

export interface ComponentUpdateInput {
  name?: string;
  type_label?: string;
  category?: string;
  description?: string;
  version?: string;
  author?: string;
  base_kind?: SymbolKind;
  element?: "rect" | "circle" | "custom";
  bounds?: Bounds;
  fill?: string;
  svg_markup?: string | null;
  svg_import?: string | null;
  ports?: ComponentPort[] | null;
  rules_note?: string;
}

export interface SymbolCatalog extends Contract {
  profile_id: "demo-1";
  catalog_version: string;
  entries: CatalogEntry[];
}

type Fact = string | number | boolean;
export type FindingStatus = "pass" | "violation" | "unknown" | "not_applicable";

export interface Finding {
  id: string;
  rule_id: string;
  status: FindingStatus;
  severity: "major" | null;
  severity_source: "team_demo" | null;
  target_ids: string[];
  evidence: Evidence[];
  actual: Record<string, Fact | null>;
  expected: Record<string, Fact>;
  source_ref: SourceRef;
  explanation: string;
}

export interface AuditReport extends Contract {
  id: string;
  version_id: string;
  intent_id: string | null;
  intent_revision: number | null;
  profile_id: "demo-1";
  catalog_version: string;
  ruleset_version: string;
  mode: "first_export" | "upload" | "manual";
  source_sha256: string;
  coverage: Record<FindingStatus, number>;
  verdict: "pass" | "violations" | "incomplete";
  findings: Finding[];
  created_at: string;
  unchecked: string[];
}

export type ComparisonValue =
  string | number | boolean | null | ComparisonValue[] | { [key: string]: ComparisonValue };

export interface FieldDelta {
  field: string;
  before: ComparisonValue;
  after: ComparisonValue;
}

export interface SceneChanges {
  added: string[];
  removed: string[];
  changed: { id: string; fields: FieldDelta[] }[];
}

export interface FindingDelta {
  id: string;
  occurrence: number;
  before: Finding | null;
  after: Finding | null;
}

export interface ComparisonReportPair {
  before_report_id: string;
  after_report_id: string;
}

export interface VersionComparison extends Contract {
  base_version_id: string;
  target_version_id: string;
  source_changed: boolean;
  frame: FieldDelta[];
  objects: SceneChanges;
  links: SceneChanges;
  audit: (ComparisonReportPair & { changes: FindingDelta[] }) | null;
}

export interface RuntimeSettings extends Contract {
  model_provider: "demo_parser" | "yandex" | "polza";
  cloud_mode: boolean;
  model_name: string | null;
  model_available: boolean;
  synthetic_only: boolean;
}

interface IntentRef extends Contract {
  id: string;
  revision: number;
}

export interface AuditInput {
  version_id: string;
  intent_ref?: Pick<IntentRef, "id" | "revision"> | null;
  context?: string | null;
  synthetic?: boolean;
  ocr_region?: Bounds | null;
}

export interface JobAccepted extends Contract {
  job_id: string;
  message_id: string;
}

export interface Job extends Contract {
  id: string;
  project_id: string;
  chat_id: string;
  kind: "generate" | "audit";
  status: "queued" | "running" | "needs_input" | "completed" | "partial" | "failed" | "canceled";
  stage: "queued" | "interpreting" | "auditing" | "needs_input" | "done" | "failed" | "canceled";
  question: (Contract & { id: string; prompt: string; options: string[] }) | null;
  result_refs: Ref[];
  previous_job_id: string | null;
  intent_ref: IntentRef | null;
  error: ApiProblem | null;
  created_at: string;
  updated_at: string;
}

export interface UploadResult extends Contract {
  document: Document;
  version: Version;
  preview_href: string;
  message_id: string;
}

interface Operation {
  id: string;
  target_id: string;
  field: "label_position" | "body_size" | "body_position" | "fill";
  old: Point | string | null;
  new: Point | string | null;
}

export interface Patch extends Contract {
  id: string;
  document_id: string;
  base_version_id: string;
  finding_ids: string[];
  operations: Operation[];
  status: "proposed" | "stale" | "applied" | "undone" | "rejected";
  applied_version_id: string | null;
  applied_operation_ids: string[];
}

interface ApiProblem {
  code: string;
  message: string;
  details: Record<string, unknown>[] | null;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: ApiProblem["details"] = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const root = "/api/v1";
const segment = encodeURIComponent;

export function isJobPending(job: Job): boolean {
  return job.status === "queued" || job.status === "running";
}

export function artifactUrl(href: string): string {
  const localOrigin = "https://local.invalid";
  if (href.startsWith(`${root}/`)) {
    const url = new URL(href, localOrigin);
    if (url.origin === localOrigin && url.pathname.startsWith(`${root}/`)) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
  }
  throw new ApiError(0, "invalid_artifact_url", "Недопустимый адрес артефакта.");
}

export function reportExportUrl(id: string, format: "html" | "json", download = false): string {
  return `${root}/reports/${segment(id)}/exports/${format}${download ? "?download=true" : ""}`;
}

export function patchPreviewUrl(id: string, operationIds?: string[]): string {
  const query = new URLSearchParams();
  for (const operationId of operationIds ?? []) query.append("operation_ids", operationId);
  const suffix = query.size ? `?${query}` : "";
  return `${root}/patches/${segment(id)}/preview${suffix}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(root + path, { ...init, credentials: "same-origin" });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new ApiError(0, "network_error", "Сервер недоступен. Проверьте подключение.");
  }
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const problem = payload as Partial<ApiProblem> | undefined;
    throw new ApiError(
      response.status,
      typeof problem?.code === "string" ? problem.code : "http_error",
      typeof problem?.message === "string" ? problem.message : `Запрос завершился ошибкой (${response.status}).`,
      Array.isArray(problem?.details) ? problem.details : null,
    );
  }
  if (payload === undefined) {
    throw new ApiError(response.status, "invalid_response", "Ответ сервера имеет неверный формат.");
  }
  return payload as T;
}

function mutate<T>(path: string, input?: FormData | object, key: string = crypto.randomUUID()): Promise<T> {
  const headers = new Headers({ "Idempotency-Key": key });
  let body: BodyInit | undefined;
  if (input instanceof FormData) {
    body = input;
  } else if (input !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(input);
  }
  return request<T>(path, { method: "POST", headers, body });
}

const imageTypeBySuffix: Record<string, ImageType> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function versionPath(id: string): string {
  return `/versions/${segment(id)}`;
}

function chatPath(id: string): string {
  return `/chats/${segment(id)}`;
}

function jobPath(id: string): string {
  return `/jobs/${segment(id)}`;
}

export const api = {
  settings: () => request<RuntimeSettings>("/settings"),
  catalog: (signal?: AbortSignal) => request<SymbolCatalog>("/profiles/demo-1/catalog", { signal }),
  components: (signal?: AbortSignal) => request<ComponentDefinition[]>("/components", { signal }),
  createComponent: (body: ComponentCreateInput, key?: string) => mutate<ComponentDefinition>("/components", body, key),
  cloneComponent: (id: string, name?: string, key?: string) =>
    mutate<ComponentDefinition>(`/components/${segment(id)}/clone`, name ? { name } : {}, key),
  updateComponent: (id: string, body: ComponentUpdateInput) =>
    request<ComponentDefinition>(`/components/${segment(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify(body),
    }),
  deleteComponent: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/components/${segment(id)}`, {
      method: "DELETE",
      headers: { "Idempotency-Key": crypto.randomUUID() },
    }),
  projects: () => request<Project[]>("/projects"),
  project: (id: string) => request<ProjectDetail>(`/projects/${segment(id)}`),
  folders: (id: string) => request<FolderTree>(`/projects/${segment(id)}/folders`),
  createFolder: (id: string, name: string, parent_id: string | null) =>
    mutate<Folder>(`/projects/${segment(id)}/folders`, { name, parent_id }),
  renameFolder: (id: string, name: string) =>
    mutate<Folder>(`/folders/${segment(id)}/rename`, { name }),
  moveFolder: (id: string, parent_id: string | null) =>
    mutate<Folder>(`/folders/${segment(id)}/move`, { parent_id }),
  placeDocument: (id: string, folder_id: string | null) =>
    mutate<{ folder_id: string | null }>(`/documents/${segment(id)}/folder`, { folder_id }),
  createProject: (name: string, key?: string) => mutate<Project>("/projects", { name }, key),
  chats: (projectId: string) => request<Chat[]>(`/projects/${segment(projectId)}/chats`),
  chat: (id: string) => request<ChatDetail>(chatPath(id)),
  createChat: (projectId: string, title: string, key?: string) =>
    mutate<Chat>(`/projects/${segment(projectId)}/chats`, { title }, key),
  document: (id: string) => request<Document>(`/documents/${segment(id)}`),
  renameDocument: (id: string, name: string) =>
    mutate<Document>(`/documents/${segment(id)}/rename`, { name }),
  versions: (documentId: string) => request<Version[]>(`/documents/${segment(documentId)}/versions?limit=100`),
  version: (id: string) => request<Version>(versionPath(id)),
  convertToEditor: (versionId: string, name?: string) =>
    mutate<Version>(`${versionPath(versionId)}/to-editor`, name ? { name } : {}),
  comparison: (id: string, baseVersionId: string, pair?: ComparisonReportPair, signal?: AbortSignal) => {
    const query = new URLSearchParams({ base_version_id: baseVersionId, ...pair });
    return request<VersionComparison>(`${versionPath(id)}/comparison?${query}`, { signal });
  },
  scene: (id: string) => request<Scene>(`${versionPath(id)}/exports/json`),
  editorGraph: (id: string) => request<EditorGraph>(`${versionPath(id)}/editor`),
  createGraph: (projectId: string, name: string) => mutate<Version>(`/projects/${segment(projectId)}/editor`, { name }),
  saveGraph: (documentId: string, versionId: string, graph: EditorGraph) => mutate<Version>(`/documents/${segment(documentId)}/editor`, {
    expected_version_id: versionId, graph,
  }),
  snapshotGraph: (documentId: string, versionId: string, graph: EditorGraph) => mutate<Version>(`/documents/${segment(documentId)}/editor/snapshots`, {
    expected_version_id: versionId, graph,
  }),
  reports: (versionId: string) => request<AuditReport[]>(`${versionPath(versionId)}/reports`),
  report: (id: string) => request<AuditReport>(`/reports/${segment(id)}`),
  jobs: (chatId: string) => request<Job[]>(`${chatPath(chatId)}/jobs`),
  job: (id: string, signal?: AbortSignal) => request<Job>(jobPath(id), { signal }),
  upload: (chatId: string, file: File, synthetic: boolean, text?: string, key?: string) => {
    const form = new FormData();
    const suffix = file.name.split(".").at(-1)?.toLowerCase() ?? "";
    const knownMime = Object.values(imageTypeBySuffix).some((type) => type === file.type);
    const inferred = Object.hasOwn(imageTypeBySuffix, suffix) ? imageTypeBySuffix[suffix] : undefined;
    const payload = !knownMime && inferred ? file.slice(0, file.size, inferred) : file;
    form.set("file", payload, file.name);
    form.set("synthetic", String(synthetic));
    if (text?.trim()) form.set("text", text.trim());
    return mutate<UploadResult>(`${chatPath(chatId)}/uploads`, form, key);
  },
  audit: (chatId: string, input: AuditInput, key?: string) =>
    mutate<JobAccepted>(`${chatPath(chatId)}/audits`, input, key),
  command: (chatId: string, input: Omit<AuditInput, "version_id" | "context"> & {
    text: string; version_id?: string; report_id?: string; draft_graph?: EditorGraph;
  }, key?: string) => mutate<{ kind: "audit" | "generate" | "reply"; job_id: string | null; message_id: string }>(
    `${chatPath(chatId)}/commands`, input, key,
  ),
  generate: (chatId: string, text: string, synthetic = false, key?: string) =>
    mutate<JobAccepted>(`${chatPath(chatId)}/generate`, { text, synthetic }, key),
  answer: (jobId: string, questionId: string, answer: string, synthetic = false, key?: string) =>
    mutate<JobAccepted>(`${jobPath(jobId)}/answer`, { question_id: questionId, answer, synthetic }, key),
  retry: (jobId: string, key?: string) => mutate<JobAccepted>(`${jobPath(jobId)}/retry`, undefined, key),
  cancel: (jobId: string, key?: string) => mutate<Job>(`${jobPath(jobId)}/cancel`, undefined, key),
  patch: (id: string) => request<Patch>(`/patches/${segment(id)}`),
  rejectPatch: (id: string, key?: string) => mutate<Patch>(`/patches/${segment(id)}/reject`, undefined, key),
  applyPatch: (id: string, versionId: string, operationIds?: string[], key?: string) =>
    mutate<Version>(`/patches/${segment(id)}/apply`, {
      expected_version_id: versionId,
      operation_ids: operationIds,
    }, key),
  undoPatch: (id: string, versionId: string, operationIds?: string[], key?: string) =>
    mutate<Version>(`/patches/${segment(id)}/undo`, {
      expected_version_id: versionId,
      operation_ids: operationIds,
    }, key),
};
