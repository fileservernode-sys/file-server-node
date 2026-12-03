-- =============================================================================
-- PHASE 24.2: RECORDING INFRASTRUCTURE, SCHEMA & QUOTA FOUNDATION
-- Migration: 20261203220000_add_camera_recording_schema_and_quota_foundation
-- Objective:
--   1. Align EntitlementCode / EntitlementValueType / CameraAuditEventType /
--      CameraUsageCategory enums with Camera & Recording contracts.
--   2. Add PlanEntitlement.bigIntValue for >2GB recording byte quotas without
--      32-bit INT overflow or altering existing Storage entitlements.
--   3. Create the 7 foundational recording metadata, storage object, upload
--      attempt, retention policy, quota state, and usage ledger tables.
--
-- Safety: 100% additive, non-destructive. Existing enum ordinals appended only.
-- DO NOT APPLY TO LIVE, STAGING, OR PRODUCTION DATABASES WITHOUT REVIEW.
-- =============================================================================

-- 1. Extend EntitlementDefinition enums cleanly
ALTER TABLE `EntitlementDefinition`
    MODIFY COLUMN `code` ENUM(
        'MAX_SERVERS',
        'PRIORITY_RELAY',
        'MAX_CAMERAS',
        'CAMERA_STREAMING',
        'CAMERA_RECORDING',
        'CAMERA_RECORDING_STORAGE_BYTES',
        'CAMERA_RECORDING_RETENTION_DAYS',
        'CAMERA_MAX_RECORDING_CAMERAS'
    ) NOT NULL,
    MODIFY COLUMN `valueType` ENUM('INTEGER', 'BIGINT', 'BOOLEAN') NOT NULL DEFAULT 'INTEGER';

-- 2. Extend PlanEntitlement with optional BigInt quota column
ALTER TABLE `PlanEntitlement`
    ADD COLUMN `bigIntValue` BIGINT NULL;

-- 3. Extend CameraAccessAuditEvent eventType enum with recording events
ALTER TABLE `CameraAccessAuditEvent`
    MODIFY COLUMN `eventType` ENUM(
        'CAMERA_REGISTERED',
        'CAMERA_UNLINKED',
        'CAMERA_CONFIG_UPDATED',
        'CAMERA_STARTED',
        'CAMERA_STOPPED',
        'VIEWING_SESSION_REQUESTED',
        'VIEWING_SESSION_STARTED',
        'VIEWING_SESSION_ENDED',
        'VIEWING_ACCESS_DENIED',
        'TURN_CREDENTIALS_ISSUED',
        'SIGNALING_AUTHENTICATED',
        'SIGNALING_AUTH_FAILED',
        'RECORDING_SESSION_CREATED',
        'RECORDING_SESSION_COMPLETED',
        'RECORDING_SESSION_FAILED',
        'RECORDING_UPLOAD_PRESIGNED',
        'RECORDING_SEGMENT_FINALIZED',
        'RECORDING_PLAYBACK_GRANTED',
        'RECORDING_DOWNLOAD_GRANTED',
        'RECORDING_DELETED',
        'RECORDING_RETENTION_PURGED',
        'RECORDING_ACCESS_DENIED',
        'RECORDING_QUOTA_EXCEEDED'
    ) NOT NULL;

-- 4. Extend CameraUsageRecord category enum with recording usage categories
ALTER TABLE `CameraUsageRecord`
    MODIFY COLUMN `category` ENUM(
        'STREAMING_SECONDS',
        'TURN_RELAY_BYTES',
        'STREAM_SESSION_COUNT',
        'ACTIVE_CAMERA_HOURS',
        'RECORDING_STORAGE_BYTES',
        'RECORDING_UPLOAD_BYTES',
        'RECORDING_PLAYBACK_BYTES',
        'RECORDING_MINUTES'
    ) NOT NULL;

-- 5. Create CameraRecordingSession table
CREATE TABLE `CameraRecordingSession` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `cameraInstanceId` VARCHAR(191) NULL,
    `deviceId` VARCHAR(191) NULL,
    `installationIdSnapshot` VARCHAR(191) NULL,
    `cameraNameSnapshot` VARCHAR(191) NULL,
    `captureGeneration` INTEGER NULL,
    `triggerSource` ENUM('MANUAL', 'SCHEDULE', 'MOTION') NOT NULL DEFAULT 'MANUAL',
    `status` ENUM('INITIALIZING', 'RECORDING', 'STOPPING', 'FINALIZING', 'COMPLETED', 'PARTIAL', 'FAILED', 'DELETING', 'DELETED') NOT NULL DEFAULT 'INITIALIZING',
    `resolutionSnapshot` VARCHAR(191) NULL,
    `fpsSnapshot` INTEGER NULL,
    `codecSnapshot` VARCHAR(191) NOT NULL DEFAULT 'H264',
    `audioIncluded` BOOLEAN NOT NULL DEFAULT false,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `endedAt` DATETIME(3) NULL,
    `lastSegmentAt` DATETIME(3) NULL,
    `totalDurationMs` BIGINT NOT NULL DEFAULT 0,
    `totalCommittedBytes` BIGINT NOT NULL DEFAULT 0,
    `segmentCount` INTEGER NOT NULL DEFAULT 0,
    `lastSequenceNumber` INTEGER NOT NULL DEFAULT 0,
    `maxDurationSeconds` INTEGER NOT NULL DEFAULT 3600,
    `retentionExpiresAt` DATETIME(3) NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `deletedAt` DATETIME(3) NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `CameraRecordingSession_idempotencyKey_key`(`idempotencyKey`),
    UNIQUE INDEX `rec_session_id_user_uniq`(`id`, `userId`),
    INDEX `rec_session_user_status_start_idx`(`userId`, `status`, `startedAt`),
    INDEX `rec_session_cam_start_idx`(`cameraInstanceId`, `startedAt`),
    INDEX `rec_session_device_idx`(`deviceId`),
    INDEX `rec_session_status_lease_idx`(`status`, `leaseExpiresAt`),
    INDEX `rec_session_retention_status_idx`(`retentionExpiresAt`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 6. Create CameraRecordingSegment table
CREATE TABLE `CameraRecordingSegment` (
    `id` VARCHAR(191) NOT NULL,
    `recordingSessionId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `sequenceNumber` INTEGER NOT NULL,
    `status` ENUM('RESERVED', 'UPLOADING', 'UPLOADED_UNVERIFIED', 'READY', 'FAILED', 'ORPHANED', 'DELETING', 'DELETED') NOT NULL DEFAULT 'RESERVED',
    `startedAt` DATETIME(3) NOT NULL,
    `endedAt` DATETIME(3) NULL,
    `durationMs` INTEGER NOT NULL DEFAULT 0,
    `startPtsUs` BIGINT NULL,
    `endPtsUs` BIGINT NULL,
    `keyframeCount` INTEGER NOT NULL DEFAULT 0,
    `codecProfileLevel` VARCHAR(191) NULL,
    `containerFormat` VARCHAR(191) NOT NULL DEFAULT 'FMP4_H264',
    `expectedMaxBytes` BIGINT NOT NULL DEFAULT 0,
    `verifiedBytes` BIGINT NULL,
    `sha256Hex` VARCHAR(64) NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `deletedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `CameraRecordingSegment_idempotencyKey_key`(`idempotencyKey`),
    UNIQUE INDEX `rec_segment_id_user_uniq`(`id`, `userId`),
    UNIQUE INDEX `rec_segment_session_seq_uniq`(`recordingSessionId`, `sequenceNumber`),
    INDEX `rec_segment_user_status_upd_idx`(`userId`, `status`, `updatedAt`),
    INDEX `rec_segment_session_status_idx`(`recordingSessionId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 7. Create RecordingStorageObject table
CREATE TABLE `RecordingStorageObject` (
    `id` VARCHAR(191) NOT NULL,
    `segmentId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `storageProvider` ENUM('UNCONFIGURED', 'AWS_S3', 'CLOUDFLARE_R2', 'S3_COMPATIBLE') NOT NULL DEFAULT 'UNCONFIGURED',
    `region` VARCHAR(64) NOT NULL,
    `bucketName` VARCHAR(128) NOT NULL,
    `objectKey` VARCHAR(320) NOT NULL,
    `objectVersionId` VARCHAR(191) NULL,
    `etag` VARCHAR(191) NULL,
    `verifiedChecksumSha256Base64` VARCHAR(64) NULL,
    `contentType` VARCHAR(64) NOT NULL DEFAULT 'video/mp4',
    `sizeBytes` BIGINT NOT NULL DEFAULT 0,
    `encryptionMode` ENUM('NONE', 'PROVIDER_SSE_S3', 'PROVIDER_SSE_KMS', 'ENVELOPE_AES_GCM') NOT NULL DEFAULT 'NONE',
    `kmsKeyId` VARCHAR(191) NULL,
    `keyVersion` INTEGER NOT NULL DEFAULT 1,
    `dekEnvelopeCiphertext` TEXT NULL,
    `status` ENUM('PENDING_PUT', 'STORED', 'DELETE_PENDING', 'DELETED', 'DELETE_FAILED') NOT NULL DEFAULT 'PENDING_PUT',
    `deleteRetryCount` INTEGER NOT NULL DEFAULT 0,
    `lastDeleteError` VARCHAR(512) NULL,
    `deletedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `RecordingStorageObject_segmentId_key`(`segmentId`),
    UNIQUE INDEX `rec_storage_obj_seg_user_uniq`(`segmentId`, `userId`),
    UNIQUE INDEX `rec_storage_obj_provider_bucket_key_uniq`(`storageProvider`, `bucketName`, `objectKey`),
    INDEX `rec_storage_obj_status_retry_idx`(`status`, `deleteRetryCount`),
    INDEX `rec_storage_obj_user_status_idx`(`userId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 8. Create RecordingUploadAttempt table
CREATE TABLE `RecordingUploadAttempt` (
    `id` VARCHAR(191) NOT NULL,
    `segmentId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `deviceId` VARCHAR(191) NULL,
    `attemptNumber` INTEGER NOT NULL,
    `uploadProtocol` ENUM('PRESIGNED_SINGLE_PUT', 'PRESIGNED_MULTIPART') NOT NULL DEFAULT 'PRESIGNED_SINGLE_PUT',
    `multipartUploadId` VARCHAR(191) NULL,
    `presignedIssuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `presignedExpiresAt` DATETIME(3) NOT NULL,
    `status` ENUM('ISSUED', 'IN_PROGRESS', 'SUCCEEDED', 'EXPIRED', 'FAILED', 'CANCELLED') NOT NULL DEFAULT 'ISSUED',
    `reportedBytes` BIGINT NULL,
    `failureCode` VARCHAR(128) NULL,
    `completedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `rec_upload_attempt_seg_num_uniq`(`segmentId`, `attemptNumber`),
    INDEX `rec_upload_attempt_status_exp_idx`(`status`, `presignedExpiresAt`),
    INDEX `rec_upload_attempt_user_status_idx`(`userId`, `status`),
    INDEX `rec_upload_attempt_device_idx`(`deviceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 9. Create RecordingRetentionPolicy table
CREATE TABLE `RecordingRetentionPolicy` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `cameraInstanceId` VARCHAR(191) NULL,
    `policyScopeKey` VARCHAR(191) NOT NULL DEFAULT 'ACCOUNT_DEFAULT',
    `entitledMaxRetentionDays` INTEGER NOT NULL DEFAULT 0,
    `configuredRetentionDays` INTEGER NOT NULL DEFAULT 0,
    `quotaFullBehavior` ENUM('STOP_RECORDING', 'FIFO_OVERWRITE') NOT NULL DEFAULT 'STOP_RECORDING',
    `legalHold` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `rec_retention_user_scope_uniq`(`userId`, `policyScopeKey`),
    INDEX `rec_retention_camera_idx`(`cameraInstanceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 10. Create UserRecordingQuotaState table
CREATE TABLE `UserRecordingQuotaState` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `committedBytes` BIGINT NOT NULL DEFAULT 0,
    `reservedBytes` BIGINT NOT NULL DEFAULT 0,
    `lastReconciledAt` DATETIME(3) NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `UserRecordingQuotaState_userId_key`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 11. Create RecordingUsageLedger table
CREATE TABLE `RecordingUsageLedger` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `recordingSessionId` VARCHAR(191) NULL,
    `segmentId` VARCHAR(191) NULL,
    `entryType` ENUM('RESERVE', 'COMMIT_ADJUST', 'RESERVATION_RELEASE', 'USER_DELETE_RELEASE', 'RETENTION_PURGE_RELEASE', 'ORPHAN_RECLAIM', 'RECONCILIATION_ADJUST') NOT NULL,
    `deltaCommittedBytes` BIGINT NOT NULL DEFAULT 0,
    `deltaReservedBytes` BIGINT NOT NULL DEFAULT 0,
    `committedBalanceAfter` BIGINT NOT NULL,
    `reservedBalanceAfter` BIGINT NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `verificationSource` VARCHAR(64) NULL,
    `reason` VARCHAR(255) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `RecordingUsageLedger_idempotencyKey_key`(`idempotencyKey`),
    INDEX `rec_ledger_user_created_idx`(`userId`, `createdAt`),
    INDEX `rec_ledger_session_idx`(`recordingSessionId`),
    INDEX `rec_ledger_segment_idx`(`segmentId`),
    INDEX `rec_ledger_type_created_idx`(`entryType`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 12. Add Foreign Keys (Preserve tenant history via RESTRICT on User and SET NULL on Camera/Device unlinking)
ALTER TABLE `CameraRecordingSession`
    ADD CONSTRAINT `CameraRecordingSession_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `CameraRecordingSession`
    ADD CONSTRAINT `CameraRecordingSession_cameraInstanceId_fkey`
    FOREIGN KEY (`cameraInstanceId`) REFERENCES `CameraInstance`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `CameraRecordingSession`
    ADD CONSTRAINT `CameraRecordingSession_deviceId_fkey`
    FOREIGN KEY (`deviceId`) REFERENCES `Device`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `CameraRecordingSegment`
    ADD CONSTRAINT `CameraRecordingSegment_recordingSessionId_userId_fkey`
    FOREIGN KEY (`recordingSessionId`, `userId`) REFERENCES `CameraRecordingSession`(`id`, `userId`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `RecordingStorageObject`
    ADD CONSTRAINT `RecordingStorageObject_segmentId_userId_fkey`
    FOREIGN KEY (`segmentId`, `userId`) REFERENCES `CameraRecordingSegment`(`id`, `userId`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `RecordingUploadAttempt`
    ADD CONSTRAINT `RecordingUploadAttempt_segmentId_userId_fkey`
    FOREIGN KEY (`segmentId`, `userId`) REFERENCES `CameraRecordingSegment`(`id`, `userId`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `RecordingUploadAttempt`
    ADD CONSTRAINT `RecordingUploadAttempt_deviceId_fkey`
    FOREIGN KEY (`deviceId`) REFERENCES `Device`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `RecordingRetentionPolicy`
    ADD CONSTRAINT `RecordingRetentionPolicy_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `RecordingRetentionPolicy`
    ADD CONSTRAINT `RecordingRetentionPolicy_cameraInstanceId_fkey`
    FOREIGN KEY (`cameraInstanceId`) REFERENCES `CameraInstance`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `UserRecordingQuotaState`
    ADD CONSTRAINT `UserRecordingQuotaState_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `RecordingUsageLedger`
    ADD CONSTRAINT `RecordingUsageLedger_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `RecordingUsageLedger`
    ADD CONSTRAINT `RecordingUsageLedger_recordingSessionId_fkey`
    FOREIGN KEY (`recordingSessionId`) REFERENCES `CameraRecordingSession`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `RecordingUsageLedger`
    ADD CONSTRAINT `RecordingUsageLedger_segmentId_fkey`
    FOREIGN KEY (`segmentId`) REFERENCES `CameraRecordingSegment`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
