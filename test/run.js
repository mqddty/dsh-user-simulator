/**
 * Single-process test entry point.
 *
 * The DSH Windows sandbox refuses piped child stdio, so `node --test test/`
 * cannot spawn its per-file workers (EPERM). Importing the suites here runs
 * them inside one process and reports through `node:test` just the same.
 */
import './core.test.js'
import './paste.test.js'
import './tool.test.js'
import './profile.test.js'
