import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';

export type Db = PrismaClient;

/** The client itself or the handle passed to an interactive transaction. */
export type DbClient = Db | Prisma.TransactionClient;

/**
 * Creates the database client. Connections are opened lazily on first use, so this
 * never throws for an unreachable database; the first query does.
 */
export function createDb(connectionString: string): Db {
  const adapter = new PrismaPg({
    connectionString,
    // Fail fast instead of hanging when the database is unreachable.
    connectionTimeoutMillis: 5_000,
  });
  return new PrismaClient({ adapter });
}
