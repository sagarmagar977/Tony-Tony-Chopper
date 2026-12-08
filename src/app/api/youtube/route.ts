import { NextRequest, NextResponse } from 'next/server';
import { spawn } from 'child_process';
import { Innertube } from 'youtubei.js';
import {
  buildYtDlpCutCommand,
  extractYouTubeId,
  HEIGHT_MAP,
  STANDARD_RESOLUTIONS,
  VideoResolution,
} from '@/lib/videoUtils';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

interface StreamFormat {
  url?: string;
  mime_type?: string;
  height?: number;
  width?: number;
  bitrate?: number;
  average_bitrate?: number;
  content_length?: number;
  has_video?: boolean;
  has_audio?: boolean;
  quality_label?: string;
}

interface RapidVideoItem {
  url: string;
  mimeType?: string;
  extension?: string;
  size?: number;
  hasAudio?: boolean;
  quality?: string;
  width?: number;
  height?: number;
}

interface RapidAudioItem {
  url: string;
  mimeType?: string;
  extension?: string;
  size?: number;
  isDrc?: boolean;
}

interface RapidDetailsResponse {
  errorId?: string;
  title?: string;
  lengthSeconds?: number;
  videos?: { errorId?: string; items?: RapidVideoItem[] };
  audios?: { errorId?: string; items?: RapidAudioItem[] };
}

const RAPID_CACHE_TTL_MS = 5 * 60 * 1000;
const rapidDetailsCache = new Map<string, { data: RapidDetailsResponse; expiresAt: number }>();

async function fetchRapidVideoDetails(
  videoId: string,
  signal: AbortSignal
): Promise<RapidDetailsResponse | null> {
  const apiKey = (process.env.RAPIDAPI_KEY || process.env.X_RAPIDAPI_KEY || '').trim();
  if (!apiKey) return null;

  const apiHost = (
    process.env.RAPIDAPI_HOST ||
    process.env.X_RAPIDAPI_HOST ||
    'youtube-media-downloader.p.rapidapi.com'
  ).trim();

  const cached = rapidDetailsCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const endpoint = `https://${apiHost}/v2/video/details?videoId=${encodeURIComponent(
    videoId
  )}&urlAccess=normal`;

  const res = await fetch(endpoint, {
    headers: {
      'x-rapidapi-key': apiKey,
      'x-rapidapi-host': apiHost,
    },
    cache: 'no-store',
    signal,
  });

  if (!res.ok) return null;
  const data = (await res.json()) as RapidDetailsResponse;
  if (data.errorId && data.errorId !== 'Success') return null;

  rapidDetailsCache.set(videoId, { data, expiresAt: Date.now() + RAPID_CACHE_TTL_MS });
  return data;
}

async function tryRapidApiStream(
  videoId: string,
  type: 'muxed' | 'video' | 'audio',
  targetHeight: number,
  signal: AbortSignal
): Promise<NextResponse | null> {
  try {
    const details = await fetchRapidVideoDetails(videoId, signal);
    if (!details) return null;

    let selectedUrl = '';
    let selectedMime = type === 'audio' ? 'audio/mp4' : 'video/mp4';
    let selectedSize = 0;
    let selectedLabel = '';
    let hasAudio = type !== 'video';
    let hasVideo = type !== 'audio';

    if (type === 'audio') {
      const items = (details.audios?.items || []).filter((a) => Boolean(a.url));
      if (items.length === 0) return null;

      // Prefer original non-dubbed, non-DRC M4A track with highest size/bitrate
      const sorted = [...items].sort((a, b) => {
        const aDub = a.url.includes('dubbed-auto') ? 1 : 0;
        const bDub = b.url.includes('dubbed-auto') ? 1 : 0;
        if (aDub !== bDub) return aDub - bDub;

        const aOrig = a.url.includes('original') ? 1 : 0;
        const bOrig = b.url.includes('original') ? 1 : 0;
        if (bOrig !== aOrig) return bOrig - aOrig;

        const aDrc = a.isDrc ? 1 : 0;
        const bDrc = b.isDrc ? 1 : 0;
        if (aDrc !== bDrc) return aDrc - bDrc;

        const aM4a = a.extension === 'm4a' || (a.mimeType || '').includes('audio/mp4') ? 1 : 0;
        const bM4a = b.extension === 'm4a' || (b.mimeType || '').includes('audio/mp4') ? 1 : 0;
        if (bM4a !== aM4a) return bM4a - aM4a;

        return (b.size || 0) - (a.size || 0);
      });

      const best = sorted[0];
      selectedUrl = best.url;
      selectedMime = best.mimeType?.split(';')[0] || 'audio/mp4';
      selectedSize = best.size || 0;
    } else {
      const items = (details.videos?.items || []).filter(
        (v) => Boolean(v.url) && typeof v.height === 'number'
      );
      if (items.length === 0) return null;

      const filtered = type === 'muxed' ? items.filter((v) => Boolean(v.hasAudio)) : items;
      const poolBase = filtered.length > 0 ? filtered : items;
      const withinTarget = poolBase.filter((v) => (v.height || 0) <= targetHeight);
      const pool = withinTarget.length > 0 ? withinTarget : poolBase;

      const sorted = [...pool].sort((a, b) => {
        if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
        const codecDiff = codecPriority(b.mimeType) - codecPriority(a.mimeType);
        if (codecDiff !== 0) return codecDiff;
        return (b.size || 0) - (a.size || 0);
      });

      const best = sorted[0];
      selectedUrl = best.url;
      selectedMime = best.mimeType?.split(';')[0] || 'video/mp4';
      selectedSize = best.size || 0;
      selectedLabel = best.quality || `${best.height || 0}p`;
      hasAudio = Boolean(best.hasAudio);
      hasVideo = true;
    }

    const headers: Record<string, string> = {
      'Content-Type': selectedMime,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Stream-Provider': 'rapidapi',
      'X-Has-Audio': String(hasAudio),
      'X-Has-Video': String(hasVideo),
    };
    if (selectedLabel) headers['X-Selected-Resolution'] = selectedLabel;

    // Stream in 2 MB &range= chunks to bypass YouTube CDN single-GET playback throttling
    if (selectedSize > 0) {
      const chunkSize = 2_097_152; // 2 MB
      const sep = selectedUrl.includes('?') ? '&' : '?';
      const firstEnd = Math.min(chunkSize - 1, selectedSize - 1);

      const firstRes = await fetch(`${selectedUrl}${sep}range=0-${firstEnd}`, { signal });
      if (firstRes.ok) {
        const firstBytes = new Uint8Array(await firstRes.arrayBuffer());
        headers['Content-Length'] = String(selectedSize);

        let offset = firstEnd + 1;
        let sentFirst = false;

        const fastStream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(firstBytes);
              if (offset >= selectedSize) controller.close();
              return;
            }
            if (signal.aborted || offset >= selectedSize) {
              controller.close();
              return;
            }
            const end = Math.min(offset + chunkSize - 1, selectedSize - 1);
            try {
              const res = await fetch(`${selectedUrl}${sep}range=${offset}-${end}`, { signal });
              if (!res.ok) {
                controller.error(new Error(`CDN range chunk failed (HTTP ${res.status})`));
                return;
              }
              const buf = new Uint8Array(await res.arrayBuffer());
              offset = end + 1;
              controller.enqueue(buf);
              if (offset >= selectedSize) controller.close();
            } catch (chunkErr) {
              if (signal.aborted) controller.close();
              else controller.error(chunkErr);
            }
          },
        });

        return new NextResponse(fastStream, { status: 200, headers });
      }
    }

    const upstreamRes = await fetch(selectedUrl, { signal });
    if (!upstreamRes.ok || !upstreamRes.body) return null;

    const len = upstreamRes.headers.get('content-length') || (selectedSize ? String(selectedSize) : '');
    if (len) headers['Content-Length'] = len;

    return new NextResponse(upstreamRes.body, { status: 200, headers });
  } catch {
    return null;
  }
}

const STREAM_FETCH_HEADERS = {
  'User-Agent':
    'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
  'Accept-Language': 'en-US,en;q=0.9',
};

let ytDlpAvailableCache: boolean | null = null;

async function hasLocalYtDlp(): Promise<boolean> {
  if (ytDlpAvailableCache !== null) return ytDlpAvailableCache;
  return new Promise((resolve) => {
    const proc = spawn('yt-dlp', ['--version'], { stdio: 'ignore' });
    proc.on('error', () => {
      ytDlpAvailableCache = false;
      resolve(false);
    });
    proc.on('close', (code) => {
      ytDlpAvailableCache = code === 0;
      resolve(code === 0);
    });
  });
}

async function tryCobaltStream(
  videoId: string,
  type: 'muxed' | 'video' | 'audio',
  quality: VideoResolution,
  signal: AbortSignal
): Promise<NextResponse | null> {
  const cobaltBase = process.env.COBALT_API_URL?.trim().replace(/\/+$/, '');
  if (!cobaltBase) return null;

  try {
    const res = await fetch(`${cobaltBase}/`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(process.env.COBALT_API_KEY
          ? { Authorization: `Api-Key ${process.env.COBALT_API_KEY}` }
          : {}),
      },
      body: JSON.stringify({
        url: `https://www.youtube.com/watch?v=${videoId}`,
        downloadMode: type === 'audio' ? 'audio' : 'auto',
        videoQuality: quality.replace('p', ''),
        audioFormat: 'mp3',
      }),
      signal,
    });

    if (!res.ok) return null;
    const data = (await res.json()) as { status?: string; url?: string };
    if (!data.url) return null;

    const mediaRes = await fetch(data.url, { signal });
    if (!mediaRes.ok || !mediaRes.body) return null;

    const headers: Record<string, string> = {
      'Content-Type':
        mediaRes.headers.get('content-type') || (type === 'audio' ? 'audio/mpeg' : 'video/mp4'),
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
      'X-Stream-Provider': 'cobalt',
    };
    const len = mediaRes.headers.get('content-length');
    if (len) headers['Content-Length'] = len;

    return new NextResponse(mediaRes.body, { status: 200, headers });
  } catch {
    return null;
  }
}

function streamViaLocalYtDlp(
  videoId: string,
  type: 'muxed' | 'video' | 'audio',
  targetHeight: number,
  signal: AbortSignal
): NextResponse {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const formatSelector =
    type === 'audio'
      ? 'bestaudio[ext=m4a]/bestaudio'
      : type === 'muxed'
      ? `best[height<=${targetHeight}][ext=mp4]/best[height<=${targetHeight}]`
      : `bestvideo[height<=${targetHeight}][ext=mp4]/bestvideo[height<=${targetHeight}]`;

  const proc = spawn('yt-dlp', ['-f', formatSelector, '-o', '-', '--no-playlist', '--quiet', url], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const finish = () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed
          }
        }
      };

      signal.addEventListener('abort', () => {
        proc.kill('SIGKILL');
        finish();
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        if (!closed) controller.enqueue(new Uint8Array(chunk));
      });

      proc.stdout.on('end', finish);
      proc.on('error', (err) => {
        if (!closed) {
          closed = true;
          controller.error(err);
        }
      });
    },
    cancel() {
      proc.kill('SIGKILL');
    },
  });

  return new NextResponse(webStream, {
    status: 200,
    headers: {
      'Content-Type': type === 'audio' ? 'audio/mp4' : 'video/mp4',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
      'X-Stream-Provider': 'yt-dlp',
    },
  });
}

let innertubePromise: Promise<Innertube> | null = null;

function getInnertube(): Promise<Innertube> {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({
      generate_session_locally: true,
    }).catch((err) => {
      innertubePromise = null;
      throw err;
    });
  }
  return innertubePromise;
}

function isRateLimitOrBotError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('bot') ||
    lower.includes('sign in') ||
    lower.includes('too many requests') ||
    lower.includes('confirm you') ||
    lower.includes('unplayable') ||
    lower.includes('status code: 403') ||
    lower.includes('login_required')
  );
}

function codecPriority(mimeType = ''): number {
  const m = mimeType.toLowerCase();
  // Prefer H.264 (avc1) over VP9 over AV1 for fastest client-side FFmpeg.wasm decoding
  if (m.includes('avc1')) return 3;
  if (m.includes('vp9') || m.includes('vp09')) return 2;
  if (m.includes('av01')) return 1;
  return 0;
}

function selectOptimalFormat(
  formats: StreamFormat[],
  type: 'muxed' | 'video' | 'audio',
  targetHeight: number
): StreamFormat | null {
  const usable = formats.filter((f) => Boolean(f.url));
  if (usable.length === 0) return null;

  if (type === 'audio') {
    const audioOnly = usable.filter((f) => f.has_audio && !f.has_video);
    const pool = audioOnly.length > 0 ? audioOnly : usable.filter((f) => f.has_audio);
    if (pool.length === 0) return null;
    return pool.sort((a, b) => {
      const aMp4 = (a.mime_type || '').includes('audio/mp4') ? 1 : 0;
      const bMp4 = (b.mime_type || '').includes('audio/mp4') ? 1 : 0;
      if (bMp4 !== aMp4) return bMp4 - aMp4;
      return (b.bitrate || b.average_bitrate || 0) - (a.bitrate || a.average_bitrate || 0);
    })[0];
  }

  if (type === 'muxed') {
    const muxed = usable.filter(
      (f) => f.has_video && f.has_audio && typeof f.height === 'number'
    );
    if (muxed.length === 0) return null;
    const withinTarget = muxed.filter((f) => (f.height || 0) <= targetHeight);
    const pool = withinTarget.length > 0 ? withinTarget : muxed;
    return pool.sort((a, b) => {
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      return codecPriority(b.mime_type) - codecPriority(a.mime_type);
    })[0];
  }

  // Adaptive video stream (H.264 prioritized for fast FFmpeg.wasm decode)
  const videoFormats = usable.filter((f) => f.has_video && typeof f.height === 'number');
  if (videoFormats.length === 0) return null;
  const withinTarget = videoFormats.filter((f) => (f.height || 0) <= targetHeight);
  const pool = withinTarget.length > 0 ? withinTarget : videoFormats;

  return pool.sort((a, b) => {
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    const codecDiff = codecPriority(b.mime_type) - codecPriority(a.mime_type);
    if (codecDiff !== 0) return codecDiff;
    return (b.bitrate || 0) - (a.bitrate || 0);
  })[0];
}

async function fetchBasicInfoWithClients(videoId: string) {
  const yt = await getInnertube();
  let lastError: Error | null = null;

  for (const client of ['IOS', 'ANDROID'] as const) {
    try {
      const info = await yt.getBasicInfo(videoId, { client });
      const sd = info.streaming_data;
      const allFormats: StreamFormat[] = [
        ...((sd?.formats as StreamFormat[] | undefined) || []),
        ...((sd?.adaptive_formats as StreamFormat[] | undefined) || []),
      ];
      const usableCount = allFormats.filter((f) => Boolean(f.url)).length;
      if (usableCount > 0) {
        return { info, allFormats };
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError || new Error('No direct YouTube stream formats returned');
}

async function fetchOEmbedFallback(videoId: string) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&format=json`;
  const res = await fetch(oembedUrl, { cache: 'no-store' });
  if (!res.ok) return null;
  const data = (await res.json()) as { title?: string; author_name?: string };
  return {
    title: data.title || `YouTube_${videoId}`,
    author: data.author_name || 'YouTube',
  };
}

/**
 * POST /api/youtube (also mounted at POST /api/youtube/info)
 * Extracts YouTube metadata, millisecond duration, and available resolutions via youtubei.js.
 */
export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      url?: string;
      videoId?: string;
    };
    const rawInput = body.url || body.videoId || '';
    const videoId = extractYouTubeId(rawInput);

    if (!videoId) {
      return NextResponse.json(
        { error: 'Invalid YouTube URL or 11-character Video ID.' },
        { status: 400 }
      );
    }

    try {
      const { info, allFormats } = await fetchBasicInfoWithClients(videoId);
      const lengthSeconds = Number(info.basic_info.duration || 0);
      const durationMs = Math.round(lengthSeconds * 1000);

      const heights = new Set<number>();
      const muxedHeights = new Set<number>();

      for (const fmt of allFormats) {
        if (fmt.url && fmt.has_video && typeof fmt.height === 'number') {
          heights.add(fmt.height);
          if (fmt.has_audio) {
            muxedHeights.add(fmt.height);
          }
        }
      }

      const detectedResolutions = STANDARD_RESOLUTIONS.filter((label) =>
        heights.has(HEIGHT_MAP[label])
      );
      const muxedResolutions = STANDARD_RESOLUTIONS.filter((label) =>
        muxedHeights.has(HEIGHT_MAP[label])
      );

      return NextResponse.json({
        videoId,
        title: info.basic_info.title || `YouTube_${videoId}`,
        author: info.basic_info.author || 'YouTube',
        durationMs,
        durationSeconds: lengthSeconds,
        availableResolutions:
          detectedResolutions.length > 0 ? detectedResolutions : [...STANDARD_RESOLUTIONS],
        muxedResolutions,
        streamAvailable: true,
        rateLimited: false,
        ytDlpCommand: buildYtDlpCutCommand(videoId, '1080p', 'MP4'),
      });
    } catch (ytErr: unknown) {
      const errMsg = ytErr instanceof Error ? ytErr.message : 'Failed to extract YouTube info';
      const rateLimited = isRateLimitOrBotError(errMsg);
      const oembed = await fetchOEmbedFallback(videoId).catch(() => null);

      const hasExternalExtractor = Boolean(
        (process.env.RAPIDAPI_KEY || process.env.X_RAPIDAPI_KEY || '').trim() ||
          (process.env.COBALT_API_URL || '').trim()
      );

      if (oembed) {
        return NextResponse.json({
          videoId,
          title: oembed.title,
          author: oembed.author,
          durationMs: 0,
          durationSeconds: 0,
          availableResolutions: [...STANDARD_RESOLUTIONS],
          muxedResolutions: [],
          streamAvailable: hasExternalExtractor,
          rateLimited: hasExternalExtractor ? false : rateLimited,
          warning: hasExternalExtractor
            ? undefined
            : rateLimited
              ? 'YouTube rate-limited server stream extraction. IFrame preview is active; copy yt-dlp or upload a local file.'
              : errMsg,
          ytDlpCommand: buildYtDlpCutCommand(videoId, '1080p', 'MP4'),
        });
      }

      return NextResponse.json(
        {
          error: rateLimited
            ? 'YouTube rate-limited this server IP. Upload a local video or run the yt-dlp command.'
            : errMsg,
          videoId,
          rateLimited,
          ytDlpCommand: buildYtDlpCutCommand(videoId, '1080p', 'MP4'),
        },
        { status: rateLimited ? 429 : 502 }
      );
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * GET /api/youtube (also mounted at GET /api/youtube/stream)
 * Streams chunked YouTube video/audio tracks to client-side FFmpeg.wasm with same-origin CORP headers.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const rawInput = searchParams.get('id') || searchParams.get('url') || '';
  const typeParam = (searchParams.get('type') || 'muxed') as 'muxed' | 'video' | 'audio';
  const qualityParam = (searchParams.get('quality') || '1080p') as VideoResolution;
  const startParam = searchParams.get('start') ? Number(searchParams.get('start')) : undefined;
  const endParam = searchParams.get('end') ? Number(searchParams.get('end')) : undefined;

  const videoId = extractYouTubeId(rawInput);
  if (!videoId) {
    return NextResponse.json(
      { error: 'Valid YouTube URL or 11-character Video ID is required.' },
      { status: 400 }
    );
  }

  const targetHeight = Math.min(1080, HEIGHT_MAP[qualityParam] || 1080);

  // 1. Prefer RapidAPI YouTube Media Downloader when RAPIDAPI_KEY is configured (works on Vercel & localhost)
  const rapidRes = await tryRapidApiStream(videoId, typeParam, targetHeight, request.signal);
  if (rapidRes) {
    return rapidRes;
  }

  // 2. Prefer local yt-dlp binary when available (localhost / self-hosted Docker)
  if (await hasLocalYtDlp()) {
    return streamViaLocalYtDlp(videoId, typeParam, targetHeight, request.signal);
  }

  // 3. Use external Cobalt API if COBALT_API_URL is configured
  const cobaltRes = await tryCobaltStream(videoId, typeParam, qualityParam, request.signal);
  if (cobaltRes) {
    return cobaltRes;
  }

  // 4. Fallback to pure-JS youtubei.js chunked streaming
  try {
    const { allFormats } = await fetchBasicInfoWithClients(videoId);
    const chosen = selectOptimalFormat(allFormats, typeParam, targetHeight);

    if (!chosen || !chosen.url) {
      return NextResponse.json(
        {
          error: `No matching ${typeParam} stream available for ${qualityParam}.`,
          ytDlpCommand: buildYtDlpCutCommand(videoId, qualityParam, 'MP4', startParam, endParam),
        },
        { status: 404 }
      );
    }

    const totalLength = Number(chosen.content_length || 0);
    const mimeBase =
      chosen.mime_type?.split(';')[0] ||
      (typeParam === 'audio' ? 'audio/mp4' : 'video/mp4');

    const responseHeaders: Record<string, string> = {
      'Content-Type': mimeBase,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Selected-Resolution': chosen.quality_label || `${chosen.height || 0}p`,
      'X-Has-Audio': String(Boolean(chosen.has_audio)),
      'X-Has-Video': String(Boolean(chosen.has_video)),
    };

    // YouTube IOS CDN returns HTTP 403 on unbounded GETs or >= 1MB ranges,
    // but serves <= 512KB ?range=start-end chunks cleanly with HTTP 200.
    if (totalLength > 0) {
      const chunkSize = totalLength < 5_000_000 ? 262_144 : 524_288; // 256 KB or 512 KB
      const firstEnd = Math.min(chunkSize - 1, totalLength - 1);
      const sep = chosen.url.includes('?') ? '&' : '?';

      const firstChunkRes = await fetch(`${chosen.url}${sep}range=0-${firstEnd}`, {
        signal: request.signal,
      });

      if (!firstChunkRes.ok) {
        const rateLimited = firstChunkRes.status === 403 || firstChunkRes.status === 429;
        return NextResponse.json(
          {
            error: `YouTube CDN rejected stream chunk (HTTP ${firstChunkRes.status}).`,
            rateLimited,
            ytDlpCommand: buildYtDlpCutCommand(videoId, qualityParam, 'MP4', startParam, endParam),
          },
          { status: rateLimited ? 429 : 502 }
        );
      }

      const firstBytes = new Uint8Array(await firstChunkRes.arrayBuffer());
      responseHeaders['Content-Length'] = String(totalLength);

      let offset = firstEnd + 1;
      let sentFirst = false;

      const chunkedStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(firstBytes);
            if (offset >= totalLength) {
              controller.close();
            }
            return;
          }

          if (request.signal.aborted || offset >= totalLength) {
            controller.close();
            return;
          }

          const end = Math.min(offset + chunkSize - 1, totalLength - 1);
          try {
            const res = await fetch(`${chosen.url}${sep}range=${offset}-${end}`, {
              signal: request.signal,
            });
            if (!res.ok) {
              controller.error(new Error(`YouTube CDN chunk failed (HTTP ${res.status})`));
              return;
            }
            const buf = new Uint8Array(await res.arrayBuffer());
            offset = end + 1;
            controller.enqueue(buf);
            if (offset >= totalLength) {
              controller.close();
            }
          } catch (chunkErr) {
            if (request.signal.aborted) {
              controller.close();
            } else {
              controller.error(chunkErr);
            }
          }
        },
      });

      return new NextResponse(chunkedStream, {
        status: 200,
        headers: responseHeaders,
      });
    }

    // Fallback for streams without content_length metadata
    const upstreamRes = await fetch(chosen.url, {
      headers: STREAM_FETCH_HEADERS,
      signal: request.signal,
    });

    if (!upstreamRes.ok || !upstreamRes.body) {
      const rateLimited = upstreamRes.status === 403 || upstreamRes.status === 429;
      return NextResponse.json(
        {
          error: `YouTube CDN rejected stream request (HTTP ${upstreamRes.status}).`,
          rateLimited,
          ytDlpCommand: buildYtDlpCutCommand(videoId, qualityParam, 'MP4', startParam, endParam),
        },
        { status: rateLimited ? 429 : 502 }
      );
    }

    return new NextResponse(upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Stream extraction failed';
    const rateLimited = isRateLimitOrBotError(errMsg);
    return NextResponse.json(
      {
        error: rateLimited
          ? 'YouTube blocked server stream proxy on this IP. Upload a local video or run the yt-dlp command.'
          : errMsg,
        rateLimited,
        ytDlpCommand: buildYtDlpCutCommand(videoId, qualityParam, 'MP4', startParam, endParam),
      },
      { status: rateLimited ? 429 : 502 }
    );
  }
}
