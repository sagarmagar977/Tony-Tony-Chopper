'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Film,
  Link2,
  Loader2,
  Moon,
  Music,
  Play,
  Scissors,
  Square,
  Sun,
  Terminal,
  Upload,
  ZoomIn,
} from 'lucide-react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import {
  AUDIO_BITRATES,
  AudioBitrate,
  buildFfmpegCliCommand,
  buildYtDlpCutCommand,
  extractYouTubeId,
  formatTimeMs,
  HEIGHT_MAP,
  OutputFormat,
  parseTimeMs,
  sanitizeFilename,
  STANDARD_RESOLUTIONS,
  VideoResolution,
} from '@/lib/videoUtils';

interface YTPlayerInstance {
  loadVideoById: (videoId: string) => void;
  cueVideoById: (videoId: string) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getVideoData: () => { title?: string; video_id?: string };
  destroy: () => void;
}

interface YTNamespace {
  Player: new (
    elementId: string | HTMLElement,
    options: {
      events?: {
        onReady?: (event: { target: YTPlayerInstance }) => void;
        onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
        onError?: (event: { data: number }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

interface YouTubeInfoResponse {
  videoId: string;
  title: string;
  author: string;
  durationMs: number;
  durationSeconds: number;
  availableResolutions: VideoResolution[];
  muxedResolutions: VideoResolution[];
  streamAvailable: boolean;
  rateLimited: boolean;
  warning?: string;
  error?: string;
  ytDlpCommand?: string;
}

interface ToastItem {
  id: number;
  message: string;
  type: 'info' | 'success' | 'error';
}

interface ExportResult {
  filename: string;
  blobUrl: string | null;
  metaTag: string;
  subNote: string;
  ytDlpCommand?: string;
  isFallbackOnly: boolean;
}

const DEFAULT_VIDEO_ID = '8zqs8cPoBlI';
const DEFAULT_VIDEO_URL = `https://www.youtube.com/watch?v=${DEFAULT_VIDEO_ID}`;

const RESOLUTION_LABELS: Record<VideoResolution, string> = {
  '1080p': '1080p · Full HD',
  '720p': '720p · HD',
  '480p': '480p · SD',
  '360p': '360p · Compact',
};

const FORMAT_OPTIONS: { value: OutputFormat; label: string; mime: string; ext: string }[] = [
  { value: 'MP4', label: 'MP4 · H.264 / AAC', mime: 'video/mp4', ext: 'mp4' },
  { value: 'WEBM', label: 'WebM · VP9 / Opus', mime: 'video/webm', ext: 'webm' },
  { value: 'MP3', label: 'MP3 · Audio', mime: 'audio/mpeg', ext: 'mp3' },
  { value: 'WAV', label: 'WAV · Lossless audio', mime: 'audio/wav', ext: 'wav' },
  { value: 'GIF', label: 'GIF · Animated loop', mime: 'image/gif', ext: 'gif' },
];

const QUICK_PRESETS: { format: OutputFormat; label: string }[] = [
  { format: 'MP4', label: 'MP4' },
  { format: 'MP3', label: 'MP3' },
  { format: 'GIF', label: 'GIF' },
];

async function fetchStreamWithProgress(
  url: string,
  onProgress: (ratio: number) => void
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : 'network error';
    throw new Error(`YouTube stream proxy failed (${detail})`);
  }
  if (!response.ok) {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const errData = (await response.json()) as {
        error?: string;
        rateLimited?: boolean;
        ytDlpCommand?: string;
      };
      const error = new Error(errData.error || `Stream request failed (${response.status})`) as Error & {
        rateLimited?: boolean;
        ytDlpCommand?: string;
      };
      error.rateLimited = Boolean(errData.rateLimited || response.status === 429);
      error.ytDlpCommand = errData.ytDlpCommand;
      throw error;
    }
    throw new Error(`Stream request failed (${response.status})`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (!response.body) {
    const buf = await response.arrayBuffer();
    onProgress(1);
    return new Uint8Array(buf);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      if (contentLength > 0) {
        onProgress(Math.min(1, received / contentLength));
      } else {
        onProgress(Math.min(0.9, received / (received + 2_000_000)));
      }
    }
  }

  const combined = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(1);
  return combined;
}

export default function VideoCutterStudio() {
  // Source & metadata state
  const [mode, setMode] = useState<'youtube' | 'local'>('youtube');
  const [urlInput, setUrlInput] = useState<string>(DEFAULT_VIDEO_URL);
  const [videoId, setVideoId] = useState<string>(DEFAULT_VIDEO_ID);
  const [videoTitle, setVideoTitle] = useState<string>('Big Buck Bunny 60fps 4K');
  const [videoAuthor, setVideoAuthor] = useState<string>('YouTube');
  const [availableResolutions, setAvailableResolutions] = useState<VideoResolution[]>([
    ...STANDARD_RESOLUTIONS,
  ]);
  const [muxedResolutions, setMuxedResolutions] = useState<VideoResolution[]>([]);
  const [streamWarning, setStreamWarning] = useState<string | null>(null);
  const [isLoadingMeta, setIsLoadingMeta] = useState<boolean>(false);
  const [origin, setOrigin] = useState<string>('');
  const [isMultiThreadWasm, setIsMultiThreadWasm] = useState<boolean>(false);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');

  // Local file state
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [localBlobUrl, setLocalBlobUrl] = useState<string | null>(null);

  // Timeline & precision trimming state (seconds with float ms precision)
  const [duration, setDuration] = useState<number>(60.0);
  const [startTime, setStartTime] = useState<number>(10.0);
  const [endTime, setEndTime] = useState<number>(14.0);
  const [startInputText, setStartInputText] = useState<string>('00:10.000');
  const [endInputText, setEndInputText] = useState<string>('00:14.000');
  const [startInputError, setStartInputError] = useState<boolean>(false);
  const [endInputError, setEndInputError] = useState<boolean>(false);
  const [zoomPercent, setZoomPercent] = useState<number>(0);
  const [viewWindow, setViewWindow] = useState<{ start: number; end: number }>({
    start: 0,
    end: 60.0,
  });
  const [isPreviewLooping, setIsPreviewLooping] = useState<boolean>(false);
  const [draggingHandle, setDraggingHandle] = useState<'start' | 'end' | null>(null);

  // Export & FFmpeg state
  const [studioTab, setStudioTab] = useState<'chop' | 'download'>('chop');
  const [outputFormat, setOutputFormat] = useState<OutputFormat>('MP4');
  const [resolution, setResolution] = useState<VideoResolution>('1080p');
  const [audioBitrate, setAudioBitrate] = useState<AudioBitrate>('320k');
  const [fullVideoFormat, setFullVideoFormat] = useState<'MP4' | 'WEBM'>('MP4');
  const [fullAudioFormat, setFullAudioFormat] = useState<'MP3' | 'WAV'>('MP3');
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [progressStage, setProgressStage] = useState<string>('');
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // High-frequency refs (avoid 60fps React re-renders)
  const ytIframeRef = useRef<HTMLIFrameElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef<boolean>(false);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineTrackRef = useRef<HTMLDivElement | null>(null);
  const playheadNeedleRef = useRef<HTMLDivElement | null>(null);
  const hoverCursorRef = useRef<HTMLDivElement | null>(null);
  const hoverLabelRef = useRef<HTMLSpanElement | null>(null);
  const liveClockRef = useRef<HTMLSpanElement | null>(null);
  const ffmpegRef = useRef<FFmpeg | null>(null);
  const ffmpegLoadedRef = useRef<boolean>(false);

  const stateRef = useRef({
    mode,
    duration,
    startTime,
    endTime,
    viewStart: 0,
    viewEnd: 60.0,
    currentTime: 10.0,
    isPreviewLooping,
  });

  useEffect(() => {
    stateRef.current.mode = mode;
    stateRef.current.duration = duration;
    stateRef.current.startTime = startTime;
    stateRef.current.endTime = endTime;
    stateRef.current.viewStart = viewWindow.start;
    stateRef.current.viewEnd = viewWindow.end;
    stateRef.current.isPreviewLooping = isPreviewLooping;
  }, [mode, duration, startTime, endTime, viewWindow, isPreviewLooping]);

  // Self-inverse zoom mapping:
  // Forward:  viewSpan = targetSpan / (pct / 100), where targetSpan = clipSpan / 0.88
  // Inverse:  pct = (targetSpan / viewSpan) * 100
  // -> At 100%, A-B fills 88% of track. Halving A-B inside the same view gives exactly 50%.
  const computeViewWindow = useCallback(
    (pct: number, dur: number, a: number, b: number) => {
      const safeDur = Math.max(0.1, dur);
      const clampedPct = Math.max(0, Math.min(100, pct));
      if (clampedPct <= 0) {
        return { start: 0, end: safeDur };
      }

      const clipSpan = Math.max(0.05, b - a);
      const targetSpan = Math.min(safeDur, Math.max(0.25, clipSpan / 0.88));
      const visibleSpan = Math.min(safeDur, Math.max(targetSpan, targetSpan / (clampedPct / 100)));

      const mid = (a + b) / 2;
      let vStart = mid - visibleSpan / 2;
      let vEnd = mid + visibleSpan / 2;

      if (vStart < 0) {
        vEnd = Math.min(safeDur, vEnd - vStart);
        vStart = 0;
      }
      if (vEnd > safeDur) {
        vStart = Math.max(0, vStart - (vEnd - safeDur));
        vEnd = safeDur;
      }

      return {
        start: Number(vStart.toFixed(3)),
        end: Number(Math.max(vStart + 0.05, vEnd).toFixed(3)),
      };
    },
    []
  );

  // Sync zoomPercent & viewWindow whenever A or B changes (drag, input, nudge, or Set current):
  // - If selection shrinks inside current view: keep view steady and recalculate zoomPercent (e.g., 100% -> 50%)
  // - If selection grows beyond current view (or exceeds 100% fit): expand view to fit at 100%
  const syncZoomForSelection = useCallback(
    (nextA: number, nextB: number) => {
      const { duration: dur, viewStart: vStart, viewEnd: vEnd } = stateRef.current;
      const safeDur = Math.max(0.1, dur);
      const currentViewSpan = Math.max(0.05, vEnd - vStart);

      // Already zoomed out to full video
      if (currentViewSpan >= safeDur - 0.05) {
        setZoomPercent(0);
        return;
      }

      const nextClipSpan = Math.max(0.05, nextB - nextA);
      const nextTargetSpan = Math.min(safeDur, Math.max(0.25, nextClipSpan / 0.88));
      const outOfView = nextA < vStart || nextB > vEnd;

      if (outOfView || nextTargetSpan >= currentViewSpan) {
        const fitted = computeViewWindow(100, safeDur, nextA, nextB);
        const fittedSpan = fitted.end - fitted.start;
        setViewWindow(fitted);
        setZoomPercent(fittedSpan >= safeDur - 0.05 ? 0 : 100);
        return;
      }

      // Selection shrank inside the steady view -> recalculate exact percentage
      const nextPct = Math.max(1, Math.min(100, Math.round((nextTargetSpan / currentViewSpan) * 100)));
      setZoomPercent(nextPct);
    },
    [computeViewWindow]
  );

  const showToast = useCallback((message: string, type: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-3), { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  // Capture browser origin, SharedArrayBuffer capability, and saved theme after mount
  useEffect(() => {
    setOrigin(window.location.origin);
    setIsMultiThreadWasm(
      typeof SharedArrayBuffer !== 'undefined' && Boolean(window.crossOriginIsolated)
    );
    const currentTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    setTheme(currentTheme);
  }, []);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      window.localStorage.setItem('ttc-theme', next);
    } catch {
      // Ignore storage errors
    }
  };

  useEffect(() => {
    return () => {
      if (localBlobUrl) URL.revokeObjectURL(localBlobUrl);
    };
  }, [localBlobUrl]);

  useEffect(() => {
    return () => {
      if (exportResult?.blobUrl) URL.revokeObjectURL(exportResult.blobUrl);
    };
  }, [exportResult]);

  const getActivePlayerTime = useCallback((): number => {
    const cur = stateRef.current;
    if (cur.mode === 'youtube' && ytReadyRef.current && ytPlayerRef.current) {
      try {
        return ytPlayerRef.current.getCurrentTime() || 0;
      } catch {
        return cur.currentTime;
      }
    }
    if (cur.mode === 'local' && localVideoRef.current) {
      return localVideoRef.current.currentTime || 0;
    }
    return cur.currentTime;
  }, []);

  const seekPlayer = useCallback((seconds: number) => {
    const clamped = Math.max(0, Math.min(seconds, stateRef.current.duration));
    stateRef.current.currentTime = clamped;

    if (stateRef.current.mode === 'youtube' && ytReadyRef.current && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.seekTo(clamped, true);
      } catch {
        // Ignore seek before player ready
      }
    } else if (stateRef.current.mode === 'local' && localVideoRef.current) {
      localVideoRef.current.currentTime = clamped;
    }

    if (liveClockRef.current) {
      liveClockRef.current.textContent = formatTimeMs(clamped);
    }
    if (playheadNeedleRef.current) {
      const span = Math.max(0.05, stateRef.current.viewEnd - stateRef.current.viewStart);
      const rawPct = ((clamped - stateRef.current.viewStart) / span) * 100;
      const inView = rawPct >= 0 && rawPct <= 100;
      playheadNeedleRef.current.style.opacity = inView ? '1' : '0';
      playheadNeedleRef.current.style.left = `${Math.max(0, Math.min(100, rawPct))}%`;
    }
  }, []);

  const stopPreviewLoop = useCallback(() => {
    setIsPreviewLooping(false);
    stateRef.current.isPreviewLooping = false;
    if (stateRef.current.mode === 'youtube' && ytReadyRef.current && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.pauseVideo();
      } catch {
        // Ignore
      }
    } else if (stateRef.current.mode === 'local' && localVideoRef.current) {
      localVideoRef.current.pause();
    }
  }, []);

  const fetchYouTubeMetadata = useCallback(
    async (inputUrlOrId: string, silent = false) => {
      const extracted = extractYouTubeId(inputUrlOrId);
      if (!extracted) {
        if (!silent) showToast('Enter a valid YouTube URL or 11-character video ID', 'error');
        return null;
      }

      setIsLoadingMeta(true);
      setStreamWarning(null);

      try {
        const res = await fetch('/api/youtube/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: inputUrlOrId }),
        });

        const data = (await res.json()) as YouTubeInfoResponse;

        if (!res.ok) {
          setStreamWarning(
            data.error ||
            'YouTube stream proxy unavailable. Preview remains active; use yt-dlp or upload a local file.'
          );
          return null;
        }

        setVideoTitle(data.title || `YouTube_${extracted}`);
        setVideoAuthor(data.author || 'YouTube');
        if (data.availableResolutions?.length > 0) {
          setAvailableResolutions(data.availableResolutions);
        }
        setMuxedResolutions(data.muxedResolutions || []);

        if (data.durationSeconds && data.durationSeconds > 0) {
          setDuration(data.durationSeconds);
          const nextStart = Math.min(10, Number((data.durationSeconds * 0.1).toFixed(3)));
          const nextEnd = Math.min(data.durationSeconds, Number((nextStart + 5).toFixed(3)));
          setStartTime(nextStart);
          setEndTime(nextEnd);
          setStartInputText(formatTimeMs(nextStart));
          setEndInputText(formatTimeMs(nextEnd));
          setZoomPercent(0);
          setViewWindow({ start: 0, end: data.durationSeconds });
        }

        if (data.warning || !data.streamAvailable) {
          setStreamWarning(
            data.warning ||
            'Direct stream extraction is rate-limited on this IP. Preview is active; copy yt-dlp or upload a local file.'
          );
        }

        return data;
      } catch {
        setStreamWarning(
          'Could not reach /api/youtube/info. Preview remains active and local file trimming works offline.'
        );
        return null;
      } finally {
        setIsLoadingMeta(false);
      }
    },
    [showToast]
  );

  // Initialize official YouTube IFrame Player API once origin is ready
  useEffect(() => {
    if (!origin) return;

    let cancelled = false;

    const attachPlayer = () => {
      if (cancelled || !window.YT?.Player || !ytIframeRef.current || ytPlayerRef.current) return;

      ytPlayerRef.current = new window.YT.Player(ytIframeRef.current, {
        events: {
          onReady: (event) => {
            ytReadyRef.current = true;
            const d = event.target.getDuration();
            if (d && d > 0) {
              setDuration(d);
              const nextStart = Math.min(10, Number((d * 0.15).toFixed(3)));
              const nextEnd = Math.min(d, Number((nextStart + 4).toFixed(3)));
              setStartTime(nextStart);
              setEndTime(nextEnd);
              setStartInputText(formatTimeMs(nextStart));
              setEndInputText(formatTimeMs(nextEnd));
              setZoomPercent(0);
              setViewWindow({ start: 0, end: d });
            }
            const vData = event.target.getVideoData();
            if (vData?.title) setVideoTitle(vData.title);
          },
          onStateChange: (event) => {
            if (
              window.YT &&
              event.data === window.YT.PlayerState.ENDED &&
              stateRef.current.isPreviewLooping
            ) {
              seekPlayer(stateRef.current.startTime);
              event.target.playVideo();
            }
          },
          onError: (event) => {
            showToast(
              `YouTube embed returned error ${event.data}. Try another video or upload a local file`,
              'error'
            );
          },
        },
      });
    };

    if (window.YT?.Player) {
      attachPlayer();
    } else {
      window.onYouTubeIframeAPIReady = attachPlayer;
      if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
        const script = document.createElement('script');
        script.src = 'https://www.youtube.com/iframe_api';
        script.async = true;
        document.body.appendChild(script);
      }
    }

    void fetchYouTubeMetadata(DEFAULT_VIDEO_ID, true);

    return () => {
      cancelled = true;
    };
  }, [origin, fetchYouTubeMetadata, seekPlayer, showToast]);

  // 60fps requestAnimationFrame playhead HUD & strict A -> B loop monitor
  useEffect(() => {
    let rafId = 0;

    const tick = () => {
      const now = getActivePlayerTime();
      stateRef.current.currentTime = now;

      if (stateRef.current.isPreviewLooping && now >= stateRef.current.endTime) {
        seekPlayer(stateRef.current.startTime);
      }

      if (liveClockRef.current) {
        liveClockRef.current.textContent = formatTimeMs(now);
      }
      if (playheadNeedleRef.current) {
        const span = Math.max(0.05, stateRef.current.viewEnd - stateRef.current.viewStart);
        const rawPct = ((now - stateRef.current.viewStart) / span) * 100;
        const inView = rawPct >= 0 && rawPct <= 100;
        playheadNeedleRef.current.style.opacity = inView ? '1' : '0';
        playheadNeedleRef.current.style.left = `${Math.max(0, Math.min(100, rawPct))}%`;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [getActivePlayerTime, seekPlayer]);

  const handleLoadYouTube = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = extractYouTubeId(urlInput);
    if (!id) {
      showToast('Enter a valid YouTube URL or 11-character video ID', 'error');
      return;
    }

    stopPreviewLoop();
    setMode('youtube');
    setVideoId(id);
    setExportResult(null);

    if (ytReadyRef.current && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.loadVideoById(id);
      } catch {
        // Handled by iframe src fallback
      }
    }

    const meta = await fetchYouTubeMetadata(urlInput);
    if (meta) {
      showToast(`Loaded ${meta.title}`, 'success');
    } else {
      showToast(`Loaded YouTube ID ${id}`, 'info');
    }
  };

  const handleLocalFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    stopPreviewLoop();
    if (ytReadyRef.current && ytPlayerRef.current) {
      try {
        ytPlayerRef.current.pauseVideo();
      } catch {
        // Ignore
      }
    }

    if (localBlobUrl) URL.revokeObjectURL(localBlobUrl);
    const nextUrl = URL.createObjectURL(file);
    setLocalFile(file);
    setLocalBlobUrl(nextUrl);
    setMode('local');
    setVideoTitle(file.name.replace(/\.[^/.]+$/, ''));
    setVideoAuthor(`${(file.size / (1024 * 1024)).toFixed(1)} MB local`);
    setStreamWarning(null);
    setExportResult(null);
  };

  const handleLocalVideoMetadata = () => {
    const vid = localVideoRef.current;
    if (!vid) return;
    const d = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 30;
    const nextEnd = Math.min(d, 5.0);
    setDuration(d);
    setStartTime(0);
    setEndTime(nextEnd);
    setStartInputText(formatTimeMs(0));
    setEndInputText(formatTimeMs(nextEnd));
    setZoomPercent(0);
    setViewWindow({ start: 0, end: d });
    seekPlayer(0);
    showToast(`Loaded local video (${formatTimeMs(d)})`, 'success');
  };

  const togglePreviewLoop = () => {
    if (isPreviewLooping) {
      stopPreviewLoop();
      return;
    }

    if (mode === 'local' && (!localVideoRef.current || !localBlobUrl)) {
      showToast('Upload a local video or load a YouTube link first', 'error');
      return;
    }

    setIsPreviewLooping(true);
    stateRef.current.isPreviewLooping = true;
    seekPlayer(startTime);

    if (mode === 'youtube' && ytReadyRef.current && ytPlayerRef.current) {
      ytPlayerRef.current.playVideo();
    } else if (mode === 'local' && localVideoRef.current) {
      localVideoRef.current.play().catch((err: Error) => {
        stopPreviewLoop();
        showToast(`Playback blocked: ${err.message}`, 'error');
      });
    }
  };

  const getTimeFromClientX = useCallback((clientX: number): number => {
    const track = timelineTrackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const { viewStart, viewEnd } = stateRef.current;
    return Number((viewStart + ratio * Math.max(0.05, viewEnd - viewStart)).toFixed(3));
  }, []);

  useEffect(() => {
    if (!draggingHandle) return;

    const handlePointerMove = (e: PointerEvent) => {
      const t = getTimeFromClientX(e.clientX);
      if (draggingHandle === 'start') {
        const next = Math.max(0, Math.min(t, stateRef.current.endTime - 0.01));
        setStartTime(next);
        setStartInputText(formatTimeMs(next));
        setStartInputError(false);
        syncZoomForSelection(next, stateRef.current.endTime);
        seekPlayer(next);
      } else {
        const next = Math.min(
          stateRef.current.duration,
          Math.max(t, stateRef.current.startTime + 0.01)
        );
        setEndTime(next);
        setEndInputText(formatTimeMs(next));
        setEndInputError(false);
        syncZoomForSelection(stateRef.current.startTime, next);
        seekPlayer(next);
      }
    };

    const handlePointerUp = () => setDraggingHandle(null);

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [draggingHandle, getTimeFromClientX, seekPlayer, syncZoomForSelection]);

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (draggingHandle) return;
    seekPlayer(getTimeFromClientX(e.clientX));
  };

  // 60fps ref-driven hover scrub preview (zero React re-renders on mousemove)
  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    const track = timelineTrackRef.current;
    const cursor = hoverCursorRef.current;
    const label = hoverLabelRef.current;
    if (!track || !cursor || !label) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const { viewStart: vs, viewEnd: ve } = stateRef.current;
    const hoverTime = vs + ratio * Math.max(0.05, ve - vs);
    cursor.style.opacity = '1';
    cursor.style.left = `${ratio * 100}%`;
    label.textContent = formatTimeMs(hoverTime);
  };

  const handleTrackPointerLeave = () => {
    if (hoverCursorRef.current) {
      hoverCursorRef.current.style.opacity = '0';
    }
  };

  const handleZoomChange = useCallback(
    (nextPct: number) => {
      const clamped = Math.max(0, Math.min(100, nextPct));
      setZoomPercent(clamped);
      setViewWindow(
        computeViewWindow(
          clamped,
          stateRef.current.duration,
          stateRef.current.startTime,
          stateRef.current.endTime
        )
      );
    },
    [computeViewWindow]
  );

  // Instant keyboard shortcuts (zero animation per emil-design-eng high-frequency rule):
  // Space = Preview loop | I = Set A | O = Set B | Z = Toggle 0%/100% zoom
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (e.code === 'Space') {
        e.preventDefault();
        if (stateRef.current.isPreviewLooping) {
          stopPreviewLoop();
        } else {
          setIsPreviewLooping(true);
          stateRef.current.isPreviewLooping = true;
          seekPlayer(stateRef.current.startTime);
          if (stateRef.current.mode === 'youtube' && ytReadyRef.current && ytPlayerRef.current) {
            ytPlayerRef.current.playVideo();
          } else if (stateRef.current.mode === 'local' && localVideoRef.current) {
            void localVideoRef.current.play().catch(() => stopPreviewLoop());
          }
        }
      } else if (key === 'i') {
        e.preventDefault();
        const now = Number(getActivePlayerTime().toFixed(3));
        const next = Math.max(0, Math.min(now, stateRef.current.endTime - 0.01));
        setStartTime(next);
        setStartInputText(formatTimeMs(next));
        setStartInputError(false);
        syncZoomForSelection(next, stateRef.current.endTime);
        showToast(`Point A set to ${formatTimeMs(next)}`, 'info');
      } else if (key === 'o') {
        e.preventDefault();
        const now = Number(getActivePlayerTime().toFixed(3));
        const next = Math.min(stateRef.current.duration, Math.max(now, stateRef.current.startTime + 0.01));
        setEndTime(next);
        setEndInputText(formatTimeMs(next));
        setEndInputError(false);
        syncZoomForSelection(stateRef.current.startTime, next);
        showToast(`Point B set to ${formatTimeMs(next)}`, 'info');
      } else if (key === 'z') {
        e.preventDefault();
        setZoomPercent((prev) => {
          const next = prev >= 100 ? 0 : 100;
          setViewWindow(
            computeViewWindow(
              next,
              stateRef.current.duration,
              stateRef.current.startTime,
              stateRef.current.endTime
            )
          );
          return next;
        });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [computeViewWindow, getActivePlayerTime, seekPlayer, showToast, stopPreviewLoop, syncZoomForSelection]);

  const nudgeTime = (which: 'start' | 'end', deltaSeconds: number) => {
    if (which === 'start') {
      const next = Number(
        Math.max(0, Math.min(startTime + deltaSeconds, endTime - 0.005)).toFixed(3)
      );
      setStartTime(next);
      setStartInputText(formatTimeMs(next));
      setStartInputError(false);
      syncZoomForSelection(next, endTime);
      seekPlayer(next);
    } else {
      const next = Number(
        Math.min(duration, Math.max(endTime + deltaSeconds, startTime + 0.005)).toFixed(3)
      );
      setEndTime(next);
      setEndInputText(formatTimeMs(next));
      setEndInputError(false);
      syncZoomForSelection(startTime, next);
      seekPlayer(next);
    }
  };

  const handleSetCurrent = (which: 'start' | 'end') => {
    const now = Number(getActivePlayerTime().toFixed(3));
    if (which === 'start') {
      const next = Math.max(0, Math.min(now, endTime - 0.01));
      setStartTime(next);
      setStartInputText(formatTimeMs(next));
      setStartInputError(false);
      syncZoomForSelection(next, endTime);
      showToast(`Point A set to ${formatTimeMs(next)}`, 'info');
    } else {
      const next = Math.min(duration, Math.max(now, startTime + 0.01));
      setEndTime(next);
      setEndInputText(formatTimeMs(next));
      setEndInputError(false);
      syncZoomForSelection(startTime, next);
      showToast(`Point B set to ${formatTimeMs(next)}`, 'info');
    }
  };

  const handleStartInputChange = (val: string) => {
    setStartInputText(val);
    const parsed = parseTimeMs(val);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed < endTime) {
      setStartInputError(false);
      setStartTime(parsed);
      syncZoomForSelection(parsed, endTime);
      seekPlayer(parsed);
    } else {
      setStartInputError(true);
    }
  };

  const handleEndInputChange = (val: string) => {
    setEndInputText(val);
    const parsed = parseTimeMs(val);
    if (!Number.isNaN(parsed) && parsed > startTime && parsed <= duration) {
      setEndInputError(false);
      setEndTime(parsed);
      syncZoomForSelection(startTime, parsed);
      seekPlayer(parsed);
    } else {
      setEndInputError(true);
    }
  };

  const commitStartInput = () => {
    const parsed = parseTimeMs(startInputText);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed < endTime) {
      setStartTime(parsed);
      setStartInputText(formatTimeMs(parsed));
      setStartInputError(false);
      syncZoomForSelection(parsed, endTime);
      seekPlayer(parsed);
    } else {
      setStartInputText(formatTimeMs(startTime));
      setStartInputError(false);
      showToast('Start time must be MM:SS.mmm and earlier than end time', 'error');
    }
  };

  const commitEndInput = () => {
    const parsed = parseTimeMs(endInputText);
    if (!Number.isNaN(parsed) && parsed > startTime && parsed <= duration) {
      setEndTime(parsed);
      setEndInputText(formatTimeMs(parsed));
      setEndInputError(false);
      syncZoomForSelection(startTime, parsed);
      seekPlayer(parsed);
    } else {
      setEndInputText(formatTimeMs(endTime));
      setEndInputError(false);
      showToast('End time must be MM:SS.mmm within video duration', 'error');
    }
  };

  const triggerDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const copyToClipboard = async (text: string, labelId: string, toastMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(labelId);
      showToast(toastMsg, 'success');
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      showToast('Clipboard access denied by browser', 'error');
    }
  };

  const ensureFfmpegLoaded = async (): Promise<FFmpeg> => {
    if (ffmpegRef.current && ffmpegLoadedRef.current) {
      return ffmpegRef.current;
    }

    setProgressStage('Loading FFmpeg WebAssembly');
    setProgressPercent(8);

    const [{ FFmpeg: FFmpegClass }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ]);

    const ffmpeg = new FFmpegClass();
    ffmpeg.on('progress', ({ progress }) => {
      const clamped = Math.max(0, Math.min(1, progress));
      setProgressPercent(Math.round(45 + clamped * 53));
    });

    const canUseMT = typeof SharedArrayBuffer !== 'undefined' && window.crossOriginIsolated;
    const mtBases = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/dist/umd',
      'https://unpkg.com/@ffmpeg/core-mt@0.12.6/dist/umd',
    ];
    const stBases = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd',
      'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd',
    ];

    if (canUseMT) {
      for (const baseMT of mtBases) {
        try {
          await ffmpeg.load({
            coreURL: await toBlobURL(`${baseMT}/ffmpeg-core.js`, 'text/javascript'),
            wasmURL: await toBlobURL(`${baseMT}/ffmpeg-core.wasm`, 'application/wasm'),
            workerURL: await toBlobURL(`${baseMT}/ffmpeg-core.worker.js`, 'text/javascript'),
          });
          ffmpegRef.current = ffmpeg;
          ffmpegLoadedRef.current = true;
          return ffmpeg;
        } catch {
          // Try next CDN or fall through to single-threaded core
        }
      }
    }

    let lastLoadErr: unknown = null;
    for (const baseST of stBases) {
      try {
        await ffmpeg.load({
          coreURL: await toBlobURL(`${baseST}/ffmpeg-core.js`, 'text/javascript'),
          wasmURL: await toBlobURL(`${baseST}/ffmpeg-core.wasm`, 'application/wasm'),
        });
        ffmpegRef.current = ffmpeg;
        ffmpegLoadedRef.current = true;
        return ffmpeg;
      } catch (err) {
        lastLoadErr = err;
      }
    }

    const detail = lastLoadErr instanceof Error ? lastLoadErr.message : 'CDN unreachable';
    throw new Error(`FFmpeg load failed (${detail})`);
  };

  const handleExport = async (job: 'chop' | 'full-video' | 'full-audio') => {
    if (isProcessing) return;
    stopPreviewLoop();

    const isChop = job === 'chop';
    if (isChop && endTime <= startTime) {
      showToast('End point must be later than start point', 'error');
      return;
    }

    const activeFormat: OutputFormat =
      job === 'full-video' ? fullVideoFormat : job === 'full-audio' ? fullAudioFormat : outputFormat;
    const formatMeta = FORMAT_OPTIONS.find((f) => f.value === activeFormat) || FORMAT_OPTIONS[0];
    const startSecStr = startTime.toFixed(3);
    const endSecStr = endTime.toFixed(3);
    const startLabel = formatTimeMs(startTime);
    const endLabel = formatTimeMs(endTime);
    const clipDurationLabel = isChop ? formatTimeMs(endTime - startTime) : formatTimeMs(duration);
    const safeStart = startLabel.replace(/[:.]/g, '-');
    const safeEnd = endLabel.replace(/[:.]/g, '-');
    const baseName = sanitizeFilename(mode === 'local' ? videoTitle : `yt_${videoId}`);
    const isAudioOnly = activeFormat === 'MP3' || activeFormat === 'WAV';
    const rangeQuery = isChop ? `&start=${startSecStr}&end=${endSecStr}` : '';

    const outputFilename = isChop
      ? isAudioOnly
        ? `${baseName}_${safeStart}_to_${safeEnd}${activeFormat === 'MP3' ? `_${audioBitrate}` : ''}.${formatMeta.ext}`
        : `${baseName}_${safeStart}_to_${safeEnd}_${resolution}.${formatMeta.ext}`
      : isAudioOnly
        ? `${baseName}_full${activeFormat === 'MP3' ? `_${audioBitrate}` : ''}.${formatMeta.ext}`
        : `${baseName}_full_${resolution}.${formatMeta.ext}`;

    setIsProcessing(true);
    setProgressPercent(4);
    setProgressStage(isChop ? 'Preparing trim pipeline' : 'Preparing full download');

    const cleanupFiles: string[] = [];

    try {
      const ffmpeg = await ensureFfmpegLoaded();
      const { fetchFile } = await import('@ffmpeg/util');

      let videoInputName = '';
      let audioInputName = '';

      if (mode === 'local') {
        if (!localFile) throw new Error('No local video file loaded');
        setProgressStage('Reading local file into memory');
        setProgressPercent(25);
        const ext = localFile.name.split('.').pop()?.toLowerCase() || 'mp4';
        videoInputName = `input_local.${ext}`;
        await ffmpeg.writeFile(videoInputName, await fetchFile(localFile));
        cleanupFiles.push(videoInputName);
        setProgressPercent(42);
      } else if (isAudioOnly) {
        setProgressStage('Streaming YouTube audio track');
        const audioBytes = await fetchStreamWithProgress(
          `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=audio${rangeQuery}`,
          (r) => setProgressPercent(Math.round(12 + r * 30))
        );
        videoInputName = 'yt_audio_in.m4a';
        await ffmpeg.writeFile(videoInputName, audioBytes);
        cleanupFiles.push(videoInputName);
      } else {
        const useMuxed = muxedResolutions.includes(resolution);
        if (useMuxed || activeFormat === 'GIF') {
          const streamType = activeFormat === 'GIF' ? 'video' : 'muxed';
          setProgressStage(`Streaming ${resolution} video track`);
          const vBytes = await fetchStreamWithProgress(
            `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=${streamType}&quality=${resolution}${rangeQuery}`,
            (r) => setProgressPercent(Math.round(12 + r * 30))
          );
          videoInputName = 'yt_video_in.mp4';
          await ffmpeg.writeFile(videoInputName, vBytes);
          cleanupFiles.push(videoInputName);
        } else {
          setProgressStage(`Streaming ${resolution} video and audio tracks`);
          let vProg = 0;
          let aProg = 0;
          const updateCombined = () => {
            setProgressPercent(Math.round(12 + ((vProg + aProg) / 2) * 30));
          };

          const [vBytes, aBytes] = await Promise.all([
            fetchStreamWithProgress(
              `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=video&quality=${resolution}${rangeQuery}`,
              (r) => {
                vProg = r;
                updateCombined();
              }
            ),
            fetchStreamWithProgress(
              `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=audio${rangeQuery}`,
              (r) => {
                aProg = r;
                updateCombined();
              }
            ),
          ]);

          videoInputName = 'yt_dash_v.mp4';
          audioInputName = 'yt_dash_a.m4a';
          await ffmpeg.writeFile(videoInputName, vBytes);
          await ffmpeg.writeFile(audioInputName, aBytes);
          cleanupFiles.push(videoInputName, audioInputName);
        }
      }

      const targetH = HEIGHT_MAP[resolution] || 1080;
      const outName = `output_clip.${formatMeta.ext}`;
      cleanupFiles.push(outName);

      const inputArgs: string[] = isChop
        ? audioInputName
          ? [
            '-ss',
            startSecStr,
            '-to',
            endSecStr,
            '-i',
            videoInputName,
            '-ss',
            startSecStr,
            '-to',
            endSecStr,
            '-i',
            audioInputName,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0?',
          ]
          : ['-ss', startSecStr, '-to', endSecStr, '-i', videoInputName]
        : audioInputName
          ? ['-i', videoInputName, '-i', audioInputName, '-map', '0:v:0', '-map', '1:a:0?']
          : ['-i', videoInputName];

      let encodeArgs: string[] = [];
      if (activeFormat === 'MP3') {
        encodeArgs = ['-vn', '-c:a', 'libmp3lame', '-b:a', audioBitrate, outName];
      } else if (activeFormat === 'WAV') {
        encodeArgs = ['-vn', '-c:a', 'pcm_s16le', outName];
      } else if (activeFormat === 'GIF') {
        const gifH = Math.min(480, targetH);
        encodeArgs = [
          '-vf',
          `fps=15,scale=-2:'min(${gifH},ih)':flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
          '-loop',
          '0',
          outName,
        ];
      } else if (activeFormat === 'WEBM') {
        encodeArgs = [
          '-vf',
          `scale=-2:'min(${targetH},ih)'`,
          '-c:v',
          'libvpx-vp9',
          '-deadline',
          'realtime',
          '-cpu-used',
          '8',
          '-crf',
          '32',
          '-b:v',
          '0',
          '-c:a',
          'libopus',
          outName,
        ];
      } else if (!isChop) {
        // Full MP4 download: lossless stream-copy muxing (< 1s, zero re-encode quality loss)
        encodeArgs = ['-c', 'copy', '-movflags', '+faststart', outName];
      } else {
        encodeArgs = [
          '-vf',
          `scale=-2:'min(${targetH},ih)'`,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outName,
        ];
      }

      setProgressStage(
        !isChop && activeFormat === 'MP4'
          ? `Muxing lossless ${resolution} MP4`
          : isChop
            ? `Encoding ${activeFormat} (${startLabel} → ${endLabel})`
            : `Encoding full ${activeFormat}${activeFormat === 'MP3' ? ` (${audioBitrate})` : ''}`
      );
      setProgressPercent(46);

      const exitCode = await ffmpeg.exec([...inputArgs, ...encodeArgs]);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with code ${exitCode}`);
      }

      const rawData = await ffmpeg.readFile(outName);
      const byteArray =
        rawData instanceof Uint8Array
          ? new Uint8Array(rawData)
          : new TextEncoder().encode(String(rawData));

      const blob = new Blob([byteArray], { type: formatMeta.mime });
      const nextBlobUrl = URL.createObjectURL(blob);

      setExportResult((prev) => {
        if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
        return {
          filename: outputFilename,
          blobUrl: nextBlobUrl,
          metaTag: isAudioOnly
            ? `${activeFormat}${activeFormat === 'MP3' ? ` ${audioBitrate}` : ''} · ${clipDurationLabel} · ${(blob.size / (1024 * 1024)).toFixed(2)} MB`
            : `${resolution} · ${activeFormat} · ${clipDurationLabel} · ${(blob.size / (1024 * 1024)).toFixed(2)} MB`,
          subNote: isChop
            ? `Rendered ${startLabel} to ${endLabel} in browser`
            : activeFormat === 'MP4'
              ? 'Lossless full video muxed in browser'
              : 'Full track encoded in browser',
          ytDlpCommand:
            mode === 'youtube'
              ? buildYtDlpCutCommand(
                  videoId,
                  resolution,
                  activeFormat,
                  isChop ? startTime : undefined,
                  isChop ? endTime : undefined
                )
              : undefined,
          isFallbackOnly: false,
        };
      });

      setProgressPercent(100);
      setProgressStage('Download started');
      triggerDownload(nextBlobUrl, outputFilename);
      showToast(`Saved ${outputFilename}`, 'success');
    } catch (err: unknown) {
      const errorObj = err as Error & { rateLimited?: boolean; ytDlpCommand?: string };
      const message = errorObj?.message || 'Failed to render clip';

      if (mode === 'youtube') {
        const ytDlpCmd =
          errorObj.ytDlpCommand ||
          buildYtDlpCutCommand(
            videoId,
            resolution,
            activeFormat,
            isChop ? startTime : undefined,
            isChop ? endTime : undefined
          );

        setStreamWarning(message);
        setExportResult((prev) => {
          if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
          return {
            filename: outputFilename,
            blobUrl: null,
            metaTag: `${isAudioOnly ? activeFormat : `${resolution} · ${activeFormat}`} · ${clipDurationLabel}`,
            subNote:
              'YouTube blocked server stream proxying on this IP. Run the yt-dlp command below or upload a local video file.',
            ytDlpCommand: ytDlpCmd,
            isFallbackOnly: true,
          };
        });
        showToast('YouTube stream blocked — yt-dlp command ready', 'error');
      } else {
        showToast(`FFmpeg error: ${message}`, 'error');
      }
    } finally {
      if (ffmpegRef.current && cleanupFiles.length > 0) {
        for (const f of cleanupFiles) {
          try {
            await ffmpegRef.current.deleteFile(f);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      setIsProcessing(false);
    }
  };

  // Derived timeline geometry (mapped cleanly to visible [viewStart, viewEnd] window)
  const viewStart = viewWindow.start;
  const viewEnd = Math.max(viewStart + 0.05, viewWindow.end);
  const viewSpan = viewEnd - viewStart;
  const startPct = Math.max(0, Math.min(100, ((startTime - viewStart) / viewSpan) * 100));
  const endPct = Math.max(startPct, Math.min(100, ((endTime - viewStart) / viewSpan) * 100));
  const clipDuration = Math.max(0, endTime - startTime);
  const tickCount = 40;
  const isAudioFormat = outputFormat === 'MP3' || outputFormat === 'WAV';

  const embedSrc = origin
    ? `https://www.youtube-nocookie.com/embed/${videoId}?enablejsapi=1&origin=${encodeURIComponent(
      origin
    )}&rel=0&modestbranding=1&playsinline=1`
    : '';

  return (
    <div className="flex min-h-screen flex-col bg-studio-bg text-studio-text selection:bg-studio-accent selection:text-white lg:h-screen lg:overflow-hidden">
      {/* Top Studio Bar (64px height) */}
      <header className="sticky top-0 z-40 shrink-0 border-b border-studio-border bg-studio-well/95 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-4 px-4">
          {/* Enlarged Transparent Chopper + TubeChop-style Brand */}
          <div className="flex shrink-0 items-center gap-3">
            <img
              src="/chopper-logo.png"
              alt="Tony-Tony-Chopper"
              width={56}
              height={56}
              className="h-14 w-14 shrink-0 select-none object-contain"
            />
            <div className="flex items-center gap-1.5 text-lg font-semibold tracking-tight sm:text-xl">
              <span className="rounded-md bg-studio-accent px-2.5 py-0.5 leading-tight text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]">
                Tony-Tony
              </span>
              <span className="leading-tight text-studio-text">Chopper</span>
            </div>
          </div>

          {/* Integrated YouTube URL Bar */}
          <form onSubmit={handleLoadYouTube} className="hidden max-w-xl flex-1 items-center gap-2 md:flex">
            <div className="relative flex-1">
              <Link2
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="Paste YouTube URL or video ID"
                className="h-8 w-full rounded-lg border border-studio-border bg-studio-raised pl-9 pr-3 text-xs text-studio-text placeholder:text-studio-muted transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={isLoadingMeta}
              className="flex h-8 shrink-0 items-center gap-2 rounded-lg border border-studio-border bg-studio-raised px-3 text-xs font-medium text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-colors duration-150 ease-studio hover:bg-studio-raisedHover active:scale-[0.98] disabled:opacity-50"
            >
              {isLoadingMeta ? (
                <Loader2 className="h-4 w-4 animate-spin text-studio-secondary" strokeWidth={1.5} />
              ) : (
                <span>Load</span>
              )}
            </button>
          </form>

          {/* Right Controls: Sliding Quick Format Switcher + Local Upload */}
          <div className="flex shrink-0 items-center gap-2">
            <div
              role="group"
              aria-label="Quick format presets"
              className="relative hidden grid-cols-3 items-center rounded-lg border border-studio-border bg-studio-panel p-0.5 sm:grid"
            >
              {QUICK_PRESETS.some((p) => p.format === outputFormat) && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-0.5 left-0.5 top-0.5 w-[calc((100%-4px)/3)] rounded-md bg-studio-raised shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]"
                  style={{
                    transform: `translateX(${QUICK_PRESETS.findIndex((p) => p.format === outputFormat) * 100
                      }%)`,
                    transition: 'transform 200ms var(--ease-in-out)',
                  }}
                />
              )}
              {QUICK_PRESETS.map((preset) => {
                const active = outputFormat === preset.format;
                return (
                  <button
                    key={preset.format}
                    type="button"
                    onClick={() => {
                      setOutputFormat(preset.format);
                      showToast(`Format set to ${preset.label}`, 'info');
                    }}
                    className={`relative z-10 h-7 w-12 rounded-md font-mono text-xs transition-colors duration-150 ease-studio active:scale-[0.97] ${active ? 'font-medium text-studio-text' : 'text-studio-muted hover:text-studio-secondary'
                      }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="studio-raised-btn flex h-8 items-center gap-2 rounded-lg border border-studio-border bg-studio-raised px-3 text-xs font-medium text-studio-text transition-[transform,background-color] duration-150 ease-studio hover:bg-studio-raisedHover active:scale-[0.97]"
            >
              <Upload className="h-4 w-4 text-studio-secondary" strokeWidth={1.5} />
              <span className="hidden sm:inline">Upload video</span>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="studio-raised-btn flex h-8 w-8 items-center justify-center rounded-lg border border-studio-border bg-studio-raised text-studio-secondary transition-[transform,background-color,color] duration-150 ease-studio hover:bg-studio-raisedHover hover:text-studio-text active:scale-[0.97]"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" strokeWidth={1.5} />
              ) : (
                <Moon className="h-4 w-4" strokeWidth={1.5} />
              )}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/*"
              onChange={handleLocalFileChange}
              className="hidden"
            />
          </div>
        </div>
      </header>

      {/* Main Single-Viewport Workstation Shell */}
      <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-3 px-4 py-3 lg:min-h-0 lg:overflow-hidden">
        {/* Mobile URL Input */}
        <form onSubmit={handleLoadYouTube} className="flex shrink-0 items-center gap-2 md:hidden">
          <div className="relative flex-1">
            <Link2
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="Paste YouTube URL or video ID"
              className="h-9 w-full rounded-lg border border-studio-border bg-studio-raised pl-9 pr-3 text-sm text-studio-text placeholder:text-studio-muted focus:border-studio-borderStrong focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={isLoadingMeta}
            className="flex h-9 shrink-0 items-center gap-2 rounded-lg border border-studio-border bg-studio-raised px-4 text-sm font-medium text-studio-text"
          >
            {isLoadingMeta ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} /> : 'Load'}
          </button>
        </form>

        {/* Optional Datacenter Rate-Limit Notice */}
        {streamWarning && mode === 'youtube' && (
          <div className="studio-panel-enter flex shrink-0 flex-col gap-2 rounded-xl border border-studio-warning/30 bg-studio-panel px-4 py-2.5 text-xs text-studio-secondary sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle
                className="h-4 w-4 shrink-0 text-studio-warning"
                strokeWidth={1.5}
              />
              <span className="line-clamp-1">{streamWarning}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  copyToClipboard(
                    buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime),
                    'warn-ytdlp',
                    'Copied yt-dlp command'
                  )
                }
                className="flex h-7 items-center gap-1.5 rounded-md border border-studio-border bg-studio-raised px-2.5 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-studio-raisedHover"
              >
                {copiedId === 'warn-ytdlp' ? (
                  <Check className="h-3.5 w-3.5 text-studio-positive" strokeWidth={1.5} />
                ) : (
                  <Terminal className="h-3.5 w-3.5 text-studio-secondary" strokeWidth={1.5} />
                )}
                <span>Copy yt-dlp</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-7 rounded-md border border-studio-border bg-studio-raised px-2.5 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-studio-raisedHover"
              >
                Upload local
              </button>
            </div>
          </div>
        )}

        {/* 12-Column Single-Screen Desktop Workstation Grid */}
        <div className="grid flex-1 grid-cols-1 gap-3 lg:min-h-0 lg:grid-cols-12">
          {/* Left 8 Columns: Flex-Sized Monitor + Fixed-Height Precision Timeline Deck */}
          <div className="flex flex-col gap-3 lg:col-span-8 lg:min-h-0">
            {/* Video Monitor Panel (auto-scales to remaining viewport height) */}
            <section className="flex flex-1 flex-col overflow-hidden rounded-xl border border-studio-border bg-studio-well lg:min-h-0">
              <div className="relative flex aspect-video w-full flex-1 items-center justify-center bg-black lg:aspect-auto lg:min-h-0">
                {/* YouTube IFrame Player */}
                <div className={`h-full w-full ${mode === 'youtube' ? 'block' : 'hidden'}`}>
                  {embedSrc ? (
                    <iframe
                      ref={ytIframeRef}
                      id="clipforge-yt-player"
                      src={embedSrc}
                      title="Tony-Tony-Chopper video monitor"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                      className="h-full w-full border-0"
                      {...({ credentialless: '' } as Record<string, string>)}
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-studio-well text-sm text-studio-muted">
                      Loading video player
                    </div>
                  )}
                </div>

                {/* Local HTML5 Video Player */}
                <div
                  className={`relative h-full w-full bg-black ${mode === 'local' ? 'block' : 'hidden'}`}
                >
                  <video
                    ref={localVideoRef}
                    src={localBlobUrl || undefined}
                    controls
                    playsInline
                    onLoadedMetadata={handleLocalVideoMetadata}
                    className="h-full w-full object-contain"
                  />
                </div>
              </div>

              {/* Integrated Source & Live 60fps Timecode Bar (never overlaps YouTube title) */}
              <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-studio-border bg-studio-panel px-4 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-studio-muted">
                    {mode === 'youtube' ? 'YouTube' : 'Local'}
                  </span>
                  <span className="text-studio-muted">·</span>
                  <span className="truncate font-medium text-studio-text">{videoTitle}</span>
                  <span className="hidden shrink-0 whitespace-nowrap text-studio-muted xl:inline">
                    · {videoAuthor}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  {isPreviewLooping && (
                    <span className="rounded border border-studio-accent/40 bg-studio-accentSoft px-2 py-0.5 font-mono text-[11px] text-studio-accent">
                      Looping A → B
                    </span>
                  )}
                  <div className="rounded border border-studio-border bg-studio-well px-2.5 py-0.5 font-mono text-xs tabular-nums text-studio-text">
                    <span ref={liveClockRef}>{formatTimeMs(startTime)}</span>
                    <span className="mx-1.5 text-studio-muted">/</span>
                    <span className="text-studio-secondary">{formatTimeMs(duration)}</span>
                  </div>
                  <span className="hidden font-mono text-[11px] text-studio-muted sm:inline">
                    {isMultiThreadWasm ? 'WASM MT' : 'WASM'}
                  </span>
                </div>
              </div>
            </section>

            {/* Calibrated Precision Timeline Deck (always visible at bottom of left column) */}
            <section className="shrink-0 space-y-2.5 rounded-xl border border-studio-border bg-studio-panel p-3.5">
              {/* Timeline Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePreviewLoop}
                    title="Toggle loop preview (Space)"
                    className={`flex h-8 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-[transform,background-color,border-color] duration-150 ease-studio active:scale-[0.97] ${isPreviewLooping
                        ? 'border-studio-accent/60 bg-studio-accent text-white'
                        : 'border-studio-border bg-studio-raised text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] hover:bg-studio-raisedHover'
                      }`}
                  >
                    {isPreviewLooping ? (
                      <Square className="h-3.5 w-3.5" strokeWidth={1.5} />
                    ) : (
                      <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
                    )}
                    <span>{isPreviewLooping ? 'Stop loop' : 'Preview loop'}</span>
                    <kbd
                      className={`hidden rounded px-1 py-0.5 font-mono text-[10px] sm:inline ${isPreviewLooping
                          ? 'bg-black/20 text-white/90'
                          : 'border border-studio-border bg-studio-well text-studio-muted'
                        }`}
                    >
                      Space
                    </kbd>
                  </button>

                  <div className="flex items-center gap-2 text-xs text-studio-secondary">
                    <span>Selection</span>
                    <span className="font-mono tabular-nums text-studio-text">
                      {formatTimeMs(clipDuration)}
                    </span>
                  </div>
                </div>

                {/* Precision Zoom Slider (0% full video → 100% A–B fills track) */}
                <div className="flex items-center gap-2.5">
                  <ZoomIn className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                  <span className="text-xs text-studio-secondary">Zoom</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={zoomPercent}
                    onChange={(e) => handleZoomChange(Number.parseInt(e.target.value, 10))}
                    className="zoom-slider w-24 sm:w-32"
                    aria-label="Timeline zoom percentage"
                  />
                  <button
                    type="button"
                    onClick={() => handleZoomChange(zoomPercent >= 100 ? 0 : 100)}
                    title="Toggle 0% full video / 100% fit A–B selection"
                    className="w-11 rounded border border-studio-border bg-studio-well px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums text-studio-secondary transition-colors duration-150 ease-studio hover:bg-studio-raised hover:text-studio-text"
                  >
                    {zoomPercent}%
                  </button>
                </div>
              </div>

              {/* Interactive Dual-Handle Track (full-width calibrated window + hover scrub timecode) */}
              <div ref={timelineScrollRef} className="w-full">
                <div
                  ref={timelineTrackRef}
                  onClick={handleTrackClick}
                  onPointerMove={handleTrackPointerMove}
                  onPointerLeave={handleTrackPointerLeave}
                  className="relative h-12 w-full cursor-pointer select-none overflow-visible rounded-lg border border-studio-border bg-studio-well"
                >
                  {/* 60fps Hover Scrub Ghost Cursor + Timecode Tooltip */}
                  <div
                    ref={hoverCursorRef}
                    style={{ opacity: 0, left: '0%' }}
                    className="pointer-events-none absolute bottom-0 top-0 z-10 w-px bg-studio-secondary/50 transition-opacity duration-150 ease-studio"
                  >
                    <span
                      ref={hoverLabelRef}
                      className="absolute -top-6 left-1/2 -translate-x-1/2 whitespace-nowrap rounded border border-studio-borderStrong bg-studio-panel px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-studio-secondary"
                    >
                      00:00.000
                    </span>
                  </div>
                  {/* Calibrated Ruler Ticks */}
                  <div className="pointer-events-none absolute inset-x-3 inset-y-0 flex items-end justify-between pb-1">
                    {Array.from({ length: tickCount + 1 }).map((_, idx) => (
                      <div
                        key={idx}
                        style={{
                          backgroundColor:
                            idx % 5 === 0
                              ? 'var(--studio-tick-major)'
                              : 'var(--studio-tick-minor)',
                        }}
                        className={idx % 5 === 0 ? 'h-4 w-px' : 'h-2 w-px'}
                      />
                    ))}
                  </div>

                  {/* Selected Cut Range (Single Signal Accent) */}
                  <div
                    className="pointer-events-none absolute bottom-1 top-1 border-y border-studio-accent bg-studio-accentSoft"
                    style={{
                      left: `${startPct}%`,
                      width: `${Math.max(0.25, endPct - startPct)}%`,
                    }}
                  />

                  {/* Live Playhead Needle */}
                  <div
                    ref={playheadNeedleRef}
                    className="pointer-events-none absolute bottom-0 top-0 z-20 w-px bg-studio-text"
                    style={{ left: `${startPct}%` }}
                  >
                    <div className="-ml-[3px] h-2 w-[7px] rounded-b-sm bg-studio-text" />
                  </div>

                  {/* Handle A (Start) */}
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label="Start point A"
                    aria-valuemin={0}
                    aria-valuemax={duration}
                    aria-valuenow={startTime}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setDraggingHandle('start');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        nudgeTime('start', e.shiftKey ? -0.1 : -0.01);
                      } else if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        nudgeTime('start', e.shiftKey ? 0.1 : 0.01);
                      }
                    }}
                    style={{ left: `${startPct}%` }}
                    className={`timeline-handle absolute bottom-0.5 top-0.5 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-md bg-studio-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-text ${draggingHandle === 'start' ? 'active' : ''
                      }`}
                  >
                    <div className="h-3.5 w-0.5 rounded-full bg-studio-well/80" />
                  </div>

                  {/* Handle B (End) */}
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label="End point B"
                    aria-valuemin={0}
                    aria-valuemax={duration}
                    aria-valuenow={endTime}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setDraggingHandle('end');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        nudgeTime('end', e.shiftKey ? -0.1 : -0.01);
                      } else if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        nudgeTime('end', e.shiftKey ? 0.1 : 0.01);
                      }
                    }}
                    style={{ left: `${endPct}%` }}
                    className={`timeline-handle absolute bottom-0.5 top-0.5 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-md bg-studio-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-text ${draggingHandle === 'end' ? 'active' : ''
                      }`}
                  >
                    <div className="h-3.5 w-0.5 rounded-full bg-studio-well/80" />
                  </div>
                </div>
              </div>

              {/* Calibrated A/B Keycap Readout & Visible Window Range */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-4">
                  <span className="inline-flex items-center gap-2 font-mono tabular-nums text-studio-text">
                    <kbd className="rounded border border-studio-borderStrong bg-studio-raised px-1.5 py-0.5 text-[11px] text-studio-secondary">
                      A
                    </kbd>
                    {formatTimeMs(startTime)}
                  </span>
                  <span className="inline-flex items-center gap-2 font-mono tabular-nums text-studio-text">
                    <kbd className="rounded border border-studio-borderStrong bg-studio-raised px-1.5 py-0.5 text-[11px] text-studio-secondary">
                      B
                    </kbd>
                    {formatTimeMs(endTime)}
                  </span>
                </div>
                <span className="font-mono text-[11px] tabular-nums text-studio-muted">
                  View {formatTimeMs(viewStart)} – {formatTimeMs(viewEnd)}
                </span>
              </div>
            </section>
          </div>

          {/* Right 4 Columns: 2-Tab Inspector Rail (Chop A→B | Full Download) */}
          <aside className="flex flex-col gap-3 lg:col-span-4 lg:min-h-0 lg:overflow-y-auto">
            {/* Sliding 2-Tab Mode Switch */}
            <div
              role="tablist"
              aria-label="Workspace mode"
              className="relative grid shrink-0 grid-cols-2 rounded-xl border border-studio-border bg-studio-panel p-1"
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-1 left-1 top-1 w-[calc(50%-4px)] rounded-lg bg-studio-raised shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]"
                style={{
                  transform: `translateX(${studioTab === 'download' ? '100%' : '0%'})`,
                  transition: 'transform 200ms var(--ease-in-out)',
                }}
              />
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'chop'}
                onClick={() => setStudioTab('chop')}
                className={`relative z-10 flex h-8 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors duration-150 ease-studio ${
                  studioTab === 'chop'
                    ? 'text-studio-text'
                    : 'text-studio-muted hover:text-studio-secondary'
                }`}
              >
                <Scissors className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>Chop A→B</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={studioTab === 'download'}
                onClick={() => setStudioTab('download')}
                className={`relative z-10 flex h-8 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors duration-150 ease-studio ${
                  studioTab === 'download'
                    ? 'text-studio-text'
                    : 'text-studio-muted hover:text-studio-secondary'
                }`}
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>Full Download</span>
              </button>
            </div>

            {studioTab === 'chop' ? (
              <>
                {/* Precision Timecode Panel */}
                <section className="space-y-3 rounded-xl border border-studio-border bg-studio-panel p-4">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-medium text-studio-text">Trim boundaries</h2>
                    <span className="font-mono text-[11px] tabular-nums text-studio-muted">
                      MM:SS.mmm
                    </span>
                  </div>

                  {/* Point A Control */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor="startTimeInput"
                        className="flex items-center gap-2 text-xs text-studio-secondary"
                      >
                        <kbd className="rounded border border-studio-borderStrong bg-studio-raised px-1.5 py-0.5 font-mono text-[11px] text-studio-text">
                          A
                        </kbd>
                        <span>Start point</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => handleSetCurrent('start')}
                        title="Set start point to current playhead (I)"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-studio-secondary transition-colors duration-150 ease-studio hover:text-studio-text active:scale-[0.97]"
                      >
                        <span>Set current</span>
                        <kbd className="rounded border border-studio-border bg-studio-well px-1 py-0.5 font-mono text-[10px] text-studio-muted">
                          I
                        </kbd>
                      </button>
                    </div>

                    <input
                      id="startTimeInput"
                      type="text"
                      value={startInputText}
                      onChange={(e) => handleStartInputChange(e.target.value)}
                      onBlur={commitStartInput}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitStartInput();
                      }}
                      placeholder="00:00.000"
                      className={`h-9 w-full rounded-lg border bg-studio-raised px-3 font-mono text-sm tabular-nums text-studio-text transition-colors duration-150 ease-studio focus:outline-none ${
                        startInputError
                          ? 'border-studio-negative'
                          : 'border-studio-border focus:border-studio-borderStrong'
                      }`}
                    />

                    <div className="grid grid-cols-4 gap-1.5">
                      {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                        <button
                          key={delta}
                          type="button"
                          onClick={() => nudgeTime('start', delta)}
                          className="h-6 rounded-md border border-studio-border bg-studio-well font-mono text-[11px] tabular-nums text-studio-secondary transition-colors duration-150 ease-studio hover:bg-studio-raised hover:text-studio-text active:scale-[0.97]"
                        >
                          {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="border-t border-studio-border" />

                  {/* Point B Control */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor="endTimeInput"
                        className="flex items-center gap-2 text-xs text-studio-secondary"
                      >
                        <kbd className="rounded border border-studio-borderStrong bg-studio-raised px-1.5 py-0.5 font-mono text-[11px] text-studio-text">
                          B
                        </kbd>
                        <span>End point</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => handleSetCurrent('end')}
                        title="Set end point to current playhead (O)"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-studio-secondary transition-colors duration-150 ease-studio hover:text-studio-text active:scale-[0.97]"
                      >
                        <span>Set current</span>
                        <kbd className="rounded border border-studio-border bg-studio-well px-1 py-0.5 font-mono text-[10px] text-studio-muted">
                          O
                        </kbd>
                      </button>
                    </div>

                    <input
                      id="endTimeInput"
                      type="text"
                      value={endInputText}
                      onChange={(e) => handleEndInputChange(e.target.value)}
                      onBlur={commitEndInput}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEndInput();
                      }}
                      placeholder="00:00.000"
                      className={`h-9 w-full rounded-lg border bg-studio-raised px-3 font-mono text-sm tabular-nums text-studio-text transition-colors duration-150 ease-studio focus:outline-none ${
                        endInputError
                          ? 'border-studio-negative'
                          : 'border-studio-border focus:border-studio-borderStrong'
                      }`}
                    />

                    <div className="grid grid-cols-4 gap-1.5">
                      {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                        <button
                          key={delta}
                          type="button"
                          onClick={() => nudgeTime('end', delta)}
                          className="h-6 rounded-md border border-studio-border bg-studio-well font-mono text-[11px] tabular-nums text-studio-secondary transition-colors duration-150 ease-studio hover:bg-studio-raised hover:text-studio-text active:scale-[0.97]"
                        >
                          {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                {/* Chop Export Settings Panel */}
                <section className="space-y-3 rounded-xl border border-studio-border bg-studio-panel p-4">
                  <h2 className="text-xs font-medium text-studio-text">Clip export</h2>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label htmlFor="outputFormatSelect" className="block text-xs text-studio-secondary">
                        Format
                      </label>
                      <div className="relative">
                        <select
                          id="outputFormatSelect"
                          value={outputFormat}
                          onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                          className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
                        >
                          {FORMAT_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value} className="bg-studio-panel text-studio-text">
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                          strokeWidth={1.5}
                        />
                      </div>
                    </div>

                    {outputFormat === 'MP3' ? (
                      <div className="space-y-1">
                        <label htmlFor="chopBitrateSelect" className="block text-xs text-studio-secondary">
                          Bitrate
                        </label>
                        <div className="relative">
                          <select
                            id="chopBitrateSelect"
                            value={audioBitrate}
                            onChange={(e) => setAudioBitrate(e.target.value as AudioBitrate)}
                            className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
                          >
                            {AUDIO_BITRATES.map((b) => (
                              <option key={b.value} value={b.value} className="bg-studio-panel text-studio-text">
                                {b.label}
                              </option>
                            ))}
                          </select>
                          <ChevronDown
                            className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                            strokeWidth={1.5}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <label htmlFor="videoQualitySelect" className="block text-xs text-studio-secondary">
                          Resolution
                        </label>
                        <div className="relative">
                          <select
                            id="videoQualitySelect"
                            value={resolution}
                            disabled={isAudioFormat}
                            onChange={(e) => setResolution(e.target.value as VideoResolution)}
                            className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {STANDARD_RESOLUTIONS.map((resKey) => {
                              const detected = mode === 'local' || availableResolutions.includes(resKey);
                              return (
                                <option key={resKey} value={resKey} className="bg-studio-panel text-studio-text">
                                  {RESOLUTION_LABELS[resKey]}
                                  {!detected ? ' · Nearest' : ''}
                                </option>
                              );
                            })}
                          </select>
                          <ChevronDown
                            className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                            strokeWidth={1.5}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Primary Action */}
                  <div className="pt-0.5">
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => handleExport('chop')}
                      className="flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-studio-ctaBg px-4 text-sm font-medium text-studio-ctaText transition-[transform,background-color] duration-150 ease-studio hover:bg-studio-ctaHover active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {isProcessing ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} />
                          <span className="font-mono tabular-nums">Rendering {progressPercent}%</span>
                        </>
                      ) : (
                        <>
                          <span>
                            {outputFormat === 'MP3'
                              ? `Create MP3 · ${audioBitrate}`
                              : isAudioFormat
                                ? `Create ${outputFormat} clip`
                                : `Create ${outputFormat} · ${resolution}`}
                          </span>
                          <ArrowRight className="h-4 w-4" strokeWidth={1.5} />
                        </>
                      )}
                    </button>
                  </div>
                </section>
              </>
            ) : (
              <>
                {/* Full Video Download Card (max 1080p, lossless -c copy MP4 muxing) */}
                <section className="studio-panel-enter space-y-3 rounded-xl border border-studio-border bg-studio-panel p-4">
                  <div className="flex items-center justify-between">
                    <h2 className="flex items-center gap-2 text-xs font-medium text-studio-text">
                      <Film className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                      <span>Full video download</span>
                    </h2>
                    <span className="font-mono text-[11px] tabular-nums text-studio-muted">
                      Max 1080p
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label htmlFor="fullVideoResSelect" className="block text-xs text-studio-secondary">
                        Resolution
                      </label>
                      <div className="relative">
                        <select
                          id="fullVideoResSelect"
                          value={resolution}
                          onChange={(e) => setResolution(e.target.value as VideoResolution)}
                          className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
                        >
                          {STANDARD_RESOLUTIONS.map((resKey) => {
                            const detected = mode === 'local' || availableResolutions.includes(resKey);
                            return (
                              <option key={resKey} value={resKey} className="bg-studio-panel text-studio-text">
                                {RESOLUTION_LABELS[resKey]}
                                {!detected ? ' · Nearest' : ''}
                              </option>
                            );
                          })}
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                          strokeWidth={1.5}
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="fullVideoFmtSelect" className="block text-xs text-studio-secondary">
                        Container
                      </label>
                      <div className="relative">
                        <select
                          id="fullVideoFmtSelect"
                          value={fullVideoFormat}
                          onChange={(e) => setFullVideoFormat(e.target.value as 'MP4' | 'WEBM')}
                          className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
                        >
                          <option value="MP4" className="bg-studio-panel text-studio-text">
                            MP4 · Fast lossless
                          </option>
                          <option value="WEBM" className="bg-studio-panel text-studio-text">
                            WebM · VP9
                          </option>
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                          strokeWidth={1.5}
                        />
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => handleExport('full-video')}
                    className="flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-studio-ctaBg px-4 text-sm font-medium text-studio-ctaText transition-[transform,background-color] duration-150 ease-studio hover:bg-studio-ctaHover active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isProcessing ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} />
                        <span className="font-mono tabular-nums">Processing {progressPercent}%</span>
                      </>
                    ) : (
                      <>
                        <Download className="h-4 w-4" strokeWidth={1.5} />
                        <span>Download {fullVideoFormat} · {resolution}</span>
                      </>
                    )}
                  </button>
                </section>

                {/* Full Audio Download Card (MP3 128/256/320 kbps or WAV) */}
                <section className="studio-panel-enter space-y-3 rounded-xl border border-studio-border bg-studio-panel p-4">
                  <div className="flex items-center justify-between">
                    <h2 className="flex items-center gap-2 text-xs font-medium text-studio-text">
                      <Music className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                      <span>Full audio download</span>
                    </h2>
                    <span className="font-mono text-[11px] tabular-nums text-studio-muted">
                      {formatTimeMs(duration)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label htmlFor="fullAudioFmtSelect" className="block text-xs text-studio-secondary">
                        Format
                      </label>
                      <div className="relative">
                        <select
                          id="fullAudioFmtSelect"
                          value={fullAudioFormat}
                          onChange={(e) => setFullAudioFormat(e.target.value as 'MP3' | 'WAV')}
                          className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none"
                        >
                          <option value="MP3" className="bg-studio-panel text-studio-text">
                            MP3 · Audio
                          </option>
                          <option value="WAV" className="bg-studio-panel text-studio-text">
                            WAV · Lossless
                          </option>
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                          strokeWidth={1.5}
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="fullAudioBitrateSelect" className="block text-xs text-studio-secondary">
                        Bitrate
                      </label>
                      <div className="relative">
                        <select
                          id="fullAudioBitrateSelect"
                          value={audioBitrate}
                          disabled={fullAudioFormat === 'WAV'}
                          onChange={(e) => setAudioBitrate(e.target.value as AudioBitrate)}
                          className="h-9 w-full cursor-pointer appearance-none rounded-lg border border-studio-border bg-studio-raised pl-2.5 pr-7 text-xs text-studio-text transition-colors duration-150 ease-studio focus:border-studio-borderStrong focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {AUDIO_BITRATES.map((b) => (
                            <option key={b.value} value={b.value} className="bg-studio-panel text-studio-text">
                              {b.label}
                            </option>
                          ))}
                        </select>
                        <ChevronDown
                          className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                          strokeWidth={1.5}
                        />
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => handleExport('full-audio')}
                    className="flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-studio-borderStrong bg-studio-raised px-4 text-sm font-medium text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-[transform,background-color] duration-150 ease-studio hover:bg-studio-raisedHover active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Download className="h-4 w-4 text-studio-secondary" strokeWidth={1.5} />
                    <span>
                      {fullAudioFormat === 'MP3'
                        ? `Download MP3 · ${audioBitrate}`
                        : 'Download WAV · Lossless'}
                    </span>
                  </button>
                </section>
              </>
            )}

            {/* Progress & Export Result Panel */}
            {(isProcessing || exportResult) && (
              <section className="studio-panel-enter space-y-3 rounded-xl border border-studio-border bg-studio-panel p-4">
                {isProcessing && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-studio-secondary">{progressStage}</span>
                      <span className="font-mono tabular-nums text-studio-text">
                        {progressPercent}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-studio-well">
                      <div
                        className="h-full bg-studio-accent transition-transform duration-150 ease-studio"
                        style={{
                          transform: `scaleX(${Math.max(0.02, progressPercent / 100)})`,
                          transformOrigin: 'left',
                        }}
                      />
                    </div>
                  </div>
                )}

                {exportResult && !isProcessing && (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span
                          className={
                            exportResult.isFallbackOnly
                              ? 'font-medium text-studio-warning'
                              : 'font-medium text-studio-positive'
                          }
                        >
                          {exportResult.isFallbackOnly ? 'CLI fallback ready' : 'Clip ready'}
                        </span>
                        <span className="font-mono tabular-nums text-studio-muted">
                          {exportResult.metaTag}
                        </span>
                      </div>
                      <p className="truncate font-mono text-xs text-studio-text">
                        {exportResult.filename}
                      </p>
                      <p className="text-xs leading-5 text-studio-secondary">{exportResult.subNote}</p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {exportResult.blobUrl && (
                        <button
                          type="button"
                          onClick={() => triggerDownload(exportResult.blobUrl!, exportResult.filename)}
                          className="flex h-9 flex-1 items-center justify-center gap-2 rounded-lg bg-studio-ctaBg px-3 text-xs font-medium text-studio-ctaText transition-colors duration-150 ease-studio hover:bg-studio-ctaHover active:scale-[0.98]"
                        >
                          <Download className="h-4 w-4" strokeWidth={1.5} />
                          <span>Download clip</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          copyToClipboard(
                            buildFfmpegCliCommand(startTime, endTime, outputFormat, resolution, audioBitrate),
                            'ffmpeg-cmd',
                            'Copied FFmpeg command'
                          )
                        }
                        className="flex h-9 items-center justify-center gap-2 rounded-lg border border-studio-border bg-studio-raised px-3 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-studio-raisedHover"
                      >
                        {copiedId === 'ffmpeg-cmd' ? (
                          <Check className="h-4 w-4 text-studio-positive" strokeWidth={1.5} />
                        ) : (
                          <Copy className="h-4 w-4 text-studio-secondary" strokeWidth={1.5} />
                        )}
                        <span>Copy FFmpeg</span>
                      </button>
                    </div>

                    {exportResult.ytDlpCommand && (
                      <div className="space-y-2 rounded-lg border border-studio-border bg-studio-well p-3">
                        <div className="flex items-center justify-between text-xs text-studio-secondary">
                          <span className="flex items-center gap-2">
                            <Terminal className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                            <span>yt-dlp command</span>
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              copyToClipboard(
                                exportResult.ytDlpCommand!,
                                'ytdlp-cmd',
                                'Copied yt-dlp command'
                              )
                            }
                            className="flex items-center gap-1 text-xs font-medium text-studio-text hover:text-white"
                          >
                            {copiedId === 'ytdlp-cmd' ? (
                              <Check className="h-3.5 w-3.5 text-studio-positive" strokeWidth={1.5} />
                            ) : (
                              <Copy className="h-3.5 w-3.5 text-studio-secondary" strokeWidth={1.5} />
                            )}
                            <span>{copiedId === 'ytdlp-cmd' ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-studio-secondary">
                          {exportResult.ytDlpCommand}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </aside>
        </div>
      </main>

      {/* Quiet Toast Stack (Emil @starting-style entrance, click to dismiss) */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => {
          const borderTone =
            t.type === 'success'
              ? 'border-studio-positive/40'
              : t.type === 'error'
                ? 'border-studio-negative/40'
                : 'border-studio-borderStrong';
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setToasts((prev) => prev.filter((item) => item.id !== t.id))}
              className={`studio-toast pointer-events-auto max-w-sm rounded-lg border bg-studio-panel px-4 py-2.5 text-left text-xs font-medium text-studio-text shadow-lg active:scale-[0.98] ${borderTone}`}
            >
              {t.message}
            </button>
          );
        })}
      </div>
    </div>
  );
}
