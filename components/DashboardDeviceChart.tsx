"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export type DeviceChartRow = { device: string; inbound: number; outbound: number };

// Loaded on its own by the dashboard: the chart library is the heaviest part
// of the page and the rest of the dashboard does not need it.
export default function DashboardDeviceChart({ data }: { data: DeviceChartRow[] }) {
  return (
    <ResponsiveContainer
      width="100%"
      height="100%"
      minWidth={0}
      initialDimension={{ width: 1, height: 170 }}
    >
      <BarChart
        data={data}
        barCategoryGap="18%"
        margin={{ top: 24, right: 10, left: 0, bottom: 0 }}
      >
        <CartesianGrid
          vertical={false}
          stroke="var(--border)"
          strokeDasharray="3 3"
        />
        <YAxis
          axisLine={false}
          tickLine={false}
          width={42}
          allowDecimals={false}
          tick={{ fill: "var(--muted)", fontSize: 10.5 }}
          tickFormatter={(value: number) =>
            value >= 1000
              ? `${Math.round(value / 100) / 10}k`
              : String(value)
          }
        />
        <XAxis
          dataKey="device"
          axisLine={false}
          tickLine={false}
          interval={0}
          height={34}
          tickFormatter={(value: string) =>
            value.length > 11
              ? `${value.slice(0, 6)}…${value.slice(-4)}`
              : value
          }
          tick={{ fill: "var(--muted)", fontSize: 11 }}
        />
        <Tooltip
          cursor={{ fill: "var(--surface-subtle)" }}
          contentStyle={{
            background: "var(--surface-elevated)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            color: "var(--foreground)",
            fontSize: 12,
          }}
          formatter={(value, name) => [
            Number(value ?? 0).toLocaleString("en-GB"),
            String(name),
          ]}
        />
        <Bar
          dataKey="inbound"
          name="Inbound"
          fill="var(--brand)"
          radius={[3, 3, 0, 0]}
          maxBarSize={48}
        >
          <LabelList
            dataKey="inbound"
            position="top"
            fill="var(--muted-strong)"
            fontSize={10}
            formatter={(value) => {
              const numericValue = Number(value ?? 0);
              return numericValue > 0
                ? numericValue.toLocaleString("en-GB")
                : "";
            }}
          />
        </Bar>
        <Bar
          dataKey="outbound"
          name="Outbound"
          fill="var(--chart-secondary)"
          radius={[3, 3, 0, 0]}
          maxBarSize={48}
        >
          <LabelList
            dataKey="outbound"
            position="top"
            fill="var(--muted-strong)"
            fontSize={10}
            formatter={(value) => {
              const numericValue = Number(value ?? 0);
              return numericValue > 0
                ? numericValue.toLocaleString("en-GB")
                : "";
            }}
          />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
