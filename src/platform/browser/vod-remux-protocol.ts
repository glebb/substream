/** Worker boundary for packet-copy remuxing of browser VOD sources. */
export const VOD_REMUX_MAX_CHUNK_BYTES = 8 * 1024 * 1024;
export const VOD_REMUX_MAX_AUDIO_TRACKS = 12;

export const VOD_REMUX_AUDIO_MIME_CODECS = {
  aac: "mp4a.40.2", opus: "opus", flac: "flac", mp3: "mp3",
  ac3: "ac-3", eac3: "ec-3", dts: "dtsc",
} as const;
export type VodRemuxAudioCodec = keyof typeof VOD_REMUX_AUDIO_MIME_CODECS;
export const VOD_REMUX_AUDIO_LABELS = ["AAC", "OPUS", "FLAC", "MP3", "AC3", "EAC3", "DTS", "VORBIS", "PCM", "unknown"] as const;
export type VodRemuxAudioLabel = typeof VOD_REMUX_AUDIO_LABELS[number];

/** Provider media is read with bounded HTTP ranges; a local file is read in place on the device. */
export type VodRemuxStartSource = { url: string; file?: undefined } | { file: Blob; url?: undefined };

export type VodRemuxStartRequest = {
  type: "start"; startSeconds: number; audioTrackId?: number; supportedAudioCodecs?: VodRemuxAudioCodec[]; forceDolbyAac?: boolean;
  /** False keeps unsupported Dolby audio an error so the caller can use a native player instead of software conversion. */
  allowAudioConversion?: boolean;
  /** Reject Matroska Dolby Vision tracks, which MSE would decode as plain HEVC with wrong colours. */
  rejectDolbyVision?: boolean;
  /** Emit separate video-only and audio-only fragmented MP4 streams for two SourceBuffers. */
  splitTracks?: boolean;
  /** Bytes per provider range request, with read-ahead (256 KiB to 16 MiB; default 2 MiB without read-ahead). */
  rangeRequestBytes?: number;
  /** Let read-ahead grow with measured speed up to this size (at most 16 MiB). */
  maxRangeRequestBytes?: number;
} & VodRemuxStartSource;

export type VodRemuxWorkerRequest =
  | VodRemuxStartRequest
  | { type: "ack" }
  | { type: "dispose" };

export interface VodRemuxAudioTrack {
  id: number;
  label: string;
  language: string;
}

export type VodRemuxFailureReason =
  | "cors-range"
  | "provider-redirect"
  | "provider-timeout"
  | "range-unsupported"
  | "range-metadata"
  | "range-invalid"
  | "unsupported-video"
  | "unsupported-audio"
  | "invalid-media"
  | "processing-failed";

export type VodRemuxWorkerResponse =
  | { type: "metadata"; durationSeconds: number | null; sourceBytes?: number; mimeType: string; audioMimeType?: string; audioTracks: VodRemuxAudioTrack[]; selectedAudioTrackId: number; audioProcessing?: "copy" | "dolby-to-aac" }
  /** `track: "audio"` marks the audio-only stream in split-track mode; otherwise the chunk is video or muxed. */
  | { type: "chunk"; buffer: ArrayBuffer; track?: "audio" }
  | { type: "progress"; phase: "downloading" | "remuxing" | "waiting"; downloadedBytes?: number; requestBytes?: number }
  | { type: "end" }
  | { type: "error"; reason: VodRemuxFailureReason; audioCodec?: VodRemuxAudioLabel };

export interface VodRemuxWorkerPort {
  postMessage(message: VodRemuxWorkerRequest, transfer?: Transferable[]): void;
  addEventListener(type: "message" | "error", listener: EventListener): void;
  removeEventListener(type: "message" | "error", listener: EventListener): void;
  terminate(): void;
}
