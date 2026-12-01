import type { ComponentDefinition } from './api';

export type Point = [number, number];
export type GraphBounds = [number, number, number, number];
export type SymbolKind = 'column' | 'vessel' | 'pump' | 'level_indicator' | 'pressure_indicator';

export interface GraphPortSpec {
  id: string;
  rx: number;
  ry: number;
  kind?: 'process' | 'instrument';
}

export interface GraphNode {
  id: string;
  kind: SymbolKind;
  x: number;
  y: number;
  width: number;
  height: number;
  tag: string;
  label?: Point | null;
  component_id?: string;
  custom_ports?: GraphPortSpec[];
  svg_markup?: string;
}

export interface GraphEndpoint {
  node_id: string;
  port_id: string;
}

export type EdgeRouting = 'auto' | 'manual';
export type EdgeDirection = 'none' | 'forward' | 'backward' | 'both';
export type LineStyle = 'solid' | 'dashed' | 'dotted';
export type StrokeWidth = 1 | 2 | 3 | 4;

export interface GraphEdge {
  id: string;
  kind: 'instrument_attachment' | 'process_flow';
  from: GraphEndpoint;
  to: GraphEndpoint;
  routing?: EdgeRouting;
  waypoints?: Point[];
  direction?: EdgeDirection;
  stroke_width?: StrokeWidth;
  line_style?: LineStyle;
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
export const ZOOM_STEPS = [
  0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05,
  0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8,
] as const;
export const MAX_NODES = 200;
export const MAX_EDGES = 400;
export const UGO_DRAG_TYPE = 'application/x-case8-ugo';
export const COMPONENT_DRAG_TYPE = 'application/x-case8-component';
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

export function componentPortsToGraphPorts(component: ComponentDefinition): GraphPortSpec[] {
  const [, , rawW, rawH] = component.bounds;
  const w = rawW > 0 ? rawW : 1;
  const h = rawH > 0 ? rawH : 1;
  return component.ports.map((port) => ({
    id: port.id,
    rx: clamp(Math.round((port.point[0] / w) * 1e6) / 1e6, 0, 1),
    ry: clamp(Math.round((port.point[1] / h) * 1e6) / 1e6, 0, 1),
    kind: port.kind ?? 'process',
  }));
}

export function nodePorts(node: GraphNode): { id: string; point: Point }[] {
  const { kind, x, y, width, height, custom_ports } = node;
  if (custom_ports) {
    return custom_ports.map((port) => ({
      id: port.id,
      point: [x + port.rx * width, y + port.ry * height],
    }));
  }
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

export function edgeDirection(edge: GraphEdge): EdgeDirection {
  return edge.direction ?? (edge.kind === 'process_flow' ? 'forward' : 'none');
}

export function buildEdgeRoute(from: Point, waypoints: Point[], to: Point): Point[] {
  if (!waypoints.length) return orthogonalRoute(from, to);
  const chain = [from, ...waypoints, to];
  const routed: Point[] = [chain[0]];
  for (let index = 1; index < chain.length; index++) {
    const current = chain[index];
    const prev = routed[routed.length - 1];
    if (Math.abs(prev[0] - current[0]) <= 1e-6 && Math.abs(prev[1] - current[1]) <= 1e-6) continue;
    if (Math.abs(prev[0] - current[0]) > 1e-6 && Math.abs(prev[1] - current[1]) > 1e-6) {
      routed.push([current[0], prev[1]]);
    }
    routed.push(current);
  }
  if (routed.length === 1) routed.push(to);
  return routed.slice(0, 64);
}

export function simplifyOrthogonal(points: Point[]): Point[] {
  const deduped: Point[] = [];
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6) {
      deduped.push([pt[0], pt[1]]);
    }
  }
  if (deduped.length <= 2) return deduped;
  const result: Point[] = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const prev = result[result.length - 1];
    const curr = deduped[i];
    const next = deduped[i + 1];
    const sameX = Math.abs(prev[0] - curr[0]) <= 1e-6 && Math.abs(curr[0] - next[0]) <= 1e-6;
    const sameY = Math.abs(prev[1] - curr[1]) <= 1e-6 && Math.abs(curr[1] - next[1]) <= 1e-6;
    if (!sameX && !sameY) result.push(curr);
  }
  result.push(deduped[deduped.length - 1]);
  return result;
}

export function routeEdge(graph: EditorGraph, edge: GraphEdge): Point[] {
  const from = endpointPoint(graph, edge.from);
  const to = endpointPoint(graph, edge.to);
  if (!from || !to) return [];
  if (edge.routing === 'manual' && edge.waypoints?.length) {
    return buildEdgeRoute(from, edge.waypoints, to);
  }
  return orthogonalRoute(from, to);
}

export function sameEndpoint(first: GraphEndpoint, second: GraphEndpoint): boolean {
  return first.node_id === second.node_id && first.port_id === second.port_id;
}

function standardPortRole(node: GraphNode, portId: string): { kind: 'process' | 'instrument'; role: 'in' | 'out' | 'tap' | 'instrument' } | undefined {
  if (node.kind === 'level_indicator') return portId === 'signal' ? { kind: 'instrument', role: 'instrument' } : undefined;
  if (node.kind === 'pressure_indicator') return portId === 'attachment' ? { kind: 'instrument', role: 'instrument' } : undefined;
  if (portId === 'in') return { kind: 'process', role: 'in' };
  if (portId === 'out') return { kind: 'process', role: 'out' };
  const tap = node.kind === 'column' ? 'level-tap' : 'attachment';
  return portId === tap ? { kind: 'instrument', role: 'tap' } : undefined;
}

function attachmentKind(from: GraphNode, fromPort: string, to: GraphNode, toPort: string): GraphEdge['kind'] | undefined {
  if (!from.custom_ports && !to.custom_ports) {
    if (fromPort === 'out' && toPort === 'in') return 'process_flow';
    const equipmentPort = from.kind === 'column' ? 'level-tap' : 'attachment';
    const instrumentPort = to.kind === 'level_indicator' ? 'signal' : 'attachment';
    if (from.kind !== 'level_indicator' && from.kind !== 'pressure_indicator'
      && (to.kind === 'level_indicator' || to.kind === 'pressure_indicator')
      && fromPort === equipmentPort && toPort === instrumentPort) {
      return 'instrument_attachment';
    }
    return undefined;
  }

  const fromCustom = from.custom_ports?.find((p) => p.id === fromPort);
  const toCustom = to.custom_ports?.find((p) => p.id === toPort);
  const fromStd = from.custom_ports ? undefined : standardPortRole(from, fromPort);
  const toStd = to.custom_ports ? undefined : standardPortRole(to, toPort);
  if ((from.custom_ports && !fromCustom) || (!from.custom_ports && !fromStd)) return undefined;
  if ((to.custom_ports && !toCustom) || (!to.custom_ports && !toStd)) return undefined;

  const fromKind = fromCustom ? (fromCustom.kind ?? 'process') : fromStd!.kind;
  const toKind = toCustom ? (toCustom.kind ?? 'process') : toStd!.kind;
  if (fromKind === 'process' && toKind === 'process') {
    if (!from.custom_ports && fromStd!.role !== 'out') return undefined;
    if (!to.custom_ports && toStd!.role !== 'in') return undefined;
    return 'process_flow';
  }
  if (!from.custom_ports && fromStd!.role !== 'tap') return undefined;
  if (!to.custom_ports && toStd!.role !== 'instrument') return undefined;
  if (from.custom_ports && to.custom_ports && fromKind === 'instrument' && toKind === 'process') return undefined;
  return 'instrument_attachment';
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

function nextUniqueTag(usedTags: Set<string>, prefix: string, startIndex = 1): string {
  const safePrefix = prefix.slice(0, 26) || 'U';
  let index = Math.max(1, startIndex);
  while (usedTags.has(`${safePrefix}-${index}`)) index += 1;
  const tag = `${safePrefix}-${index}`;
  usedTags.add(tag);
  return tag;
}

function placeNodeInViewport(
  graph: EditorGraph,
  size: Point,
  circular: boolean,
  prefix: string,
  center: Point,
): { x: number; y: number; width: number; height: number; tag: string } | undefined {
  if (graph.nodes.length >= MAX_NODES) return undefined;
  const [left, top, sheetWidth, sheetHeight] = graph.viewport;
  const ratio = Math.min(1, sheetWidth / size[0], sheetHeight / size[1]);
  const width = size[0] * ratio;
  const height = size[1] * ratio;
  const minimum = circular ? 0.002 : 0.001;
  if (width < minimum || height < minimum) return undefined;
  const tags = new Set(graph.nodes.map(({ tag }) => tag));
  const tag = nextUniqueTag(tags, prefix);
  const x = clamp(center[0] - width / 2, left, left + sheetWidth - width);
  const y = clamp(center[1] - height / 2, top, top + sheetHeight - height);
  return { x, y, width, height, tag };
}

export function addNode(graph: EditorGraph, kind: SymbolKind, center: Point, id: string): EditorGraph {
  const { tag: prefix, size, circular } = symbols[kind];
  const placement = placeNodeInViewport(graph, size, Boolean(circular), prefix, center);
  if (!placement) return graph;
  return { ...graph, nodes: [...graph.nodes, { id, kind, ...placement }] };
}

export function addComponentNode(
  graph: EditorGraph,
  component: ComponentDefinition,
  center: Point,
  id: string,
): EditorGraph {
  const [, , rawW, rawH] = component.bounds;
  const fallbackSize = symbols[component.base_kind].size;
  const size: Point = [rawW > 0 ? rawW : fallbackSize[0], rawH > 0 ? rawH : fallbackSize[1]];
  const placement = placeNodeInViewport(graph, size, false, symbols[component.base_kind].tag, center);
  if (!placement) return graph;
  const customPorts = componentPortsToGraphPorts(component);
  const node: GraphNode = {
    id,
    kind: component.base_kind,
    ...placement,
    component_id: component.id,
    ...(customPorts.length ? { custom_ports: customPorts } : {}),
    ...(component.svg_markup ? { svg_markup: component.svg_markup } : {}),
  };
  return { ...graph, nodes: [...graph.nodes, node] };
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

function adaptEdgeWaypoints(
  before: EditorGraph,
  after: EditorGraph,
  edge: GraphEdge,
): GraphEdge {
  if (edge.routing !== 'manual' || !edge.waypoints?.length) return edge;
  const oldFrom = endpointPoint(before, edge.from);
  const oldTo = endpointPoint(before, edge.to);
  const newFrom = endpointPoint(after, edge.from);
  const newTo = endpointPoint(after, edge.to);
  if (!oldFrom || !oldTo || !newFrom || !newTo) return edge;
  const waypoints: Point[] = edge.waypoints.map((pt) => [pt[0], pt[1]]);
  if (newFrom[0] !== oldFrom[0] || newFrom[1] !== oldFrom[1]) {
    const wp0 = waypoints[0];
    const next = waypoints[1] ?? oldTo;
    if (Math.abs(oldFrom[1] - wp0[1]) <= 1e-6 && Math.abs(wp0[0] - next[0]) <= 1e-6) {
      wp0[1] = newFrom[1];
    } else if (Math.abs(oldFrom[0] - wp0[0]) <= 1e-6 && Math.abs(wp0[1] - next[1]) <= 1e-6) {
      wp0[0] = newFrom[0];
    }
  }
  if (newTo[0] !== oldTo[0] || newTo[1] !== oldTo[1]) {
    const last = waypoints.length - 1;
    const wpLast = waypoints[last];
    const prev = last > 0 ? waypoints[last - 1] : newFrom;
    if (Math.abs(oldTo[1] - wpLast[1]) <= 1e-6 && Math.abs(wpLast[0] - prev[0]) <= 1e-6) {
      wpLast[1] = newTo[1];
    } else if (Math.abs(oldTo[0] - wpLast[0]) <= 1e-6 && Math.abs(wpLast[1] - prev[1]) <= 1e-6) {
      wpLast[0] = newTo[0];
    }
  }
  return { ...edge, waypoints };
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
  if (invalid) return graph;
  let edgesChanged = false;
  const edges = graph.edges.map((edge) => {
    if (!changed.has(edge.from.node_id) && !changed.has(edge.to.node_id)) return edge;
    const adapted = adaptEdgeWaypoints(graph, next, edge);
    if (adapted !== edge) edgesChanged = true;
    return adapted;
  });
  return edgesChanged ? { ...next, edges } : next;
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
  const isCustom = Boolean(node.component_id || node.svg_markup || node.custom_ports);
  const circular = !isCustom && Boolean(symbols[node.kind].circular);
  const minimum = circular ? 0.002 : 0.001;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < minimum || height < minimum
    || (circular && width !== height) || node.x + width > left + sheetWidth || node.y + height > top + sheetHeight
    || (width === node.width && height === node.height)) return graph;
  return replaceNodes(graph, new Map([[id, { ...node, width, height }]]));
}

export function duplicateSelection(
  graph: EditorGraph,
  selectedIds: string[],
  makeId: (prefix: 'node' | 'edge') => string,
): { graph: EditorGraph; ids: string[] } {
  const selectedSet = new Set(selectedIds);
  const availableNodes = MAX_NODES - graph.nodes.length;
  const sourceNodes = graph.nodes.filter((node) => selectedSet.has(node.id)).slice(0, Math.max(0, availableNodes));
  if (!sourceNodes.length) return { graph, ids: [] };

  const limits = sourceNodes.map((node) => translationLimits(graph, node));
  const dx = clamp(30, Math.max(...limits.map((l) => l.minX)), Math.min(...limits.map((l) => l.maxX)));
  const dy = clamp(30, Math.max(...limits.map((l) => l.minY)), Math.min(...limits.map((l) => l.maxY)));

  const usedTags = new Set(graph.nodes.map((node) => node.tag));
  const idMap = new Map<string, string>();
  const newNodes: GraphNode[] = sourceNodes.map((node) => {
    const newId = makeId('node');
    idMap.set(node.id, newId);
    const match = node.tag.match(/^(.*)-(\d+)$/);
    const tag = match
      ? nextUniqueTag(usedTags, match[1], Number(match[2]) + 1)
      : nextUniqueTag(usedTags, node.tag, 2);
    const cloned = translatedNode({ ...node, id: newId, tag }, dx, dy);
    return node.custom_ports
      ? { ...cloned, custom_ports: node.custom_ports.map((port) => ({ ...port })) }
      : cloned;
  });

  const availableEdges = Math.max(0, MAX_EDGES - graph.edges.length);
  const newEdges: GraphEdge[] = graph.edges
    .filter((edge) => idMap.has(edge.from.node_id) && idMap.has(edge.to.node_id))
    .slice(0, availableEdges)
    .map((edge) => ({
      ...edge,
      id: makeId('edge'),
      from: { node_id: idMap.get(edge.from.node_id)!, port_id: edge.from.port_id },
      to: { node_id: idMap.get(edge.to.node_id)!, port_id: edge.to.port_id },
      ...(edge.waypoints ? { waypoints: edge.waypoints.map(([wx, wy]): Point => [wx + dx, wy + dy]) } : {}),
    }));

  return {
    graph: {
      ...graph,
      nodes: [...graph.nodes, ...newNodes],
      edges: [...graph.edges, ...newEdges],
    },
    ids: newNodes.map((node) => node.id),
  };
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

export function zoomToScale(camera: Camera, targetScale: number, anchor: Point): Camera {
  const [x, y] = graphPoint(camera, anchor);
  const scale = clamp(targetScale, MIN_SCALE, MAX_SCALE);
  return { x: anchor[0] - x * scale, y: anchor[1] - y * scale, scale };
}

export function nextZoomStep(scale: number, direction: 'in' | 'out'): number {
  const eps = 1e-4;
  if (direction === 'in') {
    return ZOOM_STEPS.find((step) => step > scale + eps) ?? MAX_SCALE;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i] < scale - eps) return ZOOM_STEPS[i];
  }
  return MIN_SCALE;
}

export function formatZoomPercent(scale: number): string {
  const percent = scale * 100;
  if (percent >= 1) return `${Math.round(percent)}%`;
  const rounded = Math.max(0.01, Math.round(percent * 100) / 100);
  return `${rounded.toLocaleString('ru-RU', { maximumFractionDigits: 2 })}%`;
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

function clampToViewport(viewport: GraphBounds, point: Point): Point {
  const [left, top, width, height] = viewport;
  return [clamp(point[0], left, left + width), clamp(point[1], top, top + height)];
}

function updateEdge(graph: EditorGraph, edgeId: string, updater: (edge: GraphEdge) => GraphEdge): EditorGraph {
  const found = graph.edges.find((edge) => edge.id === edgeId);
  if (!found) return graph;
  const next = updater(found);
  return next === found ? graph : { ...graph, edges: graph.edges.map((edge) => (edge === found ? next : edge)) };
}

export function moveEdgeSegment(
  graph: EditorGraph,
  edgeId: string,
  segmentIndex: number,
  targetCoord: number,
): EditorGraph {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return graph;
  const pts = routeEdge(graph, edge);
  if (pts.length < 2 || segmentIndex < 0 || segmentIndex >= pts.length - 1) return graph;
  const a = pts[segmentIndex];
  const b = pts[segmentIndex + 1];
  const horizontal = Math.abs(a[1] - b[1]) <= 1e-6;
  const vertical = Math.abs(a[0] - b[0]) <= 1e-6;
  if (!horizontal && !vertical) return graph;
  const [left, top, width, height] = graph.viewport;
  const next: Point[] = pts.map((pt) => [pt[0], pt[1]]);
  if (horizontal) {
    const newY = clamp(targetCoord, top, top + height);
    if (segmentIndex === 0 && segmentIndex === pts.length - 2) {
      next.splice(1, 0, [a[0], newY], [b[0], newY]);
    } else if (segmentIndex === 0) {
      next[1][1] = newY;
      next.splice(1, 0, [a[0], newY]);
    } else if (segmentIndex === pts.length - 2) {
      next[segmentIndex][1] = newY;
      next.splice(pts.length - 1, 0, [b[0], newY]);
    } else {
      next[segmentIndex][1] = newY;
      next[segmentIndex + 1][1] = newY;
    }
  } else {
    const newX = clamp(targetCoord, left, left + width);
    if (segmentIndex === 0 && segmentIndex === pts.length - 2) {
      next.splice(1, 0, [newX, a[1]], [newX, b[1]]);
    } else if (segmentIndex === 0) {
      next[1][0] = newX;
      next.splice(1, 0, [newX, a[1]]);
    } else if (segmentIndex === pts.length - 2) {
      next[segmentIndex][0] = newX;
      next.splice(pts.length - 1, 0, [newX, b[1]]);
    } else {
      next[segmentIndex][0] = newX;
      next[segmentIndex + 1][0] = newX;
    }
  }
  const clean = simplifyOrthogonal(next);
  const waypoints = clean.slice(1, -1).slice(0, 30);
  if (!waypoints.length) return resetEdgeRoute(graph, edgeId);
  return updateEdge(graph, edgeId, (current) => ({ ...current, routing: 'manual', waypoints }));
}

export function projectPointToEdge(
  graph: EditorGraph,
  edgeId: string,
  point: Point,
): { point: Point; segmentIndex: number; distance: number } | undefined {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return undefined;
  const pts = routeEdge(graph, edge);
  if (pts.length < 2) return undefined;
  let best: { point: Point; segmentIndex: number; distance: number } | undefined;
  for (let i = 0; i < pts.length - 1; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-9 ? clamp(((point[0] - x1) * dx + (point[1] - y1) * dy) / len2, 0, 1) : 0;
    const projected: Point = [x1 + t * dx, y1 + t * dy];
    const distance = Math.hypot(point[0] - projected[0], point[1] - projected[1]);
    if (!best || distance < best.distance) best = { point: projected, segmentIndex: i, distance };
  }
  return best;
}

export function insertEdgeWaypoint(graph: EditorGraph, edgeId: string, point: Point): EditorGraph {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return graph;
  const pts = routeEdge(graph, edge);
  const projection = projectPointToEdge(graph, edgeId, clampToViewport(graph.viewport, point));
  if (!projection || pts.length < 2) return graph;
  const baseWaypoints = edge.routing === 'manual' && edge.waypoints?.length
    ? edge.waypoints.map((pt): Point => [pt[0], pt[1]])
    : pts.slice(1, -1);
  if (baseWaypoints.length >= 30) return graph;
  const clamped = clampToViewport(graph.viewport, projection.point);
  const allPts = [pts[0], ...baseWaypoints, pts[pts.length - 1]];
  if (allPts.some((existing) => Math.hypot(existing[0] - clamped[0], existing[1] - clamped[1]) < 4)) {
    return graph;
  }
  const insertAt = Math.min(projection.segmentIndex, baseWaypoints.length);
  baseWaypoints.splice(insertAt, 0, clamped);
  return updateEdge(graph, edgeId, (current) => ({ ...current, routing: 'manual', waypoints: baseWaypoints }));
}

export function moveEdgeWaypoint(
  graph: EditorGraph,
  edgeId: string,
  waypointIndex: number,
  targetPoint: Point,
  normalize = false,
): EditorGraph {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return graph;
  const from = endpointPoint(graph, edge.from);
  const to = endpointPoint(graph, edge.to);
  if (!from || !to) return graph;
  const currentWaypoints = edge.routing === 'manual' && edge.waypoints?.length
    ? edge.waypoints.map((pt): Point => [pt[0], pt[1]])
    : routeEdge(graph, edge).slice(1, -1);
  if (waypointIndex < 0 || waypointIndex >= currentWaypoints.length) return graph;
  const old = currentWaypoints[waypointIndex];
  const nextPt = clampToViewport(graph.viewport, targetPoint);
  if (waypointIndex > 0) {
    const prev = currentWaypoints[waypointIndex - 1];
    if (Math.abs(prev[1] - old[1]) <= 1e-6 && Math.abs(prev[0] - old[0]) > 1e-6) prev[1] = nextPt[1];
    else if (Math.abs(prev[0] - old[0]) <= 1e-6 && Math.abs(prev[1] - old[1]) > 1e-6) prev[0] = nextPt[0];
  }
  if (waypointIndex < currentWaypoints.length - 1) {
    const next = currentWaypoints[waypointIndex + 1];
    if (Math.abs(next[1] - old[1]) <= 1e-6 && Math.abs(next[0] - old[0]) > 1e-6) next[1] = nextPt[1];
    else if (Math.abs(next[0] - old[0]) <= 1e-6 && Math.abs(next[1] - old[1]) > 1e-6) next[0] = nextPt[0];
  }
  currentWaypoints[waypointIndex] = nextPt;
  const finalWaypoints = normalize
    ? simplifyOrthogonal(buildEdgeRoute(from, currentWaypoints, to)).slice(1, -1).slice(0, 30)
    : currentWaypoints;
  return updateEdge(graph, edgeId, (current) => ({ ...current, routing: 'manual', waypoints: finalWaypoints }));
}

export function removeEdgeWaypoint(graph: EditorGraph, edgeId: string, waypointIndex: number): EditorGraph {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge || edge.routing !== 'manual' || !edge.waypoints?.length) return graph;
  if (waypointIndex < 0 || waypointIndex >= edge.waypoints.length) return graph;
  const from = endpointPoint(graph, edge.from);
  const to = endpointPoint(graph, edge.to);
  if (!from || !to) return graph;
  const removed = edge.waypoints[waypointIndex];
  const remaining = edge.waypoints.filter((_, index) => index !== waypointIndex);
  if (!remaining.length) return resetEdgeRoute(graph, edgeId);
  const left = waypointIndex > 0 ? remaining[waypointIndex - 1] : from;
  const right = waypointIndex < remaining.length ? remaining[waypointIndex] : to;
  if (Math.abs(left[0] - right[0]) > 1e-6 && Math.abs(left[1] - right[1]) > 1e-6) {
    const alt1: Point = [left[0], right[1]];
    const alt2: Point = [right[0], left[1]];
    const replacement = Math.hypot(alt1[0] - removed[0], alt1[1] - removed[1]) > Math.hypot(alt2[0] - removed[0], alt2[1] - removed[1])
      ? alt1
      : alt2;
    remaining.splice(waypointIndex, 0, replacement);
  }
  const clean = simplifyOrthogonal(buildEdgeRoute(from, remaining, to)).slice(1, -1);
  if (!clean.length) return resetEdgeRoute(graph, edgeId);
  return updateEdge(graph, edgeId, (current) => ({ ...current, routing: 'manual', waypoints: clean }));
}

export function resetEdgeRoute(graph: EditorGraph, edgeId: string): EditorGraph {
  return updateEdge(graph, edgeId, (current) => {
    if (current.routing !== 'manual' && !current.waypoints?.length) return current;
    const { routing: _routing, waypoints: _waypoints, ...rest } = current;
    return rest;
  });
}

export function canReconnectEdge(
  graph: EditorGraph,
  edgeId: string,
  end: 'from' | 'to',
  endpoint: GraphEndpoint,
): boolean {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return false;
  const other = end === 'from' ? edge.to : edge.from;
  if (sameEndpoint(end === 'from' ? edge.from : edge.to, endpoint)) return false;
  const without = { ...graph, edges: graph.edges.filter((entry) => entry.id !== edgeId) };
  return connection(without, end === 'from' ? endpoint : other, end === 'from' ? other : endpoint) !== undefined;
}

export function reconnectEdgeEndpoint(
  graph: EditorGraph,
  edgeId: string,
  end: 'from' | 'to',
  endpoint: GraphEndpoint,
): EditorGraph {
  const edge = graph.edges.find((entry) => entry.id === edgeId);
  if (!edge) return graph;
  const other = end === 'from' ? edge.to : edge.from;
  const without = { ...graph, edges: graph.edges.filter((entry) => entry.id !== edgeId) };
  const resolved = connection(without, end === 'from' ? endpoint : other, end === 'from' ? other : endpoint);
  if (!resolved) return graph;
  return updateEdge(graph, edgeId, (current) => {
    const next: GraphEdge = {
      ...current,
      kind: resolved.kind,
      from: resolved.from,
      to: resolved.to,
    };
    if (next.routing === 'manual' && next.waypoints?.length) {
      return adaptEdgeWaypoints(graph, graph, next);
    }
    return next;
  });
}

export function canBranchToPort(
  graph: EditorGraph,
  sourceEdgeId: string,
  target: GraphEndpoint,
): boolean {
  if (graph.edges.length >= MAX_EDGES) return false;
  const edge = graph.edges.find((entry) => entry.id === sourceEdgeId);
  if (!edge) return false;
  if (!sameEndpoint(edge.from, target) && connection(graph, edge.from, target)) return true;
  if (!sameEndpoint(edge.to, target) && connection(graph, target, edge.to)) return true;
  return false;
}

export function branchFromEdge(
  graph: EditorGraph,
  sourceEdgeId: string,
  branchPoint: Point,
  target: GraphEndpoint,
  newEdgeId: string,
): EditorGraph {
  if (graph.edges.length >= MAX_EDGES) return graph;
  const sourceEdge = graph.edges.find((entry) => entry.id === sourceEdgeId);
  if (!sourceEdge) return graph;
  const forward = !sameEndpoint(sourceEdge.from, target) ? connection(graph, sourceEdge.from, target) : undefined;
  const merge = !forward && !sameEndpoint(sourceEdge.to, target) ? connection(graph, target, sourceEdge.to) : undefined;
  const resolved = forward ?? merge;
  if (!resolved) return graph;
  const sourceRoute = routeEdge(graph, sourceEdge);
  const projection = projectPointToEdge(graph, sourceEdgeId, clampToViewport(graph.viewport, branchPoint));
  if (!projection || sourceRoute.length < 2) return graph;
  const junction = clampToViewport(graph.viewport, projection.point);
  const stem = forward
    ? [...sourceRoute.slice(1, projection.segmentIndex + 1), junction]
    : [junction, ...sourceRoute.slice(projection.segmentIndex + 1, -1)];
  const fromPt = endpointPoint(graph, resolved.from);
  const toPt = endpointPoint(graph, resolved.to);
  if (!fromPt || !toPt) return graph;
  const fullRoute = buildEdgeRoute(fromPt, stem, toPt);
  const waypoints = simplifyOrthogonal(fullRoute).slice(1, -1).slice(0, 30);
  const newEdge: GraphEdge = {
    id: newEdgeId,
    ...resolved,
    ...(waypoints.length ? { routing: 'manual', waypoints } : {}),
  };
  return { ...graph, edges: [...graph.edges, newEdge] };
}

export function updateEdgeStyle(
  graph: EditorGraph,
  edgeId: string,
  patch: Partial<Pick<GraphEdge, 'direction' | 'stroke_width' | 'line_style'>>,
): EditorGraph {
  return updateEdge(graph, edgeId, (current) => ({ ...current, ...patch }));
}

function segmentContainsPoint(a: Point, b: Point, pt: Point, tol = 1e-4): boolean {
  if (Math.abs(a[1] - b[1]) <= tol && Math.abs(pt[1] - a[1]) <= tol) {
    return pt[0] >= Math.min(a[0], b[0]) - tol && pt[0] <= Math.max(a[0], b[0]) + tol;
  }
  if (Math.abs(a[0] - b[0]) <= tol && Math.abs(pt[0] - a[0]) <= tol) {
    return pt[1] >= Math.min(a[1], b[1]) - tol && pt[1] <= Math.max(a[1], b[1]) + tol;
  }
  return false;
}

export function edgeDecorations(graph: EditorGraph): {
  junctions: Point[];
  crossings: { edgeId: string; point: Point }[];
} {
  const routes = graph.edges.map((edge) => ({ edge, pts: routeEdge(graph, edge) })).filter(({ pts }) => pts.length >= 2);
  const junctions: Point[] = [];
  const crossings: { edgeId: string; point: Point }[] = [];
  const addUniquePoint = (list: Point[], pt: Point) => {
    if (!list.some((item) => Math.hypot(item[0] - pt[0], item[1] - pt[1]) < 1)) list.push(pt);
  };
  for (let i = 0; i < routes.length; i++) {
    const a = routes[i];
    for (let j = i + 1; j < routes.length; j++) {
      const b = routes[j];
      const shared = sameEndpoint(a.edge.from, b.edge.from) || sameEndpoint(a.edge.to, b.edge.to);
      if (shared) {
        for (const pt of b.pts.slice(1, -1)) {
          for (let k = 0; k < a.pts.length - 1; k++) {
            if (segmentContainsPoint(a.pts[k], a.pts[k + 1], pt)) addUniquePoint(junctions, pt);
          }
        }
        for (const pt of a.pts.slice(1, -1)) {
          for (let k = 0; k < b.pts.length - 1; k++) {
            if (segmentContainsPoint(b.pts[k], b.pts[k + 1], pt)) addUniquePoint(junctions, pt);
          }
        }
        continue;
      }
      for (let sa = 0; sa < a.pts.length - 1; sa++) {
        const [ax1, ay1] = a.pts[sa];
        const [ax2, ay2] = a.pts[sa + 1];
        const aHoriz = Math.abs(ay1 - ay2) <= 1e-6;
        const aVert = Math.abs(ax1 - ax2) <= 1e-6;
        if (!aHoriz && !aVert) continue;
        for (let sb = 0; sb < b.pts.length - 1; sb++) {
          const [bx1, by1] = b.pts[sb];
          const [bx2, by2] = b.pts[sb + 1];
          const bHoriz = Math.abs(by1 - by2) <= 1e-6;
          const bVert = Math.abs(bx1 - bx2) <= 1e-6;
          if (aHoriz && bVert && bx1 > Math.min(ax1, ax2) + 6 && bx1 < Math.max(ax1, ax2) - 6
            && ay1 > Math.min(by1, by2) + 6 && ay1 < Math.max(by1, by2) - 6) {
            crossings.push({ edgeId: a.edge.id, point: [bx1, ay1] });
          } else if (aVert && bHoriz && ax1 > Math.min(bx1, bx2) + 6 && ax1 < Math.max(bx1, bx2) - 6
            && by1 > Math.min(ay1, ay2) + 6 && by1 < Math.max(ay1, ay2) - 6) {
            crossings.push({ edgeId: b.edge.id, point: [ax1, by1] });
          }
        }
      }
    }
  }
  return { junctions, crossings };
}

export function findPortAt(graph: EditorGraph, point: Point, radius = 12): GraphEndpoint | undefined {
  let closest: { endpoint: GraphEndpoint; distance: number } | undefined;
  for (const node of graph.nodes) {
    for (const port of nodePorts(node)) {
      const distance = Math.hypot(port.point[0] - point[0], port.point[1] - point[1]);
      if (distance <= radius && (!closest || distance < closest.distance)) {
        closest = { endpoint: { node_id: node.id, port_id: port.id }, distance };
      }
    }
  }
  return closest?.endpoint;
}
