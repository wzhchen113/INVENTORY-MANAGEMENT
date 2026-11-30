// src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx
//
// Spec 212 (P1) — the `summary.tsx` tab body of InventoryCountSection: a
// one-page report for ONE weekly count compared with the store's previous
// weekly count. P1 panels: value on hand + change vs last week, value by
// category, urgent restock, overstock, not moving. The P2 (food cost) and P3
// ($ gaps) panels are reserved as "coming soon".
//
// One component for web and native (OQ-9 / AC-A6): no DOM APIs, no <select>.
// At the phone breakpoint every block stacks in a single column.
//
// Data: the `weeklySummary` slice (server rows only). Every dollar figure and
// classification is derived here through the pure `weeklySummaryMath` helpers
// against TODAY's `inventory` (OQ-3 A), so a catalog cost edit arriving over
// realtime re-values the page with no refetch. Read-only: nothing on this tab
// writes (AC-A4).

import React from 'react';
import { View, Text, ScrollView, TouchableOpacity } from 'react-native';
import { useCmdColors, CmdRadius } from '../../../../theme/colors';
import { sans, mono, Type } from '../../../../theme/typography';
import { useIsPhone } from '../../../../theme/breakpoints';
import { useStore } from '../../../../store/useStore';
import { useT } from '../../../../hooks/useT';
import { useLocale } from '../../../../hooks/useLocale';
import { SectionCaption } from '../../../../components/cmd/SectionCaption';
import { formatCountedReorderSuggestion } from '../countHistoryPar';
import {
  buildItemIndex,
  valueOnHand,
  changeVsLast,
  classifyOverstock,
  classifyNotMoving,
  classifyUrgent,
  formatMoney,
  formatSignedMoney,
  formatSignedPct,
  formatQty,
  formatCountedOnHand,
  round1,
} from './weeklySummaryMath';

export interface WeeklyCountSummaryProps {
  /** The active store; null / '' / '__all__' renders the pick-a-store prompt. */
  storeId: string | null | undefined;
  /** The count to show; null = the store's latest weekly count. */
  selectedCountId: string | null;
  onSelectCount: (countId: string | null) => void;
  /** InventoryCountSection's realtime tick (a new count lands → reload). */
  refreshTick: number;
}

/** "2026-11-30" → "Nov 30" (or "Nov 30, 2025" outside the current year).
 *  Built from the Y-M-D parts so the server's local date never shifts with
 *  the browser's time zone. */
function formatLocalDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const y = Number(m[1]);
  const d = new Date(y, Number(m[2]) - 1, Number(m[3]));
  const opts: Intl.DateTimeFormatOptions =
    y === new Date().getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' };
  try {
    return d.toLocaleDateString(locale, opts);
  } catch {
    return iso;
  }
}

export default function WeeklyCountSummary({
  storeId,
  selectedCountId,
  onSelectCount,
  refreshTick,
}: WeeklyCountSummaryProps) {
  const C = useCmdColors();
  const T = useT();
  const locale = useLocale();
  const isPhone = useIsPhone();

  const ws = useStore((s) => s.weeklySummary);
  const inventory = useStore((s) => s.inventory);
  // Spec 212 fix round (architect SF-2) — `loadFromSupabase`'s own signals for
  // "the active store's inventory is in": `inventoryLoadStatus` is 'unknown'
  // until the first load lands (cold boot, after sign-out) and `switching` is
  // non-null for the whole store/brand switch window (spec 111). Same-store
  // realtime reloads touch neither, so the page doesn't flicker on them.
  const inventoryLoadStatus = useStore((s) => s.inventoryLoadStatus);
  const switching = useStore((s) => s.switching);
  const inventoryReady = inventoryLoadStatus === 'loaded' && switching === null;
  const loadWeeklySummary = useStore((s) => s.loadWeeklySummary);
  const clearWeeklySummary = useStore((s) => s.clearWeeklySummary);

  const sid = storeId && storeId !== '__all__' ? storeId : null;

  // Load on open (mount = focus), on store / picker change, and on the
  // section's realtime tick. "All stores" never loads (AC-A2, OQ-8).
  React.useEffect(() => {
    if (!sid) {
      clearWeeklySummary();
      return;
    }
    void loadWeeklySummary(sid, selectedCountId);
  }, [sid, selectedCountId, refreshTick, loadWeeklySummary, clearWeeklySummary]);

  // Today's catalog values for the summary's store only (D-2 item resolution).
  const items = React.useMemo(
    () => (sid ? buildItemIndex(inventory, sid) : new Map()),
    [inventory, sid],
  );

  // The slice describes THIS view only when its tags match.
  const base =
    sid &&
    ws.storeId === sid &&
    ws.base &&
    (selectedCountId == null || ws.countId === selectedCountId)
      ? ws.base
      : null;
  const count = base?.count ?? null;
  const hasPrevious = !!base?.previous;

  const value = React.useMemo(
    () => (base ? valueOnHand(base.entries, items) : null),
    [base, items],
  );
  const change = React.useMemo(
    () => (base && hasPrevious ? changeVsLast(base.entries, base.previousOnly, items) : null),
    [base, hasPrevious, items],
  );
  const overstock = React.useMemo(
    () => (base ? classifyOverstock(base.entries, items) : []),
    [base, items],
  );
  const notMoving = React.useMemo(
    () => (base ? classifyNotMoving(base.entries, base.chainDepth, items) : null),
    [base, items],
  );
  const lowStock = base ? ws.lowStock : null;
  const urgent = React.useMemo(
    () => (base && lowStock ? classifyUrgent(lowStock, base.entries, items) : null),
    [base, lowStock, items],
  );

  // ── Shared styles ───────────────────────────────────────────────────
  const pad = isPhone ? 14 : 22;
  const capStyle = { fontFamily: mono(400), fontSize: 9.5, color: C.fg3, lineHeight: 14 } as const;
  const centerNote = {
    fontFamily: mono(400),
    fontSize: 11,
    color: C.fg3,
    padding: 22,
    textAlign: 'center' as const,
  };

  // ── Prompt / empty / loading / error states ─────────────────────────
  if (!sid) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 22 }} testID="weekly-summary-select-store">
        <Text style={{ fontFamily: mono(400), fontSize: 13, color: C.fg2, textAlign: 'center' }}>
          {T('section.inventoryCount.summary.selectStore')}
        </Text>
      </View>
    );
  }

  const header = (
    <View>
      <Text style={[isPhone ? Type.h2 : Type.h1, { color: C.fg }]}>
        {T('section.inventoryCount.summary.title')}
      </Text>
      <Text style={{ fontFamily: sans(400), fontSize: isPhone ? 12 : 13, color: C.fg2, marginTop: 2 }}>
        {T('section.inventoryCount.summary.subtitle')}
      </Text>
    </View>
  );

  // Every figure below is valued against today's `inventory`, so until the
  // active store's inventory has loaded the page shows the loading state,
  // never $0.00 or "N items have no cost" (SF-2). A failed inventory read
  // ('failed') also stays here: valuing against it would be just as wrong.
  if (!base || !inventoryReady) {
    const failed = ws.storeId === sid && ws.status === 'error';
    return (
      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: pad, gap: 14 }}>
        {header}
        {failed ? (
          <View style={{ alignItems: 'center', gap: 10, padding: 22 }}>
            <Text style={{ fontFamily: mono(400), fontSize: 11, color: C.danger, textAlign: 'center' }}>
              {T('section.inventoryCount.summary.loadFailed')}
            </Text>
            <TouchableOpacity
              onPress={() => void loadWeeklySummary(sid, selectedCountId)}
              accessibilityRole="button"
              accessibilityLabel={T('section.inventoryCount.summary.retry')}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 10,
                borderWidth: 1,
                borderColor: C.borderStrong,
                borderRadius: CmdRadius.sm,
              }}
            >
              <Text style={{ fontFamily: mono(700), fontSize: 10.5, color: C.fg2 }}>
                {T('section.inventoryCount.summary.retry')}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <Text style={centerNote}>{T('section.inventoryCount.summary.loading')}</Text>
        )}
      </ScrollView>
    );
  }

  if (!count) {
    return (
      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: pad, gap: 14 }}>
        {header}
        <View
          testID="weekly-summary-no-counts"
          style={{
            backgroundColor: C.panel,
            borderRadius: CmdRadius.lg,
            borderWidth: 1,
            borderColor: C.border,
            padding: 22,
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Text style={{ fontFamily: sans(600), fontSize: 14, color: C.fg }}>
            {T('section.inventoryCount.summary.noCounts')}
          </Text>
          <Text style={{ fontFamily: sans(400), fontSize: 12.5, color: C.fg2, textAlign: 'center' }}>
            {T('section.inventoryCount.summary.noCountsHint')}
          </Text>
        </View>
      </ScrollView>
    );
  }

  // ── Header line: "Nov 23 → Nov 30 · 7 days" / first count ───────────
  const windowLine = base.window && base.previous
    ? T(
        base.window.days === 1
          ? 'section.inventoryCount.summary.windowLineOne'
          : 'section.inventoryCount.summary.windowLine',
        {
          from: formatLocalDate(base.previous.localDate, locale),
          to: formatLocalDate(count.localDate, locale),
          days: base.window.days,
        },
      )
    : T('section.inventoryCount.summary.firstCount');

  const latestId = base.weeklyCounts[0]?.id ?? null;

  const picker = (
    <View style={{ gap: 6 }}>
      <SectionCaption tone="fg3" size={10}>
        {T('section.inventoryCount.summary.pickerCaption')}
      </SectionCaption>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {base.weeklyCounts.map((ref) => {
          const active = ref.id === count.id;
          const label = formatLocalDate(ref.localDate, locale);
          return (
            <TouchableOpacity
              key={ref.id}
              testID={`weekly-summary-pick-${ref.id}`}
              onPress={() => onSelectCount(ref.id === latestId ? null : ref.id)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={label}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 10,
                borderRadius: CmdRadius.pill,
                borderWidth: 1,
                borderColor: active ? C.accent : C.border,
                backgroundColor: active ? C.accentBg : C.panel,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Text style={{ fontFamily: mono(active ? 700 : 500), fontSize: 11, color: active ? C.accent : C.fg2 }}>
                {label}
              </Text>
              {ref.id === latestId ? (
                <Text style={{ fontFamily: mono(700), fontSize: 8.5, color: C.fg3, letterSpacing: 0.4 }}>
                  {T('section.inventoryCount.summary.latest')}
                </Text>
              ) : null}
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </View>
  );

  // ── KPI cards ───────────────────────────────────────────────────────
  const kpi = (opts: { label: string; value: string; sub?: string | null; notes?: (string | null)[]; testID?: string }) => (
    <View
      testID={opts.testID}
      style={{
        flex: isPhone ? undefined : 1,
        minWidth: 0,
        backgroundColor: C.panel,
        borderRadius: CmdRadius.lg,
        borderWidth: 1,
        borderColor: C.border,
        padding: 14,
        gap: 4,
      }}
    >
      <SectionCaption tone="fg3" size={10}>
        {opts.label}
      </SectionCaption>
      <Text style={{ fontFamily: mono(600), fontSize: isPhone ? 20 : 24, color: C.fg }}>{opts.value}</Text>
      {opts.sub ? <Text style={capStyle}>{opts.sub}</Text> : null}
      {(opts.notes || []).filter(Boolean).map((n) => (
        <Text key={n as string} style={[capStyle, { color: C.warn }]}>
          {n}
        </Text>
      ))}
    </View>
  );

  const cantValueNote =
    value && value.cantValue.count > 0
      ? T('section.inventoryCount.summary.cantValueNote', { count: value.cantValue.count })
      : null;
  const excludedNote =
    change && change.excluded.count > 0
      ? T('section.inventoryCount.summary.excludedNote', {
          count: change.excluded.count,
          value: formatMoney(change.excluded.value),
        })
      : null;

  const changeValue = change
    ? `${formatSignedMoney(change.delta)}${change.pct != null ? ` (${formatSignedPct(change.pct)})` : ''}`
    : '—';

  const kpis = (
    <View style={{ flexDirection: isPhone ? 'column' : 'row', gap: 12 }}>
      {kpi({
        testID: 'weekly-summary-value',
        label: T('section.inventoryCount.summary.valueOnHand'),
        value: formatMoney(value?.total ?? 0),
        sub: T('section.inventoryCount.summary.valueBasis', { count: value?.valuedCount ?? 0 }),
        notes: [cantValueNote],
      })}
      {kpi({
        testID: 'weekly-summary-change',
        label: T('section.inventoryCount.summary.changeVsLast'),
        value: changeValue,
        sub: change
          ? T('section.inventoryCount.summary.changeBasis', { count: change.comparedCount })
          : T('section.inventoryCount.summary.changeFirst'),
        notes: [excludedNote],
      })}
      {kpi({
        label: T('section.inventoryCount.summary.itemsCounted'),
        value: String(base.entries.length),
        sub: T('section.inventoryCount.summary.itemsCountedBasis'),
      })}
    </View>
  );

  // ── Panels ──────────────────────────────────────────────────────────
  type Cell = { text: string; flex?: number; width?: number; align?: 'left' | 'right'; color?: string; strong?: boolean };

  const headRow = (cells: Cell[]) =>
    isPhone ? null : (
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          paddingVertical: 6,
          paddingHorizontal: 14,
          gap: 10,
          borderBottomWidth: 1,
          borderBottomColor: C.border,
        }}
      >
        {cells.map((c, i) => (
          <Text
            key={i}
            numberOfLines={1}
            style={{
              fontFamily: mono(700),
              fontSize: 9.5,
              color: C.fg3,
              letterSpacing: 0.5,
              textTransform: 'uppercase',
              flex: c.width ? undefined : c.flex ?? 1,
              width: c.width,
              textAlign: c.align ?? 'left',
            }}
          >
            {c.text}
          </Text>
        ))}
      </View>
    );

  // Desktop/tablet: one table row. Phone: the first cell as the title line and
  // the rest as one wrapped "label value · label value" meta line.
  const dataRow = (key: string, cells: Cell[], labels: string[], first: boolean) => {
    if (isPhone) {
      const [title, ...rest] = cells;
      return (
        <View
          key={key}
          style={{
            paddingVertical: 9,
            paddingHorizontal: 14,
            gap: 3,
            borderTopWidth: first ? 0 : 1,
            borderTopColor: C.border,
          }}
        >
          <Text style={{ fontFamily: sans(600), fontSize: 13, color: title.color ?? C.fg }} numberOfLines={2}>
            {title.text}
          </Text>
          <Text style={{ fontFamily: mono(400), fontSize: 10.5, color: C.fg2, lineHeight: 15 }}>
            {rest
              .map((c, i) => (labels[i + 1] ? `${labels[i + 1]} ${c.text}` : c.text))
              .join(' · ')}
          </Text>
        </View>
      );
    }
    return (
      <View
        key={key}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          paddingVertical: 8,
          paddingHorizontal: 14,
          gap: 10,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: C.border,
        }}
      >
        {cells.map((c, i) => (
          <Text
            key={i}
            numberOfLines={i === 0 ? 1 : 3}
            style={{
              fontFamily: i === 0 ? sans(500) : mono(c.strong ? 600 : 400),
              fontSize: i === 0 ? 12.5 : 11.5,
              color: c.color ?? (i === 0 ? C.fg : C.fg2),
              flex: c.width ? undefined : c.flex ?? 1,
              width: c.width,
              minWidth: 0,
              textAlign: c.align ?? 'left',
            }}
          >
            {c.text}
          </Text>
        ))}
      </View>
    );
  };

  const panel = (opts: {
    testID: string;
    title: string;
    caption: string;
    right?: string;
    children: React.ReactNode;
    wide?: boolean;
  }) => (
    <View
      key={opts.testID}
      testID={opts.testID}
      style={{
        backgroundColor: C.panel,
        borderRadius: CmdRadius.lg,
        borderWidth: 1,
        borderColor: C.border,
        overflow: 'hidden',
        ...(isPhone
          ? {}
          : { flexGrow: 1, flexBasis: opts.wide ? '100%' : 420, minWidth: 0 }),
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 4,
          gap: 10,
        }}
      >
        <SectionCaption tone="fg3" size={10.5}>
          {opts.title}
        </SectionCaption>
        {opts.right ? (
          <Text style={{ fontFamily: mono(400), fontSize: 9.5, color: C.fg3 }}>{opts.right}</Text>
        ) : null}
      </View>
      <Text
        style={[
          capStyle,
          { paddingHorizontal: 14, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: C.border },
        ]}
      >
        {opts.caption}
      </Text>
      {opts.children}
    </View>
  );

  const empty = (text: string) => <Text style={centerNote}>{text}</Text>;

  // value_by_category
  const categoryCells: Cell[] = [
    { text: T('section.inventoryCount.summary.colCategory'), flex: 2 },
    { text: T('section.inventoryCount.summary.colItems'), width: 60, align: 'right' },
    { text: T('section.inventoryCount.summary.colValue'), width: 110, align: 'right' },
  ];
  const categoryLabels = ['', T('section.inventoryCount.summary.colItems'), ''];
  const categoryPanel = panel({
    testID: 'weekly-summary-by-category',
    title: T('section.inventoryCount.summary.byCategoryTitle'),
    caption: T('section.inventoryCount.summary.byCategoryBasis'),
    right: formatMoney(value?.total ?? 0),
    children:
      !value || value.byCategory.length === 0 ? (
        empty(T('section.inventoryCount.summary.byCategoryEmpty'))
      ) : (
        <>
          {headRow(categoryCells)}
          {value.byCategory.map((c, i) =>
            dataRow(
              `cat:${c.category}`,
              [
                { text: c.category, flex: 2 },
                { text: String(c.itemCount), width: 60, align: 'right' },
                { text: formatMoney(c.value), width: 110, align: 'right', strong: true, color: C.fg },
              ],
              categoryLabels,
              i === 0,
            ),
          )}
        </>
      ),
  });

  // urgent_restock
  const urgentHead: Cell[] = [
    { text: T('section.inventoryCount.summary.colItem'), flex: 1.4 },
    { text: T('section.inventoryCount.summary.colCounted'), flex: 1.2 },
    { text: T('section.inventoryCount.summary.colPar'), width: 50, align: 'right' },
    { text: T('section.inventoryCount.summary.colDaysLeft'), width: 100, align: 'right' },
    { text: T('section.inventoryCount.summary.colNextDelivery'), flex: 1.1 },
    { text: T('section.inventoryCount.summary.colSuggested'), flex: 1.5 },
  ];
  const urgentLabels = urgentHead.map((c, i) => (i === 0 ? '' : c.text));
  const urgentFailed = !!ws.panelErrors.lowStock;
  const urgentPanel = panel({
    testID: 'weekly-summary-urgent',
    title: T('section.inventoryCount.summary.urgentTitle'),
    caption: T('section.inventoryCount.summary.urgentBasis', {
      date: formatLocalDate(count.localDate, locale),
    }),
    right: urgent ? String(urgent.length) : undefined,
    wide: true,
    children: urgentFailed ? (
      <Text style={[centerNote, { color: C.danger }]}>
        {T('section.inventoryCount.summary.urgentLoadFailed')}
      </Text>
    ) : urgent == null ? (
      empty(T('section.inventoryCount.summary.loading'))
    ) : urgent.length === 0 ? (
      empty(T('section.inventoryCount.summary.urgentEmpty'))
    ) : (
      <>
        {headRow(urgentHead)}
        {urgent.map((r, i) => {
          const sug = ws.suggestions?.[r.itemId];
          // No parseable delivery day for any of the item's vendors → the date
          // is the 7-day fallback; mark it so it doesn't read as a fact (M-1).
          const est = r.scheduleKnown ? '' : ` ${T('section.inventoryCount.summary.estimatedDate')}`;
          const nextDelivery = r.nextDeliveryDate
            ? `${formatLocalDate(r.nextDeliveryDate, locale)}${est}${r.nextVendorName ? ` · ${r.nextVendorName}` : ''}`
            : '—';
          return dataRow(
            `urgent:${r.itemId}`,
            [
              { text: r.name, flex: 1.4, color: C.danger },
              { text: formatCountedOnHand(r.onHand, r.cases, r.each, r.caseQty, r.unit), flex: 1.2, color: C.fg },
              { text: formatQty(r.par), width: 50, align: 'right' },
              {
                text:
                  r.daysLeft == null
                    ? T('section.inventoryCount.summary.noUsage')
                    : T('section.inventoryCount.summary.daysLeftValue', { days: round1(r.daysLeft).toFixed(1) }),
                width: 100,
                align: 'right',
                color: C.danger,
                strong: true,
              },
              { text: nextDelivery, flex: 1.1 },
              { text: sug ? formatCountedReorderSuggestion(sug, r.unit) : '—', flex: 1.5 },
            ],
            urgentLabels,
            i === 0,
          );
        })}
      </>
    ),
  });

  // overstock
  const overHead: Cell[] = [
    { text: T('section.inventoryCount.summary.colItem'), flex: 1.6 },
    { text: T('section.inventoryCount.summary.colCounted'), flex: 1 },
    { text: T('section.inventoryCount.summary.colPar'), width: 50, align: 'right' },
    { text: T('section.inventoryCount.summary.colMultiple'), width: 70, align: 'right' },
    { text: T('section.inventoryCount.summary.colAbovePar'), width: 100, align: 'right' },
  ];
  const overLabels = overHead.map((c, i) => (i === 0 || i === 3 ? '' : c.text));
  const overstockPanel = panel({
    testID: 'weekly-summary-overstock',
    title: T('section.inventoryCount.summary.overstockTitle'),
    caption: T('section.inventoryCount.summary.overstockBasis'),
    right: String(overstock.length),
    children:
      overstock.length === 0 ? (
        empty(T('section.inventoryCount.summary.overstockEmpty'))
      ) : (
        <>
          {headRow(overHead)}
          {overstock.map((r, i) =>
            dataRow(
              `over:${r.itemId}`,
              [
                { text: r.name, flex: 1.6 },
                { text: `${formatQty(r.qty)} ${r.unit}`.trim(), flex: 1, color: C.fg },
                { text: formatQty(r.par), width: 50, align: 'right' },
                {
                  text: T('section.inventoryCount.summary.multipleValue', { multiple: round1(r.multiple).toFixed(1) }),
                  width: 70,
                  align: 'right',
                  color: C.warn,
                  strong: true,
                },
                {
                  text: r.aboveParValue == null ? T('section.inventoryCount.summary.noCost') : formatMoney(r.aboveParValue),
                  width: 100,
                  align: 'right',
                  strong: true,
                  color: C.fg,
                },
              ],
              overLabels,
              i === 0,
            ),
          )}
        </>
      ),
  });

  // not_moving
  const nmHead: Cell[] = [
    { text: T('section.inventoryCount.summary.colItem'), flex: 1.6 },
    { text: T('section.inventoryCount.summary.colCounted'), flex: 1 },
    { text: T('section.inventoryCount.summary.colUnchanged'), width: 130, align: 'right' },
    { text: T('section.inventoryCount.summary.colValue'), width: 100, align: 'right' },
  ];
  const nmLabels = nmHead.map((c, i) => (i === 0 || i === 2 ? '' : c.text));
  const notMovingPanel = panel({
    testID: 'weekly-summary-not-moving',
    title: T('section.inventoryCount.summary.notMovingTitle'),
    caption: T('section.inventoryCount.summary.notMovingBasis'),
    right: notMoving && !notMoving.needsMoreCounts ? String(notMoving.rows.length) : undefined,
    children:
      !notMoving || notMoving.needsMoreCounts ? (
        empty(T('section.inventoryCount.summary.notMovingNeeds', { count: base.chainDepth }))
      ) : notMoving.rows.length === 0 ? (
        empty(T('section.inventoryCount.summary.notMovingEmpty'))
      ) : (
        <>
          {headRow(nmHead)}
          {notMoving.rows.map((r, i) =>
            dataRow(
              `nm:${r.itemId}`,
              [
                { text: r.name, flex: 1.6 },
                { text: `${formatQty(r.qty)} ${r.unit}`.trim(), flex: 1, color: C.fg },
                {
                  text: T('section.inventoryCount.summary.weeksUnchanged', { count: r.streak }),
                  width: 130,
                  align: 'right',
                },
                {
                  text: r.value == null ? T('section.inventoryCount.summary.noCost') : formatMoney(r.value),
                  width: 100,
                  align: 'right',
                  strong: true,
                  color: C.fg,
                },
              ],
              nmLabels,
              i === 0,
            ),
          )}
        </>
      ),
  });

  // P2 / P3 reserved panels (spec "Phasing": reserve and label "coming soon").
  const soonPanel = (testID: string, title: string, text: string) =>
    panel({
      testID,
      title,
      caption: text,
      right: T('section.inventoryCount.summary.comingSoon'),
      children: null,
    });

  return (
    <ScrollView
      testID="weekly-summary"
      style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{ padding: pad, gap: 14, paddingBottom: 60 }}
    >
      {header}
      <Text testID="weekly-summary-window" style={{ fontFamily: mono(600), fontSize: 12, color: hasPrevious ? C.fg : C.warn }}>
        {windowLine}
      </Text>
      {picker}
      {kpis}
      <View style={isPhone ? { gap: 14 } : { flexDirection: 'row', flexWrap: 'wrap', gap: 14 }}>
        {urgentPanel}
        {categoryPanel}
        {overstockPanel}
        {notMovingPanel}
        {soonPanel(
          'weekly-summary-food-cost-soon',
          T('section.inventoryCount.summary.foodCostTitle'),
          T('section.inventoryCount.summary.foodCostSoon'),
        )}
        {soonPanel(
          'weekly-summary-gaps-soon',
          T('section.inventoryCount.summary.gapsTitle'),
          T('section.inventoryCount.summary.gapsSoon'),
        )}
      </View>
    </ScrollView>
  );
}
