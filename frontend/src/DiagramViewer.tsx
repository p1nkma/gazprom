import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SyntheticEvent,
} from 'react'
import './viewer-handoff.css'

type Point = readonly [x: number, y: number]
type Bounds = readonly [x: number, y: number, width: number, height: number]
export type DiagramRegion = [x: number, y: number, width: number, height: number]

export type DiagramViewerProps = {
  source: string | null
  kind?: 'raster_pixels' | 'svg_viewbox'
  viewport?: Bounds | null
  evidence?: Bounds | null
  selection?: DiagramRegion | null
  onSelectRegion?: (region: DiagramRegion | null) => void
  onOpenProperties?: () => void
  onOpenCatalog?: () => void
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  alt?: string
  subtitle?: string
  modeActionLabel?: string
  onModeAction?: () => void
  secondaryActionLabel?: string
  onSecondaryAction?: () => void
}

type ImageSize = { source: string; width: number; height: number }
type Drag = { pointerId: number; start: Point; end: Point }
const STAGE_PADDING = 24
const MIN_ZOOM = 0.05
const MAX_ZOOM = 8
const FULL_FRAME: Bounds = [0, 0, 1, 1]

function clamp(value: number, lower: number, upper: number) {
  return Math.max(lower, Math.min(upper, value))
}

export function pointInImage(
  clientX: number,
  clientY: number,
  displayed: { left: number; top: number; width: number; height: number },
  width: number,
  height: number,
): Point {
  if (displayed.width <= 0 || displayed.height <= 0) return [0, 0]
  return [
    clamp((clientX - displayed.left) / displayed.width, 0, 1) * width,
    clamp((clientY - displayed.top) / displayed.height, 0, 1) * height,
  ]
}

function snapPixel(value: number) {
  const rounded = Math.round(value)
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(value)) * 8
  return Math.abs(value - rounded) <= tolerance ? rounded : value
}

export function regionFromPoints(
  start: Point,
  end: Point,
  width: number,
  height: number,
): DiagramRegion | null {
  const x = Math.floor(snapPixel(clamp(Math.min(start[0], end[0]), 0, width)))
  const y = Math.floor(snapPixel(clamp(Math.min(start[1], end[1]), 0, height)))
  const right = Math.ceil(snapPixel(clamp(Math.max(start[0], end[0]), 0, width)))
  const bottom = Math.ceil(snapPixel(clamp(Math.max(start[1], end[1]), 0, height)))
  if (Math.abs(start[0] - end[0]) < 1 || Math.abs(start[1] - end[1]) < 1) {
    return null
  }
  return right > x && bottom > y ? [x, y, right - x, bottom - y] : null
}

function overlayStyle(bounds: Bounds, viewport: Bounds, scale: number): CSSProperties {
  return {
    left: (bounds[0] - viewport[0]) * scale,
    top: (bounds[1] - viewport[1]) * scale,
    width: Math.max(1, bounds[2] * scale),
    height: Math.max(1, bounds[3] * scale),
  }
}

function visibleFrame(stage: HTMLDivElement, paper: HTMLDivElement): Bounds {
  const stageRect = stage.getBoundingClientRect()
  const imageRect = paper.getBoundingClientRect()
  if (!imageRect.width || !imageRect.height) return FULL_FRAME

  const [left, top] = pointInImage(stageRect.left + stage.clientLeft, stageRect.top + stage.clientTop, imageRect, 1, 1)
  const [right, bottom] = pointInImage(
    stageRect.left + stage.clientLeft + stage.clientWidth,
    stageRect.top + stage.clientTop + stage.clientHeight,
    imageRect,
    1,
    1,
  )
  return [left, top, right - left, bottom - top]
}

function paperOffset(container: HTMLDivElement, sheet: HTMLDivElement): Point {
  const stageRect = container.getBoundingClientRect()
  const sheetRect = sheet.getBoundingClientRect()
  return [
    container.scrollLeft + sheetRect.left - stageRect.left - container.clientLeft,
    container.scrollTop + sheetRect.top - stageRect.top - container.clientTop,
  ]
}

function centerPaper(container: HTMLDivElement, sheet: HTMLDivElement) {
  const [offsetX, offsetY] = paperOffset(container, sheet)
  const sheetRect = sheet.getBoundingClientRect()
  container.scrollTo({
    left: Math.max(0, offsetX + (sheetRect.width - container.clientWidth) / 2),
    top: Math.max(0, offsetY + (sheetRect.height - container.clientHeight) / 2),
  })
}

function ViewerIcon({ name }: { name: 'layers' | 'properties' | 'catalog' | 'hand' | 'expand' | 'collapse' }) {
  const path = {
    layers: 'm2 6 6-3 6 3-6 3-6-3Zm0 3 6 3 6-3M2 12l6 3 6-3',
    properties: 'M2 4h3m4 0h5M2 8h7m4 0h1M2 12h1m4 0h7M5 2.5v3m4 1v3m-6 1v3',
    catalog: 'm2.5 5 5.5-3 5.5 3v6L8 14l-5.5-3V5Zm0 0L8 8l5.5-3M8 8v6',
    hand: 'M6 8V3.5a1 1 0 0 1 2 0V7 2.5a1 1 0 0 1 2 0V7 4a1 1 0 0 1 2 0v3.5-2a1 1 0 0 1 2 0V10a4 4 0 0 1-4 4H8c-1 0-2-.5-2.7-1.3L2.5 9.5a1.2 1.2 0 0 1 1.8-1.6L6 9.4',
    expand: 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4',
    collapse: 'M2 6h4V2m4 0v4h4m0 4h-4v4m-4 0v-4H2',
  }[name]
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
}

function insideFrame(bounds: DiagramRegion, width: number, height: number) {
  const [x, y, boxWidth, boxHeight] = bounds
  return bounds.every(Number.isSafeInteger) && x >= 0 && y >= 0 &&
    boxWidth > 0 && boxHeight > 0 && x + boxWidth <= width && y + boxHeight <= height
}

function RegionFields({
  region, width, height, onSelect,
}: {
  region: DiagramRegion | null
  width: number
  height: number
  onSelect: (value: DiagramRegion) => void
}) {
  const [values, setValues] = useState<(number | '')[]>(region ?? [0, 0, '', ''])
  const parsed = values.map(value => value === '' ? NaN : value) as DiagramRegion
  const canApply = insideFrame(parsed, width, height)
  const fields = [
    { label: 'X', min: 0, max: width - 1 },
    { label: 'Y', min: 0, max: height - 1 },
    { label: 'Ширина', min: 1, max: width },
    { label: 'Высота', min: 1, max: height },
  ]
  return (
    <div className="viewer-region-fields" role="group" aria-label="Область в пикселях исходного PNG">
      {fields.map((field, index) => (
        <label key={field.label}>
          <span>{field.label}</span>
          <input
            type="number"
            step={1}
            min={field.min}
            max={field.max}
            value={values[index]}
            onChange={event => {
              const next = event.target.value === '' ? '' : event.target.valueAsNumber
              setValues(previous => previous.map((value, i) => i === index ? next : value))
            }}
          />
        </label>
      ))}
      <button
        type="button"
        className="viewer-tool"
        disabled={!canApply}
        onClick={() => onSelect(parsed)}
      >
        Выделить
      </button>
    </div>
  )
}

export function DiagramViewer({
  source,
  kind = 'svg_viewbox',
  viewport = null,
  evidence = null,
  selection = null,
  onSelectRegion,
  onOpenProperties,
  onOpenCatalog,
  fullscreen = false,
  onToggleFullscreen,
  alt = 'Мнемосхема',
  subtitle,
  modeActionLabel,
  onModeAction,
  secondaryActionLabel,
  onSecondaryAction,
}: DiagramViewerProps) {
  const viewerRef = useRef<HTMLElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const minimap = useRef<HTMLSpanElement>(null)
  const layerToggle = useRef<HTMLButtonElement>(null)
  const layerPanelId = useId()
  const drag = useRef<Drag | null>(null)
  const pan = useRef<{ pointerId: number; pointer: Point; scroll: Point } | null>(null)
  const minimapDrag = useRef<{ pointerId: number; start: Point; offset: Point; moved: boolean } | null>(null)
  const stageHover = useRef(false)
  const pendingZoomRef = useRef<{ imagePoint: Point; anchor: Point } | null>(null)
  const pendingScaleRef = useRef<number | null>(null)
  const centeredSourceRef = useRef<string | null>(null)
  const pendingCenterRef = useRef(false)
  const localizedEvidenceRef = useRef<string>('')
  const [available, setAvailable] = useState({ width: 0, height: 0 })
  const [image, setImage] = useState<ImageSize | null>(null)
  const [failedSource, setFailedSource] = useState<string | null>(null)
  const [manualZoom, setManualZoom] = useState<number | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [hand, setHand] = useState(false)
  const [space, setSpace] = useState(false)
  const [panning, setPanning] = useState(false)
  const [centerTick, setCenterTick] = useState(0)
  const [draft, setDraft] = useState<DiagramRegion | null>(null)
  const [minimapFrame, setMinimapFrame] = useState<Bounds>(FULL_FRAME)
  const [layersOpen, setLayersOpen] = useState(false)
  const [showEvidence, setShowEvidence] = useState(true)
  const [showSelection, setShowSelection] = useState(true)
  const loaded = image !== null && image.source === source && source !== failedSource
  const bounds: Bounds | null = viewport ?? (loaded ? [0, 0, image.width, image.height] : null)
  const width = bounds?.[2] ?? 0
  const height = bounds?.[3] ?? 0
  const hasFrame = width > 0 && height > 0
  const canSelect = Boolean(loaded && hasFrame && onSelectRegion && kind === 'raster_pixels')
  const cropMode = selecting && canSelect
  const failed = Boolean(source && source === failedSource)
  const fit = hasFrame && available.width > STAGE_PADDING * 2 && available.height > STAGE_PADDING * 2
    ? Math.min((available.width - STAGE_PADDING * 2) / width, (available.height - STAGE_PADDING * 2) / height, kind === "svg_viewbox" ? 2 : 1)
    : 1
  const scale = manualZoom ?? fit
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const loadedRef = useRef(loaded)
  loadedRef.current = loaded
  const hasFrameRef = useRef(hasFrame)
  hasFrameRef.current = hasFrame

  useEffect(() => {
    centeredSourceRef.current = null
    pendingCenterRef.current = false
    pendingZoomRef.current = null
    pendingScaleRef.current = null
    localizedEvidenceRef.current = ''
  }, [source])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const measure = () => {
      setAvailable(previous => previous.width === element.clientWidth && previous.height === element.clientHeight
        ? previous
        : { width: element.clientWidth, height: element.clientHeight })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      if (!loadedRef.current || !hasFrameRef.current || !paper.current) return
      event.preventDefault()
      const stageRect = element.getBoundingClientRect()
      const paperRect = paper.current.getBoundingClientRect()
      const anchorX = event.clientX - stageRect.left - element.clientLeft
      const anchorY = event.clientY - stageRect.top - element.clientTop
      const currentScale = pendingScaleRef.current ?? scaleRef.current
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? 300
          : 1
      const factor = Math.exp(clamp(-event.deltaY * multiplier / 420, -2, 2))
      const nextScale = clamp(currentScale * factor, MIN_ZOOM, MAX_ZOOM)
      if (Math.abs(nextScale - currentScale) < 1e-9) return
      if (!pendingZoomRef.current) {
        const paperOffsetX = element.scrollLeft + paperRect.left - stageRect.left - element.clientLeft
        const paperOffsetY = element.scrollTop + paperRect.top - stageRect.top - element.clientTop
        pendingZoomRef.current = {
          imagePoint: [
            (element.scrollLeft + anchorX - paperOffsetX) / currentScale,
            (element.scrollTop + anchorY - paperOffsetY) / currentScale,
          ],
          anchor: [anchorX, anchorY],
        }
      } else {
        pendingZoomRef.current.anchor = [anchorX, anchorY]
      }
      pendingScaleRef.current = nextScale
      setManualZoom(nextScale)
    }
    element.addEventListener('wheel', handleWheel, { passive: false })

    const holdSpace = (event: globalThis.KeyboardEvent) => {
      if (event.code !== 'Space' || event.defaultPrevented) return
      const active = document.activeElement
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, select, button, [role="button"], [contenteditable], a')) return
      if (active instanceof Element && active.closest('input, textarea, select, button, [role="button"], [contenteditable], a')) return
      const inStage = stageHover.current || Boolean(element.contains(active))
      if (!inStage) return
      event.preventDefault()
      if (!event.repeat) setSpace(true)
    }
    const releaseSpace = (event: globalThis.KeyboardEvent) => {
      if (event.code === 'Space') setSpace(false)
    }
    const releaseOnBlur = () => setSpace(false)
    window.addEventListener('keydown', holdSpace)
    window.addEventListener('keyup', releaseSpace)
    window.addEventListener('blur', releaseOnBlur)
    return () => {
      element.removeEventListener('wheel', handleWheel)
      window.removeEventListener('keydown', holdSpace)
      window.removeEventListener('keyup', releaseSpace)
      window.removeEventListener('blur', releaseOnBlur)
    }
  }, [])

  useEffect(() => {
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      const target = event.target instanceof Element ? event.target : null
      const active = document.activeElement instanceof Element ? document.activeElement : null
      const isInput = Boolean(
        target?.closest('input, textarea, select, [contenteditable]') ||
        active?.closest('input, textarea, select, [contenteditable]'),
      )
      const inViewer = Boolean(
        viewerRef.current && ((target && viewerRef.current.contains(target)) || (active && viewerRef.current.contains(active))),
      )
      if (cropMode && (inViewer || !isInput)) {
        event.preventDefault()
        cancelDrag()
        setSelecting(false)
      } else if (layersOpen && (inViewer || !isInput)) {
        event.preventDefault()
        setLayersOpen(false)
        if (target?.closest('.viewer-layers')) layerToggle.current?.focus()
      } else if (hand && !isInput) {
        event.preventDefault()
        setHand(false)
      } else if (fullscreen && onToggleFullscreen && !isInput) {
        event.preventDefault()
        onToggleFullscreen()
      }
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [cropMode, layersOpen, hand, fullscreen, onToggleFullscreen])

  useLayoutEffect(() => {
    const pending = pendingZoomRef.current
    const container = stage.current
    const sheet = paper.current
    pendingZoomRef.current = null
    pendingScaleRef.current = null
    if (!pending || !container || !sheet || !loaded || !hasFrame) return
    const [offsetX, offsetY] = paperOffset(container, sheet)
    container.scrollTo({
      left: Math.max(0, offsetX + pending.imagePoint[0] * scale - pending.anchor[0]),
      top: Math.max(0, offsetY + pending.imagePoint[1] * scale - pending.anchor[1]),
    })
  }, [scale, loaded, hasFrame])

  const [evidenceX, evidenceY, evidenceWidth, evidenceHeight] = evidence ?? []
  const [originX, originY] = bounds ?? []
  const evidenceKey = evidence ? `${evidence[0]},${evidence[1]},${evidence[2]},${evidence[3]}` : ''

  useLayoutEffect(() => {
    const container = stage.current
    const sheet = paper.current
    if (!container || !sheet || !source || !loaded || !hasFrame || available.width <= 0 || available.height <= 0) {
      return
    }
    const needsInitialCenter = centeredSourceRef.current !== source
    const needsExplicitCenter = pendingCenterRef.current
    if (!needsInitialCenter && !needsExplicitCenter) return
    centeredSourceRef.current = source
    pendingCenterRef.current = false
    if (!needsExplicitCenter && evidenceKey) return
    centerPaper(container, sheet)
  }, [source, loaded, hasFrame, available.width, available.height, scale, centerTick, evidenceKey])

  useLayoutEffect(() => {
    if (!loaded || !evidenceKey) {
      if (!evidenceKey) localizedEvidenceRef.current = ''
      return
    }
    if (localizedEvidenceRef.current === evidenceKey) return
    const container = stage.current
    const sheet = paper.current
    if (!container || !sheet || evidenceX == null || evidenceY == null ||
        evidenceWidth == null || evidenceHeight == null || originX == null || originY == null) {
      return
    }
    localizedEvidenceRef.current = evidenceKey
    const [offsetX, offsetY] = paperOffset(container, sheet)
    container.scrollTo({
      left: Math.max(0, offsetX + (evidenceX - originX + evidenceWidth / 2) * scale - container.clientWidth / 2),
      top: Math.max(0, offsetY + (evidenceY - originY + evidenceHeight / 2) * scale - container.clientHeight / 2),
    })
  }, [evidenceKey, evidenceX, evidenceY, evidenceWidth, evidenceHeight, originX, originY, scale, loaded])

  function measureMinimap() {
    const container = stage.current
    const sheet = paper.current
    if (container && sheet) {
      const frame = visibleFrame(container, sheet)
      setMinimapFrame(previous => previous.every((value, index) => value === frame[index]) ? previous : frame)
    }
  }

  useLayoutEffect(measureMinimap, [available, loaded, width, height, scale, centerTick])

  function seekToNormalizedPoint(point: Point) {
    const container = stage.current
    const sheet = paper.current
    if (!container || !sheet) return
    const clamped: Point = [clamp(point[0], 0, 1), clamp(point[1], 0, 1)]
    const [offsetX, offsetY] = paperOffset(container, sheet)
    const imageRect = sheet.getBoundingClientRect()
    container.scrollTo({
      left: Math.max(0, offsetX + imageRect.width * clamped[0] - container.clientWidth / 2),
      top: Math.max(0, offsetY + imageRect.height * clamped[1] - container.clientHeight / 2),
    })
  }

  function startMinimapDrag(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    const overview = minimap.current
    if (!overview) return
    event.preventDefault()
    const point = pointInImage(event.clientX, event.clientY, overview.getBoundingClientRect(), 1, 1)
    const [vx, vy, vw, vh] = minimapFrame
    const inFrame = point[0] >= vx && point[0] <= vx + vw && point[1] >= vy && point[1] <= vy + vh
    const offset: Point = inFrame ? [vx + vw / 2 - point[0], vy + vh / 2 - point[1]] : [0, 0]
    minimapDrag.current = {
      pointerId: event.pointerId,
      start: [event.clientX, event.clientY],
      offset,
      moved: false,
    }
    if (!inFrame) seekToNormalizedPoint(point)
  }

  function moveMinimapDrag(event: PointerEvent<HTMLButtonElement>) {
    const active = minimapDrag.current
    const overview = minimap.current
    if (!active || active.pointerId !== event.pointerId || !overview) return
    if (!active.moved && Math.hypot(event.clientX - active.start[0], event.clientY - active.start[1]) >= 2) {
      active.moved = true
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    if (!active.moved) return
    const point = pointInImage(event.clientX, event.clientY, overview.getBoundingClientRect(), 1, 1)
    seekToNormalizedPoint([point[0] + active.offset[0], point[1] + active.offset[1]])
  }

  function endMinimapDrag(event: PointerEvent<HTMLButtonElement>) {
    if (minimapDrag.current?.pointerId === event.pointerId) {
      minimapDrag.current = null
    }
  }

  function seekMinimap(event: MouseEvent<HTMLButtonElement>) {
    if (event.detail !== 0) return
    seekToNormalizedPoint([0.5, 0.5])
  }

  function panMinimap(event: KeyboardEvent<HTMLButtonElement>) {
    const container = stage.current
    if (!container) return
    const step: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const direction = step[event.key]
    if (!direction) return

    event.preventDefault()
    container.scrollBy({ left: direction[0] * container.clientWidth / 4, top: direction[1] * container.clientHeight / 4 })
  }

  function applyManualZoom(next: number) {
    const clamped = clamp(next, MIN_ZOOM, MAX_ZOOM)
    const container = stage.current
    const sheet = paper.current
    if (container && sheet && loaded && hasFrame && Math.abs(clamped - scale) > 1e-9) {
      const anchorX = container.clientWidth / 2
      const anchorY = container.clientHeight / 2
      const [offsetX, offsetY] = paperOffset(container, sheet)
      pendingZoomRef.current = {
        imagePoint: [
          (container.scrollLeft + anchorX - offsetX) / scale,
          (container.scrollTop + anchorY - offsetY) / scale,
        ],
        anchor: [anchorX, anchorY],
      }
      pendingScaleRef.current = clamped
    }
    setManualZoom(clamped)
  }

  function adjustZoom(factor: number) {
    applyManualZoom(scale * factor)
  }

  function showFit() {
    pendingZoomRef.current = null
    pendingScaleRef.current = null
    pendingCenterRef.current = true
    setManualZoom(null)
    setCenterTick(tick => tick + 1)
  }

  function onImageLoad(event: SyntheticEvent<HTMLImageElement>) {
    if (!source) return
    const { naturalWidth, naturalHeight } = event.currentTarget
    setImage({ source, width: naturalWidth, height: naturalHeight })
    setFailedSource(current => current === source ? null : current)
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || !loaded || !hasFrame) return
    if (event.target instanceof Element && event.target.closest('button, input, textarea, select, a')) return
    const canPan = event.button === 1 || (event.button === 0 && (hand || space || !cropMode))
    if (!canPan) return
    const container = event.currentTarget
    event.preventDefault()
    container.focus({ preventScroll: true })
    container.setPointerCapture(event.pointerId)
    setPanning(true)
    pan.current = {
      pointerId: event.pointerId,
      pointer: [event.clientX, event.clientY],
      scroll: [container.scrollLeft, container.scrollTop],
    }
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const active = pan.current
    if (!active || active.pointerId !== event.pointerId) return
    event.currentTarget.scrollTo(
      active.scroll[0] + active.pointer[0] - event.clientX,
      active.scroll[1] + active.pointer[1] - event.clientY,
    )
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.pointerId === event.pointerId) {
      pan.current = null
      setPanning(false)
    }
  }

  function position(event: PointerEvent<HTMLDivElement>): Point {
    return pointInImage(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), width, height)
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!cropMode || space || event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const start = position(event)
    drag.current = { pointerId: event.pointerId, start, end: start }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDraft(null)
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    active.end = position(event)
    setDraft(regionFromPoints(active.start, active.end, width, height))
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    const selected = regionFromPoints(active.start, position(event), width, height)
    drag.current = null
    setDraft(null)
    if (selected) {
      onSelectRegion?.(selected)
      setSelecting(false)
    }
  }

  function cancelDrag() {
    drag.current = null
    setDraft(null)
  }

  const padX = loaded && hasFrame && available.width > 0
    ? Math.max(STAGE_PADDING, Math.round(available.width * 0.5) + 28)
    : STAGE_PADDING
  const padY = loaded && hasFrame && available.height > 0
    ? Math.max(STAGE_PADDING, Math.round(available.height * 0.5) + 28)
    : STAGE_PADDING
  const canvasStyle = loaded && hasFrame ? { padding: `${padY}px ${padX}px` } : undefined
  const sheetStyle = hasFrame ? { width: width * scale, height: height * scale } : undefined
  const region = draft ?? (showSelection ? selection : null)
  const units = kind === 'raster_pixels' ? 'px' : 'ед. SVG'
  const [visibleX, visibleY, visibleWidth, visibleHeight] = minimapFrame
  const showTopActions = Boolean(modeActionLabel || secondaryActionLabel || (fullscreen && onToggleFullscreen))
  const stageClass = [
    'viewer-stage',
    cropMode ? 'is-selecting' : '',
    loaded && hasFrame && !cropMode ? 'is-pannable' : '',
    hand || space ? 'is-panning' : '',
    panning ? 'is-dragging' : '',
  ].filter(Boolean).join(' ')

  return (
    <section
      ref={viewerRef}
      className="diagram-viewer"
      aria-label="Просмотр схемы"
    >
      {subtitle && <div className="viewer-toolbar">
        <div className="viewer-heading"><h2>{source ? alt : 'Схема'}</h2><p>{subtitle}</p></div>
      </div>}
      {cropMode && (
        <RegionFields
          key={selection?.join(',') ?? 'empty'}
          region={selection}
          width={width}
          height={height}
          onSelect={value => {
            onSelectRegion?.(value)
            setSelecting(false)
          }}
        />
      )}
      <div className="viewer-viewport">
        <div ref={stage} className={stageClass}
          tabIndex={0} role="region" aria-label="Холст схемы" onScroll={measureMinimap}
          onPointerEnter={() => { stageHover.current = true }}
          onPointerLeave={() => { stageHover.current = false }}
          onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan}
          onPointerCancel={endPan} onLostPointerCapture={endPan}
        >
          {source && !failed ? (
            <div className="viewer-canvas" style={canvasStyle}>
              <div
                className="viewer-paper"
                ref={paper}
                style={sheetStyle}
                onPointerDown={startDrag}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={cancelDrag}
                onLostPointerCapture={cancelDrag}
              >
                <img key={source} className="viewer-image" src={source} alt={alt} draggable={false}
                  onLoad={onImageLoad} onError={() => setFailedSource(source)} />
                {loaded && bounds && (
                  <>
                    {showEvidence && evidence && <div className="viewer-highlight" aria-hidden="true" style={overlayStyle(evidence, bounds, scale)} />}
                    {region && <div className="viewer-selection" aria-hidden="true" style={overlayStyle(region, bounds, scale)} />}
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="viewer-placeholder" role="status">
              {failed ? 'Не удалось открыть схему' : 'Откройте или загрузите схему'}
            </div>
          )}
        </div>
        {showTopActions && (
          <div className="viewer-top-actions" role="group" aria-label="Действия режима просмотра">
            {secondaryActionLabel && (
              <button type="button" className="viewer-tool" onClick={() => onSecondaryAction?.()}>
                {secondaryActionLabel}
              </button>
            )}
            {modeActionLabel && (
              <button type="button" className="viewer-tool viewer-tool-primary" onClick={() => onModeAction?.()}>
                {modeActionLabel}
              </button>
            )}
            {fullscreen && onToggleFullscreen && (
              <button type="button" className="viewer-tool" onClick={onToggleFullscreen}>
                <ViewerIcon name="collapse" /> Выйти из полноэкранного режима
              </button>
            )}
          </div>
        )}
        {source && loaded && hasFrame && (
          <>
            <div className="viewer-controls viewer-dock" role="group" aria-label="Инструменты просмотра">
              <button type="button" className="viewer-tool viewer-icon-tool" aria-label="Рука"
                title="Перемещать схему (Пробел)" aria-pressed={hand} onClick={() => {
                  cancelDrag()
                  setSelecting(false)
                  setHand(previous => !previous)
                }}>
                <ViewerIcon name="hand" />
              </button>
              {onSelectRegion && kind === 'raster_pixels' && (
                <button type="button" className={cropMode ? 'viewer-tool is-active' : 'viewer-tool'}
                  aria-pressed={cropMode} disabled={!canSelect}
                  onClick={() => {
                    cancelDrag()
                    setHand(false)
                    setSelecting(previous => !previous)
                  }}>
                  Выбрать область
                </button>
              )}
              {onOpenCatalog && <button type="button" className="viewer-tool viewer-icon-tool"
                aria-label="Быстрая библиотека УГО" title="Быстрая библиотека УГО" onClick={onOpenCatalog}>
                <ViewerIcon name="catalog" />
              </button>}
              <div className="viewer-zoom" role="group" aria-label="Масштаб">
                <button type="button" className="viewer-tool viewer-icon-tool" aria-label="Уменьшить масштаб"
                  onClick={() => adjustZoom(0.8)} disabled={!hasFrame || failed || scale <= MIN_ZOOM}>
                  −
                </button>
                <span className="viewer-scale" title={hasFrame ? `${width} × ${height} ${units}` : undefined}>
                  {hasFrame && !failed ? `${Math.round(scale * 100)}%` : '-'}
                </span>
                <button type="button" className="viewer-tool viewer-icon-tool" aria-label="Увеличить масштаб"
                  onClick={() => adjustZoom(1.25)} disabled={!hasFrame || failed || scale >= MAX_ZOOM}>
                  +
                </button>
              </div>
              <button type="button" className={manualZoom === null ? 'viewer-tool is-active' : 'viewer-tool'}
                aria-pressed={manualZoom === null} onClick={showFit} disabled={!hasFrame || failed}>
                По размеру
              </button>
              <button type="button" className={manualZoom === 1 ? 'viewer-tool is-active' : 'viewer-tool'}
                aria-label="Масштаб 1:1" aria-pressed={manualZoom === 1}
                onClick={() => applyManualZoom(1)} disabled={!hasFrame || failed}>
                1:1
              </button>
              {onToggleFullscreen && <button type="button" className="viewer-tool viewer-icon-tool"
                aria-label={fullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
                title={fullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'} onClick={onToggleFullscreen}>
                <ViewerIcon name={fullscreen ? 'collapse' : 'expand'} />
              </button>}
            </div>
            <div className="viewer-context-tools">
              <button type="button" className="viewer-tool" ref={layerToggle} aria-expanded={layersOpen}
                aria-controls={layersOpen ? layerPanelId : undefined} onClick={() => setLayersOpen(previous => !previous)}>
                <ViewerIcon name="layers" /> Слои
              </button>
              {layersOpen && <fieldset id={layerPanelId} className="viewer-layers" aria-label="Слои схемы">
                <label><input type="checkbox" checked={showEvidence} onChange={event => setShowEvidence(event.target.checked)} />Отметка аудита</label>
                {canSelect && <label><input type="checkbox" checked={showSelection} onChange={event => setShowSelection(event.target.checked)} />Выделенная область</label>}
              </fieldset>}
              {onOpenProperties && <button type="button" className="viewer-tool" onClick={onOpenProperties}>
                <ViewerIcon name="properties" /> Свойства
              </button>}
            </div>
            <button type="button" className="viewer-minimap" aria-label="Мини-карта"
              title="Мини-карта" onClick={seekMinimap} onKeyDown={panMinimap}
              onPointerDown={startMinimapDrag} onPointerMove={moveMinimapDrag}
              onPointerUp={endMinimapDrag} onPointerCancel={endMinimapDrag} onLostPointerCapture={endMinimapDrag}>
              <span ref={minimap} className="viewer-minimap-map"
                style={{ '--minimap-aspect': width / height } as CSSProperties}>
                <img src={source} alt="" draggable={false} />
                <span className="viewer-minimap-frame" aria-hidden="true" style={{
                  left: `${visibleX * 100}%`, top: `${visibleY * 100}%`,
                  width: `${visibleWidth * 100}%`, height: `${visibleHeight * 100}%`,
                }} />
              </span>
            </button>
          </>
        )}
      </div>
      {(cropMode || (selection && canSelect)) && <div className="viewer-caption">
        {selection && canSelect ? (
          <span className="viewer-coordinate-note">
            Область {selection[2]} × {selection[3]} px
            <button type="button" className="viewer-tool" onClick={() => onSelectRegion?.(null)}>
              Снять выделение
            </button>
          </span>
        ) : <span>Выделите фрагмент на схеме или введите координаты</span>}
      </div>}
    </section>
  )
}

export default DiagramViewer
