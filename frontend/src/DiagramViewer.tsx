import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type SyntheticEvent,
} from 'react'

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
  alt?: string
  subtitle?: string
}

type ImageSize = { source: string; width: number; height: number }
type Drag = { pointerId: number; start: Point; end: Point }
const STAGE_PADDING = 24
const MIN_ZOOM = 0.05
const MAX_ZOOM = 8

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
  alt = 'Мнемосхема',
  subtitle,
}: DiagramViewerProps) {
  const stage = useRef<HTMLDivElement>(null)
  const paper = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const [available, setAvailable] = useState({ width: 0, height: 0 })
  const [image, setImage] = useState<ImageSize | null>(null)
  const [failedSource, setFailedSource] = useState<string | null>(null)
  const [manualZoom, setManualZoom] = useState<number | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [draft, setDraft] = useState<DiagramRegion | null>(null)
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
      setAvailable({ width: element.clientWidth, height: element.clientHeight })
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
  const region = draft ?? selection
  const units = kind === 'raster_pixels' ? 'px' : 'ед. SVG'

  return (
    <section
      className="diagram-viewer"
      aria-label="Просмотр схемы"
      onKeyDown={event => {
        if (event.key === 'Escape' && cropMode) {
          cancelDrag()
          setSelecting(false)
        }
      }}
    >
      <div className="viewer-toolbar">
        <div className="viewer-heading">
          <h2>{source ? alt : 'Схема'}</h2>
          {source && subtitle && <p>{subtitle}</p>}
        </div>
        <div className="viewer-controls" aria-label="Масштаб и выделение">
          <button type="button" className={manualZoom === null ? 'viewer-tool is-active' : 'viewer-tool'}
            aria-pressed={manualZoom === null} onClick={showFit} disabled={!hasFrame || failed}>
            По размеру
          </button>
          <button type="button" className={manualZoom === 1 ? 'viewer-tool is-active' : 'viewer-tool'}
            aria-label="Масштаб 1:1" aria-pressed={manualZoom === 1}
            onClick={() => setManualZoom(1)} disabled={!hasFrame || failed}>
            1:1
          </button>
          <button type="button" className="viewer-tool" aria-label="Уменьшить масштаб"
            onClick={() => adjustZoom(0.8)} disabled={!hasFrame || failed || scale <= MIN_ZOOM}>
            −
          </button>
          <button type="button" className="viewer-tool" aria-label="Увеличить масштаб"
            onClick={() => adjustZoom(1.25)} disabled={!hasFrame || failed || scale >= MAX_ZOOM}>
            +
          </button>
          {onSelectRegion && kind === 'raster_pixels' && (
            <button type="button" className={cropMode ? 'viewer-tool is-active' : 'viewer-tool'}
              aria-pressed={cropMode} disabled={!canSelect}
              onClick={() => {
                cancelDrag()
                setSelecting(previous => !previous)
              }}>
              Выбрать область
            </button>
          )}
        </div>
      </div>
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
      <div ref={stage} className={cropMode ? 'viewer-stage is-selecting' : 'viewer-stage'}
        tabIndex={0} role="region" aria-label="Холст схемы"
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
                {evidence && <div className="viewer-highlight" aria-hidden="true" style={overlayStyle(evidence, bounds, scale)} />}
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
      <div className="viewer-caption">
        {selection && canSelect ? (
          <span className="viewer-coordinate-note">
            Область {selection[2]} × {selection[3]} px
            <button type="button" className="viewer-tool" onClick={() => onSelectRegion?.(null)}>
              Снять выделение
            </button>
          </span>
        ) : <span>{cropMode ? 'Выделите фрагмент на схеме или введите координаты' : ''}</span>}
        {hasFrame && !failed && (
          <span className="viewer-scale">{width} × {height} {units} · {Math.round(scale * 100)}%</span>
        )}
      </div>
    </section>
  )
}

export default DiagramViewer
