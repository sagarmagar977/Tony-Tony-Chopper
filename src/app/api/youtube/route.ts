import { NextRequest, NextResponse } from 'next/server';
import ytdl, { videoFormat } from '@distube/ytdl-core';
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

const REQUEST_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

function isRateLimitOrBotError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('bot') ||
    lower.includes('sign in') ||
    lower.includes('too many requests') ||
    lower.includes('confirm you') ||
    lower.includes('unplayable') ||
    lower.includes('status code: 403')
  );
}

function codecPriority(codecs = ''): number {
  const c = codecs.toLowerCase();
  // Prefer H.264 (avc1) over VP9 over AV1 for fastest client-side FFmpeg.wasm decoding
  if (c.includes('avc1')) return 3;
  if (c.includes('vp9') || c.includes('vp09')) return 2;
  if (c.includes('av01')) return 1;
  return 0;
}

function selectOptimalFormat(
  formats: videoFormat[],
  type: 'muxed' | 'video' | 'audio',
  targetHeight: number
): videoFormat | null {
  if (type === 'audio') {
    const audioOnly = formats.filter((f) => f.hasAudio && !f.hasVideo);
    const pool = audioOnly.length > 0 ? audioOnly : formats.filter((f) => f.hasAudio);
    if (pool.length === 0) return null;
    return pool.sort((a, b) => {
      const aMp4 = a.container === 'mp4' || a.container === 'm4a' ? 1 : 0;
      const bMp4 = b.container === 'mp4' || b.container === 'm4a' ? 1 : 0;
      if (bMp4 !== aMp4) return bMp4 - aMp4;
      return (b.audioBitrate || 0) - (a.audioBitrate || 0);
    })[0];
  }

  if (type === 'muxed') {
    const muxed = formats.filter((f) => f.hasVideo && f.hasAudio && typeof f.height === 'number');
    if (muxed.length === 0) return null;
    const withinTarget = muxed.filter((f) => (f.height || 0) <= targetHeight);
    const pool = withinTarget.length > 0 ? withinTarget : muxed;
    return pool.sort((a, b) => {
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      return codecPriority(b.codecs) - codecPriority(a.codecs);
    })[0];
  }

  // Adaptive video stream (can include muxed if same height and H.264)
  const videoFormats = formats.filter((f) => f.hasVideo && typeof f.height === 'number');
  if (videoFormats.length === 0) return null;
  const withinTarget = videoFormats.filter((f) => (f.height || 0) <= targetHeight);
  const pool = withinTarget.length > 0 ? withinTarget : videoFormats;

  return pool.sort((a, b) => {
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    const codecDiff = codecPriority(b.codecs) - codecPriority(a.codecs);
    if (codecDiff !== 0) return codecDiff;
    return (b.bitrate || 0) - (a.bitrate || 0);
  })[0];
}

async function fetchOEmbedFallback(videoId: string) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&format=json`;
  const res = await fetch(oembedUrl, {
    headers: REQUEST_HEADERS,
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
  return {
    title: data.title || `YouTube_${videoId}`,
    author: data.author_name || 'YouTube Creator',
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    fallbackThumbnailUrl: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  };
}

/**
 * POST /api/youtube (also mounted at POST /api/youtube/info)
 * Extracts YouTube video metadata, millisecond duration, thumbnails, and available resolutions.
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

    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

    try {
      const info = await ytdl.getInfo(watchUrl, {
        requestOptions: { headers: REQUEST_HEADERS },
      });

      const lengthSeconds = Number(info.videoDetails.lengthSeconds || 0);
      const durationMs = Math.round(lengthSeconds * 1000);

      const heights = new Set<number>();
      const muxedHeights = new Set<number>();

      for (const fmt of info.formats) {
        if (fmt.hasVideo && typeof fmt.height === 'number') {
          heights.add(fmt.height);
          if (fmt.hasAudio) {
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

      const thumbnails = info.videoDetails.thumbnails || [];
      const bestThumb =
        thumbnails.length > 0
          ? thumbnails[thumbnails.length - 1].url
          : `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

      return NextResponse.json({
        videoId,
        title: info.videoDetails.title || `YouTube_${videoId}`,
        author: info.videoDetails.author?.name || 'YouTube',
        durationMs,
        durationSeconds: lengthSeconds,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
        fallbackThumbnailUrl: bestThumb,
        availableResolutions:
          detectedResolutions.length > 0 ? detectedResolutions : [...STANDARD_RESOLUTIONS],
        muxedResolutions,
        streamAvailable: true,
        rateLimited: false,
        ytDlpCommand: buildYtDlpCutCommand(videoId, '1080p', 'MP4'),
      });
    } catch (ytErr: unknown) {
      const errMsg = ytErr instanceof Error ? ytErr.message : 'Failed to extract YouTube stream info';
      const rateLimited = isRateLimitOrBotError(errMsg);
      const oembed = await fetchOEmbedFallback(videoId).catch(() => null);

      if (oembed) {
        // Graceful fallback: IFrame playback & precision trimming remain 100% functional
        return NextResponse.json({
          videoId,
          title: oembed.title,
          author: oembed.author,
          durationMs: 0, // Populated automatically by YouTube IFrame Player API onReady
          durationSeconds: 0,
          thumbnailUrl: oembed.thumbnailUrl,
          fallbackThumbnailUrl: oembed.fallbackThumbnailUrl,
          availableResolutions: [...STANDARD_RESOLUTIONS],
          muxedResolutions: [],
          streamAvailable: false,
          rateLimited,
          warning: rateLimited
            ? 'YouTube rate-limited datacenter stream extraction. IFrame preview & millisecond markers are active; use one-click yt-dlp or upload a local file for direct WASM cutting.'
            : errMsg,
          ytDlpCommand: buildYtDlpCutCommand(videoId, '1080p', 'MP4'),
        });
      }

      return NextResponse.json(
        {
          error: rateLimited
            ? 'YouTube rate-limited this server IP (429 / Bot Check). Switch to Local Video Upload or run the one-click yt-dlp command.'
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
 * Proxies chunked video/audio/thumbnail streams to client-side FFmpeg.wasm with same-origin CORP headers.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const rawInput = searchParams.get('id') || searchParams.get('url') || '';
  const typeParam = (searchParams.get('type') || 'muxed') as
    | 'muxed'
    | 'video'
    | 'audio'
    | 'thumbnail';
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

  // Thumbnail download proxy (avoids browser cross-origin download barriers & falls back cleanly)
  if (typeParam === 'thumbnail') {
    const candidates = [
      `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`,
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    ];

    for (const thumbUrl of candidates) {
      const thumbRes = await fetch(thumbUrl, { headers: REQUEST_HEADERS });
      if (thumbRes.ok && thumbRes.body) {
        return new NextResponse(thumbRes.body, {
          status: 200,
          headers: {
            'Content-Type': thumbRes.headers.get('Content-Type') || 'image/jpeg',
            'Content-Disposition': `attachment; filename="yt_${videoId}_thumbnail.jpg"`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Cache-Control': 'public, max-age=3600',
          },
        });
      }
    }

    return NextResponse.json({ error: 'Thumbnail unavailable for this video.' }, { status: 404 });
  }

  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const targetHeight = HEIGHT_MAP[qualityParam] || 1080;

  try {
    const info = await ytdl.getInfo(watchUrl, {
      requestOptions: { headers: REQUEST_HEADERS },
    });

    const chosen = selectOptimalFormat(info.formats, typeParam, targetHeight);
    if (!chosen) {
      return NextResponse.json(
        {
          error: `No matching ${typeParam} stream available for ${qualityParam}.`,
          ytDlpCommand: buildYtDlpCutCommand(videoId, qualityParam, 'MP4', startParam, endParam),
        },
        { status: 404 }
      );
    }

    const rangeHeader = request.headers.get('range');
    const dlOptions: ytdl.downloadOptions = {
      format: chosen,
      highWaterMark: 1 << 20, // 1 MB chunk buffer
      requestOptions: {
        headers: {
          ...REQUEST_HEADERS,
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
      },
    };

    const nodeStream = ytdl.downloadFromInfo(info, dlOptions);

    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;

        const cleanup = () => {
          if (!closed) {
            closed = true;
            nodeStream.destroy();
          }
        };

        request.signal.addEventListener('abort', () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        });

        nodeStream.on('data', (chunk: Buffer) => {
          if (!closed) {
            controller.enqueue(new Uint8Array(chunk));
          }
        });

        nodeStream.on('end', () => {
          if (!closed) {
            closed = true;
            controller.close();
          }
        });

        nodeStream.on('error', (err: Error) => {
          if (!closed) {
            closed = true;
            controller.error(err);
          }
        });
      },
      cancel() {
        nodeStream.destroy();
      },
    });

    const mimeBase =
      chosen.mimeType?.split(';')[0] ||
      (typeParam === 'audio' ? 'audio/mp4' : 'video/mp4');
    const ext = chosen.container || (typeParam === 'audio' ? 'm4a' : 'mp4');

    const responseHeaders: Record<string, string> = {
      'Content-Type': mimeBase,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Selected-Resolution': chosen.qualityLabel || `${chosen.height || 0}p`,
      'X-Selected-Container': ext,
      'X-Has-Audio': String(Boolean(chosen.hasAudio)),
      'X-Has-Video': String(Boolean(chosen.hasVideo)),
    };

    if (chosen.contentLength && !rangeHeader) {
      responseHeaders['Content-Length'] = chosen.contentLength;
    }

    return new NextResponse(webStream, {
      status: rangeHeader ? 206 : 200,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Stream extraction failed';
    const rateLimited = isRateLimitOrBotError(errMsg);
    return NextResponse.json(
      {
        error: rateLimited
          ? 'YouTube blocked or rate-limited datacenter stream proxy. Upload a local video file or run the exact millisecond yt-dlp command below.'
          : errMsg,
        rateLimited,
        ytDlpCommand: buildYtDlpCommand(videoId, qualityParam, startParam, endParam),
      },
      { status: rateLimited ? 429 : 502 }
    );
  }
}
