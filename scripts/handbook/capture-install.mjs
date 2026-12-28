// JavaScript keeps this filesystem-only installer importable from capture.mjs, which loads Playwright outside the project package context.
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'

// The stage lies in the temporary directory, which may be another filesystem, where rename fails with EXDEV.
function move(fileSystem, source, destination) {
  try {
    fileSystem.renameSync(source, destination)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    try {
      fileSystem.copyFileSync(source, destination)
    } catch (copyError) {
      fileSystem.rmSync(destination, { force: true })
      throw copyError
    }
    fileSystem.rmSync(source)
  }
}

export function installCapture({ stageRoot, previousFiles, stagedFiles, metadataSource, metadataDestination, fileSystem = fs }) {
  const backupRoot = join(stageRoot, 'backup')
  fileSystem.mkdirSync(backupRoot, { recursive: true })
  const backedUp = []
  const installed = []
  try {
    for (const { source, relativePath } of previousFiles) {
      if (!fileSystem.existsSync(source)) continue
      const backup = join(backupRoot, relativePath)
      fileSystem.mkdirSync(dirname(backup), { recursive: true })
      move(fileSystem, source, backup)
      backedUp.push({ source, backup })
    }
    for (const { source, destination } of stagedFiles) {
      fileSystem.mkdirSync(dirname(destination), { recursive: true })
      move(fileSystem, source, destination)
      installed.push(destination)
    }
    move(fileSystem, metadataSource, metadataDestination)
    installed.push(metadataDestination)
  } catch (installError) {
    for (const path of installed) {
      try { fileSystem.rmSync(path, { force: true }) } catch {}
    }
    const restoreErrors = []
    for (const { source, backup } of backedUp.reverse()) {
      try {
        fileSystem.mkdirSync(dirname(source), { recursive: true })
        if (fileSystem.existsSync(backup)) move(fileSystem, backup, source)
      } catch (error) {
        restoreErrors.push(`${source}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (restoreErrors.length) {
      const error = new Error(`Capture install failed; restore errors: ${restoreErrors.join('; ')}; backup path: ${backupRoot}; install error: ${installError instanceof Error ? installError.message : String(installError)}`)
      error.preserveStageRoot = stageRoot
      error.backupPath = backupRoot
      throw error
    }
    throw installError
  }
}
