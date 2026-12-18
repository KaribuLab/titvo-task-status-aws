const { rspack } = require('@rspack/core')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const config = require('../rspack.config.cjs')

// Reuse the production aliases and TS loader, but never load the Lambda entrypoint.
const directory = mkdtempSync(join(tmpdir(), 'titvo-status-test-'))
const compiler = rspack({
  ...config,
  mode: 'development',
  devtool: 'inline-source-map',
  entry: './test/task-status.test.ts',
  externalsType: 'commonjs',
  experiments: {},
  output: { path: directory, filename: 'task-status.test.cjs' }
})
compiler.run((error, stats) => {
  compiler.close(closeError => {
    try {
      if (error ?? closeError) throw error ?? closeError
      if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true, errorDetails: true }))
      const result = spawnSync(process.execPath, ['--enable-source-maps', '--test', join(directory, 'task-status.test.cjs')], { stdio: 'inherit' })
      if (result.error) throw result.error
      process.exitCode = result.status ?? 1
    } catch (failure) {
      console.error(failure)
      process.exitCode = 1
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
