// src/screens/staff/screens/eod/StaffNextVendorSheet.tsx — Spec 208 §5 / §6.
//
// The post-submit "another vendor needs counting" prompt, built on the
// staff-local `BottomSheet`. Presentational: no data access; the decision of
// whether to show it and which vendor it names lives in `EODCount.tsx` (via
// the pure `nextUncountedVendor`), and both buttons call back into it.
//
// "Count later", a scrim tap and Android back all go through `onLater`
// (`BottomSheet` routes the scrim + `onRequestClose` to `onClose`), so they
// behave identically (R7).
//
// The outcome line above the title repeats the submit toast's text with the
// SAME catalog keys (§6): the Modal draws over the root bottom toast on every
// platform, so without it the "Queued" / "N skipped" notices would be hidden
// for the toast's whole lifetime. The toast itself is unchanged (R13).

import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { BottomSheet } from '../../components/BottomSheet';
import { Button } from '../../components/Button';
import { useI18n } from '../../i18n';
import { useStaffColors, useStaffTokens, type StaffTokens } from '../../theme';

/** The submit outcomes that can open the prompt (R1). */
export type NextVendorOutcome = 'success' | 'success-replay' | 'queued';

export interface StaffNextVendorSheetProps {
  visible: boolean;
  /** The target vendor's chip name, untranslated (R5). */
  vendorName: string;
  /** Drives the in-sheet outcome line (§6); null renders no line. */
  outcome: NextVendorOutcome | null;
  /** Spec 199 — skipped-item count from a `success` outcome. */
  skippedCount?: number;
  onContinue: () => void;
  /** "Count later" button, scrim tap and Android back. */
  onLater: () => void;
}

export function StaffNextVendorSheet({
  visible,
  vendorName,
  outcome,
  skippedCount,
  onContinue,
  onLater,
}: StaffNextVendorSheetProps) {
  const c = useStaffColors();
  const T = useStaffTokens();
  const { t } = useI18n();
  const styles = useMemo(() => makeStyles(T), [T]);

  if (!visible) return null;

  // §6 — the same keys the outcome toast uses (no new copy).
  const noticeText1 =
    outcome === 'success'
      ? t('eod.toast.submitted')
      : outcome === 'success-replay'
        ? t('eod.toast.alreadySubmitted')
        : outcome === 'queued'
          ? t('eod.toast.queued')
          : null;
  const noticeText2 =
    outcome === 'success' && skippedCount && skippedCount > 0
      ? t('eod.toast.skippedItems', { count: skippedCount })
      : null;

  const header = (
    <View style={[styles.header, { borderBottomColor: c.border }]}>
      {noticeText1 ? (
        <View testID="eod-next-vendor-notice">
          <Text style={[styles.notice, { color: c.success }]}>{noticeText1}</Text>
          {noticeText2 ? (
            <Text style={[styles.noticeSub, { color: c.textSecondary }]}>{noticeText2}</Text>
          ) : null}
        </View>
      ) : null}
      <Text
        testID="eod-next-vendor-title"
        accessibilityRole="header"
        style={[styles.title, { color: c.text }]}
      >
        {t('eod.nextVendor.title')}
      </Text>
    </View>
  );

  const footer = (
    <View style={[styles.footer, { borderTopColor: c.border }]}>
      <View style={styles.footerBtn}>
        <Button
          label={t('eod.nextVendor.later')}
          variant="secondary"
          onPress={onLater}
          testID="eod-next-vendor-later"
        />
      </View>
      <View style={styles.footerBtn}>
        <Button
          label={t('eod.nextVendor.continue')}
          onPress={onContinue}
          testID="eod-next-vendor-continue"
        />
      </View>
    </View>
  );

  return (
    <BottomSheet
      visible={visible}
      onClose={onLater}
      heightFraction={0.4}
      header={header}
      footer={footer}
      accessibilityLabel={t('eod.nextVendor.title')}
    >
      <View testID="eod-next-vendor-sheet" style={styles.root}>
        <ScrollView contentContainerStyle={styles.body}>
          <Text testID="eod-next-vendor-body" style={[styles.bodyText, { color: c.text }]}>
            {t('eod.nextVendor.body', { vendor: vendorName })}
          </Text>
        </ScrollView>
      </View>
    </BottomSheet>
  );
}

const makeStyles = (T: StaffTokens) =>
  StyleSheet.create({
    header: {
      paddingHorizontal: T.spacing.lg,
      paddingTop: T.spacing.md,
      paddingBottom: T.spacing.sm,
      borderBottomWidth: 1,
      gap: T.spacing.xs,
    },
    notice: {
      fontSize: T.typography.caption,
      fontWeight: T.typography.semibold,
    },
    noticeSub: {
      fontSize: T.typography.caption,
      marginTop: 2,
    },
    title: {
      fontSize: T.typography.title,
      fontWeight: T.typography.bold,
    },
    root: {
      flex: 1,
    },
    body: {
      paddingHorizontal: T.spacing.lg,
      paddingTop: T.spacing.md,
      paddingBottom: T.spacing.md,
    },
    bodyText: {
      fontSize: T.typography.body,
    },
    footer: {
      flexDirection: 'row',
      gap: T.spacing.sm,
      paddingHorizontal: T.spacing.lg,
      paddingTop: T.spacing.sm,
      paddingBottom: T.spacing.sm,
      borderTopWidth: 1,
    },
    footerBtn: {
      flex: 1,
    },
  });

export default StaffNextVendorSheet;
