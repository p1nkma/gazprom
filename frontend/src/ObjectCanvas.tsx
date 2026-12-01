import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode, SVGProps } from 'react';
import {
  addNode, alignNodes, branchFromEdge, canBranchToPort, canConnect, canReconnectEdge, centerCamera, commitGraph,
  connectPorts, deleteSelection, edgeDecorations, edgeDirection, endpointPoint, findPortAt, fitCamera, graphHistory,
  graphPoint, insertEdgeWaypoint, isSymbolKind, isValidTag, labelPoint, makeGraphId, marqueeSelection, MAX_EDGES,
  MAX_SCALE, MIN_SCALE, moveEdgeSegment, moveEdgeWaypoint, moveLabel, moveNodes, nodePorts, objectBounds,
  orthogonalRoute, portNames, projectPointToEdge, reconnectEdgeEndpoint, redoGraph, removeEdgeWaypoint,
  resetEdgeRoute, resizeNode, routeEdge, sameEndpoint, setTag, symbols, UGO_DRAG_TYPE, undoGraph, updateEdgeStyle,
  zoomCamera,
  type Camera, type EdgeDirection, type EditorGraph, type GraphBounds, type GraphEndpoint, type GraphNode,
  type GraphSelection, type LineStyle, type Point, type StrokeWidth, type SymbolKind,
} from './editorGraph';
import './object-canvas.css';

type Tool = 'select' | 'hand' | 'connect' | 'label';
type Icon = Tool | 'library' | 'undo' | 'redo' | 'delete' | 'fit' | 'content' | 'expand' | 'target' | 'save'
  | 'align-horizontal' | 'align-vertical' | 'size';
type Drag =
  | { kind: 'pan'; id: number; pointer: Point; base: Camera }
  | { kind: 'marquee'; id: number; pointer: Point; baseIds: string[]; moved: boolean }
  | { kind: 'node' | 'label'; id: number; nodeId: string; nodeIds: string[]; pointer: Point; origin: Point; moved: boolean }
  | { kind: 'connect-port'; id: number; origin: GraphEndpoint; pointer: Point; moved: boolean }
  | { kind: 'reconnect-edge'; id: number; edgeId: string; end: 'from' | 'to'; pointer: Point; moved: boolean }
  | { kind: 'edge-segment'; id: number; edgeId: string; segmentIndex: number; horizontal: boolean; baseCoord: number; pointer: Point; moved: boolean }
  | { kind: 'waypoint'; id: number; edgeId: string; index: number; pointer: Point; moved: boolean };

interface ObjectCanvasProps {
  graph: EditorGraph;
  onSave: (graph: EditorGraph) => Promise<void>;
  onOpenCatalog?: () => void;
  evidence?: GraphBounds | null;
  insertion?: { kind: SymbolKind; requestId: string | number } | null;
  onInserted?: () => void;
  onFullscreen?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  showGrid?: boolean;
  showMinimap?: boolean;
  snapToGrid?: boolean;
}

const gridStep = 10;
const toolLabels: Record<Tool, string> = {
  select: 'Выбрать объект', hand: 'Рука', connect: 'Соединить порты', label: 'Редактировать подпись',
};

function CanvasIcon({ name }: { name: Icon }) {
  const paths: Record<Icon, ReactNode> = {
    select: <path d="m4 3 12 7-5.8 1.2-2.7 5.3L4 3Z" />,
    hand: <path d="M6.5 10 5 8.5a1.4 1.4 0 0 0-2 2l4 5.9a2 2 0 0 0 1.6.8h4a3.3 3.3 0 0 0 3.3-3.3V8a1.25 1.25 0 0 0-2.5 0V6.5a1.25 1.25 0 0 0-2.5 0v-.8a1.25 1.25 0 0 0-2.5 0v4.4-5.4a1.25 1.25 0 0 0-2.5 0v5.7" />,
    connect: <><circle cx="5" cy="5" r="2" /><path d="M7 5h3v10h3" /><circle cx="15" cy="15" r="2" /></>,
    label: <path d="M4 5V3.5h12V5M10 4v12m-3 0h6" />,
    library: <><rect x="3" y="3" width="5" height="5" rx=".5" /><rect x="12" y="3" width="5" height="5" rx=".5" /><circle cx="5.5" cy="14.5" r="2.5" /><path d="M12 14.5h5m-2.5-2.5v5" /></>,
    undo: <path d="m8 4-5 5 5 5M3 9h9a5 5 0 0 1 5 5v2" />,
    redo: <path d="m12 4 5 5-5 5m5-5H8a5 5 0 0 0-5 5v2" />,
    delete: <path d="M4 6h12M8 6V3.5h4V6m2.5 0-.8 10.5H6.3L5.5 6m3 3v4m3-4v4" />,
    fit: <path d="M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4M7 7h6v6H7z" />,
    content: <path d="M7 4H4v3m9-3h3v3M4 13v3h3m9-3v3h-3M8 10h4m-2-2v4" />,
    expand: <path d="M3 7V3h4m6 0h4v4M3 13v4h4m6 0h4v-4" />,
    target: <><circle cx="10" cy="10" r="5" /><circle cx="10" cy="10" r="1" /><path d="M10 2v3m0 10v3M2 10h3m10 0h3" /></>,
    save: <path d="M4 3.5h9l3 3v10H4zM7 3.5v5h6v-5M7 16.5v-5h6v5" />,
    'align-horizontal': <path d="M2 10h16M6 4v12H4V4h2Zm9 2v8h-3V6h3Z" />,
    'align-vertical': <path d="M10 2v16M4 6h12V4H4v2Zm2 9h8v-3H6v3Z" />,
    size: <path d="M3 5.5h14v9H3zM6 5.5v3m3-3v2m3-2v3m3-3v2" />,
  };
  return <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function SymbolBody({ node, ...props }: { node: GraphNode } & SVGProps<SVGElement>) {
  const { x, y, width, height, kind } = node;
  if (symbols[kind].circular) return <circle cx={x + width / 2} cy={y + height / 2} r={width / 2} {...props as SVGProps<SVGCircleElement>} />;
  return <rect x={x} y={y} width={width} height={height} {...props as SVGProps<SVGRectElement>} />;
}

function graphSignature(graph: EditorGraph): string {
  return JSON.stringify([
    graph.viewport,
    graph.nodes.map(({ id, kind, x, y, width, height, tag, label }) => [id, kind, x, y, width, height, tag, label ?? null]),
    graph.edges.map(({ id, kind, from, to, routing, waypoints, direction, stroke_width, line_style }) => [
      id, kind, from.node_id, from.port_id, to.node_id, to.port_id,
      routing ?? 'auto', waypoints ?? [], direction ?? null, stroke_width ?? 2, line_style ?? 'solid',
    ]),
  ]);
}

function localPoint(event: Pick<MouseEvent, 'clientX' | 'clientY'>, element: Element): Point {
  const rect = element.getBoundingClientRect();
  return [event.clientX - rect.x, event.clientY - rect.y];
}

function toPolyline(points: Point[]): string {
  return points.map((point) => point.join(',')).join(' ');
}

function objectSelection(ids: string[]): GraphSelection | null {
  const distinct = [...new Set(ids)];
  if (distinct.length > 1) return { type: 'group', ids: distinct };
  return distinct.length ? { type: 'node', id: distinct[0] } : null;
}

export function ObjectCanvas({ graph, onSave, onOpenCatalog, evidence, insertion, onInserted, onFullscreen,
  onDirtyChange, showGrid = true, showMinimap = true, snapToGrid = true }: ObjectCanvasProps) {
  const [history, setHistory] = useState(() => graphHistory(graph));
  const [savedSignature, setSavedSignature] = useState(() => graphSignature(graph));
  const [selected, setSelected] = useState<GraphSelection | null>(null);
  const [selectedWaypoint, setSelectedWaypoint] = useState<{ edgeId: string; index: number } | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [branchSource, setBranchSource] = useState<{ edgeId: string; point: Point } | null>(null);
  const [activeDragKind, setActiveDragKind] = useState<Drag['kind'] | null>(null);
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);
  const [dimensions, setDimensions] = useState<{ id: string; width: string; height: string } | null>(null);
  const [tool, setTool] = useState<Tool>('select');
  const [space, setSpace] = useState(false);
  const [source, setSource] = useState<GraphEndpoint | null>(null);
  const [pointer, setPointer] = useState<Point | null>(null);
  const [manualCamera, setManualCamera] = useState<Camera | null>(null);
  const [size, setSize] = useState<Point>([0, 0]);
  const [preview, setPreview] = useState<EditorGraph | null>(null);
  const [marquee, setMarquee] = useState<GraphBounds | null>(null);
  const [panning, setPanning] = useState(false);
  const [message, setMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [catalogHover, setCatalogHover] = useState(false);
  const [minimapCollapsed, setMinimapCollapsed] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [layers, setLayers] = useState({ equipment: true, links: true, labels: true, audit: true });
  const stage = useRef<HTMLDivElement>(null);
  const stageHover = useRef(false);
  const drag = useRef<Drag | null>(null);
  const observedGraph = useRef(graph);
  const activeSave = useRef<string | null>(null);
  const consumedInsertion = useRef<string | number | undefined>(undefined);
  const localizedEvidence = useRef('');
  const sourceGraphicId = useId();
  const patternId = `canvas-grid-${sourceGraphicId}`;
  const arrowId = `canvas-arrow-${sourceGraphicId}`;
  const present = history.present;
  const displayed = preview ?? present;
  const currentSignature = useMemo(() => graphSignature(present), [present]);
  const dirty = currentSignature !== savedSignature;
  const [sheetX, sheetY, sheetWidth, sheetHeight] = present.viewport;
  const layoutBounds = useMemo(() => objectBounds(present), [present]);
  const camera = manualCamera ?? fitCamera(layoutBounds, size, 1.55);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const selectionIds = new Set(selected?.type === 'group' ? selected.ids : selected?.type === 'node' ? [selected.id] : []);
  const selectedNodes = present.nodes.filter(({ id }) => selectionIds.has(id));
  const selectedIds = selectedNodes.map(({ id }) => id);
  const selectedNode = selectedNodes.length === 1 ? selectedNodes[0] : undefined;
  const selectedEdge = selected?.type === 'edge' ? present.edges.find(({ id }) => id === selected.id) : undefined;
  const resizedNode = dimensions && present.nodes.find(({ id }) => id === dimensions.id);
  const singleDimension = resizedNode && symbols[resizedNode.kind].circular;
  const resizeTarget: Point = [Number(dimensions?.width), Number(dimensions?.height)];
  const resized = resizedNode && resizeNode(present, resizedNode.id, resizeTarget);
  const resizeIsUnchanged = resizedNode && resizedNode.width === resizeTarget[0] && resizedNode.height === resizeTarget[1];
  const canResize = Boolean(resizeIsUnchanged || (resized && resized !== present));
  const evidenceKey = evidence?.join(',') ?? '';
  const effectiveTool = space ? 'hand' : tool;

  useEffect(() => {
    if (!stage.current) return;
    const element = stage.current;
    let previous: Point | undefined;
    const measure = () => {
      const current: Point = [element.clientWidth, element.clientHeight];
      if (previous?.[0] === current[0] && previous[1] === current[1]) return;
      if (previous?.[0] && previous[1]) {
        const [dx, dy] = [(current[0] - previous[0]) / 2, (current[1] - previous[1]) / 2];
        setManualCamera((position) => position && { ...position, x: position.x + dx, y: position.y + dy });
      }
      previous = current;
      setSize(current);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const at = localPoint(event, element);
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 300 : 1;
      const factor = Math.exp(Math.max(-2, Math.min(2, -event.deltaY * multiplier / 420)));
      setManualCamera((current) => zoomCamera(current ?? cameraRef.current, factor, at));
    };
    element.addEventListener('wheel', handleWheel, { passive: false });
    const holdSpace = (event: globalThis.KeyboardEvent) => {
      if (event.code !== 'Space' || !stageHover.current || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('button, input, textarea, select, [role="button"], [contenteditable], a')) return;
      event.preventDefault();
      setSpace(true);
    };
    const releaseSpace = (event: globalThis.KeyboardEvent) => { if (event.code === 'Space') setSpace(false); };
    const releaseOnBlur = () => setSpace(false);
    window.addEventListener('keydown', holdSpace);
    window.addEventListener('keyup', releaseSpace);
    window.addEventListener('blur', releaseOnBlur);
    return () => {
      element.removeEventListener('wheel', handleWheel);
      window.removeEventListener('keydown', holdSpace);
      window.removeEventListener('keyup', releaseSpace);
      window.removeEventListener('blur', releaseOnBlur);
    };
  }, []);

  useEffect(() => {
    if (observedGraph.current === graph) return;
    observedGraph.current = graph;
    const incoming = graphSignature(graph);
    if (incoming === savedSignature || incoming === activeSave.current) return;
    setHistory(graphHistory(graph));
    setSavedSignature(incoming);
    setManualCamera(null);
    setSelected(null);
    setSelectedWaypoint(null);
    setBranchSource(null);
    setActiveDragKind(null);
    setEditing(null);
    setDimensions(null);
    setSource(null);
    setPreview(null);
    setMarquee(null);
    setPanning(false);
    setSaveError('');
    setMessage('');
    drag.current = null;
  }, [graph, savedSignature]);

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  useEffect(() => {
    if (!evidenceKey) {
      localizedEvidence.current = '';
      return;
    }
    if (localizedEvidence.current !== evidenceKey && evidence && size[0] && size[1]) {
      localizedEvidence.current = evidenceKey;
      const fitted = fitCamera(evidence, size, 3);
      setManualCamera(fitted);
    }
  }, [evidence, evidenceKey, size]);

  function commit(next: EditorGraph) {
    setManualCamera((current) => current ?? cameraRef.current);
    setHistory((state) => commitGraph(state, next));
    if (next !== present) setSaveError('');
  }

  function insertNode(kind: SymbolKind, at?: Point) {
    const worldPoint = at ?? graphPoint(camera, [size[0] / 2, size[1] / 2]);
    const newId = makeGraphId('node');
    let next = addNode(present, kind, worldPoint, newId);
    if (next === present) {
      setMessage('Не удалось разместить обозначение. Проверьте размер листа и число объектов.');
      return;
    }
    const insert = next.nodes.at(-1)!;
    if (!at) {
      const intersects = (node: GraphNode) => present.nodes.some((other) =>
        node.x < other.x + other.width + 12 && node.x + node.width + 12 > other.x
        && node.y < other.y + other.height + 12 && node.y + node.height + 12 > other.y);
      const [x, y] = worldPoint;
      const dx = insert.width + 24;
      const dy = insert.height + 24;
      const options: Point[] = [[x + dx, y], [x, y + dy], [x - dx, y], [x, y - dy], [x + dx * 2, y], [x, y + dy * 2]];
      for (const point of options) {
        if (!intersects(next.nodes.at(-1)!)) break;
        next = addNode(present, kind, point, newId);
      }
      if (intersects(next.nodes.at(-1)!)) next = addNode(present, kind, worldPoint, newId);
    }
    commit(next);
    const added = next.nodes.at(-1)!;
    const [x, y] = labelPoint(added);
    if (x * camera.scale + camera.x < 36 || x * camera.scale + camera.x > size[0] - 36
      || y * camera.scale + camera.y < 55 || y * camera.scale + camera.y > size[1] - 55) {
      setManualCamera(centerCamera(camera.scale, [x, y], size));
    }
    setTool('select');
    setSource(null);
    setEditing(null);
    setDimensions(null);
    setSelected({ type: 'node', id: newId });
    setMessage('');
  }

  useEffect(() => {
    if (!insertion || !size[0] || !size[1] || consumedInsertion.current === insertion.requestId) return;
    consumedInsertion.current = insertion.requestId;
    insertNode(insertion.kind);
    onInserted?.();
  });

  async function save() {
    if (!dirty || activeSave.current) return;
    activeSave.current = currentSignature;
    setSaving(true);
    setMessage('');
    setSaveError('');
    try {
      await onSave(present);
      setSavedSignature(currentSignature);
      setMessage('Версия схемы сохранена.');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось сохранить схему.');
    } finally {
      activeSave.current = null;
      setSaving(false);
    }
  }

  function resetGesture() {
    drag.current = null;
    setActiveDragKind(null);
    setPreview(null);
    setMarquee(null);
    setPanning(false);
    setPointer(null);
  }

  function chooseTool(next: Tool) {
    setTool(next);
    setSource(null);
    setBranchSource(null);
    setPointer(null);
    setMessage('');
    setEditing(null);
    setDimensions(null);
    resetGesture();
    if (next === 'label' && selectedNode) editTag(selectedNode);
  }

  function changeHistory(direction: 'undo' | 'redo') {
    setHistory(direction === 'undo' ? undoGraph : redoGraph);
    setSource(null);
    setBranchSource(null);
    setSelectedWaypoint(null);
    setPointer(null);
    setEditing(null);
    setDimensions(null);
    setMessage('');
    setSaveError('');
    resetGesture();
  }

  function removeSelection() {
    if (selectedWaypoint && selectedEdge && selectedWaypoint.edgeId === selectedEdge.id) {
      commit(removeEdgeWaypoint(present, selectedEdge.id, selectedWaypoint.index));
      setSelectedWaypoint(null);
      setMessage('');
      return;
    }
    if (!selected || (!selectedIds.length && !selectedEdge)) return;
    commit(deleteSelection(present, selected));
    setSelected(null);
    setSelectedWaypoint(null);
    setBranchSource(null);
    setActiveDragKind(null);
    setEditing(null);
    setDimensions(null);
    setSource(null);
    setMessage('');
  }

  function pickPort(endpoint: GraphEndpoint) {
    if (branchSource) {
      const id = makeGraphId('edge');
      const next = branchFromEdge(present, branchSource.edgeId, branchSource.point, endpoint, id);
      if (next === present) {
        setMessage('Выберите совместимый порт другого объекта для ответвления.');
        return;
      }
      commit(next);
      setBranchSource(null);
      setSource(null);
      setPointer(null);
      setSelected({ type: 'edge', id });
      setMessage('Ответвление добавлено.');
      return;
    }
    if (effectiveTool !== 'connect') return;
    if (!source || sameEndpoint(source, endpoint)) {
      setSource(source ? null : endpoint);
      setPointer(null);
      setMessage('');
      return;
    }
    const id = makeGraphId('edge');
    const next = connectPorts(present, source, endpoint, id);
    if (next === present) {
      setMessage(present.edges.length >= MAX_EDGES ? 'Достигнут предел числа связей.' : 'Выберите совместимый порт другого объекта.');
      return;
    }
    commit(next);
    setSource(null);
    setPointer(null);
    setSelected({ type: 'edge', id });
    setMessage('Связь добавлена.');
  }

  function editTag(node: GraphNode) {
    setSelected({ type: 'node', id: node.id });
    setMessage('');
    setDimensions(null);
    setEditing({ id: node.id, value: node.tag });
  }

  function alignSelection(axis: 'horizontal' | 'vertical') {
    const next = alignNodes(present, selectedIds, axis);
    commit(next);
    setMessage(next === present ? 'Положение объектов не изменилось.' : '');
  }

  function onCanvasKey(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as Element;
    if (target.closest('input, textarea, select')) return;
    const modifier = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (modifier && (key === 'z' || key === 'y' || key === 's')) {
      event.preventDefault();
      if (key === 's') void save();
      else changeHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setSelected(null);
      chooseTool('select');
      return;
    }
    if (event.code === 'Space' && !target.closest('button, [role="button"]')) {
      event.preventDefault();
      setSpace(true);
      return;
    }
    if (key === 'delete' || key === 'backspace') {
      event.preventDefault();
      removeSelection();
      return;
    }
    if (!selectedIds.length || modifier || effectiveTool === 'hand') return;
    const offset: Record<string, Point> = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] };
    if (offset[key]) {
      event.preventDefault();
      const [x, y] = offset[key];
      const step = event.shiftKey ? gridStep : 1;
      if (tool === 'label' && selectedNode) {
        const [lx, ly] = labelPoint(selectedNode);
        commit(moveLabel(present, selectedNode.id, [lx + x * step, ly + y * step]));
      } else {
        commit(moveNodes(present, selectedIds, [x * step, y * step]));
      }
    }
  }

  function onStagePointerDown(event: PointerEvent<HTMLDivElement>) {
    if ((event.button !== 0 && event.button !== 1) || !stage.current) return;
    const stageElement = stage.current;
    const at = localPoint(event, stageElement);
    const target = event.target as Element;
    stageElement.focus({ preventScroll: true });
    if (event.button === 1 || effectiveTool === 'hand') {
      event.preventDefault();
      stageElement.setPointerCapture(event.pointerId);
      drag.current = { kind: 'pan', id: event.pointerId, pointer: at, base: camera };
      setPanning(true);
      return;
    }
    const edgeHandle = target.closest<SVGElement>('[data-edge-handle]')?.dataset.edgeHandle as 'from' | 'to' | undefined;
    const handleEdgeId = target.closest<SVGElement>('[data-handle-edge-id]')?.dataset.handleEdgeId;
    const waypointEl = target.closest<SVGElement>('[data-waypoint-index]');
    const segmentEl = target.closest<SVGElement>('[data-segment-index]');
    const nodeId = target.closest<SVGGElement>('[data-node-id]')?.dataset.nodeId;
    const edgeId = target.closest<SVGGElement>('[data-edge-id]')?.dataset.edgeId;
    if (edgeHandle && handleEdgeId && tool === 'select') {
      event.preventDefault();
      event.stopPropagation();
      drag.current = { kind: 'reconnect-edge', id: event.pointerId, edgeId: handleEdgeId, end: edgeHandle, pointer: at, moved: false };
      setMessage('');
      return;
    }
    if (waypointEl && handleEdgeId && tool === 'select') {
      const index = Number(waypointEl.dataset.waypointIndex);
      event.preventDefault();
      event.stopPropagation();
      setSelectedWaypoint({ edgeId: handleEdgeId, index });
      drag.current = { kind: 'waypoint', id: event.pointerId, edgeId: handleEdgeId, index, pointer: at, moved: false };
      setMessage('');
      return;
    }
    if (segmentEl && edgeId && tool === 'select') {
      const segmentIndex = Number(segmentEl.dataset.segmentIndex);
      const edge = present.edges.find(({ id }) => id === edgeId);
      const pts = edge ? routeEdge(present, edge) : [];
      if (edge && segmentIndex >= 0 && segmentIndex < pts.length - 1) {
        const a = pts[segmentIndex];
        const b = pts[segmentIndex + 1];
        const horizontal = Math.abs(a[1] - b[1]) <= 1e-6;
        event.preventDefault();
        event.stopPropagation();
        setSelected({ type: 'edge', id: edgeId });
        setSelectedWaypoint(null);
        drag.current = {
          kind: 'edge-segment',
          id: event.pointerId,
          edgeId,
          segmentIndex,
          horizontal,
          baseCoord: horizontal ? a[1] : a[0],
          pointer: at,
          moved: false,
        };
        setMessage('');
        return;
      }
    }
    const node = present.nodes.find(({ id }) => id === nodeId);
    if (node) {
      setSelectedWaypoint(null);
      if (tool === 'select' && event.shiftKey) {
        setSelected(objectSelection(selectionIds.has(node.id) ? selectedIds.filter((id) => id !== node.id) : [...selectedIds, node.id]));
        setEditing(null);
        setDimensions(null);
        setMessage('');
        return;
      }
      const activeIds = tool === 'select' && selectionIds.has(node.id) ? selectedIds : [node.id];
      setSelected(objectSelection(activeIds));
      if (tool === 'connect') return;
      const isLabel = target.classList.contains('object-canvas-label');
      if (tool === 'label' && !isLabel) {
        editTag(node);
        return;
      }
      setEditing(null);
      setDimensions(null);
      const kind = tool === 'label' ? 'label' : 'node';
      const origin: Point = kind === 'label' ? labelPoint(node) : [node.x, node.y];
      drag.current = { kind, id: event.pointerId, nodeId: node.id, nodeIds: activeIds, pointer: at, origin, moved: false };
      target.setPointerCapture(event.pointerId);
      setMessage('');
    } else if (edgeId) {
      if (tool === 'connect') {
        const projected = projectPointToEdge(present, edgeId, graphPoint(camera, at));
        if (projected) {
          if (source) {
            const id = makeGraphId('edge');
            const next = branchFromEdge(present, edgeId, projected.point, source, id);
            if (next !== present) {
              commit(next);
              setSource(null);
              setBranchSource(null);
              setPointer(null);
              setSelected({ type: 'edge', id });
              setMessage('Ответвление добавлено.');
              return;
            }
            setMessage('Выберите совместимую линию для ответвления.');
            return;
          }
          setBranchSource({ edgeId, point: projected.point });
          setMessage('Выберите порт для ответвления от линии.');
          return;
        }
      }
      setSelected({ type: 'edge', id: edgeId });
      setSelectedWaypoint(null);
      setBranchSource(null);
      setEditing(null);
      setDimensions(null);
      setMessage('');
    } else {
      const baseIds = tool === 'select' && event.shiftKey ? selectedIds : [];
      setSelected(objectSelection(baseIds));
      setSelectedWaypoint(null);
      setBranchSource(null);
      setEditing(null);
      setDimensions(null);
      setSource(null);
      setPointer(null);
      setMessage('');
      if (tool === 'select') {
        drag.current = { kind: 'marquee', id: event.pointerId, pointer: at, baseIds, moved: false };
        stageElement.setPointerCapture(event.pointerId);
      }
    }
  }

  function dragNodeOrLabel(active: Extract<Drag, { origin: Point }>, at: Point) {
    const x = active.origin[0] + (at[0] - active.pointer[0]) / camera.scale;
    const y = active.origin[1] + (at[1] - active.pointer[1]) / camera.scale;
    const snap = active.kind === 'node' && snapToGrid;
    const point: Point = snap ? [Math.round(x / gridStep) * gridStep, Math.round(y / gridStep) * gridStep] : [x, y];
    return active.kind === 'label' ? moveLabel(present, active.nodeId, point)
      : moveNodes(present, active.nodeIds, [point[0] - active.origin[0], point[1] - active.origin[1]]);
  }

  function dragEdgeSegment(active: Extract<Drag, { kind: 'edge-segment' }>, at: Point) {
    const raw = active.baseCoord + (active.horizontal ? (at[1] - active.pointer[1]) : (at[0] - active.pointer[0])) / camera.scale;
    const coord = snapToGrid ? Math.round(raw / gridStep) * gridStep : raw;
    return moveEdgeSegment(present, active.edgeId, active.segmentIndex, coord);
  }

  function dragWaypoint(active: Extract<Drag, { kind: 'waypoint' }>, at: Point, normalize: boolean) {
    const raw = graphPoint(camera, at);
    const point: Point = snapToGrid ? [Math.round(raw[0] / gridStep) * gridStep, Math.round(raw[1] / gridStep) * gridStep] : raw;
    return moveEdgeWaypoint(present, active.edgeId, active.index, point, normalize);
  }

  function onStagePointerMove(event: PointerEvent<HTMLDivElement>) {
    const at = localPoint(event, event.currentTarget);
    const active = drag.current;
    if (!active && (source || branchSource)) setPointer(graphPoint(camera, at));
    if (!active || active.id !== event.pointerId) return;
    const dx = at[0] - active.pointer[0];
    const dy = at[1] - active.pointer[1];
    if (active.kind === 'pan') {
      setManualCamera({ ...active.base, x: active.base.x + dx, y: active.base.y + dy });
      return;
    }
    if (active.kind === 'connect-port' || active.kind === 'reconnect-edge') {
      if (active.moved || Math.hypot(dx, dy) >= 3) {
        if (!active.moved) event.currentTarget.setPointerCapture(event.pointerId);
        active.moved = true;
        setActiveDragKind(active.kind);
        setPointer(graphPoint(camera, at));
      }
      return;
    }
    if (active.moved || Math.hypot(dx, dy) >= 3) {
      if (!active.moved && (active.kind === 'edge-segment' || active.kind === 'waypoint')) {
        event.currentTarget.setPointerCapture(event.pointerId);
        setActiveDragKind(active.kind);
      }
      active.moved = true;
      if (active.kind === 'marquee') setMarquee([Math.min(at[0], active.pointer[0]), Math.min(at[1], active.pointer[1]), Math.abs(dx), Math.abs(dy)]);
      else if (active.kind === 'edge-segment') setPreview(dragEdgeSegment(active, at));
      else if (active.kind === 'waypoint') setPreview(dragWaypoint(active, at, false));
      else setPreview(dragNodeOrLabel(active, at));
    }
  }

  function onStagePointerUp(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const at = localPoint(event, event.currentTarget);
    const worldAt = graphPoint(camera, at);
    if (active.kind === 'marquee' && active.moved) {
      const from = graphPoint(camera, active.pointer);
      setSelected(objectSelection([...active.baseIds, ...marqueeSelection(present, from, worldAt)]));
    } else if (active.kind === 'node' || active.kind === 'label') {
      if (active.moved) commit(dragNodeOrLabel(active, at));
      else if (active.kind === 'label') {
        const node = present.nodes.find(({ id }) => id === active.nodeId);
        if (node) editTag(node);
      }
    } else if (active.kind === 'edge-segment' && active.moved) {
      commit(dragEdgeSegment(active, at));
    } else if (active.kind === 'waypoint' && active.moved) {
      commit(dragWaypoint(active, at, true));
    } else if (active.kind === 'connect-port' && active.moved) {
      const targetPort = findPortAt(present, worldAt, 14 / camera.scale);
      if (targetPort && canConnect(present, active.origin, targetPort)) {
        const id = makeGraphId('edge');
        commit(connectPorts(present, active.origin, targetPort, id));
        setSelected({ type: 'edge', id });
        setMessage('Связь добавлена.');
      } else {
        setMessage('Перетащите соединение на совместимый порт другого объекта.');
      }
    } else if (active.kind === 'reconnect-edge' && active.moved) {
      const targetPort = findPortAt(present, worldAt, 14 / camera.scale);
      if (targetPort && canReconnectEdge(present, active.edgeId, active.end, targetPort)) {
        commit(reconnectEdgeEndpoint(present, active.edgeId, active.end, targetPort));
        setMessage('Конец связи переподключён.');
      } else {
        setMessage('Выберите совместимый порт для переподключения.');
      }
    }
    resetGesture();
  }

  function useMinimap(event: PointerEvent<SVGSVGElement>) {
    const screenToMap = event.currentTarget.getScreenCTM()?.inverse();
    if (!screenToMap) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(screenToMap);
    setManualCamera(centerCamera(camera.scale, [
      Math.max(sheetX, Math.min(sheetX + sheetWidth, point.x)),
      Math.max(sheetY, Math.min(sheetY + sheetHeight, point.y)),
    ], size));
  }

  const decorations = useMemo(() => edgeDecorations(displayed), [displayed]);
  const activeConnectDrag = drag.current?.kind === 'connect-port' && drag.current.moved ? drag.current.origin : null;
  const activeReconnectDrag = drag.current?.kind === 'reconnect-edge' && drag.current.moved ? drag.current : null;
  const reconnectOtherEndpoint = activeReconnectDrag
    ? (() => {
      const edge = present.edges.find(({ id }) => id === activeReconnectDrag.edgeId);
      return edge ? (activeReconnectDrag.end === 'from' ? edge.to : edge.from) : null;
    })()
    : null;
  const highlightOrigin = branchSource?.point
    ?? (activeConnectDrag ? endpointPoint(displayed, activeConnectDrag) : null)
    ?? (reconnectOtherEndpoint ? endpointPoint(displayed, reconnectOtherEndpoint) : null)
    ?? (source && endpointPoint(displayed, source));
  const showAllPorts = effectiveTool === 'connect' || activeDragKind === 'connect-port' || activeDragKind === 'reconnect-edge' || branchSource !== null;
  const minimapOrigin = graphPoint(camera, [0, 0]);
  const minimapEnd = graphPoint(camera, size);
  const modeMessage = branchSource
    ? 'Выберите совместимый порт для ответвления'
    : tool === 'connect'
      ? source ? 'Выберите второй порт или линию' : 'Выберите порт или перетащите между портами'
      : tool === 'label' ? 'Нажмите подпись для редактирования или перетащите её' : '';

  return <div className="object-canvas" onKeyDown={onCanvasKey} data-equipment={layers.equipment}
    data-links={layers.links} data-labels={layers.labels} data-audit={layers.audit}>
    <div className={`object-canvas-stage tool-${effectiveTool}${panning ? ' is-panning' : ''}${catalogHover ? ' is-receiving-symbol' : ''}`}
      ref={stage} role="region" tabIndex={0} aria-label="Холст схемы" data-tool={effectiveTool}
      onPointerDown={onStagePointerDown} onPointerMove={onStagePointerMove} onPointerUp={onStagePointerUp}
      onPointerCancel={resetGesture} onLostPointerCapture={resetGesture}
      onPointerEnter={() => { stageHover.current = true; }}
      onPointerLeave={() => {
        stageHover.current = false;
        if (!drag.current) setPointer(null);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(UGO_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setCatalogHover(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setCatalogHover(false);
      }}
      onDrop={(event) => {
        const kind = event.dataTransfer.getData(UGO_DRAG_TYPE);
        setCatalogHover(false);
        if (!isSymbolKind(kind)) return;
        event.preventDefault();
        insertNode(kind, graphPoint(camera, localPoint(event, event.currentTarget)));
        event.currentTarget.focus({ preventScroll: true });
      }}>
      <svg className="object-canvas-scene" xmlns="http://www.w3.org/2000/svg" aria-label="Объекты и связи схемы">
        <defs>
          <pattern id={patternId} width={gridStep} height={gridStep} patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r=".65" fill="var(--canvas-dot)" />
          </pattern>
          <marker id={arrowId} viewBox="0 0 8 8" refX="7.5" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="m1 1 6 3-6 3Z" fill="#455049" />
          </marker>
        </defs>
        <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.scale})`}>
          <rect className="object-canvas-sheet" x={sheetX} y={sheetY} width={sheetWidth} height={sheetHeight} vectorEffect="non-scaling-stroke" />
          {showGrid && camera.scale >= 0.62 && <rect x={sheetX} y={sheetY} width={sheetWidth} height={sheetHeight} fill={`url(#${patternId})`} pointerEvents="none" />}
          {displayed.edges.map((edge) => {
            const route = routeEdge(displayed, edge);
            const points = toPolyline(route);
            const edgeSelected = selectedEdge?.id === edge.id;
            const label = edge.kind === 'process_flow' ? 'Поток' : 'Связь с прибором';
            const direction = edgeDirection(edge);
            const dasharray = edge.line_style === 'dashed' ? '6 4' : edge.line_style === 'dotted' ? '2 3' : undefined;
            const strokeWidth = edgeSelected ? Math.max(edge.stroke_width ?? 2, 2.5) : (edge.stroke_width ?? 2);
            return <g key={edge.id} data-edge-id={edge.id} data-kind={edge.kind}
              data-routing={edge.routing ?? 'auto'} data-direction={direction}
              className={edgeSelected ? 'object-canvas-edge is-selected' : 'object-canvas-edge'}
              tabIndex={effectiveTool === 'select' ? 0 : -1} role="button" aria-label={`${label} ${edge.id}`} aria-pressed={edgeSelected}
              onDoubleClick={(event) => {
                if (effectiveTool !== 'select' || !stage.current) return;
                event.stopPropagation();
                const world = graphPoint(camera, localPoint(event, stage.current));
                const next = insertEdgeWaypoint(present, edge.id, world);
                if (next !== present) {
                  commit(next);
                  setMessage('Точка маршрута добавлена.');
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setSelected({ type: 'edge', id: edge.id });
                  setSelectedWaypoint(null);
                }
              }}>
              <polyline points={points} className="object-canvas-edge-target" vectorEffect="non-scaling-stroke" />
              <polyline points={points} className="object-canvas-edge-line" vectorEffect="non-scaling-stroke"
                style={{ strokeWidth, strokeDasharray: dasharray }}
                markerStart={direction === 'backward' || direction === 'both' ? `url(#${arrowId})` : undefined}
                markerEnd={direction === 'forward' || direction === 'both' ? `url(#${arrowId})` : undefined} />
              {edgeSelected && effectiveTool === 'select' && route.slice(0, -1).map((startPt, segIndex) => {
                const endPt = route[segIndex + 1];
                const horizontal = Math.abs(startPt[1] - endPt[1]) <= 1e-6;
                return <line key={segIndex} x1={startPt[0]} y1={startPt[1]} x2={endPt[0]} y2={endPt[1]}
                  data-segment-index={segIndex}
                  className={`object-canvas-segment-handle ${horizontal ? 'is-horizontal' : 'is-vertical'}`}
                  vectorEffect="non-scaling-stroke" />;
              })}
            </g>;
          })}
          {decorations.crossings.map(({ point: [cx, cy] }, idx) => (
            <g key={`cross-${idx}`} className="object-canvas-crossing-group" pointerEvents="none">
              <line x1={cx - 6} y1={cy} x2={cx + 6} y2={cy} className="object-canvas-crossing-gap" vectorEffect="non-scaling-stroke" />
              <path d={`M ${cx - 6} ${cy} A 6 6 0 0 1 ${cx + 6} ${cy}`} className="object-canvas-crossing" vectorEffect="non-scaling-stroke" />
            </g>
          ))}
          {decorations.junctions.map(([jx, jy], idx) => (
            <circle key={`junc-${idx}`} cx={jx} cy={jy} r={3.6 / Math.max(camera.scale, 0.5)}
              className="object-canvas-junction" vectorEffect="non-scaling-stroke" pointerEvents="none" />
          ))}
          {highlightOrigin && pointer && <polyline className="object-canvas-link-preview" points={toPolyline(orthogonalRoute(highlightOrigin, pointer))} vectorEffect="non-scaling-stroke" />}
          {displayed.nodes.map((node) => {
            const [labelX, labelY] = labelPoint(node);
            const nodeSelected = selectionIds.has(node.id);
            const portsVisible = showAllPorts || (effectiveTool === 'select' && hoveredNodeId === node.id);
            return <g key={node.id} className={nodeSelected ? 'object-canvas-node is-selected' : 'object-canvas-node'} data-node-id={node.id} data-kind={node.kind}
              role={tool === 'connect' ? undefined : 'button'} tabIndex={effectiveTool === 'select' || effectiveTool === 'label' ? 0 : -1}
              aria-label={`${symbols[node.kind].name} ${node.tag}`} aria-pressed={tool === 'connect' ? undefined : nodeSelected}
              onPointerEnter={() => setHoveredNodeId(node.id)}
              onPointerLeave={() => setHoveredNodeId((current) => (current === node.id ? null : current))}
              onDoubleClick={() => { if (effectiveTool === 'select' || effectiveTool === 'label') editTag(node); }}
              onKeyDown={(event) => {
                if (event.currentTarget !== event.target || (event.key !== 'Enter' && event.key !== ' ')) return;
                event.preventDefault();
                if (event.shiftKey && tool === 'select') {
                  setSelected(objectSelection(nodeSelected ? selectedIds.filter((id) => id !== node.id) : [...selectedIds, node.id]));
                  return;
                }
                setSelected({ type: 'node', id: node.id });
                if (tool === 'label' || event.key === 'Enter') editTag(node);
              }}>
              <SymbolBody node={node} className="object-canvas-shape" fill={symbols[node.kind].fill} vectorEffect="non-scaling-stroke" />
              <text className="object-canvas-label" x={labelX} y={labelY} textAnchor="middle" dominantBaseline="central">{node.tag}</text>
              {portsVisible && nodePorts(node).map(({ id, point }) => {
                const endpoint = { node_id: node.id, port_id: id };
                const activeOrigin = activeConnectDrag ?? source;
                const isSource = Boolean(activeOrigin && sameEndpoint(activeOrigin, endpoint));
                const incompatible = branchSource
                  ? !canBranchToPort(present, branchSource.edgeId, endpoint)
                  : activeReconnectDrag
                    ? !canReconnectEdge(present, activeReconnectDrag.edgeId, activeReconnectDrag.end, endpoint)
                    : Boolean(activeOrigin && !isSource && !canConnect(present, activeOrigin, endpoint));
                return <circle key={id} role="button" tabIndex={0} aria-pressed={isSource} aria-label={`${node.tag} · ${portNames[id]}`}
                  data-node={node.id} data-port-id={id} className={`object-canvas-port${isSource ? ' is-source' : ''}${incompatible ? ' is-incompatible' : ''}`}
                  cx={point[0]} cy={point[1]} r={5 / camera.scale} vectorEffect="non-scaling-stroke"
                  onPointerDown={(event) => {
                    if (event.button !== 0 || (effectiveTool !== 'connect' && effectiveTool !== 'select')) return;
                    if (branchSource) {
                      event.stopPropagation();
                      return;
                    }
                    if (!stage.current) return;
                    event.stopPropagation();
                    drag.current = { kind: 'connect-port', id: event.pointerId, origin: endpoint, pointer: localPoint(event, stage.current), moved: false };
                  }}
                  onClick={(event) => { event.stopPropagation(); pickPort(endpoint); }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    event.stopPropagation();
                    pickPort(endpoint);
                  }}>
                  <title>{portNames[id]}</title>
                </circle>;
              })}
            </g>;
          })}
          {selectedEdge && effectiveTool === 'select' && (() => {
            const activeEdge = displayed.edges.find(({ id }) => id === selectedEdge.id);
            if (!activeEdge) return null;
            const activeRoute = routeEdge(displayed, activeEdge);
            return <g className="object-canvas-edge-handles">
              {activeEdge.routing === 'manual' && (activeEdge.waypoints ?? []).map((wp, wpIndex) => {
                const half = 4.5 / camera.scale;
                const wpSelected = selectedWaypoint?.edgeId === activeEdge.id && selectedWaypoint.index === wpIndex;
                return <rect key={wpIndex} x={wp[0] - half} y={wp[1] - half} width={half * 2} height={half * 2}
                  data-handle-edge-id={activeEdge.id} data-waypoint-index={wpIndex}
                  className={wpSelected ? 'object-canvas-waypoint is-selected' : 'object-canvas-waypoint'}
                  vectorEffect="non-scaling-stroke"
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    commit(removeEdgeWaypoint(present, activeEdge.id, wpIndex));
                    setSelectedWaypoint(null);
                    setMessage('Точка маршрута удалена.');
                  }} />;
              })}
              {activeRoute.length >= 2 && <>
                <circle cx={activeRoute[0][0]} cy={activeRoute[0][1]} r={5 / camera.scale}
                  data-handle-edge-id={activeEdge.id} data-edge-handle="from"
                  className="object-canvas-edge-handle" vectorEffect="non-scaling-stroke">
                  <title>Переподключить начало</title>
                </circle>
                <circle cx={activeRoute[activeRoute.length - 1][0]} cy={activeRoute[activeRoute.length - 1][1]} r={5 / camera.scale}
                  data-handle-edge-id={activeEdge.id} data-edge-handle="to"
                  className="object-canvas-edge-handle" vectorEffect="non-scaling-stroke">
                  <title>Переподключить конец</title>
                </circle>
              </>}
            </g>;
          })()}
          {evidence && <rect className="object-canvas-evidence" x={evidence[0]} y={evidence[1]}
            width={Math.max(evidence[2], 3 / camera.scale)} height={Math.max(evidence[3], 3 / camera.scale)} vectorEffect="non-scaling-stroke" />}
        </g>
      </svg>
      {marquee && <div className="object-canvas-marquee" aria-hidden="true"
        style={{ left: marquee[0], top: marquee[1], width: marquee[2], height: marquee[3] }} />}
      {!present.nodes.length && <div className="object-canvas-empty">
        <strong>На листе пока нет объектов</strong>
        {onOpenCatalog && <button className="button" type="button" onPointerDown={(event) => event.stopPropagation()} onClick={onOpenCatalog}>Открыть библиотеку УГО</button>}
      </div>}
    </div>

    <div className="object-canvas-view-tools" role="group" aria-label="Вид схемы">
      <button type="button" title="Уменьшить масштаб" aria-label="Уменьшить масштаб" disabled={camera.scale <= MIN_SCALE}
        onClick={() => setManualCamera(zoomCamera(camera, .8, [size[0] / 2, size[1] / 2]))}>−</button>
      <span className="object-canvas-scale">{Math.max(.01, Math.round(camera.scale * 10000) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}%</span>
      <button type="button" title="Увеличить масштаб" aria-label="Увеличить масштаб" disabled={camera.scale >= MAX_SCALE}
        onClick={() => setManualCamera(zoomCamera(camera, 1.25, [size[0] / 2, size[1] / 2]))}>+</button>
      <button type="button" title="Показать весь лист" aria-label="Показать весь лист" onClick={() => setManualCamera(fitCamera(present.viewport, size, MAX_SCALE))}><CanvasIcon name="fit" /></button>
      <button type="button" title="Показать все объекты" aria-label="Показать все объекты" onClick={() => setManualCamera(fitCamera(layoutBounds, size, 1.55))}><CanvasIcon name="content" /></button>
      {evidence && <button type="button" title="Показать область замечания" aria-label="Показать область замечания" onClick={() => setManualCamera(fitCamera(evidence, size, 3))}><CanvasIcon name="target" /></button>}
      {onFullscreen && <button type="button" title="Полноэкранный режим" aria-label="Полноэкранный режим" onClick={onFullscreen}><CanvasIcon name="expand" /></button>}
    </div>

    <div className="object-canvas-save-actions">
      {dirty && <span className="object-canvas-dirty">Есть изменения</span>}
      <button className="button button-primary object-canvas-save" type="button" disabled={!dirty || saving} onClick={() => void save()}>
        <CanvasIcon name="save" /><span>{saving ? 'Сохранение…' : 'Сохранить версию'}</span>
      </button>
    </div>

    {editing && <form className="object-canvas-tag-editor" onSubmit={(event) => {
      event.preventDefault();
      if (!isValidTag(editing.value)) return;
      commit(setTag(present, editing.id, editing.value));
      setEditing(null);
      stage.current?.focus({ preventScroll: true });
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setEditing(null);
      stage.current?.focus({ preventScroll: true });
    }}>
      <label>Тег объекта
        <input autoFocus value={editing.value} maxLength={32} onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setEditing({ ...editing, value: event.target.value })}
          aria-invalid={Boolean(editing.value && !isValidTag(editing.value))} aria-describedby={editing.value && !isValidTag(editing.value) ? `tag-help-${sourceGraphicId}` : undefined} />
      </label>
      <div className="object-canvas-tag-actions">
        {selectedNode?.label && <button type="button" className="button" onClick={() => commit(moveLabel(present, selectedNode.id, null))}>Подпись в центр</button>}
        <button type="button" className="button" onClick={() => setEditing(null)}>Отмена</button>
        <button type="submit" className="button button-primary" disabled={!isValidTag(editing.value)}>Применить</button>
      </div>
      {editing.value && !isValidTag(editing.value) && <small id={`tag-help-${sourceGraphicId}`}>Допустимы буквы, цифры, дефис и подчёркивание.</small>}
    </form>}

    {dimensions && resizedNode && <form className="object-canvas-tag-editor" aria-label="Размеры объекта" onSubmit={(event) => {
      event.preventDefault();
      if (!canResize || !resized) return;
      commit(resized);
      setDimensions(null);
      stage.current?.focus({ preventScroll: true });
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setDimensions(null);
      stage.current?.focus({ preventScroll: true });
    }}>
      <div className="object-canvas-dimensions-fields">
        <label>{singleDimension ? 'Диаметр' : 'Ширина'}
          <input type="number" step="any" min={singleDimension ? .002 : .001} autoFocus value={dimensions.width}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDimensions({
              ...dimensions, width: event.target.value, height: singleDimension ? event.target.value : dimensions.height,
            })} />
        </label>
        {!singleDimension && <label>Высота
          <input type="number" step="any" min={.001} value={dimensions.height}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDimensions({ ...dimensions, height: event.target.value })} />
        </label>}
      </div>
      {!canResize && <small>Размеры должны помещаться на листе и сохранять привязки.</small>}
      <div className="object-canvas-tag-actions">
        <button type="button" className="button" onClick={() => setDimensions(null)}>Отмена</button>
        <button type="submit" className="button button-primary" disabled={!canResize}>Применить</button>
      </div>
    </form>}

    {tool === 'select' && !editing && !dimensions && selectedEdge && <div className="object-canvas-context object-canvas-edge-context" role="group" aria-label="Действия с выбранной связью">
      <button type="button" className="button" aria-pressed={branchSource?.edgeId === selectedEdge.id}
        onClick={() => {
          if (branchSource?.edgeId === selectedEdge.id) {
            setBranchSource(null);
            return;
          }
          const pts = routeEdge(present, selectedEdge);
          const midIndex = Math.max(0, Math.floor((pts.length - 1) / 2));
          const a = pts[midIndex];
          const b = pts[midIndex + 1] ?? a;
          setBranchSource({ edgeId: selectedEdge.id, point: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] });
          setMessage('Выберите совместимый порт для ответвления.');
        }}>
        Ответвление
      </button>
      {selectedEdge.routing === 'manual' && (selectedEdge.waypoints?.length ?? 0) > 0 && (
        <button type="button" className="button" onClick={() => {
          const idx = selectedWaypoint?.edgeId === selectedEdge.id
            ? selectedWaypoint.index
            : (selectedEdge.waypoints?.length ?? 1) - 1;
          commit(removeEdgeWaypoint(present, selectedEdge.id, idx));
          setSelectedWaypoint(null);
          setMessage('Точка маршрута удалена.');
        }}>
          Удалить точку
        </button>
      )}
      <button type="button" className="button" disabled={selectedEdge.routing !== 'manual'}
        onClick={() => {
          commit(resetEdgeRoute(present, selectedEdge.id));
          setSelectedWaypoint(null);
          setMessage('Маршрут сброшен на автоматический.');
        }}>
        Автомаршрут
      </button>
      <select aria-label="Направление стрелки" value={edgeDirection(selectedEdge)}
        onChange={(event) => commit(updateEdgeStyle(present, selectedEdge.id, { direction: event.target.value as EdgeDirection }))}>
        <option value="forward">→ Вперёд</option>
        <option value="backward">← Назад</option>
        <option value="both">↔ В обе стороны</option>
        <option value="none">— Без стрелки</option>
      </select>
      <select aria-label="Толщина линии" value={String(selectedEdge.stroke_width ?? 2)}
        onChange={(event) => commit(updateEdgeStyle(present, selectedEdge.id, { stroke_width: Number(event.target.value) as StrokeWidth }))}>
        <option value="1">1 px</option>
        <option value="2">2 px</option>
        <option value="3">3 px</option>
        <option value="4">4 px</option>
      </select>
      <select aria-label="Тип линии" value={selectedEdge.line_style ?? 'solid'}
        onChange={(event) => commit(updateEdgeStyle(present, selectedEdge.id, { line_style: event.target.value as LineStyle }))}>
        <option value="solid">Сплошная</option>
        <option value="dashed">Штриховая</option>
        <option value="dotted">Пунктирная</option>
      </select>
    </div>}

    {tool === 'select' && !editing && !dimensions && selectedIds.length > 0 && <div className="object-canvas-context" role="group" aria-label="Действия с выбранными объектами">
      {selectedNode ? <button type="button" title="Изменить размеры" onClick={() => setDimensions({
        id: selectedNode.id, width: String(selectedNode.width), height: String(selectedNode.height),
      })}><CanvasIcon name="size" />Размеры</button> : <>
        <span className="object-canvas-selection-count">Выбрано {selectedIds.length}</span>
        <button type="button" title="Выровнять по горизонтали" aria-label="Выровнять по горизонтали" onClick={() => alignSelection('horizontal')}><CanvasIcon name="align-horizontal" /></button>
        <button type="button" title="Выровнять по вертикали" aria-label="Выровнять по вертикали" onClick={() => alignSelection('vertical')}><CanvasIcon name="align-vertical" /></button>
      </>}
    </div>}

    <div className="object-canvas-toolbar" role="group" aria-label="Инструменты редактирования">
      {(['select', 'hand', 'connect'] as const).map((name) => <button key={name} type="button" aria-label={toolLabels[name]} title={name === 'hand' ? 'Рука (Пробел)' : toolLabels[name]}
        aria-pressed={effectiveTool === name} onClick={() => chooseTool(name)}><CanvasIcon name={name} /></button>)}
      {onOpenCatalog && <button type="button" aria-label="Быстрая библиотека УГО" title="Быстрая библиотека УГО" onClick={onOpenCatalog}><CanvasIcon name="library" /></button>}
      <button type="button" aria-label={toolLabels.label} title={toolLabels.label} aria-pressed={effectiveTool === 'label'} onClick={() => chooseTool('label')}><CanvasIcon name="label" /></button>
      <span className="object-canvas-divider" />
      <button type="button" aria-label="Отменить действие" title="Отменить действие (Ctrl+Z)" disabled={!history.past.length} onClick={() => changeHistory('undo')}><CanvasIcon name="undo" /></button>
      <button type="button" aria-label="Повторить действие" title="Повторить действие (Ctrl+Shift+Z)" disabled={!history.future.length} onClick={() => changeHistory('redo')}><CanvasIcon name="redo" /></button>
      {(selectedIds.length > 0 || selectedEdge) && <button type="button" aria-label="Удалить выбранное" title="Удалить выбранное (Delete)" onClick={removeSelection}><CanvasIcon name="delete" /></button>}
    </div>

    <div className="object-canvas-layers">
      <button className="button" type="button" aria-expanded={layersOpen} onClick={() => setLayersOpen(!layersOpen)}>Слои</button>
      {layersOpen && <fieldset><legend>Видимость на холсте</legend>
        {([['equipment', 'Оборудование'], ['links', 'Соединения'], ['labels', 'Обозначения'], ['audit', 'Аудит']] as const).map(([key, label]) => (
          <label key={key}><input type="checkbox" checked={layers[key]} onChange={(event) => setLayers({ ...layers, [key]: event.target.checked })} />{label}</label>
        ))}
      </fieldset>}
    </div>

    {showMinimap && <aside className="object-canvas-minimap" aria-label="Мини-карта">
      <button type="button" className="object-canvas-minimap-toggle" aria-expanded={!minimapCollapsed}
        aria-label={minimapCollapsed ? 'Развернуть мини-карту' : 'Свернуть мини-карту'}
        onClick={() => setMinimapCollapsed(!minimapCollapsed)}>
        <span>Мини-карта</span><span aria-hidden="true">{minimapCollapsed ? '+' : '−'}</span>
      </button>
      {!minimapCollapsed && <svg viewBox={present.viewport.join(' ')} className="object-canvas-minimap-image" tabIndex={0} role="region" aria-label="Навигация по листу"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          useMinimap(event);
        }} onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) useMinimap(event);
        }} onKeyDown={(event) => {
          const directions: Record<string, Point> = {
            ArrowLeft: [-sheetWidth / 10, 0], ArrowRight: [sheetWidth / 10, 0], ArrowUp: [0, -sheetHeight / 10], ArrowDown: [0, sheetHeight / 10],
          };
          const delta = directions[event.key];
          if (!delta) return;
          event.preventDefault();
          event.stopPropagation();
          const [x, y] = graphPoint(camera, [size[0] / 2, size[1] / 2]);
          setManualCamera(centerCamera(camera.scale, [x + delta[0], y + delta[1]], size));
        }}>
        <rect x={sheetX} y={sheetY} width={sheetWidth} height={sheetHeight} className="object-canvas-minimap-paper" />
        {displayed.edges.map((edge) => <polyline key={edge.id} points={toPolyline(routeEdge(displayed, edge))} fill="none" stroke="#8a8a82" vectorEffect="non-scaling-stroke" />)}
        {displayed.nodes.map((node) => <SymbolBody key={node.id} node={node} fill="#888578" />)}
        {evidence && <rect className="object-canvas-evidence" x={evidence[0]} y={evidence[1]} width={evidence[2]} height={evidence[3]} vectorEffect="non-scaling-stroke" />}
        <rect className="object-canvas-minimap-visible" x={minimapOrigin[0]} y={minimapOrigin[1]}
          width={minimapEnd[0] - minimapOrigin[0]} height={minimapEnd[1] - minimapOrigin[1]} vectorEffect="non-scaling-stroke" />
      </svg>}
    </aside>}
    {(message || modeMessage || saveError) && <p className="object-canvas-status" role={saveError ? 'alert' : 'status'}>{saveError || message || modeMessage}</p>}
  </div>;
}
