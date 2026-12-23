/** Public surface. Implementation lives in `../bundle-paths.ts`, `../env-file-name.ts` and `../env-files.ts`. */
export {
  assertBundleSymlinksStayInside,
  bundleLinkStrategy,
  copyTreeVerbatim,
  createBundleLink,
  isWithin,
  repairWindowsDirectorySymlinks,
} from '../bundle-paths.ts';
export { isEnvFileName } from '../env-file-name.ts';
export { type EnvFileVariable, leaveOutEnvFiles } from '../env-files.ts';
