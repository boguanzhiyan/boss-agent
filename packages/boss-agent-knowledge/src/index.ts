export {
  KnowledgeService,
  KnowledgeServiceError,
  type KnowledgeDocumentView,
  type KnowledgeDocStatus,
  type IngestResult,
  type DocumentListQuery,
  type KnowledgeChunkView,
  type SearchHit,
  type SearchResult,
  type KnowledgeErrorCode,
} from './knowledge-service.js'
export {
  SpaceService,
  type KnowledgeSpaceView,
  type SpaceMemberView,
  type SpaceRole,
} from './space-service.js'
export {
  type KnowledgeAuditHook,
  type SpaceMemberChangeRole,
} from './audit-hook.js'
export {
  JobRepository,
  type KnowledgeJobView,
  type KnowledgeJobStatus,
} from './job-repository.js'
export {
  KnowledgeFilesService,
  KnowledgeFileError,
  ALLOWED_UPLOAD_EXTENSIONS,
  type IngestAsyncInput,
  type IngestAsyncResult,
  type WorkerProcessResult,
  type KnowledgeFileErrorCode,
} from './files-service.js'
export {
  KnowledgeWorker,
  type KnowledgeWorkerDeps,
  type WorkerTickReport,
} from './knowledge-worker.js'
export {
  RebuildIndexService,
  type RebuildPlanResult,
} from './rebuild-index.js'
export {
  parseWithProvider,
  TextParserProvider,
  PdfParserProvider,
  DocxParserProvider,
  XlsxParserProvider,
  RejectImageParserProvider,
  ParserProviderError,
  type ParserProvider,
  type ParserResult,
  type ParsedSection,
} from './parser-providers.js'
export {
  OpenAiCompatibleEmbeddingProvider,
  DoubaoMultimodalEmbeddingProvider,
  resolveEmbeddingProviderKind,
  encodeVector,
  decodeVector,
  cosineSimilarity,
  type EmbeddingProvider,
  type EmbeddingProviderConfig,
  type DoubaoMultimodalEmbeddingProviderConfig,
  type EmbeddingProviderKind,
} from './embedding-provider.js'
export {
  bindContextResolver,
  createKnowledgeContext,
  assertTrusted,
  KnowledgeContextError,
  type TrustedKnowledgeContext,
  type ContextResolverToken,
} from './context.js'
export { parseDocument, extractHtmlText, KnowledgeParseError, type KnowledgeParseErrorCode } from './parsers.js'
export { chunkText, chunkId, type Chunk } from './chunker.js'
export {
  buildKnowledgeFallbackAnswer,
  createHttpReviewer,
  isPureBoundaryAnswer,
  parseReviewVerdict,
  type HttpReviewerConfig,
  type ReviewDimension,
  type ReviewEvidenceHit,
  type ReviewOutcome,
  type Reviewer,
  type ReviewerInput,
} from './answer-review.js'
export {
  checkDataAnswerFidelity,
  type DataFidelityOutcome,
  type DataQueryTrace,
} from './data-answer-fidelity.js'
export { tokenizeForIndex, tokenizeForQuery } from './tokenizer.js'
