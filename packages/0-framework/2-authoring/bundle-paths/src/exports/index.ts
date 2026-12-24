/** Public surface. Implementation lives in the files it names. */
export {
  assertBundleSymlinksStayInside,
  bundleLinkStrategy,
  copyTreeVerbatim,
  createBundleLink,
  isWithin,
  repairWindowsDirectorySymlinks,
} from '../bundle-paths.ts';
export { isEnvFileName, leaveOutEnvFiles } from '../env-files.ts';
export { runEsbuild } from '../esbuild-program.ts';
