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

type DiagramViewerProps = {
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
}: DiagramViewerProps) {
  const stage = useRef<HTMLDivElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const minimap = useRef<HTMLSpanElement>(null)
  const layerToggle = useRef<HTMLButtonElement>(null)
  const layerPanelId = useId()
  const drag = useRef<Drag | null>(null)
  const pan = useRef<{ pointerId: number; pointer: Point; scroll: Point } | null>(null)
  const [available, setAvailable] = useState({ width: 0, height: 0 })
  const [image, setImage] = useState<ImageSize | null>(null)
  const [failedSource, setFailedSource] = useState<string | null>(null)
  const [manualZoom, setManualZoom] = useState<number | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [hand, setHand] = useState(false)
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

  const [evidenceX, evidenceY, evidenceWidth, evidenceHeight] = evidence ?? []
  const [originX, originY] = bounds ?? []
  useLayoutEffect(() => {
    const container = stage.current
    const sheet = paper.current
    if (!container || !sheet || !loaded || evidenceX == null || evidenceY == null ||
        evidenceWidth == null || evidenceHeight == null || originX == null || originY == null) {
      return
    }
    const displayed = sheet.getBoundingClientRect()
    const stageRect = container.getBoundingClientRect()
    container.scrollTo({
      left: container.scrollLeft + displayed.left - stageRect.left +
        (evidenceX - originX + evidenceWidth / 2) * scale - container.clientWidth / 2,
      top: container.scrollTop + displayed.top - stageRect.top +
        (evidenceY - originY + evidenceHeight / 2) * scale - container.clientHeight / 2,
    })
  }, [evidenceX, evidenceY, evidenceWidth, evidenceHeight, originX, originY, scale, loaded])

  function measureMinimap() {
    const container = stage.current
    const sheet = paper.current
    if (container && sheet) {
      const frame = visibleFrame(container, sheet)
      setMinimapFrame(previous => previous.every((value, index) => value === frame[index]) ? previous : frame)
    }
  }

  useLayoutEffect(measureMinimap, [available, loaded, width, height, scale])

  function seekMinimap(event: MouseEvent<HTMLButtonElement>) {
    const container = stage.current
    const sheet = paper.current
    const overview = minimap.current
    if (!container || !sheet || !overview) return

    const point = event.detail === 0
      ? [0.5, 0.5]
      : pointInImage(event.clientX, event.clientY, overview.getBoundingClientRect(), 1, 1)
    const imageRect = sheet.getBoundingClientRect()
    const stageRect = container.getBoundingClientRect()
    container.scrollBy({
      left: imageRect.left - stageRect.left - container.clientLeft + imageRect.width * point[0] - container.clientWidth / 2,
      top: imageRect.top - stageRect.top - container.clientTop + imageRect.height * point[1] - container.clientHeight / 2,
    })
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

  function adjustZoom(factor: number) {
    setManualZoom(clamp(scale * factor, MIN_ZOOM, MAX_ZOOM))
  }

  function showFit() {
    setManualZoom(null)
    stage.current?.scrollTo({ left: 0, top: 0 })
  }

  function onImageLoad(event: SyntheticEvent<HTMLImageElement>) {
    if (!source) return
    const { naturalWidth, naturalHeight } = event.currentTarget
    setImage({ source, width: naturalWidth, height: naturalHeight })
    setFailedSource(current => current === source ? null : current)
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (!hand || event.button !== 0 || !event.isPrimary) return
    const container = event.currentTarget
    event.preventDefault()
    container.focus({ preventScroll: true })
    container.setPointerCapture(event.pointerId)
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
    if (pan.current?.pointerId === event.pointerId) pan.current = null
  }

  function position(event: PointerEvent<HTMLDivElement>): Point {
    return pointInImage(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), width, height)
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!cropMode || event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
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

  const sheetStyle = hasFrame ? { width: width * scale, height: height * scale } : undefined
  const region = draft ?? (showSelection ? selection : null)
  const units = kind === 'raster_pixels' ? 'px' : 'ед. SVG'
  const [visibleX, visibleY, visibleWidth, visibleHeight] = minimapFrame

  return (
    <section
      className="diagram-viewer"
      aria-label="Просмотр схемы"
      onKeyDown={event => {
        if (event.key === 'Escape' && cropMode) {
          cancelDrag()
          setSelecting(false)
        }
        if (event.key === 'Escape' && layersOpen) {
          setLayersOpen(false)
          if (event.target instanceof Element && event.target.closest('.viewer-layers')) layerToggle.current?.focus()
        }
      }}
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
        <div ref={stage} className={`viewer-stage${cropMode ? ' is-selecting' : ''}${hand ? ' is-panning' : ''}`}
          tabIndex={0} role="region" aria-label="Холст схемы" onScroll={measureMinimap}
          onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan}
          onPointerCancel={endPan} onLostPointerCapture={endPan}
        >
          {source && !failed ? (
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
          ) : (
            <div className="viewer-placeholder" role="status">
              {failed ? 'Не удалось открыть схему' : 'Откройте или загрузите схему'}
            </div>
          )}
        </div>
        {source && loaded && hasFrame && (
          <>
            <div className="viewer-controls viewer-dock" role="group" aria-label="Инструменты просмотра">
              <button type="button" className="viewer-tool viewer-icon-tool" aria-label="Рука"
                title="Перемещать схему" aria-pressed={hand} onClick={() => {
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
                onClick={() => setManualZoom(1)} disabled={!hasFrame || failed}>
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
              title="Мини-карта" onClick={seekMinimap} onKeyDown={panMinimap}>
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
