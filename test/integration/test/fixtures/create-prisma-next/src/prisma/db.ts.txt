import "dotenv/config";
import "temporal-polyfill/global";

import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";

import service from "../../service.ts";
import type { Contract } from "./contract.d.ts";
import contractJson from "./contract.json" with { type: "json" };

export const contract = contractFromJson<Contract>(contractJson);

function loadComposerDatabase() {
  try {
    return { database: service.load().database, composerError: undefined };
  } catch (error) {
    return { database: undefined, composerError: error };
  }
}

function createDb() {
  const { database, composerError } = loadComposerDatabase();
  if (database) return database.client;
  const url = process.env.DATABASE_URL;
  if (url) return postgres({ contract, url });
  return failOnFirstUse(composerError);
}

export const db = createDb();

// A build imports this file without a database, so the error waits for the first use of `db`.
function failOnFirstUse(composerError: unknown): never {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol" || property === "then") return undefined;
        throw new Error(
          "No database connection: DATABASE_URL is not set, and the app is not running under Prisma Composer. Set DATABASE_URL in .env, or start the app with its `dev:composer` script.",
          { cause: composerError },
        );
      },
    },
  ) as never;
}
