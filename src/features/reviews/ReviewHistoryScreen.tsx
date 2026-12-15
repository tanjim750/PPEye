import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import {
  ActivityIndicator,
  Animated,
  Dimensions,
  Modal,
  PanResponder,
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
import { FullscreenImageViewer } from '@/components/common/FullscreenImageViewer';
import { assets } from '@/constants/assets';
import {
  formatReviewDateTime,
  formatReviewTime,
  ReviewItem,
  sortReviewsChronologically,
  unsafeReasonLabels,
  useReviews,
} from '@/features/reviews/services/reviews.service';
import { supabase } from '@/services/supabase/client';
import { evictCachedImageSync, getCachedImageUri, invalidateImageCache } from '@/utils/image';
import { preloadSubmissionMedia } from '@/services/storage/supabase-storage.client';

const reviewerColors = {
  background: '#f9f9ff',
  card: '#ffffff',
  chipGreen: 'rgba(22, 163, 74, 0.1)',
  chipRed: 'rgba(186, 26, 26, 0.1)',
  errorRed: '#ba1a1a',
  outlineVariant: '#c0c7d5',
  primary: '#0082F0',
  primaryFixed: '#d5e3ff',
  successGreen: '#16A34A',
  surface: '#ffffff',
  surfaceContainerHigh: '#e5e8f1',
  text: '#181c22',
  textMuted: '#404753',
  white: '#ffffff',
};

const reasonIcons: Record<string, { ios: string; android: string; web: string }> = {
  anchorage: { ios: 'anchor', android: 'anchor', web: 'anchor' },
  harness: { ios: 'figure.stand', android: 'accessibility_new', web: 'accessibility_new' },
  helmet: { ios: 'wrench.and.screwdriver', android: 'construction', web: 'construction' },
  lanyard: { ios: 'link', android: 'link', web: 'link' },
  other: { ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' },
  shoes: { ios: 'shoeprints.fill', android: 'directions_walk', web: 'directions_walk' },
};

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');

function extractStoragePathFromSignedUrl(uri?: string | null): string | null {
  if (!uri || (!uri.startsWith('http://') && !uri.startsWith('https://'))) return null;
  const match = uri.match(/\/object\/(?:sign|public|authenticated)\/(?:evidence|avatars)\/([^?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function extractDriveId(fileIdOrUri?: string | null): string | null {
  if (!fileIdOrUri || !fileIdOrUri.trim()) return null;
  const clean = fileIdOrUri.trim();
  if (
    clean.startsWith('file://') ||
    clean.startsWith('ph://') ||
    clean.startsWith('content://')
  ) {
    return null;
  }
  // Ignore any Google Drive URLs or Drive file IDs
  if (
    clean.includes('drive.google.com') ||
    clean.includes('googleusercontent.com') ||
    clean.includes('googleapis.com/drive')
  ) {
    return null;
  }
  const signedPath = extractStoragePathFromSignedUrl(clean);
  if (signedPath) return signedPath;
  // Only accept Supabase storage paths
  if (
    clean.startsWith('submissions/') ||
    clean.startsWith('users/') ||
    (clean.includes('/') && !clean.startsWith('http://') && !clean.startsWith('https://'))
  ) {
    return clean;
  }
  return null;
}

export interface HistoryInspectionPhotoProps {
  badgeLabel: 'FRONT' | 'BACK';
  fileIdOrUri?: string | null;
  driveId?: string | null;
  submissionId?: string;
  workerSequenceNo: number;
  fallbackAsset: any;
  workerTitle: string;
  onPressZoom?: (source: any, title: string) => void;
}

export function HistoryInspectionPhoto({
  badgeLabel,
  fileIdOrUri,
  driveId: directDriveId,
  submissionId,
  workerSequenceNo,
  fallbackAsset,
  workerTitle,
  onPressZoom,
}: HistoryInspectionPhotoProps) {
  const parsedSubId = Number(String(submissionId || '').replace(/\D/g, ''));

  const initialResolved = useMemo(() => {
    let targetPath = directDriveId || extractDriveId(fileIdOrUri);
    if (!targetPath && !isNaN(parsedSubId) && parsedSubId > 0) {
      try {
        const { resolveSubmissionWorkerPhotoSync } = require('@/services/storage/supabase-storage.client');
        targetPath = resolveSubmissionWorkerPhotoSync(parsedSubId, workerSequenceNo || 1, badgeLabel);
      } catch {}
    }

    if (targetPath) {
      try {
        const { getCachedImageUriSync } = require('@/utils/image');
        const local = getCachedImageUriSync(targetPath);
        if (local && (Platform.OS !== 'web' || !local.startsWith('file://'))) {
          return { source: { uri: local, cacheKey: targetPath }, storagePath: targetPath };
        }
        const { getCachedSignedUrl } = require('@/services/storage/supabase-storage.client');
        const bucket = targetPath.startsWith('users/') ? 'avatars' : 'evidence';
        const cachedSigned = getCachedSignedUrl(bucket, targetPath);
        if (cachedSigned) {
          return { source: { uri: cachedSigned, cacheKey: targetPath }, storagePath: targetPath };
        }
      } catch {}
    }

    if (
      fileIdOrUri &&
      (fileIdOrUri.startsWith('file://') ||
        fileIdOrUri.startsWith('ph://') ||
        fileIdOrUri.startsWith('content://') ||
        fileIdOrUri.startsWith('http://') ||
        fileIdOrUri.startsWith('https://'))
    ) {
      const stableKey = targetPath || extractStoragePathFromSignedUrl(fileIdOrUri) || fileIdOrUri;
      return { source: { uri: fileIdOrUri, cacheKey: stableKey }, storagePath: targetPath };
    }

    return { source: null, storagePath: targetPath || null };
  }, [fileIdOrUri, directDriveId, parsedSubId, workerSequenceNo, badgeLabel]);

  const [photoSource, setPhotoSource] = useState<any>(initialResolved.source);
  const [isLoading, setIsLoading] = useState(!initialResolved.source);
  const [hasError, setHasError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const retryCountRef = useRef(0);
  const resolvedPathRef = useRef<string | null>(initialResolved.storagePath);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const updatePhotoSource = useCallback((next: any) => {
    setPhotoSource((prev: any) => {
      if (prev === next) return prev;
      if (
        prev &&
        next &&
        typeof prev === 'object' &&
        typeof next === 'object' &&
        prev.uri === next.uri &&
        prev.cacheKey === next.cacheKey
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const photoIdentityKey = `${parsedSubId || submissionId || ''}:${workerSequenceNo}:${badgeLabel}:${directDriveId || ''}:${fileIdOrUri || ''}`;
  const lastIdentityKeyRef = useRef(photoIdentityKey);

  useEffect(() => {
    let isCancelled = false;
    const identityChanged = lastIdentityKeyRef.current !== photoIdentityKey;
    if (identityChanged) {
      lastIdentityKeyRef.current = photoIdentityKey;
      retryCountRef.current = 0;
      resolvedPathRef.current = initialResolved.storagePath;
      updatePhotoSource(initialResolved.source);
      setIsLoading(!initialResolved.source);
    } else if (!photoSource && !initialResolved.source) {
      setIsLoading(true);
    }
    setHasError(false);

    async function resolveSource() {
      // 1. Resolve canonical Supabase storage path first whenever available
      let resolvedDriveId = directDriveId || extractDriveId(fileIdOrUri);
      let resolvedFileProvider: string | null = null;

      if (!resolvedDriveId && !isNaN(parsedSubId) && parsedSubId > 0) {
        try {
          const { resolveSubmissionWorkerPhoto } = require('@/services/storage/supabase-storage.client');
          const photoPath = await resolveSubmissionWorkerPhoto(parsedSubId, workerSequenceNo || 1, badgeLabel);
          if (photoPath) {
            resolvedDriveId = photoPath;
            resolvedFileProvider = 'SUPABASE';
          }
        } catch (err) {
          console.warn('[ReviewHistory] Error resolving worker photo:', err);
        }
      }

      if (resolvedDriveId && !resolvedDriveId.startsWith('http://') && !resolvedDriveId.startsWith('https://')) {
        resolvedPathRef.current = resolvedDriveId;
      }

      // 2. If we have a canonical Supabase storage path, prefer verified local disk file -> cached/fresh signed URL
      if (resolvedDriveId && !resolvedDriveId.startsWith('http://') && !resolvedDriveId.startsWith('https://')) {
        if (Platform.OS !== 'web') {
          const cached = await getCachedImageUri(resolvedDriveId).catch(() => null);
          if (cached && !isCancelled) {
            updatePhotoSource({ uri: cached, cacheKey: resolvedDriveId });
            setIsLoading(false);
            return;
          }
        }

        const isSupabase =
          resolvedFileProvider === 'SUPABASE' ||
          resolvedDriveId.startsWith('submissions/') ||
          resolvedDriveId.startsWith('users/') ||
          resolvedDriveId.includes('/');

        if (isSupabase) {
          try {
            const { supabaseStorageService, getCachedSignedUrl } = require('@/services/storage/supabase-storage.client');
            const bucket = resolvedDriveId.startsWith('users/') ? 'avatars' : 'evidence';
            const cachedSigned = getCachedSignedUrl(bucket, resolvedDriveId);
            if (cachedSigned && !isCancelled) {
              updatePhotoSource({ uri: cachedSigned, cacheKey: resolvedDriveId });
              setIsLoading(false);
              return;
            }
            const signedRes = await supabaseStorageService.createSignedUrl(bucket, resolvedDriveId, 86400);
            const urlStr = typeof signedRes === 'string' ? signedRes : signedRes?.signedUrl;
            if (urlStr && typeof urlStr === 'string' && urlStr.startsWith('http') && !isCancelled) {
              updatePhotoSource({ uri: urlStr, cacheKey: resolvedDriveId });
              setIsLoading(false);
              Image.prefetch(urlStr, 'memory-disk').catch(() => {});
              return;
            }
          } catch (supErr) {
            console.warn('[ReviewHistory] Error creating signed URL for:', resolvedDriveId, supErr);
          }
        }
      }

      // 3. Direct local file URI or already resolved HTTP signed URL fallback
      if (
        fileIdOrUri &&
        (fileIdOrUri.startsWith('file://') ||
          fileIdOrUri.startsWith('ph://') ||
          fileIdOrUri.startsWith('content://') ||
          fileIdOrUri.startsWith('http://') ||
          fileIdOrUri.startsWith('https://'))
      ) {
        if (fileIdOrUri.startsWith('file://') && Platform.OS !== 'web') {
          const verifiedLocal = await getCachedImageUri(fileIdOrUri).catch(() => null);
          if (!verifiedLocal) {
            evictCachedImageSync(fileIdOrUri);
            if (resolvedPathRef.current) evictCachedImageSync(resolvedPathRef.current);
          } else if (!isCancelled) {
            updatePhotoSource({ uri: verifiedLocal, cacheKey: resolvedPathRef.current || verifiedLocal });
            setIsLoading(false);
            return;
          }
        } else if (!isCancelled) {
          const stableKey = resolvedPathRef.current || extractStoragePathFromSignedUrl(fileIdOrUri) || fileIdOrUri;
          updatePhotoSource({ uri: fileIdOrUri, cacheKey: stableKey });
          setIsLoading(false);
          return;
        }
      }

      // 4. Fallback for sample/mock reviews
      if (!isCancelled) {
        if (!isNaN(parsedSubId) && parsedSubId > 0) {
          updatePhotoSource(null);
          setIsLoading(false);
        } else {
          updatePhotoSource(fallbackAsset);
          setIsLoading(false);
        }
      }
    }

    void resolveSource();

    return () => {
      isCancelled = true;
    };
  }, [photoIdentityKey, fileIdOrUri, directDriveId, parsedSubId, workerSequenceNo, badgeLabel, fallbackAsset, retryTick, initialResolved, updatePhotoSource]);

  const handleError = () => {
    const currentUri = typeof photoSource === 'object' ? photoSource?.uri : undefined;
    const storagePath = resolvedPathRef.current;

    // Self-heal 1: If a local file:// cache entry was purged or unreadable, evict it and switch immediately to signed URL
    if (currentUri && typeof currentUri === 'string' && currentUri.startsWith('file://')) {
      evictCachedImageSync(currentUri);
      if (storagePath) {
        evictCachedImageSync(storagePath);
        void invalidateImageCache(storagePath).catch(() => {});
        try {
          const { supabaseStorageService, getCachedSignedUrl } = require('@/services/storage/supabase-storage.client');
          const bucket = storagePath.startsWith('users/') ? 'avatars' : 'evidence';
          const cachedSigned = getCachedSignedUrl(bucket, storagePath);
          if (cachedSigned) {
            updatePhotoSource({ uri: cachedSigned, cacheKey: storagePath });
            setHasError(false);
            return;
          }
          setIsLoading(true);
          supabaseStorageService
            .createSignedUrl(bucket, storagePath, 86400)
            .then((res: any) => {
              const urlStr = typeof res === 'string' ? res : res?.signedUrl;
              if (isMountedRef.current && urlStr && urlStr.startsWith('http')) {
                updatePhotoSource({ uri: urlStr, cacheKey: storagePath });
                setHasError(false);
                setIsLoading(false);
              } else if (isMountedRef.current) {
                setIsLoading(false);
                setHasError(true);
              }
            })
            .catch(() => {
              if (isMountedRef.current) {
                setIsLoading(false);
                setHasError(true);
              }
            });
          return;
        } catch {}
      }
    }

    // Self-heal 2: Retry once with a force-refreshed signed URL if token expired or network hiccuped
    if (storagePath && retryCountRef.current < 1) {
      retryCountRef.current += 1;
      try {
        const { supabaseStorageService } = require('@/services/storage/supabase-storage.client');
        const bucket = storagePath.startsWith('users/') ? 'avatars' : 'evidence';
        setIsLoading(true);
        supabaseStorageService
          .createSignedUrl(bucket, storagePath, 86400, { forceRefresh: true })
          .then((res: any) => {
            const urlStr = typeof res === 'string' ? res : res?.signedUrl;
            if (isMountedRef.current && urlStr && urlStr.startsWith('http')) {
              updatePhotoSource({ uri: urlStr, cacheKey: storagePath });
              setHasError(false);
              setIsLoading(false);
            } else if (isMountedRef.current) {
              setIsLoading(false);
              setHasError(true);
            }
          })
          .catch(() => {
            if (isMountedRef.current) {
              setIsLoading(false);
              setHasError(true);
            }
          });
        return;
      } catch {}
    }

    setIsLoading(false);
    setHasError(true);
  };

  return (
    <Pressable
      accessibilityLabel={`Inspect ${badgeLabel} photo`}
      accessibilityRole="button"
      disabled={!photoSource && !hasError}
      onPress={() => {
        if (hasError) {
          retryCountRef.current = 0;
          setHasError(false);
          setIsLoading(true);
          setRetryTick((c) => c + 1);
          return;
        }
        if (photoSource && onPressZoom) {
          onPressZoom(photoSource, `${workerTitle} • ${badgeLabel} VIEW`);
        }
      }}
      style={detailsStyles.photoCard}>
      <View pointerEvents="none" style={detailsStyles.photoBadge}>
        <Text style={detailsStyles.photoBadgeText}>{badgeLabel}</Text>
      </View>

      {photoSource ? (
        <Image
          cachePolicy="memory-disk"
          contentFit="cover"
          onError={handleError}
          onLoad={() => setIsLoading(false)}
          onLoadEnd={() => setIsLoading(false)}
          priority="high"
          recyclingKey={photoSource?.cacheKey || photoSource?.uri || undefined}
          source={photoSource}
          style={detailsStyles.photoImg}
          transition={150}
        />
      ) : hasError ? (
        <View style={detailsStyles.photoPlaceholder}>
          <Icon
            color={reviewerColors.errorRed}
            name={{ ios: 'exclamationmark.triangle', android: 'warning', web: 'warning' }}
            size={22}
          />
          <Text style={detailsStyles.photoPlaceholderText}>Failed to load</Text>
        </View>
      ) : !isLoading ? (
        <View style={detailsStyles.photoPlaceholder}>
          <Icon
            color={reviewerColors.outlineVariant}
            name={{ ios: 'camera.fill', android: 'photo_camera', web: 'photo_camera' }}
            size={22}
          />
          <Text style={detailsStyles.photoPlaceholderText}>No photo</Text>
        </View>
      ) : null}

      {isLoading && (
        <View pointerEvents="none" style={detailsStyles.photoLoadingOverlay}>
          <ActivityIndicator color={reviewerColors.primary} size="small" />
        </View>
      )}

      {Boolean(photoSource && !hasError && !isLoading) && (
        <View pointerEvents="none" style={detailsStyles.photoZoomBadge}>
          <Icon
            color="#ffffff"
            name={{ ios: 'arrow.up.left.and.arrow.down.right', android: 'zoom_in', web: 'zoom_in' }}
            size={13}
            weight="bold"
          />
        </View>
      )}
    </Pressable>
  );
}

export function ReviewHistoryScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useTranslation('home');
  const { safeReviews, unsafeReviews, syncReviewsFromSupabase } = useReviews();

  useFocusEffect(
    useCallback(() => {
      syncReviewsFromSupabase();
    }, [syncReviewsFromSupabase])
  );

  // 2 Tabs: "Safe reviewed" and "Unsafe reviewed"
  const params = useLocalSearchParams<{ tab?: 'safe' | 'unsafe'; submissionId?: string }>();
  const [activeTab, setActiveTab] = useState<'safe' | 'unsafe'>(
    params.tab === 'unsafe' ? 'unsafe' : 'safe'
  );

  useEffect(() => {
    if (params.tab === 'unsafe' || params.tab === 'safe') {
      setActiveTab(params.tab);
    }
  }, [params.tab]);
  const [selectedUnsafeItem, setSelectedUnsafeItem] = useState<ReviewItem | null>(null);
  const hasAutoOpenedRef = useRef<string | null>(null);
  const modalGenRef = useRef(0);

  // Auto-open specific review item if submissionId is passed
  useEffect(() => {
    if (params.submissionId && hasAutoOpenedRef.current !== String(params.submissionId)) {
      const match = [...safeReviews, ...unsafeReviews].find(
        (r) => String(r.id) === String(params.submissionId)
      );
      if (match) {
        hasAutoOpenedRef.current = String(params.submissionId);
        openUnsafeModal(match);
      }
    }
  }, [params.submissionId, safeReviews, unsafeReviews]);

  // Keep open modal item synced when Supabase review records refresh in background
  useEffect(() => {
    if (!selectedUnsafeItem) return;
    const latest = [...safeReviews, ...unsafeReviews].find(
      (r) => String(r.id) === String(selectedUnsafeItem.id)
    );
    if (latest && latest !== selectedUnsafeItem) {
      setSelectedUnsafeItem(latest);
    }
  }, [safeReviews, unsafeReviews, selectedUnsafeItem]);

  const translateY = useRef(new Animated.Value(0)).current;

  // Full-screen image zoom modal states & handlers
  const [zoomModalVisible, setZoomModalVisible] = useState(false);
  const [zoomedImage, setZoomedImage] = useState<{ source: any; title: string } | null>(null);
  const [zoomScale, setZoomScale] = useState(1);

  function openZoomModal(source: any, title: string) {
    setZoomedImage({ source, title });
    setZoomScale(1);
    setZoomModalVisible(true);
  }

  function closeZoomModal() {
    setZoomModalVisible(false);
    setZoomedImage(null);
    setZoomScale(1);
  }

  function handleZoomIn() {
    setZoomScale((prev) => Math.min(Number((prev + 0.5).toFixed(1)), 4));
  }

  function handleZoomOut() {
    setZoomScale((prev) => Math.max(Number((prev - 0.5).toFixed(1)), 1));
  }

  function handleResetZoom() {
    setZoomScale(1);
  }

  function closeModal() {
    const closeGen = ++modalGenRef.current;
    if (params.submissionId) {
      router.setParams({ submissionId: '' });
    }
    Animated.timing(translateY, {
      toValue: 600,
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && modalGenRef.current === closeGen) {
        setSelectedUnsafeItem(null);
      }
    });
  }

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponder: (_, gestureState) => gestureState.dy > 1,
      onMoveShouldSetPanResponderCapture: (_, gestureState) => gestureState.dy > 1,
      onPanResponderMove: (_, gestureState) => {
        if (gestureState.dy > 0) {
          translateY.setValue(gestureState.dy);
        }
      },
      onPanResponderRelease: (_, gestureState) => {
        // Any downward drag or tap slides down and closes. NEVER bounce back!
        if (gestureState.dy >= 0 || gestureState.vy >= 0) {
          closeModal();
        } else {
          Animated.timing(translateY, {
            toValue: 0,
            duration: 80,
            useNativeDriver: true,
          }).start();
        }
      },
      onPanResponderTerminate: () => {
        closeModal();
      },
    })
  ).current;

  function openUnsafeModal(item: ReviewItem) {
    modalGenRef.current += 1;
    translateY.stopAnimation();
    translateY.setValue(0);
    setSelectedUnsafeItem(item);
    if (item.id) {
      preloadSubmissionMedia(item.id).catch(() => {});
    }
  }

  const displayedList = useMemo(() => {
    const list = activeTab === 'safe' ? safeReviews : unsafeReviews;
    return sortReviewsChronologically(list);
  }, [activeTab, safeReviews, unsafeReviews]);

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.shell}>
        {/* Header */}
        <View style={styles.header}>
          <Pressable
            accessibilityLabel="Go back"
            accessibilityRole="button"
            onPress={() => router.back()}
            style={({ pressed }) => [styles.backButton, pressed && styles.pressedOpacity]}>
            <Icon
              color={reviewerColors.primary}
              name={{ ios: 'arrow.left', android: 'arrow_back', web: 'arrow_back' }}
              size={22}
            />
          </Pressable>
          <Text style={styles.headerTitle}>Reviews History</Text>
          <View style={styles.headerPlaceholder} />
        </View>

        {/* 2 Tabs Segment Controls: "Safe reviewed" and "Unsafe reviewed" */}
        <View style={styles.tabContainer}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setActiveTab('safe')}
            style={[styles.tabButton, activeTab === 'safe' && styles.tabButtonActive]}>
            <Text style={[styles.tabButtonText, activeTab === 'safe' && styles.tabButtonTextActive]}>
              Safe reviewed
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => setActiveTab('unsafe')}
            style={[styles.tabButton, activeTab === 'unsafe' && styles.tabButtonActive]}>
            <Text
              style={[
                styles.tabButtonText,
                activeTab === 'unsafe' && styles.tabButtonTextActive,
              ]}>
              Unsafe reviewed
            </Text>
          </Pressable>
        </View>

        {/* Reviews Feed List */}
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          style={styles.scroll}>
          {displayedList.length === 0 ? (
            <View style={styles.emptyState}>
              <Icon
                color={reviewerColors.outlineVariant}
                name={{ ios: 'clock.arrow.circlepath', android: 'history', web: 'history' }}
                size={48}
              />
              <Text style={styles.emptyTitle}>
                {activeTab === 'safe' ? 'No Safe Reviews' : 'No Unsafe Reviews'}
              </Text>
              <Text style={styles.emptySubtitle}>
                {activeTab === 'safe'
                  ? 'Approved compliant submissions will appear here.'
                  : 'Submissions marked unsafe will appear here.'}
              </Text>
            </View>
          ) : (
            <View style={styles.feed}>
              {displayedList.map((item, index) => {
                const isUnsafe = activeTab === 'unsafe';
                return (
                  <Pressable
                    accessibilityRole="button"
                    key={item.id}
                    onPress={() => {
                      openUnsafeModal(item);
                    }}
                    style={({ pressed }) => [
                      styles.feedRow,
                      index < displayedList.length - 1 && styles.feedDivider,
                      pressed && styles.feedRowPressed,
                    ]}>
                    <View style={styles.rowHeader}>
                      <View style={styles.identityRow}>
                        {item.avatar ? (
                          <View
                            style={[
                              styles.avatarPhoto,
                              isUnsafe && { backgroundColor: 'rgba(186, 26, 26, 0.15)' },
                            ]}>
                            <Text
                              style={[
                                styles.avatarPhotoText,
                                isUnsafe && { color: reviewerColors.errorRed },
                              ]}>
                              {item.avatar}
                            </Text>
                          </View>
                        ) : (
                          <View style={styles.avatarInitial}>
                            <Text style={styles.avatarInitialText}>{item.initials}</Text>
                          </View>
                        )}
                        <View style={styles.identityCopy}>
                          <Text style={styles.vendor}>{item.vendor}</Text>
                          <Text style={styles.teamLead}>
                            {item.teamLeadKey
                              ? t(`internal.reviewItems.${item.teamLeadKey}`, {
                                  count: item.workers,
                                  defaultValue: item.teamLead,
                                })
                              : item.teamLead}
                          </Text>
                        </View>
                      </View>
                      <Text style={styles.time}>
                        {formatReviewTime(item)}
                      </Text>
                    </View>

                    <View style={styles.detailBlock}>
                      <Text style={styles.location}>
                        {item.location} ·{' '}
                        {isUnsafe && item.workerReviews && item.workerReviews.some((w) => w.status === 'unsafe')
                          ? `${item.workerReviews.filter((w) => w.status === 'unsafe').length} of ${item.workers} workers unsafe`
                          : !isUnsafe && item.workerReviews && item.workerReviews.some((w) => w.status === 'safe')
                          ? `${item.workerReviews.filter((w) => w.status === 'safe').length} of ${item.workers} workers safe`
                          : t('internal.reviewItems.workersPhotos', {
                              photos: item.photos,
                              workers: item.workers,
                              defaultValue: `${item.workers} workers · ${item.photos} PPE photos`,
                            })}
                      </Text>

                      {/* Status Chip */}
                      <View
                        style={[
                          styles.statusChip,
                          isUnsafe ? styles.unsafeChip : styles.reviewedChip,
                        ]}>
                        <Icon
                          color={isUnsafe ? reviewerColors.errorRed : reviewerColors.successGreen}
                          name={
                            isUnsafe
                              ? { ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' }
                              : {
                                  ios: 'checkmark.circle.fill',
                                  android: 'check_circle',
                                  web: 'check_circle',
                                }
                          }
                          size={14}
                        />
                        <Text
                          style={[
                            styles.statusText,
                            isUnsafe ? styles.unsafeText : styles.reviewedText,
                          ]}>
                          {isUnsafe
                            ? item.workerReviews && item.workerReviews.some((w) => w.status === 'unsafe')
                              ? `${item.workerReviews.filter((w) => w.status === 'unsafe').length} Unsafe`
                              : 'Unsafe'
                            : item.workerReviews && item.workerReviews.some((w) => w.status === 'safe')
                            ? `${item.workerReviews.filter((w) => w.status === 'safe').length} Safe`
                            : 'Reviewed'}
                        </Text>
                      </View>

                      {/* Violation Badges for Unsafe Tab */}
                      {isUnsafe && (
                        <View style={styles.reasonsListRow}>
                          {(item.unsafeReasons && item.unsafeReasons.length > 0
                            ? item.unsafeReasons
                            : Array.from(
                                new Set(
                                  (item.workerReviews || [])
                                    .filter((w) => w.status === 'unsafe')
                                    .flatMap((w) => w.unsafeReasons || [])
                                )
                              )
                          ).map((r) => (
                            <View key={r} style={styles.reasonTag}>
                              <Text style={styles.reasonTagText}>
                                {r.toLowerCase().includes('other') ? 'Other' : (unsafeReasonLabels[r] || r)}
                              </Text>
                            </View>
                          ))}
                        </View>
                      )}

                      <Text style={styles.viewDetailsPrompt}>Tap to view details</Text>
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
              paddingBottom: Math.max(insets.bottom, 10),
              height: 56 + Math.max(insets.bottom, 10),
            },
          ]}>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/' as any)}
            style={({ pressed }) => [styles.navItem, pressed && styles.navPressed]}>
            <Icon
              color={reviewerColors.textMuted}
              name={{ ios: 'house', android: 'home', web: 'home' }}
              size={20}
            />
            <Text style={styles.navText}>{t('internal.bottomNav.home', { defaultValue: 'Home' })}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/reviews' as any)}
            style={({ pressed }) => [styles.navItem, pressed && styles.navPressed]}>
            <Icon
              color={reviewerColors.textMuted}
              name={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
              size={20}
            />
            <Text style={styles.navText}>
              {t('internal.bottomNav.reviews', { defaultValue: 'Pendings' })}
            </Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.navItemActive}>
            <Icon
              color="#00376f"
              name={{ ios: 'checklist', android: 'checklist', web: 'checklist' }}
              size={20}
              weight="bold"
            />
            <Text style={styles.navTextActive}>
              {t('internal.bottomNav.history', { defaultValue: 'Reviews' })}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/settings?role=reviewer' as any)}
            style={({ pressed }) => [styles.navItem, pressed && styles.navPressed]}>
            <Icon
              color={reviewerColors.textMuted}
              name={{ ios: 'gear', android: 'settings', web: 'settings' }}
              size={20}
            />
            <Text style={styles.navText}>
              {t('internal.bottomNav.settings', { defaultValue: 'Settings' })}
            </Text>
          </Pressable>
        </View>

        {/* Unsafe Details Modal: Shows why reviewer marked it unsafe */}
        <Modal
          animationType="slide"
          onRequestClose={closeModal}
          transparent={true}
          visible={selectedUnsafeItem !== null}>
          <View style={detailsStyles.overlay}>
            <Pressable
              onPress={closeModal}
              style={detailsStyles.backdrop}
            />

            <Animated.View
              style={[
                detailsStyles.container,
                { transform: [{ translateY }] },
              ]}>
              {/* Drag Handle with PanResponder to pull down and dismiss */}
              <View
                {...panResponder.panHandlers}
                style={detailsStyles.dragHandleContainer}>
                <View style={detailsStyles.dragHandle} />
              </View>

              {/* Modal Header with PanResponder */}
              <View
                {...panResponder.panHandlers}
                style={detailsStyles.modalHeader}>
                <View>
                  <Text style={detailsStyles.modalTitle}>
                    {activeTab === 'safe' ? 'Safe Review Details' : 'Unsafe Review Details'}
                  </Text>
                  <Text style={detailsStyles.modalSubtitle}>
                    {selectedUnsafeItem?.vendor} • {selectedUnsafeItem?.teamLead}
                  </Text>
                </View>
                <Pressable
                  accessibilityLabel="Close"
                  accessibilityRole="button"
                  onPress={closeModal}
                  style={detailsStyles.closeButton}>
                  <Icon
                    color={reviewerColors.textMuted}
                    name={{ ios: 'xmark', android: 'close', web: 'close' }}
                    size={20}
                  />
                </Pressable>
              </View>

              <ScrollView
                contentContainerStyle={detailsStyles.scrollContent}
                showsVerticalScrollIndicator={false}>
                {/* Alert Badge */}
                {activeTab === 'unsafe' ? (
                  <View style={detailsStyles.alertBanner}>
                    <Icon
                      color={reviewerColors.errorRed}
                      name={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
                      size={20}
                    />
                    <View style={detailsStyles.alertTextContainer}>
                      <Text style={detailsStyles.alertTitle}>Marked as UNSAFE by Reviewer</Text>
                      <Text style={detailsStyles.alertLocation}>
                        {selectedUnsafeItem?.location} • {selectedUnsafeItem ? formatReviewDateTime(selectedUnsafeItem) : ''}
                      </Text>
                    </View>
                  </View>
                ) : (
                  <View style={[detailsStyles.alertBanner, { backgroundColor: 'rgba(35, 134, 54, 0.1)', borderColor: 'rgba(35, 134, 54, 0.25)' }]}>
                    <Icon
                      color="#238636"
                      name={{ ios: 'checkmark.seal.fill', android: 'check_circle', web: 'check_circle' }}
                      size={20}
                    />
                    <View style={detailsStyles.alertTextContainer}>
                      <Text style={[detailsStyles.alertTitle, { color: '#238636' }]}>Marked as SAFE by Reviewer</Text>
                      <Text style={detailsStyles.alertLocation}>
                        {selectedUnsafeItem?.location} • {selectedUnsafeItem ? formatReviewDateTime(selectedUnsafeItem) : ''}
                      </Text>
                    </View>
                  </View>
                )}

                {/* Multiple Workers Stacking with Scroll */}
                {(() => {
                  const isSafeTab = activeTab === 'safe';
                  const workersToDisplay =
                    selectedUnsafeItem?.workerReviews && selectedUnsafeItem.workerReviews.length > 0
                      ? (isSafeTab
                          ? selectedUnsafeItem.workerReviews.filter((w) => w.status === 'safe')
                          : selectedUnsafeItem.workerReviews.filter((w) => w.status === 'unsafe'))
                      : [
                          {
                            sequenceNo: 1,
                            workerName: 'Worker 1',
                            status: (isSafeTab ? 'safe' : 'unsafe') as any,
                            unsafeReasons: !isSafeTab ? (selectedUnsafeItem?.unsafeReasons || ['helmet']) : [],
                            otherReasonText: !isSafeTab ? selectedUnsafeItem?.otherReasonText : undefined,
                            frontUri: null,
                            backUri: null,
                            frontDriveId: null,
                            backDriveId: null,
                          },
                        ];

                  return (
                    <View style={{ gap: 16 }}>
                      {workersToDisplay.map((worker, wIdx) => {
                        const isWorkerUnsafe = worker.status === 'unsafe';
                        const workerTitle = `${selectedUnsafeItem?.vendor || 'Vendor'} • Worker #${worker.sequenceNo}`;

                        return (
                          <View
                            key={worker.sequenceNo || wIdx}
                            style={detailsStyles.workerCardContainer}>
                            {/* Worker Header Card */}
                            <View style={detailsStyles.workerHeaderRow}>
                              <View style={detailsStyles.workerBadge}>
                                <Text style={detailsStyles.workerBadgeText}>
                                  WORKER #{worker.sequenceNo}
                                </Text>
                              </View>
                              <View style={[
                                detailsStyles.workerVerdictChip,
                                !isWorkerUnsafe && { backgroundColor: 'rgba(35, 134, 54, 0.1)' }
                              ]}>
                                <Icon
                                  color={isWorkerUnsafe ? reviewerColors.errorRed : '#238636'}
                                  name={
                                    isWorkerUnsafe
                                      ? { ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' }
                                      : { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                                  }
                                  size={14}
                                />
                                <Text style={[
                                  detailsStyles.workerVerdictText,
                                  !isWorkerUnsafe && { color: '#238636' }
                                ]}>
                                  {isWorkerUnsafe ? 'UNSAFE' : 'SAFE'}
                                </Text>
                              </View>
                            </View>

                            {/* Reasons Section if unsafe */}
                            {isWorkerUnsafe && (
                              <View style={detailsStyles.section}>
                                <Text style={detailsStyles.sectionTitle}>
                                  IDENTIFIED PPE VIOLATIONS
                                </Text>
                                <View style={detailsStyles.reasonsGrid}>
                                  {worker.unsafeReasons && worker.unsafeReasons.length > 0 ? (
                                    worker.unsafeReasons.map((r) => {
                                      const isOther = r.toLowerCase().includes('other');
                                      const iconConfig = reasonIcons[r] || reasonIcons.other;
                                      return (
                                        <View key={r} style={detailsStyles.reasonItem}>
                                          <View style={detailsStyles.reasonIconBox}>
                                            <Icon
                                              color={reviewerColors.errorRed}
                                              name={iconConfig as any}
                                              size={18}
                                            />
                                          </View>
                                          <Text style={detailsStyles.reasonItemText}>
                                            {isOther ? 'Other' : (unsafeReasonLabels[r] || r)}
                                          </Text>
                                        </View>
                                      );
                                    })
                                  ) : (
                                    <Text style={detailsStyles.noReasonsText}>
                                      PPE non-compliance identified during visual inspection.
                                    </Text>
                                  )}
                                </View>
                              </View>
                            )}

                            {/* Other reason note if present */}
                            {isWorkerUnsafe && worker.otherReasonText ? (
                              <View style={detailsStyles.section}>
                                <Text style={detailsStyles.sectionTitle}>
                                  REVIEWER NOTE / DESCRIPTION
                                </Text>
                                <View style={detailsStyles.notesBox}>
                                  <Text style={detailsStyles.notesText}>
                                    "{worker.otherReasonText}"
                                  </Text>
                                </View>
                              </View>
                            ) : null}

                            {/* Inspection Photos Preview */}
                            <View style={detailsStyles.section}>
                              <Text style={detailsStyles.sectionTitle}>INSPECTION PHOTOS</Text>
                              <View style={detailsStyles.photosRow}>
                                <HistoryInspectionPhoto
                                  badgeLabel="FRONT"
                                  fileIdOrUri={worker.frontUri}
                                  driveId={worker.frontDriveId}
                                  submissionId={selectedUnsafeItem?.id}
                                  workerSequenceNo={worker.sequenceNo}
                                  fallbackAsset={null}
                                  workerTitle={workerTitle}
                                  onPressZoom={openZoomModal}
                                />
                                <HistoryInspectionPhoto
                                  badgeLabel="BACK"
                                  fileIdOrUri={worker.backUri}
                                  driveId={worker.backDriveId}
                                  submissionId={selectedUnsafeItem?.id}
                                  workerSequenceNo={worker.sequenceNo}
                                  fallbackAsset={null}
                                  workerTitle={workerTitle}
                                  onPressZoom={openZoomModal}
                                />
                              </View>
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  );
                })()}
              </ScrollView>
            </Animated.View>
          </View>
        </Modal>

        {/* Full-Screen Image Zoom Inspection Modal */}
        <FullscreenImageViewer
          onClose={closeZoomModal}
          source={zoomedImage?.source ?? null}
          title={zoomedImage?.title}
          visible={zoomModalVisible}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    backgroundColor: reviewerColors.background,
    flex: 1,
  },
  shell: {
    backgroundColor: reviewerColors.background,
    flex: 1,
    maxWidth: 448,
    width: '100%',
    alignSelf: 'center',
  },
  header: {
    alignItems: 'center',
    backgroundColor: reviewerColors.surface,
    borderBottomColor: reviewerColors.outlineVariant,
    borderBottomWidth: 1,
    flexDirection: 'row',
    height: 56,
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  backButton: {
    padding: 6,
    marginLeft: -6,
  },
  pressedOpacity: {
    opacity: 0.7,
  },
  headerTitle: {
    color: reviewerColors.text,
    fontSize: 18,
    fontWeight: '700',
  },
  headerPlaceholder: {
    width: 32,
  },
  // Tab Controls (Segmented pill style matching Vendor History)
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
    gap: 8,
    justifyContent: 'center',
    paddingVertical: 10,
  },
  tabButtonActive: {
    backgroundColor: reviewerColors.primary,
    shadowColor: '#000000',
    shadowOffset: { height: 1, width: 0 },
    shadowOpacity: 0.1,
    shadowRadius: 3,
    elevation: 2,
  },
  tabButtonText: {
    color: reviewerColors.textMuted,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  tabButtonTextActive: {
    color: '#ffffff',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 80,
  },
  feed: {
    backgroundColor: reviewerColors.surface,
    borderColor: reviewerColors.outlineVariant,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  feedRow: {
    padding: 16,
  },
  feedRowPressed: {
    backgroundColor: '#fff1f1',
  },
  feedDivider: {
    borderBottomColor: 'rgba(192, 199, 213, 0.5)',
    borderBottomWidth: 1,
  },
  rowHeader: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  identityRow: {
    flex: 1,
    flexDirection: 'row',
    gap: 12,
    paddingRight: 8,
  },
  avatarPhoto: {
    alignItems: 'center',
    backgroundColor: reviewerColors.primaryFixed,
    borderRadius: 20,
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  avatarPhotoText: {
    color: reviewerColors.primary,
    fontSize: 12,
    fontWeight: '700',
  },
  avatarInitial: {
    alignItems: 'center',
    backgroundColor: reviewerColors.surfaceContainerHigh,
    borderRadius: 20,
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  avatarInitialText: {
    color: reviewerColors.textMuted,
    fontSize: 18,
    fontWeight: '600',
    lineHeight: 24,
  },
  identityCopy: {
    flex: 1,
  },
  vendor: {
    color: reviewerColors.text,
    fontSize: 18,
    fontWeight: '600',
    lineHeight: 24,
  },
  teamLead: {
    color: reviewerColors.textMuted,
    fontSize: 14,
    lineHeight: 20,
  },
  time: {
    color: reviewerColors.textMuted,
    fontSize: 11,
    fontWeight: '500',
    lineHeight: 14,
  },
  detailBlock: {
    marginLeft: 52,
  },
  location: {
    color: reviewerColors.textMuted,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 8,
  },
  statusChip: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderRadius: 999,
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  reviewedChip: {
    backgroundColor: reviewerColors.chipGreen,
  },
  unsafeChip: {
    backgroundColor: reviewerColors.chipRed,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '500',
    lineHeight: 14,
  },
  reviewedText: {
    color: reviewerColors.successGreen,
  },
  unsafeText: {
    color: reviewerColors.errorRed,
  },
  reasonsListRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 8,
    alignItems: 'center',
  },
  reasonTag: {
    backgroundColor: 'rgba(186, 26, 26, 0.08)',
    borderColor: 'rgba(186, 26, 26, 0.2)',
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  reasonTagText: {
    color: reviewerColors.errorRed,
    fontSize: 11,
    fontWeight: '600',
  },
  viewDetailsPrompt: {
    color: reviewerColors.primary,
    fontSize: 12,
    fontWeight: '600',
    marginTop: 6,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
  },
  emptyTitle: {
    color: reviewerColors.text,
    fontSize: 18,
    fontWeight: '700',
    marginTop: 12,
  },
  emptySubtitle: {
    color: reviewerColors.textMuted,
    fontSize: 14,
    marginTop: 4,
  },
  bottomNav: {
    backgroundColor: 'rgba(255, 255, 255, 0.95)',
    borderTopColor: reviewerColors.outlineVariant,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  navItem: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    marginHorizontal: 2,
    paddingVertical: 4,
  },
  navPressed: {
    transform: [{ scale: 0.9 }],
  },
  navItemActive: {
    alignItems: 'center',
    backgroundColor: '#64a1fe',
    borderRadius: 999,
    flex: 1,
    justifyContent: 'center',
    marginHorizontal: 2,
    paddingVertical: 4,
  },
  navText: {
    color: reviewerColors.textMuted,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
    marginTop: 2,
  },
  navTextActive: {
    color: '#00376f',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
    marginTop: 2,
  },
});

const detailsStyles = StyleSheet.create({
  overlay: {
    backgroundColor: 'transparent',
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'transparent',
  },
  container: {
    alignSelf: 'center',
    backgroundColor: '#ffffff',
    borderColor: '#e5e7eb',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: 1,
    borderBottomWidth: 0,
    elevation: 20,
    maxHeight: '80%',
    maxWidth: 448,
    paddingBottom: 24,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    width: '100%',
  },
  dragHandleContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    width: '100%',
  },
  dragHandle: {
    backgroundColor: '#cbd5e1',
    borderRadius: 999,
    height: 5,
    width: 48,
  },
  modalHeader: {
    borderBottomColor: '#f3f4f6',
    borderBottomWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingHorizontal: 20,
    paddingBottom: 12,
  },
  modalTitle: {
    color: '#111827',
    fontSize: 18,
    fontWeight: '700',
  },
  modalSubtitle: {
    color: '#6b7280',
    fontSize: 13,
    marginTop: 2,
  },
  closeButton: {
    padding: 4,
  },
  scrollContent: {
    padding: 20,
    gap: 16,
  },
  alertBanner: {
    alignItems: 'center',
    backgroundColor: 'rgba(186, 26, 26, 0.08)',
    borderColor: 'rgba(186, 26, 26, 0.25)',
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 12,
    padding: 12,
  },
  alertTextContainer: {
    flex: 1,
  },
  alertTitle: {
    color: '#ba1a1a',
    fontSize: 14,
    fontWeight: '700',
  },
  alertLocation: {
    color: '#7f1d1d',
    fontSize: 12,
    marginTop: 2,
  },
  workerCardContainer: {
    backgroundColor: '#ffffff',
    borderColor: '#e5e7eb',
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  },
  workerHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#f3f4f6',
    paddingBottom: 8,
  },
  workerBadge: {
    backgroundColor: '#f3f4f6',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  workerBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#374151',
    letterSpacing: 0.5,
  },
  workerVerdictChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#fef2f2',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  workerVerdictText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#ba1a1a',
  },
  section: {
    gap: 8,
  },
  sectionTitle: {
    color: '#6b7280',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  reasonsGrid: {
    gap: 8,
  },
  reasonItem: {
    alignItems: 'center',
    backgroundColor: '#fef2f2',
    borderColor: 'rgba(186, 26, 26, 0.2)',
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  reasonIconBox: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
  },
  reasonItemText: {
    color: '#991b1b',
    fontSize: 14,
    fontWeight: '600',
  },
  noReasonsText: {
    color: '#6b7280',
    fontSize: 13,
    fontStyle: 'italic',
  },
  notesBox: {
    backgroundColor: '#f9fafb',
    borderColor: '#e5e7eb',
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
  },
  notesText: {
    color: '#1f2937',
    fontSize: 14,
    fontStyle: 'italic',
    lineHeight: 20,
  },
  photosRow: {
    flexDirection: 'row',
    gap: 12,
  },
  photoCard: {
    backgroundColor: '#f3f4f6',
    borderRadius: 10,
    flex: 1,
    height: 140,
    overflow: 'hidden',
    position: 'relative',
  },
  photoBadge: {
    backgroundColor: 'rgba(255, 255, 255, 0.95)',
    borderRadius: 4,
    left: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
    position: 'absolute',
    top: 8,
    zIndex: 2,
  },
  photoBadgeText: {
    color: '#111827',
    fontSize: 10,
    fontWeight: '700',
  },
  photoImg: {
    height: '100%',
    width: '100%',
  },
  photoPlaceholder: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    gap: 4,
  },
  photoPlaceholderText: {
    color: '#6b7280',
    fontSize: 11,
    fontWeight: '600',
  },
  photoLoadingOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    backgroundColor: 'rgba(243, 244, 246, 0.7)',
    justifyContent: 'center',
  },
  photoZoomBadge: {
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    borderRadius: 12,
    bottom: 6,
    height: 24,
    justifyContent: 'center',
    position: 'absolute',
    right: 6,
    width: 24,
  },
});

const zoomModalStyles = StyleSheet.create({
  overlay: {
    backgroundColor: '#000000',
    flex: 1,
  },
  safeHeader: {
    backgroundColor: 'rgba(0, 0, 0, 0.85)',
    zIndex: 20,
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  headerTitleContainer: {
    flex: 1,
    paddingRight: 12,
  },
  headerTitle: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
  headerSubtitle: {
    color: 'rgba(255, 255, 255, 0.65)',
    fontSize: 12,
    marginTop: 2,
  },
  closeButton: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: 18,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
  },
  zoomedImage: {
    height: SCREEN_HEIGHT * 0.72,
    width: SCREEN_WIDTH,
  },
  safeFooter: {
    backgroundColor: 'rgba(0, 0, 0, 0.85)',
  },
  zoomControlsBar: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: 'rgba(30, 30, 30, 0.9)',
    borderColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: 24,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
    marginTop: 8,
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  controlBtn: {
    alignItems: 'center',
    borderRadius: 16,
    height: 34,
    justifyContent: 'center',
    width: 34,
  },
  controlBtnDisabled: {
    opacity: 0.35,
  },
  resetBtn: {
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  resetText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
});

export default ReviewHistoryScreen;
