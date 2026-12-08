export type OutputFormat = 'MP4' | 'WEBM' | 'MP3' | 'WAV' | 'GIF';
export type VideoResolution = '1080p' | '720p' | '480p' | '360p';
export type AudioBitrate = '128k' | '256k' | '320k';

export const STANDARD_RESOLUTIONS: readonly VideoResolution[] = [
  '1080p',
  '720p',
  '480p',
  '360p',
] as const;

export const HEIGHT_MAP: Record<VideoResolution, number> = {
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
  '360p': 360,
};

export const AUDIO_BITRATES: readonly { value: AudioBitrate; label: string }[] = [
  { value: '128k', label: '128 kbps · Standard' },
  { value: '256k', label: '256 kbps · High' },
  { value: '320k', label: '320 kbps · Max' },
] as const;

/**
 * Extract 11-character YouTube Video ID from watch?v=, youtu.be/, shorts/, embed/, live/, or raw ID.
 */
export function extractYouTubeId(input: string): string | null {
  const trimmed = (input || '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const regExp =
    /(?:youtube\.com\/(?:[^/]+\/.+\/|(?:v|e(?:mbed)?|shorts|live)\/|.*[?&]v=)|youtu\.be\/)([^"&?/\s]{11})/;
  const match = trimmed.match(regExp);
  return match ? match[1] : null;
}

/**
 * Format seconds into MM:SS.mmm with exact millisecond precision.
 */
export function formatTimeMs(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) totalSeconds = 0;
  const totalMs = Math.round(totalSeconds * 1000);
  const mins = Math.floor(totalMs / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;

  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(ms).padStart(3, '0');
  return `${mm}:${ss}.${mmm}`;
}

/**
 * Parse MM:SS.mmm, HH:MM:SS.mmm, or raw float seconds into seconds.
 */
export function parseTimeMs(inputStr: string): number {
  const clean = String(inputStr || '').trim();
  if (!clean) return Number.NaN;

  if (/^\d+(\.\d+)?$/.test(clean)) {
    return Number.parseFloat(clean);
  }

  const parts = clean.split(':');
  if (parts.length === 2) {
    const mins = Number.parseInt(parts[0], 10);
    const secs = Number.parseFloat(parts[1]);
    if (!Number.isNaN(mins) && !Number.isNaN(secs) && mins >= 0 && secs >= 0 && secs < 60) {
      return mins * 60 + secs;
    }
  } else if (parts.length === 3) {
    const hrs = Number.parseInt(parts[0], 10);
    const mins = Number.parseInt(parts[1], 10);
    const secs = Number.parseFloat(parts[2]);
    if (
      !Number.isNaN(hrs) &&
      !Number.isNaN(mins) &&
      !Number.isNaN(secs) &&
      hrs >= 0 &&
      mins >= 0 &&
      mins < 60 &&
      secs >= 0 &&
      secs < 60
    ) {
      return hrs * 3600 + mins * 60 + secs;
    }
  }

  return Number.NaN;
}

export function sanitizeFilename(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'clip'
  );
}

export function buildYtDlpCutCommand(
  videoId: string,
  quality: VideoResolution = '1080p',
  format: OutputFormat = 'MP4',
  startSec?: number,
  endSec?: number
): string {
  const height = HEIGHT_MAP[quality] || 1080;
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const hasRange =
    typeof startSec === 'number' &&
    typeof endSec === 'number' &&
    Number.isFinite(startSec) &&
    Number.isFinite(endSec) &&
    endSec > startSec;

  const sectionFlags = hasRange
    ? `--download-sections "*${startSec!.toFixed(3)}-${endSec!.toFixed(3)}" --force-keyframes-at-cuts `
    : '';
  const rangeTag = hasRange
    ? `_${formatTimeMs(startSec!).replace(/[:.]/g, '-')}_to_${formatTimeMs(endSec!).replace(/[:.]/g, '-')}`
    : '';

  if (format === 'MP3' || format === 'WAV') {
    const audioFmt = format.toLowerCase();
    return `yt-dlp -f "bestaudio" -x --audio-format ${audioFmt} --audio-quality 0 ${sectionFlags}-o "clip_${videoId}${rangeTag}.%(ext)s" "${url}"`;
  }

  const outExt = format === 'WEBM' ? 'webm' : 'mp4';
  return `yt-dlp -f "bestvideo[height<=${height}]+bestaudio/best[height<=${height}]" --merge-output-format ${outExt} ${sectionFlags}-o "clip_${videoId}${rangeTag}_${quality}.%(ext)s" "${url}"`;
}

export function buildFfmpegCliCommand(
  startSec: number,
  endSec: number,
  format: OutputFormat,
  quality: VideoResolution,
  audioBitrate: AudioBitrate = '320k'
): string {
  const ss = startSec.toFixed(3);
  const to = endSec.toFixed(3);
  const height = HEIGHT_MAP[quality] || 1080;
  const ext = format.toLowerCase();

  if (format === 'MP3') {
    return `ffmpeg -ss ${ss} -to ${to} -i input.mp4 -vn -c:a libmp3lame -b:a ${audioBitrate} cut_${ss}_to_${to}.mp3`;
  }
  if (format === 'WAV') {
    return `ffmpeg -ss ${ss} -to ${to} -i input.mp4 -vn -c:a pcm_s16le cut_${ss}_to_${to}.wav`;
  }
  if (format === 'GIF') {
    const gifH = Math.min(480, height);
    return `ffmpeg -ss ${ss} -to ${to} -i input.mp4 -vf "fps=15,scale=-2:${gifH}:flags=lanczos" -loop 0 cut_${ss}_to_${to}.gif`;
  }
  if (format === 'WEBM') {
    return `ffmpeg -ss ${ss} -to ${to} -i input.mp4 -vf "scale=-2:'min(${height},ih)'" -c:v libvpx-vp9 -crf 30 -b:v 0 -c:a libopus cut_${quality}.webm`;
  }
  return `ffmpeg -ss ${ss} -to ${to} -i input.mp4 -vf "scale=-2:'min(${height},ih)'" -c:v libx264 -crf 18 -preset fast -c:a aac -b:a 192k cut_${quality}.${ext}`;
}

