/** Public surface. Implementation lives in `../bundle-paths.ts` and `../env-files.ts`. */
export {
  assertBundleSymlinksStayInside,
  bundleLinkStrategy,
  copyTreeVerbatim,
  createBundleLink,
  isWithin,
  repairWindowsDirectorySymlinks,
} from '../bundle-paths.ts';
export { type EnvFileVariable, isEnvFileName, leaveOutEnvFiles } from '../env-files.ts';
