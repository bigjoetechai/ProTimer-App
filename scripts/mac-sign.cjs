#!/usr/bin/env node
/**
 * Electron-Builder `afterPack` hook for macOS (Apple Silicon arm64 & Intel x64).
 *
 * Why this is required:
 * When `mac.identity` is `null` (no paid Apple Developer ID certificate in CI),
 * `electron-builder` skips its `sign` / `afterSign` pipeline completely, leaving
 * the mutated `.app` bundle (renamed Info.plist, helper apps, app.asar, koffi .node,
 * and bundled NDI libraries) with broken/missing Mach-O & bundle code signatures.
 * Apple Silicon and modern macOS Gatekeeper immediately reject broken signatures with:
 *   "ProTimer is damaged and can't be opened. You should move it to the Trash."
 *
 * This hook runs on EVERY macOS arch (`arm64` and `x64`) before `.dmg` and `.zip`
 * packaging, strips extended attributes (`xattr -cr`), signs all Mach-O binaries,
 * frameworks, and nested helper `.app` bundles strictly bottom-up with an ad-hoc
 * signature (`codesign --force --sign - --timestamp=none`), and verifies the entire
 * bundle with `codesign --verify --deep --strict --verbose=2`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function runCmd(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isMachOBinary(filePath) {
  try {
    const out = runCmd('file', ['-b', filePath]);
    return /Mach-O/i.test(out);
  } catch {
    return false;
  }
}

function signItem(targetPath) {
  runCmd('codesign', [
    '--force',
    '--sign',
    '-',
    '--timestamp=none',
    targetPath,
  ]);
}

function collectBundleEntries(rootDir) {
  const machOFiles = [];
  const frameworkDirs = [];
  const nestedAppDirs = [];

  function walk(dirPath) {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      // Never traverse or directly sign symlinks inside .framework bundles
      if (stat.isSymbolicLink()) continue;

      if (stat.isDirectory()) {
        if (entry.name === '_CodeSignature') continue;
        walk(fullPath);
        if (entry.name.endsWith('.framework')) {
          frameworkDirs.push(fullPath);
        } else if (entry.name.endsWith('.app')) {
          nestedAppDirs.push(fullPath);
        }
      } else if (stat.isFile()) {
        if (isMachOBinary(fullPath)) {
          machOFiles.push(fullPath);
        }
      }
    }
  }

  walk(rootDir);

  const byDepthDesc = (a, b) => b.split(path.sep).length - a.split(path.sep).length;
  machOFiles.sort(byDepthDesc);
  frameworkDirs.sort(byDepthDesc);
  nestedAppDirs.sort(byDepthDesc);

  return { machOFiles, frameworkDirs, nestedAppDirs };
}

exports.default = async function afterPack(context) {
  if (process.platform !== 'darwin') return;
  if (context.electronPlatformName !== 'darwin' && context.electronPlatformName !== 'mas') return;

  // If a real Developer ID identity is explicitly configured & active, let electron-builder sign it.
  const configuredIdentity = context.packager?.config?.mac?.identity;
  if (process.env.CSC_LINK && configuredIdentity !== null) {
    console.log('[mac-sign] Real signing certificate detected; skipping ad-hoc signing.');
    return;
  }

  const productFilename = context.packager?.appInfo?.productFilename || 'ProTimer';
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[mac-sign] Expected app bundle not found at: ${appPath}`);
  }

  console.log(`[mac-sign] Applying clean ad-hoc bottom-up signature for ${appPath}...`);

  // 1. Strip any quarantine, FinderInfo, or resource-fork attributes before signing
  try {
    runCmd('xattr', ['-cr', appPath]);
  } catch (err) {
    console.warn('[mac-sign] xattr -cr warning:', err && err.message);
  }

  const contentsDir = path.join(appPath, 'Contents');
  const { machOFiles, frameworkDirs, nestedAppDirs } = collectBundleEntries(contentsDir);

  // Skip bundle main executables during raw-file pass because signing their enclosing
  // .app or .framework bundle immediately below seals them with Info.plist + CodeResources.
  const bundleMainExes = new Set([
    path.join(appPath, 'Contents', 'MacOS', productFilename),
    ...nestedAppDirs.map((d) => {
      const base = path.basename(d, '.app');
      return path.join(d, 'Contents', 'MacOS', base);
    }),
  ]);

  let signedFileCount = 0;
  for (const file of machOFiles) {
    if (bundleMainExes.has(file)) continue;
    signItem(file);
    signedFileCount += 1;
  }

  for (const fwDir of frameworkDirs) {
    signItem(fwDir);
  }

  for (const helperApp of nestedAppDirs) {
    signItem(helperApp);
  }

  // Ensure outer MacOS executable(s) (e.g. any auxiliary tools beside main exe) are signed,
  // then sign the top-level ProTimer.app bundle last.
  signItem(appPath);

  // Strip any transient Finder attributes introduced during build, then verify strictly
  try {
    runCmd('xattr', ['-cr', appPath]);
  } catch {
    // ignore
  }

  const verifyOut = runCmd('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  console.log(
    `[mac-sign] Verified ${path.basename(appPath)} (${signedFileCount} Mach-O files, ${frameworkDirs.length} frameworks, ${nestedAppDirs.length} helpers).`
  );
  if (verifyOut && verifyOut.trim()) {
    console.log(verifyOut.trim());
  }
};
