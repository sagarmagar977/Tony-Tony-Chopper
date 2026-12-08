'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Image as ImageIcon,
  Link2,
  Loader2,
  Play,
  Scissors,
  Square,
  Terminal,
  Upload,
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
  '2160p': '2160p · 4K',
  '1440p': '1440p · 2K',
  '1080p': '1080p · Full HD',
  '720p': '720p · HD',
  '480p': '480p · SD',
  '360p': '360p · Compact',
};

const FORMAT_OPTIONS: { value: OutputFormat; label: string; mime: string; ext: string }[] = [
  { value: 'MP4', label: 'MP4 · H.264 / AAC', mime: 'video/mp4', ext: 'mp4' },
  { value: 'WEBM', label: 'WebM · VP9 / Opus', mime: 'video/webm', ext: 'webm' },
  { value: 'MP3', label: 'MP3 · 320 kbps audio', mime: 'audio/mpeg', ext: 'mp3' },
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

  const showToast = useCallback((message: string, type: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-3), { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  // Capture browser origin & SharedArrayBuffer capability after mount
  useEffect(() => {
    setOrigin(window.location.origin);
    setIsMultiThreadWasm(
      typeof SharedArrayBuffer !== 'undefined' && Boolean(window.crossOriginIsolated)
    );
  }, []);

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
      const pct = Math.max(
        0,
        Math.min(100, (clamped / Math.max(0.1, stateRef.current.duration)) * 100)
      );
      playheadNeedleRef.current.style.left = `${pct}%`;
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
        const dur = Math.max(0.1, stateRef.current.duration);
        const pct = Math.max(0, Math.min(100, (now / dur) * 100));
        playheadNeedleRef.current.style.left = `${pct}%`;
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
    return Number((ratio * stateRef.current.duration).toFixed(3));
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
        seekPlayer(next);
      } else {
        const next = Math.min(
          stateRef.current.duration,
          Math.max(t, stateRef.current.startTime + 0.01)
        );
        setEndTime(next);
        setEndInputText(formatTimeMs(next));
        setEndInputError(false);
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
  }, [draggingHandle, getTimeFromClientX, seekPlayer]);

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (draggingHandle) return;
    seekPlayer(getTimeFromClientX(e.clientX));
  };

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
      showToast('Start time must be MM:SS.mmm and earlier than end time', 'error');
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

  const handleDownloadThumbnail = async () => {
    if (mode === 'youtube') {
      const thumbProxyUrl = `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=thumbnail`;
      triggerDownload(thumbProxyUrl, `yt_${videoId}_maxresdefault.jpg`);
      showToast('Downloading YouTube thumbnail', 'success');
      return;
    }

    const vid = localVideoRef.current;
    if (!vid || !vid.videoWidth) {
      showToast('Load a local video first to capture a frame', 'error');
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
      showToast('Saved current frame as PNG', 'success');
    }, 'image/png');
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

  const handleCreateClip = async () => {
    if (isProcessing) return;
    stopPreviewLoop();

    if (endTime <= startTime) {
      showToast('End point must be later than start point', 'error');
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
    setProgressStage('Preparing trim pipeline');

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
          setProgressStage(`Streaming ${resolution} video track`);
          const vBytes = await fetchStreamWithProgress(
            `/api/youtube/stream?id=${encodeURIComponent(videoId)}&type=${streamType}&quality=${resolution}&start=${startSecStr}&end=${endSecStr}`,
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

      setProgressStage(`Encoding ${outputFormat} (${startLabel} → ${endLabel})`);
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
            ? `${outputFormat} · ${clipDurationLabel} · ${(blob.size / (1024 * 1024)).toFixed(2)} MB`
            : `${resolution} · ${outputFormat} · ${clipDurationLabel} · ${(blob.size / (1024 * 1024)).toFixed(2)} MB`,
          subNote: `Rendered ${startLabel} to ${endLabel} in browser`,
          ytDlpCommand:
            mode === 'youtube'
              ? buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime)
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
          buildYtDlpCutCommand(videoId, resolution, outputFormat, startTime, endTime);

        setStreamWarning(message);
        setExportResult((prev) => {
          if (prev?.blobUrl) URL.revokeObjectURL(prev.blobUrl);
          return {
            filename: outputFilename,
            blobUrl: null,
            metaTag: `${isAudioOnly ? outputFormat : `${resolution} · ${outputFormat}`} · ${clipDurationLabel}`,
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

  // Derived timeline geometry
  const safeDuration = Math.max(0.1, duration);
  const startPct = Math.max(0, Math.min(100, (startTime / safeDuration) * 100));
  const endPct = Math.max(startPct, Math.min(100, (endTime / safeDuration) * 100));
  const clipDuration = Math.max(0, endTime - startTime);
  const tickCount = Math.min(90, Math.max(20, Math.round(24 * zoom)));
  const isAudioFormat = outputFormat === 'MP3' || outputFormat === 'WAV';

  const embedSrc = origin
    ? `https://www.youtube-nocookie.com/embed/${videoId}?enablejsapi=1&origin=${encodeURIComponent(
        origin
      )}&rel=0&modestbranding=1&playsinline=1`
    : '';

  return (
    <div className="min-h-screen bg-studio-bg text-studio-text selection:bg-studio-accent selection:text-white">
      {/* Top Studio Bar (56px height) */}
      <header className="sticky top-0 z-40 border-b border-[#ededed]/[0.08] bg-studio-well/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-6">
          {/* Flat Product Mark */}
          <div className="flex shrink-0 items-center gap-2">
            <Scissors className="h-4 w-4 text-studio-text" strokeWidth={1.5} />
            <span className="text-base font-semibold tracking-tight text-studio-text">
              ClipForge
            </span>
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
                className="h-9 w-full rounded-lg border border-[#ededed]/[0.08] bg-studio-raised pl-9 pr-3 text-sm text-studio-text placeholder:text-studio-muted transition-colors duration-150 ease-studio focus:border-[#ededed]/25 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={isLoadingMeta}
              className="flex h-9 shrink-0 items-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-4 text-sm font-medium text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-colors duration-150 ease-studio hover:bg-[#2b2b2e] active:scale-[0.98] disabled:opacity-50"
            >
              {isLoadingMeta ? (
                <Loader2 className="h-4 w-4 animate-spin text-studio-secondary" strokeWidth={1.5} />
              ) : (
                <span>Load</span>
              )}
            </button>
          </form>

          {/* Right Controls: Quick Format Switcher + Local Upload */}
          <div className="flex shrink-0 items-center gap-3">
            <div
              role="group"
              aria-label="Quick format presets"
              className="hidden items-center rounded-lg border border-[#ededed]/[0.08] bg-studio-panel p-1 sm:flex"
            >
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
                    className={`h-7 rounded-md px-3 font-mono text-xs transition-colors duration-150 ease-studio ${
                      active
                        ? 'bg-studio-raised font-medium text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]'
                        : 'text-studio-muted hover:text-studio-secondary'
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
              className="flex h-9 items-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-4 text-sm font-medium text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-colors duration-150 ease-studio hover:bg-[#2b2b2e] active:scale-[0.98]"
            >
              <Upload className="h-4 w-4 text-studio-secondary" strokeWidth={1.5} />
              <span>Upload video</span>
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

      {/* Main Workstation Shell */}
      <main className="mx-auto max-w-[1440px] space-y-6 px-4 py-6 sm:px-6">
        {/* Mobile URL Input */}
        <form onSubmit={handleLoadYouTube} className="flex items-center gap-2 md:hidden">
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
              className="h-10 w-full rounded-lg border border-[#ededed]/[0.08] bg-studio-raised pl-9 pr-3 text-sm text-studio-text placeholder:text-studio-muted focus:border-[#ededed]/25 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={isLoadingMeta}
            className="flex h-10 shrink-0 items-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-4 text-sm font-medium text-studio-text"
          >
            {isLoadingMeta ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} /> : 'Load'}
          </button>
        </form>

        {/* Optional Datacenter Rate-Limit Notice */}
        {streamWarning && mode === 'youtube' && (
          <div className="flex flex-col gap-3 rounded-xl border border-studio-warning/30 bg-studio-panel p-4 text-sm text-studio-secondary sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-studio-warning"
                strokeWidth={1.5}
              />
              <span className="leading-5">{streamWarning}</span>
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
                className="flex h-8 items-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-3 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-[#2b2b2e]"
              >
                {copiedId === 'warn-ytdlp' ? (
                  <Check className="h-4 w-4 text-studio-positive" strokeWidth={1.5} />
                ) : (
                  <Terminal className="h-4 w-4 text-studio-secondary" strokeWidth={1.5} />
                )}
                <span>Copy yt-dlp</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-8 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-3 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-[#2b2b2e]"
              >
                Upload local
              </button>
            </div>
          </div>
        )}

        {/* 12-Column Desktop Workstation Grid */}
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
          {/* Left 8 Columns: Monitor + Precision Timeline Deck */}
          <div className="space-y-4 lg:col-span-8">
            {/* Video Monitor Panel */}
            <section className="overflow-hidden rounded-2xl border border-[#ededed]/[0.08] bg-studio-well">
              <div className="relative aspect-video bg-black">
                {/* YouTube IFrame Player */}
                <div className={`h-full w-full ${mode === 'youtube' ? 'block' : 'hidden'}`}>
                  {embedSrc ? (
                    <iframe
                      ref={ytIframeRef}
                      id="clipforge-yt-player"
                      src={embedSrc}
                      title="ClipForge video monitor"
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

                {/* 60fps Calibrated Millisecond Timecode HUD */}
                <div className="pointer-events-none absolute right-3 top-3 z-20 flex items-center gap-2">
                  {isPreviewLooping && (
                    <span className="rounded-md border border-studio-accent/40 bg-studio-well/90 px-2 py-1 font-mono text-xs text-studio-accent">
                      Looping A → B
                    </span>
                  )}
                  <div className="rounded-md border border-[#ededed]/[0.12] bg-studio-well/90 px-3 py-1 font-mono text-xs tabular-nums text-studio-text">
                    <span ref={liveClockRef}>{formatTimeMs(startTime)}</span>
                    <span className="mx-1.5 text-studio-muted">/</span>
                    <span className="text-studio-secondary">{formatTimeMs(duration)}</span>
                  </div>
                </div>
              </div>

              {/* Quiet Source Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#ededed]/[0.08] bg-studio-panel px-4 py-3 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-studio-muted">
                    {mode === 'youtube' ? 'YouTube' : 'Local'}
                  </span>
                  <span className="text-studio-muted">·</span>
                  <span className="truncate font-medium text-studio-text">{videoTitle}</span>
                  <span className="hidden text-studio-muted sm:inline">· {videoAuthor}</span>
                </div>
                <span className="font-mono tabular-nums text-studio-muted">
                  {isMultiThreadWasm ? 'WASM multi-thread' : 'WASM single-thread'}
                </span>
              </div>
            </section>

            {/* Calibrated Precision Timeline Deck */}
            <section className="space-y-4 rounded-2xl border border-[#ededed]/[0.08] bg-studio-panel p-4 sm:p-5">
              {/* Timeline Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePreviewLoop}
                    className={`flex h-9 items-center gap-2 rounded-lg border px-4 text-sm font-medium transition-colors duration-150 ease-studio active:scale-[0.98] ${
                      isPreviewLooping
                        ? 'border-studio-accent/60 bg-studio-accent text-white'
                        : 'border-[#ededed]/[0.08] bg-studio-raised text-studio-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] hover:bg-[#2b2b2e]'
                    }`}
                  >
                    {isPreviewLooping ? (
                      <Square className="h-4 w-4" strokeWidth={1.5} />
                    ) : (
                      <Play className="h-4 w-4" strokeWidth={1.5} />
                    )}
                    <span>{isPreviewLooping ? 'Stop loop' : 'Preview loop'}</span>
                  </button>

                  <div className="flex items-center gap-2 text-xs text-studio-secondary">
                    <span>Selection</span>
                    <span className="font-mono tabular-nums text-studio-text">
                      {formatTimeMs(clipDuration)}
                    </span>
                  </div>
                </div>

                {/* Zoom Slider (1x to 25x) */}
                <div className="flex items-center gap-3">
                  <ZoomIn className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                  <span className="text-xs text-studio-secondary">Zoom</span>
                  <input
                    type="range"
                    min={1}
                    max={25}
                    step={0.5}
                    value={zoom}
                    onChange={(e) => handleZoomChange(Number.parseFloat(e.target.value))}
                    className="zoom-slider w-28 sm:w-32"
                    aria-label="Timeline zoom"
                  />
                  <span className="w-10 text-right font-mono text-xs tabular-nums text-studio-secondary">
                    {zoom.toFixed(1)}x
                  </span>
                </div>
              </div>

              {/* Interactive Dual-Handle Track */}
              <div ref={timelineScrollRef} className="timeline-scroll w-full overflow-x-auto pb-2">
                <div
                  ref={timelineTrackRef}
                  onClick={handleTrackClick}
                  style={{ width: `${zoom * 100}%` }}
                  className="relative h-14 cursor-pointer select-none overflow-visible rounded-lg border border-[#ededed]/[0.08] bg-studio-well"
                >
                  {/* Calibrated Ruler Ticks */}
                  <div className="pointer-events-none absolute inset-x-3 inset-y-0 flex items-end justify-between pb-1">
                    {Array.from({ length: tickCount + 1 }).map((_, idx) => (
                      <div
                        key={idx}
                        className={
                          idx % 5 === 0
                            ? 'h-5 w-px bg-[#ededed]/25'
                            : 'h-2.5 w-px bg-[#ededed]/10'
                        }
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
                    className={`timeline-handle absolute bottom-0.5 top-0.5 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-md bg-studio-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-text ${
                      draggingHandle === 'start' ? 'active' : ''
                    }`}
                  >
                    <div className="h-4 w-0.5 rounded-full bg-studio-well/80" />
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
                    className={`timeline-handle absolute bottom-0.5 top-0.5 z-20 -ml-2 flex w-4 cursor-ew-resize items-center justify-center rounded-md bg-studio-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-text ${
                      draggingHandle === 'end' ? 'active' : ''
                    }`}
                  >
                    <div className="h-4 w-0.5 rounded-full bg-studio-well/80" />
                  </div>
                </div>
              </div>

              {/* Calibrated A/B Keycap Readout Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-4">
                  <span className="inline-flex items-center gap-2 font-mono tabular-nums text-studio-text">
                    <kbd className="rounded border border-[#ededed]/[0.12] bg-studio-raised px-1.5 py-0.5 text-[11px] text-studio-secondary">
                      A
                    </kbd>
                    {formatTimeMs(startTime)}
                  </span>
                  <span className="inline-flex items-center gap-2 font-mono tabular-nums text-studio-text">
                    <kbd className="rounded border border-[#ededed]/[0.12] bg-studio-raised px-1.5 py-0.5 text-[11px] text-studio-secondary">
                      B
                    </kbd>
                    {formatTimeMs(endTime)}
                  </span>
                </div>
                <span className="hidden text-studio-muted sm:inline">
                  Click track to seek · Use arrow keys on handles for ±10ms
                </span>
              </div>
            </section>
          </div>

          {/* Right 4 Columns: Precision Trim & Export Inspector Rail */}
          <aside className="space-y-4 lg:col-span-4">
            {/* Precision Timecode Panel */}
            <section className="space-y-4 rounded-2xl border border-[#ededed]/[0.08] bg-studio-panel p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium text-studio-text">Trim boundaries</h2>
                <span className="font-mono text-xs tabular-nums text-studio-muted">MM:SS.mmm</span>
              </div>

              {/* Point A Control */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="startTimeInput"
                    className="flex items-center gap-2 text-xs text-studio-secondary"
                  >
                    <kbd className="rounded border border-[#ededed]/[0.12] bg-studio-raised px-1.5 py-0.5 font-mono text-[11px] text-studio-text">
                      A
                    </kbd>
                    <span>Start point</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => handleSetCurrent('start')}
                    className="text-xs font-medium text-studio-secondary transition-colors duration-150 ease-studio hover:text-studio-text"
                  >
                    Set current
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
                  className={`h-10 w-full rounded-lg border bg-studio-raised px-3 font-mono text-sm tabular-nums text-studio-text transition-colors duration-150 ease-studio focus:outline-none ${
                    startInputError
                      ? 'border-studio-negative'
                      : 'border-[#ededed]/[0.08] focus:border-[#ededed]/25'
                  }`}
                />

                <div className="grid grid-cols-4 gap-1.5">
                  {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() => nudgeTime('start', delta)}
                      className="h-7 rounded-md border border-[#ededed]/[0.08] bg-studio-well font-mono text-[11px] tabular-nums text-studio-secondary transition-colors duration-150 ease-studio hover:bg-studio-raised hover:text-studio-text active:scale-[0.97]"
                    >
                      {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t border-[#ededed]/[0.08]" />

              {/* Point B Control */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="endTimeInput"
                    className="flex items-center gap-2 text-xs text-studio-secondary"
                  >
                    <kbd className="rounded border border-[#ededed]/[0.12] bg-studio-raised px-1.5 py-0.5 font-mono text-[11px] text-studio-text">
                      B
                    </kbd>
                    <span>End point</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => handleSetCurrent('end')}
                    className="text-xs font-medium text-studio-secondary transition-colors duration-150 ease-studio hover:text-studio-text"
                  >
                    Set current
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
                  className={`h-10 w-full rounded-lg border bg-studio-raised px-3 font-mono text-sm tabular-nums text-studio-text transition-colors duration-150 ease-studio focus:outline-none ${
                    endInputError
                      ? 'border-studio-negative'
                      : 'border-[#ededed]/[0.08] focus:border-[#ededed]/25'
                  }`}
                />

                <div className="grid grid-cols-4 gap-1.5">
                  {([-0.1, -0.01, 0.01, 0.1] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      onClick={() => nudgeTime('end', delta)}
                      className="h-7 rounded-md border border-[#ededed]/[0.08] bg-studio-well font-mono text-[11px] tabular-nums text-studio-secondary transition-colors duration-150 ease-studio hover:bg-studio-raised hover:text-studio-text active:scale-[0.97]"
                    >
                      {delta > 0 ? `+${Math.round(delta * 1000)}ms` : `${Math.round(delta * 1000)}ms`}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* Export Settings Panel */}
            <section className="space-y-4 rounded-2xl border border-[#ededed]/[0.08] bg-studio-panel p-5">
              <h2 className="text-sm font-medium text-studio-text">Export settings</h2>

              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="outputFormatSelect" className="block text-xs text-studio-secondary">
                    Format
                  </label>
                  <div className="relative">
                    <select
                      id="outputFormatSelect"
                      value={outputFormat}
                      onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                      className="h-10 w-full cursor-pointer appearance-none rounded-lg border border-[#ededed]/[0.08] bg-studio-raised pl-3 pr-9 text-sm text-studio-text transition-colors duration-150 ease-studio focus:border-[#ededed]/25 focus:outline-none"
                    >
                      {FORMAT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value} className="bg-studio-panel text-studio-text">
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                      strokeWidth={1.5}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="videoQualitySelect" className="block text-xs text-studio-secondary">
                    Resolution
                  </label>
                  <div className="relative">
                    <select
                      id="videoQualitySelect"
                      value={resolution}
                      disabled={isAudioFormat}
                      onChange={(e) => setResolution(e.target.value as VideoResolution)}
                      className="h-10 w-full cursor-pointer appearance-none rounded-lg border border-[#ededed]/[0.08] bg-studio-raised pl-3 pr-9 text-sm text-studio-text transition-colors duration-150 ease-studio focus:border-[#ededed]/25 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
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
                      className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-studio-muted"
                      strokeWidth={1.5}
                    />
                  </div>
                </div>
              </div>

              {/* Primary + Secondary Actions */}
              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={handleCreateClip}
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-studio-text px-4 text-sm font-medium text-studio-bg transition-colors duration-150 ease-studio hover:bg-white active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isProcessing ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} />
                      <span className="font-mono tabular-nums">Rendering {progressPercent}%</span>
                    </>
                  ) : (
                    <>
                      <span>
                        {isAudioFormat
                          ? `Create ${outputFormat} clip`
                          : `Create ${outputFormat} · ${resolution}`}
                      </span>
                      <ArrowRight className="h-4 w-4" strokeWidth={1.5} />
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleDownloadThumbnail}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-4 text-sm font-medium text-studio-secondary shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] transition-colors duration-150 ease-studio hover:bg-[#2b2b2e] hover:text-studio-text active:scale-[0.98]"
                >
                  <ImageIcon className="h-4 w-4 text-studio-muted" strokeWidth={1.5} />
                  <span>Download thumbnail</span>
                </button>
              </div>
            </section>

            {/* Progress & Export Result Panel */}
            {(isProcessing || exportResult) && (
              <section className="space-y-4 rounded-2xl border border-[#ededed]/[0.08] bg-studio-panel p-5">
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
                          className="flex h-9 flex-1 items-center justify-center gap-2 rounded-lg bg-studio-text px-3 text-xs font-medium text-studio-bg transition-colors duration-150 ease-studio hover:bg-white active:scale-[0.98]"
                        >
                          <Download className="h-4 w-4" strokeWidth={1.5} />
                          <span>Download clip</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          copyToClipboard(
                            buildFfmpegCliCommand(startTime, endTime, outputFormat, resolution),
                            'ffmpeg-cmd',
                            'Copied FFmpeg command'
                          )
                        }
                        className="flex h-9 items-center justify-center gap-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-raised px-3 text-xs font-medium text-studio-text transition-colors duration-150 ease-studio hover:bg-[#2b2b2e]"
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
                      <div className="space-y-2 rounded-lg border border-[#ededed]/[0.08] bg-studio-well p-3">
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

      {/* Quiet Toast Stack */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => {
          const borderTone =
            t.type === 'success'
              ? 'border-studio-positive/40'
              : t.type === 'error'
              ? 'border-studio-negative/40'
              : 'border-[#ededed]/[0.12]';
          return (
            <div
              key={t.id}
              className={`pointer-events-auto max-w-sm rounded-lg border bg-studio-panel px-4 py-2.5 text-xs font-medium text-studio-text ${borderTone}`}
            >
              {t.message}
            </div>
          );
        })}
      </div>
    </div>
  );
}
