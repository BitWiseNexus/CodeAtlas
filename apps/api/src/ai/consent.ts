/**
 * Whether code of this repository may be sent to the AI service. A public repository's
 * code is public anyway; for a private one the owner must have agreed first.
 */
export function allowsAiProcessing(repository: {
  isPrivate: boolean;
  aiProcessingAckAt: Date | null;
}): boolean {
  return !repository.isPrivate || repository.aiProcessingAckAt !== null;
}
