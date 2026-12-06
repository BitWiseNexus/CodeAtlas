import type { Db } from '../../lib/db.js';
import type { GithubInstallationInfo } from './api.js';

/** A row of `github_installations`, as far as other code needs it. */
export interface InstallationRecord {
  /** CodeAtlas ID. */
  id: string;
  /** GitHub's numeric installation ID. */
  installationId: bigint;
}

const RECORD_FIELDS = { id: true, installationId: true } as const;

/**
 * Stores the installations GitHub just reported, creating or updating one row each, and
 * returns their CodeAtlas IDs keyed by GitHub installation ID.
 *
 * The table records that an installation exists, not who may use it: that question is
 * always put to GitHub with the user's own token.
 */
export async function recordInstallations(
  db: Db,
  installations: readonly GithubInstallationInfo[],
): Promise<Map<bigint, string>> {
  const ids = new Map<bigint, string>();

  for (const installation of installations) {
    const details = {
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      accountGithubId: installation.accountGithubId,
      repositorySelection: installation.repositorySelection,
      suspendedAt: installation.suspendedAt,
      // GitHub listed it just now, so it is not deleted.
      deletedAt: null,
    };
    const row = await db.githubInstallation.upsert({
      where: { installationId: installation.installationId },
      create: { installationId: installation.installationId, ...details },
      update: details,
      select: RECORD_FIELDS,
    });
    ids.set(row.installationId, row.id);
  }
  return ids;
}

export async function findInstallation(db: Db, id: string): Promise<InstallationRecord | null> {
  return db.githubInstallation.findUnique({ where: { id }, select: RECORD_FIELDS });
}
