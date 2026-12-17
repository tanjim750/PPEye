import { Href, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Dimensions,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Icon } from '@/components/ui/Icon';
import { assets } from '@/constants/assets';
import {
  formatWorkerCheckTime,
  formatWorkerCheckTitle,
  useWorkerChecks,
  WorkerCheck,
} from '@/features/submissions/services/workerChecks.service';
import {
  setPendingResubmissionContext,
  setPendingSubmissionReviewSite,
  setPendingSubmissionReviewTarget,
} from '@/features/submissions/services/pendingSubmissionReview.service';
import { SubmissionDetailsBottomSheet } from '@/features/submissions/components/SubmissionDetailsBottomSheet';

type HistoryTab = 'all' | 'pending' | 'unsafe';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');

const reasonIcons: Record<string, { ios: string; android: string; web: string }> = {
  anchorage: { ios: 'anchor', android: 'anchor', web: 'anchor' },
  harness: { ios: 'figure.stand', android: 'accessibility_new', web: 'accessibility_new' },
  helmet: { ios: 'wrench.and.screwdriver', android: 'construction', web: 'construction' },
  lanyard: { ios: 'link', android: 'link', web: 'link' },
  other: { ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' },
  shoes: { ios: 'shoeprints.fill', android: 'directions_walk', web: 'directions_walk' },
};

function getInitialHistoryThumb(check: WorkerCheck): { uri: string; cacheKey?: string } | null {
  const knownPath =
    check.workerReviews?.find((w) => w.frontDriveId)?.frontDriveId ||
    check.workerReviews?.find((w) => w.backDriveId)?.backDriveId ||
    null;

  if (knownPath) {
    try {
      const { getCachedImageUriSync } = require('@/utils/image');
      const local = getCachedImageUriSync(knownPath);
      if (local && (Platform.OS !== 'web' || !local.startsWith('file://'))) {
        return { uri: local, cacheKey: knownPath };
      }
      const { getCachedSignedUrl } = require('@/services/storage/supabase-storage.client');
      const bucket = knownPath.startsWith('users/') ? 'avatars' : 'evidence';
      const signed = getCachedSignedUrl(bucket, knownPath);
      if (signed) return { uri: signed, cacheKey: knownPath };
    } catch {}
  }

  const directUri = check.image?.uri || check.workerReviews?.find((w) => w.frontUri || w.backUri)?.frontUri || check.workerReviews?.find((w) => w.backUri)?.backUri || null;
  if (directUri) return { uri: directUri, cacheKey: knownPath || undefined };

  const subId = check.submissionId || Number(String(check.id).replace(/\D/g, ''));
  if (subId && !isNaN(subId)) {
    try {
      const { getPreloadedSubmissionMediaSync, getCachedSignedUrl } = require('@/services/storage/supabase-storage.client');
      const { getCachedImageUriSync } = require('@/utils/image');
      const bundle = getPreloadedSubmissionMediaSync(subId);
      if (bundle && bundle.workers.length > 0) {
        const p = bundle.workers[0]?.frontPath || bundle.workers[0]?.backPath;
        if (p) {
          const local = getCachedImageUriSync(p);
          if (local && (Platform.OS !== 'web' || !local.startsWith('file://'))) {
            return { uri: local, cacheKey: p };
          }
          const signed = bundle.signedUrls[p] || getCachedSignedUrl('evidence', p);
          if (signed) return { uri: signed, cacheKey: p };
        }
      }
    } catch {}
  }
  return null;
}

const HistoryCheckThumbnail = memo(function HistoryCheckThumbnail({ check }: { check: WorkerCheck }) {
  const initial = useMemo(() => getInitialHistoryThumb(check), [check.id, check.submissionId, check.image?.uri]);
  const [sourceData, setSourceData] = useState<{ uri: string; cacheKey?: string } | null>(initial);
  const [retryTick, setRetryTick] = useState(0);
  const pathRef = useRef<string | null>(initial?.cacheKey || null);

  const setSourceDataSafe = useCallback((next: { uri: string; cacheKey?: string } | null) => {
    setSourceData((prev) => {
      if (prev?.uri === next?.uri && prev?.cacheKey === next?.cacheKey) return prev;
      return next;
    });
  }, []);

  useEffect(() => {
    let isCancelled = false;
    async function resolveThumb() {
      const knownPath =
        check.workerReviews?.find((w) => w.frontDriveId)?.frontDriveId ||
        check.workerReviews?.find((w) => w.backDriveId)?.backDriveId ||
        null;

      const currentDirect = check.image?.uri || check.workerReviews?.find((w) => w.frontUri || w.backUri)?.frontUri || check.workerReviews?.find((w) => w.backUri)?.backUri || null;
      if (currentDirect && !currentDirect.startsWith('file://')) {
        if (knownPath) pathRef.current = knownPath;
        setSourceDataSafe({ uri: currentDirect, cacheKey: knownPath || undefined });
        return;
      }

      const subId = check.submissionId || Number(String(check.id).replace(/\D/g, ''));
      if (subId && !isNaN(subId)) {
        try {
          const { getSubmissionWorkerPhotos, supabaseStorageService } = require('@/services/storage/supabase-storage.client');
          let photoPath: string | null = knownPath;
          if (!photoPath) {
            const photosMap: Map<string, string> = await getSubmissionWorkerPhotos(subId);
            if (photosMap && photosMap.size > 0) {
              const first = Array.from(photosMap.values())[0];
              photoPath = typeof first === 'string' ? first : null;
            }
          }
          if (photoPath && !isCancelled) {
            pathRef.current = photoPath;
            if (Platform.OS !== 'web') {
              const { getCachedImageUri } = require('@/utils/image');
              const localCached = await getCachedImageUri(photoPath).catch(() => null);
              if (localCached && !isCancelled) {
                setSourceDataSafe({ uri: localCached, cacheKey: photoPath });
                check.image = { uri: localCached };
                return;
              }
            }
            const bucket = photoPath.startsWith('users/') ? 'avatars' : 'evidence';
            const signedRes = await supabaseStorageService.createSignedUrl(bucket, photoPath, 86400 * 7);
            const urlStr = typeof signedRes === 'string' ? signedRes : signedRes?.signedUrl;
            if (urlStr && typeof urlStr === 'string' && urlStr.startsWith('http') && !isCancelled) {
              setSourceDataSafe({ uri: urlStr, cacheKey: photoPath });
              check.image = { uri: urlStr };
              return;
            }
          }
        } catch {}
      }

      if (currentDirect && !isCancelled) {
        setSourceDataSafe({ uri: currentDirect, cacheKey: knownPath || undefined });
      }
    }
    void resolveThumb();
    return () => {
      isCancelled = true;
    };
  }, [check.image?.uri, check.id, check.submissionId, retryTick, setSourceDataSafe]);

  if (sourceData?.uri) {
    return (
      <Image
        cachePolicy="memory-disk"
        contentFit="cover"
        onError={() => {
          if (sourceData.uri.startsWith('file://')) {
            try {
              const { evictCachedImageSync, invalidateImageCache } = require('@/utils/image');
              evictCachedImageSync(sourceData.uri);
              if (pathRef.current) {
                evictCachedImageSync(pathRef.current);
                void invalidateImageCache(pathRef.current).catch(() => {});
              }
            } catch {}
            check.image = undefined;
            setSourceDataSafe(null);
            setRetryTick((c) => c + 1);
          }
        }}
        priority="high"
        recyclingKey={sourceData.cacheKey || sourceData.uri}
        source={{ uri: sourceData.uri, cacheKey: sourceData.cacheKey }}
        style={styles.thumbnail}
        transition={150}
      />
    );
  }

  return (
    <View style={styles.pendingThumbnail}>
      <Icon
        color={colors.outlineVariant}
        name={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
        size={24}
      />
    </View>
  );
});

export function SubmissionHistoryScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ filter?: string; submissionId?: string; workerNumber?: string }>();
  const { t, i18n } = useTranslation('home');
  const { safeChecks, pendingChecks, unsafeChecks, resubmitWorkerCheck } = useWorkerChecks();

  const handleGoHome = useCallback(() => {
    router.replace('/(external)' as Href);
  }, [router]);

  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        handleGoHome();
        return true;
      });

      return () => {
        subscription.remove();
      };
    }, [handleGoHome])
  );

  // Tabs: "all" (safe workers), "pending" (awaiting review), "unsafe" (action required)
  const initialTab: HistoryTab =
    params.filter === 'pending'
      ? 'pending'
      : params.filter === 'unsafe'
        ? 'unsafe'
        : 'all';
  const [activeTab, setActiveTab] = useState<HistoryTab>(initialTab);

  useEffect(() => {
    if (params.filter === 'pending') {
      setActiveTab('pending');
    } else if (params.filter === 'unsafe') {
      setActiveTab('unsafe');
    } else {
      setActiveTab('all');
    }
  }, [params.filter]);

  // Modal bottom sheet states
  const [selectedItem, setSelectedItem] = useState<WorkerCheck | null>(null);
  const [isDetailsModalVisible, setIsDetailsModalVisible] = useState(false);

  useEffect(() => {
    if (!selectedItem) return;
    const latest = [...safeChecks, ...pendingChecks, ...unsafeChecks].find(
      (c) => c.id === selectedItem.id
    );
    if (latest && latest !== selectedItem) {
      setSelectedItem(latest);
    }
  }, [safeChecks, pendingChecks, unsafeChecks, selectedItem]);

  function openDetailsModal(item: WorkerCheck) {
    setSelectedItem(item);
    setIsDetailsModalVisible(true);
  }

  // Auto-open specific submission details if passed via query params
  const hasAutoOpenedRef = useRef<string | null>(null);
  useEffect(() => {
    if (params.submissionId && hasAutoOpenedRef.current !== String(params.submissionId)) {
      const match = [...safeChecks, ...pendingChecks, ...unsafeChecks].find(
        (c) => String(c.submissionId) === String(params.submissionId) || c.id === String(params.submissionId)
      );
      if (match) {
        hasAutoOpenedRef.current = String(params.submissionId);
        setSelectedItem(match);
        setIsDetailsModalVisible(true);
      }
    }
  }, [params.submissionId, safeChecks, pendingChecks, unsafeChecks]);

  function closeModal() {
    setIsDetailsModalVisible(false);
    setSelectedItem(null);
    if (params.submissionId) {
      router.setParams({ submissionId: '' });
    }
  }

  function handleFixAndResubmit(item: WorkerCheck) {
    closeModal();
    const unsafeWorkers =
      item.workerReviews?.filter((w) => w.status === 'unsafe') || [];

    setPendingResubmissionContext({
      submissionId: item.submissionId,
      unsafeWorkers: unsafeWorkers.map((w) => ({
        workerInstanceId: w.workerInstanceId!,
        sequenceNo: w.sequenceNo,
      })),
      sequenceNo: unsafeWorkers[0]?.sequenceNo || 1,
      workerInstanceId: unsafeWorkers[0]?.workerInstanceId,
    });

    setPendingSubmissionReviewTarget({
      workerNumber: unsafeWorkers[0]?.sequenceNo || 1,
      side: 'FRONT',
    });
    setPendingSubmissionReviewSite(item.siteName || '');
    router.push('/continuous-ppe-capture' as Href);
  }

  // Both lists are sorted chronologically (latest time first)
  const displayedList = (
    activeTab === 'all'
      ? safeChecks
      : activeTab === 'pending'
        ? pendingChecks
        : unsafeChecks
  )
    .slice()
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.shell}>
        {/* Header */}
        <View style={styles.header}>
          <Pressable
            accessibilityLabel="Go back"
            accessibilityRole="button"
            onPress={handleGoHome}
            style={({ pressed }) => [styles.backButton, pressed && styles.pressedOpacity]}>
            <Icon
              color={colors.primary}
              name={{ ios: 'arrow.left', android: 'arrow_back', web: 'arrow_back' }}
              size={22}
            />
          </Pressable>
          <Text style={styles.headerTitle}>{t('external.history.title', { defaultValue: 'History' })}</Text>
          <View style={styles.headerPlaceholder} />
        </View>

        {/* Tab Segment Controls: "All History", "All pending", and "All Unsafe" */}
        <View style={styles.tabContainer}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setActiveTab('all')}
            style={[styles.tabButton, activeTab === 'all' && styles.tabButtonActive]}>
            <Text
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              numberOfLines={1}
              style={[styles.tabButtonText, activeTab === 'all' && styles.tabButtonTextActive]}>
              {t('external.history.allTab', { defaultValue: 'All History' })}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => setActiveTab('pending')}
            style={[styles.tabButton, activeTab === 'pending' && styles.tabButtonActive]}>
            <Text
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              numberOfLines={1}
              style={[
                styles.tabButtonText,
                activeTab === 'pending' && styles.tabButtonTextActive,
              ]}>
              {t('external.history.pendingTab', { defaultValue: 'All pending' })}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => setActiveTab('unsafe')}
            style={[styles.tabButton, activeTab === 'unsafe' && styles.tabButtonActive]}>
            <Text
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              numberOfLines={1}
              style={[
                styles.tabButtonText,
                activeTab === 'unsafe' && styles.tabButtonTextActive,
              ]}>
              {t('external.history.unsafeTab', { defaultValue: 'All Unsafe' })}
            </Text>
          </Pressable>
        </View>

        {/* Floating Counter Badge for Pending Checks (matches Reviewer floating pill) */}
        {activeTab === 'pending' && pendingChecks.length > 0 && (
          <View style={styles.floatingBadgeContainer}>
            <View style={styles.floatingBadge}>
              <Icon
                color="#ca8a04"
                name={{ ios: 'clock.fill', android: 'schedule', web: 'schedule' }}
                size={14}
                weight="bold"
              />
              <Text style={styles.floatingBadgeText}>
                {t('external.history.waitingCount', {
                  count: pendingChecks.length,
                  defaultValue: `${pendingChecks.length} waiting for review`,
                })}
              </Text>
            </View>
          </View>
        )}

        {/* Worker Cards Feed (Sorted chronologically by time) */}
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          style={styles.scroll}>
          {displayedList.length === 0 ? (
            <View style={styles.emptyContainer}>
              <Icon
                color={colors.outlineVariant}
                name={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
                size={42}
              />
              <Text style={styles.emptyText}>
                {activeTab === 'all'
                  ? t('external.history.noSafe', { defaultValue: 'No safe records found' })
                  : activeTab === 'pending'
                    ? t('external.history.noPending', { defaultValue: 'No pending submissions' })
                    : t('external.history.noUnsafe', { defaultValue: 'No unsafe records found' })}
              </Text>
            </View>
          ) : (
            <View style={styles.feed}>
              {displayedList.map((item, index) => {
                const isSafe = item.status === 'safe';
                const statusLabel = t(`external.statuses.${item.status}`);

                return (
                  <Pressable
                    accessibilityRole="button"
                    key={item.id}
                    onPress={() => openDetailsModal(item)}
                    style={({ pressed }) => [
                      styles.feedRow,
                      index < displayedList.length - 1 && styles.feedDivider,
                      pressed && styles.pressed,
                    ]}>
                    <HistoryCheckThumbnail check={item} />

                    <View style={styles.feedCopy}>
                      <View style={styles.feedTitleRow}>
                        <Text numberOfLines={1} style={styles.workerName}>
                          {formatWorkerCheckTitle(item, t, i18n.language)}
                        </Text>
                        <Text style={styles.time}>
                          {formatWorkerCheckTime(item, t)}
                        </Text>
                      </View>

                      {/* Workers count summary text - matches Reviewer side */}
                      {item.workerReviews && item.workerReviews.length > 0 && (
                        <Text style={styles.workerSummaryText}>
                          {activeTab === 'unsafe' || (activeTab === 'all' && item.status === 'unsafe' && !item.workerReviews.some(w => w.status === 'safe'))
                            ? `${item.workerReviews.filter((w) => w.status === 'unsafe').length} of ${item.totalSubmissionWorkers || item.workerCount || item.workerReviews.length} ${item.totalSubmissionWorkers === 1 ? 'worker' : 'workers'} unsafe`
                            : activeTab === 'all'
                            ? `${item.workerReviews.filter((w) => w.status === 'safe').length} of ${item.totalSubmissionWorkers || item.workerCount || item.workerReviews.length} ${item.totalSubmissionWorkers === 1 ? 'worker' : 'workers'} safe`
                            : `${item.totalSubmissionWorkers || item.workerCount || item.workerReviews.length} workers pending review`}
                        </Text>
                      )}

                      <View style={styles.metaRow}>
                        <View
                          style={[
                            styles.statusChip,
                            (activeTab === 'all' || (item.status === 'safe' && activeTab !== 'unsafe')) && styles.safeChip,
                            (activeTab === 'unsafe' || (item.status === 'unsafe' && activeTab !== 'all')) && styles.unsafeChip,
                            item.status === 'review' && styles.reviewChip,
                          ]}>
                          {activeTab === 'all' || (item.status === 'safe' && activeTab !== 'unsafe') ? (
                            <Icon
                              color={colors.successGreen}
                              name={{
                                ios: 'checkmark.circle.fill',
                                android: 'check_circle',
                                web: 'check_circle',
                              }}
                              size={12}
                            />
                          ) : activeTab === 'unsafe' || item.status === 'unsafe' ? (
                            <Icon
                              color={colors.error}
                              name={{
                                ios: 'exclamationmark.triangle.fill',
                                android: 'warning',
                                web: 'warning',
                              }}
                              size={12}
                            />
                          ) : (
                            <Icon
                              color={colors.pendingYellow}
                              name={{ ios: 'clock.fill', android: 'schedule', web: 'schedule' }}
                              size={12}
                            />
                          )}
                          <Text
                            style={[
                              styles.statusText,
                              (activeTab === 'all' || (item.status === 'safe' && activeTab !== 'unsafe')) && styles.safeText,
                              (activeTab === 'unsafe' || (item.status === 'unsafe' && activeTab !== 'all')) && styles.unsafeText,
                              item.status === 'review' && styles.reviewText,
                            ]}>
                            {activeTab === 'unsafe'
                              ? `${item.workerReviews?.filter((w) => w.status === 'unsafe').length || 1} Unsafe`
                              : activeTab === 'all'
                              ? `${item.workerReviews?.filter((w) => w.status === 'safe').length || 1} Safe`
                              : statusLabel}
                          </Text>
                        </View>

                        {isSafe ? (
                          <Text style={styles.badgeHint}>
                            {t('external.history.approvedByEhs')}
                          </Text>
                        ) : null}

                        <Text style={styles.viewDetailsText}>Tap to view details</Text>
                      </View>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </ScrollView>

        {/* Bottom Navigation */}
        <View
          style={[
            styles.bottomNav,
            {
              paddingBottom: Math.max(insets.bottom, 8),
              height: 56 + Math.max(insets.bottom, 8),
            },
          ]}>
          <Pressable
            accessibilityRole="button"
            onPress={handleGoHome}
            style={({ pressed }) => [styles.navItem, pressed && styles.navPressed]}>
            <Icon
              color={colors.textMuted}
              name={{ ios: 'house', android: 'home', web: 'home' }}
              size={20}
            />
            <Text style={styles.navText}>{t('external.bottomNav.home')}</Text>
          </Pressable>

          <Pressable accessibilityRole="button" style={styles.navItemActive}>
            <Icon
              color="#00376f"
              name={{ ios: 'clock.arrow.circlepath', android: 'history', web: 'history' }}
              size={20}
              weight="bold"
            />
            <Text style={styles.navTextActive}>{t('external.bottomNav.history')}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/settings' as any)}
            style={({ pressed }) => [styles.navItem, pressed && styles.navPressed]}>
            <Icon
              color={colors.textMuted}
              name={{ ios: 'gear', android: 'settings', web: 'settings' }}
              size={20}
            />
            <Text style={styles.navText}>{t('external.bottomNav.settings')}</Text>
          </Pressable>
        </View>
      </View>

      {/* Bottom Sheet Details Modal for Safe, Unsafe & Pending Inspection Details */}
      <SubmissionDetailsBottomSheet
        contextTab={activeTab}
        visible={isDetailsModalVisible}
        item={selectedItem}
        onClose={closeModal}
        onFixAndResubmit={handleFixAndResubmit}
      />
    </SafeAreaView>
  );
}

const colors = {
  background: '#f9f9ff',
  borderSubtle: '#E4E7EC',
  chipGreen: 'rgba(22, 163, 74, 0.12)',
  chipRed: 'rgba(186, 26, 26, 0.12)',
  chipYellow: 'rgba(234, 179, 8, 0.15)',
  chipOrange: 'rgba(234, 88, 12, 0.15)',
  chipReview: 'rgba(234, 179, 8, 0.15)',
  error: '#ba1a1a',
  outline: '#74777F',
  outlineVariant: '#c0c7d5',
  primary: '#0082F0',
  secondary: '#005DB6',
  tertiary: '#D36001',
  neutral: '#74777F',
  safetyBlue: '#0082F0',
  secondaryContainer: '#63a1ff',
  successGreen: '#16A34A',
  pendingYellow: '#CA8A04',
  inProgressOrange: '#EA580C',
  surface: '#ffffff',
  surfaceContainer: '#ebedf7',
  tertiaryContainer: '#CA8A04',
  text: '#181c22',
  textMuted: '#555e6d',
  white: '#ffffff',
};

const styles = StyleSheet.create({
  safeArea: {
    backgroundColor: colors.background,
    flex: 1,
  },
  shell: {
    alignSelf: 'center',
    backgroundColor: colors.background,
    flex: 1,
    maxWidth: 448,
    overflow: 'hidden',
    width: '100%',
  },
  header: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderBottomColor: colors.outlineVariant,
    borderBottomWidth: 1,
    flexDirection: 'row',
    height: 56,
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  backButton: {
    alignItems: 'center',
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  headerTitle: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
  },
  headerPlaceholder: {
    height: 40,
    width: 40,
  },
  tabContainer: {
    backgroundColor: '#ebedf7',
    borderColor: '#d8dce6',
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 6,
    marginHorizontal: 16,
    marginTop: 12,
    marginBottom: 8,
    padding: 4,
  },
  tabButton: {
    alignItems: 'center',
    borderRadius: 8,
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
    paddingVertical: 10,
  },
  tabButtonActive: {
    backgroundColor: colors.primary,
    shadowColor: '#000000',
    shadowOffset: { height: 1, width: 0 },
    shadowOpacity: 0.1,
    shadowRadius: 3,
  },
  tabButtonText: {
    color: colors.textMuted,
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.1,
  },
  tabButtonTextActive: {
    color: colors.white,
  },
  floatingBadgeContainer: {
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 2,
    marginBottom: 8,
  },
  floatingBadge: {
    alignItems: 'center',
    backgroundColor: '#fffbeb',
    borderColor: '#fde68a',
    borderRadius: 20,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 5,
    shadowColor: '#000000',
    shadowOffset: { height: 1, width: 0 },
    shadowOpacity: 0.08,
    shadowRadius: 3,
    elevation: 2,
  },
  floatingBadgeText: {
    color: '#b45309',
    fontSize: 12,
    fontWeight: '700',
  },
  resubmitButton: {
    alignItems: 'center',
    backgroundColor: '#ebedf7',
    borderColor: '#c0c7d5',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    marginLeft: 'auto',
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  resubmitButtonText: {
    color: '#00376f',
    fontSize: 11,
    fontWeight: '700',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 24,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  feed: {
    backgroundColor: colors.surface,
    borderColor: colors.outlineVariant,
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'hidden',
  },
  feedRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
    padding: 16,
  },
  feedDivider: {
    borderBottomColor: colors.outlineVariant,
    borderBottomWidth: 1,
  },
  thumbnail: {
    backgroundColor: colors.surfaceContainer,
    borderRadius: 8,
    height: 48,
    width: 48,
  },
  pendingThumbnail: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainer,
    borderRadius: 8,
    height: 48,
    justifyContent: 'center',
    width: 48,
  },
  feedCopy: {
    flex: 1,
    gap: 6,
    minWidth: 0,
  },
  feedTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
  workerName: {
    color: colors.text,
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
    lineHeight: 22,
  },
  time: {
    color: colors.textMuted,
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 16,
    textAlign: 'right',
    flexShrink: 0,
  },
  metaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  statusChip: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderRadius: 999,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  safeChip: {
    backgroundColor: colors.chipGreen,
  },
  unsafeChip: {
    backgroundColor: colors.chipRed,
  },
  reviewChip: {
    backgroundColor: colors.chipReview,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '600',
    lineHeight: 16,
  },
  safeText: {
    color: colors.successGreen,
  },
  unsafeText: {
    color: colors.error,
  },
  reviewText: {
    color: colors.pendingYellow,
  },
  badgeHint: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '500',
  },
  workerSummaryText: {
    color: colors.textMuted,
    fontSize: 12,
    fontWeight: '500',
    marginTop: -2,
  },
  viewDetailsContainer: {
    justifyContent: 'center',
    alignItems: 'flex-end',
    paddingLeft: 4,
  },
  viewDetailsText: {
    color: colors.primary,
    fontSize: 11,
    fontWeight: '600',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 64,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: 14,
    marginTop: 12,
  },
  bottomNav: {
    alignItems: 'center',
    backgroundColor: '#ffffff',
    borderTopColor: colors.outlineVariant,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingHorizontal: 8,
    shadowColor: '#000000',
    shadowOffset: { height: -2, width: 0 },
    shadowOpacity: 0.12,
    shadowRadius: 8,
    elevation: 8,
  },
  navItemActive: {
    alignItems: 'center',
    backgroundColor: colors.secondaryContainer,
    borderRadius: 999,
    flex: 1,
    justifyContent: 'center',
    marginHorizontal: 4,
    paddingVertical: 4,
    transform: [{ scale: 0.95 }],
  },
  navItem: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    paddingVertical: 4,
  },
  navText: {
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: '700',
    marginTop: 2,
  },
  navTextActive: {
    color: '#00376f',
    fontSize: 10,
    fontWeight: '700',
    marginTop: 2,
  },
  navPressed: {
    opacity: 0.7,
  },
  pressed: {
    backgroundColor: 'rgba(0, 0, 0, 0.04)',
  },
  pressedOpacity: {
    opacity: 0.7,
  },
});

export default SubmissionHistoryScreen;
