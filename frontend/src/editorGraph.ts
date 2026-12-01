export type Point = [number, number];
export type GraphBounds = [number, number, number, number];
export type SymbolKind = 'column' | 'vessel' | 'pump' | 'level_indicator' | 'pressure_indicator';

export interface GraphNode {
  id: string;
  kind: SymbolKind;
  x: number;
  y: number;
  width: number;
  height: number;
  tag: string;
  label?: Point | null;
}

export interface GraphEndpoint {
  node_id: string;
  port_id: string;
}

export interface GraphEdge {
  id: string;
  kind: 'instrument_attachment' | 'process_flow';
  from: GraphEndpoint;
  to: GraphEndpoint;
}

export interface EditorGraph {
  viewport: GraphBounds;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export type GraphSelection = { type: 'node' | 'edge'; id: string } | { type: 'group'; ids: string[] };
export interface GraphHistory {
  past: EditorGraph[];
  present: EditorGraph;
  future: EditorGraph[];
}

export interface Camera { x: number; y: number; scale: number }
export const MIN_SCALE = 0.00001;
export const MAX_SCALE = 8;
export const MAX_NODES = 200;
export const MAX_EDGES = 400;
export const UGO_DRAG_TYPE = 'application/x-case8-ugo';
const MAX_HISTORY = 80;

export const symbols: Record<SymbolKind, { name: string; tag: string; size: Point; fill: string; circular?: true }> = {
  column: { name: 'Колонна', tag: 'K', size: [40, 120], fill: '#dedee2' },
  vessel: { name: 'Ёмкость', tag: 'V', size: [100, 80], fill: '#e3eaf0' },
  pump: { name: 'Насос', tag: 'P', size: [60, 60], fill: '#e0ebdf', circular: true },
  level_indicator: { name: 'Уровнемер', tag: 'LT', size: [60, 60], fill: '#f3f3f5', circular: true },
  pressure_indicator: { name: 'Манометр', tag: 'PT', size: [60, 60], fill: '#f3f3f5', circular: true },
};

export const portNames: Record<string, string> = {
  in: 'Вход', out: 'Выход', 'level-tap': 'Отбор уровня', attachment: 'Присоединение', signal: 'Сигнал',
};

export function isSymbolKind(value: string): value is SymbolKind {
  return Object.hasOwn(symbols, value);
}

export function makeGraphId(prefix: 'node' | 'edge'): string {
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${suffix}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function labelPoint(node: GraphNode): Point {
  return node.label ?? [node.x + node.width / 2, node.y + node.height / 2];
}

export function nodePorts(node: GraphNode): { id: string; point: Point }[] {
  const { kind, x, y, width, height } = node;
  if (kind === 'level_indicator') return [{ id: 'signal', point: [x, y + height / 2] }];
  if (kind === 'pressure_indicator') return [{ id: 'attachment', point: [x, y + height / 2] }];
  return [
    kind === 'column'
      ? { id: 'level-tap', point: [x + width, y + height * 3 / 4] }
      : { id: 'attachment', point: [x + width / 2, y] },
    { id: 'in', point: [x, y + height / 2] },
    { id: 'out', point: [x + width, y + height / 2] },
  ];
}

export function endpointPoint(graph: EditorGraph, endpoint: GraphEndpoint): Point | undefined {
  const node = graph.nodes.find(({ id }) => id === endpoint.node_id);
  return node && nodePorts(node).find(({ id }) => id === endpoint.port_id)?.point;
}

export function orthogonalRoute(from: Point, to: Point): Point[] {
  if (from[0] === to[0] || from[1] === to[1]) return [from, to];
  const middleX = (from[0] + to[0]) / 2;
  return [from, [middleX, from[1]], [middleX, to[1]], to];
}

export function routeEdge(graph: EditorGraph, edge: GraphEdge): Point[] {
  const from = endpointPoint(graph, edge.from);
  const to = endpointPoint(graph, edge.to);
  return from && to ? orthogonalRoute(from, to) : [];
}

export function sameEndpoint(first: GraphEndpoint, second: GraphEndpoint): boolean {
  return first.node_id === second.node_id && first.port_id === second.port_id;
}

function attachmentKind(from: GraphNode, fromPort: string, to: GraphNode, toPort: string): GraphEdge['kind'] | undefined {
  if (fromPort === 'out' && toPort === 'in') return 'process_flow';
  const equipmentPort = from.kind === 'column' ? 'level-tap' : 'attachment';
  const instrumentPort = to.kind === 'level_indicator' ? 'signal' : 'attachment';
  if (from.kind !== 'level_indicator' && from.kind !== 'pressure_indicator'
    && (to.kind === 'level_indicator' || to.kind === 'pressure_indicator')
    && fromPort === equipmentPort && toPort === instrumentPort) {
    return 'instrument_attachment';
  }
}

function connection(graph: EditorGraph, first: GraphEndpoint, second: GraphEndpoint): Omit<GraphEdge, 'id'> | undefined {
  if (graph.edges.length >= MAX_EDGES || first.node_id === second.node_id) return;
  const firstPoint = endpointPoint(graph, first);
  const secondPoint = endpointPoint(graph, second);
  if (!firstPoint || !secondPoint || (firstPoint[0] === secondPoint[0] && firstPoint[1] === secondPoint[1])) return;
  const firstNode = graph.nodes.find(({ id }) => id === first.node_id)!;
  const secondNode = graph.nodes.find(({ id }) => id === second.node_id)!;
  const forward = attachmentKind(firstNode, first.port_id, secondNode, second.port_id);
  const kind = forward ?? attachmentKind(secondNode, second.port_id, firstNode, first.port_id);
  if (!kind) return;
  const from = forward ? first : second;
  const to = forward ? second : first;
  if (graph.edges.some((edge) => edge.kind === kind && sameEndpoint(edge.from, from) && sameEndpoint(edge.to, to))) return;
  return { kind, from, to };
}

export function canConnect(graph: EditorGraph, first: GraphEndpoint, second: GraphEndpoint): boolean {
  return connection(graph, first, second) !== undefined;
}

export function connectPorts(graph: EditorGraph, first: GraphEndpoint, second: GraphEndpoint, id: string): EditorGraph {
  const edge = connection(graph, first, second);
  return edge ? { ...graph, edges: [...graph.edges, { id, ...edge }] } : graph;
}

export function addNode(graph: EditorGraph, kind: SymbolKind, center: Point, id: string): EditorGraph {
  if (graph.nodes.length >= MAX_NODES) return graph;
  const [left, top, sheetWidth, sheetHeight] = graph.viewport;
  const { tag: prefix, size, circular } = symbols[kind];
  const ratio = Math.min(1, sheetWidth / size[0], sheetHeight / size[1]);
  const [width, height] = size.map((dimension) => dimension * ratio);
  const minimum = circular ? 0.002 : 0.001;
  if (width < minimum || height < minimum) return graph;
  const tags = new Set(graph.nodes.map(({ tag }) => tag));
  let index = 1;
  while (tags.has(`${prefix}-${index}`)) index += 1;
  const x = clamp(center[0] - width / 2, left, left + sheetWidth - width);
  const y = clamp(center[1] - height / 2, top, top + sheetHeight - height);
  return { ...graph, nodes: [...graph.nodes, { id, kind, x, y, width, height, tag: `${prefix}-${index}` }] };
}

function updateNode(graph: EditorGraph, id: string, update: (node: GraphNode) => GraphNode): EditorGraph {
  const found = graph.nodes.find((node) => node.id === id);
  if (!found) return graph;
  const next = update(found);
  return next === found ? graph : { ...graph, nodes: graph.nodes.map((node) => node === found ? next : node) };
}

export function moveNode(graph: EditorGraph, id: string, position: Point): EditorGraph {
  const node = graph.nodes.find((entry) => entry.id === id);
  return node ? moveNodes(graph, [id], [position[0] - node.x, position[1] - node.y]) : graph;
}

export function marqueeSelection(graph: EditorGraph, from: Point, to: Point): string[] {
  const [left, right] = [Math.min(from[0], to[0]), Math.max(from[0], to[0])];
  const [top, bottom] = [Math.min(from[1], to[1]), Math.max(from[1], to[1])];
  return graph.nodes.filter(({ x, y, width, height }) =>
    x <= right && x + width >= left && y <= bottom && y + height >= top).map(({ id }) => id);
}

function translationLimits(graph: EditorGraph, node: GraphNode) {
  const [left, top, width, height] = graph.viewport;
  const [labelX, labelY] = labelPoint(node);
  return {
    minX: left - Math.min(node.x, labelX),
    minY: top - Math.min(node.y, labelY),
    maxX: left + width - Math.max(node.x + node.width, labelX),
    maxY: top + height - Math.max(node.y + node.height, labelY),
  };
}

function translatedNode(node: GraphNode, dx: number, dy: number): GraphNode {
  if (!dx && !dy) return node;
  const position = { x: node.x + dx, y: node.y + dy };
  return node.label
    ? { ...node, ...position, label: [node.label[0] + dx, node.label[1] + dy] }
    : { ...node, ...position };
}

function replaceNodes(graph: EditorGraph, updates: Map<string, GraphNode>): EditorGraph {
  const changed = new Set(graph.nodes.filter((node) => updates.has(node.id) && updates.get(node.id) !== node).map(({ id }) => id));
  if (!changed.size) return graph;
  const next = { ...graph, nodes: graph.nodes.map((node) => updates.get(node.id) ?? node) };
  const invalid = graph.edges.some((edge) => {
    if (!changed.has(edge.from.node_id) && !changed.has(edge.to.node_id)) return false;
    const from = endpointPoint(next, edge.from);
    const to = endpointPoint(next, edge.to);
    return from && to && from[0] === to[0] && from[1] === to[1];
  });
  return invalid ? graph : next;
}

export function moveNodes(graph: EditorGraph, ids: string[], delta: Point): EditorGraph {
  const selected = new Set(ids);
  const nodes = graph.nodes.filter(({ id }) => selected.has(id));
  if (!nodes.length) return graph;
  const limits = nodes.map((node) => translationLimits(graph, node));
  const dx = clamp(delta[0], Math.max(...limits.map(({ minX }) => minX)), Math.min(...limits.map(({ maxX }) => maxX)));
  const dy = clamp(delta[1], Math.max(...limits.map(({ minY }) => minY)), Math.min(...limits.map(({ maxY }) => maxY)));
  return replaceNodes(graph, new Map(nodes.map((node) => [node.id, translatedNode(node, dx, dy)])));
}

export function alignNodes(graph: EditorGraph, ids: string[], axis: 'horizontal' | 'vertical'): EditorGraph {
  const selected = new Set(ids);
  const nodes = graph.nodes.filter(({ id }) => selected.has(id));
  if (nodes.length < 2) return graph;
  const isHorizontal = axis === 'horizontal';
  const centers = nodes.map((node) => {
    const { minX, minY, maxX, maxY } = translationLimits(graph, node);
    const center = isHorizontal ? node.y + node.height / 2 : node.x + node.width / 2;
    return { node, center, min: center + (isHorizontal ? minY : minX), max: center + (isHorizontal ? maxY : maxX) };
  });
  const min = Math.max(...centers.map((entry) => entry.min));
  const max = Math.min(...centers.map((entry) => entry.max));
  if (min > max) return graph;
  const point = clamp(centers[0].center, min, max);
  return replaceNodes(graph, new Map(centers.map(({ node, center }) => [
    node.id, isHorizontal ? translatedNode(node, 0, point - center) : translatedNode(node, point - center, 0),
  ])));
}

export function resizeNode(graph: EditorGraph, id: string, dimensions: Point): EditorGraph {
  const node = graph.nodes.find((entry) => entry.id === id);
  if (!node) return graph;
  const [width, height] = dimensions;
  const [left, top, sheetWidth, sheetHeight] = graph.viewport;
  const circular = symbols[node.kind].circular;
  const minimum = circular ? 0.002 : 0.001;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < minimum || height < minimum
    || (circular && width !== height) || node.x + width > left + sheetWidth || node.y + height > top + sheetHeight
    || (width === node.width && height === node.height)) return graph;
  return replaceNodes(graph, new Map([[id, { ...node, width, height }]]));
}

export function moveLabel(graph: EditorGraph, id: string, position: Point | null): EditorGraph {
  const [left, top, width, height] = graph.viewport;
  const next: Point | null = position && [clamp(position[0], left, left + width), clamp(position[1], top, top + height)];
  return updateNode(graph, id, (node) => {
    const current = labelPoint(node);
    if (next ? current[0] === next[0] && current[1] === next[1] : !node.label) return node;
    return { ...node, label: next };
  });
}

export function isValidTag(tag: string): boolean {
  return /^[A-Za-zА-Яа-яЁё0-9_-]{1,32}$/.test(tag.trim());
}

export function setTag(graph: EditorGraph, id: string, value: string): EditorGraph {
  const tag = value.trim();
  return isValidTag(tag) ? updateNode(graph, id, (node) => node.tag === tag ? node : { ...node, tag }) : graph;
}

export function deleteSelection(graph: EditorGraph, selection: GraphSelection): EditorGraph {
  if (selection.type === 'edge') {
    const edges = graph.edges.filter(({ id }) => id !== selection.id);
    return edges.length === graph.edges.length ? graph : { ...graph, edges };
  }
  const removed = new Set(selection.type === 'group' ? selection.ids : [selection.id]);
  const nodes = graph.nodes.filter(({ id }) => !removed.has(id));
  if (nodes.length === graph.nodes.length) return graph;
  return { ...graph, nodes, edges: graph.edges.filter(({ from, to }) => !removed.has(from.node_id) && !removed.has(to.node_id)) };
}

export function graphHistory(graph: EditorGraph): GraphHistory {
  return { past: [], present: graph, future: [] };
}

export function commitGraph(history: GraphHistory, next: EditorGraph): GraphHistory {
  if (next === history.present) return history;
  return { past: [...history.past, history.present].slice(-MAX_HISTORY), present: next, future: [] };
}

export function undoGraph(history: GraphHistory): GraphHistory {
  if (!history.past.length) return history;
  return { past: history.past.slice(0, -1), present: history.past.at(-1)!, future: [history.present, ...history.future] };
}

export function redoGraph(history: GraphHistory): GraphHistory {
  if (!history.future.length) return history;
  return { past: [...history.past, history.present], present: history.future[0], future: history.future.slice(1) };
}

export function graphPoint(camera: Camera, point: Point): Point {
  return [(point[0] - camera.x) / camera.scale, (point[1] - camera.y) / camera.scale];
}

export function zoomCamera(camera: Camera, factor: number, cursor: Point): Camera {
  const [x, y] = graphPoint(camera, cursor);
  const scale = clamp(camera.scale * factor, MIN_SCALE, MAX_SCALE);
  return { x: cursor[0] - x * scale, y: cursor[1] - y * scale, scale };
}

export function centerCamera(scale: number, point: Point, screen: Point): Camera {
  return { x: screen[0] / 2 - point[0] * scale, y: screen[1] / 2 - point[1] * scale, scale };
}

export function fitCamera(bounds: GraphBounds, screen: Point, maxScale: number): Camera {
  const [x, y, width, height] = bounds;
  const limit = Math.min(screen[0], screen[1]);
  const padding = Math.min(112, limit / 3);
  const scale = clamp(Math.min((screen[0] - padding) / Math.max(width, 1), (screen[1] - padding) / Math.max(height, 1)), MIN_SCALE, maxScale);
  return centerCamera(scale, [x + width / 2, y + height / 2], screen);
}

export function objectBounds(graph: EditorGraph): GraphBounds {
  if (!graph.nodes.length) return graph.viewport;
  const left = graph.nodes.map((node) => Math.min(node.x, labelPoint(node)[0] - 14));
  const top = graph.nodes.map((node) => Math.min(node.y, labelPoint(node)[1] - 10));
  const right = graph.nodes.map((node) => Math.max(node.x + node.width, labelPoint(node)[0] + 14));
  const bottom = graph.nodes.map((node) => Math.max(node.y + node.height, labelPoint(node)[1] + 10));
  return [Math.min(...left), Math.min(...top), Math.max(...right) - Math.min(...left), Math.max(...bottom) - Math.min(...top)];
}
