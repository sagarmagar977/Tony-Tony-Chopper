import { NextRequest, NextResponse } from 'next/server';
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

const STREAM_FETCH_HEADERS = {
  'User-Agent':
    'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
  'Accept-Language': 'en-US,en;q=0.9',
};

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

      if (oembed) {
        return NextResponse.json({
          videoId,
          title: oembed.title,
          author: oembed.author,
          durationMs: 0,
          durationSeconds: 0,
          availableResolutions: [...STANDARD_RESOLUTIONS],
          muxedResolutions: [],
          streamAvailable: false,
          rateLimited,
          warning: rateLimited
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

  const targetHeight = HEIGHT_MAP[qualityParam] || 1080;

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

    const rangeHeader = request.headers.get('range');
    const upstreamHeaders: Record<string, string> = {
      ...STREAM_FETCH_HEADERS,
      ...(rangeHeader ? { Range: rangeHeader } : {}),
    };

    const upstreamRes = await fetch(chosen.url, {
      headers: upstreamHeaders,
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

    const mimeBase =
      chosen.mime_type?.split(';')[0] ||
      upstreamRes.headers.get('content-type') ||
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

    const upstreamLength =
      upstreamRes.headers.get('content-length') ||
      (chosen.content_length ? String(chosen.content_length) : '');
    if (upstreamLength) {
      responseHeaders['Content-Length'] = upstreamLength;
    }

    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) {
      responseHeaders['Content-Range'] = contentRange;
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
