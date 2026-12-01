import type { SVGAttributes } from "react";
import type { Bounds, SymbolKind } from "./api";
import { symbols } from "./editorGraph";

export interface SymbolGraphicProps {
  kind: SymbolKind;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  svgMarkup?: string | null;
  className?: string;
  vectorEffect?: SVGAttributes<SVGElement>["vectorEffect"];
}

export function fitBoundsInPreview(bounds: Bounds, box: Bounds = [8, 8, 80, 64]): Bounds {
  const [, , rawW, rawH] = bounds;
  const [bx, by, bw, bh] = box;
  const w = rawW > 0 ? rawW : 96;
  const h = rawH > 0 ? rawH : 80;
  const scale = Math.min(bw / w, bh / h);
  const rw = w * scale;
  const rh = h * scale;
  return [bx + (bw - rw) / 2, by + (bh - rh) / 2, rw, rh];
}

/**
 * Единый SVG-рендерер УГО для превью в каталоге (viewBox 0 0 96 80) и узлов на холсте (x, y, width, height).
 */
export function SymbolGraphic({
  kind,
  x = 0,
  y = 0,
  width = 96,
  height = 80,
  fill,
  stroke = "currentColor",
  strokeWidth,
  svgMarkup,
  className,
  vectorEffect,
}: SymbolGraphicProps) {
  const resolvedFill = fill ?? symbols[kind].fill;

  if (svgMarkup) {
    const sx = width / 96;
    const sy = height / 80;
    const needsTransform =
      Math.abs(x) > 1e-6 ||
      Math.abs(y) > 1e-6 ||
      Math.abs(sx - 1) > 1e-6 ||
      Math.abs(sy - 1) > 1e-6;
    const transform = needsTransform ? `translate(${x} ${y}) scale(${sx} ${sy})` : undefined;

    return (
      <g
        className={className}
        transform={transform}
        fill={resolvedFill}
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        dangerouslySetInnerHTML={{ __html: svgMarkup }}
      />
    );
  }

  const cx = x + width / 2;
  const cy = y + height / 2;
  const radius = Math.min(width, height) / 2;

  return (
    <g
      className={className}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === "column" && (
        <>
          <rect
            x={x}
            y={y}
            width={width}
            height={height}
            rx={Math.min(width * 0.25, 8)}
            fill={resolvedFill}
            vectorEffect={vectorEffect}
          />
          {[0.26, 0.5, 0.74].map((t) => (
            <line
              key={t}
              x1={x + width * 0.14}
              y1={y + height * t}
              x2={x + width * 0.86}
              y2={y + height * t}
              strokeDasharray="2.5 2.5"
              vectorEffect={vectorEffect}
            />
          ))}
        </>
      )}
      {kind === "vessel" && (
        <>
          <rect
            x={x}
            y={y}
            width={width}
            height={height}
            rx={Math.min(height * 0.24, 14)}
            fill={resolvedFill}
            vectorEffect={vectorEffect}
          />
          <line
            x1={x + width * 0.16}
            y1={y + height * 0.16}
            x2={x + width * 0.16}
            y2={y + height * 0.84}
            vectorEffect={vectorEffect}
          />
          <line
            x1={x + width * 0.84}
            y1={y + height * 0.16}
            x2={x + width * 0.84}
            y2={y + height * 0.84}
            vectorEffect={vectorEffect}
          />
        </>
      )}
      {kind === "pump" && (
        <>
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill={resolvedFill}
            vectorEffect={vectorEffect}
          />
          <polygon
            points={`${cx - radius * 0.35},${cy - radius * 0.48} ${cx + radius * 0.62},${cy} ${cx - radius * 0.35},${cy + radius * 0.48}`}
            fill={stroke}
            stroke="none"
          />
        </>
      )}
      {(kind === "level_indicator" || kind === "pressure_indicator") && (
        <>
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill={resolvedFill}
            vectorEffect={vectorEffect}
          />
          <line
            x1={cx - radius}
            y1={cy}
            x2={cx + radius}
            y2={cy}
            vectorEffect={vectorEffect}
          />
          <text
            x={cx}
            y={cy - radius * 0.18}
            textAnchor="middle"
            fill={stroke}
            stroke="none"
            fontSize={Math.max(8, radius * 0.56)}
            fontWeight={700}
          >
            {kind === "level_indicator" ? "LI" : "PI"}
          </text>
        </>
      )}
    </g>
  );
}

export interface SymbolPreviewSvgProps {
  kind: SymbolKind;
  bounds?: Bounds;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  svgMarkup?: string | null;
  className?: string;
}

export function SymbolPreviewSvg({
  kind,
  bounds,
  fill,
  stroke = "#253046",
  strokeWidth = 1.6,
  svgMarkup,
  className = "catalog-symbol",
}: SymbolPreviewSvgProps) {
  const [px, py, pw, ph] = svgMarkup
    ? [0, 0, 96, 80]
    : fitBoundsInPreview(bounds ?? [0, 0, ...symbols[kind].size]);

  return (
    <svg
      className={className}
      viewBox="0 0 96 80"
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <SymbolGraphic
        kind={kind}
        x={px}
        y={py}
        width={pw}
        height={ph}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
        svgMarkup={svgMarkup}
      />
    </svg>
  );
}
