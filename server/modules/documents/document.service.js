const crypto = require('crypto');
const env = require('../../config/env');
const AppError = require('../common/errors/AppError');
const { getStorageAdapter } = require('./storage.adapter');
const { validateUploadedDocument } = require('./document.validation');
const { scanDocument } = require('./malware-scanner');
const { cleanupTempFile } = require('./uploadMiddleware');
const documentRepo = require('./document.repository');

/**
 * Strip internal storage paths/keys from API responses.
 */
const toPublicDocumentDTO = (doc) => {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: String(obj._id),
    candidateProfileId: String(obj.candidateProfileId),
    documentType: obj.documentType,
    originalFilename: obj.originalFilename,
    mimeType: obj.mimeType,
    fileSize: obj.fileSize,
    checksum: obj.checksum,
    uploadStatus: obj.uploadStatus,
    processingStatus: obj.processingStatus,
    securityStatus: obj.securityStatus,
    retentionExpiresAt: obj.retentionExpiresAt,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
  };
};

/**
 * Phase 1, OUTSIDE any database transaction (audit P-8): validate the upload, malware-scan it
 * and store the bytes under a fresh private key. Slow file I/O and the scan no longer hold a
 * transaction open (which also serialised parallel uploads), and a transaction retry can no
 * longer re-read a temp file that the first attempt already moved.
 * Always consumes the temp file. On failure nothing is left behind.
 */
const prepareCandidateDocument = async ({ candidateProfileId, documentType, file }) => {
  if (!file) {
    throw new AppError(400, `No ${documentType.toLowerCase()} file uploaded`, 'DOCUMENT_REQUIRED');
  }
  const storageAdapter = getStorageAdapter();
  try {
    const { sanitizedName, ext, checksum } = await validateUploadedDocument({
      filePath: file.path,
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size,
      maxSizeBytes: env.MAX_DOCUMENT_SIZE_BYTES,
    });

    // Malware scan (rejects with 422 MALWARE_DETECTED / 503 fail-closed before anything is stored)
    let securityStatus = 'SIGNATURE_VERIFIED_NO_AV';
    if (env.MALWARE_SCAN_ENABLED) {
      await scanDocument({ filePath: file.path, ext });
      securityStatus = 'MALWARE_SCANNED_CLEAN';
    }

    const storedFilename = `${crypto.randomUUID()}${ext}`;
    const storageKey = `${String(candidateProfileId)}/${documentType.toLowerCase()}/${storedFilename}`;
    await storageAdapter.putFromTempFile(file.path, storageKey);
    return {
      documentType,
      sanitizedName,
      checksum,
      securityStatus,
      storedFilename,
      storageKey,
      mimeType: file.mimetype,
      fileSize: file.size,
      storageProvider: storageAdapter.provider,
    };
  } catch (err) {
    await cleanupTempFile(file.path);
    throw err;
  }
};

/**
 * Phase 2, INSIDE the caller's transaction: database work only (safe to retry). Reuses an
 * identical earlier upload (pointing it at the fresh bytes if its own file was lost, e.g. on an
 * ephemeral disk); otherwise records the new document. Returns `unusedStorageKey` when the
 * freshly stored object is not referenced, for the caller to delete after commit.
 */
const persistPreparedDocument = async ({ candidateProfileId, userId, prepared, session = null }) => {
  const storageAdapter = getStorageAdapter();
  const existing = await documentRepo.findByChecksum(
    { candidateProfileId, documentType: prepared.documentType, checksum: prepared.checksum },
    session
  );
  if (existing) {
    let doc = existing;
    let unusedStorageKey = prepared.storageKey;
    if (!(await storageAdapter.exists(existing.storageKey))) {
      doc = (await documentRepo.setStorageKey(existing._id, prepared.storageKey, session)) || existing;
      unusedStorageKey = null;
    }
    if (
      prepared.securityStatus === 'MALWARE_SCANNED_CLEAN' &&
      existing.securityStatus !== 'MALWARE_SCANNED_CLEAN' &&
      existing.securityStatus !== 'QUARANTINED'
    ) {
      // Same bytes, now verified clean: upgrade the earlier unscanned record.
      doc = (await documentRepo.markSecurityStatus(existing._id, prepared.securityStatus, session)) || doc;
    }
    return { document: doc, deduplicated: true, unusedStorageKey };
  }

  const retentionExpiresAt = new Date(Date.now() + env.DOCUMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const doc = await documentRepo.createDocument(
    {
      candidateProfileId,
      userId,
      documentType: prepared.documentType,
      originalFilename: prepared.sanitizedName,
      storedFilename: prepared.storedFilename,
      mimeType: prepared.mimeType,
      fileSize: prepared.fileSize,
      storageProvider: prepared.storageProvider,
      storageKey: prepared.storageKey,
      checksum: prepared.checksum,
      uploadStatus: 'VALIDATED',
      processingStatus: 'PENDING_ANALYSIS',
      securityStatus: prepared.securityStatus,
      retentionExpiresAt,
    },
    session
  );
  return { document: doc, deduplicated: false, unusedStorageKey: null };
};

/** Delete a prepared object that no committed record references (best effort). */
const discardStoredObject = async (storageKey) => {
  if (!storageKey) return;
  await getStorageAdapter()
    .deleteObject(storageKey)
    .catch(() => {});
};

/**
 * Run phase 1, then `persist(prepared)` (typically a transaction calling
 * persistPreparedDocument plus the caller's own writes), then clean up: the fresh object is
 * deleted if the transaction failed or did not reference it.
 */
const storeAndPersistDocument = async ({ candidateProfileId, documentType, file, persist }) => {
  const prepared = await prepareCandidateDocument({ candidateProfileId, documentType, file });
  let result;
  try {
    result = await persist(prepared);
  } catch (err) {
    await discardStoredObject(prepared.storageKey);
    throw err;
  }
  await discardStoredObject(result?.unusedStorageKey);
  return result;
};

/**
 * Validate, deduplicate, store privately, and persist document metadata (single call).
 * Kept for callers without their own transaction; prefer storeAndPersistDocument.
 */
const storeCandidateDocument = async ({ candidateProfileId, userId, documentType, file, session = null }) => {
  const { document, deduplicated } = await storeAndPersistDocument({
    candidateProfileId,
    documentType,
    file,
    persist: (prepared) => persistPreparedDocument({ candidateProfileId, userId, prepared, session }),
  });
  return { document, deduplicated };
};

/**
 * Generate a short-lived signed download URL for an owned document.
 */
const getSignedDownloadUrl = async ({ documentId, userId }) => {
  const doc = await documentRepo.findByIdAndUser(documentId, userId);
  if (!doc) {
    throw new AppError(404, 'Document not found', 'DOCUMENT_NOT_FOUND');
  }
  const storageAdapter = getStorageAdapter();
  const { expires, sig } = storageAdapter.createSignedDownloadParams({
    documentId: String(doc._id),
    userId,
  });

  return {
    documentId: String(doc._id),
    downloadUrl: `/api/v1/documents/${doc._id}/download?expires=${expires}&sig=${sig}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
};

/**
 * Stream a document after verifying ownership and optional signed parameters.
 */
const getDocumentStream = async ({ documentId, userId, expires, sig }) => {
  const doc = await documentRepo.findByIdAndUser(documentId, userId);
  if (!doc) {
    throw new AppError(404, 'Document not found', 'DOCUMENT_NOT_FOUND');
  }

  const storageAdapter = getStorageAdapter();
  if (expires !== undefined || sig !== undefined) {
    const valid = storageAdapter.verifySignedDownloadParams({
      documentId: String(doc._id),
      userId,
      expires,
      sig,
    });
    if (!valid) {
      throw new AppError(403, 'Signed download link is invalid or expired', 'INVALID_SIGNED_URL');
    }
  }

  const stream = await storageAdapter.getReadStream(doc.storageKey);
  return { doc, stream };
};

/**
 * Soft-delete document record and remove underlying private object.
 */
const deleteDocument = async ({ documentId, userId }) => {
  const doc = await documentRepo.findByIdAndUser(documentId, userId);
  if (!doc) {
    throw new AppError(404, 'Document not found', 'DOCUMENT_NOT_FOUND');
  }
  await documentRepo.markDeleted(documentId, userId);
  await getStorageAdapter().deleteObject(doc.storageKey);
  return { deleted: true, documentId: String(doc._id) };
};

module.exports = {
  toPublicDocumentDTO,
  storeCandidateDocument,
  prepareCandidateDocument,
  persistPreparedDocument,
  storeAndPersistDocument,
  getSignedDownloadUrl,
  getDocumentStream,
  deleteDocument,
};
