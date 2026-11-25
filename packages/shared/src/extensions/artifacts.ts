/** Artifact store (SPEC §17.5, §17.4): run outputs (screenshots, reports, logs) — local FS first, S3/MinIO later. */
import type { Extension } from './registry.js';

export interface ArtifactStoreCapabilities {
  /** Largest object accepted, in bytes. */
  maxBytes: number;
  /** Can hand out time-limited direct URLs. */
  signedUrls: boolean;
}

export interface ArtifactPut {
  /** Store-independent key, e.g. `<run_id>/<name>`. */
  key: string;
  mime: string;
  data: AsyncIterable<Uint8Array> | Uint8Array;
  /** A lower limit than `capabilities.maxBytes` for this object (e.g. what is left of a run's quota). */
  maxBytes?: number;
}

export interface StoredArtifact {
  /** Opaque reference for `get`/`delete` (saved as `artifact.store_ref`). */
  storeRef: string;
  size: number;
  /** Hex sha256 of the content. */
  sha256: string;
}

export interface ArtifactStore extends Extension<ArtifactStoreCapabilities> {
  readonly name: string;
  /** Stores the content; more than `maxBytes` → rejects without keeping a partial object. */
  put(input: ArtifactPut): Promise<StoredArtifact>;
  /** Content stream, or null when missing. */
  get(storeRef: string): Promise<AsyncIterable<Uint8Array> | null>;
  delete(storeRef: string): Promise<boolean>;
}
