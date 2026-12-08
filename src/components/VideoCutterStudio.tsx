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
  Image as ImageIcon,
  Loader2,
  Music,
  Play,
  Scissors,
  Sparkles,
  Square,
  Terminal,
  Upload,
  Youtube,
  ZoomIn,
} from 'lucide-react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import {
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

// Minimal ambient typings for the official YouTube IFrame Player API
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
  thumbnailUrl: string;
  fallbackThumbnailUrl?: string;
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

const DEFAULT_VIDEO_ID = 'aqz-KE-bpKQ';
const DEFAULT_VIDEO_URL = `https://www.youtube.com/watch?v=${DEFAULT_VIDEO_ID}`;

const RESOLUTION_LABELS: Record<VideoResolution, string> = {
  '2160p': '2160p (4K Ultra HD)',
  '1440p': '1440p (2K QHD)',
  '1080p': '1080p (Full HD)',
  '720p': '720p (HD)',
  '480p': '480p (SD)',
  '360p': '360p (Data Saver)',
};

const FORMAT_OPTIONS: { value: OutputFormat; label: string; mime: string; ext: string }[] = [
  { value: 'MP4', label: 'MP4 (H.264 / AAC)', mime: 'video/mp4', ext: 'mp4' },
  { value: 'WEBM', label: 'WebM (VP9 / Opus)', mime: 'video/webm', ext: 'webm' },
  { value: 'MP3', label: 'MP3 (320kbps Audio)', mime: 'audio/mpeg', ext: 'mp3' },
  { value: 'WAV', label: 'WAV (Lossless Audio)', mime: 'audio/wav', ext: 'wav' },
  { value: 'GIF', label: 'GIF (Animated Loop)', mime: 'image/gif', ext: 'gif' },
];

async function fetchStreamWithProgress(
  url: string,
  onProgress: (ratio: number) => void
): Promise<Uint8Array> {
  const response = await fetch(url);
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
        // Indeterminate smooth ramp up to 0.9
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
  const [zoom, setZoom] = useState<number>(1.0);
  const [isPreviewLooping, setIsPreviewLooping] = useState<boolean>(false);
  const [draggingHandle, setDraggingHandle] = useState<'start' | 'end' | null>(null);

  // Export & FFmpeg state
  const [outputFormat, setOutputFormat] = useState<OutputFormat>('MP4');
  const [resolution, setResolution] = useState<VideoResolution>('1080p');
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
  const liveClockRef = useRef<HTMLSpanElement | null>(null);
  const ffmpegRef = useRef<FFmpeg | null>(null);
  const ffmpegLoadedRef = useRef<boolean>(false);

  const stateRef = useRef({
    mode,
    duration,
    startTime,
    endTime,
    currentTime: 10.0,
    isPreviewLooping,
  });

  useEffect(() => {
    stateRef.current.mode = mode;
    stateRef.current.duration = duration;
    stateRef.current.startTime = startTime;
    stateRef.current.endTime = endTime;
    stateRef.current.isPreviewLooping = isPreviewLooping;
  }, [mode, duration, startTime, endTime, isPreviewLooping]);

  // Toast helper
  const showToast = useCallback((message: string, type: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-3), { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  // Capture browser origin & SharedArrayBuffer capability after mount (prevents SSR hydration mismatch)
  useEffect(() => {
    setOrigin(window.location.origin);
    setIsMultiThreadWasm(
      typeof SharedArrayBuffer !== 'undefined' && Boolean(window.crossOriginIsolated)
    );
  }, []);

  // Cleanup blob URLs on unmount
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

  // Helper: read current playback time from active player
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

  // Helper: seek active player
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
      const pct = Math.max(0, Math.min(100, (clamped / Math.max(0.1, stateRef.current.duration)) * 100));
      playheadNeedleRef.current.style.left = `${pct}%`;
    }
  }, []);

  // Stop A -> B loop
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

  // Fetch metadata from Next.js API route
  const fetchYouTubeMetadata = useCallback(
    async (inputUrlOrId: string, silent = false) => {
      const extracted = extractYouTubeId(inputUrlOrId);
      if (!extracted) {
        if (!silent) showToast('Enter a valid YouTube URL or 11-character Video ID.', 'error');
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
              'YouTube stream proxy unavailable. YouTube IFrame preview still works; use yt-dlp or upload a local file.'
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
        }

        if (data.warning || !data.streamAvailable) {
          setStreamWarning(
            data.warning ||
              'Direct stream extraction is rate-limited on this IP. IFrame preview is active; one-click yt-dlp & local file upload are ready.'
          );
        }

        return data;
      } catch {
        setStreamWarning(
          'Could not reach /api/youtube/info. IFrame preview remains active; local upload works fully offline.'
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
              `YouTube Player reported Error ${event.data}. This video may disallow embedding; try another link or upload a local file.`,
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

    // Load initial metadata for default video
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
        const dur = Math.max(0.1, stateRef.current.duration);
        const pct = Math.max(0, Math.min(100, (now / dur) * 100));
        playheadNeedleRef.current.style.left = `${pct}%`;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [getActivePlayerTime, seekPlayer]);

  // Load YouTube URL submit handler
  const handleLoadYouTube = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = extractYouTubeId(urlInput);
    if (!id) {
      showToast('Invalid YouTube URL. Supports watch?v=, youtu.be/, shorts/, or 11-char ID.', 'error');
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
      showToast(`Loaded "${meta.title}"`, 'success');
    } else {
      showToast(`Loaded YouTube ID ${id} in IFrame Player`, 'info');
    }
  };

  // Upload Local Video handler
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
    setVideoAuthor(`Local File • ${(file.size / (1024 * 1024)).toFixed(1)} MB`);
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
    seekPlayer(0);
    showToast(`Loaded local video (${formatTimeMs(d)})`, 'success');
  };

  // Toggle Preview Selected (A -> B Loop)
  const togglePreviewLoop = () => {
    if (isPreviewLooping) {
      stopPreviewLoop();
      return;
    }

    if (mode === 'local' && (!localVideoRef.current || !localBlobUrl)) {
      showToast('Upload a local video or load a YouTube link first.', 'error');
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

  // Timeline coordinate -> time helper
  const getTimeFromClientX = useCallback((clientX: number): number => {
    const track = timelineTrackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return Number((ratio * stateRef.current.duration).toFixed(3));
  }, []);

  // Pointer drag listeners for Point A and Point B handles
  useEffect(() => {
    if (!draggingHandle) return;

    const handlePointerMove = (e: PointerEvent) => {
      const t = getTimeFromClientX(e.clientX);
      if (draggingHandle === 'start') {
        const next = Math.max(0, Math.min(t, stateRef.current.endTime - 0.01));
        setStartTime(next);
        setStartInputText(formatTimeMs(next));
        setStartInputError(false);
        seekPlayer(next);
      } else {
        const next = Math.min(stateRef.current.duration, Math.max(t, stateRef.current.startTime + 0.01));
        setEndTime(next);
        setEndInputText(formatTimeMs(next));
        setEndInputError(false);
        seekPlayer(next);
      }
    };

    const handlePointerUp = () => {
      setDraggingHandle(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [draggingHandle, getTimeFromClientX, seekPlayer]);

  // Click anywhere on timeline track to seek
  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (draggingHandle) return;
    const targetTime = getTimeFromClientX(e.clientX);
    seekPlayer(targetTime);
  };

  // Zoom slider with auto-centering around midpoint of A and B
  const handleZoomChange = (nextZoom: number) => {
    setZoom(nextZoom);
    window.requestAnimationFrame(() => {
      const scrollEl = timelineScrollRef.current;
      const trackEl = timelineTrackRef.current;
      if (!scrollEl || !trackEl) return;
      const midRatio = ((startTime + endTime) / 2) / Math.max(0.1, duration);
      const trackWidth = trackEl.offsetWidth;
      const viewportWidth = scrollEl.offsetWidth;
      scrollEl.scrollLeft = Math.max(0, midRatio * trackWidth - viewportWidth / 2);
    });
  };

  // Millisecond fine-nudge helper
  const nudgeTime = (which: 'start' | 'end', deltaSeconds: number) => {
    if (which === 'start') {
      const next = Number(
        Math.max(0, Math.min(startTime + deltaSeconds, endTime - 0.005)).toFixed(3)
      );
      setStartTime(next);
      setStartInputText(formatTimeMs(next));
      setStartInputError(false);
      seekPlayer(next);
    } else {
      const next = Number(
        Math.min(duration, Math.max(endTime + deltaSeconds, startTime + 0.005)).toFixed(3)
      );
      setEndTime(next);
      setEndInputText(formatTimeMs(next));
      setEndInputError(false);
      seekPlayer(next);
    }
  };

  // Set Current Playhead to A or B
  const handleSetCurrent = (which: 'start' | 'end') => {
    const now = Number(getActivePlayerTime().toFixed(3));
    if (which === 'start') {
      const next = Math.max(0, Math.min(now, endTime - 0.01));
      setStartTime(next);
      setStartInputText(formatTimeMs(next));
      setStartInputError(false);
      showToast(`Point A set to ${formatTimeMs(next)}`, 'info');
    } else {
      const next = Math.min(duration, Math.max(now, startTime + 0.01));
      setEndTime(next);
      setEndInputText(formatTimeMs(next));
      setEndInputError(false);
      showToast(`Point B set to ${formatTimeMs(next)}`, 'info');
    }
  };

  // Manual MM:SS.mmm input validation
  const handleStartInputChange = (val: string) => {
    setStartInputText(val);
    const parsed = parseTimeMs(val);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed < endTime) {
      setStartInputError(false);
      setStartTime(parsed);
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
      seekPlayer(parsed);
    } else {
      setStartInputText(formatTimeMs(startTime));
      setStartInputError(false);
      showToast('Start Time must be valid MM:SS.mmm and less than End Time.', 'error');
    }
  };

  const commitEndInput = () => {
    const parsed = parseTimeMs(endInputText);
    if (!Number.isNaN(parsed) && parsed > startTime && parsed <= duration) {
      setEndTime(parsed);
      setEndInputText(formatTimeMs(parsed));
      setEndInputError(false);
      seekPlayer(parsed);
    } else {
      setEndInputText(formatTimeMs(endTime));
      setEndInputError(false);
      showToast('End Time must be valid MM:SS.mmm within video duration.', 'error');
    }
  };

  // Trigger browser download
  const triggerDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  // Download Thumbnail (YouTube maxresdefault proxy OR exact current local frame PNG)
  const handleDownloadThumbnail = async () => {
    if (mode === 'youtube') {
      const thumbProxyUrl = `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=thumbnail`;
      triggerDownload(thumbProxyUrl, `yt_${videoId}_maxresdefault.jpg`);
      showToast('Downloading HD YouTube thumbnail...', 'success');
      return;
    }

    const vid = localVideoRef.current;
    if (!vid || !vid.videoWidth) {
      showToast('Load a local video first to capture a frame.', 'error');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = vid.videoWidth;
    canvas.height = vid.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);

    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const stamp = formatTimeMs(getActivePlayerTime()).replace(/[:.]/g, '-');
      triggerDownload(url, `${sanitizeFilename(videoTitle)}_frame_${stamp}.png`);
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Captured & downloaded exact frame PNG!', 'success');
    }, 'image/png');
  };

  // Copy text helper
  const copyToClipboard = async (text: string, labelId: string, toastMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(labelId);
      showToast(toastMsg, 'success');
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      showToast('Clipboard access denied by browser.', 'error');
    }
  };

  // Lazy-load FFmpeg.wasm (multi-threaded when SharedArrayBuffer is available, single-threaded fallback otherwise)
  const ensureFfmpegLoaded = async (): Promise<FFmpeg> => {
    if (ffmpegRef.current && ffmpegLoadedRef.current) {
      return ffmpegRef.current;
    }

    setProgressStage('Initializing FFmpeg.wasm engine...');
    setProgressPercent(8);

    const [{ FFmpeg: FFmpegClass }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ]);

    const ffmpeg = new FFmpegClass();
    ffmpeg.on('progress', ({ progress }) => {
      const clamped = Math.max(0, Math.min(1, progress));
      // Reserve 45%..98% of bar for FFmpeg transcoding
      setProgressPercent(Math.round(45 + clamped * 53));
    });

    const canUseMT = typeof SharedArrayBuffer !== 'undefined' && window.crossOriginIsolated;

    if (canUseMT) {
      try {
        const baseMT = 'https://unpkg.com/@ffmpeg/core-mt@0.12.6/dist/umd';
        await ffmpeg.load({
          coreURL: await toBlobURL(`${baseMT}/ffmpeg-core.js`, 'text/javascript'),
          wasmURL: await toBlobURL(`${baseMT}/ffmpeg-core.wasm`, 'application/wasm'),
          workerURL: await toBlobURL(`${baseMT}/ffmpeg-core.worker.js`, 'text/javascript'),
        });
        ffmpegRef.current = ffmpeg;
        ffmpegLoadedRef.current = true;
        return ffmpeg;
      } catch {
        // Fall through to single-threaded core
      }
    }

    const baseST = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd';
    await ffmpeg.load({
      coreURL: await toBlobURL(`${baseST}/ffmpeg-core.js`, 'text/javascript'),
      wasmURL: await toBlobURL(`${baseST}/ffmpeg-core.wasm`, 'application/wasm'),
    });

    ffmpegRef.current = ffmpeg;
    ffmpegLoadedRef.current = true;
    return ffmpeg;
  };

  // Main Create Clip workflow (real FFmpeg.wasm millisecond cutting & auto-download)
  const handleCreateClip = async () => {
    if (isProcessing) return;
    stopPreviewLoop();

    if (endTime <= startTime) {
      showToast('End Time (B) must be greater than Start Time (A).', 'error');
      return;
    }

    const formatMeta = FORMAT_OPTIONS.find((f) => f.value === outputFormat) || FORMAT_OPTIONS[0];
    const startSecStr = startTime.toFixed(3);
    const endSecStr = endTime.toFixed(3);
    const startLabel = formatTimeMs(startTime);
    const endLabel = formatTimeMs(endTime);
    const clipDurationLabel = formatTimeMs(endTime - startTime);
    const safeStart = startLabel.replace(/[:.]/g, '-');
    const safeEnd = endLabel.replace(/[:.]/g, '-');
    const baseName = sanitizeFilename(mode === 'local' ? videoTitle : `yt_${videoId}`);
    const isAudioOnly = outputFormat === 'MP3' || outputFormat === 'WAV';
    const outputFilename = isAudioOnly
      ? `${baseName}_${safeStart}_to_${safeEnd}.${formatMeta.ext}`
      : `${baseName}_${safeStart}_to_${safeEnd}_${resolution}.${formatMeta.ext}`;

    setIsProcessing(true);
    setProgressPercent(4);
    setProgressStage('Preparing millisecond trim pipeline...');

    const cleanupFiles: string[] = [];

    try {
      const ffmpeg = await ensureFfmpegLoaded();
      const { fetchFile } = await import('@ffmpeg/util');

      let videoInputName = '';
      let audioInputName = '';

      if (mode === 'local') {
        if (!localFile) {
          throw new Error('No local video file loaded.');
        }
        setProgressStage('Loading local video into WebAssembly memory...');
        setProgressPercent(25);
        const ext = localFile.name.split('.').pop()?.toLowerCase() || 'mp4';
        videoInputName = `input_local.${ext}`;
        await ffmpeg.writeFile(videoInputName, await fetchFile(localFile));
        cleanupFiles.push(videoInputName);
        setProgressPercent(42);
      } else {
        // YouTube mode: proxy chunked stream(s) from /api/youtube/stream
        if (isAudioOnly) {
          setProgressStage('Streaming YouTube audio track via proxy...');
          const audioBytes = await fetchStreamWithProgress(
            `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=audio&start=${startSecStr}&end=${endSecStr}`,
            (r) => setProgressPercent(Math.round(12 + r * 30))
          );
          videoInputName = 'yt_audio_in.m4a';
          await ffmpeg.writeFile(videoInputName, audioBytes);
          cleanupFiles.push(videoInputName);
        } else {
          const useMuxed = muxedResolutions.includes(resolution);
          if (useMuxed || outputFormat === 'GIF') {
            const streamType = outputFormat === 'GIF' ? 'video' : 'muxed';
            setProgressStage(`Streaming ${resolution} YouTube video via proxy...`);
            const vBytes = await fetchStreamWithProgress(
              `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=${streamType}&quality=${resolution}&start=${startSecStr}&end=${endSecStr}`,
              (r) => setProgressPercent(Math.round(12 + r * 30))
            );
            videoInputName = 'yt_video_in.mp4';
            await ffmpeg.writeFile(videoInputName, vBytes);
            cleanupFiles.push(videoInputName);
          } else {
            // Adaptive DASH (1080p / 1440p / 2160p): fetch video & audio tracks in parallel
            setProgressStage(`Streaming adaptive ${resolution} video + audio tracks...`);
            let vProg = 0;
            let aProg = 0;
            const updateCombined = () => {
              setProgressPercent(Math.round(12 + ((vProg + aProg) / 2) * 30));
            };

            const [vBytes, aBytes] = await Promise.all([
              fetchStreamWithProgress(
                `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=video&quality=${resolution}&start=${startSecStr}&end=${endSecStr}`,
                (r) => {
                  vProg = r;
                  updateCombined();
                }
              ),
              fetchStreamWithProgress(
                `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=audio&start=${startSecStr}&end=${endSecStr}`,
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
      }

      // Build millisecond-accurate FFmpeg arguments (-ss & -to with decimal ms)
      const targetH = HEIGHT_MAP[resolution] || 1080;
      const outName = `output_clip.${formatMeta.ext}`;
      cleanupFiles.push(outName);

      const inputArgs: string[] = audioInputName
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
        : ['-ss', startSecStr, '-to', endSecStr, '-i', videoInputName];

      let encodeArgs: string[] = [];
      if (outputFormat === 'MP3') {
        encodeArgs = ['-vn', '-c:a', 'libmp3lame', '-b:a', '320k', outName];
      } else if (outputFormat === 'WAV') {
        encodeArgs = ['-vn', '-c:a', 'pcm_s16le', outName];
      } else if (outputFormat === 'GIF') {
        const gifH = Math.min(480, targetH);
        encodeArgs = [
          '-vf',
          `fps=15,scale=-2:'min(${gifH},ih)':flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
          '-loop',
          '0',
          outName,
        ];
      } else if (outputFormat === 'WEBM') {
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

      setProgressStage(`Encoding ${outputFormat} (${startLabel} → ${endLabel}) via FFmpeg.wasm...`);
      setProgressPercent(46);

      const exitCode = await ffmpeg.exec([...inputArgs, ...encodeArgs]);
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with status code ${exitCode}.`);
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
            ? `${outputFormat} • ${clipDurationLabel} • ${(blob.size / (1024 * 1024)).toFixed(2)} MB`
            : `${resolution} • ${outputFormat} • ${clipDurationLabel} • ${(blob.size / (1024 * 1024)).toFixed(2)} MB`,
          subNote: `Frame-accurate millisecond cut (${startLabel} → ${endLabel}) rendered in-browser via FFmpeg.wasm.`,
          ytDlpCommand:
            mode === 'youtube'
              ? buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime)
              : undefined,
          isFallbackOnly: false,
        };
      });

      setProgressPercent(100);
      setProgressStage('Clip ready! Download started automatically.');
      triggerDownload(nextBlobUrl, outputFilename);
      showToast(`Downloaded ${outputFilename}`, 'success');
    } catch (err: unknown) {
      const errorObj = err as Error & { rateLimited?: boolean; ytDlpCommand?: string };
      const message = errorObj?.message || 'Failed to render clip.';

      if (mode === 'youtube') {
        const ytDlpCmd =
          errorObj.ytDlpCommand ||
          buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime);

        setStreamWarning(message);
        setExportResult((prev) => {
          if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
          return {
            filename: outputFilename,
            blobUrl: null,
            metaTag: `${isAudioOnly ? outputFormat : `${resolution} • ${outputFormat}`} • ${clipDurationLabel}`,
            subNote:
              'YouTube blocked or rate-limited server stream proxying. Run the one-click yt-dlp command below or upload a local video file for instant browser cutting.',
            ytDlpCommand: ytDlpCmd,
            isFallbackOnly: true,
          };
        });
        showToast('YouTube stream blocked on this IP — one-click yt-dlp fallback ready.', 'error');
      } else {
        showToast(`FFmpeg Error: ${message}`, 'error');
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

  // Derived timeline geometry
  const safeDuration = Math.max(0.1, duration);
  const startPct = Math.max(0, Math.min(100, (startTime / safeDuration) * 100));
  const endPct = Math.max(startPct, Math.min(100, (endTime / safeDuration) * 100));
  const clipDuration = Math.max(0, endTime - startTime);
  const tickCount = Math.min(80, Math.max(16, Math.round(20 * zoom)));
  const isAudioFormat = outputFormat === 'MP3' || outputFormat === 'WAV';

  const embedSrc = origin
    ? `https://www.youtube-nocookie.com/embed/${videoId}?enablejsapi=1&origin=${encodeURIComponent(
        origin
      )}&rel=0&modestbranding=1&playsinline=1`
    : '';

  return (
    <div className="min-h-screen text-white selection:bg-brand-pink selection:text-white">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 w-full border-b border-white/10 bg-[#131e4a]/80 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          {/* Brand Logo */}
          <div className="flex shrink-0 items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-tr from-brand-purple via-brand-pink to-orange-400 shadow-lg shadow-brand-pink/30">
              <Scissors className="h-5 w-5 text-white" strokeWidth={2.5} />
            </div>
            <div className="flex items-center">
              <span className="bg-gradient-to-r from-white via-blue-100 to-pink-200 bg-clip-text text-xl font-extrabold tracking-tight text-transparent">
                ClipForge
              </span>
              <span className="ml-2 hidden rounded-full border border-brand-pink/40 bg-brand-pink/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-pink-300 sm:inline-block">
                MS Precision
              </span>
            </div>
          </div>

          {/* Quick Format Presets & Local Upload */}
          <div className="flex items-center gap-2 sm:gap-4">
            <div className="hidden items-center gap-4 text-xs font-medium text-blue-200/80 md:flex">
              <button
                type="button"
                onClick={() => {
                  setOutputFormat('MP3');
                  showToast('Preset: YouTube → MP3 (320kbps)', 'info');
                }}
                className={`flex items-center gap-1.5 transition hover:text-white ${
                  outputFormat === 'MP3' ? 'font-semibold text-white' : ''
                }`}
              >
                <Music className="h-3.5 w-3.5 text-pink-400" />
                <span>YouTube → MP3</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setOutputFormat('GIF');
                  showToast('Preset: YouTube → GIF (Animated)', 'info');
                }}
                className={`flex items-center gap-1.5 transition hover:text-white ${
                  outputFormat === 'GIF' ? 'font-semibold text-white' : ''
                }`}
              >
                <Sparkles className="h-3.5 w-3.5 text-purple-400" />
                <span>YouTube → GIF</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setOutputFormat('MP4');
                  showToast('Preset: YouTube → MP4 (H.264/AAC)', 'info');
                }}
                className={`flex items-center gap-1.5 transition hover:text-white ${
                  outputFormat === 'MP4' ? 'font-semibold text-white' : ''
                }`}
              >
                <Film className="h-3.5 w-3.5 text-blue-400" />
                <span>YouTube → MP4</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-2 rounded-xl border border-white/15 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-white/15 active:scale-95"
            >
              <Upload className="h-4 w-4 text-pink-400" />
              <span>Upload Local Video</span>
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

      {/* Main Studio Container */}
      <main className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {/* YouTube URL Loader Bar */}
        <section className="rounded-2xl border border-white/10 bg-[#1c2d6b]/80 p-3 shadow-xl backdrop-blur-sm sm:p-4">
          <form onSubmit={handleLoadYouTube} className="flex flex-col gap-2.5 sm:flex-row">
            <div className="relative flex-1">
              <div className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center">
                <Youtube className="h-5 w-5 text-red-500" />
              </div>
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="Paste YouTube URL (watch?v=, youtu.be/, shorts/) or 11-char ID..."
                className="w-full rounded-xl border border-white/15 bg-[#121e4a] py-3 pl-11 pr-4 text-sm text-white placeholder-blue-300/50 transition focus:border-brand-pink focus:outline-none focus:ring-2 focus:ring-brand-pink/30"
              />
            </div>
            <button
              type="submit"
              disabled={isLoadingMeta}
              className="flex shrink-0 items-center justify-center gap-2 rounded-xl bg-brand-blueBtn px-6 py-3 text-sm font-semibold text-white shadow-lg shadow-blue-600/30 transition hover:bg-blue-500 active:scale-95 disabled:opacity-60"
            >
              {isLoadingMeta ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading...</span>
                </>
              ) : (
                <>
                  <span>Load Video</span>
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </form>

          {/* Active Track Info & Optional Datacenter Rate-Limit Notice */}
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-blue-200/80">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`shrink-0 rounded-md px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                  mode === 'youtube'
                    ? 'border border-red-400/30 bg-red-500/20 text-red-200'
                    : 'border border-emerald-400/30 bg-emerald-500/20 text-emerald-200'
                }`}
              >
                {mode === 'youtube' ? 'YouTube IFrame' : 'Local File'}
              </span>
              <span className="truncate font-medium text-white">{videoTitle}</span>
              <span className="hidden text-blue-300/60 sm:inline">• {videoAuthor}</span>
            </div>
            <span className="font-mono text-[11px] text-blue-300/70">
              {isMultiThreadWasm ? 'WASM Multi-Thread Ready' : 'WASM Client Engine Ready'}
            </span>
          </div>

          {streamWarning && mode === 'youtube' && (
            <div className="mt-3 flex flex-col gap-2 rounded-xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs text-amber-100 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <span>{streamWarning}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    copyToClipboard(
                      buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime),
                      'warn-ytdlp',
                      'Copied exact millisecond yt-dlp command!'
                    )
                  }
                  className="flex items-center gap-1.5 rounded-lg border border-amber-300/40 bg-amber-400/20 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-400/30"
                >
                  {copiedId === 'warn-ytdlp' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5" />
                  )}
                  <span>Copy yt-dlp</span>
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-lg border border-white/20 bg-white/10 px-2.5 py-1.5 font-semibold text-white transition hover:bg-white/20"
                >
                  Upload Local
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Video Player Stage */}
        <section className="group relative aspect-video overflow-hidden rounded-2xl border border-white/15 bg-black shadow-2xl">
          {/* Official YouTube IFrame Player */}
          <div className={`h-full w-full ${mode === 'youtube' ? 'block' : 'hidden'}`}>
            {embedSrc ? (
              <iframe
                ref={ytIframeRef}
                id="clipforge-yt-player"
                src={embedSrc}
                title="ClipForge YouTube Player"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
                className="h-full w-full border-0"
                {...({ credentialless: '' } as Record<string, string>)}
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-[#0f1738] text-sm text-blue-200/70">
                Initializing YouTube IFrame Player...
              </div>
            )}
          </div>

          {/* Local HTML5 Video Player */}
          <div className={`relative h-full w-full bg-black ${mode === 'local' ? 'block' : 'hidden'}`}>
            <video
              ref={localVideoRef}
              src={localBlobUrl || undefined}
              controls
              playsInline
              onLoadedMetadata={handleLocalVideoMetadata}
              className="h-full w-full object-contain"
            />
          </div>

          {/* 60fps Live Millisecond HUD Overlay */}
          <div className="pointer-events-none absolute right-3 top-3 z-20 flex items-center gap-2">
            {isPreviewLooping && (
              <div className="flex items-center gap-1.5 rounded-lg bg-brand-pink px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-white shadow-lg">
                <span className="h-2 w-2 animate-ping rounded-full bg-white" />
                <span>Looping A → B</span>
              </div>
            )}
            <div className="rounded-lg border border-white/15 bg-black/75 px-3 py-1 font-mono text-xs font-semibold text-emerald-400 shadow-lg backdrop-blur-md sm:text-sm">
              <span ref={liveClockRef}>{formatTimeMs(startTime)}</span>
              <span className="mx-1 text-white/40">/</span>
              <span className="text-white/80">{formatTimeMs(duration)}</span>
            </div>
          </div>
        </section>

        {/* Timeline & Precision Controls Panel */}
        <section className="space-y-5">
          {/* Header Row */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-base font-bold tracking-tight text-white sm:text-lg">
                Select Clip Range
              </h2>
              <span className="rounded-full border border-white/10 bg-[#2b3f87] px-3 py-1 font-mono text-xs font-semibold text-blue-100">
                {formatTimeMs(clipDuration)} selected
              </span>
              <button
                type="button"
                onClick={handleDownloadThumbnail}
                className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-blue-100 transition hover:bg-white/15 hover:text-white active:scale-95"
              >
                <ImageIcon className="h-3.5 w-3.5 text-blue-300" />
                <span>Download Thumbnail</span>
              </button>
            </div>

            <div className="ml-auto flex items-center gap-4">
              {/* Zoom Clip Range Slider (1x to 25x) */}
              <div className="flex items-center gap-2">
                <ZoomIn className="h-3.5 w-3.5 text-blue-300" />
                <span className="whitespace-nowrap text-xs font-medium text-blue-200">
                  Zoom Clip Range
                </span>
                <input
                  type="range"
                  min={1}
                  max={25}
                  step={0.5}
                  value={zoom}
                  onChange={(e) => handleZoomChange(Number.parseFloat(e.target.value))}
                  className="zoom-slider w-24 sm:w-28"
                  title="Zoom timeline (1x–25x) for sub-10ms handle dragging"
                />
                <span className="w-9 font-mono text-[11px] text-blue-300">{zoom.toFixed(1)}x</span>
              </div>

              {/* Preview Selected (A -> B Loop) */}
              <button
                type="button"
                onClick={togglePreviewLoop}
                className={`flex min-w-[88px] flex-col items-center justify-center rounded-xl border px-3.5 py-2.5 text-white shadow-lg transition active:scale-95 ${
                  isPreviewLooping
                    ? 'preview-active-ring border-pink-300/40 bg-brand-pink shadow-brand-pink/30 hover:bg-brand-pinkHover'
                    : 'border-blue-400/30 bg-brand-blueBtn shadow-blue-600/30 hover:bg-blue-500'
                }`}
              >
                {isPreviewLooping ? (
                  <Square className="mb-0.5 h-4 w-4 fill-current" />
                ) : (
                  <Play className="mb-0.5 h-4 w-4 fill-current" />
                )}
                <span className="text-center text-[10px] font-extrabold uppercase leading-tight tracking-wider">
                  {isPreviewLooping ? (
                    <>
                      STOP
                      <br />
                      PREVIEW
                    </>
                  ) : (
                    <>
                      PREVIEW
                      <br />
                      SELECTED
                    </>
                  )}
                </span>
              </button>
            </div>
          </div>

          {/* Interactive Dual-Handle Timeline Track */}
          <div className="space-y-2">
            <div ref={timelineScrollRef} className="timeline-scroll w-full overflow-x-auto pb-1.5">
              <div
                ref={timelineTrackRef}
                onClick={handleTrackClick}
                style={{ width: `${zoom * 100}%` }}
                className="relative h-14 cursor-pointer select-none overflow-visible rounded-2xl border border-white/10 bg-[#273a82]/90"
              >
                {/* Tick Marks */}
                <div className="pointer-events-none absolute inset-0 flex items-center justify-between px-3 opacity-35">
                  {Array.from({ length: tickCount + 1 }).map((_, idx) => (
                    <div
                      key={idx}
                      className={
                        idx % 5 === 0
                          ? 'h-6 w-[1.5px] rounded-full bg-white/60'
                          : 'h-3 w-[1px] rounded-full bg-white/30'
                      }
                    />
                  ))}
                </div>

                {/* Selected Range Highlight Bar */}
                <div
                  className="pointer-events-none absolute bottom-1.5 top-1.5 border-y-2 border-brand-pink/80 bg-gradient-to-r from-brand-purple/50 via-brand-pink/40 to-brand-pink/50"
                  style={{
                    left: `${startPct}%`,
                    width: `${Math.max(0.2, endPct - startPct)}%`,
                  }}
                />

                {/* Live Green Playhead Needle */}
                <div
                  ref={playheadNeedleRef}
                  className="pointer-events-none absolute bottom-0 top-0 z-20 w-0.5 bg-emerald-400 shadow-[0_0_8px_#34d399]"
                  style={{ left: `${startPct}%` }}
                >
                  <div className="-ml-[4px] -mt-1 h-2.5 w-2.5 rounded-full bg-emerald-400" />
                </div>

                {/* Point A Handle (Start) */}
                <div
                  role="slider"
                  tabIndex={0}
                  aria-label="Start Time Handle (Point A)"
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
                  className={`timeline-handle absolute bottom-1 top-1 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-lg border-2 border-white/90 bg-gradient-to-b from-[#a855f7] to-[#7e22ce] shadow-lg ${
                    draggingHandle === 'start' ? 'active' : ''
                  }`}
                >
                  <div className="h-5 w-0.5 rounded-full bg-white/80" />
                </div>

                {/* Point B Handle (End) */}
                <div
                  role="slider"
                  tabIndex={0}
                  aria-label="End Time Handle (Point B)"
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
                  className={`timeline-handle absolute bottom-1 top-1 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-lg border-2 border-white/90 bg-gradient-to-b from-[#f43f5e] to-[#e11d48] shadow-lg ${
                    draggingHandle === 'end' ? 'active' : ''
                  }`}
                >
                  <div className="h-5 w-0.5 rounded-full bg-white/80" />
                </div>
              </div>
            </div>

            {/* Marker Readouts */}
            <div className="flex items-center justify-between px-1 font-mono text-xs">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1.5 font-semibold text-purple-300">
                  <span className="h-2 w-2 rounded-full bg-purple-400" />
                  Point A: {formatTimeMs(startTime)}
                </span>
                <span className="inline-flex items-center gap-1.5 font-semibold text-pink-300">
                  <span className="h-2 w-2 rounded-full bg-pink-500" />
                  Point B: {formatTimeMs(endTime)}
                </span>
              </div>
              <span className="hidden text-[11px] text-blue-300/70 sm:inline">
                Click track to seek • Drag A/B handles or nudge ±10ms / ±100ms
              </span>
            </div>
          </div>

          {/* Start Time & End Time Precision Inputs */}
          <div className="grid grid-cols-1 gap-4 pt-1 md:grid-cols-2 sm:gap-6">
            {/* Point A */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="startTimeInput"
                  className="flex items-center gap-1.5 text-xs font-bold text-white sm:text-sm"
                >
                  <span className="h-2 w-2 rounded-full bg-purple-400" />
                  Start Time (MM:SS.mmm)
                </label>
                <div className="flex items-center gap-1 font-mono text-[11px]">
                  {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() => nudgeTime('start', delta)}
                      className="rounded bg-white/10 px-1.5 py-0.5 text-blue-200 transition hover:bg-white/20"
                    >
                      {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-stretch gap-2.5">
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
                  className={`min-w-0 flex-1 rounded-xl border bg-[#2c3f84] px-4 py-3 font-mono text-sm font-semibold text-white transition focus:outline-none focus:ring-2 sm:text-base ${
                    startInputError
                      ? 'border-rose-400 focus:border-rose-400 focus:ring-rose-400/30'
                      : 'border-white/15 focus:border-purple-400 focus:ring-purple-400/30'
                  }`}
                />
                <button
                  type="button"
                  onClick={() => handleSetCurrent('start')}
                  className="flex shrink-0 items-center gap-2 rounded-xl border border-white/15 bg-[#27397d] px-4 py-3 text-xs font-semibold text-white transition hover:bg-[#324899] active:scale-95 sm:text-sm"
                >
                  <Scissors className="h-4 w-4 text-purple-300" />
                  <span>Set Current</span>
                </button>
              </div>
            </div>

            {/* Point B */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="endTimeInput"
                  className="flex items-center gap-1.5 text-xs font-bold text-white sm:text-sm"
                >
                  <span className="h-2 w-2 rounded-full bg-pink-500" />
                  End Time (MM:SS.mmm)
                </label>
                <div className="flex items-center gap-1 font-mono text-[11px]">
                  {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() => nudgeTime('end', delta)}
                      className="rounded bg-white/10 px-1.5 py-0.5 text-blue-200 transition hover:bg-white/20"
                    >
                      {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-stretch gap-2.5">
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
                  className={`min-w-0 flex-1 rounded-xl border bg-[#2c3f84] px-4 py-3 font-mono text-sm font-semibold text-white transition focus:outline-none focus:ring-2 sm:text-base ${
                    endInputError
                      ? 'border-rose-400 focus:border-rose-400 focus:ring-rose-400/30'
                      : 'border-white/15 focus:border-pink-400 focus:ring-pink-400/30'
                  }`}
                />
                <button
                  type="button"
                  onClick={() => handleSetCurrent('end')}
                  className="flex shrink-0 items-center gap-2 rounded-xl border border-white/15 bg-[#27397d] px-4 py-3 text-xs font-semibold text-white transition hover:bg-[#324899] active:scale-95 sm:text-sm"
                >
                  <Scissors className="h-4 w-4 text-pink-300" />
                  <span>Set Current</span>
                </button>
              </div>
            </div>
          </div>

          {/* Output Format & Resolution Selectors */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 sm:gap-6">
            <div className="space-y-2">
              <label htmlFor="outputFormatSelect" className="block text-xs font-bold text-white sm:text-sm">
                Output Format
              </label>
              <div className="relative">
                <select
                  id="outputFormatSelect"
                  value={outputFormat}
                  onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                  className="w-full cursor-pointer appearance-none rounded-xl border border-white/15 bg-[#2c3f84] px-4 py-3.5 text-sm font-medium text-white transition focus:border-brand-pink focus:outline-none sm:text-base"
                >
                  {FORMAT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value} className="bg-[#162456] text-white">
                      {opt.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-blue-200" />
              </div>
            </div>

            <div className="space-y-2">
              <label htmlFor="videoQualitySelect" className="block text-xs font-bold text-white sm:text-sm">
                Video Quality &amp; Resolution
              </label>
              <div className="relative">
                <select
                  id="videoQualitySelect"
                  value={resolution}
                  disabled={isAudioFormat}
                  onChange={(e) => setResolution(e.target.value as VideoResolution)}
                  className="w-full cursor-pointer appearance-none rounded-xl border border-white/15 bg-[#2c3f84] px-4 py-3.5 text-sm font-medium text-white transition focus:border-brand-pink focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:text-base"
                >
                  {STANDARD_RESOLUTIONS.map((resKey) => {
                    const detected = mode === 'local' || availableResolutions.includes(resKey);
                    return (
                      <option key={resKey} value={resKey} className="bg-[#162456] text-white">
                        {RESOLUTION_LABELS[resKey]}
                        {!detected ? ' (Upscale/Nearest)' : ''}
                      </option>
                    );
                  })}
                </select>
                <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-blue-200" />
              </div>
            </div>
          </div>

          {/* Primary Action Button: Create Clip */}
          <div className="pt-2">
            <button
              type="button"
              disabled={isProcessing}
              onClick={handleCreateClip}
              className="flex w-full items-center justify-center gap-2.5 rounded-2xl bg-brand-pink px-6 py-4 text-base font-bold text-white shadow-xl shadow-brand-pink/30 transition hover:bg-brand-pinkHover active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-70 sm:text-lg"
            >
              {isProcessing ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  <span>Processing Clip ({progressPercent}%)...</span>
                </>
              ) : (
                <>
                  <span>
                    {isAudioFormat
                      ? `Create Audio Clip (${outputFormat})`
                      : `Create Clip (${outputFormat} • ${resolution})`}
                  </span>
                  <ArrowRight className="h-5 w-5" />
                </>
              )}
            </button>
          </div>
        </section>

        {/* Processing Progress & Export Result Card */}
        {(isProcessing || exportResult) && (
          <section className="space-y-4 rounded-2xl border border-emerald-400/30 bg-[#192861] p-5 shadow-2xl sm:p-6">
            {isProcessing && (
              <div className="space-y-2">
                <div className="flex justify-between font-mono text-xs text-blue-200">
                  <span>{progressStage}</span>
                  <span>{progressPercent}%</span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#101a42]">
                  <div
                    className="h-full bg-gradient-to-r from-brand-purple via-brand-pink to-emerald-400 transition-all duration-150"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            )}

            {exportResult && !isProcessing && (
              <>
                <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                          exportResult.isFallbackOnly
                            ? 'border-amber-400/40 bg-amber-500/20 text-amber-200'
                            : 'border-emerald-500/30 bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {exportResult.isFallbackOnly ? 'CLI Fallback Ready' : 'Ready to Download'}
                      </span>
                      <span className="font-mono text-xs text-blue-200">{exportResult.metaTag}</span>
                    </div>
                    <h3 className="truncate text-base font-bold text-white sm:text-lg">
                      {exportResult.filename}
                    </h3>
                    <p className="text-xs text-blue-200/80">{exportResult.subNote}</p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                    {exportResult.blobUrl && (
                      <button
                        type="button"
                        onClick={() => triggerDownload(exportResult.blobUrl!, exportResult.filename)}
                        className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-extrabold text-slate-950 shadow-lg shadow-emerald-500/25 transition hover:bg-emerald-400 active:scale-95"
                      >
                        <Download className="h-4 w-4" />
                        <span>Download Cut File</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        copyToClipboard(
                          buildFfmpegCliCommand(startTime, endTime, outputFormat, resolution),
                          'ffmpeg-cmd',
                          'Copied exact millisecond FFmpeg command!'
                        )
                      }
                      className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-4 py-3 text-xs font-semibold text-white transition hover:bg-white/15 active:scale-95"
                    >
                      {copiedId === 'ffmpeg-cmd' ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span>Copy FFmpeg CMD</span>
                    </button>
                  </div>
                </div>

                {exportResult.ytDlpCommand && (
                  <div className="space-y-1.5 rounded-xl border border-white/10 bg-[#101a42] p-3">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-blue-200/80">
                      <span className="flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5 text-pink-400" />
                        One-Click yt-dlp Millisecond Cut Command
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          copyToClipboard(
                            exportResult.ytDlpCommand!,
                            'ytdlp-cmd',
                            'Copied yt-dlp millisecond command!'
                          )
                        }
                        className="flex items-center gap-1 text-pink-300 hover:text-pink-200"
                      >
                        {copiedId === 'ytdlp-cmd' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>{copiedId === 'ytdlp-cmd' ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-emerald-300">
                      {exportResult.ytDlpCommand}
                    </pre>
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </main>

      {/* Non-blocking Toast Notifications */}
      <div className="pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col gap-2">
        {toasts.map((t) => {
          const tone =
            t.type === 'success'
              ? 'border-emerald-400/50 bg-emerald-900/95 text-emerald-100'
              : t.type === 'error'
              ? 'border-rose-400/50 bg-rose-950/95 text-rose-100'
              : 'border-blue-400/40 bg-[#1e2f70]/95 text-white';
          return (
            <div
              key={t.id}
              className={`pointer-events-auto max-w-sm rounded-xl border px-4 py-3 text-xs font-medium shadow-xl backdrop-blur-md sm:text-sm ${tone}`}
            >
              {t.message}
            </div>
          );
        })}
      </div>
    </div>
  );
}

