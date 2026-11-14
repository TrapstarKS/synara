import { Schema } from "effect";
import { boundedTrimmedNonEmptyString, IsoDateTime, NonNegativeInt } from "./baseSchemas";

export const StorageCategoryId = Schema.Literals([
  "worktrees",
  "conversations",
  "logs",
  "caches",
  "snapshots",
  "other",
]);
export type StorageCategoryId = typeof StorageCategoryId.Type;

export const StorageProtectionReason = Schema.Literals([
  "active",
  "unowned",
  "dirty",
  "detached",
  "locked",
  "recent",
  "read-only",
  "unavailable",
]);
export type StorageProtectionReason = typeof StorageProtectionReason.Type;

export const ServerStorageUsageInput = Schema.Struct({
  inactiveDays: Schema.Literals([30, 60, 90]),
});
export type ServerStorageUsageInput = typeof ServerStorageUsageInput.Type;

export const ServerStorageItem = Schema.Struct({
  id: Schema.String,
  category: StorageCategoryId,
  name: Schema.String,
  path: Schema.String,
  bytes: NonNegativeInt,
  lastModifiedAt: Schema.NullOr(IsoDateTime),
  canDelete: Schema.Boolean,
  reason: Schema.NullOr(StorageProtectionReason),
});
export type ServerStorageItem = typeof ServerStorageItem.Type;

export const ServerStorageUsageResult = Schema.Struct({
  scanId: Schema.String,
  scannedAt: IsoDateTime,
  inactiveDays: Schema.Literals([30, 60, 90]),
  rootPath: Schema.String,
  totalBytes: NonNegativeInt,
  reclaimableBytes: NonNegativeInt,
  categories: Schema.Array(
    Schema.Struct({
      id: StorageCategoryId,
      totalBytes: NonNegativeInt,
      reclaimableBytes: NonNegativeInt,
      itemCount: NonNegativeInt,
    }),
  ),
  items: Schema.Array(ServerStorageItem),
  truncated: Schema.Boolean,
});
export type ServerStorageUsageResult = typeof ServerStorageUsageResult.Type;

export const ServerStorageCleanupInput = Schema.Struct({
  scanId: boundedTrimmedNonEmptyString(64),
  itemIds: Schema.Array(boundedTrimmedNonEmptyString(64))
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(500)),
});
export type ServerStorageCleanupInput = typeof ServerStorageCleanupInput.Type;

export const ServerStorageCleanupResult = Schema.Struct({
  deletedIds: Schema.Array(Schema.String),
  skippedIds: Schema.Array(Schema.String),
  freedBytes: NonNegativeInt,
});
export type ServerStorageCleanupResult = typeof ServerStorageCleanupResult.Type;
