/** What a deploy says when it goes on after a replacement that an earlier deploy left unfinished. */

const unfinished = (kind: 'database' | 'bucket', address: string) =>
  `An earlier deploy began to replace the ${kind} '${address}' and did not finish.`;

export const replacementDropped = (kind: 'database' | 'bucket', address: string, id: string) =>
  `${unfinished(kind, address)} That replacement is dropped, and the app keeps its ${kind} '${id}'.`;

export const olderDatabaseKept = (address: string, older: string, live: string) =>
  `${unfinished('database', address)} The app uses the newer database '${live}'. '${older}' was not deleted: if it still exists, it can hold the app's earlier data. If you need that data, copy it from '${older}' into '${live}'. Don't delete '${live}': the next deploy would then create another empty database, and not go back to '${older}'. This message appears only once.`;

export const olderDatabaseLeftBehind = (address: string, older: string) =>
  `${unfinished('database', address)} The older database '${older}' is not deleted with the app: if it still exists, it can hold the app's earlier data. If you don't need that data, delete '${older}' in the Prisma Console.`;
