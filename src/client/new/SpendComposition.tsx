import { useId, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  usePlotArea,
  XAxis,
  YAxis,
} from "recharts";
import type { SpendCompositionData } from "../../shared/sessionSchemas.ts";
import { displayModelName } from "../../shared/modelNames.ts";
import {
  compact,
  currency,
  dashboardChartFont,
  dashboardChartLabelSize,
} from "./formatters.ts";
import { modelColor, otherModelColor } from "./modelColors.ts";
import {
  type CompositionBucket,
  compositionBuckets,
} from "./compositionBuckets.ts";
import { compositionScale } from "./compositionScale.ts";
import type { SpendHighlight } from "./spendHighlight.ts";
import "./SpendComposition.css";

type Metric = "spend" | "tokens";
type CompositionDay = CompositionBucket;
type ChartRow = {
  index: number;
  date: string;
  source: CompositionDay;
  total: number;
  [key: string]: string | number | CompositionDay;
};

const shortDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const weekDates = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const longDate = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "long",
  day: "numeric",
});

function parseDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}

const compactChars = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumSignificantDigits: 3,
});

function formatRate(value?: number) {
  return value === undefined ? "—" : currency.format(value);
}

export function formatContextCostRate(value?: number) {
  if (value === undefined) return "—";
  if (value === 0) return currency.format(0);
  if (value < 0.005) return "< $0.01";
  return currency.format(value);
}

function formatReplay(value?: number) {
  return value === undefined ? "—" : `${value.toFixed(1)}×`;
}

function compactModelName(model: string) {
  return displayModelName(model).replace(/^(?:Claude|GPT)\s+/, "");
}

function BarValue({ value, maximum, formatted, color }: {
  value: number;
  maximum: number;
  formatted: string;
  color: string;
}) {
  const width = maximum === 0
    ? 0
    : Math.max(value > 0 ? 2 : 0, value / maximum * 100);
  return (
    <span className="composition-bar-value">
      <i
        style={{ width: `${width}%`, backgroundColor: color }}
        aria-hidden="true"
      />
      <strong>{formatted}</strong>
    </span>
  );
}

function NewContextHeading() {
  const id = useId();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const visible = anchor && (hovered || focused);
  return (
    <span
      className="composition-context-heading"
      tabIndex={0}
      aria-describedby={visible ? id : undefined}
      onMouseEnter={(event) => {
        setAnchor(event.currentTarget.getBoundingClientRect());
        setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={(event) => {
        setAnchor(event.currentTarget.getBoundingClientRect());
        setFocused(true);
      }}
      onBlur={() => setFocused(false)}
    >
      $/100K<span>new chars</span>
      {visible && createPortal(
        <span
          id={id}
          className="tooltip-surface composition-context-heading-tooltip"
          role="tooltip"
          style={{
            left: Math.max(
              8,
              Math.min(anchor.right - 260, window.innerWidth - 268),
            ),
            ...(anchor.bottom + 140 < window.innerHeight
              ? { top: anchor.bottom + 6 }
              : { bottom: window.innerHeight - anchor.top + 6 }),
          }}
        >
          <strong className="composition-context-tooltip-title">
            Cost per 100K new characters
          </strong>
          <p>
            Total spend, including output and reasoning, per 100K new characters
            from user messages, tool arguments and tool results.
          </p>
          <p>
            Each model counts context once per conversation lineage. Repeated
            processing adds cost without adding new characters.
          </p>
        </span>,
        document.body,
      )}
    </span>
  );
}

export function NewContextRateTooltip({
  model,
  economics,
  id,
  style,
}: {
  model: string;
  economics: NonNullable<
    SpendCompositionData["models"][number]["contextEconomics"]
  >;
  id?: string;
  style?: React.CSSProperties;
}) {
  const breakdown = economics.costBreakdownPer100k;
  return (
    <span
      id={id}
      className="tooltip-surface composition-context-tooltip"
      role="tooltip"
      style={style}
    >
      <strong className="composition-context-tooltip-title">
        {displayModelName(model)}
      </strong>
      <span className="composition-context-tooltip-section">
        <span className="composition-context-tooltip-row">
          <span>New characters</span>
          <strong>{compactChars.format(economics.newChars)}</strong>
        </span>
        <span className="composition-context-tooltip-row">
          <span>Processed / new chars</span>
          <strong>{formatReplay(economics.replayMultiplier)}</strong>
        </span>
      </span>
      {breakdown && (
        <span className="composition-context-tooltip-section">
          <span className="composition-context-tooltip-subhead">
            Cost per 100K new chars
          </span>
          <span className="composition-context-tooltip-row">
            <span>Input</span>
            <strong>{formatContextCostRate(breakdown.input)}</strong>
          </span>
          <span className="composition-context-tooltip-row">
            <span>Cache writes</span>
            <strong>{formatContextCostRate(breakdown.cacheWrite)}</strong>
          </span>
          <span className="composition-context-tooltip-row">
            <span>Cache reads</span>
            <strong>{formatContextCostRate(breakdown.cacheRead)}</strong>
          </span>
          <span className="composition-context-tooltip-row">
            <span>Output</span>
            <strong>{formatContextCostRate(breakdown.output)}</strong>
          </span>
        </span>
      )}
      <span className="composition-context-tooltip-footer">
        {economics.sessions} {economics.sessions === 1 ? "session" : "sessions"}
        {" "}
        · {economics.calls.toLocaleString()}{" "}
        {economics.calls === 1 ? "call" : "calls"}
      </span>
    </span>
  );
}

function NewContextRate({ model, economics }: {
  model: string;
  economics: SpendCompositionData["models"][number]["contextEconomics"];
}) {
  const id = useId();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  if (!economics) {
    return <span className="composition-context-rate">—</span>;
  }
  const visible = anchor && (hovered || focused);
  const estimatedHeight = economics.costBreakdownPer100k ? 250 : 150;
  return (
    <span
      className="composition-context-rate composition-context-rate-interactive"
      tabIndex={0}
      aria-describedby={visible ? id : undefined}
      onMouseEnter={(event) => {
        setAnchor(event.currentTarget.getBoundingClientRect());
        setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={(event) => {
        setAnchor(event.currentTarget.getBoundingClientRect());
        setFocused(true);
      }}
      onBlur={() => setFocused(false)}
    >
      {formatContextCostRate(economics.costPer100kNewChars)}
      {visible && createPortal(
        <NewContextRateTooltip
          id={id}
          model={model}
          economics={economics}
          style={{
            left: Math.max(
              8,
              Math.min(anchor.right - 248, window.innerWidth - 256),
            ),
            ...(anchor.bottom + estimatedHeight < window.innerHeight
              ? { top: anchor.bottom + 6 }
              : { bottom: window.innerHeight - anchor.top + 6 }),
          }}
        />,
        document.body,
      )}
    </span>
  );
}

function ModelTable({ data }: { data: SpendCompositionData }) {
  const maxSpend = Math.max(
    data.other?.spend ?? 0,
    ...data.models.map((model) => model.spend),
  );
  const maxTokens = Math.max(
    data.other?.processedInput ?? 0,
    ...data.models.map((model) => model.processedInput),
  );

  return (
    <div className="composition-ranking">
      <div className="composition-table-header">
        <span>Model</span>
        <span>Spend</span>
        <span>Tokens</span>
        <span className="composition-rate-heading">
          $/1M<span>processed</span>
        </span>
        <NewContextHeading />
      </div>
      <ol className="composition-models">
        {data.models.map((model) => {
          const color = modelColor(model);
          const name = displayModelName(model.model);
          return (
            <li key={model.model}>
              <span
                className="composition-model-name"
                title={name}
                aria-label={name}
              >
                <strong>
                  <span className="composition-model-name-full">{name}</span>
                  <span className="composition-model-name-compact">
                    {compactModelName(model.model)}
                  </span>
                </strong>
              </span>
              <BarValue
                value={model.spend}
                maximum={maxSpend}
                formatted={currency.format(model.spend)}
                color={color}
              />
              <BarValue
                value={model.processedInput}
                maximum={maxTokens}
                formatted={compact.format(model.processedInput)}
                color={color}
              />
              <span
                className="composition-rate"
                title="Priced spend divided by processed input tokens."
              >
                {formatRate(model.effectiveCostPerMillion)}
              </span>
              <NewContextRate
                model={model.model}
                economics={model.contextEconomics}
              />
            </li>
          );
        })}
        {data.other && (
          <li className="composition-other-row">
            <span className="composition-model-name">
              <strong>Other</strong>
            </span>
            <BarValue
              value={data.other.spend}
              maximum={maxSpend}
              formatted={currency.format(data.other.spend)}
              color={otherModelColor}
            />
            <BarValue
              value={data.other.processedInput}
              maximum={maxTokens}
              formatted={compact.format(data.other.processedInput)}
              color={otherModelColor}
            />
            <span
              className="composition-rate"
              title="Priced spend divided by processed input tokens."
            >
              {formatRate(
                data.other.processedInput === 0
                  ? undefined
                  : data.other.spend / data.other.processedInput * 1_000_000,
              )}
            </span>
            <span className="composition-context-rate">—</span>
          </li>
        )}
      </ol>
    </div>
  );
}

export function CompositionTooltip({ active, payload, data, metric }: {
  active?: boolean;
  payload?: Array<{ payload?: ChartRow }>;
  data: SpendCompositionData;
  metric: Metric;
}) {
  const day = payload?.[0]?.payload?.source;
  if (!active || !day) return null;
  const values = data.models.map((model) => ({
    model,
    value: day.models.find((item) => item.model === model.model),
  })).filter(({ value }) =>
    (value?.spend ?? 0) > 0 || (value?.processedInput ?? 0) > 0
  ).toSorted((a, b) =>
    metric === "spend"
      ? (b.value?.spend ?? 0) - (a.value?.spend ?? 0)
      : (b.value?.processedInput ?? 0) - (a.value?.processedInput ?? 0)
  );
  const otherModels = day.otherModels.filter((model) =>
    model.spend > 0 || model.processedInput > 0
  ).toSorted((a, b) =>
    metric === "spend" ? b.spend - a.spend : b.processedInput - a.processedInput
  );
  const otherRate = day.otherProcessedInput === 0
    ? undefined
    : day.otherSpend / day.otherProcessedInput * 1_000_000;
  const totalSpend = day.models.reduce(
    (sum, model) => sum + model.spend,
    day.otherSpend,
  );
  const totalTokens = day.models.reduce(
    (sum, model) => sum + model.processedInput,
    day.otherProcessedInput,
  );
  const dailyRate = totalTokens === 0
    ? undefined
    : totalSpend / totalTokens * 1_000_000;

  return (
    <div className="tooltip-surface composition-tooltip">
      <header>
        <strong>
          {day.date === day.endDate
            ? longDate.format(parseDate(day.date))
            : weekDates.formatRange(
              parseDate(day.date),
              parseDate(day.endDate),
            )}
        </strong>
        <span>
          {metric === "spend"
            ? currency.format(totalSpend)
            : `${compact.format(totalTokens)} tokens`}
          {` · ${formatRate(dailyRate)}/1M`}
        </span>
      </header>
      {values.map(({ model, value }) => {
        if (!value) return null;
        const rate = value.processedInput === 0
          ? undefined
          : value.spend / value.processedInput * 1_000_000;
        return (
          <div key={model.model}>
            <i
              style={{
                backgroundColor: modelColor(model),
              }}
              aria-hidden="true"
            />
            <span>{displayModelName(model.model)}</span>
            <strong>
              {metric === "spend"
                ? currency.format(value.spend)
                : compact.format(value.processedInput)}
            </strong>
            <small>{formatRate(rate)}/1M</small>
          </div>
        );
      })}
      {(day.otherSpend > 0 || day.otherProcessedInput > 0) && (
        <>
          <div className="composition-tooltip-other">
            <i
              style={{ backgroundColor: otherModelColor }}
              aria-hidden="true"
            />
            <span>Other</span>
            <strong>
              {metric === "spend"
                ? currency.format(day.otherSpend)
                : compact.format(day.otherProcessedInput)}
            </strong>
            <small>{formatRate(otherRate)}/1M</small>
          </div>
          {otherModels.map((model) => (
            <div className="composition-tooltip-other-model" key={model.model}>
              <span>{displayModelName(model.model)}</span>
              <strong>
                {metric === "spend"
                  ? currency.format(model.spend)
                  : compact.format(model.processedInput)}
              </strong>
              <small>
                {formatRate(
                  model.processedInput === 0
                    ? undefined
                    : model.spend / model.processedInput * 1_000_000,
                )}/1M
              </small>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function CompositionHighlights({ rows, ceiling, highlight }: {
  rows: ChartRow[];
  ceiling: number;
  highlight: SpendHighlight;
}) {
  const dates = useSyncExternalStore(
    highlight.subscribe,
    highlight.getSnapshot,
    highlight.getSnapshot,
  );
  const area = usePlotArea();
  if (!area || !dates || rows.length === 0) return null;
  const selected = rows.filter((row) =>
    dates.some((date) => date >= row.date && date <= row.source.endDate)
  );
  if (selected.length === 0) return null;
  const width = area.width / rows.length;
  return (
    <g className="composition-highlight-overlay" pointerEvents="none">
      <rect
        x={area.x + selected[0].index * width}
        y={area.y}
        width={(selected[selected.length - 1].index - selected[0].index + 1) *
          width}
        height={area.height}
        fill="#0f7169"
        fillOpacity={0.08}
      />
      {selected.map((row) => (
        <line
          key={row.date}
          x1={area.x + (row.index + 0.5) * width}
          x2={area.x + (row.index + 0.5) * width}
          y1={area.y}
          y2={area.y + area.height * (1 - row.total / ceiling)}
          stroke="#0f7169"
          strokeDasharray="4 4"
        />
      ))}
    </g>
  );
}

function CompositionChart(
  { data, metric, highlight, weekly }: {
    weekly: boolean;
    data: SpendCompositionData;
    metric: Metric;
    highlight: SpendHighlight;
  },
) {
  const series = useMemo(() => [
    ...data.models.map((model, index) => ({
      key: `model${index}`,
      model,
      color: modelColor(model),
    })),
    ...(data.other
      ? [{ key: "other", model: undefined, color: otherModelColor }]
      : []),
  ], [data]);
  const rows = useMemo(
    () =>
      compositionBuckets(data.days, weekly).map((day, index) => {
        const values: Record<string, number> = {};
        data.models.forEach((model, index) => {
          const value = day.models.find((item) => item.model === model.model);
          values[`model${index}`] = metric === "spend"
            ? value?.spend ?? 0
            : value?.processedInput ?? 0;
        });
        if (data.other) {
          values.other = metric === "spend"
            ? day.otherSpend
            : day.otherProcessedInput;
        }
        const total = Object.values(values).reduce(
          (sum, value) => sum + value,
          0,
        );
        return { index, date: day.date, source: day, total, ...values };
      }),
    [data, metric, weekly],
  );
  const maxTotal = Math.max(0, ...rows.map((row) => row.total));
  const { ceiling: highlightCeiling, ticks: volumeTicks } = compositionScale(
    maxTotal,
  );

  return (
    <div
      className="composition-chart"
      role="img"
      aria-label={`${
        metric === "spend" ? "Spend" : "Processed input tokens"
      } by ${weekly ? "week" : "day"}, stacked by model.`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart
          data={rows}
          margin={{ top: 10, right: 28, bottom: 2, left: 0 }}
          barCategoryGap="18%"
        >
          <CartesianGrid
            yAxisId="volume"
            vertical={false}
            syncWithTicks
            stroke="#d7e0dd"
            strokeDasharray="3 5"
          />
          <XAxis
            dataKey="index"
            type="number"
            domain={[-0.5, Math.max(0.5, rows.length - 0.5)]}
            ticks={rows.map((row) => row.index)}
            tickFormatter={(value) =>
              shortDate.format(
                parseDate(rows[Math.round(Number(value))]?.date ?? ""),
              )}
            minTickGap={42}
            axisLine={false}
            tickLine={false}
            tick={{
              fill: "#73807c",
              fontSize: dashboardChartLabelSize,
              fontFamily: dashboardChartFont,
            }}
          />
          <YAxis
            yAxisId="volume"
            width={48}
            domain={[0, highlightCeiling]}
            ticks={volumeTicks}
            tickFormatter={(value) =>
              metric === "spend"
                ? `$${compact.format(Number(value))}`
                : compact.format(Number(value))}
            axisLine={false}
            tickLine={false}
            tick={{
              fill: "#73807c",
              fontSize: dashboardChartLabelSize,
              fontFamily: dashboardChartFont,
            }}
          />
          <Tooltip
            cursor={{ stroke: "#52615d", strokeDasharray: "3 3" }}
            content={(props) => (
              <CompositionTooltip
                active={props.active}
                payload={
                  /* SAFETY: Recharts wraps rows from this chart data in tooltip payload entries. */
                  props.payload as Array<{ payload?: ChartRow }>
                }
                data={data}
                metric={metric}
              />
            )}
          />
          {series.map((item) => (
            <Bar
              key={item.key}
              yAxisId="volume"
              dataKey={item.key}
              stackId="composition"
              fill={item.color}
              fillOpacity={0.82}
              isAnimationActive={false}
            />
          ))}
          <CompositionHighlights
            rows={rows}
            ceiling={highlightCeiling}
            highlight={highlight}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function SpendComposition({ data, highlight, weekly = false }: {
  weekly?: boolean;
  data: SpendCompositionData;
  highlight: SpendHighlight;
}) {
  const [metric, setMetric] = useState<Metric>("spend");
  const empty = data.models.length === 0;

  return (
    <section
      className="spend-composition"
      aria-labelledby="spend-composition-title"
    >
      <div className={`composition-body${empty ? " empty" : ""}`}>
        <div className="composition-card composition-ranking-card">
          <header className="composition-header">
            <h2 id="spend-composition-title">Spend</h2>
          </header>
          {empty
            ? (
              <p className="composition-empty">
                No model usage in this period.
              </p>
            )
            : <ModelTable data={data} />}
        </div>
        {!empty && (
          <div className="composition-card composition-chart-card">
            <header className="composition-header composition-chart-header">
              <div className="composition-header-controls">
                <div className="composition-toggle" aria-label="Chart metric">
                  <button
                    type="button"
                    className={metric === "spend" ? "active" : ""}
                    aria-pressed={metric === "spend"}
                    onClick={() => setMetric("spend")}
                  >
                    Spend
                  </button>
                  <button
                    type="button"
                    className={metric === "tokens" ? "active" : ""}
                    aria-pressed={metric === "tokens"}
                    onClick={() => setMetric("tokens")}
                  >
                    Tokens
                  </button>
                </div>
                <div className="composition-summary">
                  <strong>
                    {metric === "spend"
                      ? currency.format(data.spend)
                      : compact.format(data.processedInput)}
                  </strong>
                </div>
              </div>
            </header>
            <div className="composition-trend">
              <CompositionChart
                weekly={weekly}
                data={data}
                metric={metric}
                highlight={highlight}
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
